"""gh-cache read [--paginate] [-o <answers>] [<list>]: reads a long list of GitHub API addresses in one process, through the cache.

`gh` starts anew for each address, which takes seconds on a busy Mac, so agents wrote downloaders of their own that kept nothing and
showed up in no log. This starts gh once, to learn how it asks and as whom, and then asks the same way over a few connections that
stay open. So gh finds the answers kept here, and this finds gh's.
"""
import gzip, http.client, json, os, queue, re, shlex, shutil, signal, subprocess, sys, tempfile, threading, time
from urllib.parse import urlsplit

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import gh_cache

USAGE = """usage: gh-cache read [--paginate] [-o <answers>] [<list>]

<list> has one API address on each line, such as repos/<owner>/<repo>/actions/runs/<id>/jobs?per_page=100. Without it, or with -, the
list is read from standard input. Each answer is one line of JSON: {"address": ..., "status": 200, "answer": ...}. They come in the
order GitHub gives them. An answer that isn't JSON, such as a job's log, is a string.

  -o <answers>   add the answers to this file. What it already has isn't asked for again, so the same command goes on where it stopped
  --paginate     read every further page too, joined into one answer. Without it, an answer that has more has "next", their address

It ends with 0 when every address was read, and with 1 when some weren't, and says which."""
CONNECTIONS = 8
TRIES = 3
LOG = re.compile(r"/repos/[^/]+/[^/]+/actions/jobs/\d+/logs")


class Unread(Exception):
    """Why an address has no answer."""


class Learn(gh_cache.Between):
    """Takes down how gh asks, and answers it here, so that costs no call. Anything else, such as renewing a sign-in, goes on to GitHub."""
    def do_GET(self):
        if self.headers.get("Host") != "api.github.com":
            return self.handle_one()
        self.server.learned = [(k, v) for k, v in self.headers.items() if k.lower() not in gh_cache.PER_HOP | {"host"}]
        self.reply(200, "OK", [("Content-Type", "application/json")], b"{}")


def learn():
    """The headers gh sends, sign-in included. They stay in this process's memory."""
    folder = tempfile.mkdtemp(prefix="gh-cache-%d-" % os.getpid(), dir="/tmp")
    server = None
    try:
        sock = os.path.join(folder, "s")
        gh_cache.private_config(folder, sock)
        server = gh_cache.Server(sock, Learn)
        server.learned = None
        threading.Thread(target=server.serve_forever, daemon=True).start()
        gh = os.path.join(os.path.dirname(os.path.abspath(__file__)), "gh")
        r = subprocess.run([gh, "api", "--hostname", "github.com", "/rate_limit"], env={**os.environ, "GH_CONFIG_DIR": folder, "GH_CACHE_OFF": "1"},
                           stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE)
        if not server.learned:
            raise RuntimeError("gh didn't ask GitHub anything: " + (r.stderr.decode("utf-8", "replace").strip() or "it ended with %d" % r.returncode))
        return server.learned
    finally:
        if server:
            server.shutdown(); server.server_close()
        shutil.rmtree(folder, ignore_errors=True)


