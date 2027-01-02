import assert from "node:assert/strict";
import { test } from "node:test";
import { AT_ONCE, run } from "./fixed-on-main.mjs";
import { isLanding, setTransport } from "./rearm-merges.mjs";
import { retryMarker, retryNote } from "./retry-note.mjs";

const NOW = Date.parse("2026-12-31T12:00:00Z");
const ago = (minutes) => new Date(NOW - minutes * 60_000).toISOString();
const sha = (letter) => letter.repeat(40);
const [AUTHOR, MERGE] = [sha("a"), sha("b")];
const BOT = "ouro-merge-keeper[bot]";
const authors = (oid) => ({ oid, author: { name: "Somebody" }, parents: { totalCount: 1, nodes: [{ oid: sha("0") }] } });
const merge = (oid, parent, name = BOT) => ({ oid, author: { name }, parents: { totalCount: 2, nodes: [{ oid: parent }] } });
const UPDATED = [authors(AUTHOR), merge(MERGE, AUTHOR)];

const job = (id) => `https://github.com/ourostack/example/actions/runs/1/job/${id}`;
const [FAILED_JOB, PASSED_JOB] = [job(1), job(2)];
const suites = (runs) => ({ checkSuites: { nodes: runs.map(([conclusion, at]) => ({ createdAt: at, checkRuns: { nodes: [{ conclusion, startedAt: at, detailsUrl: PASSED_JOB }] } })) }, status: null });
let oid = 0;
// One of main's commits: what this check said on it, and on the pull request it came from.
const landed = (at, runs, headRuns = []) => ({ oid: `${++oid}`, committedDate: at, ...suites(runs), associatedPullRequests: { nodes: [{ mergedAt: at, commits: { nodes: [{ commit: suites(headRuns) }] } }] } });
const FIXED = [landed(ago(60), [["SUCCESS", ago(55)]]), landed(ago(200), [["FAILURE", ago(195)]])];
// Main never failed it where anybody can see.
const STEADY = [landed(ago(60), [["SUCCESS", ago(55)]])];
// Main doesn't run it itself, so nobody can see whether main failed it.
const UNSEEN = [landed(ago(60), [], [["SUCCESS", ago(65)]])];
const note = (tries, minutes, { login = "ouro-merge-keeper", ...rest } = {}) => {
  const all = typeof tries === "number" ? { Tests: tries } : tries;
  return { id: "note", author: { login }, body: `Text.\n\n${retryMarker({ outcome: "updated", commit: AUTHOR, from: AUTHOR, at: NOW - minutes * 60_000, checks: Object.keys(all), tries: all, before: {}, ...rest })}` };
};

// Main's history as GitHub gives it: ten commits a page, each naming its parent. `parent` puts one off main's own line.
const pageOf = (commits, after) => {
  const all = commits.map((commit, i) => ({ ...commit, parents: { nodes: [{ oid: commit.parent ?? commits.slice(i + 1).find((it) => !it.side)?.oid }] } }));
  const from = Number(after ?? 0);
  return { pageInfo: { hasNextPage: from + 10 < all.length, endCursor: String(from + 10) }, nodes: all.slice(from, from + 10) };
};

