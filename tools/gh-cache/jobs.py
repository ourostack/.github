"""gh-cache jobs [--steps] [<list>]: the jobs of many GitHub Actions runs, a hundred runs to a question.

GitHub's REST answers one run at a time and counts each, which was the biggest use of the allowance our agents share. One GraphQL question
about 100 runs costs about 2 points of 10,000 an hour. A run GraphQL can't give in full is read through REST instead.
"""
import base64, json, os, re, struct, subprocess, sys, time

USAGE = "usage: gh-cache jobs [--steps] [<file with a run's link or API address on each line>]"
RUN = re.compile(r"^(?:https://(?:www\.)?github\.com/|(?:https://api\.github\.com)?/?repos/)?([\w.-]+/[\w.-]+)/actions/runs/([1-9]\d{0,18})(/attempts/\d+)?(?![\w])")
MANY = 100
JOB = "id databaseId name status conclusion startedAt completedAt detailsUrl"
RUNS = """query RunJobs($ids: [ID!]!) { nodes(ids: $ids) { ... on WorkflowRun { checkSuite { status conclusion
  every: checkRuns(first: 1, filterBy: {checkType: ALL}) { totalCount }
  checkRuns(first: 100, filterBy: {checkType: LATEST}) { totalCount nodes { %s } } } } } }""" % JOB
STEPS = """query JobSteps($ids: [ID!]!) { nodes(ids: $ids) { ... on CheckRun { steps(first: 100) { totalCount
  nodes { number name status conclusion startedAt completedAt } } } } }"""


class UsedUp(Exception):
    """The allowance for this kind of call has run out. REST's and GraphQL's are apart, so the other may go on."""


class NoAnswer(Exception):
    """GitHub didn't say which repositories these are. Going on would read every run through REST."""


def gh(*args, sent=None):
    r = subprocess.run(["gh", "api", *args], input=sent, capture_output=True, text=True, errors="replace", env={**os.environ, "GH_CACHE_JOBS": "1"})
    if re.search(r"rate limit", r.stderr, re.I):
        raise UsedUp(r.stderr.strip().split("\n")[0])
    try:
        return json.loads(r.stdout), r.stderr, r.returncode
    except ValueError:
        return None, r.stderr, r.returncode or 1


def node(repository, run):
    """A run's GraphQL id, which GitHub makes from the repository's number and the run's."""
    def number(n):
        return b"\xce" + struct.pack(">I", n) if n < 1 << 32 else b"\xcf" + struct.pack(">Q", n)
    return "WFR_" + base64.urlsafe_b64encode(b"\x93\x02" + number(repository) + number(run)).decode().rstrip("=")


def ask(query, ids):
    """{id: answer}, without those GitHub couldn't give. What it can't answer about many at once, it's asked about in halves."""
    got = {}
    for start in range(0, len(ids), MANY):
        todo = [ids[start:start + MANY]]
        while todo:
            some = todo.pop()
            said, _, _ = gh("graphql", "--input", "-", sent=json.dumps({"query": query, "variables": {"ids": some}}))
            errors = (said or {}).get("errors") or []
            if any(e.get("type") == "RATE_LIMITED" for e in errors):
                raise UsedUp(errors[0].get("message", "API rate limit exceeded"))
            nodes = ((said or {}).get("data") or {}).get("nodes") or [None] * len(some)
            # An error inside one answer leaves a hole in it, so that one doesn't count as given.
            holed = {e["path"][1] for e in errors if len(e.get("path") or []) > 1 and e["path"][0] == "nodes"}
            got.update((i, n) for at, (i, n) in enumerate(zip(some, nodes)) if n and at not in holed)
            gone = {e["path"][1] for e in errors if e.get("type") == "NOT_FOUND" and len(e.get("path") or []) == 2}
            left = [i for at, i in enumerate(some) if i not in got and at not in gone]
            if left and len(some) > 1:
                half = (len(left) + 1) // 2
                todo += [part for part in (left[:half], left[half:]) if part]
    return got


def repositories(names):
    found = {}
    for start in range(0, len(names), MANY):
        some = names[start:start + MANY]
        asked = " ".join("r%d: repository(owner: %s, name: %s) { databaseId }" % (n, *map(json.dumps, name.split("/"))) for n, name in enumerate(some))
        for wait in (1, 3, None):
            said, error, _ = gh("graphql", "--input", "-", sent=json.dumps({"query": "query RunRepositories { %s }" % asked}))
            data = (said or {}).get("data") or {}; errors = (said or {}).get("errors") or []
            if any(e.get("type") == "RATE_LIMITED" for e in errors):
                raise UsedUp("API rate limit exceeded")
            if (data or errors) and all(e.get("type") == "NOT_FOUND" for e in errors):
                break
            if wait is None:
                raise NoAnswer(error.strip().split("\n")[0] or "GitHub gave no answer")
            time.sleep(wait)
        found.update((name, data["r%d" % n]["databaseId"]) for n, name in enumerate(some) if data.get("r%d" % n))
    return found