class Reader:
    def __init__(self, paginate):
        self.paginate = paginate
        self.api = urlsplit(gh_cache.API)
        self.lock = threading.Lock()
        self.mine = threading.local()  # each thread's open connections
        self.headers = learn()
        self.refused = {}  # kind of address: (until when, why)
        self.quiet_until = 0
        self.count = {"charged": 0, "free": 0, "kept": 0}

    def tell(self, text):
        print("gh-cache read: " + text, file=sys.stderr, flush=True)

    def fetch(self, secure, host, path, headers):
        """One answer, all of it. A connection can have closed since it was last used, and GitHub has short faults, so it's tried again."""
        lines = self.mine.__dict__
        for left in reversed(range(TRIES)):
            line = lines.get((secure, host))
            if not line:
                line = http.client.HTTPSConnection(host, timeout=60, context=gh_cache.TRUST) if secure else http.client.HTTPConnection(host, timeout=60)
                lines[secure, host] = line
            try:
                line.putrequest("GET", path, skip_accept_encoding=True)
                for k, v in headers:
                    line.putheader(k, v)
                line.endheaders()
                answer = line.getresponse()
                body = answer.read()
                if answer.status < 500:
                    return answer, body
                if host == self.api.netloc:
                    self.note("charged", path)
                why = "GitHub answered %d" % answer.status
            except (OSError, http.client.HTTPException) as e:
                line.close(); lines.pop((secure, host))
                why = "no whole answer came: " + (str(e) or type(e).__name__)
            if left:
                time.sleep(TRIES - left)
        raise Unread(why)

    def sign_in_again(self, used):
        """A sign-in can be renewed while a long list is read. True when there's another one to try."""
        with self.lock:
            if self.headers is used:
                fresh = learn()
                if fresh == used:
                    return False
                self.headers = fresh
            return True

    def ask(self, path):
        """GitHub's answer for one address: status, headers with small letters, body. Kept, looked up and written down as gh_cache.py does."""
        kind = re.sub(r"\b(\d+|[0-9a-f]{40})\b", "N", path.split("?")[0])
        for left in reversed(range(TRIES)):
            while time.time() < self.quiet_until:
                time.sleep(min(1, max(0, self.quiet_until - time.time())))
            until, why = self.refused.get(kind, (0, ""))
            if time.time() < until:
                raise Unread(why)
            headers = self.headers
            said = lambda name: "\n".join(v for k, v in headers if k.lower() == name.lower())
            log = LOG.fullmatch(path)
            if log:
                # A job has no log here until it has ended, and then it stays as it is. So a kept one needs no question.
                key = gh_cache.named(["log", path, said("Authorization")])
                old = gh_cache.kept(key)
                if old:
                    self.note("kept", path, key)
                    return old[0], {k.lower(): v for k, v in old[1]}, gzip.decompress(old[2])
            else:
                key = gh_cache.named([path] + [said(name) for name in gh_cache.ASKED_WITH])
                old = gh_cache.kept(key)
            tag = [("If-None-Match", {k.lower(): v for k, v in old[1]}["etag"])] if old else []
            answer, body = self.fetch(self.api.scheme == "https", self.api.netloc, path, headers + tag)
            got = {k.lower(): v for k, v in answer.getheaders()}
            if answer.status == 304 and old:
                self.note("free", path, key)
                return old[0], {**{k.lower(): v for k, v in old[1]}, **got}, self.text(old[2], dict((k.lower(), v) for k, v in old[1]))
            text = self.text(body, got)
            if answer.status in (403, 429) and got.get("x-ratelimit-remaining") == "0":
                self.note("refused", path, None, got.get("x-ratelimit-resource", ""), got.get("x-ratelimit-reset", ""))
                reset = int(got.get("x-ratelimit-reset") or time.time() + 60)
                why = "GitHub's allowance for these is used up until %s UTC" % time.strftime("%H:%M:%S", time.gmtime(reset))
                self.refused[kind] = reset + 1, why  # there are two counters, and the other one may have some left
                raise Unread(why)
            self.note("charged", path)
            if answer.status in (403, 429) and ("retry-after" in got or b"secondary rate limit" in text):
                wait = int(got["retry-after"]) if got.get("retry-after", "").isdigit() else 60
                with self.lock:
                    if time.time() >= self.quiet_until:
                        self.tell("GitHub asked for a pause of %d seconds, so it waits and then goes on" % wait)
                    self.quiet_until = max(self.quiet_until, time.time() + wait)
                if not left:
                    why = "GitHub kept asking for a pause"
                    self.refused[kind] = time.time() + 600, why
                    raise Unread(why)
                continue
            if answer.status == 401 and b"Bad credentials" in text:
                if left and self.sign_in_again(headers):
                    continue
                raise Unread("GitHub refused this sign-in (401). `gh auth status` says what's safe to know about it")
            if answer.status in (301, 302, 307, 308) and "location" in got:
                return self.follow(got["location"], key if log else None)
            if answer.status == 200 and "etag" in got and len(body) <= gh_cache.BIGGEST and gh_cache.worth_keeping(body, got.get("content-encoding"), None):
                gh_cache.keep(key, 200, [(k, v) for k, v in answer.getheaders() if k.lower() not in gh_cache.PER_HOP], body)
            return answer.status, got, text
        raise Unread("GitHub kept asking for a pause")

    def follow(self, to, log):
        """A renamed repository's new address, or the storage a log is in, which must not get the sign-in."""
        at = urlsplit(to)
        path = at.path + ("?" + at.query if at.query else "")
        if at.netloc in ("api.github.com", self.api.netloc):
            return self.ask(path)
        answer, body = self.fetch(at.scheme == "https", at.netloc, path, [("User-Agent", "gh-cache"), ("Accept-Encoding", "gzip")])
        got = {k.lower(): v for k, v in answer.getheaders()}
        text = self.text(body, got)
        if log and answer.status == 200:
            small = gzip.compress(text, 6)
            if len(small) <= gh_cache.BIGGEST:
                gh_cache.keep(log, 200, [("Content-Type", got.get("content-type", "text/plain"))], small)
        return answer.status, got, text

    def text(self, body, headers):
        text = gh_cache.unzipped(body, headers.get("content-encoding"))
        if text is None:
            raise Unread("its answer is packed in a way this can't read")
        return text

    def note(self, how, path, key=None, *counter):
        with self.lock:
            if how in self.count:
                self.count[how] += 1
            gh_cache.note(how, "GET", path, *counter)
        if key:
            try:
                os.utime(os.path.join(gh_cache.STORE, key))
            except OSError:
                pass

    def read(self, path):
        """What's written out for one address."""
        status, headers, body = self.ask(path)
        if b"\0" in body[:4096]:
            raise Unread("its answer is a file, not text. `gh api` can save it")
        if "json" not in headers.get("content-type", "").lower():
            return {"status": status, "answer": body.decode("utf-8-sig", "replace")}
        whole = json.loads(body) if body.strip() else None
        more = self.after(headers)
        while more and self.paginate and status == 200:
            now, headers, body = self.ask(more)
            if now != 200:
                raise Unread("a further page answered %d" % now)
            page = json.loads(body)
            if isinstance(whole, list) and isinstance(page, list):
                whole += page
            elif isinstance(whole, dict) and isinstance(page, dict):
                for name, value in page.items():
                    if isinstance(value, list) and isinstance(whole.get(name), list):
                        whole[name] += value
            else:
                raise Unread("its pages can't be joined")
            more = self.after(headers)
        return {"status": status, **({"next": more} if more else {}), "answer": whole}

    def after(self, headers):
        found = re.search(r'<https?://[^/>]+(/[^>]*)>;\s*rel="next"', headers.get("link", ""))
        return found and found[1]


