"""rerun.py <real gh> run rerun ...: starts the rerun, then shows what failed last time and the open issues closest to it.

The rerun starts first, exactly as asked, and keeps its output, exit code and signals. The rest goes to the error stream, takes
20 seconds at most, and says nothing when a lookup is slow, refused or empty. It asks GitHub itself: on a busy Mac, starting gh
for each of the six or so questions took a minute.
"""
import json, os, re, shlex, signal, subprocess, sys, urllib.parse, urllib.request
from datetime import datetime

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import closest

API = os.environ.get("GH_CACHE_API", "https://api.github.com")  # the tests put their own server here
SECONDS = 20
TIME = "exceeded the maximum execution time"
SHOWN = 3
ENDED = 5     # cancelled jobs asked about: when one shard fails, GitHub may cancel dozens
PASSED = 3    # earlier runs looked through for the job's usual times
OVER = 60     # seconds more than usual that a finished step took, and at least half of what the one cut off did, to be named before it
REPORTER = 60  # seconds: a job that starts after another failed, and fails sooner than this, only reports that failure


class Late(Exception):
    """The 20 seconds are over."""


class GitHub:
    def __init__(self, token):
        self.token = token

    def read(self, path, **query):
        q = urllib.request.Request(API + path + ("?" + urllib.parse.urlencode(query) if query else ""), headers={"User-Agent": "gh-cache"})
        q.add_unredirected_header("Authorization", "token " + self.token)  # a log is a redirect to another company's storage
        with urllib.request.urlopen(q, timeout=SECONDS) as answer:
            return answer.read()

    def ask(self, path, **query):
        return json.loads(self.read(path, **query))

    def jobs(self, path):
        found = []
        for page in range(1, 6):
            got = self.ask(path, per_page=100, page=page)["jobs"]
            found += got
            if len(got) < 100:
                break
        return found


def target(github, args):
    """The repository, the run and the one job if any that a rerun command names, or None."""
    if args[:2] == ["run", "rerun"]:
        given, runs, rest = {}, [], iter(args[2:])
        for arg in rest:
            if arg in ("--help", "-h"):
                return None
            if arg in ("-R", "--repo", "-j", "--job"):
                given[{"-R": "--repo", "-j": "--job"}.get(arg, arg)] = next(rest, None)
            elif arg.startswith(("--repo=", "--job=")):
                name, value = arg.split("=", 1)
                given[name] = value
            elif arg.startswith(("-R", "-j")):
                given[{"-R": "--repo", "-j": "--job"}[arg[:2]]] = arg[2:].lstrip("=")
            elif not arg.startswith("-"):
                runs.append(arg)
        repo = closest.repository(given)
        return at(github, repo, runs[0] if runs else None, given.get("--job"))
    for arg in args[1:]:
        match = re.search(r"(?:^|/)repos/([^/]+)/([^/]+)/actions/(runs|jobs)/(\d+)/rerun(?:-failed-jobs)?(?:\?.*)?$", arg)
        if match:
            owner, name, kind, number = match.groups()
            repo = closest.repository({}) if "{" in owner + name else owner + "/" + name
            return at(github, repo, number, None) if kind == "runs" else at(github, repo, None, number)
    return None


def at(github, repo, run, job):
    if job:
        run = github.ask("/repos/%s/actions/jobs/%s" % (repo, job))["run_id"]
    return (repo, str(run), job and str(job)) if str(run).isdigit() else None


def clean(text):
    text = re.sub(r"\x1b\[[0-9;?]*[ -/]*[@-~]", "", str(text))
    return "".join(c if c.isprintable() else " " for c in text).strip()


def error_line(text, step):
    """The last error in a job's log that this step wrote: a cleanup step after it can log errors of its own."""
    every, its, during = [], [], False
    for line in text.decode("utf-8", "replace").splitlines():
        when = re.match(r"\ufeff?(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d)\S*\s?", line)
        if when:
            line = line[when.end():]
            during = (step.get("started_at") or "")[:19] <= when[1] <= (step.get("completed_at") or "9")[:19]
        every.append(clean(line))
        if during:
            its.append(clean(line))
    return error_in(its) or error_in(every)


def error_in(lines):
    marked = [line.partition("##[error]")[2].strip() for line in lines if "##[error]" in line]
    useful = [line for line in marked if not re.match(r"Process completed with exit code \d+\.?$", line)]
    said = [line for line in lines if "##[" not in line and re.search(r"\b(error|failed|failure|timed out)\b", line, re.I)]
    return (useful or said or marked or [""])[-1][:300]


def moment(text):
    return datetime.strptime(text, "%Y-%m-%dT%H:%M:%SZ")


def took(what):
    if not what.get("started_at") or not what.get("completed_at"):
        return 0
    return max(0, (moment(what["completed_at"]) - moment(what["started_at"])).total_seconds())


def spell(seconds):
    minutes, seconds = divmod(int(seconds), 60)
    return " ".join(([str(minutes) + " min"] if minutes else []) + ([str(seconds) + " s"] if seconds or not minutes else []))


def notes(github, repo, job):
    """What GitHub itself says about a job: that it ran out of time, or lost its machine."""
    return [clean(n.get("message") or "") for n in github.ask("/repos/%s/check-runs/%s/annotations" % (repo, job["id"]))]


def usual(github, repo, run, name):
    """How long each step of this job took in the last run that passed before this one."""
    for run in github.ask("/repos/%s/actions/workflows/%s/runs" % (repo, run["workflow_id"]), status="success", created="<" + run["created_at"], per_page=PASSED)["workflow_runs"]:
        for job in github.jobs("/repos/%s/actions/runs/%s/jobs" % (repo, run["id"])):
            if job["name"] == name and job["conclusion"] == "success":
                return {s["name"]: took(s) for s in job["steps"]}
    return None


