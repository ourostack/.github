"""gh-cache read [--paginate] [-o <answers>] [<list>]: reads a long list of GitHub API addresses in one process, through the cache.

`gh` starts anew for each address, which takes seconds on a busy Mac, so agents wrote downloaders of their own that kept nothing and
showed up in no log. This starts gh once, to learn how it asks and as whom, and then asks the same way over a few connections that
stay open. So gh finds the answers kept here, and this finds gh's.
"""
import collections, contextlib, fcntl, gzip, http.client, json, os, queue, random, re, shlex, shutil, signal, socket, subprocess, sys, tempfile, threading, time, types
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
STOPPED = "it was stopped first"
TRIES = 3
PAUSES = 10  # this many in a row, with no answer between them, and GitHub isn't going to answer
AWAY = 15  # seconds a network can be gone before the rest is left for another time
PROBES = 8  # this many in a row with no answer, over half a minute or more, and what is down isn't coming back soon
LOG = re.compile(r"/(?:repos/[^/]+/[^/]+|repositories/\d+)/actions/jobs/\d+/logs")


class Unread(Exception):
    """Why an address has no answer."""
    own = False  # whether it was this address that failed, and not what it shares with others


class Later(Exception):
    """What this address needs is down just now."""


def kind_of(path):
    """Whose an address is, in which repository, and what it asks for. Addresses that are alike in this are counted, and fail, together."""
    parts = [re.sub(r"[0-9a-f]{40}|\d+", "N", part) for part in path.split("?")[0].split("/")[1:]]
    if parts[0] not in ("repos", "repositories"):
        return "", "", tuple(parts[:1] + parts[2:3] if parts[0] in ("users", "orgs", "gists") else parts[:3])
    names = path.split("?")[0].split("/")[2:4]
    whose, where, rest = (names[0], "/".join(names), parts[3:]) if parts[0] == "repos" else ("", names[0], parts[2:])
    if rest[:1] == ["actions"]:
        return whose, where, (*rest[:2], *rest[3:4])
    return whose, where, (*rest[:1], *(rest[2:3] if rest[1:2] == ["N"] else []))  # a file's or a branch's name can have slashes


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


class Behind:
    """Writes files on threads of its own. On a busy Mac a small file can take longer to write than GitHub takes to answer, and a
    connection shouldn't wait for that."""
    def __init__(self):
        self.work = queue.SimpleQueue()  # handing work to a Queue can cost as long as the writing on a busy Mac
        self.threads = [threading.Thread(target=self.run, daemon=True) for _ in range(CONNECTIONS)]
        for thread in self.threads:
            thread.start()

    def run(self):
        for do, args, named in iter(self.work.get, None):
            try:
                do(*args, **named)
            except Exception:
                pass  # what's kept or written down is never worth an answer

    def do(self, do, *args, **named):
        while self.work.qsize() > 256:
            time.sleep(.05)  # so that they don't pile up in memory
        self.work.put((do, args, named))

    def keep(self, key, status, headers, body):
        if len(body) > 100000:
            gh_cache.keep(key, status, headers, body)  # large ones right here, for the same reason
        else:
            self.do(gh_cache.keep, key, status, headers, body)

    def finish(self):
        for _ in self.threads:
            self.work.put(None)
        for thread in self.threads:
            thread.join()


