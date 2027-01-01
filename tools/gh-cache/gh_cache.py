"""gh_cache.py <real gh> <gh's arguments>: runs gh, and asks GitHub "has this changed?" for whatever it reads.

GitHub doesn't count an answer of "unchanged", but gh never asks that way. So this process forks. The parent becomes the
real gh, with its process id, output, exit code and signals untouched. The child stands between gh and GitHub on a private
socket (gh's own http_unix_socket setting) and ends when gh does. It keeps each answer on this machine, and the next time
the same thing is read it sends the kept answer's ETag along. GitHub is asked every time, so nothing is answered from memory alone.
"""
import glob, hashlib, json, os, re, shutil, socket, socketserver, sys, tempfile, threading, time
from http.server import BaseHTTPRequestHandler

HOME = os.path.expanduser("~")
STORE = os.path.join(os.environ.get("XDG_CACHE_HOME") or os.path.join(HOME, ".cache"), "gh-cache")
API = os.environ.get("GH_CACHE_API", "https://api.github.com")  # the tests put their own server here
BIGGEST = 8 << 20    # larger answers are passed on and not kept
KEEP_DAYS, KEEP_LOG_DAYS, KEEP_BYTES = 7, 14, 300 << 20
# For an agent, `gh run view --json` also asks which pull request a run belongs to, only to print a tip about it. That's a
# GraphQL question, which has no "unchanged", so its answer is used again for this many seconds. Without --json gh prints the
# pull request's number, so then it's asked every time.
TIP_SECONDS = 600
# One question to GitHub about a hundred runs costs about what two of these reads do, so whoever reads many is told once an hour.
JOBS = re.compile(r"/actions/runs/\d+(?:/attempts/\d+)?/jobs(?:\?|$)")
RUN = re.compile(r"/actions/runs/\d+(?:/attempts/\d+)?(?:/jobs)?(?:\?|$)")  # `gh run view` asks for the run first, then its jobs
JOBS_MANY, JOBS_SECONDS = 10, 600
# A private file's download_url, a private repository's clone token, a private picture's link and a storage link.
SHORT_LIVED = re.compile(rb'token=|jwt=|X-Amz-Signature=|sig=|"temp_clone_token":\s*"[^"]')
# What an answer depends on besides its address: two sign-ins may see different things, and one address answers in several formats, all
# with one ETag.
ASKED_WITH = ("Authorization", "Accept", "Accept-Encoding", "X-GitHub-Api-Version", "X-GitHub-Next-Global-ID", "GraphQL-Features")
PER_HOP = {"connection", "keep-alive", "proxy-authenticate", "proxy-authorization", "te", "trailer", "transfer-encoding", "upgrade", "content-length"}


def private_config(folder, sock):
    """gh's settings again, with our socket in them. The sign-in stays the one real file, so a renewed one isn't lost."""
    real = os.path.abspath(os.environ.get("GH_CONFIG_DIR") or os.path.join(os.environ.get("XDG_CONFIG_HOME") or os.path.join(HOME, ".config"), "gh"))
    try:
        with open(os.path.join(real, "config.yml")) as f:
            text = f.read()
    except FileNotFoundError:
        text = "version: 1\n"
    if re.search(r"^http_unix_socket:[ \t]*[^\s#]", text, re.M):
        raise RuntimeError("gh already sends its calls through a socket of its own")
    text = re.sub(r"^http_unix_socket:.*\n?", "", text, flags=re.M)
    with open(os.path.join(folder, "config.yml"), "w") as f:
        f.write(text.rstrip("\n") + "\nhttp_unix_socket: " + sock + "\n")
    os.symlink(os.path.join(real, "hosts.yml"), os.path.join(folder, "hosts.yml"))


def trusted():
    """Whom to trust to be GitHub."""
    import ssl
    trust = ssl.create_default_context()
    if not trust.cert_store_stats()["x509_ca"] and not os.path.isdir(ssl.get_default_verify_paths().capath or ""):
        raise RuntimeError("this Python trusts nobody, so it couldn't reach GitHub")
    return trust


