"""After a successful rerun, show the previous failure and related open issues."""
import json, os, re, shlex, signal, subprocess, sys


def api(real, endpoint, *options):
    return subprocess.run([real, "api", endpoint, *options], stdin=subprocess.DEVNULL,
                          stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=15, check=True).stdout


def target(real, args):
    if args[:2] == ["run", "rerun"]:
        given, positional, rest = {}, [], iter(args[2:])
        for arg in rest:
            if arg in ("--help", "-h"):
                return None
            if arg in ("-R", "--repo", "-j", "--job"):
                given[{"-R": "--repo", "-j": "--job"}.get(arg, arg)] = next(rest, None)
            elif arg.startswith(("--repo=", "--job=")):
                name, value = arg.split("=", 1)
                given[name] = value
            elif arg.startswith(("-R", "-j")) and len(arg) > 2:
                given[{"-R": "--repo", "-j": "--job"}[arg[:2]]] = arg[2:].lstrip("=")
            elif not arg.startswith("-"):
                positional.append(arg)
        repo = closest.repository(given)
        job = given.get("--job")
        run = positional[0] if positional else None
        if job:
            run = json.loads(api(real, "repos/%s/actions/jobs/%s" % (repo, job)))["run_id"]
        if not run or not str(run).isdigit():
            return None
        return repo, str(run)
    if args[:1] == ["api"]:
        for arg in args[1:]:
            match = re.search(r"(?:^|/)repos/([^/]+)/([^/]+)/actions/runs/(\d+)/rerun(?:-failed-jobs)?(?:\?.*)?$", arg)
            if match:
                owner, name, run = match.groups()
                if owner == "{owner}" or name == "{repo}":
                    repo = closest.repository(closest.flags(args[1:]))
                else:
                    repo = owner + "/" + name
                return repo, run
    return None


def clean(text):
    return "".join(c if c.isprintable() else " " for c in str(text)).strip()


def error_line(log):
    lines = log.decode("utf-8", "replace").splitlines()
    errors = [re.sub(r"^.*?##\[error\]", "", line).strip() for line in lines if "##[error]" in line]
    errors = [line for line in errors if not re.match(r"Process completed with exit code \d+\.?$", line)] or [
        re.sub(r"^\d{4}-\d\d-\d\dT\S+\s*", "", line) for line in lines
        if re.search(r"\b(error|failed|failure|timed out)\b", line, re.I) and "##[error]" not in line
    ] or errors
    useful = [line for line in errors if not re.match(r"Process completed with exit code \d+\.?$", line)]
    return clean((useful or errors or [""])[-1])[:500]


def notice(real, args):
    found = target(real, args)
    if not found:
        return
    repo, run = found
    base = "repos/%s/actions/runs/%s" % (repo, run)
    details = json.loads(api(real, base))
    attempt = max(1, int(details["run_attempt"]) - 1)
    pages = json.loads(api(real, base + "/attempts/%d/jobs?per_page=100" % attempt, "--paginate", "--slurp"))
    failures = []
    for page in pages:
        for job in page["jobs"]:
            if job["conclusion"] != "failure":
                continue
            steps = [clean(s["name"]) for s in job["steps"] if s["conclusion"] == "failure"]
            if not steps:
                continue
            error = error_line(api(real, "repos/%s/actions/jobs/%s/logs" % (repo, job["id"])))
            if error:
                failures.append((clean(job["name"]), ", ".join(steps), error))
    if not failures:
        return
    job, step, error = failures[0]
    issues = closest.closest(real, "%s %s %s" % (job, step, error), repo, strict=True)
    lines = ["", "The previous attempt failed:"]
    lines += ["  %s / %s: %s" % failure for failure in failures]
    lines += ["Closest open issues:"]
    for issue in issues:
        lines += ["  %s — %s" % (clean(issue["title"]), clean(issue["html_url"]))]
    if not issues:
        lines += ["  None found."]
    link = clean(details["html_url"])
    body = shlex.quote("Run: " + link)
    title = shlex.quote("%s: %s" % (job, error))
    lines += ["If this wasn't your change's fault, add this run to the issue that fits, or file one: gh issue comment <issue-url> --body %s ; gh issue create -R %s --title %s --body %s" %
              (body, shlex.quote(repo), title, body)]
    print("\n".join(lines), file=sys.stderr, flush=True)


real, args = sys.argv[1], sys.argv[2:]
child = subprocess.Popen([real] + args)


def forward(number, _frame):
    try:
        child.send_signal(number)
    except ProcessLookupError:
        pass


previous = {}
for sig in (signal.SIGINT, signal.SIGTERM, signal.SIGHUP, signal.SIGQUIT):
    previous[sig] = signal.signal(sig, forward)
status = child.wait()
for sig, handler in previous.items():
    signal.signal(sig, handler)
if status < 0:
    signal.signal(-status, signal.SIG_DFL)
    os.kill(os.getpid(), -status)
if status == 0:
    try:
        sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
        import closest
        notice(real, args)
    except Exception:
        pass
sys.exit(status)