class Reader:
    """Asks GitHub, and says which address is next. When 8 in a row of one kind fail in one repository, those are set aside and the others go
    on. Every few seconds one of those set aside is asked for, from any repository. One answer, and they are all back. So neither a fault that
    passes nor a few addresses that never work keep the others from being read, and what stays down costs few calls however long the list is."""
    def __init__(self, paginate):
        self.paginate = paginate
        self.api = urlsplit(gh_cache.API)
        self.lock = threading.Condition()
        self.mine = threading.local()  # each thread's open connections, and how it asks for the address it has now
        self.waiting = collections.deque()
        self.last = collections.deque()  # these failed, and get one more try when the others are done
        self.once = set()  # all that ever were in there
        self.headers = learn()
        self.refused = {}  # (whose, what it asks for): (until when, why)
        self.quiet_until = self.pauses = 0
        self.proved = True  # whether GitHub has taken this sign-in, or it's the first
        self.lost = {}  # GitHub or a storage's host: since when it can't be reached
        self.answered = set()  # (whose, what it asks for) that GitHub has answered
        self.first = collections.defaultdict(threading.Lock)  # by (whose, what it asks for)
        self.failing = collections.Counter()  # (repository, what it asks for), just what it asks for, "GitHub" or "storage": how many failed in a row
        self.down = {}  # and which of those is down
        self.over = None  # why nothing more can be read, whatever the address
        self.count = {"charged": 0, "free": 0, "kept": 0}
        self.behind = Behind()
        self.stopped = False

    def tell(self, text):
        print("gh-cache read: " + text, file=sys.stderr, flush=True)

    def next(self):
        """The next address, and what is down that it's to try, if any. None once it was stopped."""
        with self.lock:
            while True:
                if self.stopped:
                    return None, None
                for what in self.down.values():
                    if what.aside and (self.over or not what.trying and time.time() >= what.due):
                        what.trying = True
                        where = min(what.aside, key=lambda this: (what.turns[this], random.random()))  # each repository in turn, so that a broken one doesn't hide the others
                        what.turns[where] += 1
                        those = what.aside[where]
                        address = those.pop(random.randrange(len(those)))
                        if not those:
                            del what.aside[where]
                        return address, what
                if self.waiting:
                    return self.waiting.popleft(), None
                if self.last and not any(what.aside or what.trying for what in self.down.values()):
                    return self.last.popleft(), None
                self.lock.wait(.5)

    def stop(self, threads):
        """Ask for nothing more. What's under way gets a few seconds, because GitHub may have counted it."""
        self.stopped, self.over = True, self.over or STOPPED
        until = time.time() + 3
        for thread in threads:
            thread.join(max(0, until - time.time()))

    def put_aside(self, address, where, what):
        with self.lock:
            what = self.down.get(what)
            (what.aside.setdefault(where, []) if what and not what.gone else self.waiting).append(address)

    def failed(self, what, why):
        with self.lock:
            self.failing[what] += 1
            if self.failing[what] >= CONNECTIONS * (1 if what == "storage" or what and isinstance(what[-1], tuple) else 4) and what not in self.down:
                self.down[what] = types.SimpleNamespace(why=why, aside={}, turns=collections.Counter(), tried=0, due=time.time() + 1, trying=False, gone=False)

    def works(self, *those):
        with self.lock:
            for this in those:
                self.failing.pop(this, None)
                what = self.down.pop(this, None)
                if what:
                    back = [a for those in what.aside.values() for a in those]
                    random.shuffle(back)
                    self.waiting.extend(back)

    def tried(self, what):
        """It was asked for one of those set aside. If that brought an answer, what was down isn't in self.down any more."""
        with self.lock:
            what.trying = False
            what.tried += 1
            what.due = time.time() + (min(5, 1 + what.tried) if what.tried < PROBES else 30)
            if what.tried >= PROBES and not self.waiting and any(this is what for this in self.down.values()):
                what.gone = True
                for those in what.aside.values():
                    self.waiting.extend(those)  # each is now told why it can't be read, and isn't asked for
                what.aside = {}

    def check(self, *those):
        """Whether it's worth asking."""
        with self.lock:
            if self.over:
                raise Unread(self.over)
            for this in those:
                what = self.down.get(this)
                if what and what.gone:
                    raise Unread(what.why)
                if what and not self.mine.trying:
                    raise Later(this)

    def fetch(self, secure, host, path, headers, *what):
        """One answer, all of it. A connection can have closed since it was last used, and GitHub has short faults, so it's tried again.
        While a host can't be reached at all, that doesn't use up tries."""
        lines = self.mine.__dict__
        github, left, tries = host == self.api.netloc, self.mine.tries, self.mine.tries
        what = (*what, "GitHub") if github else what
        while True:
            self.check(*what)
            line = lines.get((secure, host))
            if not line:
                line = http.client.HTTPSConnection(host, timeout=30, context=gh_cache.TRUST) if secure else http.client.HTTPConnection(host, timeout=30)
                lines[secure, host] = line
            away = new = not line.sock
            try:
                if away:
                    line.connect(); line.sock.settimeout(60)
                    away = False
                    self.lost.pop(host, None)
                line.putrequest("GET", path, skip_accept_encoding=True)
                for k, v in headers:
                    line.putheader(k, v)
                line.endheaders()
                answer = line.getresponse()
                body = answer.read()
                self.lost.pop(host, None)
                if answer.status < 500:
                    self.works(*what)
                    return answer, body
                if github:
                    self.note("charged", path)
                why = "answered %d" % answer.status
            except (OSError, http.client.HTTPException) as e:
                line.close(); lines.pop((secure, host))
                if not new and isinstance(e, OSError) and not isinstance(e, socket.timeout):
                    continue  # it had closed since it was last used, which says nothing about this address
                why = "gave no whole answer: " + (str(e) or type(e).__name__)
                if away:
                    with self.lock:
                        gone = time.time() - self.lost.setdefault(host, time.time()) >= AWAY
                        if gone and github:
                            self.over = self.over or "GitHub can't be reached (%s)" % (str(e) or type(e).__name__)
                    if github or not gone:
                        time.sleep(1)
                        continue
                    left = 1
            left -= 1
            if not left:
                break
            time.sleep(tries - left)
        why = ("GitHub " if github else "the storage GitHub keeps this in ") + why
        for this in what:
            self.failed(this, why)
        failure = Unread(why); failure.own = True
        raise failure

    def sign_in_again(self, used):
        """A sign-in can be renewed while a long list is read. When there's no other one, nothing more can be read."""
        with self.lock:
            if self.over or self.headers is not used:
                return
            why = "GitHub refused this sign-in (401). `gh auth status` says what's safe to know about it"
            if not self.proved:
                self.over = why
                return
            try:
                fresh = learn()
            except (OSError, RuntimeError) as e:
                self.over = "GitHub refused this sign-in (401), and there's no other: %s" % e
                return
            if fresh == used:
                self.over = why
            else:
                self.headers, self.proved = fresh, False

    def log_key(self, path):
        """What a job's log is kept under."""
        return LOG.fullmatch(path) and gh_cache.named(["log", path] + [v for k, v in self.headers if k.lower() == "authorization"])

    def has(self, path):
        """Whether it's here for good, so that GitHub needn't be asked."""
        key = self.log_key(path)
        return bool(key) and os.path.exists(os.path.join(gh_cache.STORE, key))

    def ask(self, path, before=()):
        """GitHub's answer for one address: status, headers with small letters, body. Kept, looked up and written down as gh_cache.py does.
        before: the addresses that led here, by what a log is kept under."""
        (whose, where, asks), signed_in = kind_of(path), 0
        kind = whose, asks
        while True:
            headers = self.headers
            said = lambda name: "\n".join(v for k, v in headers if k.lower() == name.lower())
            # A job has no log here until it has ended, and then it stays as it is. So a kept one needs no question.
            log = self.log_key(path)
            key = log or gh_cache.named([path] + [said(name) for name in gh_cache.ASKED_WITH])
            old = gh_cache.kept(key)
            if old and log:
                self.note("kept", path, key)
                for name in filter(None, before):
                    self.behind.keep(name, *old)
                return old[0], {k.lower(): v for k, v in old[1]}, gzip.decompress(old[2])
            while time.time() < self.quiet_until and not self.over:
                time.sleep(min(1, max(0, self.quiet_until - time.time())))
            if log:
                self.check("storage")
            tag = [("If-None-Match", {k.lower(): v for k, v in old[1]}["etag"])] if old else []
            # There are two counters, and nothing says which one an address is on. So once one is used up, each owner's addresses
            # of each kind find out with one call, which isn't counted.
            with self.first[kind] if self.refused and kind not in self.answered else contextlib.nullcontext():
                until, why = self.refused.get(kind, (0, ""))
                if time.time() < until:
                    raise Unread(why)
                answer, body = self.fetch(self.api.scheme == "https", self.api.netloc, path, headers + tag, (where, asks), asks)
                got = {k.lower(): v for k, v in answer.getheaders()}
                if answer.status in (403, 429) and got.get("x-ratelimit-remaining") == "0":
                    self.note("refused", path, None, got.get("x-ratelimit-resource", ""), got.get("x-ratelimit-reset", ""))
                    reset = int(got.get("x-ratelimit-reset") or time.time() + 60)
                    why = "GitHub's allowance for these is used up until %s UTC" % time.strftime("%H:%M:%S", time.gmtime(reset))
                    self.refused[kind] = reset + 1, why
                    raise Unread(why)
            if answer.status == 304 and old:
                self.answered.add(kind)
                self.pauses, self.proved = 0, self.proved or headers is self.headers
                self.note("free", path, key)
                return old[0], {**{k.lower(): v for k, v in old[1]}, **got}, self.text(old[2], dict((k.lower(), v) for k, v in old[1]))
            text = self.text(body, got)
            self.note("charged", path)
            if answer.status in (403, 429) and ("retry-after" in got or b"secondary rate limit" in text):
                wait = int(got["retry-after"]) if got.get("retry-after", "").isdigit() else 60
                with self.lock:
                    if time.time() >= self.quiet_until:
                        self.pauses += 1
                        if self.pauses > PAUSES:
                            self.over = "GitHub asked for %d pauses in a row and gave nothing in between" % PAUSES
                        else:
                            self.tell("GitHub asked for a pause of %d seconds, so it waits and then goes on" % wait)
                    self.quiet_until = max(self.quiet_until, time.time() + wait)
                continue
            if answer.status == 401 and b"Bad credentials" in text:
                signed_in += 1
                if signed_in > TRIES:
                    raise Unread("GitHub refused each sign-in for it (401)")
                self.sign_in_again(headers)
                if self.over:
                    raise Unread(self.over)
                continue
            self.pauses = 0
            self.answered.add(kind)
            if headers is self.headers:
                self.proved = True
            if answer.status in (301, 302, 307, 308) and "location" in got:
                if len(before) == 5:
                    raise Unread("it leads from one address to the next without end")
                return self.follow(got["location"], (*before, log))
            if answer.status == 200 and "etag" in got and len(body) <= gh_cache.BIGGEST and gh_cache.worth_keeping(body, got.get("content-encoding"), None):
                self.behind.keep(key, 200, [(k, v) for k, v in answer.getheaders() if k.lower() not in gh_cache.PER_HOP], body)
            return answer.status, got, text

    def follow(self, to, names):
        """A renamed repository's new address, or the storage a log is in, which must not get the sign-in."""
        at = urlsplit(to)
        path = at.path + ("?" + at.query if at.query else "")
        if at.netloc in ("api.github.com", self.api.netloc):
            return self.ask(path, names)
        answer, body = self.fetch(at.scheme == "https", at.netloc, path, [("User-Agent", "gh-cache"), ("Accept-Encoding", "gzip")], *(["storage"] if names[-1] else []))
        got = {k.lower(): v for k, v in answer.getheaders()}
        text = self.text(body, got)
        if names[-1] and answer.status == 200:
            small = gzip.compress(text, 6)
            for name in filter(None, names if len(small) <= gh_cache.BIGGEST else ()):
                self.behind.keep(name, 200, [("Content-Type", got.get("content-type", "text/plain"))], small)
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
        self.behind.do(gh_cache.note, how, "GET", path, *counter, at=time.time())
        if key:
            self.behind.do(os.utime, os.path.join(gh_cache.STORE, key))

    def read(self, path):
        """What's written out for one address."""
        status, headers, body = self.ask(path)
        if b"\0" in body[:4096]:
            raise Unread("its answer is a file, not text. `gh api` can save it")
        if "json" not in headers.get("content-type", "").lower():
            return {"status": status, "answer": body.decode("utf-8-sig", "replace")}
        whole = json.loads(body) if body.strip() else None
        more = self.after(headers)
        if more and self.paginate and status == 200:
            pages = [whole]
            while more:
                now, headers, body = self.ask(more)
                if now != 200:
                    raise Unread("a further page answered %d" % now)
                pages.append(json.loads(body)); more = self.after(headers)
            whole = joined(pages)
        return {"status": status, **({"next": more} if more else {}), "answer": whole}

    def after(self, headers):
        found = re.search(r'<https?://[^/>]+(/[^>]*)>;\s*rel="next"', headers.get("link", ""))
        return found and found[1]


