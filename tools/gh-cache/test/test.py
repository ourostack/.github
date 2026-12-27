import glob, gzip, os, shutil, signal, subprocess, sys, tempfile, threading, time, unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
HERE = os.path.dirname(os.path.abspath(__file__)); TOOL = os.path.dirname(HERE)
asked = []; heads = []; lines = []; thing = {"value": "first", "size": 0}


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
        if self.path == "/drops" and len(lines) > 1 and lines[-2] == lines[-1]: self.close_connection = True; return # as when a connection had just timed out
        if self.path == "/cut-head": self.wfile.write(b'HTTP/1.1 200 OK\r\nETag: "first"\r\n'); self.close_connection = True; return
        used = str(len(asked)); tag = '"%s"' % (thing["value"] + str(thing["size"] or "")); body = thing["value"].encode() + b"x" * thing["size"]
        if self.path == "/moved": self.send_response(302); self.send_header("Location", "https://elsewhere/x"); self.send_header("Content-Length", "0"); self.end_headers(); return
        if self.path == "/refused": self.send_response(403); self.send_header("X-RateLimit-Remaining", "0"); self.send_header("X-RateLimit-Resource", "core"); self.send_header("X-RateLimit-Reset", "1798369093"); self.send_header("Content-Length", "2"); self.end_headers(); self.wfile.write(b"no"); return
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
    def setUp(self):
        asked.clear(); heads.clear(); lines.clear(); thing.update(value="first", size=0)
        self.home = tempfile.mkdtemp(); self.addCleanup(shutil.rmtree, self.home, True)
        for d in (".local/bin", ".local/share/gh-cache", ".config/gh", "real"): os.makedirs(os.path.join(self.home, d))
        shutil.copy(TOOL + "/gh", self.home + "/.local/bin/gh"); shutil.copy(TOOL + "/gh_cache.py", self.home + "/.local/share/gh-cache/")
        shutil.copy(HERE + "/fake-gh", self.home + "/real/gh"); os.chmod(self.home + "/real/gh", 0o755)
        open(self.home + "/.config/gh/config.yml", "w").write("version: 1\nhttp_unix_socket:\naliases:\n    co: pr checkout\n")
        open(self.home + "/.config/gh/hosts.yml", "w").write("somebody\n")
        self.env = {"HOME": self.home, "PATH": self.home + "/.local/bin:" + self.home + "/real:" + os.path.dirname(sys.executable) + ":/usr/bin:/bin", "GH_CACHE_API": "http://127.0.0.1:%d" % server.server_port}

    def gh(self, *args, **env):
        r = subprocess.run(["gh", *args], env={**self.env, **env}, capture_output=True, text=True, timeout=20, executable=self.home + "/.local/bin/gh")
        self.err = r.stderr; self.code = r.returncode; return r.stdout

    def notes(self): return [l.split("\t")[1] for f in glob.glob(self.home + "/.cache/gh-cache/calls-*.tsv") for l in open(f)]

    def test_second_look_is_free_and_the_same(self):
        a = self.gh("api", "/thing"); b = self.gh("api", "/thing")
        self.assertIn("answer 200 1 yes 5 first", a); self.assertIn("answer 200 2 yes 5 first", b)
        self.assertEqual([x[2] for x in asked], [None, '"first"']); self.assertEqual(self.notes(), ["charged", "free"])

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
        other = self.home + "/other"; os.makedirs(other + "/bin"); os.makedirs(other + "/share/gh-cache")
        shutil.copy(TOOL + "/gh", other + "/bin/gh"); shutil.copy(TOOL + "/gh_cache.py", other + "/share/gh-cache/")
        path = self.home + "/.local/bin:" + other + "/bin:" + self.home + "/real:/usr/bin:/bin"
        self.assertIn("5 first", self.gh("api", "/thing", PATH=path)); self.assertIn("args pr list", self.gh("pr", "list", PATH=path))

    def test_it_works_where_gh_would(self):
        self.assertIn("5 first", self.gh("api", "/thing", TMPDIR="/nowhere"))
        folder = self.home + "/caf\u00e9"; os.makedirs(folder); os.symlink(self.home + "/.config/gh", folder + "/mine")
        r = subprocess.run(["gh", "api", "/thing"], env={**self.env, "GH_CONFIG_DIR": "mine", "LC_ALL": "C"}, cwd=folder, capture_output=True, text=True, executable=self.home + "/.local/bin/gh")
        self.assertIn("signed in as somebody", r.stdout); self.assertEqual(self.notes(), ["charged", "free"])
        r = subprocess.run(["gh", "api", "/thing"], env={**self.env, "XDG_CONFIG_HOME": ".config"}, cwd=self.home, capture_output=True, text=True, executable=self.home + "/.local/bin/gh")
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
        p = subprocess.Popen(["gh", "api", "/thing"], executable=self.home + "/.local/bin/gh", env={**self.env, "FAKE_SLEEP": "30"}, stdout=subprocess.PIPE, text=True)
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

    def test_any_trouble_means_plain_gh(self):
        self.assertIn("through nothing", self.gh("api", "/thing", GH_CACHE_OFF="1")); self.assertIn("through nothing", self.gh("api", "/thing", HTTPS_PROXY="http://p"))
        os.makedirs(self.home + "/.cache", exist_ok=True); open(self.home + "/.cache/gh-cache", "w").close()
        self.assertIn("through nothing", self.gh("api", "/thing")); os.unlink(self.home + "/.cache/gh-cache")
        open(self.home + "/.config/gh/config.yml", "w").write("http_unix_socket: /their/own\n"); self.assertIn("through nothing", self.gh("api", "/thing"))
        os.unlink(self.home + "/.local/share/gh-cache/gh_cache.py"); self.assertIn("through nothing", self.gh("api", "/thing"))

    def test_kept_answers_are_private(self):
        self.gh("api", "/thing"); d = self.home + "/.cache/gh-cache"; self.assertEqual(os.stat(d).st_mode & 0o777, 0o700)

    def test_many_at_once(self):
        ps = [threading.Thread(target=lambda: out.append(subprocess.run(["gh", "api", "/thing"], executable=self.home + "/.local/bin/gh", env=self.env, capture_output=True, text=True).stdout)) for _ in range(12)]; out = []
        [p.start() for p in ps]; [p.join() for p in ps]; self.assertEqual(sum("5 first" in o for o in out), 12)

    def test_install_puts_it_in_and_leaves_anothers_gh_alone(self):
        home = tempfile.mkdtemp(); self.addCleanup(shutil.rmtree, home, True); env = {**self.env, "HOME": home, "PATH": home + "/.local/bin:" + self.home + "/real:" + os.path.dirname(sys.executable) + ":/usr/bin:/bin"}
        run = lambda: subprocess.run(["bash", TOOL + "/install.sh"], env=env, capture_output=True, text=True)
        self.assertEqual((run().returncode, run().returncode), (0, 0)); r = subprocess.run(["gh", "api", "/thing"], env=env, executable=home + "/.local/bin/gh", capture_output=True, text=True); self.assertIn("args api /thing", r.stdout)
        open(home + "/.local/bin/gh", "w").write("theirs"); self.assertEqual(run().returncode, 1); self.assertEqual(open(home + "/.local/bin/gh").read(), "theirs")


server = ThreadingHTTPServer(("127.0.0.1", 0), GitHub); threading.Thread(target=server.serve_forever, daemon=True).start()
unittest.main(warnings="ignore")