def addresses(lines):
    """Address as it was written: path to ask for. Each once."""
    found = {}
    for number, line in enumerate(lines, 1):
        line = line.strip()
        if not line or line.startswith("#"):
            continue
        path = re.sub(r"^https://api\.github\.com(?=/)", "", line)
        path = path if path.startswith("/") else "/" + path
        if "://" in path.split("?")[0] or not re.fullmatch(r"[!-~]+", path) or path.split("?")[0] == "/graphql":
            raise ValueError("line %d isn't the address of something to read in GitHub's API, such as repos/<owner>/<repo>/actions/runs/<id>/jobs: %s" % (number, line[:200]))
        found[line] = path
    return found


def already(name, paginate):
    """The addresses an answers file has. A line cut off when an earlier run was stopped goes, and so do answers that weren't whole or
    weren't good, because those are asked for again."""
    done, dropped = set(), False
    try:
        old = open(name, "rb")
    except FileNotFoundError:
        return done
    with old, tempfile.NamedTemporaryFile(dir=os.path.dirname(os.path.abspath(name)), prefix=".gh-cache-", delete=False) as new:
        try:
            for line in old:
                try:
                    said = json.loads(line)
                    address, status = said["address"], said["status"]
                except (ValueError, KeyError, TypeError):
                    if line.endswith(b"\n"):
                        raise ValueError("%s holds something else than answers from this, so it's left alone" % name)
                    dropped = True
                    continue
                if status != 200 or (paginate and "next" in said):
                    dropped = True
                    continue
                done.add(address)
                new.write(line if line.endswith(b"\n") else line + b"\n")
                dropped = dropped or not line.endswith(b"\n")
            new.close()
            if dropped:
                shutil.copymode(name, new.name); os.replace(new.name, os.path.realpath(name))
        finally:
            if os.path.exists(new.name):
                os.unlink(new.name)
    return done