def joined(pages):
    """The pages as one answer. Some repeat what isn't paged on each page, as a commit with many files does with its parents."""
    first = pages[0]
    if all(isinstance(page, list) for page in pages):
        return strung(pages)
    if not all(isinstance(page, dict) for page in pages):
        raise Unread("its pages can't be joined")
    whole = {}
    for name in dict.fromkeys(name for page in pages for name in page):
        values = [page[name] for page in pages if name in page]
        if all(value == values[0] for value in values):
            whole[name] = values[0]
        elif all(isinstance(value, list) for value in values):
            whole[name] = strung(values)
        elif name == "total_count":
            whole[name] = values[-1]  # something was added while the pages were read
        elif name == "incomplete_results":
            whole[name] = any(values)
        else:
            raise Unread("its pages can't be joined, because they differ in %s" % name)
    return whole


def strung(lists):
    """One list. When something is added while the pages are read, the last of one page comes again as the first of the next."""
    whole, seen = [], set()
    for items in lists:
        for item in items:
            if isinstance(item, dict) and item.get("node_id"):
                this = item["node_id"], item.get("url") or json.dumps(item)
                if this in seen:
                    continue
                seen.add(this)
            whole.append(item)
    return whole


def addresses(lines, paginate):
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
        if paginate and not LOG.fullmatch(path) and not re.search(r"[?&]per_page=[^&]", path):
            path += ("&" if "?" in path else "?") + "per_page=100"  # as gh does, so each finds what the other kept
        found[line] = path
    return found