def slowest(github, repo, run, job):
    """The step that used up the time. GitHub marks the one that was running when it ran out, which is often a later one."""
    before = usual(github, repo, run, job["name"])
    extra = lambda s: took(s) - (before or {}).get(s["name"], 0)
    done = max((s for s in job["steps"] if s["conclusion"] == "success"), key=extra, default=None)
    most = max(job["steps"], key=extra)
    step = done if done and before is not None and extra(done) >= max(OVER, extra(most) / 2) else most
    said = 'ran out of time. "%s" took %s' % (clean(step["name"]), spell(took(step)))
    if step["name"] in (before or {}):
        said += ", and %s in the last run that passed before it" % spell(before[step["name"]])
    return clean(step["name"]), said


def failures(github, repo, run, jobs, only=None):
    """What failed in an attempt, first failure first: a line for each job, and the words to search for."""
    bad, ended, asked = [], [], 0
    for job in sorted(jobs, key=took, reverse=True):
        if job["conclusion"] not in ("cancelled", "timed_out", "failure") or not job.get("completed_at"):
            continue
        ended.append(job["completed_at"])
        steps = [s for s in job.get("steps") or [] if s["conclusion"] == "failure"]
        if job["conclusion"] == "failure" and steps:
            bad.append((job, steps, []))
        elif asked < ENDED:
            asked += 1
            said = notes(github, repo, job)
            if job["conclusion"] != "cancelled" or any(TIME in n for n in said):
                bad.append((job, [], said))
    bad = [b for b in bad if (b[0].get("started_at") or "") < min(ended) or took(b[0]) >= REPORTER]
    bad = [b for b in bad if str(b[0]["id"]) == only] or sorted(bad, key=lambda b: b[0]["completed_at"])
    for job, steps, said in bad[:SHOWN]:
        name = clean(job["name"])
        if job.get("steps") and any(TIME in n for n in said):
            step, said = slowest(github, repo, run, job)
            yield "%s %s." % (name, said), step + " hung"
            continue
        if not steps:
            said = (said or ["GitHub names no step that failed."])[0][:300]
            yield "%s failed: %s" % (name, said), said
            continue
        try:
            error = error_line(github.read("/repos/%s/actions/jobs/%s/logs" % (repo, job["id"])), steps[0])
        except OSError:  # a job that was cut off can have no log
            error = ""
        yield '%s failed in "%s"%s' % (name, ", ".join(clean(s["name"]) for s in steps), error and ": " + error), "%s %s" % (clean(steps[0]["name"]), error)
    if len(bad) > SHOWN:
        yield "%d more jobs failed." % (len(bad) - SHOWN), ""


def notice(github, args):
    found = target(github, args)
    if not found:
        return None
    repo, number, job = found
    base = "/repos/%s/actions/runs/%s" % (repo, number)
    run = github.ask(base)
    # Just after a rerun GitHub can still describe the attempt before it, and that one has ended.
    attempt = run["run_attempt"] if run["status"] == "completed" else max(1, run["run_attempt"] - 1)
    failed = list(failures(github, repo, run, github.jobs(base + "/attempts/%d/jobs" % attempt), job))
    if not failed:
        return None
    issues = closest.nearest(github.ask("/search/issues", search_type="hybrid", per_page=30, q=closest.query(failed[0][1], repo))["items"], repo)
    what, link = failed[0][0].rstrip("."), "%s/attempts/%d" % (clean(run["html_url"]), attempt)
    lines = ["", "The rerun has started. What failed last time:"] + ["  " + line for line, _ in failed]
    lines += ["", "Open issues closest to that:" if issues else "No open issue looks close to that."]
    for issue in issues:
        lines += ["  " + clean(issue["title"]), "    " + clean(issue["html_url"])]
    lines += ["", "If this wasn't your change's fault, add this run to the issue that fits, or file one if none does, so the next agent finds it:",
              "  gh issue comment ISSUE-LINK --body " + shlex.quote("It happened again: %s. %s" % (what, link)),
              "  gh issue create -R %s --title %s --body %s" % (shlex.quote(repo), shlex.quote(what[:200]), shlex.quote("Run: " + link)), ""]
    return "\n".join(lines)


def main(real, args):
    child = subprocess.Popen([real] + args, close_fds=False)  # --input <(...) is an open file this process was given
    signals = (signal.SIGINT, signal.SIGTERM, signal.SIGHUP, signal.SIGQUIT)
    before = {s: signal.signal(s, lambda number, _: child.send_signal(number)) for s in signals}
    elsewhere = os.environ.get("GH_HOST", "github.com") != "github.com" or any(a.startswith("--hostname") for a in args)
    token = None if elsewhere else subprocess.Popen([real, "auth", "token", "--hostname", "github.com"], stdin=subprocess.DEVNULL,
                                                    stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True)
    status = child.wait()
    for s in signals:
        signal.signal(s, before[s])
    if status < 0:
        if -status != signal.SIGKILL:
            signal.signal(-status, signal.SIG_DFL)
        os.kill(os.getpid(), -status)
    if status == 0 and token and sys.stderr:
        def late(*_):
            raise Late
        try:
            signal.signal(signal.SIGALRM, late)
            signal.alarm(SECONDS)
            said = notice(GitHub(token.communicate()[0].strip()), args)
            signal.alarm(0)
            if said:
                print(said, file=sys.stderr, flush=True)
        except (Exception, KeyboardInterrupt):
            pass
    sys.exit(status)


if __name__ == "__main__":
    main(sys.argv[1], sys.argv[2:])