// A pull request that failed "Tests" three hours ago; main was fixed an hour ago and passes it.
function world({ prs = [{}], main = FIXED, beforeUpdate = () => {}, others = {}, going = [], onCommit = {}, files = [], versions = {}, now = NOW, fail = () => {}, unread = Infinity, readLog = () => "", diff = "" } = {}) {
  const calls = [];
  const lines = [];
  const make = ({ checks = [["Tests", "FAILURE", ago(180), ago(170)]], comments = [], commits = [authors(AUTHOR)], pushed = ago(180), ...rest }, i) => ({
    id: `PR${i + 1}`, number: i + 1, url: `https://github.com/ourostack/example/pull/${i + 1}`, state: "OPEN", createdAt: ago(1000 - i), isDraft: false, isInMergeQueue: false, isCrossRepository: false,
    mergeable: "MERGEABLE", baseRefName: "main", headRefOid: commits.at(-1).oid, repository: { nameWithOwner: "ourostack/example" }, mergeQueue: null, autoMergeRequest: { enabledBy: { login: "arimendelow" } },
    labels: { nodes: [] }, closingIssuesReferences: { nodes: [] }, files: { totalCount: 1, nodes: [{ path: "a.js", changeType: "MODIFIED" }] },
    comments: { totalCount: comments.length, nodes: comments.map((c) => ({ ...c })) }, commits_: commits, checks, pushed, ...rest,
  });
  const open = [...prs, ...going.map((checks) => ({ checks, comments: [note(1, 20)], commits: UPDATED, autoMergeRequest: null, pushed: ago(20) }))].map(make);
  const state = (pr) => (pr.checks.some(([, c]) => c === "FAILURE") ? "FAILURE" : pr.checks.some(([, c]) => !c) ? "PENDING" : "SUCCESS");
  const nodes = (pr) => pr.commits_.map((commit) => ({ commit }));
  const act = {
    addComment: (pr, { b }) => {
      const id = `new${++oid}`;
      pr.comments.nodes.push({ id, author: { login: "ouro-merge-keeper" }, body: b });
      return { addComment: { commentEdge: { node: { id } } } };
    },
    updateIssueComment: (_, { id, b }) => { for (const pr of open) for (const c of pr.comments.nodes) if (c.id === id) c.body = b; return {}; },
    deleteIssueComment: (_, { id }) => { for (const pr of open) pr.comments.nodes = pr.comments.nodes.filter((c) => c.id !== id); return {}; },
    updatePullRequestBranch: (pr) => { pr.commits_ = [...pr.commits_, merge(sha("d"), pr.headRefOid)]; pr.headRefOid = sha("d"); return {}; },
  };
  const seen = new Set();
  let clock = 0;
  setTransport((query, vars) => {
    const pr = open.find(({ id }) => id === vars.id);
    if (query.startsWith("mutation")) {
      const name = /\{(\w+)\(/.exec(query)[1];
      calls.push([name, vars]);
      const done = () => act[name](pr, vars);
      fail(name, vars, done);
      return done();
    }
    if (query.startsWith("GET ")) {
      if (query.includes("/compare/")) return { base_commit: { sha: "base" }, merge_base_commit: { sha: "start" } };
      return Number(/page=(\d+)$/.exec(query)[1]) === 1 ? files : [];
    }
    if (query.startsWith("query{repository")) return { repository: { base: { oid: "b" }, start: { oid: "s" }, head: { oid: "h" }, ...versions } };
    if (query.includes("search(")) {
      return { search: { pageInfo: { hasNextPage: false }, nodes: open.map((it) => ({ ...it, commits: { nodes: [{ commit: { ...it.commits_.at(-1), statusCheckRollup: { state: state(it) } } }] } })) } };
    }
    if (query.includes("history(")) clock += 6_000;
    if (query.includes("history(") && Number(vars.after ?? 0) >= unread) return { repository: { ref: null } };
    if (query.includes("history(")) return { repository: { ref: { target: { history: pageOf(others[vars.check] ?? main, vars.after) } } } };
    if (query.includes("object(oid")) return { repository: { object: suites(onCommit[vars.oid]?.[vars.check] ?? []) } };
    if (query.includes("commits(last:5)")) return { node: { commits: { nodes: nodes(pr) } } };
    if (query.includes("isRequired")) {
      return { node: { commits: { nodes: [{ commit: { statusCheckRollup: { state: state(pr), contexts: { pageInfo: { hasNextPage: false }, nodes: pr.checks.map(([name, conclusion, started, ended, required = true, suite = started]) => (
        { __typename: "CheckRun", name, conclusion, startedAt: started, completedAt: ended, detailsUrl: pr.job === undefined ? FAILED_JOB : pr.job, checkSuite: { createdAt: suite }, isRequired: required })) } } } }] } } };
    }
    if (seen.has(pr)) beforeUpdate(pr, act);
    seen.add(pr);
    return { node: { ...pr, branch: { nodes: nodes(pr) }, commits: { nodes: [{ commit: { ...pr.commits_.at(-1), committedDate: pr.pushed, statusCheckRollup: { state: state(pr) } } }] } } };
  });
  const go = (at = now) => {
    calls.length = 0;
    clock = 0;
    seen.clear();
    const before = process.exitCode;
    const result = run({ dryRun: false, now: at, log: (line) => lines.push(line), clock: () => clock, readLog, readDiff: () => diff });
    process.exitCode = before;
    return { names: calls.map(([name]) => name), calls: [...calls], ...result, minutes: clock / 60_000 };
  };
  return { ...go(), open, lines, again: go };
}
const RAN = ["addComment", "updatePullRequestBranch"];
const RAN_AGAIN = ["updateIssueComment", "updatePullRequestBranch"];

test("main is merged in once every failed required check has passed on a newer main, and the pull request says so", () => {
  const { calls, names, open } = world();
  assert.deepEqual(names, RAN);
  assert.equal(calls[1][1].head, AUTHOR);
  assert.match(calls[0][1].b, /`Tests`, which now passes on `main`/);
  const { commit, from, tries } = retryNote(open[0]);
  assert.deepEqual({ commit, from, tries }, { commit: AUTHOR, from: AUTHOR, tries: { Tests: 1 } });
});

test("an Ouro Current update gets it with auto-merge off, and nobody else's does (ouro-ui#7772)", () => {
  const body = "Your checks decide: Ouro Current merges this.";
  assert.deepEqual(world({ prs: [{ autoMergeRequest: null, author: { login: "ouro-current" }, body }] }).names, RAN);
  assert.deepEqual(world({ prs: [{ autoMergeRequest: null, author: { login: "someone" }, body }] }).names, []);
});

const AT = "2026-12-31T09:26:27.4341880Z ";
const xctest = (name, ended) => `${AT}Test Case '-[AppTests.EditorTests ${name}]' ${ended} (7.069 seconds).`;
const logs = (failed, passed) => (url) => ({ [FAILED_JOB]: failed, [PASSED_JOB]: passed })[url];

const NEW = "+++ b/Tests/EditorTests.swift\n+  func testNew() {";

test("a failing test that it adds and main doesn't have gets no new run, and its owner is told once which one it is (#1321)", () => {
  const read = [];
  const answer = logs([xctest("testOld", "passed"), xctest("testNew", "failed")].join("\n"), xctest("testOld", "passed"));
  const it = world({ readLog: (url) => { read.push(url); return answer(url); }, diff: NEW });
  assert.deepEqual(it.names, ["addComment"]);
  assert.ok(it.calls[0][1].b.includes(`- \`-[AppTests.EditorTests testNew]\`, in [\`Tests\`](${FAILED_JOB})`), it.calls[0][1].b);
  assert.equal(retryNote(it.open[0]), null, "it isn't taken for a run");
  assert.deepEqual(it.again(NOW + 600_000).names, []);
  assert.deepEqual(read, [FAILED_JOB, PASSED_JOB], "and the logs are read once");
  assert.deepEqual(world({ prs: [{}, {}], readLog: (url) => { read.push(url); return answer(url); }, diff: NEW }).names, ["addComment", "addComment"]);
  assert.equal(read.length, 4, "and once for all that failed it");
});

test("a comment that names hundreds of tests stays short enough for GitHub", () => {
  const names = Array.from({ length: 600 }, (_, i) => `testNew${i}${"x".repeat(50)}`);
  const { calls } = world({ readLog: logs(names.map((name) => xctest(name, "failed")).join("\n"), xctest("testOld", "passed")), diff: names.map((name) => `+  func ${name}() {`).join("\n") });
  assert.ok(calls[0][1].b.length < 65_536);
  assert.match(calls[0][1].b, /- and 580 more/);
});

test("a test that main has removed or renamed since isn't the pull request's own", () => {
  const readLog = logs(xctest("testNew", "failed"), xctest("testOld", "passed"));
  for (const diff of ["+  let a = 1", "-  func testNew() {\n+  func testNew() async {", "+  func testNewer() {", "   func testNew() {"]) assert.deepEqual(world({ readLog, diff }).names, RAN, diff);
});

test("a failure main could have fixed still gets its run", () => {
  const failed = xctest("testOld", "failed");
  assert.deepEqual(world({ readLog: logs(failed, xctest("testOld", "passed")) }).names, RAN, "main has the test");
  assert.deepEqual(world({ readLog: logs(failed, xctest("testOld", "skipped")) }).names, RAN, "main skips it now");
  assert.deepEqual(world({ readLog: logs("##[error]Process completed with exit code 1.", xctest("testOld", "passed")) }).names, RAN, "it stopped before any test ran");
  assert.deepEqual(world({ readLog: logs(failed, "test other ... ok\n** TEST SUCCEEDED **") }).names, RAN, "main's log names no test of that kind, which says nothing");
  assert.deepEqual(world({ readLog: () => { throw new Error("gh: Not Found (HTTP 404)"); } }).names, RAN, "the log is gone or private");
});

test("a log GitHub can't serve right now waits for the next run", () => {
  const { names, failed } = world({ readLog: () => { throw new Error("gh: HTTP 502"); } });
  assert.deepEqual({ names, failed }, { names: [], failed: 0 });
});

test("when the allowance for reading logs is gone, only the pull request that needs one waits", () => {
  const other = (url) => (url === job(3) ? "" : (() => { throw new Error("gh: API rate limit exceeded for installation."); })());
  const { calls, failed } = world({ prs: [{ job: FAILED_JOB }, { job: job(3) }], readLog: other });
  assert.deepEqual({ updated: calls.map(([name, vars]) => [name, vars.id]), failed }, { updated: RAN.map((name) => [name, "PR2"]), failed: 0 });
});

test("the same test is known by one name in both logs, whatever its time", () => {
  for (const [failed, passed, added, line] of [
    ["test a::b ... FAILED", "test a::b ... ok", "test a::c ... FAILED", "+    fn c() {"],
    ["✖ keeps (12.5ms)", "\x1b[32m✔ keeps (3ms)\x1b[39m", "  ✖ adds (it) (1ms)", '+  test("adds (it)", () => {'],
    ["not ok 4 - keeps", "ok 7 - keeps # SKIP", "    not ok 1 - adds", "+  it('adds', () => {"],
  ]) {
    assert.deepEqual(world({ readLog: logs(AT + failed, AT + passed), diff: line }).names, RAN, failed);
    assert.deepEqual(world({ readLog: logs(AT + added, AT + passed), diff: line }).names, ["addComment"], added);
    if (!added.startsWith("test ")) assert.deepEqual(world({ readLog: logs(`${AT}${added} # TODO`, AT + passed), diff: line }).names, RAN, "a failing todo fails no job");
  }
  assert.deepEqual(world({ readLog: logs("✖ tools/a.test.mjs (30ms)", "✔ keeps (3ms)") }).names, RAN, "a file that didn't load isn't a test");
});

test("nothing is updated while main hasn't been fixed since the failed run", () => {
  assert.deepEqual(world({ main: [landed(ago(60), [["FAILURE", ago(55)]]), landed(ago(70), [["SUCCESS", ago(65)]])] }).names, [], "main's last word is a failure");
  assert.deepEqual(world({ main: [landed(ago(20), [[null, ago(19)]]), landed(ago(60), [["FAILURE", ago(55)]])] }).names, [], "and its next one isn't in yet");
  assert.deepEqual(world({ main: [landed(ago(190), [["SUCCESS", ago(185)]])] }).names, [], "it was tested on a main that already passed");
  assert.deepEqual(world({ main: [landed(ago(60), [["SKIPPED", ago(55)]])] }).names, [], "a skipped check says nothing");
  const silent = (n) => Array.from({ length: n }, (_, i) => landed(ago(61 + i / 10), []));
  const fix = landed(ago(100), [], [["SUCCESS", ago(105)]]);
  assert.deepEqual(world({ main: [...silent(35), fix] }).names, RAN, "however many commits came after the fix");
  assert.deepEqual(world({ main: [...silent(20), landed(ago(80), [["FAILURE", ago(75)]]), ...silent(15), fix] }).names, [], "and it broke again since");
  const two = [["Tests", "FAILURE", ago(180), ago(170)], ["Other", "FAILURE", ago(50), ago(49)]];
  assert.deepEqual(world({ prs: [{ checks: two }] }).names, [], "one of two failed on the fixed main too");
});

test("however many commits came since, main's own last word decides", () => {
  const quiet = (n) => Array.from({ length: n }, (_, i) => landed(ago(70 + i / 10), []));
  const broken = landed(ago(150), [["FAILURE", ago(145)]]);
  for (const n of [5, 9, 10, 35]) {
    assert.deepEqual(world({ main: [landed(ago(61), [], [["SUCCESS", ago(160)]]), ...quiet(n), broken] }).names, [], `still broken, ${n} commits ago`);
    assert.deepEqual(world({ main: [landed(ago(10), [], [["SUCCESS", ago(20)]]), ...quiet(n), broken] }).names, [], `main's own run may still come, ${n}`);
    assert.deepEqual(world({ main: [landed(ago(61), [], [["SUCCESS", ago(65)]]), ...quiet(n), broken] }).names, RAN, `fixed, ${n}`);
    assert.deepEqual(world({ main: [landed(ago(10), [], [["SUCCESS", ago(20)]]), ...quiet(n)] }).names, RAN, `main never runs it, ${n}`);
  }
});

test("one that needs long looks doesn't keep the others from their update", () => {
  const names = ["A", "B", "C", "D", "E"];
  const steady = Array.from({ length: 200 }, (_, i) => landed(ago(10 + i * 9), [["SUCCESS", ago(5 + i * 9)]]));
  const waiting = { commits: UPDATED, comments: [note(Object.fromEntries(names.map((name) => [name, 3])), 1700)], checks: names.map((name) => [name, "FAILURE", ago(1700), ago(1690)]), repository: { nameWithOwner: "ourostack/busy" } };
  const never = { checks: names.map((name) => [`${name}2`, "FAILURE", ago(180), ago(170)]), repository: { nameWithOwner: "ourostack/busy" } };
  const silent = Array.from({ length: 200 }, (_, i) => landed(ago(61 + i), []));
  const others = Object.fromEntries(names.flatMap((name) => [[name, steady], [`${name}2`, silent]]));
  const it = world({ prs: [waiting, never, {}], others });
  for (const run of [0, 1, 2]) {
    const { calls, minutes } = run ? it.again(NOW + run * 10 * 60_000) : it;
    assert.ok(minutes < 7, `${minutes} minutes`);
    if (!run) assert.deepEqual(calls.map(([name, { id }]) => [name, id]), RAN.map((name) => [name, "PR3"]));
  }
});

test("running a failed job again doesn't make its old main newer", () => {
  assert.deepEqual(world({ prs: [{ checks: [["Tests", "FAILURE", ago(180), ago(40)]] }] }).names, RAN);
});

test("a check main doesn't always run is judged by the pull requests merged since, whenever those were tested", () => {
  const pass = (at) => [["SUCCESS", ago(at)]];
  assert.deepEqual(world({ main: [landed(ago(60), [], pass(90)), landed(ago(70), [], [["FAILURE", ago(80)]])] }).names, RAN);
  assert.deepEqual(world({ main: [landed(ago(100), [], pass(200))] }).names, RAN, "the fix was tested before this one failed, and merged after");
  assert.deepEqual(world({ main: [landed(ago(190), [], pass(200))] }).names, [], "nothing merged since");
  assert.deepEqual(world({ main: [landed(ago(60), [])] }).names, []);
  assert.deepEqual(world({ main: [landed(ago(60), [], [["SKIPPED", ago(90)]])] }).names, []);
  assert.deepEqual(world({ main: [landed(ago(90), [], pass(95)), landed(ago(4000), pass(3990))] }).names, RAN, "main ran it once, long ago");
  assert.deepEqual(world({ main: [landed(ago(90), [], pass(95)), landed(ago(150), [["FAILURE", ago(145)]])] }).names, RAN, "the fix was tested with the main that failed");
  assert.deepEqual(world({ main: [landed(ago(90), [], pass(120)), landed(ago(110), [["FAILURE", ago(105)]]), landed(ago(150), [["FAILURE", ago(145)]]), landed(ago(200), pass(195))] }).names, RAN, "main broke before the fix was tested, and failed once more after");
  assert.deepEqual(world({ main: [landed(ago(90), [], pass(160)), landed(ago(150), [["FAILURE", ago(145)]])] }).names, [], "this one was tested before main broke");
  assert.deepEqual(world({ main: [landed(ago(10), [], pass(20)), landed(ago(150), [["FAILURE", ago(145)]])] }).names, [], "main's own run may still come");
});

test("one that's held, just failed, or failed only an optional check is left alone", () => {
  const left = (pr) => assert.deepEqual(world({ prs: [pr] }).names, []);
  left({ labels: { nodes: [{ name: "waiting" }] } });
  left({ autoMergeRequest: null });
  left({ isInMergeQueue: true });
  left({ mergeable: "CONFLICTING" });
  left({ checks: [["Tests", "FAILURE", ago(100), ago(10)]] });
  left({ checks: [["Tests", "FAILURE", ago(180), ago(170), false]] });
});

test("a required check that's still running gets to finish, unless it never will", () => {
  const failed = ["Tests", "FAILURE", ago(180), ago(170)];
  assert.deepEqual(world({ prs: [{ checks: [failed, ["Mac", null, ago(180)]] }] }).names, []);
  assert.deepEqual(world({ prs: [{ checks: [failed, ["Mac", null, null]] }] }).names, [], "it hasn't started yet");
  assert.deepEqual(world({ prs: [{ checks: [failed, ["Mac", "SUCCESS", ago(180), ago(40)]] }] }).names, RAN);
  assert.deepEqual(world({ prs: [{ checks: [failed, ["Mac", null, ago(700)]] }] }).names, RAN);
  const rerun = (minutes) => ["Mac", null, ago(minutes), null, true, ago(1500)];
  assert.deepEqual(world({ prs: [{ checks: [failed, rerun(5)] }] }).names, [], "somebody ran an old one again");
  assert.deepEqual(world({ prs: [{ checks: [failed, rerun(400)] }] }).names, RAN);
  assert.deepEqual(world({ prs: [{ checks: [failed, ["Mac", null, ago(180), null, false]] }] }).names, RAN, "an optional one holds up nothing");
});

test("one that keeps failing waits 3 hours for its second run and 12 for its third, and a push starts the count again", () => {
  const tried = (tries, minutes, commits = UPDATED) => world({ prs: [{ commits, comments: [note(tries, minutes)] }], main: UNSEEN });
  assert.deepEqual(tried(1, 175).names, []);
  const second = tried(1, 185);
  assert.deepEqual(second.names, RAN_AGAIN);
  assert.deepEqual(retryNote(second.open[0]).tries, { Tests: 2 });
  assert.deepEqual(tried(2, 700).names, []);
  assert.deepEqual(tried(2, 725).names, RAN_AGAIN);
  assert.deepEqual(retryNote(tried(2, 175, [...UPDATED, authors(sha("c"))]).open[0]).tries, { Tests: 1 });
  assert.deepEqual(world({ prs: [{ commits: UPDATED, comments: [note(1, 10, { login: "somebody" })] }] }).names, RAN, "anybody can write the marker");
});

test("a check that failed again in its new run gets no more while main never failed it, and somebody is asked once to read it (ouro-ui#7803, #1461)", () => {
  const PUSHED = sha("c");
  const pushed = [...UPDATED, authors(PUSHED)];
  const red = ({ main = STEADY, commits = UPDATED, tries = 1, minutes = 60, pr = {}, ...rest } = {}) => world({ prs: [{ commits, comments: [note(tries, minutes)], ...pr }], main, ...rest });
  const ASKED = ["addComment"];
  const stopped = red();
  assert.deepEqual(stopped.names, ASKED);
  assert.ok(stopped.calls[0][1].b.includes(`so the cause is probably in this change:** [\`Tests\`](${FAILED_JOB})`), stopped.calls[0][1].b);
  assert.equal(retryNote(stopped.open[0]).tries.Tests, 1, "it isn't taken for a run");
  assert.deepEqual(stopped.again(NOW + 10 * 60_000).names, []);
  assert.deepEqual(stopped.again(NOW + 72 * 3_600_000).names, [], "however long it stands");
  assert.deepEqual(red({ commits: pushed }).names, ASKED, "a push that fails it too");

  const other = red({ commits: pushed, pr: { comments: [note(1, 300), note(1, 200, { outcome: "failed", why: "x" })] } });
  assert.deepEqual(other.names, ASKED, "a later try that GitHub refused doesn't hide that run");
  const passedOne = red({ commits: pushed, tries: { Tests: 1, Lint: 1 }, pr: { checks: [["Tests", "FAILURE", ago(180), ago(170)], ["Lint", "FAILURE", ago(180), ago(170)]] }, onCommit: { [MERGE]: { Lint: [["SUCCESS", ago(190)]] } } });
  assert.deepEqual(passedOne.names, ASKED);
  assert.doesNotMatch(passedOne.calls[0][1].b, /Lint/, "it names only what failed again");

  // A failure by chance gets the first new run, and so does one that passed since.
  assert.deepEqual(world({ main: STEADY }).names, RAN);
  assert.deepEqual(red({ commits: pushed, onCommit: { [MERGE]: { Tests: [["SUCCESS", ago(190)]] } } }).names, RAN_AGAIN);
  assert.deepEqual(red({ commits: [...pushed, authors(sha("e"))], onCommit: { [PUSHED]: { Tests: [["SUCCESS", ago(190)]] } } }).names, RAN_AGAIN);
  assert.deepEqual(red({ tries: { Lint: 1 } }).names, RAN_AGAIN, "another check failed again, not this one");

  // No run that came back is on the branch.
  assert.deepEqual(red({ commits: [authors(PUSHED)] }).names, RAN_AGAIN, "it was rebased");
  assert.deepEqual(red({ commits: [authors(AUTHOR), authors(PUSHED)] }).names, RAN_AGAIN, "the update never went through");
  let refuse = true;
  const refused = world({ main: STEADY, fail: (name) => { if (refuse && name === "updatePullRequestBranch") throw new Error("refusing to allow a GitHub App to create or update workflow `.github/workflows/ci.yml` without `workflows` permission"); } });
  refuse = false;
  assert.ok(refused.again(NOW + 200 * 60_000).names.includes("updatePullRequestBranch"), "GitHub refused it");

  // Main failed it.
  assert.deepEqual(red({ main: FIXED, minutes: 185 }).names, RAN_AGAIN);
  assert.deepEqual(red({ main: FIXED, commits: pushed }).names, RAN_AGAIN);
  const two = { checks: [["Tests", "FAILURE", ago(180), ago(170)], ["Lint", "FAILURE", ago(180), ago(170)]] };
  assert.deepEqual(red({ pr: two, others: { Lint: FIXED }, minutes: 185 }).names, RAN_AGAIN, "or the other one");
  assert.deepEqual(red({ pr: two }).names, ASKED);
  const meanwhile = [landed(ago(60), [["SUCCESS", ago(55)]]), landed(ago(175), [["SUCCESS", ago(174)]]), landed(ago(190), [["FAILURE", ago(185)]])];
  assert.deepEqual(red({ main: meanwhile, minutes: 185, pr: { job: null, checks: [["Tests", "FAILURE", ago(150), ago(145)]] } }).names, RAN_AGAIN, "it says only when it ended, after main's fix (a status)");
  const before = [landed(ago(60), [["SUCCESS", ago(55)]]), landed(ago(190), [["SUCCESS", ago(185)]]), landed(ago(400), [["FAILURE", ago(395)]])];
  assert.deepEqual(red({ main: before }).names, ASKED, "its last run already had that fix");

  // Nobody can tell whether main failed it.
  assert.deepEqual(red({ main: UNSEEN, minutes: 185 }).names, RAN_AGAIN);
  const long = Array.from({ length: 30 }, (_, i) => landed(ago(20 + i), [["SUCCESS", ago(15 + i)]]));
  assert.deepEqual(red({ main: long }).names, ASKED);
  assert.deepEqual(red({ main: long, unread: 20, minutes: 185 }).names, RAN_AGAIN, "GitHub gave only a part of main's history");

  // A failing test that the push adds is named, as on a first failure.
  const readLog = logs([xctest("testOld", "passed"), xctest("testNew", "failed")].join("\n"), xctest("testOld", "passed"));
  const added = red({ commits: pushed, readLog, diff: NEW });
  assert.match(added.calls[0][1].b, /failed a test that it adds itself/);
  assert.deepEqual([added.names, added.again(NOW + 10 * 60_000).names], [ASKED, []]);
});

test("the next run doesn't wait when main broke and was fixed since the last one", () => {
  const tried = (tries, main) => world({ prs: [{ commits: UPDATED, comments: [note(tries, 60)], checks: [["Tests", "FAILURE", ago(60), ago(50)]] }], main });
  const fixed = [landed(ago(20), [["SUCCESS", ago(15)]]), landed(ago(70), [["FAILURE", ago(65)]])];
  for (const tries of [1, 2, 3]) {
    const it = tried(tries, fixed);
    assert.deepEqual(it.names, RAN_AGAIN);
    assert.deepEqual(retryNote(it.open[0]).tries, { Tests: tries + 1 });
  }
  assert.deepEqual(tried(1, [landed(ago(20), [["SUCCESS", ago(15)]]), landed(ago(70), [["SUCCESS", ago(65)]])]).names, ["addComment"], "main never failed it, so somebody is asked instead");
});

test("a check that was only skipped in a run keeps its count", () => {
  const checks = (tests) => [["Tests", tests, ago(100), ago(90)], ["Lint", "FAILURE", ago(100), ago(90)]];
  const prs = (tests) => [{ commits: UPDATED, comments: [note({ Tests: 3, Lint: 0 }, 100)], checks: checks(tests) }];
  const skipped = world({ prs: prs("SKIPPED") });
  assert.deepEqual(retryNote(skipped.open[0]).tries, { Tests: 3, Lint: 1 });
  skipped.open[0].checks = [["Tests", "FAILURE", ago(5), ago(3)]];
  assert.deepEqual(skipped.again(NOW + 24 * 3_600_000).names, []);
  assert.deepEqual(retryNote(world({ prs: prs("SUCCESS") }).open[0]).tries, { Lint: 1 });
});

test("one that changed after it was read is left alone, and the keeper's own merge stays its turn", () => {
  const { names, updated, open: [pr] } = world({ beforeUpdate: (it, act) => act.updatePullRequestBranch(it) });
  assert.deepEqual([names, updated, retryNote(pr)], [[], 0, null]);
  const changes = [{ autoMergeRequest: null }, { isDraft: true }, { labels: { nodes: [{ name: "waiting" }] } }, { mergeable: "CONFLICTING" }];
  for (const change of changes) assert.deepEqual(world({ beforeUpdate: (it) => Object.assign(it, change) }).names, []);
});

test("an update GitHub keeps refusing is reported once, truthfully, and counted once it's accepted", () => {
  for (const comments of [[], [note(1, 200)]]) {
    let says = "Repository rule violations found";
    const it = world({ prs: [{ commits: UPDATED, comments }], main: UNSEEN, fail: (name) => { if (says && name === "updatePullRequestBranch") throw new Error(says); } });
    const about = () => it.open[0].comments.nodes.filter((c) => c.body.includes(says));
    assert.deepEqual([it.names.filter((name) => name === "addComment").length, it.failed], [comments.length ? 1 : 2, 1]);
    assert.equal(about().length, 1);
    assert.match(about()[0].body, /couldn't merge `main` in/);
    assert.equal(it.open[0].comments.nodes.length, comments.length + 1, "the one that said it would is gone");
    for (const minutes of [10, 20, 30]) {
      const { names, failed } = it.again(NOW + minutes * 60_000);
      assert.deepEqual([names, failed], [[...RAN_AGAIN, "updateIssueComment"], 0]);
      assert.equal(about().length, 1);
    }
    says = "Something else";
    assert.equal(it.again(NOW + 40 * 60_000).failed, 1, "a new reason is new");
    assert.equal(about().length, 1);
    says = "";
    assert.equal(it.again(NOW + 50 * 60_000).updated, 1);
    assert.deepEqual(retryNote(it.open[0]).tries, { Tests: 1 + comments.length });
  }

  // Errors in between don't make the same refusal new, and nothing says main was merged in when it wasn't.
  for (const comments of [[], [note(1, 200)]]) {
    const refusal = "Repository rule violations found";
    let says = "HTTP 502";
    const it = world({ prs: [{ commits: UPDATED, comments }], main: UNSEEN, fail: (name) => { if (says && name === "updatePullRequestBranch") throw new Error(says); } });
    const count = (text) => it.open[0].comments.nodes.filter((c) => c.body.includes(text)).length;
    let failed = it.failed;
    [refusal, "HTTP 502", refusal, "HTTP 502", "HTTP 502", refusal].forEach((next, i) => {
      says = next;
      failed += it.again(NOW + (i + 1) * 10 * 60_000).failed;
      if (says === refusal) assert.deepEqual([count("couldn't merge"), count("merges `main` in to")], [1, 0]);
    });
    assert.equal(failed, 1);
    says = "Something else";
    assert.equal(it.again(NOW + 70 * 60_000).failed, 1);
    says = "";
    assert.equal(it.again(NOW + 80 * 60_000).updated, 1);
    assert.deepEqual(retryNote(it.open[0]).tries, { Tests: 1 + comments.length });
  }

  // The same refusal is new once an update went through and its author has pushed over it.
  {
    let says = "Repository rule violations found";
    const it = world({ main: STEADY, fail: (name) => { if (says && name === "updatePullRequestBranch") throw new Error(says); } });
    const refusal = says;
    says = "";
    assert.equal(it.again(NOW + 10 * 60_000).updated, 1);
    const pr = it.open[0];
    pr.commits_ = [authors(sha("e"))];
    pr.headRefOid = sha("e");
    says = refusal;
    assert.deepEqual([20, 30].map((minutes) => { const { names, failed } = it.again(NOW + minutes * 60_000); return [names.includes("addComment"), failed]; }), [[true, 1], [false, 0]]);
  }

  // A timeout says nothing about whether it was merged.
  for (const merged of [true, false]) {
    let late = () => {};
    const slow = world({ main: STEADY, fail: (name, vars, done) => { if (name === "updatePullRequestBranch") { late = done; throw new Error("HTTP 502"); } } });
    assert.deepEqual([slow.names, slow.failed], [RAN, 0]);
    if (merged) late();
    assert.deepEqual(slow.again(NOW + 10 * 60_000).names, merged ? ["addComment"] : RAN_AGAIN);
    assert.deepEqual(retryNote(slow.open[0]).tries, { Tests: 1 });
  }
});

test("a new failure doesn't wait for runs that cured an earlier one", () => {
  const coverage = [["Tests", "SUCCESS", ago(180), ago(170)], ["Coverage", "FAILURE", ago(180), ago(170)]];
  const other = world({ prs: [{ commits: UPDATED, comments: [note(2, 100)], checks: coverage }] });
  assert.deepEqual(other.names, RAN_AGAIN);
  assert.deepEqual(retryNote(other.open[0]).tries, { Coverage: 1 });
  // The keeper has merged main in again since, and Tests failed there.
  const later = { commits: [...UPDATED, merge(sha("c"), MERGE)], comments: [note(2, 100)] };
  assert.deepEqual(world({ prs: [later], main: STEADY, onCommit: { [MERGE]: { Tests: [["SUCCESS", ago(90)]] } } }).names, RAN_AGAIN, "it passed on the new run");
  assert.deepEqual(world({ prs: [later], main: STEADY, onCommit: { [MERGE]: { Tests: [["FAILURE", ago(90)]] } } }).names, ["addComment"], "it never passed");
});

test("every update is counted once and explained, whatever fails on the way", () => {
  let broken = true;
  const comment = world({ fail: (name) => { if (broken && name === "addComment") throw new Error("not now"); } });
  assert.deepEqual([comment.names, comment.failed], [["addComment"], 1], "no merge without its comment");
  broken = false;
  assert.deepEqual(comment.again().names, RAN);

  const odd = world({ fail: (name, vars, done) => { if (name === "updatePullRequestBranch") { done(); throw new Error("expected head sha didn't match current head ref"); } } });
  assert.deepEqual([odd.names, odd.updated], [RAN, 1], "merged, though GitHub answered with an error");
  assert.deepEqual(retryNote(odd.open[0]).tries, { Tests: 1 });

  const theirs = world({ fail: (name) => { if (name === "updatePullRequestBranch") throw new Error("expected head sha didn't match current head ref"); } });
  assert.deepEqual([theirs.names, theirs.updated, theirs.failed], [[...RAN, "deleteIssueComment"], 0, 0]);
  assert.equal(retryNote(theirs.open[0]), null, "somebody else's push isn't counted");

  const stopped = world({ prs: [{ comments: [note(2, 10, { before: { Tests: 1 } })] }] });
  assert.deepEqual(stopped.names, RAN_AGAIN, "it stopped between the comment and the merge, so it goes on at once");
  assert.deepEqual(retryNote(stopped.open[0]).tries, { Tests: 2 });
});

const queued = { mergeQueue: { configuration: { mergeMethod: "REBASE" } }, autoMergeRequest: { enabledBy: { login: "ouro-merge-keeper" } } };
const listing = (path, changeType = "MODIFIED") => ({ totalCount: 1, nodes: [{ path, changeType }] });
const CI = ".github/workflows/a.yml";

test("a change to a workflow file stops the update only when this app can't make it or queue it afterwards", () => {
  const names = (pr, rest = {}) => world({ prs: [{ ...queued, ...pr }], ...rest }).names;
  const told = ["addComment"];
  assert.deepEqual(names({ files: listing(CI) }, { files: [{ filename: CI }] }), told);
  assert.deepEqual(names({ files: listing("old.yml", "RENAMED") }, { files: [{ filename: "old.yml", previous_filename: CI }] }), told);
  assert.deepEqual(names({ files: listing("b.js", "RENAMED") }, { files: [{ filename: "b.js", previous_filename: "a.js" }] }), RAN);
  assert.deepEqual(names({ files: { ...listing("a.js"), totalCount: 101 } }, { files: Array.from({ length: 100 }, (_, i) => ({ filename: `${i}.js` })) }), RAN);
  const byOwner = { files: listing(CI), autoMergeRequest: { enabledBy: { login: "arimendelow" } } };
  assert.deepEqual(names(byOwner, { files: [{ filename: CI }] }), RAN);
  const clash = world({ prs: [byOwner], files: [{ filename: CI }], versions: { base0: { oid: "1" }, start0: { oid: "2" }, head0: { oid: "3" } } });
  assert.deepEqual(clash.names, told);
  assert.match(clash.calls[0][1].b, /both changed the same workflow file/);
});

test("the owner is told once for each fix, and only while it can't be updated", () => {
  const main = [...FIXED];
  const it = world({ prs: [{ ...queued, files: listing(CI) }], files: [{ filename: CI }], main });
  assert.match(it.calls[0][1].b, /Merge `main` into it/);
  assert.deepEqual(it.again(NOW + 600 * 60_000).names, []);
  const later = NOW + 900 * 60_000;
  main.unshift(landed(ago(-700), [["SUCCESS", ago(-705)]]));
  assert.deepEqual(it.again(later).names, [], "main still passes");
  main.unshift(landed(ago(-800), [["SUCCESS", ago(-805)]]), landed(ago(-750), [["FAILURE", ago(-755)]]));
  assert.deepEqual(it.again(later).names, ["addComment"], "it broke and was fixed again");
  it.open[0].autoMergeRequest = { enabledBy: { login: "arimendelow" } };
  assert.deepEqual(it.again(later).names, RAN_AGAIN, "its owner turned auto-merge on");
});

test("only main's own failure is a new break, and a fix has one start", () => {
  const pr = { prs: [{ ...queued, files: listing(CI) }], files: [{ filename: CI }] };
  const main = [...FIXED];
  const merged = world({ ...pr, main });
  // A merge commit, and the pull request's own first try beside it.
  main.unshift({ ...landed(ago(-100), [["SUCCESS", ago(-105)]]), parent: FIXED[0].oid }, { ...landed(ago(-90), [["FAILURE", ago(-95)]]), side: true });
  assert.deepEqual(merged.again(NOW + 300 * 60_000).names, []);

  const quiet = [landed(ago(90), [], [["SUCCESS", ago(95)]]), landed(ago(150), [["FAILURE", ago(145)]])];
  const sometimes = world({ ...pr, main: quiet });
  assert.deepEqual(sometimes.names, ["addComment"]);
  quiet.unshift(landed(ago(-100), [["SUCCESS", ago(-105)]]));
  assert.deepEqual(sometimes.again(NOW + 300 * 60_000).names, [], "main's own pass came later");
});

test("a merge GitHub refuses over a workflow file is left to its owner, and tried again later", () => {
  const refuse = (name) => { if (name === "updatePullRequestBranch") throw new Error("refusing to allow a GitHub App to create or update workflow `.github/workflows/a.yml` without `workflows` permission"); };
  const it = world({ fail: refuse });
  assert.deepEqual([it.names, it.failed], [[...RAN, "addComment", "deleteIssueComment"], 0], "GitHub tells nobody about an edited comment");
  assert.match(it.open[0].comments.nodes[0].body, /Merge `main` into it/);
  assert.deepEqual(it.again(NOW + 100 * 60_000).names, []);
  assert.deepEqual(it.again(NOW + 200 * 60_000).names, [...RAN_AGAIN, "updateIssueComment"], "told once");
  assert.match(it.open[0].comments.nodes[0].body, /Merge `main` into it/);
  const second = world({ prs: [{ commits: UPDATED, comments: [note(1, 200)] }], fail: refuse });
  assert.deepEqual(second.names, [...RAN_AGAIN, "addComment", "updateIssueComment"]);
  assert.deepEqual(second.open[0].comments.nodes.map((c) => /Merge `main` into it/.test(c.body)), [false, true]);
});

test("a repository gets a few such runs at once, for those with the fewest so far first", () => {
  const prs = [{ commits: UPDATED, comments: [note(1, 600)] }, {}, {}, {}];
  const updates = (them) => them.calls.filter(([name]) => name === "updatePullRequestBranch").map(([, { id }]) => id);
  assert.deepEqual(updates(world({ prs })), ["PR2", "PR3", "PR4"]);
  const three = (...checks) => updates(world({ going: Array(AT_ONCE).fill(checks) }));
  const red = ["Lint", "FAILURE", ago(20), ago(18), false];
  assert.deepEqual(three(["Mac", null, ago(20)]), []);
  assert.deepEqual(three(red, ["Mac", null, ago(20)]), [], "one that failed already is still running");
  assert.deepEqual(three(red), ["PR1"], "they've all ended");
  const stuck = Array.from({ length: AT_ONCE }, () => ({ checks: [["Mac", null, ago(3000)]], comments: [note(1, 3000)], commits: UPDATED, pushed: ago(3000), autoMergeRequest: null }));
  assert.deepEqual(updates(world({ prs: [{}, ...stuck] })), ["PR1"], "one that never ends holds no place for ever");
});

test("an error in between doesn't make it tell the owner again about the same fix", () => {
  const says = ["refusing to allow a GitHub App to create or update workflow `.github/workflows/ci.yml` without `workflows` permission", "HTTP 502"];
  let turn = 0;
  const main = [...STEADY];
  const it = world({ main, fail: (name) => { if (name === "updatePullRequestBranch") throw new Error(says[turn % 2]); } });
  const asks = (hours) => { turn++; return it.again(NOW + hours * 3_600_000).names.filter((name) => name === "addComment").length; };
  assert.deepEqual([asks(4), asks(5)], [0, 0]);
  const at = (hours) => ago(-hours * 60);
  main.unshift(landed(at(7), [["SUCCESS", at(7.1)]]), landed(at(6), [["FAILURE", at(6.1)]]));
  turn = 1;
  assert.equal(asks(9), 1, "main broke and was fixed again");
});

test("one that can't be updated doesn't stop the others, and the run fails", () => {
  const { calls, failed, open } = world({ prs: [{}, {}], fail: (name, { id }) => { if (name === "updatePullRequestBranch" && id === "PR1") throw new Error("not allowed"); } });
  assert.equal(failed, 1);
  assert.deepEqual(calls.filter(([name]) => name === "updatePullRequestBranch").map(([, { id }]) => id), ["PR1", "PR2"]);
  assert.deepEqual(open.map((pr) => retryNote(pr).tries), [{}, { Tests: 1 }]);
});

test("nobody's turn waits for such a run, however late in the job it began (#1261)", () => {
  const { open: [pr] } = world();
  const at = NOW + 9 * 60_000;
  const landing = (commit) => isLanding({ ...pr, mergeStateStatus: "BLOCKED", commits: { nodes: [{ commit: { ...commit, committedDate: new Date(at).toISOString(), statusCheckRollup: { state: "PENDING" } } }] } }, at + 60_000);
  assert.equal(landing(pr.commits_.at(-1)), false);
  assert.equal(landing(authors(sha("e"))), true, "its author pushed");
  assert.equal(landing(merge(sha("e"), sha("d"))), true, "the keeper gave it its turn");
});