class Answers:
    """The answers file. Another run can be adding to it, so each looks at what's new there before it asks or writes, and neither waits
    for the other. A newer answer is added below the one it replaces, and that one goes at the end."""
    START = b'{"address": "'

    def __init__(self, name, paginate):
        self.name, self.shown, self.paginate = os.path.realpath(name), name, paginate
        if os.path.exists(self.name) and not os.path.isfile(self.name):
            raise ValueError("%s isn't a file" % name)
        self.lock = threading.Lock()
        self.forget()
        with self.lock, self.opened():
            pass

    def forget(self):
        self.which, self.end = None, 0  # which file this was, and how much of it has been looked at
        self.good, self.last, self.replaced = set(), {}, False  # last: where each address's newest line starts

    @contextlib.contextmanager
    def opened(self):
        """The file, looked at to its end, while no other run writes to it."""
        while True:
            with open(self.name, "a+b") as f:
                fcntl.flock(f, fcntl.LOCK_EX)
                is_now, this = os.stat(self.name), os.fstat(f.fileno())
                if (is_now.st_dev, is_now.st_ino) != (this.st_dev, this.st_ino):
                    continue  # another run has just put a tidied one in its place
                if self.which != this.st_ino or this.st_size < self.end:
                    self.forget(); self.which = this.st_ino
                self.look(f)
                yield f
                return

    def look(self, f):
        f.seek(self.end)
        for line in f:
            try:
                said = json.loads(line)
                address, good = said["address"], said["status"] == 200 and not (self.paginate and "next" in said)
                whole = isinstance(address, str) and "answer" in said
            except (ValueError, KeyError, TypeError) as e:
                if isinstance(e, ValueError) and not line.endswith(b"\n") and (line.startswith(self.START) or (self.end and self.START.startswith(line))):
                    f.truncate(self.end)  # an earlier run was stopped here
                    return
                whole = False
            if not whole:
                raise ValueError("%s holds something else than answers from this, so it's left alone" % self.shown)
            if not line.endswith(b"\n"):
                os.write(f.fileno(), b"\n")
                line += b"\n"
            self.saw(address, good, len(line))

    def saw(self, address, good, length):
        self.replaced = self.replaced or address in self.last
        self.last[address] = self.end
        self.end += length
        (self.good.add if good else self.good.discard)(address)

    def has(self, address):
        if self.lock.acquire(blocking=False):  # when it's taken, an answer is being added, and that looks at what's new too
            try:
                now = os.stat(self.name)
                if (now.st_ino, now.st_size) != (self.which, self.end):
                    with self.opened():
                        pass
            finally:
                self.lock.release()
        return address in self.good

    def add(self, answers):
        with self.lock, self.opened() as f:
            for address, good, line in answers:
                if address in self.good:
                    continue
                try:
                    rest = memoryview(line)  # with no buffer between, or what didn't fit would be written after all when the file is closed
                    while rest:
                        rest = rest[os.write(f.fileno(), rest):]
                except OSError:
                    os.ftruncate(f.fileno(), self.end)
                    raise
                self.saw(address, good, len(line))

    def tidy(self):
        """One line for each address, its newest."""
        with self.lock, self.opened() as f:
            if not self.replaced:
                return
            fd, new = tempfile.mkstemp(dir=os.path.dirname(self.name), prefix=".gh-cache-")
            try:
                with os.fdopen(fd, "wb") as to:
                    newest, at = set(self.last.values()), 0
                    f.seek(0)
                    for line in f:
                        if at in newest:
                            to.write(line)
                        at += len(line)
                shutil.copymode(self.name, new); os.replace(new, self.name)
            finally:
                if os.path.exists(new):
                    os.unlink(new)