def options(args):
    paginate, out, names = False, None, []
    args = list(args)
    while args:
        arg = args.pop(0)
        if arg in ("-h", "--help"):
            print(USAGE); sys.exit(0)
        elif arg == "--paginate":
            paginate = True
        elif arg in ("-o", "--output") and args:
            out = args.pop(0)
        elif arg.startswith("-") and arg != "-":
            raise ValueError("it doesn't know %s\n%s" % (arg, USAGE))
        else:
            names.append(arg)
    if len(names) > 1 or (not names and sys.stdin.isatty()):
        raise ValueError("it needs one list of addresses\n" + USAGE)
    return paginate, out, names[0] if names else "-"


def main(args):
    began = time.time()
    try:
        paginate, out, name = options(args)
        with (open(name, encoding="utf-8") if name != "-" else open(0, encoding="utf-8", closefd=False)) as f:
            wanted = addresses(f)
        done = already(out, paginate) & set(wanted) if out else set()
        to_do = [a for a in wanted if a not in done]
        if done:
            print("gh-cache read: %s already has %d of these, which aren't asked for again" % (out, len(done)), file=sys.stderr)
        if not to_do:
            return 0
        if any(os.environ.get(n) for n in ("HTTPS_PROXY", "https_proxy", "ALL_PROXY", "all_proxy")):
            raise RuntimeError("it can't ask through a proxy, and one is set here")
        os.makedirs(gh_cache.STORE, 0o700, exist_ok=True)
        gh_cache.TIP, gh_cache.TRUST = False, gh_cache.trusted()
        to = open(out, "a", encoding="utf-8") if out else sys.stdout
        reader = Reader(paginate)
    except (OSError, ValueError, RuntimeError) as e:
        print("gh-cache read: %s" % e, file=sys.stderr)
        return 2

    waiting, answers = queue.SimpleQueue(), queue.SimpleQueue()
    for address in to_do:
        waiting.put(address)

    def work():
        while True:
            try:
                address = waiting.get_nowait()
            except queue.Empty:
                return
            try:
                answers.put((address, reader.read(wanted[address]), None))
            except Unread as e:
                answers.put((address, None, str(e)))
            except Exception as e:
                answers.put((address, None, "%s: %s" % (type(e).__name__, e)))

    def stop(*_):
        raise KeyboardInterrupt
    signal.signal(signal.SIGTERM, stop)
    unread = dict.fromkeys(to_do, "it was stopped first")
    status, odd = 0, {}
    try:
        for _ in range(min(CONNECTIONS, len(to_do))):
            threading.Thread(target=work, daemon=True).start()
        for _ in to_do:
            address, said, why = answers.get()
            if said is None:
                unread[address] = why
                continue
            print(json.dumps({"address": address, **said}, ensure_ascii=False), file=to, flush=True)
            del unread[address]
            if said["status"] != 200:
                odd[said["status"]] = odd.get(said["status"], 0) + 1
    except KeyboardInterrupt:
        status = 130
    except OSError as e:
        unread = {a: "the answers couldn't be written: %s" % e if w == "it was stopped first" else w for a, w in unread.items()}
    c = reader.count
    reader.tell("read %d of %d in %d seconds. GitHub counted %d calls; %d were unchanged and free, and %d were kept here%s" % (
        len(to_do) - len(unread), len(to_do), time.time() - began, c["charged"], c["free"], c["kept"],
        "".join(". %d answered %d" % (n, s) for s, n in sorted(odd.items()))))
    if unread:
        status = status or 1
        reasons = {}
        for address, why in unread.items():
            reasons.setdefault(why, []).append(address)
        for why, those in reasons.items():
            reader.tell("not read, because %s: %s%s" % (why, ", ".join(those[:3]), " and %d more" % (len(those) - 3) if len(those) > 3 else ""))
        left = os.path.join(gh_cache.STORE, time.strftime("unread-%Y%m%dT%H%M%SZ-", time.gmtime()) + "%d.txt" % os.getpid())
        try:
            with open(left, "w", encoding="utf-8") as f:
                f.write("\n".join(unread) + "\n")
            again = ["gh-cache", "read"] + ["--paginate"] * paginate + (["-o", out] if out else []) + [left]
            reader.tell("all %d are in %s. To go on: %s" % (len(unread), left, " ".join(shlex.quote(a) for a in again)))
        except OSError:
            pass
    sys.stderr.flush()
    try:
        gh_cache.tidy(now=True)
    except Exception:
        pass
    return status


if __name__ == "__main__":
    code = main(sys.argv[1:])
    try:
        sys.stdout.flush()
    except OSError:
        pass
    os._exit(code)  # a thread can still be waiting for GitHub
