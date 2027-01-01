"""waiting.py <command that runs gh> issue comment ...: posts it as asked, then says so when the issue is still marked `waiting`.

Nobody starts on an issue with that label. On 1 January 2027 an agent posted the result ourostack/.github#729 waited for and left the
label on, because nothing told it. The comment goes first, with gh's own input, output, exit code and signals. Then GitHub is asked
once, for 10 seconds at most, and anything slow, refused or not understood means that nothing is said. What's said, and about which
issues, is in waiting.jq, which is also used without Python. Only gh can run that, so gh asks.
"""
import errno, os, signal, stat, sys, threading  # no others before gh starts: on a busy Mac, loading what only the lookup needs took 10 seconds

SECONDS = 10  # a caller with a time limit of its own may take a comment that ends late for one that failed, and post it again
API = {"-X": "--method", "-f": "--raw-field", "-F": "--field", "-H": "--header", "-q": "--jq", "-t": "--template", "-p": "--preview"}
COMMENT = {"-b": "--body", "-F": "--body-file", "-R": "--repo"}

# Runs a command that ends, with all it started, when this process does, however that ends: its standard input is then closed.
TIED = 'exec 3<&0; (read -r x <&3; kill -9 0) >/dev/null 2>&1 & exec "$@" 3<&- </dev/null'


def parse(args, names, others):
    """The words, and each flag with its value, in any of the ways gh takes them. A flag's value is never read as a flag."""
    words, given, rest, valued = [], [], iter(args), set(names.values()) | set(others)
    for arg in rest:
        if arg == "--":
            words += rest
        elif arg.startswith("--"):
            name, equals, value = arg.partition("=")
            given.append((name, value if equals else next(rest, "") if name in valued else "true"))
        elif arg.startswith("-") and arg != "-":
            for at, letter in enumerate(arg[1:], 2):
                name = names.get("-" + letter)
                if name or arg[at:at + 1] == "=":
                    given.append((name or "-" + letter, arg[at:].lstrip("=") or (next(rest, "") if name else "")))
                    break
                given.append(("-" + letter, "true"))
        else:
            words.append(arg)
    return words, given


def comment(args):
    """What this command posts a comment to, and its flags, or None when it does something else."""
    if args[0] == "api":
        words, given = parse(args, API, ("--input", "--hostname", "--cache"))
        last = dict(given)
        method = last.get("--method") or ("POST" if {"--field", "--raw-field", "--input"} & set(last) else "GET")
        posts = len(words) == 2 and "/issues/" in words[1] and method.upper() == "POST"
        target = words[-1]
    else:
        words, given = parse(args, COMMENT, ("--attach",))
        last = dict(given)
        posts = words[:2] == ["issue", "comment"] and len(words) == 3 and not any(
            last.get(flag, "false").lower() not in ("false", "f", "0") for flag in ("--edit-last", "--delete-last", "--web", "-w"))
        target = words[-1]
    return (target, given) if posts and not {"--help", "-h"} & set(last) else None


def read(path, start):
    """A file's text, or None for anything that only one can read, such as a pipe: that is gh's."""
    try:
        if path == "-":
            if start is None or not stat.S_ISREG(os.fstat(0).st_mode):
                return None
            text, at = b"", start
            while True:
                more = os.pread(0, 1 << 16, at)  # leaves gh's place in it alone
                if not more:
                    return text.decode("utf-8", "replace")
                text, at = text + more, at + len(more)
        if stat.S_ISREG(os.stat(path).st_mode):
            with open(path, encoding="utf-8", errors="replace") as file:
                return file.read()
    except OSError:
        pass
    return None


def body(args, given, start):
    """What the comment says, or None when that can't be seen from here."""
    last = dict(given)
    if args[0] != "api":
        return last["--body"] if "--body" in last else read(last["--body-file"], start) if "--body-file" in last else None
    if "--input" in last:
        import json
        text = read(last["--input"], start)
        return None if text is None else str(json.loads(text).get("body"))
    for name, value in reversed(given):
        if name in ("--field", "--raw-field") and value.startswith("body="):
            value = value[len("body="):]
            return read(value[1:], start) if name == "--field" and value.startswith("@") else value
    return None


def own_time(text):
    """Whether it has a `Look again by:` line of its own. The programs that start work don't read one in code or a quote either."""
    import re
    fence = None
    for line in text.splitlines():
        ticks = re.match(r" {0,3}(`{3,}|~{3,})", line)
        if fence:
            if ticks and ticks[1].startswith(fence) and not line.strip()[len(ticks[1]):]:
                fence = None
        elif ticks:
            fence = ticks[1]
        elif re.match(r"[\s*_-]*look again by\b", line, re.I):
            return True
    return False