def timed(item):
    """The fields GraphQL and REST both have, under REST's names and in its words."""
    low = lambda word: word.lower() if word else None
    return {"name": item["name"], "status": low(item["status"]), "conclusion": low(item["conclusion"]),
            "started_at": item["startedAt"], "completed_at": item["completedAt"]}


def through_rest(path, steps):
    """One run's jobs, a call for every 50: GitHub fails on big runs at 100."""
    jobs, page = [], 1
    while True:
        said, error, code = gh("%s/jobs?per_page=50&page=%d" % (path, page))
        if code or not isinstance(said, dict) or "jobs" not in said:
            raise ValueError(error.strip().split("\n")[0] or "GitHub gave no answer")
        jobs += said["jobs"]; page += 1
        if not said["jobs"] or len(jobs) >= said["total_count"]:
            break
    keep = ("id", "html_url", "name", "status", "conclusion", "started_at", "completed_at") + (("steps",) if steps else ())
    return [{k: job.get(k) for k in keep} for job in jobs]


def main(args):
    steps = "--steps" in args
    files = [a for a in args if a != "--steps"]
    if len(files) > 1 or any(a.startswith("-") and a != "-" for a in files):
        print(USAGE, file=sys.stderr); return 2
    try:
        if files and files[0] != "-":
            with open(files[0], encoding="utf-8") as f:
                lines = f.read().split("\n")
        else:
            lines = sys.stdin.read().split("\n")
    except (OSError, UnicodeError) as e:
        print("gh-cache jobs: couldn't read the list: %s" % e, file=sys.stderr); return 2
    wanted = {}  # (repository, run, attempt): the line as it was written
    for line in filter(None, map(str.strip, lines)):
        m = RUN.match(line)
        if not m:
            print("gh-cache jobs: not a run's link or address: %s\n%s" % (line, USAGE), file=sys.stderr); return 2
        wanted.setdefault((m[1], int(m[2]), m[3] or ""), line)
    unread, rest, refused = [], 0, None
    waiting = list(wanted)
    try:
        numbers = repositories(sorted({r for r, _, attempt in wanted if not attempt}))
        ids = {(r, run, a): node(numbers[r], run) for r, run, a in wanted if not a and r in numbers}
        keys = list(wanted)
        for start in range(0, len(keys), MANY):
            some = keys[start:start + MANY]
            got = ask(RUNS, [ids[k] for k in some if k in ids])
            whole = {}
            for k in some:
                suite = (got.get(ids.get(k)) or {}).get("checkSuite")
                # "Latest" leaves out a job with the same name as another, and a rerun has older ones too. Equal counts mean neither.
                if suite and suite["checkRuns"]["totalCount"] == suite["every"]["totalCount"] == len(suite["checkRuns"]["nodes"]):
                    whole[k] = suite["checkRuns"]["nodes"]
            walked = ask(STEPS, [j["id"] for jobs in whole.values() for j in jobs]) if steps else {}
            for k in some:
                jobs = whole.get(k)
                if jobs is not None and steps and any(j["id"] not in walked or walked[j["id"]]["steps"]["totalCount"] > len(walked[j["id"]]["steps"]["nodes"]) for j in jobs):
                    jobs = None
                if jobs is None:
                    try:
                        if refused:
                            raise refused
                        jobs = through_rest("repos/%s/actions/runs/%d%s" % k, steps); rest += 1
                    except (ValueError, UsedUp) as e:
                        refused = e if isinstance(e, UsedUp) else refused
                        unread.append((wanted[k], str(e))); waiting.remove(k); continue
                else:
                    jobs = [{"id": j["databaseId"], "html_url": j["detailsUrl"], **timed(j),
                             **({"steps": [{"number": s["number"], **timed(s)} for s in walked[j["id"]]["steps"]["nodes"]]} if steps else {})} for j in jobs]
                print(json.dumps({"address": wanted[k], "repository": k[0], "run": k[1], "jobs": jobs}, ensure_ascii=False), flush=True)
                waiting.remove(k)
    except (UsedUp, NoAnswer) as e:
        unread += [(wanted[k], str(e)) for k in waiting]
    if rest:
        print("gh-cache jobs: %d of %d runs were read one at a time (reruns, jobs that share a name, over 100 jobs, or no answer in one go)" % (rest, len(wanted)), file=sys.stderr)
    for line, why in unread:
        print("gh-cache jobs: not read: %s (%s)" % (line, why), file=sys.stderr)
    return 1 if unread else 0


if __name__ == "__main__":
    try:
        sys.exit(main(sys.argv[1:]))
    except KeyboardInterrupt:
        sys.exit(130)
    except BrokenPipeError:
        sys.stderr.close(); sys.exit(1)
