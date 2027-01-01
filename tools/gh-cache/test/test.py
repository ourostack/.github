import faulthandler, glob, gzip, json, os, plistlib, pty, select, shutil, signal, ssl, subprocess, sys, tempfile, threading, time, unittest
from concurrent.futures import ThreadPoolExecutor
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
HERE = os.path.dirname(os.path.abspath(__file__)); TOOL = os.path.dirname(HERE)
# gh itself, for what only its own jq can run. The cache in front of it is a script.
REAL_GH = next((g for g in (d + "/gh" for d in [*os.environ["PATH"].split(":"), "/opt/homebrew/bin", "/usr/local/bin", "/usr/bin"]) if os.access(g, os.X_OK) and open(g, "rb").read(2) != b"#!"), None) or sys.exit("These tests need the real gh.")
asked = []; heads = []; lines = []; answers = {}; scripted = {}; thing = {"value": "first", "size": 0}


class GitHub(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    def log_message(self, *_): pass
    def do_GET(self):
        if self.headers.get("Transfer-Encoding"):
            got = b""
            while True:
                n = int(self.rfile.readline(), 16); got += self.rfile.read(n); self.rfile.readline()
                if not n: break
        else: got = self.rfile.read(int(self.headers.get("Content-Length") or 0))
        asked.append((self.command, self.path, self.headers.get("If-None-Match"), got)); heads.append(self.headers); lines.append(self.client_address)
        if self.path in scripted: # what it says each time, and the last of them from then on
            status, more, body = scripted[self.path].pop(0) if len(scripted[self.path]) > 1 else scripted[self.path][0]
            if not status: self.close_connection = True; return # as when a connection had just timed out
            body = body() if callable(body) else body; body = body if isinstance(body, bytes) else json.dumps(body).encode()
            if more.get("ETag") and more["ETag"] == self.headers.get("If-None-Match"): status, body = 304, b""
            self.send_response(status); [self.send_header(k, v) for k, v in more.items()]
            if status != 304: self.send_header("Content-Length", str(len(body)))
            self.end_headers(); self.wfile.write(body); return
        if answers:
            said = answers.get(self.path.split("?")[0]); body = said if isinstance(said, bytes) else json.dumps(said).encode()
            if isinstance(said, str): self.send_response(302); self.send_header("Location", said); self.send_header("Content-Length", "0"); self.end_headers(); return
            self.send_response(200 if said is not None else 403); self.send_header("Content-Length", str(len(body))); self.end_headers(); self.wfile.write(body); return
        if self.path == "/drops" and len(lines) > 1 and lines[-2] == lines[-1]: self.close_connection = True; return # as when a connection had just timed out
        if self.path == "/cut-head": self.wfile.write(b'HTTP/1.1 200 OK\r\nETag: "first"\r\n'); self.close_connection = True; return
        used = str(len(asked)); tag = '"%s"' % (thing["value"] + str(thing["size"] or "")); body = thing["value"].encode() + b"x" * thing["size"]
        if self.path == "/moved": self.send_response(302); self.send_header("Location", "https://elsewhere/x"); self.send_header("Content-Length", "0"); self.end_headers(); return
        if self.path == "/refused": self.send_response(403); self.send_header("X-RateLimit-Remaining", "0"); self.send_header("X-RateLimit-Resource", "core"); self.send_header("X-RateLimit-Reset", "1798369093"); self.send_header("Content-Length", "2"); self.end_headers(); self.wfile.write(b"no"); return
        if self.path == "/ended": self.send_response(401); self.send_header("Content-Length", "15"); self.end_headers(); self.wfile.write(b"Bad credentials"); return
        if self.path == "/ended-as-githubs": self.send_response(401); self.end_headers(); self.wfile.write(b"Bad credentials"); self.close_connection = True; return # it gives no length
        if self.path == "/ended-zipped": body = gzip.compress(b"Bad credentials"); self.send_response(401); self.send_header("Content-Encoding", "gzip"); self.send_header("Content-Length", str(len(body))); self.end_headers(); self.wfile.write(body); return
        if self.path == "/ended-cut": self.send_response(401); self.send_header("Transfer-Encoding", "chunked"); self.end_headers(); self.wfile.write(b"f\r\nBad"); self.close_connection = True; return
        if self.path == "/app": self.send_response(401); self.send_header("Content-Length", "11"); self.end_headers(); self.wfile.write(b"A JWT, please"[:11]); return
        if self.headers.get("If-None-Match") == tag: self.send_response(304); self.send_header("ETag", tag); self.send_header("X-RateLimit-Used", used); self.end_headers(); return
        self.send_response(200); self.send_header("X-RateLimit-Used", used); self.send_header("X-Kept", "yes")
        if self.command == "GET" and self.path != "/untagged": self.send_header("ETag", tag)
        if self.path == "/zipped": body = gzip.compress(body); self.send_header("Content-Encoding", "gzip")
        if self.path == "/cut": self.send_header("Content-Length", str(len(body) + 9)); self.end_headers(); self.wfile.write(body); self.close_connection = True; return
        if self.path == "/cut-chunks":
            self.send_header("Transfer-Encoding", "chunked"); self.end_headers(); self.wfile.write(b"%x\r\n%s\r\n" % (len(body), body)); self.close_connection = True; return
        if self.path == "/chunked":
            self.send_header("Transfer-Encoding", "chunked"); self.end_headers(); self.wfile.write(b"%x\r\n%s\r\n0\r\n\r\n" % (len(body), body)); return
        self.send_header("Content-Length", str(len(body))); self.end_headers(); self.wfile.write(body)
    do_POST = do_DELETE = do_GET


class Cache(unittest.TestCase):
    maxDiff = None

    def setUp(self):
        asked.clear(); heads.clear(); lines.clear(); answers.clear(); scripted.clear(); thing.update(value="first", size=0)
        self.home = tempfile.mkdtemp(); self.addCleanup(shutil.rmtree, self.home, True)
        for d in (".local/bin", ".local/share/gh-cache/bin", ".local/share/gh-cache/releases/test", ".config/gh", "real"): os.makedirs(os.path.join(self.home, d))
        shutil.copytree(TOOL, self.home + "/.local/share/gh-cache/releases/test", dirs_exist_ok=True)
        os.symlink("releases/test", self.home + "/.local/share/gh-cache/current")
        os.symlink("../current/gh", self.home + "/.local/share/gh-cache/bin/gh"); os.symlink("../current/gh-cache", self.home + "/.local/share/gh-cache/bin/gh-cache")
        self.cache_gh = self.home + "/.local/share/gh-cache/bin/gh"
        shutil.copy(HERE + "/fake-gh", self.home + "/real/gh"); os.chmod(self.home + "/real/gh", 0o755)
        open(self.home + "/real/launchctl", "w").write("#!/bin/sh\nexit 0\n"); os.chmod(self.home + "/real/launchctl", 0o755) # so that no test asks this Mac's, which could unload its real updater
        open(self.home + "/.config/gh/config.yml", "w").write("version: 1\nhttp_unix_socket:\naliases:\n    co: pr checkout\n")
        open(self.home + "/.config/gh/hosts.yml", "w").write("somebody\n")
        self.env = {"HOME": self.home, "PATH": self.home + "/.local/share/gh-cache/bin:" + self.home + "/.local/bin:" + self.home + "/real:" + os.path.dirname(sys.executable) + ":/usr/bin:/bin", "GH_CACHE_API": "http://127.0.0.1:%d" % server.server_port, "REAL_GH": REAL_GH}

    def gh(self, *args, **env):
        r = subprocess.run(["gh", *args], env={**self.env, **env}, capture_output=True, text=True, timeout=60, executable=self.cache_gh)
        self.err = r.stderr; self.code = r.returncode; return r.stdout

    def notes(self): return [l.split("\t")[1] for f in glob.glob(self.home + "/.cache/gh-cache/calls-*.tsv") for l in open(f)]

    def test_hourly_totals_export_only_observed_rest_counts(self):
        store = self.home + "/.cache/gh-cache"; os.makedirs(store)
        with open(store + "/calls-2026-01-01.tsv", "w") as f:
            f.write("2026-01-01T00:00:00Z\tcharged\tGET\t/repos/example/private\t/private/folder\n")
            f.write("2026-01-01T00:30:00Z\tcharged\tPOST\t/graphql PullRequestForRun\t/private/folder\n")
            f.write("2026-01-01T00:31:00Z\tcharged\tPOST\t/graphql?query=x\t/private/folder\n")
            f.write("2026-01-01T00:32:00Z\tfree\tGET\t/repos/example/private\t/private/folder\n")
            f.write("2026-01-01T00:32:30Z\trefused\tGET\t/repos/example/private\t/private/folder\t\t\n")
            f.write("2026-01-01T00:33:00Z\tinvoked\tGH\tgh api\t/private/folder\n")
            f.write("2026-01-01T01:00:00Z\tcharged\tGET\t/repos/example/private\t/private/folder\n")
        command = [self.home + "/.local/share/gh-cache/bin/gh-cache", "totals", "2026-01-01"]
        r = subprocess.run(command, env=self.env, capture_output=True, text=True, timeout=60)
        self.assertEqual((r.returncode, r.stderr), (0, ""))
        self.assertEqual([json.loads(line) for line in r.stdout.splitlines()], [
            {"hour": "2026-01-01T00:00:00Z", "observed_rest": 1},
            {"hour": "2026-01-01T01:00:00Z", "observed_rest": 1},
        ])
        self.assertNotIn("private", r.stdout)
        missing = subprocess.run(command[:-1] + ["2026-01-02"], env=self.env, capture_output=True, text=True, timeout=60)
        self.assertNotEqual(missing.returncode, 0)
        self.assertEqual(missing.stdout, "")
        for date in ("2026-1-01", "2026-02-30", "../2026-01-01"):
            invalid = subprocess.run(command[:-1] + [date], env=self.env, capture_output=True, text=True, timeout=60)
            self.assertNotEqual(invalid.returncode, 0)
            self.assertEqual(invalid.stdout, "")
        with open(store + "/calls-2026-01-01.tsv", "a") as f:
            f.write("2026-01-01T02:00:00Z\tcharged\tGET\t/private")
        incomplete = subprocess.run(command, env=self.env, capture_output=True, text=True, timeout=60)
        self.assertNotEqual(incomplete.returncode, 0)
        self.assertEqual(incomplete.stdout, "")
        self.assertNotIn("private", incomplete.stderr)
        for fields in ("charged\tGET\t\t/private", "charged\tGET\t/repos/example\t\tcore",
                       "unknown\tGET\t/repos/example\t/private", "charged\tbad method\t/repos/example\t/private",
                       "charged\tGET\tnot-a-path\t/private", "refused\tGET\t/repos/example\t/private"):
            with open(store + "/calls-2026-01-01.tsv", "w") as f:
                f.write("2026-01-01T00:00:00Z\t" + fields + "\n")
            malformed = subprocess.run(command, env=self.env, capture_output=True, text=True, timeout=60)
            self.assertNotEqual(malformed.returncode, 0)
            self.assertEqual(malformed.stdout, "")

    def test_hourly_totals_reads_a_real_cache_log(self):
        self.gh("api", "/thing")
        command = [self.home + "/.local/share/gh-cache/bin/gh-cache", "totals", time.strftime("%Y-%m-%d", time.gmtime())]
        r = subprocess.run(command, env=self.env, capture_output=True, text=True, timeout=60)
        self.assertEqual((r.returncode, r.stderr), (0, ""))
        self.assertEqual(sum(json.loads(line)["observed_rest"] for line in r.stdout.splitlines()), 1)

    def jobs(self, runs, *flags, **env):
        """gh-cache jobs, with a gh that knows runs 1 to 250 of o/r, a job each. 7 was run again, 8 is gone and GraphQL stumbles over 9."""
        os.makedirs(self.home + "/jobs", exist_ok=True)
        open(self.home + "/jobs/gh", "w").write("#!" + sys.executable + """
import base64, json, os, struct, sys
def ended(said, error="", code=0): print(json.dumps(said)); sys.stderr.write(error); sys.exit(code)
def job(run): return {"id": "J%d" % run, "databaseId": run * 10, "name": "build", "status": "COMPLETED", "conclusion": "SUCCESS", "startedAt": "s", "completedAt": "c", "detailsUrl": "link"}
if sys.argv[2] != "graphql":
    run = int(sys.argv[2].split("/")[5]); open(os.environ["HOME"] + "/asked", "a").write("rest %d\\n" % run)
    if os.environ.get("REST_USED_UP"): ended({}, "gh: API rate limit exceeded (HTTP 403)\\n", 1)
    if run == 8: ended({"message": "Not Found"}, "gh: Not Found (HTTP 404)\\n", 1)
    ended({"total_count": 1, "jobs": [{"id": run * 10, "html_url": "link", "name": "build", "status": "completed", "conclusion": "success", "started_at": "s", "completed_at": "c", "runner_name": "x", "steps": []}]})
sent = json.load(sys.stdin); ids = sent.get("variables", {}).get("ids", []); errors = []; nodes = []
open(os.environ["HOME"] + "/asked", "a").write("%s %d\\n" % (sent["query"].split()[1].split("(")[0], len(ids)))
if "RunRepositories" in sent["query"] and os.environ.get("LOST"): ended({}, "gh: HTTP 502\\n", 1)
if "RunRepositories" in sent["query"]: ended({"data": {"r0": {"databaseId": 5}}})
if str(len(ids)) == os.environ.get("USED_UP_AT"): ended({"errors": [{"type": "RATE_LIMITED", "message": "API rate limit exceeded"}]}, "", 1)
for at, i in enumerate(ids):
    if i.startswith("J"): nodes.append({"steps": {"totalCount": 1, "nodes": [{"number": 1, "name": "test", "status": "COMPLETED", "conclusion": "FAILURE", "startedAt": "s", "completedAt": "c"}]}}); continue
    run = struct.unpack(">I", base64.urlsafe_b64decode(i[4:] + "==")[-4:])[0]
    if run == 9: ended({"message": "Something went wrong"}, "gh: HTTP 502\\n", 1)
    if run == 8: errors.append({"type": "NOT_FOUND", "path": ["nodes", at]}); nodes.append(None); continue
    nodes.append({"checkSuite": {"every": {"totalCount": 2 if run == 7 else 1}, "checkRuns": {"totalCount": 1, "nodes": [job(run)]}}})
ended({"data": {"nodes": nodes}, **({"errors": errors} if errors else {})}, code=1 if errors else 0)
"""); os.chmod(self.home + "/jobs/gh", 0o755)
        r = subprocess.run([self.home + "/.local/share/gh-cache/bin/gh-cache", "jobs", *flags], input="\n".join("https://github.com/o/r/actions/runs/%d" % n for n in runs), capture_output=True, text=True, timeout=60,
                           env={**self.env, "PATH": self.home + "/jobs:" + self.env["PATH"], **env})
        self.err, self.code = r.stderr, r.returncode
        return [json.loads(line) for line in r.stdout.splitlines()], open(self.home + "/asked").read().splitlines()

    def test_the_jobs_of_many_runs_take_a_question_for_each_hundred(self):
        got, questions = self.jobs(range(10, 251), "--steps")
        self.assertEqual((self.code, self.err, [r["run"] for r in got]), (0, "", list(range(10, 251))))
        self.assertEqual(questions, ["RunRepositories 0", "RunJobs 100", "JobSteps 100", "RunJobs 100", "JobSteps 100", "RunJobs 41", "JobSteps 41"])
        self.assertEqual(got[0], {"address": "https://github.com/o/r/actions/runs/10", "repository": "o/r", "run": 10, "jobs": [
            {"id": 100, "html_url": "link", "name": "build", "status": "completed", "conclusion": "success", "started_at": "s", "completed_at": "c",
             "steps": [{"number": 1, "name": "test", "status": "completed", "conclusion": "failure", "started_at": "s", "completed_at": "c"}]}]})

    def test_a_run_graphql_cant_give_whole_is_read_by_itself(self):
        got, questions = self.jobs(range(1, 21))
        self.assertEqual([r["run"] for r in got], [n for n in range(1, 21) if n != 8]); self.assertEqual(self.code, 1)
        self.assertEqual([q for q in questions if q.startswith("rest")], ["rest 7", "rest 8", "rest 9"])
        self.assertEqual(got[6]["jobs"], [{**got[0]["jobs"][0], "id": 70}]); self.assertIn("not read: https://github.com/o/r/actions/runs/8 (gh: Not Found (HTTP 404))", self.err)

    def test_runs_left_when_the_allowance_runs_out_are_named(self):
        got, questions = self.jobs(range(10, 120), USED_UP_AT="10")
        self.assertEqual((self.code, len(got), self.err.count("not read:")), (1, 100, 10)); self.assertEqual(questions, ["RunRepositories 0", "RunJobs 100", "RunJobs 10"])

    def test_without_rest_the_runs_graphql_has_are_still_read(self):
        got, questions = self.jobs(range(1, 21), REST_USED_UP="1")
        self.assertEqual(([r["run"] for r in got], self.code), ([n for n in range(1, 21) if n not in (7, 8, 9)], 1))
        self.assertEqual([q for q in questions if q.startswith("rest")], ["rest 7"]); self.assertEqual(self.err.count("not read:"), 3)

    def test_a_list_is_never_read_through_rest_because_one_question_failed(self):
        got, questions = self.jobs(range(10, 15), LOST="1")
        self.assertEqual((got, questions, self.code, self.err.count("not read:")), ([], ["RunRepositories 0"] * 3, 1, 5))

    def test_who_reads_the_jobs_of_many_runs_one_at_a_time_is_told_once(self):
        answers.update({"/repos/o/r/actions/runs/%d/jobs" % n: {"jobs": []} for n in range(12)})
        def read(n): said = self.gh("api", "/repos/o/r/actions/runs/%d/jobs?per_page=100" % n); self.assertIn("answer 200", said); return "gh-cache jobs" in self.err
        self.assertEqual([read(0) for _ in range(10)], [False] * 10)  # the same run again
        self.assertEqual([read(n) for n in range(1, 12)], [False] * 8 + [True] + [False] * 2)

    def test_a_loop_around_gh_run_view_is_told_too(self): # it asks for the run, then its jobs, and only the first answer can still be told
        answers.update({"/repos/o/r/actions/runs/%d%s" % (n, end): {} for n in range(12) for end in ("", "/jobs")}); told = []
        for n in range(12): self.gh("run", "view", "/repos/o/r/actions/runs/%d/jobs" % n, FAKE_FIRST="/repos/o/r/actions/runs/%d" % n); told.append("gh-cache jobs" in self.err)
        self.assertEqual(told, [False] * 10 + [True, False])

    def test_second_look_is_free_and_the_same(self):
        a = self.gh("api", "/thing"); b = self.gh("api", "/thing")
        self.assertIn("answer 200 1 yes 5 first", a); self.assertIn("answer 200 2 yes 5 first", b)
        self.assertEqual([x[2] for x in asked], [None, '"first"']); self.assertEqual(self.notes(), ["charged", "free"])

    def helpers(self, store=".cache"): return [l.rstrip("\n").split("\t")[1:] for f in glob.glob(self.home + "/" + store + "/gh-cache/helpers-*.tsv") for l in open(f)]

    def test_a_helper_and_gh_each_write_down_the_helpers_process_id(self):
        r = subprocess.Popen(["gh", "api", "/thing"], env=self.env, cwd=self.home, stdout=subprocess.PIPE, text=True, executable=self.cache_gh); r.communicate(timeout=60)
        one, two = self.helpers(); self.assertEqual({one[2], two[2]}, {"gh", "helper"}) # so either one is enough when the other is killed
        self.assertEqual(one[:2], two[:2]); self.assertEqual(int(one[1]), r.pid); self.assertNotIn(int(one[0]), (0, r.pid)); self.assertEqual(os.path.realpath(one[3]), os.path.realpath(self.home))

    def test_a_helper_is_written_down_from_a_deleted_folder_and_in_another_store(self):
        gone = self.home + "/gone"; os.makedirs(gone)
        r = subprocess.run(["/bin/sh", "-c", 'cd "$1" && rmdir "$1" && exec "$2" api /thing', "sh", gone, self.cache_gh], env={**self.env, "XDG_CACHE_HOME": self.home + "/elsewhere"}, capture_output=True, text=True, timeout=60)
        self.assertIn("5 first", r.stdout); self.assertEqual([x[3] for x in self.helpers("elsewhere")], ["?", "?"]); self.assertEqual(self.helpers(), [])

    def test_gh_runs_when_a_helper_cant_be_written_down(self):
        for day in (0, 86400): os.makedirs(self.home + "/.cache/gh-cache/" + time.strftime("helpers-%Y-%m-%d.tsv", time.gmtime(time.time() + day)))
        self.assertIn("5 first", self.gh("api", "/thing")); self.assertEqual((self.code, self.err), (0, ""))

    def test_a_change_is_seen_at_once(self):
        self.gh("run", "view", "/thing"); thing["value"] = "second"
        self.assertIn("6 second", self.gh("run", "view", "/thing")); self.assertIn("6 second", self.gh("run", "view", "/thing"))
        self.assertEqual(self.notes(), ["charged", "charged", "free"])

    def test_two_sign_ins_never_share(self):
        self.gh("api", "/thing"); self.gh("api", "/thing", FAKE_TOKEN="b"); self.assertEqual(asked[1][2], None)

    def test_a_caller_with_its_own_tag_gets_githubs_answer(self):
        self.gh("api", "/thing"); self.assertIn("answer 304", self.gh("api", "/thing", FAKE_TAG='"first"'))

    def test_writes_go_through_once_and_arent_kept(self):
        for _ in range(2): self.assertIn("answer 200", self.gh("api", "/thing", FAKE_METHOD="POST", FAKE_BODY="hello"))
        self.gh("api", "/thing", FAKE_METHOD="POST", FAKE_CHUNKS="1")
        self.assertEqual([(m, b) for m, _, _, b in asked], [("POST", b"hello")] * 2 + [("POST", b"onetwo")])

    def test_answers_without_a_tag_arent_kept(self):
        self.gh("api", "/untagged"); thing["value"] = "second"; self.assertIn("second", self.gh("api", "/untagged"))

    def test_refusals_and_redirects_pass_through(self):
        self.assertIn("answer 403", self.gh("api", "/refused")); self.assertIn("answer 302", self.gh("api", "/moved")); self.assertEqual(self.notes(), ["refused", "charged"])
        lines_ = [l.rstrip("\n").split("\t")[5:] for f in glob.glob(self.home + "/.cache/gh-cache/calls-*.tsv") for l in open(f)]; self.assertEqual(lines_, [["core", "1798369093"], []])

    def test_api_error_bodies_with_and_without_filters(self):
        filters = ((), ("--jq", ".state"), ("--jq=.state",), ("-q.state",), ("--template", "{{.state}}"), ("-t{{.state}}",))
        for status, message in ((404, "Not Found"), (403, "API rate limit exceeded")):
            body = json.dumps({"message": message, "status": str(status)})
            env = dict(FAKE_API_RESULT=body, FAKE_API_ERROR="gh: %s (HTTP %s)\n" % (message, status), FAKE_EXIT="1")
            for off in ("", "1"):
                for args in filters:
                    with self.subTest(status=status, off=off, args=args):
                        out = self.gh("api", "/thing", *args, GH_CACHE_OFF=off, **env)
                        self.assertEqual(out, "" if args else body)
                        self.assertEqual((self.code, self.err), (1, env["FAKE_API_ERROR"]))
                        if args:
                            self.assertEqual(self.gh("api", "/thing", "-i", *args, GH_CACHE_OFF=off, **env), body)
                            self.assertEqual((self.code, self.err), (1, env["FAKE_API_ERROR"]))

    def test_filtered_api_success_and_flags_that_are_values(self):
        env = dict(FAKE_API_RESULT="answer\n")
        for args in (("--jq", ".state"), ("--template={{.state}}",), ("-iq", ".state")):
            self.assertEqual(self.gh("api", "/thing", *args, **env), "answer\n")
            self.assertEqual((self.code, self.err), (0, ""))
        for args in (("--header", "--jq"), ("--input", "-q"), ("--", "--jq")):
            self.assertEqual(self.gh("api", "/thing", *args, FAKE_EXIT="7", **env), "answer\n")
            self.assertEqual(self.code, 7)
        for args in (("-iq", ".state"), ("--include", "--jq", ".state"), ("--include=1", "-q", ".state"), ("--verbose", "-q", ".state")):
            self.assertEqual(self.gh("api", "/thing", *args, FAKE_EXIT="7", **env), "answer\n")
            self.assertEqual(self.code, 7)
        for args in (("--include=false", "-q", ".state"), ("-i=false", "-q", ".state"), ("--include=F", "-q", ".state"), ("--verbose=f", "-q", ".state"), ("--verbose=false", "-q", ".state")):
            self.assertEqual(self.gh("api", "/thing", *args, FAKE_EXIT="7", **env), "")
            self.assertEqual(self.code, 7)

    def test_filtered_api_passes_signals_to_gh(self):
        env = {**self.env, "FAKE_API_RESULT": "partial", "FAKE_API_ERROR": "ready\n", "FAKE_API_SLEEP": "30"}
        p = subprocess.Popen([self.cache_gh, "api", "/thing", "--jq", "."], env=env, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
        self.assertEqual(p.stderr.readline(), "ready\n"); p.send_signal(signal.SIGTERM)
        out, err = p.communicate(timeout=5)
        self.assertEqual((p.returncode, out, err), (-signal.SIGTERM, "", ""))

    def test_real_gh_api_errors_through_the_cache(self):
        os.unlink(self.home + "/real/gh"); os.symlink(REAL_GH, self.home + "/real/gh")
        open(self.home + "/.config/gh/hosts.yml", "w").write("{}\n")
        for status, message in ((404, "Not Found"), (403, "API rate limit exceeded")):
            body = {"message": message, "status": str(status)}
            scripted["/repos/o/r/missing"] = [(status, {"Content-Type": "application/json", "X-RateLimit-Remaining": "0"}, body)]
            for args in ((), ("--jq", ".state"), ("--template", "{{.state}}"), ("-i", "--jq", ".state")):
                plain = self.gh("api", "repos/o/r/missing", *args, GH_TOKEN="test", GH_CACHE_FILTERING="1")
                code, err = self.code, self.err
                self.assertEqual(code, 1); self.assertIn(message, err)
                out = self.gh("api", "repos/o/r/missing", *args, GH_TOKEN="test")
                self.assertEqual((self.code, self.err), (code, err))
                if args and args[0] == "-i":
                    out = "\n".join(line for line in out.split("\n") if not line.startswith("Date:"))
                    plain = "\n".join(line for line in plain.split("\n") if not line.startswith("Date:"))
                self.assertEqual(out, "" if args and args[0] != "-i" else plain)
                if not args: self.assertEqual(json.loads(out), body)

    def test_large_and_chunked_answers_arrive_whole(self):
        self.assertIn(" 5 first", self.gh("api", "/chunked")); thing["size"] = 9 << 20
        for path in ("/thing", "/chunked"): self.assertIn(" %d first" % ((9 << 20) + 5), self.gh("api", path))

    def test_an_answer_cut_off_is_never_taken_for_whole(self):
        for size in (0, 9 << 20):
            thing["size"] = size
            for path in ("/cut", "/cut-chunks", "/cut-head"):
                for _ in range(2): self.assertIn("cut off", self.gh("api", path)); self.assertEqual((self.code, asked[-1][2]), (1, None))

    def test_zipped_answers_are_kept_unless_a_link_in_them_runs_out(self):
        for _ in range(2): self.assertIn("5 first", self.gh("api", "/zipped"))
        self.assertEqual(self.notes(), ["charged", "free"])
        for path in ("/zipped", "/thing"):
            thing["value"] = "x?token=1" + path; [self.gh("api", path) for _ in range(2)]; self.assertNotIn("token=", asked[-1][2] or "")

    def test_every_format_asked_for_reaches_github_and_is_kept_apart(self):
        self.gh("api", "/thing", FAKE_ACCEPTS="a/b|c/d"); self.assertEqual(heads[0].get_all("Accept"), ["a/b", "c/d"])
        for accept in ("a/b", "c/d"): self.gh("api", "/thing", FAKE_ACCEPT=accept); self.assertEqual(asked[-1][2], None)

    def test_answers_with_something_short_lived_arent_kept(self):
        for value in ('{"temp_clone_token":"A"}', "https://x/y.png?jwt=a", "https://x/y?X-Amz-Signature=a"):
            thing["value"] = value; [self.gh("api", "/thing") for _ in range(2)]; self.assertEqual(asked[-1][2], None)
        thing["value"] = '{"temp_clone_token":""}'; [self.gh("api", "/thing") for _ in range(2)]; self.assertTrue(asked[-1][2])

    def test_a_write_cut_off_is_never_sent(self):
        self.assertIn("cut off", self.gh("api", "/thing", FAKE_SHORT="1")); self.assertEqual(asked, [])

    def test_reads_share_a_connection_and_writes_never_do(self):
        self.gh("api", "/other", FAKE_FIRST="/thing"); self.assertEqual(lines[0], lines[1])
        self.gh("api", "/other", FAKE_FIRST="/thing", FAKE_METHOD="POST"); self.assertNotEqual(lines[2], lines[3])
        self.assertIn("5 first", self.gh("api", "/drops", FAKE_FIRST="/thing")); self.assertEqual(len(asked), 7)

    def test_githubs_not_there(self):
        out = self.gh("api", "/thing", GH_CACHE_API="http://127.0.0.1:9"); self.assertIn("cut off", out); self.assertNotIn("answer", out)

    def test_an_empty_write_says_its_empty(self):
        self.gh("api", "/thing", FAKE_METHOD="POST"); self.assertEqual(heads[0].get("Content-Length"), "0")

    def test_two_programs_in_front_of_gh_dont_go_round_in_circles(self):
        other = self.home + "/other"; os.makedirs(other + "/bin"); os.makedirs(other + "/current")
        shutil.copy(TOOL + "/gh", other + "/bin/gh"); shutil.copy(TOOL + "/gh_cache.py", other + "/current/")
        path = self.home + "/.local/bin:" + other + "/bin:" + self.home + "/real:/usr/bin:/bin"
        self.assertIn("5 first", self.gh("api", "/thing", PATH=path)); self.assertIn("args pr list", self.gh("pr", "list", PATH=path))

    def test_it_works_where_gh_would(self):
        self.assertIn("5 first", self.gh("api", "/thing", TMPDIR="/nowhere"))
        folder = self.home + "/caf\u00e9"; os.makedirs(folder); os.symlink(self.home + "/.config/gh", folder + "/mine")
        r = subprocess.run(["gh", "api", "/thing"], env={**self.env, "GH_CONFIG_DIR": "mine", "LC_ALL": "C"}, cwd=folder, capture_output=True, text=True, executable=self.cache_gh)
        self.assertIn("signed in as somebody", r.stdout); self.assertEqual(self.notes(), ["charged", "free"])
        r = subprocess.run(["gh", "api", "/thing"], env={**self.env, "XDG_CONFIG_HOME": ".config"}, cwd=self.home, capture_output=True, text=True, executable=self.cache_gh)
        self.assertIn("signed in as somebody", r.stdout); self.assertIn("5 first", self.gh("api", "/thing", DEVELOPER_DIR="/nowhere"))
        for closed in ("0<&- 2>&-", "2>&-", "0<&-"): self.assertIn("5 first", subprocess.run("gh api /thing " + closed, shell=True, env=self.env, stdout=subprocess.PIPE, text=True).stdout)

    def test_the_tip_question_is_asked_once(self):
        ask = dict(FAKE_METHOD="POST", FAKE_BODY='{"query":"query PullRequestForRun($o"}'); look = lambda *a, **k: self.gh("run", "view", *a, "/graphql", **{**ask, **k})
        look("--json=status"); self.assertIn("first", look("--json", "status")); self.assertEqual(len(asked), 1)
        look("--json", "status", FAKE_BODY='{"query":"query Other"}'); self.assertEqual(len(asked), 2)
        look(); look(); self.assertEqual(len(asked), 4) # without --json gh prints the answer
        thing["value"] = '{"errors":1}'; look("--json=x", FAKE_TOKEN="b"); look("--json=x", FAKE_TOKEN="b"); self.assertEqual(len(asked), 6)

    def test_damaged_answer_is_asked_for_again(self):
        self.gh("api", "/thing")
        for f in glob.glob(self.home + "/.cache/gh-cache/*"):
            if not f.endswith(".tsv"): open(f, "wb").write(b"{")
        self.assertIn("first", self.gh("api", "/thing")); self.assertEqual(asked[1][2], None)

    def test_exit_code_signal_and_process_are_ghs_own(self):
        self.gh("api", "/thing", FAKE_EXIT="7"); self.assertEqual(self.code, 7)
        p = subprocess.Popen(["gh", "api", "/thing"], executable=self.cache_gh, env={**self.env, "FAKE_SLEEP": "30"}, stdout=subprocess.PIPE, text=True)
        self.assertIn("pid %d" % p.pid, p.stdout.readline()); p.send_signal(signal.SIGTERM); self.assertEqual(p.wait(5), -signal.SIGTERM); p.stdout.close()

    def test_nothing_is_left_running_or_lying_about(self):
        start = time.time(); pid = self.gh("api", "/thing").split("pid ")[1].split()[0]; self.assertLess(time.time() - start, 5)
        for _ in range(100): # only this one's: other people's gh may be running on this machine
            left = glob.glob("/tmp/gh-cache-%s-*" % pid)
            if not left: break
            time.sleep(0.05)
        self.assertEqual(left, [])

    def test_other_commands_never_meet_it(self):
        for a in (["pr", "view", "1"], ["auth", "status"], ["api", "graphql", "-f", "query={x}"], []): self.assertIn("through nothing", self.gh(*a))
        self.assertIn("args run rerun 5 pid", self.gh("run", "rerun", "5"))

    def lines(self): return [l.rstrip("\n").split("\t") for f in sorted(glob.glob(self.home + "/.cache/gh-cache/calls-*.tsv")) for l in open(f)]

    def test_what_passes_the_cache_by_is_written_down_without_its_values(self):
        shutil.rmtree(self.home + "/.cache/gh-cache", ignore_errors=True)
        asked_for = (
            (("pr", "view", "secret"), "gh pr view"), (("search", "issues", "secret"), "gh search issues"), (("project", "item-list", "5"), "gh project item-list"),
            (("-R", "secret/r", "pr", "checks"), "gh pr checks"), (("pr", "--repo", "secret/r", "view"), "gh pr view"), (("pr", "-Rsecret/r", "update-branch"), "gh pr update-branch"),
            (("ouro-pr", "watch", "secret"), "gh ouro-pr watch"), (("secret-word", "secret"), "gh other other"), (("browse", "secret"), "gh browse other"), (("--version",), "gh"), ((), "gh"),
            (("api", "graphql", "-f", "query=query GetThings($v: String!) { x }", "-f", "v=secret"), "gh api graphql GetThings"),
            (("api", "-X", "POST", "-t", "secret", "graphql", "-f", "query=# secret\n mutation Update { x }"), "gh api graphql Update"),
            (("api", "graphql", "-f", "query={secret}"), "gh api graphql"), (("api", "-iX", "POST", "graphql"), "gh api graphql"), (("pr", "ls"), "gh pr ls"))
        for args, _ in asked_for: self.gh(*args); self.assertEqual(self.err, "", args)
        self.assertEqual([l[1:] for l in self.lines()], [["invoked", "GH", said, os.getcwd()] for _, said in asked_for])
        r = subprocess.run([self.cache_gh, "api", "graphql", "-f", b"query=\xff query A"], env={**self.env, "LC_ALL": "en_US.UTF-8", "FAKE_ECHO": "1"}, capture_output=True); self.assertEqual(r.stderr, b"")
        for l in self.lines(): time.strptime(l[0], "%Y-%m-%dT%H:%M:%SZ")
        self.assertEqual(os.stat(self.home + "/.cache/gh-cache").st_mode & 0o777, 0o700)

    def test_each_command_is_written_down_once(self):
        self.gh("api", "/thing", GH_CACHE_OFF="1"); self.gh("issue", "create", FAKE_NO_LINK="1"); self.gh("run", "rerun", "5", GH_CACHE_OFF="1")
        picker = self.home + "/.local/bin/gh"; open(picker, "w").write('#!/bin/bash\nexec gh "$@"\n'); os.chmod(picker, 0o755)
        self.gh("pr", "view", "1"); self.gh("api", "/thing")
        os.makedirs(self.home + "/.config/gh", exist_ok=True); open(self.home + "/.config/gh/config.yml", "w").write("http_unix_socket: /their/own\n"); self.gh("api", "/thing")
        self.assertNotIn("GH_CACHE_NOTED", str(self.gh("run", "view", "5", FAKE_ECHO="1"))); os.unlink(picker); self.gh("api", "/thing")
        self.assertEqual([l[1:4] for l in self.lines()], [["invoked", "GH", "gh api"], ["invoked", "GH", "gh issue create"], ["invoked", "GH", "gh run rerun"],
                                                          ["invoked", "GH", "gh pr view"], ["charged", "GET", "/thing"], ["invoked", "GH", "gh api"], ["invoked", "GH", "gh run view"], ["invoked", "GH", "gh api"]])

    def test_gh_gets_the_same_call_whether_or_not_it_can_be_written_down(self):
        store = self.home + "/.cache/gh-cache"; args = ["api", "graphql", "-f", "query=query A { x }", "-f", "", "-f", "two\nlines *", "--input", "-"]
        env = {**self.env, "FAKE_ECHO": "1", "FAKE_EXIT": "37", "a.b": "1", "INPUT_MY-NAME": "x", "status": "1", "USERNAME": "x", "FUNCNEST": "1", "TZ": "Asia/Tokyo", "BASH_FUNC_x%%": "() {  :\n}"}
        def run(gh, **more):
            r = subprocess.run([gh, *args], input=b"in\x00put\n", env={k: v for k, v in {**env, **more}.items() if v is not None}, capture_output=True, timeout=60); return json.loads(r.stdout), r.stderr, r.returncode
        def same(**more):
            a, b = run(self.home + "/real/gh", **more), run(self.cache_gh, **more)
            for r in (a, b): [r[0][2].pop(k, None) for k in ("SHLVL", "PWD", "OLDPWD")] # any shell script changes these
            self.assertEqual(sorted(a[0][2].items() ^ b[0][2].items()), []); self.assertEqual(a, b)
        same(); same(HOME=None, XDG_CACHE_HOME=None)
        self.assertEqual([l[3] for l in self.lines()], ["gh api graphql A"]); shutil.rmtree(store); os.makedirs(store)
        for day in (0, 86400): os.mkfifo(store + "/" + time.strftime("calls-%Y-%m-%d.tsv", time.gmtime(time.time() + day)))
        os.makedirs(self.home + "/.config/gh", exist_ok=True); open(self.home + "/.config/gh/config.yml", "w").write("http_unix_socket: /their/own\n")
        same(); args = ["api", "/thing"]; same(); shutil.rmtree(store); open(store, "w").close(); same(); os.unlink(store)

    def run5(self, *jobs, status="queued", attempt=2):
        """GitHub's answers about run 5 of o/r, whose first attempt had these jobs. A job is (name, conclusion, start, [(step, conclusion, seconds)])."""
        when = lambda t: time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(1700000000 + t))
        def job(number, name, conclusion, start, steps):
            at, said = start, []
            for step, how, took in steps: said.append({"name": step, "conclusion": how, "started_at": when(at), "completed_at": when(at + took)}); at += took
            return {"id": number, "name": name, "conclusion": conclusion, "started_at": when(start), "completed_at": when(at), "steps": said}
        self.job = job; a = "/repos/o/r/actions/"
        answers.update({a + "runs/5": {"run_attempt": attempt, "status": status, "workflow_id": 7, "created_at": "2023-11-14T00:00:00Z", "html_url": "https://github.com/o/r/actions/runs/5"},
            a + "runs/5/attempts/1/jobs": {"jobs": [job(n, *j) for n, j in enumerate(jobs, 1)]}, a + "workflows/7/runs": {"workflow_runs": [{"id": 4}]},
            a + "jobs/1/logs": "http://127.0.0.1:%d/storage" % server.server_port, "/storage": b"2026-01-01T00:00:00Z \x1b[31m##[error]mirror \x1b[1munavailable\x1b[0m\n2026-01-01T00:00:00Z ##[error]Process completed with exit code 1.\n",
            "/search/issues": {"items": [{"title": "Mirror trouble", "html_url": "https://github.com/o/r/issues/3", "repository_url": "https://api.github.com/repos/o/r"}]}})
        return a

    FAILED = ("build", "failure", 0, [("Install", "failure", 5)])

    def test_a_rerun_starts_then_shows_what_failed_and_the_closest_issues(self):
        for command in (("run", "rerun", "5", "-R", "o/r"), ("run", "rerun", "--failed", "--repo", "o/r", "5"), ("run", "rerun", "--job", "8", "--repo=o/r"), ("run", "rerun", "-j8", "-Ro/r"),
                        ("api", "-X", "POST", "repos/o/r/actions/runs/5/rerun"), ("api", "repos/{owner}/{repo}/actions/runs/5/rerun-failed-jobs", "-X", "POST")):
            with self.subTest(command=command):
                asked.clear(); heads.clear(); a = self.run5(self.FAILED); answers[a + "jobs/8"] = {"run_id": 5}
                self.assertEqual(self.gh(*command, FAKE_RERUN="1", GH_REPO="o/r"), "rerun started %s\n" % " ".join(command)); self.assertEqual(self.code, 0)
                for said in ('build failed in "Install": mirror unavailable\n', "Mirror trouble\n    https://github.com/o/r/issues/3", "gh issue comment ISSUE-LINK", "gh issue create -R o/r", "actions/runs/5/attempts/1'"): self.assertIn(said, self.err)
                self.assertIn("q=Install+mirror+unavailable+", asked[-1][1])
                sent = {path: h.get("Authorization") for (_, path, _, _), h in zip(asked, heads)}; self.assertEqual((sent[a + "runs/5"], sent["/storage"]), ("token a", None))

    def test_a_rerun_github_has_not_counted_yet_still_shows_the_newest_attempt(self):
        a = self.run5(status="completed"); answers[a + "runs/5/attempts/2/jobs"] = {"jobs": [self.job(1, *self.FAILED)]}
        self.gh("run", "rerun", "5", "-R", "o/r", FAKE_RERUN="1"); self.assertIn("runs/5/attempts/2", self.err)

    def test_a_job_out_of_time_blames_the_step_that_used_it_up(self):
        late = [{"annotation_level": "failure", "message": "The job has exceeded the maximum execution time of 15m0s"}]; gate = ("gate", "failure", 900, [("Stop when a shard failed", "failure", 1)])
        for took, tests, passed, blamed in ((810, 90, 200, '"Checkout" took 13 min 30 s, and 6 s in the last run that passed before it'),
                                            (500, 1200, 700, '"Checkout" took 8 min 20 s, and 6 s in the last run that passed before it'), # the tests lost more time, and were still only what got cut off
                                            (85, 815, 60, '"Test" took 13 min 35 s, and 1 min in the last run that passed before it'),
                                            (7, 893, 200, '"Test" took 14 min 53 s, and 3 min 20 s in the last run that passed before it')):
            with self.subTest(took=took):
                a = self.run5(("shard", "cancelled", 0, [("Checkout", "success", took), ("Test", "cancelled", tests)]), ("other", "cancelled", 0, [("Test", "cancelled", 9)]), (gate[0], gate[1], took + tests, gate[3]))
                answers.update({a + "runs/4/jobs": {"jobs": [self.job(1, "shard", "success", 0, [("Checkout", "success", 6), ("Test", "success", passed)])]}, "/repos/o/r/check-runs/1/annotations": late, "/repos/o/r/check-runs/2/annotations": []})
                self.gh("run", "rerun", "5", "-R", "o/r", FAKE_RERUN="1"); self.assertIn("shard ran out of time. " + blamed, self.err)
                for other in ("gate", "other"): self.assertNotIn("  %s " % other, self.err)
                self.assertIn("q=" + blamed.split('"')[1] + "+hung+", asked[-1][1])
                self.assertTrue(any("created=%3C2023-11-14T00%3A00%3A00Z" in x[1] for x in asked)) # later runs can skip the job, or run other steps

    def test_a_refused_rerun_and_a_failed_lookup_say_nothing(self):
        for broken, env in ((None, {"FAKE_RERUN_EXIT": "7"}), (None, {"GH_CACHE_OFF": "1"}), (None, {"GH_HOST": "github.example.com"}), ("/search/issues", {}), ("/repos/o/r/actions/runs/5", {})):
            with self.subTest(broken=broken, env=env):
                self.run5(self.FAILED); answers.pop(broken, None)
                self.assertEqual(self.gh("run", "rerun", "5", "-R", "o/r", FAKE_RERUN="1", **env), "rerun started run rerun 5 -R o/r\n")
                self.assertEqual((self.err, self.code), ("", int(env.get("FAKE_RERUN_EXIT", 0))))

    def test_a_rerun_gets_its_signals_and_ends_as_gh_does(self):
        p = subprocess.Popen(["gh", "run", "rerun", "5", "-R", "o/r"], executable=self.cache_gh, env={**self.env, "FAKE_RERUN": "1", "FAKE_SLEEP": "30"}, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
        self.assertTrue(p.stdout.readline().startswith("rerun started")); time.sleep(1); self.assertEqual(asked, []); p.send_signal(signal.SIGTERM) # nothing is asked while the rerun is still starting
        self.assertEqual(p.stdout.read(), "got 15\n"); self.assertEqual(p.wait(20), -signal.SIGTERM); self.assertEqual(p.stderr.read(), ""); p.stdout.close(); p.stderr.close()
        self.gh("run", "rerun", "5", "-R", "o/r", FAKE_RERUN="1", FAKE_KILL="1"); self.assertEqual((self.code, self.err), (-signal.SIGKILL, ""))

    def test_a_signal_just_after_gh_starts_reaches_it(self):
        # Sends the signal from inside the helper, as soon as gh has started and before the helper's next line runs.
        early = "import os, signal, subprocess\nclass Early(subprocess.Popen):\n    def __init__(self, *a, **k):\n        super().__init__(*a, **k)\n        if a[0][1:3] == %r and '--json' not in a[0]: open(os.environ['HOME'] + '/started', 'w').write(str(self.pid)); os.kill(os.getpid(), signal.SIGTERM)\nsubprocess.Popen = Early\n"
        for name, args, env in (("rerun.py", ["run", "rerun", "5", "-R", "o/r"], {"FAKE_RERUN": "1", "FAKE_SLEEP": "60"}),
                                ("waiting.py", ["issue", "comment", "5", "-R", "o/r", "-b", "x"], {"FAKE_RERUN": "1", "FAKE_SLEEP": "60"}),
                                ("signin.py", ["auth", "status"], {"FAKE_SIGN_IN": self.sign_in(), "FAKE_HOLD": "60"}),
                                ("api_filter.py", ["api", "/thing", "--jq", "."], {"FAKE_API_RESULT": "partial", "FAKE_API_SLEEP": "60"}),
                                ("closest.py", ["issue", "create", "-R", "o/r", "-t", "x", "-b", "words"], {"FAKE_FOUND": '{"items": []}', "FAKE_FILING": "1"})):
            with self.subTest(name=name):
                helper = self.home + "/.local/share/gh-cache/current/" + name; whole = open(helper).read(); open(helper, "w").write(early % (args[:2],) + whole)
                p = subprocess.Popen(["gh", *args], executable=self.cache_gh, env={**self.env, **env}, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE)
                code = p.wait(40); p.stderr.close(); gh = int(open(self.home + "/started").read()); os.unlink(self.home + "/started")
                try: os.kill(gh, signal.SIGKILL); went_on = True
                except ProcessLookupError: went_on = False
                self.assertEqual((went_on, code), (False, 128 + signal.SIGTERM if name == "closest.py" else -signal.SIGTERM))

    def test_gh_starts_ignoring_what_its_caller_ignored(self): # as under nohup, or in a script's background job
        for args in (["run", "rerun", "5", "-R", "o/r"], ["issue", "comment", "5", "-R", "o/r", "-b", "x"], ["auth", "status"], ["api", "/thing", "--jq", "."], ["issue", "create", "-R", "o/r", "-t", "x", "-b", "words"]):
            for ignored in ([], [signal.SIGHUP, signal.SIGINT]):
                with self.subTest(args=args, ignored=ignored):
                    subprocess.run(["gh", *args], executable=self.cache_gh, env={**self.env, "FAKE_INHERITED": " ".join(args[:2]), "FAKE_FOUND": '{"items": []}'}, capture_output=True, timeout=60, preexec_fn=lambda: [signal.signal(s, signal.SIG_IGN if s in ignored else signal.SIG_DFL) for s in (1, 2, 3, 15)])
                    self.assertEqual(json.load(open(self.home + "/inherited")), [ignored, []]); os.unlink(self.home + "/inherited")

    def test_a_rerun_keeps_its_open_files_and_its_output(self):
        self.run5(self.FAILED); go = lambda line: subprocess.run(["bash", "-c", line], env={**self.env, "FAKE_RERUN": "1"}, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
        r = go("gh api repos/o/r/actions/runs/5/rerun --input <(echo debug)"); self.assertIn("debug\n", r.stdout); self.assertIn("mirror unavailable", r.stderr)
        self.assertEqual(go("gh run rerun 5 -R o/r 2>&-").stdout, "rerun started run rerun 5 -R o/r\n")

    def test_a_rerun_needs_nothing_the_lookup_loads(self):
        lookup = self.home + "/.local/share/gh-cache/current/last_failure.py"; self.run5(self.FAILED); os.unlink(lookup)
        self.assertEqual(self.gh("run", "rerun", "5", "-R", "o/r", FAKE_RERUN="1"), "rerun started run rerun 5 -R o/r\n"); self.assertEqual((self.err, self.code), ("", 0))

    def test_a_lost_machine_is_shown_and_never_the_job_that_waits_for_it(self):
        a = self.run5(("shard", "failure", 0, [("Test", "cancelled", 300)]), ("gate", "failure", 300, [("Stop when a shard failed", "failure", 1)]))
        answers["/repos/o/r/check-runs/1/annotations"] = [{"annotation_level": "warning", "message": "Node.js 20 is deprecated."}, {"annotation_level": "failure", "message": "The runner lost communication with the server."}]
        self.gh("run", "rerun", "5", "-R", "o/r", FAKE_RERUN="1"); self.assertIn("  shard failed: The runner lost communication with the server.\n", self.err); self.assertNotIn("gate", self.err)
        answers[a + "runs/5/attempts/1/jobs"]["jobs"][0]["conclusion"] = "cancelled"; self.gh("run", "rerun", "5", "-R", "o/r", FAKE_RERUN="1"); self.assertEqual(self.err, "") # somebody stopped it

    def test_the_error_is_the_failed_steps_own(self):
        a = self.run5(("build", "failure", 0, [("Test", "failure", 5), ("Upload", "failure", 5)])); at = lambda t: time.strftime("%Y-%m-%dT%H:%M:%S.5Z ", time.gmtime(1700000000 + t)).encode()
        answers["/storage"] = at(2) + b"##[error]2 is not 3\n" + at(8) + b"##[error]no such folder\n"
        self.gh("run", "rerun", "5", "-R", "o/r", FAKE_RERUN="1"); self.assertIn('build failed in "Test, Upload": 2 is not 3\n', self.err)
        answers["/storage"] = at(5) + b"##[error]2 is not 3\n" + at(5) + b"##[error]Process completed with exit code 1.\n" + at(5) + b"##[error]no such folder\n" # within one second
        self.gh("run", "rerun", "5", "-R", "o/r", FAKE_RERUN="1"); self.assertIn("2 is not 3\n", self.err)

    def test_a_rerun_of_one_job_shows_that_job(self):
        for command in (("run", "rerun", "--job", "2", "-R", "o/r"), ("api", "-X", "POST", "repos/o/r/actions/jobs/2/rerun")):
            a = self.run5(self.FAILED, ("lint", "failure", 10, [("Lint", "failure", 9)])); answers.update({a + "jobs/2": {"run_id": 5}, a + "jobs/2/logs": b"##[error]unused name"})
            self.gh(*command, FAKE_RERUN="1"); self.assertIn('  lint failed in "Lint": unused name\n', self.err); self.assertNotIn("build", self.err)

    ISSUE = "/repos/o/r/issues/5"

    def waits(self, *labels, **more):
        """Issue 5 of o/r, open, with these labels."""
        asked.clear(); answers.clear(); answers[self.ISSUE] = {"html_url": "https://github.com/o/r/issues/5", "state": "open", "labels": [{"name": n} for n in labels], **more}

    def shell(self, line, **env):
        r = subprocess.run(["/bin/bash", "-c", line], env={**self.env, "FAKE_RERUN": "1", **env}, cwd=self.home, capture_output=True, text=True, timeout=60); self.err, self.code = r.stderr, r.returncode; return r.stdout

    def quiet(self, *args, calls=0, code=0, **env):
        """gh with these arguments says and ends as it does by itself, and GitHub is asked this often."""
        self.assertEqual(self.gh(*args, FAKE_RERUN="1", **env), "rerun started %s\n" % " ".join(args)); self.assertEqual((self.err, self.code, len(asked)), ("", code, calls))

    def test_a_comment_on_a_waiting_issue_says_it_still_waits(self):
        api = ("api", "repos/o/r/issues/5/comments", "-f", "body=The allowance ran out.")
        for command in (("issue", "comment", "5", "-R", "o/r", "--body", "It ran out."), ("issue", "comment", "https://github.com/o/r/issues/5#issuecomment-1", "-bIt ran out."), ("issue", "-R", "o/r", "comment", "#5", "-b", "x"), ("-R", "o/r", "issue", "comment", "5", "-b", "x"),
                        ("issue", "comment", "5", "--body=x", "--edit-last=false"), api, (*api, "--jq", ".html_url"), ("api", "-XPOST", "/repos/{owner}/{repo}/issues/5/comments?x=1", "-Fbody=x"), ("api", "--method", "post", "https://api.github.com/repos/o/r/issues/5/comments", "--silent", "--raw-field=body=x")):
            with self.subTest(command=command):
                self.waits("bug", "waiting"); self.assertEqual(self.gh(*command, FAKE_RERUN="1", GH_REPO="o/r"), "rerun started %s\n" % " ".join(command)); self.assertEqual((self.code, [a[:2] for a in asked]), (0, [("GET", self.ISSUE)]))
                for said in ("still marked `waiting`", "https://github.com/o/r/issues/5\n", "  gh issue edit 5 -R o/r --remove-label waiting\n", "`Look again by: <", "a person gave"): self.assertIn(said, self.err)
                self.assertNotIn("already gives", self.err)

    def test_a_comment_that_needs_no_note_gets_none(self):
        say = ("issue", "comment", "5", "-R", "o/r", "--body"); api = ("api", "repos/o/r/issues/5/comments")
        for labels, more in ((("bug",), {}), (("waiting for review",), {}), (("waiting",), {"state": "closed"}), (("waiting",), {"pull_request": {}})): self.waits(*labels, **more); self.quiet(*say, "x", calls=1)
        self.waits("waiting")
        for args in ((*say, "It waits for a day.\n\n**Look again by:** 2027-01-05T10:00Z"), (*api, "-f", "body=x\nLook again by: 2027-01-05T10:00Z"), (*say, "Claimed.\n<!-- ouro-claim: someone -->"), (*api, "-f", "body=Free.\n<!-- ouro-claim-release: someone -->"),
                     api, (*api, "-X", "GET", "-f", "per_page=100"), (*api, "--method=DELETE", "-f", "body=x"), ("api", "-X", "PATCH", "repos/o/r/issues/comments/5", "-f", "body=x"), ("api", "-X", "PATCH", *api[1:], "-f", "body=x"), ("api", "repos/o/r/issues", "-f", "body=see /issues/5/comments"),
                     ("issue", "comment", "5", "--edit-last", "-b", "x"), ("issue", "comment", "5", "--delete-last", "--yes"), ("issue", "comment", "https://github.com/o/r/pull/5", "-b", "x"), ("issue", "comment", "5", "-R", "git.example.com/o/r", "-b", "x"), (*api, "-f", "body=x", "--hostname", "git.example.com")):
            with self.subTest(args=args): self.quiet(*args)
        for env in ({"GH_CACHE_OFF": "1"}, {"GH_HOST": "git.example.com"}): self.quiet(*say, "x", **env)
        self.quiet(*say, "x", code=7, FAKE_RERUN_EXIT="7"); self.quiet(*api, "-f", "body=x", code=7, FAKE_RERUN_EXIT="7")
        self.assertEqual((self.shell("gh issue comment 5 -R o/r -b x 2>/dev/null"), len(asked)), ("rerun started issue comment 5 -R o/r -b x\n", 0)) # nobody can read it

    def test_a_comment_by_number_goes_by_the_folders_repository_when_that_is_on_github(self):
        subprocess.run(["git", "init", "-q", self.home], check=True); subprocess.run(["git", "-C", self.home, "remote", "add", "origin", "x"], check=True)
        for url, notes in (("https://github.com/o/r.git", 1), ("git@github.com:o/r.git", 1), ("ssh://git@ssh.github.com:443/o/r.git", 1), ("git@github.com-work:o/r.git", 1), ("https://git.example.com/o/r.git", 0), ("git@github.example.com:o/r.git", 0), ("ssh://git@git.example.com:22/o/r", 0)):
            subprocess.run(["git", "-C", self.home, "remote", "set-url", "origin", url], check=True)
            for line in ("gh issue comment 5 -b x", "gh api 'repos/{owner}/{repo}/issues/5/comments' -f body=x"):
                with self.subTest(url=url, line=line): self.waits("waiting"); self.shell(line, GH_HOST=""); self.assertEqual((self.err.count("-R o/r --remove-label"), len(asked)), (notes, notes))

    def test_a_label_in_capitals_counts_and_an_issue_that_moved_gets_no_note(self):
        say = ("issue", "comment", "5", "-R", "o/r", "-b", "x"); self.waits("Waiting"); self.gh(*say, FAKE_RERUN="1"); self.assertIn("--remove-label Waiting\n", self.err)
        self.waits("waiting"); there = answers[self.ISSUE]; answers[self.ISSUE] = self.env["GH_CACHE_API"] + "/repositories/9/issues/5"
        for link in ("https://github.com/o/new/issues/5", "https://github.com/o/r/issues/6", "https://github.com/o/r/issues/55"): asked.clear(); answers["/repositories/9/issues/5"] = {**there, "html_url": link}; self.quiet(*say, calls=2) # gh follows a redirect
        self.waits("waiting"); self.gh("issue", "comment", "005", "-R", "o/r", "-b", "x", FAKE_RERUN="1"); self.assertIn("edit 5 -R", self.err)
        self.waits("waiting", html_url="https://github.com/O/R/issues/5"); self.gh(*say, FAKE_RERUN="1"); self.assertIn("edit 5 -R O/R --remove", self.err) # the same one, in GitHub's own letters

    def test_waiting_jq_alone_gives_every_note_as_it_was(self):
        # waiting.json has made-up issues, and the notes the Python version gave for them. windows.mjs uses it too.
        text = open(TOOL + "/waiting.jq").read(); self.assertTrue(text.isascii()); self.assertLess(len(text), 6000) # cmd.exe stops at 8,191 for the whole line
        for case in json.load(open(HERE + "/waiting.json")):
            for form in (text, text.replace("\n", "\r\n")):
                with self.subTest(case=case["name"], crlf=form != text):
                    scripted["/issue"] = [(200, {"Content-Type": "application/json; charset=utf-8"}, case["issue"])]
                    env = {"HOME": self.home, "GH_CONFIG_DIR": self.home + "/no-settings", "GH_TOKEN": "a", **({"WAITING_UNREAD": "1"} if case["unread"] else {})}
                    r = subprocess.run([REAL_GH, "api", self.env["GH_CACHE_API"] + "/issue", "--jq", form], env=env, capture_output=True, encoding="utf-8", timeout=60)
                    self.assertEqual((r.stdout, r.stderr, r.returncode), (case["note"] and case["note"] + "\n", "", 0))

    def test_a_link_that_is_not_an_issue_on_github_gives_no_command(self):
        for link in ("https://git.example.com/o/r/issues/5", "https://github.com/o/r;id/issues/5", "https://github.com/o/$(id)/issues/5", "https://github.com/o/r/issues/5;id", "https://github.com/o/r/issues/5\n", "https://github.com/-o/r/issues/5", "https://github.com/o/r/pull/5", None):
            with self.subTest(link=link):
                scripted["/issue"] = [(200, {"Content-Type": "application/json"}, {"html_url": link, "state": "open", "labels": [{"name": "waiting"}]})]
                r = subprocess.run([REAL_GH, "api", self.env["GH_CACHE_API"] + "/issue", "--jq", open(TOOL + "/waiting.jq").read()], env={"HOME": self.home, "GH_CONFIG_DIR": self.home + "/no-settings", "GH_TOKEN": "a"}, capture_output=True, text=True, timeout=60)
                self.assertEqual((r.stdout, r.stderr, r.returncode), ("", "", 0))

    def test_a_comment_gets_the_same_note_from_waiting_py(self):
        for case in json.load(open(HERE + "/waiting.json")):
            if "other scripts" in case["name"] or case["name"] in ("marked waiting", "another hold, and a comment that couldn't be read"):
                with self.subTest(case=case["name"]):
                    self.waits(); answers[self.ISSUE] = case["issue"]
                    self.shell("gh issue comment 5 -R o/r " + ("-F <(echo x)" if case["unread"] else "-b x"), WAITING_UNREAD="1", GH_FORCE_TTY="1", LC_ALL="C"); self.assertEqual((self.err, self.code), (case["note"] + "\n", 0))

    def test_a_copy_without_waiting_jq_says_nothing(self):
        os.unlink(self.home + "/.local/share/gh-cache/current/waiting.jq"); self.waits("waiting"); self.quiet("issue", "comment", "5", "-R", "o/r", "-b", "x")

    def test_a_script_in_front_that_only_a_shell_can_start_still_posts(self):
        picker = self.home + "/.local/bin/gh"; open(picker, "w").write('exec "$HOME/real/gh" "$@"\n'); os.chmod(picker, 0o755)
        self.assertEqual(self.gh("issue", "comment", "5", "-R", "o/r", "-b", "x", FAKE_RERUN="1"), "rerun started issue comment 5 -R o/r -b x\n"); self.assertEqual(self.code, 0)

    def test_an_error_stream_that_is_full_does_not_hold_the_comment(self):
        self.waits("waiting"); ours, theirs = os.pipe(); os.set_blocking(theirs, False)
        try:
            while True: os.write(theirs, b"x" * 512)
        except BlockingIOError: os.set_blocking(theirs, True)
        p = subprocess.Popen(["gh", "issue", "comment", "5", "-R", "o/r", "-b", "x"], executable=self.cache_gh, env={**self.env, "FAKE_RERUN": "1"}, stdout=subprocess.DEVNULL, stderr=theirs)
        try: self.assertEqual((p.wait(25), len(asked)), (0, 1))
        finally: p.kill(); os.close(ours); os.close(theirs)

    def test_a_comment_from_a_file_or_standard_input_is_read_without_taking_it(self):
        timed = "It waits.\nLook again by: 2027-01-05T10:00Z"; open(self.home + "/timed", "w").write(timed); open(self.home + "/plain", "w").write("x\n> Look again by: 2027-01-05T10:00Z\n"); open(self.home + "/timed.json", "w").write(json.dumps({"body": timed}))
        for how in ("gh issue comment 5 -R o/r -F %s", "gh issue comment 5 -R o/r --body-file - <%s", "gh api repos/o/r/issues/5/comments -F body=@%s", "gh api repos/o/r/issues/5/comments -F body=@- <%s"):
            for name, notes in (("timed", 0), ("plain", 1)):
                with self.subTest(how=how, name=name): self.waits("waiting"); self.shell(how % name); self.assertEqual((self.err.count("still marked"), len(asked)), (notes, notes))
        self.waits("waiting"); self.shell("gh api repos/o/r/issues/5/comments --input timed.json"); self.assertEqual((self.err, asked), ("", []))
        self.waits("waiting"); self.assertIn("words\n", self.shell("gh api repos/o/r/issues/5/comments --input <(echo words)")); self.assertIn("already gives", self.err) # a pipe is left to gh, so what it says isn't known
        got = subprocess.run(["gh", "issue", "comment", "5", "-R", "o/r", "-F", "-"], executable=self.cache_gh, env={**self.env, "FAKE_ECHO": "1"}, input=b"a\x00b\n", capture_output=True); self.assertEqual(json.loads(got.stdout)[1], b"a\x00b\n".hex())

    def test_a_waiting_issue_with_another_hold_says_nothing_about_taking_labels_off(self):
        for other in ("blocked", "hold", "needs a decision"): self.waits("waiting", other); self.gh("issue", "comment", "5", "-R", "o/r", "-b", "x", FAKE_RERUN="1"); self.assertIn("also has the label `%s`" % other, self.err); self.assertNotIn("remove-label", self.err); self.assertNotIn("end the wait", self.err)

    def test_a_slow_or_refused_look_at_the_issue_changes_nothing(self):
        say = ("issue", "comment", "5", "-R", "o/r", "-b", "x"); self.waits("waiting"); answers[self.ISSUE] = None; self.quiet(*say, calls=1)
        answers.clear(); scripted[self.ISSUE] = [(200, {}, lambda: time.sleep(30) or {})]; asked.clear(); began = time.time(); self.quiet(*say, calls=1); self.assertLess(time.time() - began, 25)
        asked.clear(); p = subprocess.Popen(["gh", *say], executable=self.cache_gh, env={**self.env, "FAKE_RERUN": "1"}, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True) # stopped while it looks: the comment is there, so it must not look failed
        while not asked: time.sleep(.05)
        p.send_signal(signal.SIGTERM); said = p.communicate(timeout=8); self.assertEqual((said, p.returncode), (("rerun started %s\n" % " ".join(say), ""), 0))

    def test_killing_a_comment_stops_gh_too(self):
        p = subprocess.Popen(["gh", "issue", "comment", "5", "-R", "o/r", "-b", "x"], executable=self.cache_gh, env={**self.env, "FAKE_FILING": "1"}, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE)
        self.appears(self.home + "/filing"); time.sleep(.5); gh = int(open(self.home + "/filing").read()); p.kill(); p.wait(20)
        for _ in range(100):
            try: os.kill(gh, 0); time.sleep(.1)
            except ProcessLookupError: break
        else: os.kill(gh, signal.SIGKILL); self.fail("gh went on, and would post what its caller takes for failed")
        p.stderr.close()

    def test_killing_the_command_while_it_looks_stops_the_lookup_too(self):
        scripted[self.ISSUE] = [(200, {}, lambda: time.sleep(60) or {})]
        p = subprocess.Popen(["gh", "issue", "comment", "5", "-R", "o/r", "-b", "x"], executable=self.cache_gh, env={**self.env, "FAKE_RERUN": "1"}, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE)
        for _ in range(400):
            if asked: break
            time.sleep(.05)
        gh = int(open(self.home + "/lookup").read()); os.kill(gh, 0); p.kill(); p.wait(20); p.stderr.close()
        for _ in range(100):
            try: os.kill(gh, 0); time.sleep(.1)
            except ProcessLookupError: break
        else: os.kill(gh, signal.SIGKILL); self.fail("the lookup went on")

    def test_a_comment_still_goes_through_the_cache_and_is_noted_once(self):
        picker = self.home + "/.local/bin/gh"; scripted[self.ISSUE] = [(200, {}, {"html_url": "https://github.com/o/r/issues/5", "state": "open", "labels": [{"name": "waiting"}]})]
        for front in (None, 'exec gh "$@"', 'gh "$@"'):
            for more in ((),) if front else ((), ("--jq", ".html_url")):
                with self.subTest(front=front, more=more):
                    if front: open(picker, "w").write("#!/bin/bash\n" + front + "\n"); os.chmod(picker, 0o755)
                    asked.clear(); shutil.rmtree(self.home + "/.cache/gh-cache", ignore_errors=True)
                    out = self.gh("api", "-X", "POST", "-f", "body=x", *more, "/repos/o/r/issues/5/comments", FAKE_METHOD="POST"); self.assertEqual((self.code, self.err.count("still marked")), (0, 1)); self.assertIn("answer 200", out)
                    self.assertEqual([a[:2] for a in asked], [("POST", "/repos/o/r/issues/5/comments"), ("GET", self.ISSUE)]); self.assertEqual([l[1:4] for l in self.lines() if l[2] != "GH"], [["charged", "POST", "/repos/o/r/issues/5/comments"]])

    SECRET = "gho_MADEUPMADEUPMADEUPMADEUPMADEUPMADEUP"

    RUN = "/repos/o/r/actions/runs/7"
    def watch(self, *states, asks=("7", "-R", "o/r"), line="gh run watch %s", jobs=(), **env):
        """`gh run watch` on a run that says these, one look after another, as (status, conclusion). None is a look that fails."""
        asked.clear(); scripted.clear()
        said = [(502, {}, {"message": "Bad gateway"}) if s is None else (200, {}, {"status": s[0], "conclusion": s[1], "run_attempt": 1, "name": "CI | all"}) for s in states]
        scripted[self.RUN] = [said[0], said[-1]]; scripted[self.RUN + "/attempts/1"] = said[1:] or said
        scripted[self.RUN + "/attempts/1/jobs?per_page=100"] = [(200, {}, {"jobs": [{"name": n, "conclusion": c, "html_url": "https://x/" + n} for n, c in jobs]})]
        return self.shell(line % " ".join(asks), FAKE_RUN="1", FAKE_RERUN="", **{"GH_CACHE_WATCH_SECONDS": "0", "GH_CACHE_WATCH_GIVES_UP": "0", **env})

    def test_watching_a_run_takes_few_calls_and_ends_as_gh_does(self):
        busy, good, bad = ("in_progress", None), ("completed", "success"), ("completed", "failure")
        said = self.watch(busy, busy, busy, good); paths = [a[1] for a in asked]
        self.assertEqual((said, self.code), ("✓ Run CI | all (7) completed with 'success'\n", 0)); self.assertEqual(self.err.count("\n"), 1); self.assertIn("gh ouro-pr watch", self.err)
        self.assertEqual(paths, [self.RUN] + [self.RUN + "/attempts/1"] * 3 + [self.RUN]) # no jobs, no annotations
        jobs = [("build", "success"), ("test", "failure"), ("slow", "timed_out"), ("extra", "skipped"), ("late", None)]
        for asks, code in ((("7", "-R", "o/r"), 0), (("-Ro/r", "--exit-status", "7"), 1), (("7", "--repo=https://github.com/o/r", "--exit-status=false", "--compact", "-i", "0"), 0)):
            said = self.watch(busy, bad, asks=asks, jobs=jobs)
            self.assertEqual((said, self.code), ("X Run CI | all (7) completed with 'failure'\nfailure: test https://x/test\ntimed_out: slow https://x/slow\n", code), asks)
        for end, strict, code in ((good, 1, 0), (bad, 0, 0), (bad, 1, 1), (("completed", "cancelled"), 1, 1), (("completed", "skipped"), 1, 1)): # gh 2.108.0 says and ends so
            said = self.watch(end, asks=("7", "-R", "o/r", *["--exit-status"] * strict)); self.assertEqual((said, self.code, self.err, len(asked)), ("Run CI | all (7) has already completed with '%s'\n" % end[1], code, "", 1))

    def test_a_merge_after_gh_run_watch_goes_ahead_only_when_the_run_was_seen_to_end(self):
        busy, good, bad = ("in_progress", None), ("completed", "success"), ("completed", "failure"); line = "gh run watch %s && echo MERGED"
        self.assertIn("MERGED", self.watch(busy, good, line=line)); self.assertIn("MERGED", self.watch(busy, good, line=line, asks=("7", "-R", "o/r", "--exit-status")))
        self.assertIn("MERGED", self.watch(busy, bad, line=line)); self.assertNotIn("MERGED", self.watch(busy, bad, line=line, asks=("7", "-R", "o/r", "--exit-status"))) # as gh's own
        self.assertNotIn("MERGED", self.watch(busy, None, line=line)); self.assertEqual(self.code, 1); self.assertIn("NOT FINISHED", self.err); self.assertIn("502", self.err); self.assertEqual(len(asked), 11)
        self.assertIn("MERGED", self.watch(busy, *[None] * 9, busy, *[None] * 9, good, line=line)) # bad moments don't end it

    def test_a_failing_gh_is_waited_for_longer_than_an_allowance_takes_to_come_back(self):
        busy, good = ("in_progress", None), ("completed", "success")
        self.assertIn("completed with 'success'", self.watch(busy, *[None] * 25, good, GH_CACHE_WATCH_GIVES_UP="4200"))

    def test_a_rerun_while_it_watches_is_waited_for(self):
        self.watch(("in_progress", None), ("completed", "failure")); asked.clear()
        run = lambda status, conclusion, attempt: (200, {}, {"status": status, "conclusion": conclusion, "run_attempt": attempt, "name": "CI"})
        scripted[self.RUN] = [run("in_progress", None, 1), run("queued", None, 2), run("completed", "success", 2)]; scripted[self.RUN + "/attempts/1"] = [run("completed", "failure", 1)]; scripted[self.RUN + "/attempts/2"] = [run("in_progress", None, 2), run("completed", "success", 2)]
        self.assertIn("completed with 'success'", self.shell("gh run watch 7 -R o/r", FAKE_RUN="1", FAKE_RERUN="", GH_CACHE_WATCH_SECONDS="0"))

    def test_what_the_cheap_watch_cant_do_is_ghs_own(self):
        for args in ([], ["7", "8"], ["x7"], ["7", "--new-flag"], ["7", "-R"], ["7", "-R", "ghe.example/o/r"], ["7", "-R", "o"], ["7", "-i", "1m"], ["--help"]): self.assertIn("args run watch%s pid" % "".join(" " + a for a in args), self.gh("run", "watch", *args), args)
        self.assertIn("args run watch 7 pid", self.gh("run", "watch", "7", GH_CACHE_OFF="1")); self.assertIn("args run watch 7 pid", self.gh("run", "watch", "7", GH_HOST="ghe.example"))
        scripted[self.RUN] = [(404, {}, {"message": "Not Found"})]; self.assertIn("args run watch 7 -R o/r pid", self.shell("gh run watch 7 -R o/r", FAKE_RUN="1", FAKE_RERUN="", GH_CACHE_WATCH_SECONDS="0", FAKE_EXIT="1")); self.assertEqual(self.code, 1)

    def test_a_program_in_front_that_hides_its_caller_gets_ghs_own_watch_once(self):
        between = self.home + "/.local/bin/gh"; open(between, "w").write("#!/bin/sh\necho x >>%s/between\n[ $(wc -l <%s/between) -lt 20 ] || exit 9\nperl -e 'exit(system(@ARGV) >> 8)' gh \"$@\"\n" % (self.home, self.home)); os.chmod(between, 0o755)
        self.assertIn("args run watch --help pid", self.gh("run", "watch", "--help")); self.assertLess(len(open(self.home + "/between").readlines()), 12)

    def test_the_repository_gh_was_told_is_the_one_it_watches(self):
        self.assertIn("completed with 'success'", self.watch(("in_progress", None), ("completed", "success"), asks=("7",), GH_REPO="o/r"))
        self.assertIn("args run watch 7 pid", self.gh("run", "watch", "7", GH_REPO="ghe.example/o/r"))

    def test_control_c_stops_the_script_that_called_it(self):
        scripted[self.RUN] = scripted[self.RUN + "/attempts/1"] = [(200, {}, {"status": "in_progress", "conclusion": None, "run_attempt": 1, "name": "CI"})]
        p = subprocess.Popen(["/bin/bash", "-c", "gh run watch 7 -R o/r\necho MERGED"], env={**self.env, "FAKE_RUN": "1"}, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, start_new_session=True)
        p.stderr.readline(); time.sleep(1); os.killpg(p.pid, signal.SIGINT); said, _ = p.communicate(timeout=10); self.assertEqual((said, p.returncode), ("", -signal.SIGINT))

    def test_the_cheap_watch_works_without_the_rest_of_this(self):
        for end, code in (("success", 0), ("failure", 1)):
            said = self.watch(("in_progress", None), ("completed", end), asks=("7", "-R", "o/r", "--exit-status"), line="PATH=/usr/bin:/bin:%s; bash %s/run-watch.sh %s/real/gh run watch %%s" % (os.path.dirname(sys.executable), TOOL, self.home))
            self.assertIn("completed with '%s'" % end, said); self.assertEqual(self.code, code); self.assertFalse(os.path.exists(self.home + "/.cache/gh-cache"))

    def test_it_never_looks_faster_than_its_own_pace_and_leaves_nothing_behind(self):
        busy = ("in_progress", None); scripted[self.RUN] = scripted[self.RUN + "/attempts/1"] = [(200, {}, {"status": "in_progress", "conclusion": None, "run_attempt": 1, "name": "CI"})]
        for asks, pace in (("", 60), ("-i 5", 60), ("--interval 120", 120)):
            p = subprocess.Popen(["/bin/bash", "-c", "exec gh run watch 7 -R o/r " + asks], env={**self.env, "FAKE_RUN": "1"}, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
            self.assertIn("every %d seconds" % pace, p.stderr.readline()); deadline = time.time() + 20
            while not (child := subprocess.run(["pgrep", "-P", str(p.pid), "sleep"], capture_output=True, text=True).stdout.split()) and time.time() < deadline: time.sleep(.05)
            self.assertEqual(subprocess.run(["ps", "-o", "args=", "-p", child[0]], capture_output=True, text=True).stdout.split(), ["sleep", str(pace)])
            p.terminate(); p.communicate(timeout=10); self.assertEqual(p.returncode, -signal.SIGTERM); time.sleep(.2)
            self.assertEqual(subprocess.run(["ps", "-o", "stat=", "-p", child[0]], capture_output=True, text=True).stdout.strip()[:1].replace("Z", ""), "")

    def sign_in(self, **more):
        """gh's own list of its sign-ins, with one GitHub refused. The made-up token stands where gh says it puts none."""
        account = {"state": "error", "error": "HTTP 401: Bad credentials", "active": True, "login": "someone", "tokenSource": self.home + "/.config/gh/hosts.yml", "token": self.SECRET, **more}
        return json.dumps({"hosts": {"github.com": [account]}})

    def test_a_refused_sign_in_says_when_it_was_written_when_it_ends_and_its_kind(self):
        hosts = self.home + "/.config/gh/hosts.yml"; now = time.time(); os.utime(hosts, (now, now - 1900)); at = lambda t, form="%Y-%m-%dT%H:%M:%S": time.strftime(form, time.gmtime(now + t))
        plain = self.gh("auth", "status", FAKE_SIGN_IN=self.sign_in(), GH_CACHE_OFF="1"); self.assertEqual((self.code, self.err), (1, "The token is invalid.\n"))
        for more, told in (({"refreshable": True, "tokenExpiresAt": at(25300) + ".123456789Z", "refreshTokenExpiresAt": at(-90000) + "Z"},
                            ("`refreshable_oauth_token`", "last changed %s (32 minutes ago)" % at(-1900, "%Y-%m-%d %H:%MZ"), "access token %s (in 7 hours), refresh token %s (1 day ago)" % (at(25300, "%Y-%m-%d %H:%MZ"), at(-90000, "%Y-%m-%d %H:%MZ")), "running out isn't why")),
                           ({}, ("`oauth_token`", "no end date", "(32 minutes ago)")), ({"tokenSource": "keyring"}, ("keychain, not hosts.yml",)), ({"tokenSource": "GH_TOKEN", "login": ""}, ("The token in GH_TOKEN",))):
            with self.subTest(more=more):
                self.assertEqual((self.gh("auth", "status", FAKE_SIGN_IN=self.sign_in(**more)), self.code), (plain, 1)); self.assertTrue(self.err.startswith("The token is invalid.\n"))
                for said in told + ("leave that file closed", "`refresh` and `logout` alone"): self.assertIn(said, self.err)

    def test_nothing_from_the_sign_in_but_what_is_named_can_be_shown(self):
        for name in ("error", "login", "tokenSource", "tokenExpiresAt", "refreshTokenExpiresAt", "refreshable", "scopes"):
            self.gh("auth", "status", FAKE_SIGN_IN=self.sign_in(**{"refreshable": True, name: "HTTP 401: Bad credentials " + self.SECRET if name == "error" else self.SECRET}))
            self.assertIn("What's safe to know", self.err, name); self.assertNotIn("MADEUP", self.err, name)

    def test_a_sign_in_status_with_nothing_refused_is_ghs_own(self):
        for env in ({"FAKE_SIGN_IN": self.sign_in(), "FAKE_EXIT": "0"}, {"FAKE_SIGN_IN": self.sign_in(error="dial tcp: no such host")}, {"FAKE_SIGN_IN": self.sign_in(error="HTTP 401: Requires authentication")}, {"FAKE_SIGN_IN": self.sign_in(state="success")}, {"FAKE_SIGN_IN": '{"hosts":{}}'}, {"FAKE_SIGN_IN": "not json"}):
            with self.subTest(env=env): self.assertEqual((self.gh("auth", "status", **env), self.err, self.code), ("said on output\n", "The token is invalid.\n", int(env.get("FAKE_EXIT", 1))))
        self.assertEqual((self.gh("auth", "status", "--json", "hosts", "--no-refresh", FAKE_SIGN_IN=self.sign_in()), self.err), (self.sign_in() + "\n", ""))
        p = subprocess.Popen(["gh", "auth", "status"], executable=self.cache_gh, env={**self.env, "FAKE_SIGN_IN": self.sign_in(), "FAKE_HOLD": "30"}, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
        self.assertEqual((p.stdout.readline(), p.stderr.readline()), ("said on output\n", "The token is invalid.\n")) # it has said everything, so the signal can't come first
        p.send_signal(signal.SIGTERM); self.assertEqual(p.communicate(timeout=20), ("got 15\n", "")); self.assertEqual(p.returncode, -signal.SIGTERM)

    def test_a_refused_call_says_so_once_and_changes_nothing_else(self):
        out = self.gh("api", "/ended", FAKE_FIRST="/ended", FAKE_EXIT="1"); self.assertIn("answer 401 None None 15 Bad credentials", out); self.assertEqual((self.code, self.err.count("GitHub refused this sign-in (401).")), (1, 1))
        for said in ("`gh auth status`", "leave that file closed", "`refresh` and `logout` alone"): self.assertIn(said, self.err)
        for path in ("/ended-as-githubs", "/ended-zipped"): self.assertIn("answer 401 None None 15 Bad credentials", self.gh("api", path)); self.assertIn("(401)", self.err)
        self.assertIn("cut off IncompleteRead", self.gh("api", "/ended-cut")); self.assertEqual((self.code, self.notes()[-1]), (1, "charged"))
        self.gh("api", "/ended", GH_TOKEN=self.SECRET); self.assertIn("the token in GH_TOKEN", self.err); self.assertNotIn("MADEUP", self.err)
        for path in ("/thing", "/refused", "/app"): self.gh("api", path); self.assertEqual(self.err, "")
        self.assertIn("answer 401 None None 11 A JWT, plea", self.gh("api", "/app")); self.gh("api", "-H", "Authorization: Bearer x", "/ended"); self.assertEqual(self.err, "")
        os.unlink(self.home + "/.local/share/gh-cache/current/signin.py"); self.assertIn("answer 401", self.gh("api", "/ended")); self.assertEqual(self.err, "")

    def test_a_sign_in_status_never_costs_gh_itself(self):
        share = self.home + "/.local/share/gh-cache/current/"; env = {**self.env, "FAKE_SIGN_IN": self.sign_in()}
        r = subprocess.run(["bash", "-c", "set -o pipefail; gh auth status 2>&1 | head -1; exit $?"], env={**env, "FAKE_SLEEP": "1"}, capture_output=True, text=True, timeout=60); self.assertEqual((r.returncode, r.stdout), (1, "said on output\n")) # the reader has gone by then
        closed = [subprocess.run(["bash", "-c", "gh auth status 2>&-"], env={**env, "GH_CACHE_OFF": off}, capture_output=True, text=True, timeout=60) for off in ("", "1")]; self.assertEqual(closed[0].returncode, 1); self.assertEqual(closed[0].stdout, closed[1].stdout)
        picker = self.home + "/.local/bin/gh"; open(picker, "w").write('#!/bin/bash\nIFS=:\nfor d in $PATH; do if [ -x "$d/gh" ] && ! [ "$d/gh" -ef "$0" ]; then "$d/gh" "$@"; exit; fi; done\n'); os.chmod(picker, 0o755)
        self.gh("auth", "status", FAKE_SIGN_IN=self.sign_in()); self.assertEqual((self.code, self.err.count("GitHub refused a sign-in")), (1, 1)); os.unlink(picker)
        for older in ("", None): # as when a version changes just then
            open(share + "rerun.py", "w").write(older) if older is not None else os.unlink(share + "rerun.py")
            self.assertEqual((self.gh("auth", "status", FAKE_SIGN_IN=self.sign_in()), self.err, self.code), ("said on output\n", "The token is invalid.\n", 1))

    def test_a_long_gh_lets_go_of_its_errors_once_github_answers(self):
        p = subprocess.Popen(["gh", "api", "/thing"], executable=self.cache_gh, env={**self.env, "FAKE_CLOSE_ERRORS": "1", "FAKE_AFTER": "5"}, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
        self.assertEqual(p.stderr.read(), ""); self.assertIsNone(p.poll()); p.kill(); p.communicate()

    def test_any_trouble_means_plain_gh(self):
        self.assertIn("through nothing", self.gh("api", "/thing", GH_CACHE_OFF="1")); self.assertIn("through nothing", self.gh("api", "/thing", HTTPS_PROXY="http://p"))
        shutil.rmtree(self.home + "/.cache/gh-cache", ignore_errors=True) # the two before wrote themselves down there
        os.makedirs(self.home + "/.cache", exist_ok=True); open(self.home + "/.cache/gh-cache", "w").close()
        self.assertIn("through nothing", self.gh("api", "/thing")); os.unlink(self.home + "/.cache/gh-cache")
        open(self.home + "/.config/gh/config.yml", "w").write("http_unix_socket: /their/own\n"); self.assertIn("through nothing", self.gh("api", "/thing"))
        os.unlink(self.home + "/.local/share/gh-cache/current/gh_cache.py"); self.assertIn("through nothing", self.gh("api", "/thing"))

    def file(self, *args, found=("o/x/1", "o/r/2", "o/x/3", "o/r/4", "o/x/5", "o/r/6", "o/r/7"), cwd=None, **env):
        items = [{"title": "about\x1b\n" + f, "html_url": "https://github.com/%s/issues/%s" % tuple(f.rsplit("/", 1)), "repository_url": "https://api.github.com/repos/" + f.rsplit("/", 1)[0]} for f in found]
        self.addCleanup(lambda: os.path.exists(self.home + "/searched") and os.unlink(self.home + "/searched"))
        r = subprocess.run(["gh", "issue", "create", *args], env={**self.env, "FAKE_FOUND": json.dumps({"items": items}), **env}, cwd=cwd or self.home, input="", capture_output=True, text=True, timeout=60, executable=self.cache_gh)
        self.assertIn("args issue create", r.stdout); self.assertNotIn("closest", r.stdout); self.err = r.stderr; self.code = r.returncode
        return [l.strip()[19:] for l in r.stderr.splitlines() if "/issues/" in l]

    def searched(self):
        try: return open(self.home + "/searched").read().splitlines()
        except FileNotFoundError: return []

    def test_filing_shows_the_closest_five_and_still_files(self):
        self.assertEqual(self.file("-R", "o/r", "--title", "a thing"), ["o/x/issues/1", "o/r/issues/2", "o/x/issues/3", "o/r/issues/4", "o/x/issues/5", "o/r/issues/6"])
        self.assertIn("  about  o/r/2\n", self.err); self.assertEqual(self.file("-R", "o/r", "-t", "a thing", found=()), []); self.assertEqual(self.err, "")
        self.assertEqual(len(self.file("-R", "o/r", "-t", "the graphql allowance", "-b", "a graphql call", HTTPS_PROXY="http://127.0.0.1:1")), 6)

    def test_an_issue_github_gave_no_link_for_is_not_filed(self):
        for body in (("-b", "words"), ("--body-file=-",)):
            self.file("-R", "o/r", "-t", "x", *body, found=()); self.assertEqual((self.err, self.code), ("", 0))
            self.file("-R", "o/r", "-t", "x", *body, found=(), FAKE_NO_LINK="1"); self.assertIn("NOT FILED", self.err); self.assertEqual(self.code, 1)
        self.file("-R", "o/r", "-t", "x", "-b", "words", found=(), FAKE_EXIT="4", FAKE_NO_LINK="1"); self.assertEqual((self.err, self.code), ("", 4))
        run = {"env": {**self.env, "FAKE_FOUND": '{"items": []}', "FAKE_NO_LINK": "1"}, "executable": self.cache_gh}
        for before in (("-R", "o/r", "issue", "create"), ("issue", "--repo", "o/r", "new"), ("--repo=o/r", "issue", "create")):
            r = subprocess.run(["gh", *before, "-t", "x", "-b", "words"], capture_output=True, text=True, **run); self.assertEqual((r.returncode, "NOT FILED" in r.stderr), (1, True), before)
        near, far = os.openpty(); self.addCleanup(os.close, near); self.addCleanup(os.close, far)
        r = subprocess.run(["gh", "issue", "create", "-R", "o/r", "-t", "x", "-b", "words"], stdin=far, stdout=far, stderr=subprocess.PIPE, text=True, **run); self.assertEqual((r.returncode, r.stderr), (0, "")) # a person's terminal
        r = subprocess.run(["bash", "-c", "gh issue create -R o/r -t x -F <(echo words)"], env={**self.env, "FAKE_FOUND": '{"items": []}'}, capture_output=True, text=True); self.assertEqual((r.returncode, "words" in r.stdout), (0, True))

    def test_killing_a_filing_stops_gh_too(self):
        p = subprocess.Popen(["gh", "issue", "create", "-R", "o/r", "-t", "x", "-b", "words"], env={**self.env, "FAKE_FOUND": '{"items": []}', "FAKE_FILING": "1"}, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, executable=self.cache_gh)
        started = self.home + "/filing"
        for _ in range(300):
            if os.path.exists(started) and open(started).read(): break
            time.sleep(0.1)
        time.sleep(1); p.kill(); p.wait(); p.stdout.close(); gh = int(open(started).read())
        for _ in range(100):
            try: os.kill(gh, 0)
            except ProcessLookupError: return
            time.sleep(0.1)
        os.kill(gh, signal.SIGKILL); self.fail("gh went on after its caller was killed")

    def test_the_title_is_searched_as_words(self):
        for args in (["-Ro/r", "-tfix: it"], ["--repo=https://github.com/o/r", "--title=fix it"], ["-b", "-tno", "-R", "o/r", "-t", '"fix" (it) OR -it']): self.file(*args)
        self.assertEqual(self.searched(), ["q=fix it is:issue is:open repo:o/r"] * 2 + ["q=fix it it is:issue is:open repo:o/r"])
        self.file("-R", "ourostack/r", "-t", "x" * 256); self.assertEqual(self.searched()[-1], "q=" + "x" * 180 + " is:issue is:open org:ourostack")

    def test_the_folders_repository_is_used(self):
        folder = self.home + "/clone"; os.makedirs(folder); git = lambda *a: subprocess.run(["git", *a], cwd=folder, check=True, env={**self.env, "GIT_CONFIG_NOSYSTEM": "1"})
        git("init", "-q"); git("remote", "add", "origin", "git@github.com:me/fork.git"); self.file("-t", "x", cwd=folder); git("remote", "add", "upstream", "https://github.com/o/r.git"); self.file("-t", "x", cwd=folder)
        git("config", "remote.origin.gh-resolved", "base"); self.file("-t", "x", cwd=folder); self.file("-t", "x", cwd=folder, GH_REPO="o/other")
        self.assertEqual([q.split("repo:")[1] for q in self.searched()], ["me/fork", "o/r", "me/fork", "o/other"])

    def test_without_a_list_it_files_with_nothing_said(self):
        t = ("-R", "o/r", "-t", "x")
        for args, env in ((("-R", "o/r"), {}), ((*t, "--web"), {}), (t, {"GH_CACHE_OFF": "1"}), (("-t", "x"), {})): self.assertEqual((self.file(*args, **env), self.err, self.searched()), ([], "", []))
        for env in ({"FAKE_REFUSED": "1"}, {"FAKE_FOUND": "not json"}): self.assertEqual((self.file(*t, **env), self.err), ([], ""))
        r = subprocess.run("gh issue create -R o/r -t x 2>&-", shell=True, env={**self.env, "FAKE_FOUND": json.dumps({"items": [{"title": "t", "html_url": "u", "repository_url": "/repos/o/r"}]})}, stdout=subprocess.PIPE, text=True); self.assertTrue(r.stdout.startswith("args issue create"))
        os.unlink(self.home + "/.local/share/gh-cache/current/closest.py"); self.assertEqual((self.file(*t), self.err), ([], ""))

    def test_kept_answers_are_private(self):
        self.gh("api", "/thing"); d = self.home + "/.cache/gh-cache"; self.assertEqual(os.stat(d).st_mode & 0o777, 0o700)

    def test_many_at_once(self):
        ps = [threading.Thread(target=lambda: out.append(subprocess.run(["gh", "api", "/thing"], executable=self.cache_gh, env=self.env, capture_output=True, text=True).stdout)) for _ in range(12)]; out = []
        [p.start() for p in ps]; [p.join() for p in ps]; self.assertEqual(sum("5 first" in o for o in out), 12)

    def updater(self, script="", age=10800):
        """An installed updater whose last attempt is this old, and a stand-in launchctl that writes down what it's asked."""
        agents, state, stubs = self.home + "/Library/LaunchAgents", self.home + "/.local/share/gh-cache/state", self.home + "/stubs"
        for d in (agents, state, stubs): os.makedirs(d, exist_ok=True)
        open(agents + "/bot.ouro.gh-cache.update.plist", "w").close()
        if os.path.exists(state + "/checked"): os.remove(state + "/checked") # from an updater this test made before
        open(state + "/attempt", "w").close(); os.utime(state + "/attempt", (time.time() - age,) * 2)
        open(stubs + "/launchctl", "w").write('#!/bin/bash\necho "$*" >>"$HOME/launchctl.log"\n' + script + "\n"); os.chmod(stubs + "/launchctl", 0o755)
        self.env["PATH"] = stubs + ":" + self.env["PATH"]
        return state

    def launchctl(self, times=0, wait=10):
        """What launchctl was asked, once it has been asked this often. With 0, what it was asked after a while."""
        end = time.time() + (wait if times else 3)
        while True:
            try: asked_ = open(self.home + "/launchctl.log").read().splitlines()
            except FileNotFoundError: asked_ = []
            if time.time() > end or (times and len(asked_) >= times): return [a.split()[0] for a in asked_]
            time.sleep(0.05)

    def appears(self, path, wait=10):
        end = time.time() + wait
        while time.time() < end:
            if os.path.exists(path) and os.path.getsize(path): return
            time.sleep(0.05)
        self.fail(path + " never came")

    def on_a_terminal(self, *args):
        ours, theirs = os.openpty()
        try:
            r = subprocess.run([self.cache_gh, *args], env=self.env, stdout=subprocess.PIPE, stderr=theirs, text=True, timeout=60)
            os.write(theirs, b"end"); said = b""
            while not said.endswith(b"end"): said += os.read(ours, 4096)
            return said[:-3].decode()
        finally:
            os.close(ours); os.close(theirs)

    def test_a_stopped_updater_is_loaded_again_and_gh_says_nothing_new(self):
        for args in (["pr", "list"], ["api", "/thing"]):
            shutil.rmtree(self.home + "/stubs", ignore_errors=True); path = self.env["PATH"]
            if os.path.exists(self.home + "/launchctl.log"): os.remove(self.home + "/launchctl.log")
            self.updater('[ "$1" = bootstrap ] || exit 113')
            out = self.gh(*args); self.assertEqual((self.code, self.err), (0, "")); self.assertIn("args " if args[0] == "pr" else "5 first", out)
            self.assertEqual(self.launchctl(2), ["print", "bootstrap"]); self.env["PATH"] = path
        asked_ = open(self.home + "/launchctl.log").read().splitlines()
        self.assertEqual(asked_[1], "bootstrap gui/%d %s/Library/LaunchAgents/bot.ouro.gh-cache.update.plist" % (os.getuid(), self.home))

    def test_an_updater_thats_loaded_or_ran_lately_is_left_alone(self):
        state = self.updater(age=3600); self.gh("pr", "list"); self.assertEqual(self.launchctl(), [])
        os.utime(state + "/attempt", (time.time() - 10800,) * 2); self.gh("pr", "list")
        self.assertEqual(self.launchctl(1), ["print"]); self.assertEqual(self.launchctl(), ["print"]); self.assertFalse(os.path.exists(state + "/stopped"))
        self.gh("pr", "list"); self.assertEqual(self.launchctl(), ["print"]) # found loaded, so not asked again by every command

    def test_a_loaded_but_stuck_updater_is_told_to_a_terminal_after_a_second_look(self):
        state = self.updater('[ "$1" != print ] || echo "	path = $HOME/Library/LaunchAgents/bot.ouro.gh-cache.update.plist"')
        self.assertNotIn("updater", self.on_a_terminal("pr", "list")); self.appears(state + "/stale")
        self.assertFalse(os.path.exists(state + "/stopped"))
        os.utime(state + "/checked", (time.time() - 900,) * 2)
        self.gh("pr", "list"); self.assertEqual(self.launchctl(2), ["print"] * 2); self.launchctl()
        self.assertFalse(os.path.exists(state + "/stopped"), "two looks without ten minutes between aren't enough")
        os.utime(state + "/stale", (time.time() - 900,) * 2); os.utime(state + "/checked", (time.time() - 900,) * 2)
        self.gh("pr", "list"); self.appears(state + "/stopped"); self.assertEqual((self.code, self.err), (0, ""))
        said = self.on_a_terminal("pr", "list")
        self.assertIn("its updater is loaded but still hasn't recorded a recent attempt", said)
        self.assertIn("launchctl print gui/%d/bot.ouro.gh-cache.update" % os.getuid(), said)
        self.assertEqual(self.launchctl(), ["print"] * 3, "a loaded job is never unloaded or started again")
        os.utime(state + "/attempt", (time.time() + 5,) * 2)
        self.assertNotIn("updater", self.on_a_terminal("pr", "list"))

    def test_a_new_attempt_starts_a_loaded_updaters_grace_period_again(self):
        state = self.updater(); self.gh("pr", "list"); self.appears(state + "/stale")
        os.utime(state + "/stale", (time.time() - 18000,) * 2) # it ran since then, but that attempt is old too
        os.utime(state + "/checked", (time.time() - 900,) * 2)
        self.gh("pr", "list"); self.assertEqual(self.launchctl(2), ["print"] * 2); self.launchctl()
        self.assertFalse(os.path.exists(state + "/stopped"))
        self.assertGreater(os.stat(state + "/stale").st_mtime, os.stat(state + "/attempt").st_mtime)
        os.utime(state + "/checked", (time.time() - 900,) * 2)
        open(state + "/stopped", "w").write("gh-cache: old warning\n")
        open(self.home + "/stubs/launchctl", "a").write('touch "$HOME/.local/share/gh-cache/state/attempt"\n')
        self.gh("pr", "list"); self.assertEqual(self.launchctl(3), ["print"] * 3); self.launchctl()
        self.assertFalse(os.path.exists(state + "/stale")); self.assertFalse(os.path.exists(state + "/stopped"))

    def test_a_loaded_updater_with_no_attempt_is_not_silently_healthy(self):
        state = self.updater(); os.remove(state + "/attempt")
        self.gh("pr", "list"); self.appears(state + "/stale"); self.assertFalse(os.path.exists(state + "/stopped"))
        os.utime(state + "/stale", (time.time() - 900,) * 2); os.utime(state + "/checked", (time.time() - 900,) * 2)
        self.gh("pr", "list"); self.appears(state + "/stopped"); self.assertEqual(self.launchctl(), ["print"] * 2)

    def test_sleep_between_looks_starts_the_loaded_updaters_grace_period_again(self):
        state = self.updater()
        open(self.home + "/stubs/sysctl", "w").write('#!/bin/sh\necho "${WAKE:-before}"\n'); os.chmod(self.home + "/stubs/sysctl", 0o755)
        self.gh("pr", "list"); self.appears(state + "/stale")
        os.utime(state + "/stale", (time.time() - 900,) * 2); os.utime(state + "/checked", (time.time() - 900,) * 2)
        self.env["WAKE"] = "after"; self.gh("pr", "list"); self.assertEqual(self.launchctl(2), ["print"] * 2); self.launchctl()
        self.assertFalse(os.path.exists(state + "/stopped")); self.assertEqual(open(state + "/stale").read(), "after\n")
        os.utime(state + "/stale", (time.time() - 900,) * 2); os.utime(state + "/checked", (time.time() - 900,) * 2)
        self.gh("pr", "list"); self.appears(state + "/stopped"); self.assertEqual(self.launchctl(), ["print"] * 3)

    def test_loading_an_updater_again_clears_the_previous_suspicion(self):
        state = self.updater('[ "$1" = bootstrap ] || exit 113')
        open(state + "/stale", "w").write("\n"); os.utime(state + "/stale", (time.time() - 900,) * 2)
        self.gh("pr", "list"); self.assertEqual(self.launchctl(2), ["print", "bootstrap"]); self.launchctl()
        self.assertFalse(os.path.exists(state + "/stale")); self.assertFalse(os.path.exists(state + "/stopped"))

    def test_loading_the_updater_never_holds_gh_up(self):
        self.updater("sleep 5"); start = time.time(); self.gh("pr", "list")
        self.assertLess(time.time() - start, 4); self.assertEqual(self.launchctl(1), ["print"])

    def test_a_terminal_that_closes_with_gh_doesnt_stop_the_loading(self):
        # The first look ends only once the terminal has closed, however slow the machine is.
        self.updater('[ "$1" != print ] || { for _ in {1..300}; do [ ! -e "$HOME/closed" ] || exit 113; sleep 0.1; done; }')
        pid, terminal = pty.fork()
        if not pid:
            signal.signal(signal.SIGHUP, signal.SIG_DFL) # whoever runs the tests may ignore it, and that is inherited
            os.execve(self.cache_gh, ["gh", "pr", "list"], self.env)
        try:
            while os.read(terminal, 4096): pass
        except OSError: pass # how Linux says it closed
        os.waitpid(pid, 0); os.close(terminal); open(self.home + "/closed", "w").close(); self.assertEqual(self.launchctl(2), ["print", "bootstrap"])

    def test_an_updater_that_cant_be_loaded_is_told_to_a_terminal_only(self):
        state = self.updater("exit 5")
        self.assertNotIn("updater", self.on_a_terminal("pr", "list")); self.assertEqual(self.launchctl(4), ["print", "bootstrap", "print", "print-disabled"])
        self.appears(state + "/stopped"); self.assertIn("its updater has stopped", self.on_a_terminal("pr", "list"))
        self.gh("pr", "list"); self.assertEqual(self.err, "")
        self.assertEqual(len(self.launchctl()), 4) # not asked again by every command
        os.utime(state + "/checked", (time.time() - 900,) * 2); self.gh("pr", "list"); self.assertEqual(len(self.launchctl(8)), 8)
        os.utime(state + "/attempt", (time.time() + 5,) * 2) # it ran again
        self.assertNotIn("updater", self.on_a_terminal("pr", "list"))

    def test_a_sandbox_that_may_not_load_it_leaves_that_to_a_gh_outside(self):
        # 5 and 71 are what macOS 15 answers in one.
        state = self.updater('[ "$1" = bootstrap ] || exit 113; [ -z "$SANDBOXED" ] || exit 5'); self.env["SANDBOXED"] = "1"
        open(self.home + "/stubs/sandbox-exec", "w").write('#!/bin/bash\necho sandbox-exec >>"$HOME/launchctl.log"\n[ -z "$SANDBOXED" ] || exit 71\n'); os.chmod(self.home + "/stubs/sandbox-exec", 0o755)
        self.gh("pr", "list"); tried = ["print", "bootstrap", "print", "sandbox-exec"]
        self.assertEqual(self.launchctl(4), tried); self.assertEqual(self.launchctl(), tried); self.assertFalse(os.path.exists(state + "/stopped"))
        del self.env["SANDBOXED"]; self.gh("pr", "list"); self.assertEqual(self.launchctl(7), tried + ["sandbox-exec", "print", "bootstrap"])

    def test_a_look_that_hangs_or_cant_be_noted_isnt_started_by_every_command(self):
        state = self.updater("sleep 8"); self.gh("pr", "list"); self.launchctl(1); self.gh("pr", "list"); self.assertEqual(self.launchctl(), ["print"])
        os.remove(state + "/checked"); os.remove(self.home + "/launchctl.log"); os.chmod(state, 0o500)
        try: self.gh("pr", "list"); self.assertEqual(self.launchctl(), [])
        finally: os.chmod(state, 0o700)

    def test_a_launchctl_that_hangs_is_ended_and_said(self):
        state = self.updater("exec sleep 60"); self.gh("pr", "list", GH_CACHE_LAUNCHCTL_SECONDS="3"); self.appears(state + "/stopped", 50)
        self.assertEqual(self.launchctl(4), ["print", "bootstrap", "print", "print-disabled"])

    def test_without_its_state_folder_the_updater_is_still_loaded_again(self):
        shutil.rmtree(self.updater('[ "$1" = bootstrap ] || exit 113')); self.gh("pr", "list"); self.assertEqual(self.launchctl(2), ["print", "bootstrap"])

    def test_the_loaded_updater_has_to_be_this_home_folders(self):
        path = self.env["PATH"]; mine = "Library/LaunchAgents/bot.ouro.gh-cache.update.plist"; os.symlink(self.home, self.home + "/link"); open(self.home + "/other.plist", "w").close()
        for loaded, asked_, said in ((self.home + "/link/" + mine, ["print"], None), (self.home + "/other.plist", ["print"], "another home folder's"), ("/gone/" + mine, ["print", "bootout", "bootstrap"], None)):
            state = self.updater('[ "$1" != print ] || echo "	path = %s"' % loaded); self.gh("pr", "list")
            self.assertEqual(self.launchctl(len(asked_)), asked_); self.assertEqual(self.launchctl(), asked_)
            if said: self.appears(state + "/stopped"); self.assertIn(said, open(state + "/stopped").read())
            else: self.assertFalse(os.path.exists(state + "/stopped"))
            os.remove(self.home + "/launchctl.log"); self.env["PATH"] = path

    def test_a_caller_can_end_all_gh_left_and_waits_for_none_of_it(self):
        self.updater('[ "$1" != print ] || { for _ in {1..300}; do [ ! -e "$HOME/closed" ] || exit 113; sleep 0.1; done; }')
        ours, theirs = os.pipe() # some callers wait until everything they gave a command is closed, whatever its number
        r = subprocess.Popen(["gh", "pr", "list"], env=self.env, executable=self.cache_gh, stdout=subprocess.DEVNULL, pass_fds=[theirs], start_new_session=True); os.close(theirs)
        r.wait(60); self.assertEqual(self.launchctl(1), ["print"])
        self.assertEqual((select.select([ours], [], [], 5)[0], os.read(ours, 1)), ([ours], b"")); os.close(ours)
        try: os.killpg(r.pid, signal.SIGKILL)
        except (ProcessLookupError, PermissionError): pass # nothing was left in it
        open(self.home + "/closed", "w").close(); self.assertEqual(self.launchctl(2), ["print", "bootstrap"])

    def test_an_updater_turned_off_on_purpose_is_called_that(self):
        state = self.updater('[ "$1" != print-disabled ] || echo "		\\"bot.ouro.gh-cache.update\\" => disabled"; exit 5'); self.gh("pr", "list"); self.appears(state + "/stopped")
        said = self.on_a_terminal("pr", "list"); self.assertIn("turned off", said); self.assertIn("launchctl enable gui/%d/bot.ouro.gh-cache.update" % os.getuid(), said)
        os.remove(self.home + "/launchctl.log"); r = self.load('[ "$1" != print-disabled ] || echo "		\\"bot.ouro.gh-cache.update\\" => disabled"')
        self.assertIn("turned off", r.stderr); self.assertEqual(self.launchctl(), ["print", "print-disabled"]) # not unloaded, since it couldn't be loaded again

    def test_uninstalling_unloads_one_loaded_meanwhile_and_one_whose_home_folder_has_gone(self):
        self.updater('[ "$1" != print ] || [ -e "$HOME/.local/share/gh-cache" ] || echo "	path = /gone/bot.ouro.gh-cache.update.plist"')
        self.assertEqual(subprocess.run(["bash", TOOL + "/install.sh", "--uninstall"], env=self.env, capture_output=True, timeout=60).returncode, 0)
        self.assertEqual(self.launchctl(3), ["print", "print", "bootout"])

    def test_uninstalling_wins_from_an_update_that_writes_the_file_again(self):
        plist = self.home + "/Library/LaunchAgents/bot.ouro.gh-cache.update.plist"
        self.updater('[ "$1" != print ] || [ -e "$HOME/unloaded" ] || { touch "%s"; echo "	path = %s"; }; [ "$1" != bootout ] || touch "$HOME/unloaded"' % (plist, plist))
        self.assertEqual(subprocess.run(["bash", TOOL + "/install.sh", "--uninstall"], env=self.env, capture_output=True, timeout=60).returncode, 0)
        self.assertEqual(self.launchctl(3), ["print", "bootout", "print"]); self.assertFalse(os.path.exists(plist))

    def test_uninstalling_leaves_a_gh_running_just_then_nothing_to_load(self):
        plist = "$HOME/Library/LaunchAgents/bot.ouro.gh-cache.update.plist"
        self.updater('[ "$1" != print ] || echo "	path = %s"; ! [ -e "%s" ] || echo "still there" >>"$HOME/launchctl.log"' % (plist, plist))
        for _ in range(2): # the second as after one stopped halfway, when the file has gone and the updater may not have
            self.assertEqual(subprocess.run(["bash", TOOL + "/install.sh", "--uninstall"], env=self.env, capture_output=True, timeout=60).returncode, 0)
        self.assertEqual(self.launchctl(8), ["print", "bootout"] * 4) # it looks again at the end

    def test_a_throwaway_home_leaves_the_users_real_updater_loaded(self):
        real = self.home + "/real.plist"; open(real, "w").close()
        r = self.load('[ "$1" != print ] || echo "	path = %s"' % real)
        self.assertEqual(r.returncode, 0); self.assertIn("another home folder's", r.stderr)
        self.assertEqual(subprocess.run(["bash", TOOL + "/install.sh", "--uninstall"], env=self.env, capture_output=True, timeout=60).returncode, 0)
        self.assertEqual(self.launchctl(), ["print"] * 3)

    def test_an_updater_left_by_a_home_folder_that_has_gone_gives_way(self):
        r = self.load('[ "$1" != print ] || echo "	path = /gone/bot.ouro.gh-cache.update.plist"')
        self.assertEqual((r.returncode, r.stderr), (0, "")); self.assertEqual(self.launchctl(5), ["print", "print-disabled", "print", "bootout", "bootstrap"])
        self.assertIn("bootout gui/%d/bot.ouro.gh-cache.update\n" % os.getuid(), open(self.home + "/launchctl.log").read())

    def test_without_an_updater_or_launchctl_nothing_is_said_or_done(self):
        state = self.updater("exit 5"); plist = self.home + "/Library/LaunchAgents/bot.ouro.gh-cache.update.plist"
        open(state + "/stopped", "w").write("gh-cache: its updater has stopped\n")
        os.rename(plist, plist + ".not") # never installed
        self.assertNotIn("updater", self.on_a_terminal("pr", "list")); self.assertEqual(self.launchctl(), [])
        os.rename(plist + ".not", plist) # and not a Mac, where install.sh writes the file too: no launchctl, which macOS has in /bin
        os.remove(self.home + "/real/launchctl"); self.env["PATH"] = ":".join([os.path.dirname(self.cache_gh), self.home + "/real", os.path.dirname(sys.executable)])
        self.assertNotIn("updater", self.on_a_terminal("pr", "list"))

    def load(self, script):
        """install.sh --set-up --load with this stand-in for launchctl, and no waiting."""
        self.updater(script); open(self.home + "/stubs/sleep", "w").write("#!/bin/sh\n"); os.chmod(self.home + "/stubs/sleep", 0o755)
        return subprocess.run(["bash", TOOL + "/install.sh", "--set-up", "--load"], env=self.env, capture_output=True, text=True, timeout=60)

    def test_loading_waits_as_long_as_launchd_gives_a_running_updater(self):
        r = self.load('[ "$1" != bootstrap ] || [ "$(grep -c ^bootstrap "$HOME/launchctl.log")" -gt 10 ]')
        self.assertEqual(r.returncode, 0); self.assertIn("Waiting", r.stderr); self.assertEqual(self.launchctl(15).count("bootstrap"), 11)

    def test_a_load_with_nothing_to_lose_can_be_stopped(self):
        r = self.load('[ "$1" != bootstrap ] || kill -TERM $PPID; exit 5')
        self.assertEqual((r.returncode, self.launchctl(4)), (-signal.SIGTERM, ["print", "print-disabled", "print", "bootstrap"]))

    def test_an_interrupted_load_still_loads(self):
        for name in ("HUP", "INT", "TERM"):
            r = self.load('[ "$1" != bootout ] || kill -%s $PPID' % name)
            self.assertEqual((r.returncode, self.launchctl(2)[-1]), (0, "bootstrap"), name)
            os.remove(self.home + "/launchctl.log"); self.env["PATH"] = self.env["PATH"].split(":", 1)[1]

    def read(self, addresses, *args, **env):
        r = subprocess.run(["bash", self.home + "/.local/share/gh-cache/bin/gh-cache", "read", *args], input="\n".join(addresses), env={**self.env, **env}, capture_output=True, text=True, timeout=180)
        self.err = r.stderr; self.code = r.returncode; return {a["address"]: a for a in map(json.loads, r.stdout.splitlines())}

    def test_a_long_list_is_read_by_one_gh_and_both_find_what_the_other_kept(self):
        self.gh("api", "/thing"); asked.clear(); lines.clear()
        many = ["things/%d" % n for n in range(60)]
        for n in many: scripted["/" + n] = [(200, {"ETag": '"%s"' % n, "Content-Type": "application/json"}, {"n": n})]
        got = self.read(["thing", *many, "", "# not an address", "https://api.github.com/things/7"])
        self.assertEqual((self.code, len(got), got["thing"]["answer"], got["things/9"]), (0, 62, "first", {"address": "things/9", "status": 200, "answer": {"n": "things/9"}}))
        self.assertIn('"first"', [a[2] for a in asked]); self.assertLessEqual(len(set(lines)), 8)
        self.assertEqual(sorted(set(self.notes())), ["charged", "free", "invoked"]); self.assertEqual(self.notes().count("invoked"), 1)
        asked.clear(); self.assertEqual(self.read(many), {n: got[n] for n in many}); self.assertIn("counted 0 calls; 60 were unchanged", self.err)
        self.gh("api", "/things/3"); self.assertEqual(asked[-1][2], '"things/3"')

    def paged(self, path, *pages, **more):
        """One list of answers, each but the last leading to the next."""
        for n, page in enumerate(pages, 1):
            here = lambda n: path if n == 1 else path + ("&" if "?" in path else "?") + "page=%d" % n
            scripted[here(n)] = [(200, {"Content-Type": "application/json", **more, **({"Link": '<https://api.github.com%s>; rel="next"' % here(n + 1)} if n < len(pages) else {})}, page)]

    def test_further_pages_are_joined_when_asked_for_and_never_left_out_in_silence(self):
        for path in ("/runs", "/runs?per_page=100"): self.paged(path, {"total_count": 3, "jobs": [1, 2]}, {"total_count": 3, "jobs": [3]})
        out = self.home + "/answers"; self.read(["runs"], "-o", out)
        self.assertEqual(json.loads(open(out).read()), {"address": "runs", "status": 200, "next": "/runs?page=2", "answer": {"total_count": 3, "jobs": [1, 2]}})
        self.read(["runs"], "--paginate", "-o", out); self.assertEqual(json.loads(open(out).read()), {"address": "runs", "status": 200, "answer": {"total_count": 3, "jobs": [1, 2, 3]}})

    def test_joined_pages_say_nothing_the_pages_dont(self):
        run = lambda n: {"node_id": "R%d" % n, "url": "runs/%d" % n}
        self.paged("/commit?per_page=100", {"sha": "a", "parents": [{"sha": "p"}], "files": [1, 2]}, {"sha": "a", "parents": [{"sha": "p"}], "files": [3]})
        self.paged("/search?q=x&per_page=100", {"total_count": 2, "incomplete_results": False, "items": [1]}, {"total_count": 2, "incomplete_results": True, "items": [2]})
        self.paged("/runs?per_page=100", {"total_count": 3, "runs": [run(3), run(2)]}, {"total_count": 4, "runs": [{**run(2), "now": "done"}, run(1)]}) # one was added in between
        self.paged("/moved?per_page=1", {"sha": "a", "files": [1]}, {"sha": "b", "files": [2]})
        got = {a: s["answer"] for a, s in self.read(["commit", "search?q=x", "runs", "moved?per_page=1"], "--paginate").items()}
        self.assertEqual(got, {"commit": {"sha": "a", "parents": [{"sha": "p"}], "files": [1, 2, 3]}, "search?q=x": {"total_count": 2, "incomplete_results": True, "items": [1, 2]}, "runs": {"total_count": 4, "runs": [run(3), run(2), run(1)]}})
        self.assertIn("they differ in sha: moved", self.err)

    def test_a_used_up_allowance_says_what_was_not_read_and_the_same_command_goes_on(self):
        good = (200, {"Content-Type": "application/json"}, [1]); empty = (403, {"X-RateLimit-Remaining": "0", "X-RateLimit-Resource": "core", "X-RateLimit-Reset": str(int(time.time()) + 900)}, {})
        for n in range(40): scripted["/r/%d/jobs" % n] = [empty, good]
        scripted["/other"] = [good]; every = ["r/%d/jobs" % n for n in range(40)] + ["other"]; out = self.home + "/answers"
        self.read(every, "-o", out); self.assertEqual(self.code, 1); self.assertIn("used up until", self.err); self.assertIn("read 1 of 41", self.err)
        self.assertLessEqual(len(asked), 9, "it went on asking what is refused"); self.assertIn("other", open(out).read())
        left = glob.glob(self.home + "/.cache/gh-cache/unread-*.txt")[0]; self.assertEqual(open(left).read().split(), every[:40]); self.assertIn("refused", self.notes())
        for n in range(40): scripted["/r/%d/jobs" % n] = [good]
        asked.clear(); self.read(every, "-o", out); self.assertEqual((self.code, len(asked)), (0, 40)); self.assertEqual(sorted(json.loads(l)["address"] for l in open(out)), sorted(every))

    def log(self, job, repo="repos/o/r"):
        path = "/%s/actions/jobs/%d/logs" % (repo, job); scripted[path] = [(302, {"Location": "http://localhost:%d/stored/%d?sig=a" % (server.server_port, job)}, b"")]
        scripted["/stored/%d?sig=a" % job] = [(200, {"Content-Type": "text/plain"}, "\ufeffone\ntwo ü".encode())]; return path

    def test_a_jobs_log_is_asked_for_once_and_its_storage_never_gets_the_sign_in(self):
        log = self.log(7)
        for _ in range(2): self.assertEqual(self.read([log])[log]["answer"], "one\ntwo ü")
        self.assertEqual([a[1] for a in asked], [log, "/stored/7?sig=a"]); self.assertTrue(heads[0]["Authorization"]); self.assertIsNone(heads[1]["Authorization"])
        self.gh("api", log); self.assertEqual(asked[-1][1], log) # gh itself still asks, and doesn't trip over the kept one

    def test_a_log_is_kept_whatever_its_repository_was_called(self):
        new = self.log(7, "repositories/9"); old = "/repos/old/r/actions/jobs/7/logs"; scripted[old] = [(301, {"Location": "https://api.github.com" + new}, b"")]
        self.assertEqual(self.read([old])[old]["answer"], "one\ntwo ü"); self.assertEqual([bool(h["Authorization"]) for h in heads], [True, True, False])
        asked.clear(); self.assertEqual(len(self.read([old, new], "--paginate")), 2); self.assertEqual(asked, [])
        wrong = "/repos/no/such/actions/jobs/7/logs"; scripted[wrong] = [(404, {}, b"")]; self.assertEqual(self.read([wrong])[wrong]["status"], 404)

    def test_kept_logs_are_given_whatever_github_refuses(self):
        kept = [self.log(n) for n in range(20)]; self.read(kept); asked.clear(); new = self.log(99)
        for refusal in ({"X-RateLimit-Remaining": "0", "X-RateLimit-Reset": str(int(time.time()) + 900)}, {"Retry-After": "1"}):
            scripted[new] = [(403, refusal, {})]
            if "Retry-After" in refusal: scripted[new].append((404, {}, b""))
            got = self.read([new, *kept]); self.assertLessEqual(set(kept), set(got))
        self.assertEqual([a[1] for a in asked], [new] * 3)

    def test_pauses_and_faults(self):
        good = (200, {"Content-Type": "application/json"}, 1); pause = (403, {"Retry-After": "1"}, {})
        scripted.update({"/pause": [pause, pause, pause, pause, good], "/fault": [(502, {}, b""), good], "/gone": [(404, {"Content-Type": "application/json"}, {"message": "Not Found"})], "/zip": [(200, {}, b"PK\0")]})
        got = self.read(["pause", "fault", "gone", "zip"])
        self.assertEqual({a: s["status"] for a, s in got.items()}, {"pause": 200, "fault": 200, "gone": 404}); self.assertEqual(self.code, 1)
        for said in ("a pause of 1 seconds", "1 answered 404", "a file, not text"): self.assertIn(said, self.err)

    def test_what_stops_everything_is_found_out_once(self):
        os.rename(self.home + "/real/gh", self.home + "/fake"); gh = self.home + "/real/gh"
        def token(said): open(gh, "w").write('#!/bin/bash\necho >> "$HOME/starts"\nFAKE_TOKEN=%s exec "$HOME/fake" "$@"\n' % said); os.chmod(gh, 0o755)
        starts = lambda: len(open(self.home + "/starts").readlines())
        many = ["r/%d" % n for n in range(200)]; good = (200, {"Content-Type": "application/json"}, 1); out = self.home + "/answers"
        for a in many: scripted["/" + a] = [(401, {}, b"Bad credentials")]
        token("a"); self.assertEqual(self.read(many), {}); self.assertEqual((self.code, starts()), (1, 2)); self.assertLessEqual(len(asked), 16)
        self.assertIn("refused this sign-in", self.err); self.assertIn("all 200 are in", self.err)
        for a in many: scripted["/" + a] = [good]
        scripted["/r/90"] = [(401, {}, b"Bad credentials"), good]
        token('$(wc -l < "$HOME/starts" | tr -d " ")'); self.assertEqual(len(self.read(many)), 200); self.assertEqual((self.code, starts()), (0, 4))
        began = time.time(); self.assertEqual(self.read(many, GH_CACHE_API="http://127.0.0.1:1"), {}); self.assertLess(time.time() - began, 40); self.assertIn("can't be reached", self.err)

    def test_an_answers_file_cut_off_part_way_is_mended_and_anothers_file_is_left_alone(self):
        out = self.home + "/answers"; scripted["/a"] = scripted["/b"] = [(200, {"Content-Type": "application/json"}, 1)]
        open(out, "w").write('{"address": "a", "status": 200, "answer": 1}\n{"ad'); self.read(["a", "b"], "-o", out); self.assertEqual((self.code, len(open(out).readlines())), (0, 2))
        for whole in ("", '{"address": "a", "status": 200, "answer": 1}\n'):
            asked.clear(); open(out, "w").write(whole + '{"address": "b", "sta'); self.read(["a", "b"], "-o", out)
            self.assertEqual(sorted(json.loads(l)["address"] for l in open(out)), ["a", "b"]); self.assertEqual(sorted(a[1] for a in asked), ["/b"] if whole else ["/a", "/b"])
        for others in ("my notes\n", "my notes", '{"mine": "precious"}', "repos/o/r/actions/runs/1/jobs", '{"address": "12 Main St"}'):
            open(out, "w").write(others); self.read(["a"], "-o", out); self.assertEqual((self.code, open(out).read()), (2, others))
        asked.clear(); self.read(["https://github.com/o/r/pull/1"]); self.assertEqual((self.code, asked), (2, [])); self.assertIn("line 1", self.err)

    def test_an_old_answer_stays_until_there_is_a_new_one(self):
        out = self.home + "/answers"; old = '{"address": "a", "status": 200, "next": "/a?page=2", "answer": [1]}\n{"address": "b", "status": 404, "answer": null}\n{"address": "c", "status": 200, "answer": 3}\n'
        open(out, "w").write(old); sign_in = self.home + "/real/gh"; os.rename(sign_in, sign_in + "-away"); os.symlink("/usr/bin/false", sign_in)
        self.read(["a", "b", "c"], "--paginate", "-o", out); self.assertEqual((self.code, open(out).read()), (2, old))
        os.unlink(sign_in); os.rename(sign_in + "-away", sign_in)
        for a in "ab": scripted["/%s?per_page=100" % a] = [(403, {"X-RateLimit-Remaining": "0"}, {})]
        self.read(["a", "b", "c"], "--paginate", "-o", out); self.assertEqual((self.code, open(out).read()), (1, old))
        for a in "ab": scripted["/%s?per_page=100" % a] = [(200, {"Content-Type": "application/json"}, a)]
        self.read(["a", "b", "c"], "--paginate", "-o", out); self.assertEqual(self.code, 0)
        self.assertEqual(sorted((s["address"], s["answer"]) for s in map(json.loads, open(out))), [("a", "a"), ("b", "b"), ("c", 3)])

    def test_two_runs_can_add_to_one_file(self):
        out = self.home + "/answers"; go = threading.Event(); good = {"Content-Type": "application/json"}; every = ["gone", "slow"] + ["r/%d" % n for n in range(30)]
        scripted["/gone"] = [(404, good, None)]; scripted["/slow"] = [(200, good, lambda: go.wait(50) and 1)]
        for a in every[2:]: scripted["/" + a] = [(200, good, 1)]
        ends = []; runs = [threading.Thread(target=lambda: ends.append(self.read(every, "-o", out) or self.code)) for _ in range(2)]
        until = time.time() + 40; runs[0].start()
        while time.time() < until and (not os.path.exists(out) or len(open(out).readlines()) < 31): time.sleep(.1)
        runs[1].start()
        while time.time() < until and sum(a[1] == "/slow" for a in asked) < 2: time.sleep(.1)
        go.set(); [r.join() for r in runs]
        self.assertEqual(ends, [0, 0]); self.assertEqual(sorted(json.loads(l)["address"] for l in open(out)), sorted(every))
        self.assertEqual(sum(a[1].startswith("/r/") for a in asked), 30)

    def test_a_full_disk_leaves_only_whole_answers(self):
        good = {"Content-Type": "application/json"}; out = self.home + "/answers"; script = self.home + "/.local/share/gh-cache/current/read.py"
        for size in (6000, 30000):
            for a in ("a", "b", "c"): scripted["/" + a] = [(200, good, "x" * size)]
            if os.path.exists(out): os.unlink(out)
            # a file may grow to one and a half answers, and then a write is cut short, as on a full disk
            limited = "import resource, signal, sys, runpy; signal.signal(signal.SIGXFSZ, signal.SIG_IGN); resource.setrlimit(resource.RLIMIT_FSIZE, (%d, resource.RLIM_INFINITY)); sys.argv = sys.argv[1:]; runpy.run_path(sys.argv[0], run_name='__main__')" % (size * 3 // 2)
            r = subprocess.run([sys.executable, "-c", limited, script, "-o", out], input="a\nb\nc", env={**self.env, "PYTHONDONTWRITEBYTECODE": "1"}, capture_output=True, text=True, timeout=60)
            self.assertEqual(r.returncode, 1, r.stderr); self.assertIn("couldn't be written", r.stderr); self.assertEqual([len(json.loads(l)["answer"]) for l in open(out)], [size])
            self.read(["a", "b", "c"], "-o", out); self.assertEqual((self.code, sorted(json.loads(l)["address"] for l in open(out))), (0, ["a", "b", "c"]))

    def test_no_connection_waits_for_the_disk(self):
        good = {"ETag": '"1"', "Content-Type": "application/json"}; every = ["r/%d" % n for n in range(24)]; out = self.home + "/answers"; script = self.home + "/.local/share/gh-cache/current/read.py"
        for a in every: scripted["/" + a] = [(200, good, 1)]
        # nothing is written until all have been asked for
        slow = """import os, sys, threading
sys.path.insert(0, os.path.dirname(sys.argv[1]))
import gh_cache, read
asked, all_asked, late = [], threading.Event(), []
def held(do):
    def then(*args, **named):
        if not all_asked.wait(20): late.append(do.__name__)
        return do(*args, **named)
    return then
def fetch(*args, do=read.Reader.fetch):
    got = do(*args); asked.append(1)
    if len(asked) == 24: all_asked.set()
    return got
gh_cache.note, gh_cache.keep, read.Answers.saw, read.Reader.fetch = held(gh_cache.note), held(gh_cache.keep), held(read.Answers.saw), fetch
code = read.main(sys.argv[2:])
print(sorted(set(late))); sys.stdout.flush(); os._exit(code)"""
        r = subprocess.run([sys.executable, "-c", slow, script, "-o", out], input="\n".join(every), env={**self.env, "PYTHONDONTWRITEBYTECODE": "1"}, capture_output=True, text=True, timeout=150)
        self.assertEqual((r.returncode, r.stdout), (0, "[]\n"), r.stderr); self.assertEqual(len(open(out).readlines()), 24)
        asked.clear(); self.read(every); self.assertIn("24 were unchanged and free", self.err)  # all were kept by the time it ended

    def test_a_stop_asks_for_nothing_more_and_loses_nothing(self):
        good = {"ETag": '"1"', "Content-Type": "application/json"}; every = ["r/%d" % n for n in range(400)]; out = self.home + "/answers"; script = self.home + "/.local/share/gh-cache/current/read.py"
        for a in every: scripted["/" + a] = [(200, good, 1)]
        slow = """import os, signal, sys, threading, time
sys.path.insert(0, os.path.dirname(sys.argv[1]))
import gh_cache, read
asked = []
def held(do, seconds):
    def then(*args, **named):
        time.sleep(seconds); return do(*args, **named)
    return then
def fetch(*args, do=read.Reader.fetch):
    got = do(*args); asked.append(1)
    if len(asked) == 40:
        os.kill(os.getpid(), signal.SIGTERM); threading.Timer(.1, os.kill, (os.getpid(), signal.SIGTERM)).start()  # one stop can arrive twice
    return got
def finish(*args, do=read.Behind.finish):
    if len(asked) < 40: os.kill(os.getpid(), signal.SIGTERM)
    do(*args)
gh_cache.note, gh_cache.keep, read.Answers.saw, read.Reader.fetch, read.Behind.finish = held(gh_cache.note, .02), held(gh_cache.keep, .1), held(read.Answers.saw, .02), fetch, finish
os._exit(read.main(sys.argv[2:]))"""
        r = subprocess.run([sys.executable, "-c", slow, script, "-o", out], input="\n".join(every), env={**self.env, "PYTHONDONTWRITEBYTECODE": "1"}, capture_output=True, text=True, timeout=150)
        self.assertEqual(r.returncode, 130, r.stderr); served = [a[1] for a in asked if a[1].startswith("/r/")]; self.assertLess(len(served), 100)
        self.assertEqual(sorted("/" + json.loads(l)["address"] for l in open(out)), sorted(served)); self.assertIn("GitHub counted %d calls" % len(served), r.stderr)
        self.read(every); self.assertIn("%d were unchanged and free" % len(served), self.err)
        scripted["/gone"] = [(200, {"Content-Type": "application/json"}, b"\0")]; os.unlink(out)  # and a stop while the last writes finish
        r = subprocess.run([sys.executable, "-c", slow, script, "-o", out], input="r/1\nr/2\ngone", env={**self.env, "PYTHONDONTWRITEBYTECODE": "1"}, capture_output=True, text=True, timeout=150)
        self.assertEqual(r.returncode, 130, r.stderr); self.assertIn("read 2 of 3", r.stderr); self.assertIn("To go on:", r.stderr); self.assertNotIn("Traceback", r.stderr)

    def others(self):
        others = ["things/%d" % n for n in range(20)]
        for a in others: scripted["/" + a] = [self.good]
        return others

    def test_storage_that_is_down_is_found_out_once_and_the_rest_is_read(self):
        others = self.others()
        logs = ["/repos/o/r/actions/jobs/%d/logs" % n for n in range(200)]
        for a in logs: scripted[a] = [(302, {"Location": "http://127.0.0.1:1/stored"}, b"")]
        self.assertEqual(set(self.read(logs + others)), set(others)); self.assertIn("the storage GitHub keeps this in", self.err); self.assertLessEqual(len(asked), 20 + 40)

    def test_a_kind_that_is_down_is_found_out_once_and_the_rest_is_read(self):
        others = self.others(); bad = ["/repos/o/r/actions/runs/%d/jobs" % n for n in range(200)]
        for a in bad: scripted[a] = [(502, {}, b"")]
        self.assertEqual(set(self.read(bad + others)), set(others)); self.assertIn("GitHub answered 502", self.err); self.assertLessEqual(len(asked), 20 + 90)

    def test_one_that_is_down_keeps_none_of_its_kind_from_being_read(self):
        bad = ["/repos/o/r/actions/runs/%d/jobs" % n for n in range(200)]; scripted[bad[0]] = [(502, {}, b"")]
        for a in bad[1:]: scripted[a] = [self.good]
        self.assertEqual(set(self.read(bad)), set(bad[1:]))

    good = (200, {"Content-Type": "application/json"}, 1); bad = (502, {}, b"")

    def fine(self):
        fine = ["repos/o/r/commits/%040x" % n for n in range(100, 140)]
        for a in fine: scripted["/" + a] = [self.good]
        return fine

    def later(self, seconds, then):
        def wait():
            while not asked: time.sleep(.1)
            time.sleep(seconds); then()
        threading.Thread(target=wait, daemon=True).start()

    def test_what_fails_keeps_nothing_else_from_being_read(self):
        broken = ["repos/o/r/commits/%040x" % n for n in range(12)]; fine = self.fine()
        for a in broken: scripted["/" + a] = [self.bad]
        self.assertEqual(set(self.read(broken + fine)), set(fine), self.err); self.assertEqual(self.code, 1)

    def test_a_broken_repository_keeps_no_other_from_being_read(self):
        broken = ["repos/o/broken/commits/%040x" % n for n in range(300)]; fine = self.fine()
        for a in broken: scripted["/" + a] = [self.bad]
        self.assertEqual(set(self.read([*broken, *fine, "repos/o/r"])), {*fine, "repos/o/r"}, self.err); self.assertLessEqual(len(asked), 41 + 60)

    def test_many_kinds_that_fail_keep_no_other_from_being_read(self):
        fine = self.fine(); many = ["repos/o/broken/%s/%d" % (kind, n) for kind in ("issues", "pulls", "milestones", "labels", "releases", "deployments", "hooks", "teams") for n in range(30)]
        for a in many: scripted["/" + a] = [self.bad]
        self.assertEqual(set(self.read(many + fine)), set(fine), self.err); self.assertLessEqual(len(asked), 40 + 8 * (15 * 3 + 8)) # of each kind 8 fail and 7 more can be under way, with 3 tries, and then 8 are picked

    def test_what_fails_for_a_while_is_read_in_the_end(self):
        scripted["/late"] = [self.bad, self.bad, self.bad, (0, {}, b""), self.good]; self.assertEqual(set(self.read(["late"])), {"late"}, self.err)

    def test_everything_failing_for_a_while_is_read_in_the_end(self):
        many = ["things/%d" % n for n in range(100)]
        for a in many: scripted["/" + a] = [self.bad]
        self.later(12, lambda: scripted.update({"/" + a: [self.good] for a in many}))
        self.assertEqual(len(self.read(many)), 100, self.err); self.assertEqual(self.code, 0)

    def test_storage_down_for_a_while_is_read_in_the_end(self):
        storage = ThreadingHTTPServer(("127.0.0.1", 0), GitHub); port = storage.server_port; storage.server_close(); back = []
        logs = ["/repos/o/r/actions/jobs/%d/logs" % n for n in range(60)]; scripted["/stored"] = [(200, {"Content-Type": "text/plain"}, b"one")]
        for a in logs: scripted[a] = [(302, {"Location": "http://127.0.0.1:%d/stored" % port}, b"")]
        def start(): back.append(ThreadingHTTPServer(("127.0.0.1", port), GitHub)); back[0].serve_forever()
        self.later(5, start)
        self.assertEqual(len(self.read(logs)), 60, self.err); self.assertEqual(self.code, 0); self.assertEqual(sum(a[1] in logs for a in asked), 60)
        back[0].shutdown(); back[0].server_close()

    def test_no_kind_of_address_goes_on_asking_a_used_up_counter(self):
        empty = (403, {"X-RateLimit-Remaining": "0", "X-RateLimit-Resource": "core", "X-RateLimit-Reset": str(int(time.time()) + 900)}, {}); other = ["repos/o/r/actions/runs/%d/jobs" % n for n in range(10)]
        files = ["repos/o/r%d/contents/docs/f%d.md" % (n % 50, n) for n in range(150)] + ["users/u%d" % n for n in range(50)]
        for a in files: scripted["/" + a] = [empty]
        for a in other: scripted["/" + a] = [(200, {"Content-Type": "application/json"}, 1)]
        kinds = ["repos/o/r/%s/%d" % (kind, n) for kind in ("issues", "pulls", "milestones", "check-runs", "labels") for n in range(20)]
        for a in kinds: scripted["/" + a] = [empty]
        for every in (other + files, files + other, kinds + files + other):
            asked.clear(); self.assertEqual(set(self.read(every)), set(other), self.err); self.assertLessEqual(len(asked), 10 + 8 + 7)
        self.assertIn("all 300 are in", self.err)
        owners = ["repos/o%d/r/labels" % n for n in range(60)]
        for a in owners: scripted["/" + a] = [empty]
        asked.clear(); self.assertEqual(set(self.read(owners + other)), set(other)); self.assertLessEqual(len(asked), 10 + 60)

    def short_break(self, seconds, others, takes):
        """New connections fail for a while from the 50th answer on, which closes its own. others: what the later answers say of theirs."""
        many = ["r/%d" % n for n in range(200)]; good = (200, {"Content-Type": "application/json"}, 1); away = ThreadingHTTPServer(("127.0.0.1", 0), GitHub); port = away.server_port; back = []
        def leave(): # as if the network went: nothing listens any more, and a while later it does
            away.shutdown(); away.server_close(); time.sleep(seconds)
            back.append(ThreadingHTTPServer(("127.0.0.1", port), GitHub)); back[0].serve_forever()
        for a in many: scripted["/" + a] = [good]
        scripted["/r/50"] = [(200, {"Content-Type": "application/json", "Connection": "close"}, lambda: threading.Thread(target=leave, daemon=True).start() or 1), good]
        for n in range(51, 200): scripted["/r/%d" % n] = [(200, {"Content-Type": "application/json", **others}, lambda: time.sleep(takes) or 1), good]
        threading.Thread(target=away.serve_forever, daemon=True).start()
        self.assertEqual(len(self.read(many, GH_CACHE_API="http://127.0.0.1:%d" % port)), 200, self.err); self.assertEqual(self.code, 0)
        back and back[0].shutdown(); back and back[0].server_close()

    def test_a_short_break_in_the_network_ends_nothing(self): self.short_break(5, {"Connection": "close"}, .2)

    def test_a_longer_one_ends_nothing_while_other_connections_go_on(self): self.short_break(18, {}, 1)

    def test_an_odd_character_stops_nothing(self):
        out = self.home + "/answers"; good = {"Content-Type": "application/json"}
        scripted.update({"/odd": [(200, good, b'"\\ud83d"')], "/a": [(200, good, "é😀")], "/b": [(200, good, 2)]})
        for _ in range(2):
            got = self.read(["odd", "a", "b"], LC_ALL="C"); self.assertEqual({a: s["answer"] for a, s in got.items()}, {"odd": "\ud83d", "a": "é😀", "b": 2}); self.assertEqual(self.code, 0)

    def test_it_asks_for_pages_as_gh_does(self):
        same = ("runs?per_page=100", "runs?filter=all&per_page=100", "runs?per_page=50")
        for a in same: scripted["/" + a] = [(200, {"ETag": '"%s"' % a, "Content-Type": "application/json"}, [1])]; self.gh("api", "/" + a)
        asked.clear(); self.read(["runs", "runs?filter=all", "runs?per_page=50"], "--paginate"); self.assertEqual(sorted(a[2] for a in asked), sorted('"%s"' % a for a in same))

    def chosen(self, file):
        """The file the updater found gh can check certificates against."""
        state = self.home + "/.local/share/gh-cache/state"; os.makedirs(state, exist_ok=True); open(state + "/certificates", "w").write(file + "\n")

    def test_every_command_checks_certificates_against_the_file_the_updater_chose(self):
        file = self.home + "/certificates of macOS.pem"; open(file, "w").close()
        def given(*args, **env): return {k: v for k, v in json.loads(self.gh(*args, FAKE_ECHO="1", **env))[2].items() if k.startswith("SSL_CERT")}
        commands = (["issue", "view", "5"], ["pr", "list"], ["api", "graphql", "-f", "query={x}"], ["api", "/thing"], ["api", "/thing", "--jq", ".x"], ["run", "view", "5"], ["run", "rerun", "5"], ["auth", "status"], ["issue", "create"], ["ouro-pr", "status"], [])
        for args in commands: self.assertEqual(given(*args), {}, args) # nothing chosen, so macOS checks them as before
        self.chosen(file)
        for args in commands: self.assertEqual(given(*args), {"SSL_CERT_FILE": file}, args)
        for own in ({"SSL_CERT_FILE": "/their/own"}, {"SSL_CERT_FILE": ""}, {"SSL_CERT_DIR": "/their/own"}): self.assertEqual(given("pr", "list", **own), own)
        self.assertEqual(given("pr", "list", GH_CACHE_OFF="1"), {})
        self.assertEqual(json.loads(self.gh("pr", "list", FAKE_ECHO="1", certificates="the caller's"))[2]["certificates"], "the caller's")
        os.utime(self.home + "/.local/share/gh-cache/state/certificates", (time.time() - 10800,) * 2); self.assertEqual(given("pr", "list"), {}, "the updater has stopped, so nobody knows whether this Mac is still the same")
        self.chosen(file); os.unlink(file); self.assertEqual((given("pr", "list"), self.err), ({}, ""))

    REAL_GH = next((d + "/gh" for d in os.environ["PATH"].split(":") if os.access(d + "/gh", os.X_OK) and open(d + "/gh", "rb").read(2) != b"#!"), None) # past gh-cache, where this machine has it

    def certificates(self, file, security="echo 'SecTrustSettingsCopyCertificates: No Trust Settings were found.' >&2; exit 1", gh=None, api=None):
        """What certificates.py leaves for gh. security stands in for macOS's own, and gh for the real one unless it's None."""
        stubs = self.home + "/stubs"; os.makedirs(stubs, exist_ok=True); answer = self.home + "/.local/share/gh-cache/state/certificates"; os.makedirs(os.path.dirname(answer), exist_ok=True)
        for name, script in (("security", security), ("gh", gh or 'exec "%s" "$@"' % self.REAL_GH)): open(stubs + "/" + name, "w").write("#!/bin/bash\n" + script + "\n"); os.chmod(stubs + "/" + name, 0o755)
        r = subprocess.run([sys.executable, "-I", "-S", TOOL + "/certificates.py", answer, file], env={**self.env, "PATH": stubs + ":/usr/bin:/bin", **({"GH_CACHE_API": api} if api else {})}, capture_output=True, text=True, timeout=60)
        self.assertEqual((r.returncode, r.stderr), (0, "")); return open(answer).read().strip() if os.path.exists(answer) else None

    def test_a_file_is_chosen_only_while_it_is_all_gh_needs(self):
        file = self.home + "/file.pem"; open(file, "w").close()
        works = '[ "$SSL_CERT_FILE" = "%s" ] && [ "$GH_TOKEN" = none ]' % file # it needs no sign-in, so a locked keychain asks nobody anything
        refuses = "echo 'tls: failed to verify certificate: x509: certificate signed by unknown authority' >&2; exit 1"; offline = "echo 'error connecting to api.github.com' >&2; exit 1"
        none = "echo 'SecTrustSettingsCopyCertificates: No Trust Settings were found.' >&2; exit 1"; company = "echo 'Number of trusted certs = 1'"
        self.assertIsNone(self.certificates(file, gh=offline)); self.chosen("/another.pem"); self.assertEqual(self.certificates(file, gh=works), file)
        answer = self.home + "/.local/share/gh-cache/state/certificates"; age = lambda: time.time() - os.stat(answer).st_mtime
        os.utime(answer, (time.time() - 10800,) * 2); self.certificates(file, gh=offline); self.assertGreater(age(), 9000); self.certificates(file, gh=works); self.assertLess(age(), 9000)
        self.assertEqual(self.certificates(file, gh=offline), file); self.assertEqual(self.certificates(file, security="exit 1", gh=works), file) # neither says anything new
        self.assertIsNone(self.certificates(file, gh=refuses)); self.assertIsNone(self.certificates(file, security="exit 1", gh=works))
        for security in (company, '[ -z "$2" ] || { %s; exit; }; %s' % (company, none), '[ -n "$2" ] || { %s; exit; }; %s' % (company, none)): # both, only the Mac's, only this user's
            self.chosen(file); self.assertIsNone(self.certificates(file, security=security, gh=works), security)
        self.chosen(file); os.unlink(file); self.assertIsNone(self.certificates(file, gh=works))
        open(file, "w").close(); self.assertEqual(self.certificates(file, gh="echo 'gh: API rate limit exceeded (HTTP 403)' >&2; exit 1"), file) # an answer, so the certificate was fine

    def test_a_question_that_hangs_ends(self):
        """launchd starts no second updater while one runs."""
        look = "import runpy, sys; c = runpy.run_path(sys.argv[1]); c['ask'].__globals__['SECONDS'] = 1; print(c['ask']('/bin/bash', '-c', 'echo said; sleep 50 & sleep 50'))"
        self.assertEqual(subprocess.run([sys.executable, "-c", look, TOOL + "/certificates.py"], capture_output=True, text=True, timeout=40).stdout, "(False, '')\n")

    def test_a_real_gh_that_needs_a_certificate_from_the_keychain_keeps_macos(self):
        """A company that inspects traffic signs GitHub's certificate itself. Only the keychain has the company's, never the file."""
        if not self.REAL_GH: self.skipTest("gh is not installed")
        def made_up(name):
            path = self.home + "/" + name; open(path + ".cnf", "w").write("[req]\nprompt=no\ndistinguished_name=d\nx509_extensions=x\n[d]\nCN=%s\n[x]\nsubjectAltName=DNS:localhost\nbasicConstraints=critical,CA:TRUE\n" % name)
            subprocess.run(["openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "2", "-config", path + ".cnf", "-keyout", path + ".key", "-out", path + ".pem"], check=True, capture_output=True); return path
        company, others = made_up("company"), made_up("others")
        github = ThreadingHTTPServer(("127.0.0.1", 0), GitHub); github.handle_error = lambda *_: None; self.addCleanup(github.server_close); self.addCleanup(github.shutdown)
        trust = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER); trust.load_cert_chain(company + ".pem", company + ".key"); github.socket = trust.wrap_socket(github.socket, server_side=True)
        threading.Thread(target=github.serve_forever, daemon=True).start(); api = "https://localhost:%d" % github.server_port
        open(self.home + "/.config/gh/hosts.yml", "w").write("{}\n")
        self.chosen(others + ".pem"); self.assertIsNone(self.certificates(others + ".pem", api=api))
        r = subprocess.run([self.REAL_GH, "api", api + "/thing"], env={**self.env, "GH_TOKEN": "none", "SSL_CERT_FILE": company + ".pem"}, capture_output=True, text=True, timeout=60)
        if r.returncode and sys.platform == "darwin": self.skipTest("this gh is from before SSL_CERT_FILE meant anything on a Mac")
        self.assertEqual(self.certificates(company + ".pem", api=api), company + ".pem", r.stderr)

    def remote_repo(self, temp):
        source = os.path.join(temp, "source"); os.makedirs(os.path.dirname(source + "/tools/gh-cache"))
        shutil.copytree(TOOL, source + "/tools/gh-cache")
        git = shutil.which("git")
        run = lambda *args: subprocess.run([git, *args], cwd=source, check=True, capture_output=True, text=True)
        run("init", "-q"); run("checkout", "-qb", "main"); run("config", "user.email", "test@example.invalid"); run("config", "user.name", "Test")
        run("add", "tools/gh-cache"); run("commit", "-qm", "fixture")
        bare = os.path.join(temp, "remote.git")
        subprocess.run([git, "init", "--bare", "-q", bare], check=True)
        subprocess.run([git, "--git-dir", bare, "symbolic-ref", "HEAD", "refs/heads/main"], check=True)
        subprocess.run([git, "push", "-q", bare, "main"], cwd=source, check=True)
        return source, bare

    def test_install_puts_it_in_and_leaves_anothers_gh_alone(self):
        home = tempfile.mkdtemp(); self.addCleanup(shutil.rmtree, home, True)
        fixture = tempfile.mkdtemp(); self.addCleanup(shutil.rmtree, fixture, True); _, remote = self.remote_repo(fixture)
        os.makedirs(home + "/.local/bin"); local_gh = home + "/.local/bin/gh"
        open(local_gh, "w").write("#!/bin/sh\necho selected account\n"); os.chmod(local_gh, 0o755)
        brew = home + "/brew/bin"; os.makedirs(brew)
        open(brew + "/gh", "w").write("#!/bin/sh\necho brew\n"); os.chmod(brew + "/gh", 0o755)
        open(home + "/.profile", "w").write('export EXISTING_PROFILE_SETUP=kept\nexport PATH="%s:$PATH"\n' % brew)
        open(home + "/.bashrc", "w").write('case $- in *i*) ;; *) return;; esac\necho interactive only\n')
        open(home + "/.zprofile", "w").write(
            "# >>> gh-cache PATH >>>\n"
            'case ":$PATH:" in *":$HOME/.local/share/gh-cache/bin:"*) ;; *) PATH="$PATH:$HOME/.local/share/gh-cache/bin";; esac\n'
            "export PATH\n"
            "# <<< gh-cache PATH <<<\n"
        )
        stubs = home + "/stubs"; os.makedirs(stubs)
        open(stubs + "/launchctl", "w").write("#!/bin/sh\nexit 0\n"); os.chmod(stubs + "/launchctl", 0o755)
        env = {**self.env, "HOME": home, "GH_CACHE_REMOTE": remote, "PATH": stubs + ":" + home + "/.local/share/gh-cache/bin:" + home + "/.local/bin:" + os.path.dirname(sys.executable) + ":/usr/bin:/bin"}
        run = lambda: subprocess.run(["bash", TOOL + "/install.sh"], env=env, capture_output=True, text=True)
        first, second = run(), run()
        self.assertEqual((first.returncode, second.returncode), (0, 0), first.stderr + second.stderr)
        self.assertEqual(open(local_gh).read(), "#!/bin/sh\necho selected account\n")
        r = subprocess.run(["gh", "auth", "status"], env=env, capture_output=True, text=True)
        self.assertEqual(r.stdout.strip(), "selected account")
        self.assertIn("current:", subprocess.run([home + "/.local/share/gh-cache/bin/gh-cache", "status"], env=env, capture_output=True, text=True).stdout)
        self.assertFalse(os.path.exists(home + "/.bash_profile") or os.path.exists(home + "/.bash_login"), "either one makes bash ignore .profile")
        for file in (".zshenv", ".zprofile", ".zshrc", ".zlogin", ".bashrc", ".profile"):
            contents = open(os.path.join(home, file)).read()
            self.assertEqual(contents.count("# >>> gh-cache PATH >>>"), 2 if file == ".bashrc" else 1)
            self.assertEqual(contents.count("# <<< gh-cache PATH <<<"), 2 if file == ".bashrc" else 1)
        path_before = brew + ":" + os.path.dirname(sys.executable) + ":" + home + "/.local/share/gh-cache/bin:/usr/bin:/bin:" + home + "/.local/share/gh-cache/bin"
        for file in (".zshenv", ".zprofile", ".zshrc", ".zlogin", ".bashrc", ".profile"):
            script = 'PATH="$GH_CACHE_TEST_PATH"; source "$GH_CACHE_TEST_FILE"; first=$(command -v gh); source "$GH_CACHE_TEST_FILE"; second=$(command -v gh); printf "%s\\n%s\\n%s" "$first" "$second" "$PATH"'
            sourced_block = subprocess.run(["/bin/bash", "-c", script], env={**env, "GH_CACHE_TEST_PATH": path_before, "GH_CACHE_TEST_FILE": home + "/" + file}, capture_output=True, text=True)
            lines = sourced_block.stdout.splitlines()
            self.assertEqual(lines[:2], [home + "/.local/share/gh-cache/bin/gh"] * 2, (file, sourced_block.stderr, sourced_block.stdout))
            self.assertEqual(lines[2].split(":").count(home + "/.local/share/gh-cache/bin"), 1, file)
        login = subprocess.run(["bash", "--login", "-c", "command -v gh; echo $EXISTING_PROFILE_SETUP"], env=env, capture_output=True, text=True)
        self.assertEqual(login.stdout.split(), [home + "/.local/share/gh-cache/bin/gh", "kept"])
        sourced = subprocess.run(["bash", "-c", "source ~/.bashrc; command -v gh"], env=env, capture_output=True, text=True)
        self.assertEqual(sourced.stdout.strip(), home + "/.local/share/gh-cache/bin/gh")
        if shutil.which("zsh"):
            zsh = subprocess.run(["zsh", "-lc", "command -v gh"], env=env, capture_output=True, text=True)
            self.assertEqual(zsh.stdout.strip(), home + "/.local/share/gh-cache/bin/gh")
        with open(home + "/Library/LaunchAgents/bot.ouro.gh-cache.update.plist", "rb") as f: plist = plistlib.load(f)
        self.assertEqual(plist["StartInterval"], 900)
        self.assertTrue(plist["RunAtLoad"])
        self.assertEqual(subprocess.run(["bash", TOOL + "/install.sh", "--uninstall"], env=env, capture_output=True).returncode, 0)
        self.assertEqual(open(local_gh).read(), "#!/bin/sh\necho selected account\n")
        self.assertEqual([f for f in os.listdir(home) if f.startswith((".z", ".bash", ".profile")) and "gh-cache" in open(home + "/" + f).read()], [])
        self.assertFalse(os.path.exists(home + "/.zlogin"), "the installer made it")
        self.assertIn("EXISTING_PROFILE_SETUP=kept", open(home + "/.profile").read())

    def test_a_program_that_looks_for_gh_by_name_isnt_sent_round_in_circles(self):
        picker = self.home + "/.local/bin/gh"
        for how in ("exec ", ""):
            open(picker, "w").write('#!/bin/bash\necho picked >&2\nIFS=:\nfor d in $PATH; do if [ -x "$d/gh" ] && ! [ "$d/gh" -ef "$0" ]; then %s"$d/gh" "$@"; exit; fi; done\n' % how); os.chmod(picker, 0o755)
            for args in (["pr", "list"], ["api", "/thing"]):
                r = subprocess.run(["gh", *args], env=self.env, capture_output=True, text=True, timeout=30)
                self.assertEqual((r.returncode, r.stderr.count("picked")), (0, 1), (how, args, r.stdout, r.stderr))

    def test_a_gh_that_gh_itself_starts_picks_the_account_again(self):
        picker, real, folder = self.home + "/.local/bin/gh", self.home + "/script/gh", self.home + "/script"
        os.makedirs(folder); path = self.home + "/.local/share/gh-cache/bin:" + self.home + "/.local/bin:" + folder + ":/usr/bin:/bin"
        # The real gh, whose extension runs gh once more. It is a script too, which must not count as one more picker.
        extension = self.home + "/extension"
        open(real, "w").write('#!/bin/bash\necho real >&2\n[ "$1" != ext ] || "%s"\n' % extension); open(extension, "w").write("#!/bin/bash\ngh pr list\n")
        for how in ('exec "%s" "$@"' % real, '"%s" "$@"' % real, 'IFS=:; for d in $PATH; do if [ -x "$d/gh" ] && ! [ "$d/gh" -ef "$0" ]; then exec "$d/gh" "$@"; fi; done'):
            open(picker, "w").write("#!/bin/bash\necho picked >&2\n%s\n" % how)
            for file in (picker, real, extension): os.chmod(file, 0o755)
            r = subprocess.run([self.cache_gh, "ext"], env={**self.env, "PATH": path}, capture_output=True, text=True, timeout=60)
            self.assertEqual(r.stderr.split(), ["picked", "real", "picked", "real"], how)

    def test_a_block_without_its_end_leaves_the_file_alone(self):
        start, end = "# >>> gh-cache PATH >>>\n", "# <<< gh-cache PATH <<<\n"; self.updater()
        for text in ("export A=1\n" + start + "export KEEP=2\n", start + "export KEEP=2\n" + start + "x=1\n" + end):
            for how in ("--set-up", "--uninstall"):
                open(self.home + "/.zshrc", "w").write(text)
                r = subprocess.run(["bash", TOOL + "/install.sh", how], env=self.env, capture_output=True, text=True)
                self.assertEqual((r.returncode, open(self.home + "/.zshrc").read()), (0, text), r.stderr); self.assertIn(".zshrc was left as it is", r.stderr)

    def test_the_earlier_place_leads_to_the_version_kept_up_to_date(self):
        old = self.home + "/.local/bin/gh"; share = self.home + "/.local/share/gh-cache"
        fixture = tempfile.mkdtemp(); self.addCleanup(shutil.rmtree, fixture, True); _, remote = self.remote_repo(fixture)
        open(old, "w").write("#!/bin/bash\n# Reads go through gh_cache.py,\necho the old copy\n"); os.chmod(old, 0o755)
        stubs = self.home + "/stubs"; os.makedirs(stubs); open(stubs + "/launchctl", "w").write("#!/bin/sh\nexit 0\n"); os.chmod(stubs + "/launchctl", 0o755)
        elsewhere = self.home + "/elsewhere"; os.makedirs(elsewhere); open(elsewhere + "/update.sh", "w").write("touch ran-here\n")
        curl = 'for a; do out=$a; done; cp "%s/update.sh" "$out"\n' % TOOL
        open(stubs + "/curl", "w").write("#!/bin/bash\n" + curl); os.chmod(stubs + "/curl", 0o755)
        r = subprocess.run(["bash"], input=open(TOOL + "/install.sh").read(), cwd=elsewhere, env={**self.env, "GH_CACHE_REMOTE": remote, "PATH": stubs + ":" + self.env["PATH"]}, capture_output=True, text=True)
        self.assertEqual(r.returncode, 0, r.stderr); self.assertFalse(os.path.exists(elsewhere + "/ran-here"), "ran another program's update.sh")
        shutil.rmtree(self.home + "/.cache/gh-cache", ignore_errors=True) # the updater has asked about certificates
        daemon = {**self.env, "PATH": self.home + "/.local/bin:" + self.home + "/real:/usr/bin:/bin"}
        look = lambda: subprocess.run(["gh", "api", "/thing"], executable=old, env=daemon, capture_output=True, text=True, timeout=20).stdout
        self.assertIn("answer 200 1 yes 5 first", look()); look(); self.assertEqual(self.notes(), ["charged", "free"])
        status = lambda: subprocess.run(["bash", share + "/bin/gh-cache", "status"], env=daemon, capture_output=True, text=True).stdout
        self.assertIn("current:", status()); self.assertIn("gh here is gh-cache's", status())
        os.utime(share + "/state/attempt", (time.time() - 10800,) * 2); self.assertIn("unknown:", status()); self.assertNotIn("current:", status())

    def test_failed_or_partial_update_keeps_the_active_version(self):
        home = tempfile.mkdtemp(); self.addCleanup(shutil.rmtree, home, True)
        fixture = tempfile.mkdtemp(); self.addCleanup(shutil.rmtree, fixture, True); source, remote = self.remote_repo(fixture)
        env = {**os.environ, "HOME": home, "GH_CACHE_REMOTE": remote, "PATH": self.home + "/real:" + os.environ["PATH"]} # certificates.py asks through the stand-in
        update = lambda extra=None: subprocess.run(["bash", TOOL + "/update.sh"], env={**env, **(extra or {})}, capture_output=True, text=True)
        latest = update()
        self.assertEqual(latest.returncode, 0, latest.stdout + latest.stderr)
        root = home + "/.local/share/gh-cache"; before = os.readlink(root + "/current")
        git = shutil.which("git"); stubbin = home + "/stubbin"; os.makedirs(stubbin)
        shutil.copy(HERE + "/git-stub", stubbin + "/git"); os.chmod(stubbin + "/git", 0o755)
        with open(source + "/tools/gh-cache/README.md", "a") as f: f.write("\nnew commit\n")
        with open(source + "/tools/gh-cache/install.sh", "a") as f: f.write("touch ~/set-up-again\n")
        subprocess.run([git, "add", "tools/gh-cache"], cwd=source, check=True)
        subprocess.run([git, "commit", "-qm", "next"], cwd=source, check=True)
        subprocess.run([git, "push", "-q", remote, "main"], cwd=source, check=True)
        new_commit = subprocess.check_output([git, "--git-dir", remote, "rev-parse", "refs/heads/main"], text=True).strip()
        self.assertNotEqual(new_commit, before.rsplit("/", 1)[-1])
        stub = {"GH_CACHE_GIT": stubbin + "/git", "GH_CACHE_REAL_GIT": git}
        failed = update({**stub, "GH_CACHE_GIT_MODE": "fail-fetch"})
        self.assertNotEqual(failed.returncode, 0); self.assertEqual(os.readlink(root + "/current"), before)
        partial = update({**stub, "GH_CACHE_GIT_MODE": "partial-checkout"})
        self.assertNotEqual(partial.returncode, 0); self.assertEqual(os.readlink(root + "/current"), before)
        status = subprocess.run(["bash", TOOL + "/status.sh"], env={**env, "PATH": root + "/bin:/usr/bin:/bin"}, capture_output=True, text=True).stdout
        self.assertIn("behind:", status); self.assertIn("PATH: gh here is gh-cache's", status)
        status_without_daemon_path = subprocess.run(["bash", TOOL + "/status.sh"], env={**env, "PATH": "/usr/bin:/bin"}, capture_output=True, text=True).stdout
        self.assertIn("so gh-cache isn't used", status_without_daemon_path)
        os.makedirs(root + "/releases/long-gone"); os.utime(root + "/releases/long-gone", (1, 1))
        latest = update()
        self.assertEqual(latest.returncode, 0, latest.stdout + latest.stderr)
        self.assertTrue(os.path.exists(home + "/set-up-again"), "a change to the installer has to arrive too")
        self.assertEqual(sorted(os.listdir(root + "/releases")), sorted([before.rsplit("/", 1)[-1], new_commit]))
        self.assertEqual((update().returncode, update().stdout), (0, ""))
        open(root + "/current/certificates.py", "w").write("import os, sys; print(*sys.argv[1:], *os.environ['PATH'].split(':')[-2:])\n")
        for more in ({}, {**stub, "GH_CACHE_GIT_MODE": "fail-fetch"}): self.assertEqual(update(more).stdout, root + "/state/certificates /etc/ssl/cert.pem /opt/homebrew/bin /usr/local/bin\n", "it asks each time, also when nothing is new")
        self.assertNotEqual(os.readlink(root + "/current"), before, f"remote {new_commit}, installed {open(root + '/state/installed').read().strip()}")


# Each test runs in a process of its own, so one that stalls is named and stopped, and the others still run. What it says goes to
# a file, because a pipe stays open for as long as anything the test left behind holds it.
running = set()
def stop(p):
    try: os.killpg(p.pid, signal.SIGKILL)
    except (ProcessLookupError, PermissionError): pass # it has ended: a Mac says the second when only that is left of the group
def alone(name):
    began = time.time()
    with tempfile.TemporaryFile() as out:
        p = subprocess.Popen([sys.executable, os.path.abspath(__file__), "-v", "Cache." + name], stdin=subprocess.DEVNULL, stdout=out, stderr=out, start_new_session=True); running.add(p)
        try: ended = "ok" if p.wait(LIMIT) == 0 else "FAIL"
        except subprocess.TimeoutExpired:
            ended = "STALLED"; p.send_signal(signal.SIGUSR1); time.sleep(2) # it says where it is stuck
            stop(p); p.wait()
        running.discard(p); out.seek(0); said = out.read().decode(errors="replace").strip()
    if ended == "ok" and "\nOK (skipped=" in said: ended = "skipped"
    print("%-7s %5.1fs %s%s" % (ended, time.time() - began, name, "" if ended == "ok" else "\n" + said), flush=True)
    return ended

LIMIT = 240 # seconds for one test: above every limit inside one, which says more when it fires, and within the job's own
if len(sys.argv) == 1: # many of these wait, so eight run at a time
    for ending in (signal.SIGTERM, signal.SIGHUP): signal.signal(ending, signal.default_int_handler) # as Ctrl-C does, because the tests aren't in this one's group
    pool = ThreadPoolExecutor(8)
    try: ends = list(pool.map(alone, unittest.TestLoader().getTestCaseNames(Cache)))
    except KeyboardInterrupt:
        for p in list(running): stop(p)
        os._exit(130)
    print("%d of %d passed%s" % (ends.count("ok"), len(ends), ", %d skipped" % ends.count("skipped") if "skipped" in ends else "")); sys.exit(not set(ends) <= {"ok", "skipped"})
faulthandler.register(signal.SIGUSR1)
server = ThreadingHTTPServer(("127.0.0.1", 0), GitHub); threading.Thread(target=server.serve_forever, daemon=True).start()
unittest.main(warnings="ignore")