def named(parts):
    """The name an answer is kept under. read.py finds what gh was told, and the other way round, because both ask here."""
    return hashlib.sha256("\0".join(parts).encode("utf-8", "surrogateescape")).hexdigest()


def kept(key):
    """The answer kept under this key: (status, headers, body), or None."""
    try:
        with open(os.path.join(STORE, key), "rb") as f:
            head = json.loads(f.readline()); body = f.read()
        return (head["status"], head["headers"], body) if len(body) == head["length"] else None
    except (OSError, ValueError, KeyError):
        return None


def keep(key, status, headers, body):
    try:
        fd, name = tempfile.mkstemp(dir=STORE, prefix="new-")
        with os.fdopen(fd, "wb") as f:
            f.write(json.dumps({"status": status, "headers": headers, "length": len(body)}).encode() + b"\n" + body)
        os.replace(name, os.path.join(STORE, key))
    except OSError:
        pass  # a full disk costs one saving, not the answer


def unzipped(body, encoding):
    """The text of an answer, or None when it can't be read here."""
    if not encoding:
        return body
    import gzip
    try:
        return gzip.decompress(body) if encoding.lower() == "gzip" else None
    except (OSError, EOFError, ValueError):
        return None


def worth_keeping(body, encoding, tip):
    """Some answers hold a link or a token that stops working after some minutes, and GitHub calls the answer unchanged all the
    same. An answer that couldn't be read here isn't kept either."""
    body = unzipped(body, encoding)
    return body is not None and not SHORT_LIVED.search(body) and not (tip and b'"errors"' in body)


def tidy(now=False):
    """About one run in 128, or now, drops what hasn't been read for a week, then the oldest past 300 MB, and the folders of helpers
    that were killed before they could remove their own."""
    if not now and os.urandom(1)[0] > 1:
        return
    for folder in glob.glob("/tmp/gh-cache-*-*"):
        try:
            os.kill(int(folder.split("-")[2]), 0)
        except ProcessLookupError:
            shutil.rmtree(folder, ignore_errors=True)
        except (OSError, ValueError):
            pass
    files = []
    for entry in os.scandir(STORE):
        try:
            files.append((entry.stat().st_mtime, entry.stat().st_size, entry.path))
        except OSError:
            pass
    total = 0
    for when, size, path in sorted(files, reverse=True):
        log = path.endswith(".tsv"); total += 0 if log else size
        if when < time.time() - (KEEP_LOG_DAYS if log else KEEP_DAYS) * 86400 or (total > KEEP_BYTES and not log):
            try:
                os.unlink(path)
            except OSError:
                pass


def fresh_enough(key):
    try:
        return time.time() - os.stat(os.path.join(STORE, key)).st_mtime < TIP_SECONDS
    except OSError:
        return False


def note(charged, method, path, *counter, at=None):
    """One line a call: when, whether GitHub counted it, what it was, and the folder gh ran in. A refused one also has the
    counter that ran out and when it's full again. Readings, not a limit."""
    try:
        at = time.gmtime(at)
        log = os.path.join(STORE, time.strftime("calls-%Y-%m-%d.tsv", at))
        if os.path.exists(log) and not os.path.isfile(log):
            return  # writing to a pipe could wait for ever
        with open(log, "a", encoding="utf-8", errors="replace") as f:
            f.write("\t".join([time.strftime("%Y-%m-%dT%H:%M:%SZ", at), charged, method, path[:400], os.getcwd(), *counter]) + "\n")
    except Exception:
        pass  # a reading is never worth an answer