def written(address, said):
    """An answer's line. Half of a character pair can't be written as it is, and then the line has it as JSON's \\u."""
    said = {"address": address, **said}
    try:
        return json.dumps(said, ensure_ascii=False).encode() + b"\n"
    except UnicodeEncodeError:
        return json.dumps(said).encode() + b"\n"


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
            wanted = addresses(f, paginate)
        file = Answers(out, paginate) if out else None
        done = file.good & set(wanted) if file else set()
        to_do = [a for a in wanted if a not in done]
        if done:
            print("gh-cache read: %s already has %d of these, which aren't asked for again" % (out, len(done)), file=sys.stderr)
        if not to_do:
            if file:
                file.tidy()
            return 0
        if any(os.environ.get(n) for n in ("HTTPS_PROXY", "https_proxy", "ALL_PROXY", "all_proxy")):
            raise RuntimeError("it can't ask through a proxy, and one is set here")
        os.makedirs(gh_cache.STORE, 0o700, exist_ok=True)
        gh_cache.TIP, gh_cache.TRUST = False, gh_cache.trusted()
        reader = Reader(paginate)
    except (OSError, ValueError, RuntimeError) as e:
        print("gh-cache read: %s" % e, file=sys.stderr)
        return 2

    def tidy():
        try:
            gh_cache.tidy(now=len(to_do) > 100)
        except Exception:
            pass
    threading.Thread(target=tidy, daemon=True).start()  # nobody waits for it

    answers = queue.SimpleQueue()
    reader.waiting.extend(sorted(to_do, key=lambda a: not reader.has(wanted[a])))  # first what's here, which no refusal or pause can hold up

    def work():
        while True:
            while answers.qsize() > 64 and not reader.stopped:
                time.sleep(.05)  # for the answers file, or whoever reads the output, to catch up
            address, what = reader.next()
            if not address:
                return
            again = address in reader.once
            reader.mine.trying, reader.mine.tries = bool(what), 1 if what or again else TRIES
            try:
                if file and file.has(address):  # another run has read it since
                    answers.put((address, None, None))
                    continue
                said = reader.read(wanted[address])
                answers.put((address, (said["status"], paginate and "next" in said, written(address, said)), None))
            except Later as e:
                reader.put_aside(address, kind_of(wanted[address])[1], e.args[0])
            except Unread as e:
                if e.own and not again:
                    reader.once.add(address)
                    reader.last.append(address)
                else:
                    answers.put((address, None, str(e)))
            except Exception as e:
                answers.put((address, None, "%s: %s" % (type(e).__name__, e)))
            finally:
                if what:
                    reader.tried(what)

    reading, stops = [True], []

    def stop(*_):
        stops.append(time.time())
        if len(stops) == 1 and reading:
            raise KeyboardInterrupt
        if stops[-1] - stops[0] > 2:  # one stop can arrive as two signals, but who asks again later wants it to end now
            os._exit(130)
    for name in (signal.SIGTERM, signal.SIGINT):
        if signal.getsignal(name) != signal.SIG_IGN:
            signal.signal(name, stop)
    unread = dict.fromkeys(to_do, STOPPED)
    status, odd, some = 0, {}, []
    threads = [threading.Thread(target=work, daemon=True) for _ in range(min(CONNECTIONS, len(to_do)))]

    def take():
        """Write out some answers. All there are at once, because opening the file can take longer than writing to it."""
        if file:
            file.add([(address, said[0] == 200 and not said[1], said[2]) for address, said, _ in some if said])
        while some:
            address, said, why = some[0]
            if said and not file:
                sys.stdout.buffer.write(said[2]); sys.stdout.buffer.flush()
            if said and said[0] != 200:
                odd[said[0]] = odd.get(said[0], 0) + 1
            if why:
                unread[address] = why
            else:
                unread.pop(address, None)
            some.pop(0)

    try:
        for thread in threads:
            thread.start()
        told, n = time.time(), 0
        while n < len(to_do):
            some.append(answers.get())
            while not answers.empty():
                some.append(answers.get())
            n += len(some)
            take()
            if time.time() - told > 60:
                told = time.time()
                reader.tell("%d of %d so far" % (n, len(to_do)))
        reading.clear()
    except KeyboardInterrupt:
        status = 130
        reader.stop([t for t in threads if t.ident])
        while not answers.empty():
            some.append(answers.get())
        if file:  # whoever reads the output may be gone or stuck, and what's kept is free to read again
            try:
                take()
            except (OSError, ValueError):
                pass
    except (OSError, ValueError) as e:
        reading.clear()
        reader.stop(threads)
        unread = {a: "the answers couldn't be written: %s" % e if w == STOPPED else w for a, w in unread.items()}
    if file:
        try:
            file.tidy()
            unread = {a: w for a, w in unread.items() if a not in file.good}
        except (OSError, ValueError) as e:
            reader.tell("%s couldn't be tidied: %s" % (out, e))
    reader.behind.finish()
    status = 130 if stops else status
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
                f.write("\n".join(sorted(unread, key=lambda a: a in reader.once)) + "\n")  # what failed by itself can't keep the rest from being read
            again = ["gh-cache", "read"] + ["--paginate"] * paginate + (["-o", out] if out else []) + [left]
            reader.tell("all %d are in %s. To go on: %s" % (len(unread), left, " ".join(shlex.quote(a) for a in again)))
        except OSError:
            pass
    return status


if __name__ == "__main__":
    code = main(sys.argv[1:])
    try:
        sys.stdout.flush()
    except OSError:
        pass
    os._exit(code)  # a thread can still be waiting for GitHub
