"""closest.py <real gh> issue create ...: shows the open issues closest to the one being filed, then runs the real gh.

The list goes to the error stream, before gh runs, so the new issue's link is still the last line and all of the output.
It never stops a filing: without a title, or when the search is slow, refused or empty, gh files with nothing said.
Afterwards it says so when no link came back: while GitHub blocks our account from posting, gh can print none and exit 0.
"""
import json, os, re, signal, subprocess, sys

OURS = "ourostack"  # searched whole; anywhere else, only the repository being filed in
SHOWN, OWN = 5, 3
SECONDS = 15


def flags(args):
    """The flags given, by the names used here, in any of the ways gh takes them. A flag's value is never read as a flag."""
    names = {"-t": "--title", "-b": "--body", "-F": "--body-file", "-R": "--repo", "-w": "--web", "-e": "--editor", "-h": "--help"}
    given, rest = {}, iter(args)
    for a in rest:
        if a == "--":
            break
        if a.startswith("--"):
            name, equals, value = a.partition("=")
        else:
            name, equals, value = a[:2], a[2:], a[2:].lstrip("=")
        name = names.get(name, name)
        if name.startswith("-"):
            given[name] = value if equals or name in ("--web", "--editor", "--help") else next(rest, None)
    return given


def address(given):
    """The repository as it's written in the flag, GH_REPO, or the folder's remotes in the order gh looks at them."""
    named = given.get("--repo") or os.environ.get("GH_REPO")
    if not named:
        lines = subprocess.run(["git", "config", "--get-regexp", r"^remote\..*\.(url|gh-resolved)$"], stdin=subprocess.DEVNULL, capture_output=True, text=True, timeout=5).stdout.splitlines()
        urls, chosen = {}, None
        for line in lines:
            key, _, value = line.partition(" ")
            remote, _, kind = key[len("remote."):].rpartition(".")
            if kind == "url":
                urls.setdefault(remote, value)
            else:
                chosen = remote if value == "base" else chosen
                named = named or (value if "/" in value else None)
        if not named:
            order = [chosen, "upstream", "github", "origin"] + sorted(urls)
            named = next(urls[r] for r in order if r in urls)
    return named


def repository(given):
    """owner/name of that one."""
    return re.search(r"([\w.-]+/[\w.-]+?)(?:\.git)?/?$", address(given))[1]


def query(title, repo):
    # A quote, a bracket or OR in the title turns GitHub's search by meaning off, a colon can make a filter of a word, and a
    # query much past 200 characters is refused.
    words = re.sub(r"[^\w\s'.,/#-]|(?<!\S)-+|\b(?:AND|OR|NOT)\b", " ", title)
    words = " ".join(words.split())[:180]
    where = "org:" + OURS if repo.split("/")[0].lower() == OURS else "repo:" + repo
    return words and "%s is:issue is:open %s" % (words, where)


def closest(real, title, repo):
    q = query(title, repo)
    if not q:
        return []
    r = subprocess.run([real, "api", "-X", "GET", "search/issues", "-f", "search_type=hybrid", "-f", "per_page=30", "-f", "q=" + q],
                       stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=SECONDS)
    return nearest(json.loads(r.stdout)["items"] if r.returncode == 0 else [], repo)


def nearest(found, repo):
    # GitHub often puts other repositories' issues above the one here that covers this, so a few from here follow its first five.
    own = [i for i in found if i["repository_url"].lower().endswith("/repos/" + repo.lower())][:OWN]
    return found[:SHOWN] + [i for i in own if i not in found[:SHOWN]]


def note(issues):
    lines = ["Your issue is being filed. What's new about it? One of these open issues may already cover it, so read any that looks close",
             "before you move on:", ""]
    for i in issues:
        lines += ["  " + "".join(c if c.isprintable() else " " for c in i["title"]), "    " + i["html_url"]]
    lines += ["", "If one covers it, comment there with whatever yours adds, then close yours:",
              "  gh issue close <the link below> --duplicate-of <that issue's link>",
              "If none does, leave yours open. Sharing a topic isn't enough: it has to be the same problem.", ""]
    return "\n".join(lines)


def file(real, args):
    """Runs gh, passes its output on, and gives its exit code, or 1 when it says it worked and gives no link."""
    signals = (signal.SIGINT, signal.SIGTERM, signal.SIGHUP, signal.SIGQUIT)
    held = signal.pthread_sigmask(signal.SIG_BLOCK, signals)  # as in rerun.py: a signal waits until it can be passed on
    try:
        gh = subprocess.Popen([real] + args, stdout=subprocess.PIPE, close_fds=False,  # --body-file <(...) is an open file this process was given
                              preexec_fn=lambda: signal.pthread_sigmask(signal.SIG_SETMASK, held))
    except BaseException:
        signal.pthread_sigmask(signal.SIG_SETMASK, held)
        raise
    # A caller's timeout can kill this outright. Without the guard gh would go on, and file what the caller takes for failed.
    try:
        ours, theirs = os.pipe()
        guard = os.fork()
    except OSError:  # no room for one, and gh is already filing
        guard = None
    if guard == 0:
        os.close(theirs)
        os.read(ours, 1)  # returns once this process has gone
        os.kill(gh.pid, signal.SIGKILL)
        os._exit(0)
    for s in signals:
        signal.signal(s, lambda number, _: gh.send_signal(number))
    signal.pthread_sigmask(signal.SIG_SETMASK, held)
    out = gh.stdout.read()
    if guard:
        os.kill(guard, signal.SIGKILL)
        os.waitpid(guard, 0)
    code = gh.wait()
    try:
        sys.stdout.buffer.write(out)
        sys.stdout.flush()
    except (AttributeError, OSError):
        pass
    if code == 0 and not re.search(rb"https?://\S+/issues/\d+", out):
        code = 1
        if sys.stderr:
            print("NOT FILED: GitHub gave no link for this issue, so it most likely doesn't exist. If GitHub has blocked our account from\n"
                  "posting, that ends by itself, often within the hour, and editing an old comment still works meanwhile. Look for the issue\n"
                  "by its title before you file it again.", file=sys.stderr)
    return code if code >= 0 else 128 - code


def main(real, args):
    given = {}
    try:
        given = flags(args)
        if given.get("--title") and sys.stderr and not {"--web", "--help"} & set(given):
            issues = closest(real, given["--title"], repository(given))
            if issues:
                print(note(issues), file=sys.stderr, flush=True)
    except Exception:
        pass
    # With a title and a body gh asks nothing, except of a person at a terminal who has set it to, so they keep gh as it is.
    person = all(s and s.isatty() for s in (sys.stdin, sys.stdout))
    if not person and given.get("--title") and {"--body", "--body-file"} & set(given) and not {"--web", "--editor", "--help"} & set(given):
        sys.exit(file(real, args))
    os.execv(real, [real] + args)


if __name__ == "__main__":
    main(sys.argv[1], sys.argv[2:])