def many_jobs(path):
    """What to say when gh has read the jobs of many runs one at a time from this folder in the last ten minutes, or nothing."""
    try:
        if not RUN.search(path) or os.environ.get("GH_CACHE_JOBS"):  # which jobs.py sets: it has asked the better way already
            return b""
        folder = os.getcwd(); runs = set(); now = time.time()
        with open(os.path.join(STORE, time.strftime("calls-%Y-%m-%d.tsv", time.gmtime(now))), "rb") as f:
            f.seek(max(0, f.seek(0, 2) - (256 << 10)))  # the end of it is enough, and it can be 50 MB
            since = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(now - JOBS_SECONDS))
            for line in f.read().decode("utf-8", "replace").split("\n"):
                said = line.split("\t")
                if len(said) == 5 and said[1] == "charged" and said[4] == folder and said[0] >= since and JOBS.search(said[3]):
                    runs.add(said[3].split("?")[0])
        if len(runs) < JOBS_MANY:
            return b""
        told = "told-jobs-" + hashlib.sha256(folder.encode("utf-8", "surrogateescape")).hexdigest()[:16] + time.strftime("-%Y%m%d%H", time.gmtime(now))
        os.close(os.open(os.path.join(STORE, told), os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600))  # only one of several at once gets it
        return ("gh-cache: this folder has just read the jobs of %d runs one at a time. Each counts against the allowance all our agents share.\n"
                "gh-cache: put the runs' links in a file, and this reads 100 of them for about 2 points: ~/.local/share/gh-cache/bin/gh-cache jobs <file>\n" % len(runs)).encode()
    except Exception:
        return b""  # told already, or a reading is missing; gh's answer is what counts


def note_helper(by, pid, gh):
    """When, the helper's process id, gh's, which of the two wrote this, and the folder gh ran in. A crash report has only the
    id, and says no more about which Python it was. Both write one, because either can be gone before it gets here."""
    try:
        folder = os.getcwd()
    except OSError:
        folder = "?"  # deleted since; gh runs there all the same
    try:
        with open(os.path.join(STORE, time.strftime("helpers-%Y-%m-%d.tsv", time.gmtime())), "a", encoding="utf-8", errors="replace") as f:
            f.write("\t".join([time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()), str(pid), str(gh), by, folder]) + "\n")
    except Exception:
        pass  # gh runs all the same