def issue(args, target, given):
    """The repository on github.com and the issue's number, or None."""
    import re
    import closest
    last, home = dict(given), ("github.com", "www.github.com")
    if (os.environ.get("GH_HOST") or "github.com").lower() not in home or last.get("--hostname", "github.com").lower() not in home:
        return None
    if args[0] == "api":
        match = re.match(r"(?:https://api\.github\.com)?/?repos/([^/]+)/([^/]+)/issues/(\d+)/comments/?(?:\?.*)?$", target)
        if not match:
            return None
        repo, number, named = match[1] + "/" + match[2], match[3], None
        if re.search(r"[{:]", repo):
            named = closest.address({})
            here = closest.repository({}).split("/")
            repo = "/".join(own if given[0] in "{:" else given for given, own in zip(repo.split("/"), here))
    else:
        link = re.match(r"https?://([^/]+)/([^/]+/[^/]+)/(issues|pull)/(\d+)", target)
        if link:
            return (link[2], link[4]) if link[1].lower() in home and link[3] == "issues" else None
        number = target.lstrip("#")
        if not number.isdigit():
            return None
        repo, named = closest.repository(last), closest.address(last)
    host = re.match(r"(?:[\w+]+://)?(?:[^/@]*@)?([^/:]+)[/:].*/", named or "")  # none in a plain owner/name
    # An address for SSH can name github.com by an alias, and people call one github.com-work.
    return (repo, number) if not host or re.match(r"((www|ssh)\.)?github\.com([-_]|$)", host[1], re.I) else None


def question(real, repo, number, text):
    """gh's arguments and environment to ask about the issue and print the note, if any."""
    import json
    with open(os.path.join(os.path.dirname(os.path.abspath(__file__)), "waiting.jq"), encoding="ascii") as file:
        words = file.read()
    # gh follows an issue that moved, and what was asked about is no longer there.
    here = json.dumps(("https://github.com/%s/issues/%s" % (repo, number.lstrip("0"))).lower())
    program = "select((.html_url // \"\" | ascii_downcase) == %s) | (\n%s\n)" % (here, words)
    env = {name: value for name, value in os.environ.items() if name not in ("WAITING_UNREAD", "GH_FORCE_TTY", "GH_DEBUG", "DEBUG")}
    # A program in front of gh can come back to the cache, which would start Python twice more for this one answer.
    env.update(GH_CACHE_OFF="1", GH_CACHE_FILTERING="1", **({"WAITING_UNREAD": "1"} if text is None else {}))
    return [real, "api", "--hostname", "github.com", "--jq", program, "repos/%s/issues/%s" % (repo, number.lstrip("0"))], env


def run(command):
    """Becomes the command, with nothing said."""
    try:
        os.execv(command[0], command)
    except OSError as error:
        if error.errno != errno.ENOEXEC:
            raise
        os.execv("/bin/bash", ["/bin/bash"] + command)  # a script without a #! line, which only a shell can start


def main(command):
    cached = command[1:3] == ["-I", "-S"]  # gh_cache.py in between, as for any other `gh api`
    real, args = command[4 if cached else 0], command[5 if cached else 1:]
    sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
    os.environ["GH_CACHE_TOLD"] = "1"  # a program that picks the account can call this again for the same comment. That one says nothing
    try:
        errors, nowhere = os.fstat(2), os.stat(os.devnull)
        asked = comment(args) if (errors.st_dev, errors.st_ino) != (nowhere.st_dev, nowhere.st_ino) else None
        import subprocess
        import rerun
    except Exception:
        asked = None
    if not asked:
        run(command)
    try:
        start = os.lseek(0, 0, os.SEEK_CUR)
    except OSError:
        start = None
    try:
        child, before = rerun.start(command[0], command[1:])
    except Exception:
        run(command)
    guard = watch(child.pid)
    posted = threading.Event()

    def look():
        try:
            text = body(args, asked[1], start)
            if text is not None and ("<!-- ouro-claim" in text or own_time(text)):
                return
            where = issue(args, *asked)
            if not where:
                return
            ask, env = question(real, *where, text)
            posted.wait()
            lookup = subprocess.Popen(["/bin/sh", "-c", TIED, "sh"] + ask, env=env, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                      stderr=subprocess.DEVNULL, start_new_session=True)
            said = lookup.stdout.read().decode("utf-8", "replace")  # communicate() would close its input
            if lookup.wait() == 0 and said:
                rerun.tell(said[:-1])  # from here, because an error stream that's full and that nobody reads would hold it for ever
        except Exception:
            pass
    looking = threading.Thread(target=look, daemon=True)
    try:
        looking.start()
    except RuntimeError:
        pass
    status = child.wait()
    if guard:
        os.kill(guard, signal.SIGKILL)
        os.waitpid(guard, 0)
    if status < 0:
        rerun.end(child, before)

    def stop(*_):
        os._exit(status)  # without waiting for a lookup that's still going, which ends with this
    # The comment is there, so a signal from here on ends only the lookup: ending by it would make the comment look failed.
    for s in before:
        signal.signal(s, signal.SIG_IGN if before[s] == signal.SIG_IGN else stop)
    if status == 0:
        posted.set()
        if looking.ident:  # it started
            looking.join(SECONDS)
    stop()


def watch(gh):
    """Ends gh if this process is killed outright, as closest.py does: gh would post what the caller takes for failed."""
    try:
        ours, theirs = os.pipe()
        guard = os.fork()
    except OSError:  # no room for one, and gh is already posting
        return None
    if guard == 0:
        signal.pthread_sigmask(signal.SIG_BLOCK, (signal.SIGINT, signal.SIGTERM, signal.SIGHUP, signal.SIGQUIT))
        os.close(theirs)
        os.read(ours, 1)  # returns once this process has gone
        os.kill(gh, signal.SIGKILL)
        os._exit(0)
    return guard


if __name__ == "__main__":
    main(sys.argv[1:])