class Between(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    last = None  # the connection to GitHub this one uses, and its answer

    def free(self):
        """gh makes a new connection for each question, so ours to GitHub is left for the next one."""
        last, self.last = self.last, None
        if last and last[1].sock and last[2].isclosed():
            self.server.idle.append(last[:2])

    def finish(self):
        self.free(); super().finish()

    def address_string(self):
        return "gh"

    def log_message(self, *_):
        pass

    def body(self):
        if self.headers.get("Transfer-Encoding", "").lower() == "chunked":
            parts = []
            while True:
                size = int(self.rfile.readline().split(b";")[0], 16)
                if not size:
                    while self.rfile.readline().strip():
                        pass
                    return b"".join(parts)
                parts.append(self.whole(size)); self.rfile.readline()
        length = int(self.headers.get("Content-Length") or 0)
        return self.whole(length) if length else None

    def whole(self, size):
        got = self.rfile.read(size)
        if len(got) < size:
            raise EOFError("gh ended part way through sending this, so GitHub isn't sent it")
        return got

    def ask(self, name, secure, headers, sent):
        """Sends it on and returns the answer. A read uses an idle connection if there is one, and tries once more on a new one
        if that had closed. A write always has a new one, so that it's never sent twice."""
        import http.client
        last = None
        try:
            if self.command == "GET":
                last = self.server.idle.pop()
                if last[0] != name:
                    last[1].close(); last = None
        except IndexError:
            pass
        while True:
            line = last[1] if last else http.client.HTTPSConnection(name, timeout=300, context=TRUST) if secure else http.client.HTTPConnection(name, timeout=300)
            try:
                line.putrequest(self.command, self.path, skip_host=True, skip_accept_encoding=True)
                for k, v in headers:
                    line.putheader(k, v)
                line.endheaders(sent)
                answer = line.getresponse()
                self.last = (name, line, answer)
                return answer
            except (OSError, http.client.HTTPException):
                line.close()
                if not last:
                    raise  # the connection to gh closes, and gh says so itself
                last = None

    def reply(self, status, reason, headers, body=b"", rest=None, length=None):
        """Sends an answer: all of body, or body and then whatever rest still has to give. An answer GitHub cut off is cut off
        here too, or gh would take part of it for all of it."""
        if rest is None:
            self.free()
        self.send_response_only(status, reason)
        for k, v in headers:
            if k.lower() not in PER_HOP:
                self.send_header(k, v)
        empty = self.command == "HEAD" or status in (204, 304)
        if rest is None and length is None and not empty:
            length = len(body)
        chunked = length is None and not empty
        if length is not None:
            self.send_header("Content-Length", str(length))
        elif chunked:
            self.send_header("Transfer-Encoding", "chunked")
        self.end_headers()
        if empty:
            return
        sent, piece = 0, body
        while piece or sent == 0:
            if piece:
                self.wfile.write(b"%x\r\n%s\r\n" % (len(piece), piece) if chunked else piece); sent += len(piece)
            piece = rest.read(65536) if rest is not None else b""
            if not piece:
                break
        if chunked:
            self.wfile.write(b"0\r\n\r\n")
        elif sent < int(length):
            self.close_connection = True

    def handle_one(self):
        host = self.headers.get("Host", "")
        ours = host == "api.github.com"
        sent = self.body()
        headers = [(k, v) for k, v in self.headers.items() if k.lower() not in PER_HOP]
        if sent is not None or self.headers.get("Content-Length"):
            headers.append(("Content-Length", str(len(sent or b""))))  # GitHub refuses a write that doesn't say it's empty
        every = lambda *names: ["\n".join(self.headers.get_all(name) or []) for name in names]
        key = old = tip = None
        if self.command == "GET" and ours and not any(every("If-None-Match", "If-Modified-Since", "Range")):
            key = [self.path] + every(*ASKED_WITH)
        elif self.command == "POST" and ours and self.path == "/graphql" and TIP and b"query PullRequestForRun(" in (sent or b""):
            tip = True; key = ["tip", sent.decode("utf-8", "replace")] + every("Authorization", "Accept", "Accept-Encoding")
        if key:
            key = named(key); old = kept(key)
        if tip and old:
            if fresh_enough(key):
                note("kept", "POST", "/graphql PullRequestForRun")
                return self.reply(old[0], "OK", old[1], old[2])
            old = None
        if old:
            headers.append(("If-None-Match", dict((k.lower(), v) for k, v in old[1])["etag"]))
        secure, name = (API if ours else "https://" + host).split("://")
        answer = self.ask(name, secure == "https", headers, sent)
        got = answer.getheaders()
        said = b""
        if ours:
            import http.client
            try:
                said = answer.read(BIGGEST) if answer.status == 401 else b""
            except http.client.HTTPException:
                pass  # cut off, and reply() passes it on that way
            refused = answer.status in (403, 429) and answer.getheader("x-ratelimit-remaining") == "0"
            note("free" if answer.status == 304 else "refused" if refused else "charged", self.command, self.path + (" PullRequestForRun" if tip else ""),
                 *([answer.getheader("x-ratelimit-resource") or "", answer.getheader("x-ratelimit-reset") or ""] if refused else []))
            self.server.first_answer(unzipped(said, answer.getheader("Content-Encoding")) or b"", self.path if self.command == "GET" and answer.status in (200, 304) else "")
        if old and answer.status == 304:
            answer.read()
            fresh = {k.lower() for k, _ in got}
            try:
                os.utime(os.path.join(STORE, key))
            except OSError:
                pass
            return self.reply(old[0], "OK", got + [(k, v) for k, v in old[1] if k.lower() not in fresh], old[2])
        size = answer.getheader("Content-Length")
        if self.command == "HEAD" or answer.status in (204, 304):
            answer.read()
            return self.reply(answer.status, answer.reason, got, length=size if self.command == "HEAD" else None)
        if size is None and not answer.chunked:
            # Nothing says where it ends, so it can't be told from one cut off. Cut off in its headers, it has no body.
            body = said or answer.read(65536)
            if not body and self.command == "GET":
                raise EOFError("GitHub's answer was cut off")
            return self.reply(answer.status, answer.reason, got, body, rest=answer)
        if key and answer.status == 200 and (tip or answer.getheader("ETag")):
            body = answer.read(BIGGEST + 1)
            if len(body) <= BIGGEST and (size is None or len(body) == int(size)):
                if worth_keeping(body, answer.getheader("Content-Encoding"), tip):
                    keep(key, 200, [(k, v) for k, v in got if k.lower() not in PER_HOP], body)
                return self.reply(200, answer.reason, got, body)
            return self.reply(200, answer.reason, got, body, rest=answer, length=size)
        self.reply(answer.status, answer.reason, got, said, rest=answer, length=size)

    do_GET = do_HEAD = do_POST = do_PUT = do_PATCH = do_DELETE = do_OPTIONS = handle_one


class Server(socketserver.ThreadingMixIn, socketserver.UnixStreamServer):
    daemon_threads = True
    idle = []  # connections to GitHub that a read may use again
    errors = []  # gh's error stream, until GitHub's first answer. Whoever reads that would wait for this process, so it isn't kept longer.

    def first_answer(self, refusal=b"", path=""):
        """Says so if GitHub refused the sign-in, before gh gets to know, so it's never too late to be read. An address that wants another
        kind of sign-in answers 401 too, in other words. Also says so when the jobs of many runs are read one at a time."""
        try:
            errors = self.errors.pop()
        except IndexError:
            return
        try:
            told = many_jobs(path)
            if told:
                os.write(errors, told)
            if b"Bad credentials" in refusal:
                sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
                import signin
                os.write(errors, signin.refused().encode())
        except Exception:
            pass  # gh says itself that it was refused
        finally:
            os.close(errors)

    def handle_error(self, *_):
        pass


def main(real, args):
    global TIP, TRUST
    folder = None
    noted = os.environ.pop("GH_CACHE_NOTED", None)  # one of these in front of an account picker has written this command down
    try:
        # Where gh was started with its input or output closed, nothing of ours may take that place. These close again for gh.
        while os.open(os.devnull, os.O_RDWR) < 2:
            pass
        TIP = args[:2] == ["run", "view"] and any(a == "--json" or a.startswith("--json=") for a in args)
        TRUST = trusted()
        os.makedirs(STORE, 0o700, exist_ok=True)
        folder = tempfile.mkdtemp(prefix="gh-cache-%d-" % os.getpid(), dir="/tmp")
        sock = os.path.join(folder, "s")
        private_config(folder, sock)
        server = Server(sock, Between)
        server.socket.set_inheritable(False)
        gh = os.getpid(); child = os.fork()
    except Exception:
        if folder:
            shutil.rmtree(folder, ignore_errors=True)
        if not noted:
            note("invoked", "GH", "gh " + ("api" if args[0] == "api" else " ".join(args[:2])))
        os.execv(real, [real] + args)
    if child:
        note_helper("gh", child, gh)
        os.environ["GH_CONFIG_DIR"] = folder
        os.execv(real, [real] + args)
    # The child. It lets go of gh's output, or whoever reads that would wait for this process too.
    try:
        note_helper("helper", os.getpid(), gh)
        if not any("authorization:" in a.lower() for a in args):  # with one of its own, gh isn't using the sign-in
            server.errors.append(os.dup(2))
        nothing = os.open(os.devnull, os.O_RDWR)
        for fd in range(3):
            os.dup2(nothing, fd)
        os.setsid()  # Control-C is for gh
        threading.Thread(target=server.serve_forever, daemon=True).start()

        def ended():
            while os.getppid() == gh:
                time.sleep(0.05)
        threading.Thread(target=lambda: (ended(), server.first_answer()), daemon=True).start()  # tidying can take longer than gh
        try:
            tidy()
        except Exception:
            pass  # gh still needs this process
        ended()
    finally:
        shutil.rmtree(folder, ignore_errors=True)
        os._exit(0)


if __name__ == "__main__":
    main(sys.argv[1], sys.argv[2:])
