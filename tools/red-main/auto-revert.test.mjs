import assert from "node:assert/strict";
import { test } from "node:test";
import { OWNERS } from "./red-main.mjs";
import {
  CONFIG, MARKER, analyse, envFor, ghError, check, classifyFailure, culprit, culprits, decide, distances, fixLanded, fixPrOpen, ignored, knownOnMain, landReverts, landable, main, onlyKnown,
  KNOWN_MARKER, FLAKE_MARKER, graphqlData, revertProof, passedIn, verifyBranch, checkFailures, codeNames, gateStep, isGate, isJob, jobBlocks, jobNeeds, isRateLimit, untilReset, flakeIssue, reproducedNow, earlierReds, evidence, jobKey, knownBefore, laterPass, loneCleared, ciOnlyCleared, messageNamed, openFlakes, softJob, softJobs, markPartial, mentions, parseLog, parseLog1e, PARSE_VERSION, readHistory, references, revert, revertBody, revertData, revertOf, runFailures, runJobs, scannedDirs, settledBy, stepBlock, textNamed, verdicts,
} from "./auto-revert.mjs";
import { CONFLICT_MARKER, bisectBranch, branchFiles, causeBranch, causePrefix, causeRepeats, causeVerdict, causeWf, dispatchAt, dispatchCause, dispatchScan, dispatchVerify, namedFiles, namedJobs } from "./auto-revert.mjs";

const NOW = Date.UTC(2026, 10, 20, 0, 40);
const at = (m) => new Date(NOW - m * 60000).toISOString();
const sha = (c) => c.repeat(40);
let ids = 100;
const run = (over = {}) => {
  const id = ids++;
  return { id, run_number: id, workflow_id: 1, name: "ci", path: ".github/workflows/ci.yml", event: "push", status: "completed", conclusion: "failure", run_attempt: 1, head_sha: sha("a"), created_at: at(60), run_started_at: at(60), updated_at: at(30), html_url: `https://x/run/${id}`, ...over };
};

// A main of four commits, oldest first: g (green ci), b1 (PR #11 breaks x.test.ts), u (PR #12, unrelated), n (PR #13, newest).
// ci ran on g (green), b1 (red, x), n (red, x): b1..n share the red. Files: x.test.ts imports src/x.ts; src/x.ts imports src/y.ts.
const FILES = new Set(["test/x.test.ts", "src/x.ts", "src/y.ts", "src/z.ts", "README.md"]);
const SRC = {
  "test/x.test.ts": `import { test } from "node:test";\nimport type { T } from "../src/z.ts";\nimport { x } from "../src/x.ts";\n`,
  "src/x.ts": `import { y } from "./y.js";\nexport const x = y;\n`,
  "src/y.ts": `export const y = 1;\n`,
  "src/z.ts": `export type T = 1;\n`,
};
const COMMITS = [
  { sha: sha("n"), parent: sha("u"), subject: "Newest (#13)", pr: 13, files: ["README.md"] },
  { sha: sha("u"), parent: sha("b"), subject: "Unrelated (#12)", pr: 12, files: ["src/z.ts"] },
  { sha: sha("b"), parent: sha("g"), subject: "Breaks y (#11)", pr: 11, files: ["src/y.ts"] },
];
const src = (over = {}) => ({
  files: async () => FILES,
  read: async (_, p) => SRC[p] ?? null,
  commits: async (base, head) => {
    const order = COMMITS.map((c) => c.sha);
    const from = order.indexOf(head);
    const to = base === sha("g") ? order.length : order.indexOf(base);
    return COMMITS.slice(from, to);
  },
  later: async () => [],
  mergeChecks: async () => ["ci checks"],
  ...over,
});
const TAP = (name, file, extra = "") => [
  `2026-11-19T23:13:09.1Z # Subtest: ${name}`,
  `2026-11-19T23:13:12.2Z not ok 4 - ${name}`,
  "2026-11-19T23:13:12.4Z   ---",
  "2026-11-19T23:13:12.4Z   duration_ms: 15.8",
  `2026-11-19T23:13:12.4Z   location: '/home/runner/work/r/r/${file}:42:3'`,
  "2026-11-19T23:13:12.4Z   error: |-",
  "2026-11-19T23:13:12.4Z     Expected values to be strictly equal:",
  "2026-11-19T23:13:12.4Z     ...",
  `2026-11-19T23:13:12.4Z     ${extra}`,
  "2026-11-19T23:13:12.4Z   ...",
  "2026-11-19T23:13:12.5Z ok 5 - next",
];
// A fake GitHub for runs, jobs and logs: logs[runId] is the failing job's log lines (none: the run is green), and
// logs[`job:${jobId}`] a job's own. prRuns: the pull_request runs; closed: the closed pull requests; graphql: queries' answers.
// head: the sha main's ref names (none: reading the ref fails); atHead: what a workflow's runs at a head_sha list.
// annotations[jobId]: a job's check-run annotations (none: no annotations).
function fakeGitHub(runs, logs, { open = [], checks = {}, dispatched = [], jobsOf = {}, comments = [], issues = [], prRuns = [], closed = [], graphql = () => ({}), head = null, atHead = [], annotations = {} } = {}) {
  const calls = [];
  return {
    calls,
    get: async (p) => {
      calls.push(["get", p]);
      if (p.includes("event=workflow_dispatch")) return { workflow_runs: dispatched };
      if (p.includes("event=pull_request")) return { workflow_runs: prRuns };
      const one = /\/actions\/runs\/(\d+)$/.exec(p);
      if (one) return [...runs, ...dispatched, ...prRuns].find((r) => r.id === Number(one[1]));
      if (p.includes("/git/matching-refs/")) return [];
      if (p.includes("/git/ref/heads/")) {
        if (!head) throw new Error(`HTTP 404 ${p}`);
        return { ref: "refs/heads/main", object: { sha: head } };
      }
      if (p.includes("head_sha=")) return { workflow_runs: atHead.filter((r) => p.includes(`head_sha=${r.head_sha}`)) };
      if (/\/actions\/(workflows\/[^/]+\/)?runs\?/.test(p)) return { workflow_runs: runs.filter((r) => !/created=/.test(p) || true) };
      const jobs = /\/runs\/(\d+)\/jobs/.exec(p);
      // A function in jobsOf answers each page of the run's jobs (page 1 when the path names none).
      if (jobs && typeof jobsOf[jobs[1]] === "function") return { jobs: jobsOf[jobs[1]](Number(/[?&]page=(\d+)/.exec(p)?.[1] ?? 1)) };
      if (jobs && jobsOf[jobs[1]]) return { jobs: jobsOf[jobs[1]] };
      if (jobs) return { jobs: logs[jobs[1]] ? [{ id: Number(jobs[1]) * 10, name: "npm test (ubuntu-latest, 3/14)", status: "completed", conclusion: "failure", runner_id: 1, steps: [{ name: "npm test", conclusion: "failure" }] }] : [] };
      if (p.includes("/annotations")) return annotations[/check-runs\/(\d+)\/annotations/.exec(p)?.[1]] ?? [];
      if (/\/issues\/\d+\/comments/.test(p)) return comments;
      if (/\/issues\?state=open/.test(p)) return issues;
      if (p.includes("/pulls?state=open")) return open;
      if (p.includes("/pulls?state=closed")) return closed;
      const cr = /\/commits\/(\w+)\/check-runs/.exec(p);
      if (cr) return checks[cr[1]] ?? { check_runs: [] };
      if (/\/pulls\/\d+$/.test(p)) return { node_id: "PR_node" };
      throw new Error(p);
    },
    lines: (p) => {
      calls.push(["lines", p]);
      return (async function* () {
        const id = Number(/jobs\/(\d+)\//.exec(p)[1]);
        yield* logs[`job:${id}`] ?? logs[id / 10] ?? [];
      })();
    },
    post: async (p, b) => calls.push(["post", p, b]),
    put: async (p, b) => calls.push(["put", p, b]),
    patch: async (p, b) => calls.push(["patch", p, b]),
    // A query is a read ("query"); "gql" is a mutation.
    graphql: async (q, v) => (calls.push([q.startsWith("query") ? "query" : "gql", q.slice(0, 40), v]), q.includes("revertPullRequest") ? { revertPullRequest: { revertPullRequest: { id: "N", number: 99, url: "https://x/pull/99" } } } : graphql(q, v)),
  };
}

test("verdict: main is judged by its newest completed run, not its tip; a newer green clears it", () => {
  const green = run({ conclusion: "success", head_sha: sha("g") });
  const red = run({ head_sha: sha("b") });
  const tip = run({ status: "in_progress", conclusion: null, head_sha: sha("n") });
  const [v] = verdicts([tip, red, green]);
  assert.equal(v.state, "red");
  assert.deepEqual(v.reds.map((r) => r.id), [red.id]);
  assert.equal(v.green.id, green.id);
  assert.equal(verdicts([run({ conclusion: "success" }), tip, red, green])[0].state, "green");
  const replaced = run({ conclusion: "cancelled", head_sha: sha("u") });
  assert.equal(verdicts([replaced, red, green])[0].state, "red", "a run replaced by concurrency says nothing");
  const reattempted = run({ status: "in_progress", conclusion: null, run_attempt: 2, partial: true });
  assert.deepEqual(verdicts([reattempted, green])[0].reds.map((r) => r.id), [reattempted.id], "a re-attempted main run keeps its earlier attempt's red");
});

test("verdict: newer is commit order, not finish time or run number: an older commit's red finishing later says nothing", () => {
  const green = run({ conclusion: "success", head_sha: sha("g") });
  const newer = run({ conclusion: "success", head_sha: sha("n"), updated_at: at(20) });
  const older = run({ head_sha: sha("b"), updated_at: at(5) });
  const order = new Map([[sha("g"), 1], [sha("b"), 2], [sha("n"), 3]]);
  assert.equal(verdicts([older, newer, green], order)[0].state, "green", "b's run numbered after n's, finished after it, still older");
  assert.equal(verdicts([older, newer, green])[0].state, "red", "by run number alone it would be red");
  const tip = run({ status: "in_progress", conclusion: null, head_sha: sha("n") });
  const [v] = verdicts([older, tip, green], order);
  assert.equal(v.state, "red", "the newest commit still running says nothing; the older commit's red stands");
  assert.deepEqual(v.reds.map((r) => r.id), [older.id]);
});

test("verdict: a run cancelled after its failed jobs finished is a red verdict for them", async () => {
  const green = run({ conclusion: "success" });
  const cancelled = run({ conclusion: "cancelled", run_started_at: at(40), updated_at: at(8) });
  const quick = run({ conclusion: "cancelled", run_started_at: at(9), updated_at: at(8) });
  const get = async () => ({ jobs: [{ name: "t", conclusion: "failure" }, { name: "u", conclusion: "cancelled" }] });
  await markPartial("o/r", [quick, cancelled, green], get);
  assert.equal(quick.partial, undefined, "a run that never really started isn't read");
  assert.equal(cancelled.partial, true);
  assert.deepEqual(verdicts([quick, cancelled, green])[0].reds.map((r) => r.id), [cancelled.id]);
});

test("verdict: a run cancelled only in a job its retry covered, with its gate job passed, is green", async () => {
  const old = run({ conclusion: "failure", head_sha: sha("o"), updated_at: at(60) });
  const cancelled = run({ conclusion: "cancelled", head_sha: sha("n"), run_started_at: at(40), updated_at: at(8) });
  const jobs = [{ name: "Retry / Tests", conclusion: "success" }, { name: "Tests", conclusion: "cancelled" }, { name: "Real unfold", conclusion: "success" }];
  await markPartial("o/r", [cancelled, old], async () => ({ jobs }));
  assert.equal(cancelled.recovered, true);
  assert.equal(verdicts([cancelled, old])[0].state, "green");
  const bare = run({ conclusion: "cancelled", head_sha: sha("m"), run_started_at: at(40), updated_at: at(8) });
  await markPartial("o/r", [bare, old], async () => ({ jobs: jobs.slice(0, 2) }));
  assert.equal(bare.recovered, false, "no gate job passed, so it stays without a verdict");
});

test("readHistory: as of a past time, later runs are unseen and runs finishing later are still running", async () => {
  const pages = [];
  const runs = [run({ created_at: at(5) }), run({ created_at: at(50), updated_at: at(10) }), run({ conclusion: "success", created_at: at(90), updated_at: at(60) })];
  const got = await readHistory("o/r", async (p) => (pages.push(p), { workflow_runs: runs }), { workflows: ["ci"], asOf: at(20) });
  assert.match(pages[0], /\/actions\/workflows\/ci\.yml\/runs\?branch=main&event=push&per_page=50&page=1&created=%3C%3D/);
  assert.equal(got.length, 2);
  assert.equal(got[0].status, "in_progress");
  assert.equal(pages.length, 1, "a green run on the first page ends the read");
  assert.equal(ignored({ path: ".github/workflows/first-run-gate.yml@refs/heads/main" }, ["first-run-gate"]), true);
});

test("readHistory: a workflow whose file is gone from the default branch is not read, since it can never run on main again", async () => {
  // gatefold's real-unfold.yml moved into app.yml (#776); its last push run, red over a lost runner, stayed main's verdict
  // for Real unfold and woke its owner every tick (run 46562478005, 2026-12-01).
  const gone = (over = {}) => run({ workflow_id: 2, name: "Real unfold", path: ".github/workflows/real-unfold.yml", ...over });
  const live = [{ path: ".github/workflows/ci.yml", type: "file" }, { path: ".github/workflows/README.md", type: "file" }];
  const runs = [run({ conclusion: "success" }), gone(), gone({ conclusion: "failure" })];
  const pages = [];
  const get = async (p) => (pages.push(p), p.includes("/contents/") ? live : { workflow_runs: runs });
  const got = await readHistory("o/r", get, { perPage: 3 });
  assert.deepEqual(got.map((r) => r.name), ["ci"]);
  assert.deepEqual(verdicts(got).map((v) => v.state), ["green"]);
  assert.deepEqual(pages.map((p) => p.split("?")[0]), ["/repos/o/r/actions/runs", "/repos/o/r/contents/.github/workflows"], "read once, and no more pages hunting the gone workflow's green");

  // A green main reads no file list.
  pages.length = 0;
  await readHistory("o/r", async (p) => (pages.push(p), { workflow_runs: [run({ conclusion: "success" })] }));
  assert.equal(pages.length, 1);

  // A file list that can't be read hides nothing; a quota refusal ends the tick.
  const kept = await readHistory("o/r", async (p) => { if (p.includes("/contents/")) throw new Error("HTTP 502"); return { workflow_runs: runs }; }, { perPage: 50 });
  assert.equal(kept.length, 3);
  await assert.rejects(readHistory("o/r", async (p) => { if (p.includes("/contents/")) throw new Error("API rate limit exceeded"); return { workflow_runs: runs }; }), /rate limit/);

  // Replaying the past, the file may still have been there: nothing is dropped and no file list is read.
  pages.length = 0;
  const past = await readHistory("o/r", async (p) => (pages.push(p), { workflow_runs: runs }), { asOf: at(0) });
  assert.equal(past.length, 3);
  assert.ok(pages.every((p) => !p.includes("/contents/")));
});

test("readHistory: a tagRuns workflow's main runs are its runs dispatched on a release tag, never a verify branch or a hand-run on a branch", async () => {
  const pages = [];
  const tagged = (tag, extra = {}) => run({ event: "workflow_dispatch", head_branch: tag, ...extra });
  const runs = [tagged("v0.2.40", { run_number: 9 }), tagged("auto-revert/verify-abc"), tagged("main"), tagged("v0.3.0-alpha.1"), tagged("v0.2.39", { conclusion: "success", run_number: 8 })];
  const got = await readHistory("o/r", async (p) => (pages.push(p), { workflow_runs: p.includes("/mac-guards.yml/") ? runs : [run({ conclusion: "success" })] }), { workflows: ["ci", "mac-guards"], tagRuns: ["mac-guards"] });
  assert.match(pages[0], /\/actions\/workflows\/ci\.yml\/runs\?branch=main&event=push&/, "ci stays push runs on main");
  assert.match(pages[1], /\/actions\/workflows\/mac-guards\.yml\/runs\?event=workflow_dispatch&per_page=50&page=1$/);
  assert.deepEqual(got.filter((r) => r.event === "workflow_dispatch").map((r) => r.head_branch), ["v0.2.40", "v0.2.39"]);
  assert.deepEqual(verdicts(got.filter((r) => r.event === "workflow_dispatch")).map((v) => v.state), ["red"], "a red guard on the newest promoted release is red main");
});

test("readHistory: each workflow's list ends at its own green, however long another workflow has been red", async () => {
  const pages = [];
  const guard = (over = {}) => run({ workflow_id: 2, name: "mac guards", path: ".github/workflows/mac-guards.yml", event: "workflow_dispatch", head_branch: "v0.2.40", ...over });
  const soak = (over = {}) => run({ workflow_id: 3, name: "soaks", path: ".github/workflows/soaks.yml", ...over });
  const live = ["ci", "mac-guards", "soaks"].map((w) => ({ path: `.github/workflows/${w}.yml`, type: "file" }));
  const get = async (p) => {
    pages.push(p.split("?")[0]);
    if (p.includes("/contents/")) return live;
    if (p.includes("/mac-guards.yml/")) return { workflow_runs: [guard(), guard()] };
    if (p.includes("/soaks.yml/")) return { workflow_runs: [soak({ conclusion: "success" }), soak()] };
    return { workflow_runs: [run({ conclusion: "success" }), run()] };
  };
  const got = await readHistory("o/r", get, { workflows: ["ci", "mac-guards", "soaks"], tagRuns: ["mac-guards"], perPage: 2, maxPages: 3 });
  const reads = (w) => pages.filter((p) => p.endsWith(`/${w}.yml/runs`)).length;
  assert.deepEqual([reads("ci"), reads("mac-guards"), reads("soaks")], [1, 3, 1], "only the red guard pages back for a green");
  assert.ok(got.some((r) => r.name === "soaks" && r.conclusion === "success"));
});

test("readHistory: a bisectRuns workflow's runs dispatched on a bisect branch are read beside its push runs, marked bisect", async () => {
  const pages = [];
  const dispatched = (branch, extra = {}) => run({ event: "workflow_dispatch", head_branch: branch, ...extra });
  const runs = [dispatched("auto-revert/bisect-bbbb"), dispatched("auto-revert/verify-cccc"), dispatched("main")];
  const got = await readHistory("o/r", async (p) => (pages.push(p), { workflow_runs: p.includes("event=workflow_dispatch") ? runs : [run({ conclusion: "success" })] }), { workflows: ["ci", "burst"], bisectRuns: ["burst"] });
  assert.match(pages.at(-1), /\/actions\/workflows\/burst\.yml\/runs\?event=workflow_dispatch&per_page=50&page=1$/);
  assert.equal(pages.filter((p) => p.includes("event=workflow_dispatch")).length, 1, "one page");
  assert.deepEqual(got.filter((r) => r.bisect).map((r) => r.head_branch), ["auto-revert/bisect-bbbb"], "never a verify run or a hand-run");
});

test("check: a bisect run narrows a red range by commit order, and a green one never clears main by its newer run number", async () => {
  // Main g, b (#11), u (#12), n (#13). The workflow ran on g (green) and n (red) only; it bisected the range itself: green at b,
  // red at u, both run after n. The failure names nothing a pull request changed, so only the range can name a culprit.
  const g = run({ conclusion: "success", head_sha: sha("g") });
  const n = run({ head_sha: sha("n"), updated_at: at(2) });
  const bisect = (c, extra) => run({ event: "workflow_dispatch", head_branch: `auto-revert/bisect-${c}`, head_sha: sha(c), ...extra });
  const u = bisect("u", { updated_at: at(1) });
  const b = bisect("b", { conclusion: "success", updated_at: at(1) });
  const logs = { [n.id]: TAP("w works", "test/w.test.ts"), [u.id]: TAP("w works", "test/w.test.ts") };
  const order = new Map([sha("g"), sha("b"), sha("u"), sha("n")].map((x, i) => [x, i + 1]));
  const lines = [];
  // b passed the job that fails at u and n: a bisect run judges only the jobs it ran.
  const jobsOf = { [b.id]: [{ id: b.id * 10, name: "npm test (ubuntu-latest, 3/14)", status: "completed", conclusion: "success", steps: [] }] };
  await check("o/r", { workflows: ["ci"], bisectRuns: ["ci"], minRedMinutes: 0 }, { a: fakeGitHub([n, g], logs, { dispatched: [b, u], jobsOf }), now: NOW, apply: false, log: (l) => lines.push(l), source: async () => src({ order: async () => order }) });
  assert.ok(lines.some((l) => /failing since u+ \(run \d+\), passing at b+, 2 runs -> #12/.test(l)), lines.join("\n"));
  // Named by the bisect, yet nothing #12 changed reaches the test: its parent and it are run against each other first.
  assert.ok(lines.some((l) => /culprit #12 .*revert pending: #12 is blamed for `w works` \(.+?\) only as the range's one pull request: nothing it changed reaches it; a cause check runs it at #12's parent \(b{9}\) and at #12 \(u{9}\)/.test(l)), lines.join("\n"));
  assert.ok(lines.some((l) => /would dispatch ci\.yml 5 times at each of b{9} and u{9}/.test(l)) && !lines.some((l) => /would open revert PR/.test(l)), lines.join("\n"));
});

test("parseLog: node:test's failing tests with their location and error, the YAML's own '...' ending the block", async () => {
  const p = await parseLog([...TAP("migrates", "test/x.test.ts", "see src/y.ts:3"), "\u001b[31m##[error]Process completed with exit code 1.\u001b[0m"]);
  assert.equal(p.tests.length, 1);
  assert.equal(p.tests[0].name, "migrates");
  assert.equal(p.tests[0].location, "/home/runner/work/r/r/test/x.test.ts:42:3");
  assert.match(p.tests[0].text, /src\/y\.ts:3/, "a '...' inside the error doesn't end the block");
  assert.deepEqual(p.errors, ["##[error]Process completed with exit code 1."]);
});

test("mentions: repository files a failure names, by their longest suffix in the tree", () => {
  assert.deepEqual(mentions("at /home/runner/work/r/r/src/x.ts:3 and D:\\a\\r\\r\\src\\y.ts, not node_modules/src/z.ts nor /tmp/q.ts", FILES), ["src/x.ts", "src/y.ts"]);
});

test("references: runtime imports and repository paths, never type-only imports", () => {
  const files = new Set([...FILES, "src/daemon/main.mjs", "test/helpers.ts"]);
  const t = `import type { T } from "../src/z.ts";\nimport { a } from "./helpers.ts";\nexport { b } from "../src/x.js";\nconst args = ["src/daemon/main.mjs"];\nawait import("../src/y.ts");`;
  assert.deepEqual(references("test/x.test.ts", t, files).sort(), ["src/daemon/main.mjs", "src/x.ts", "src/y.ts", "test/helpers.ts"]);
});

test("a test depends on what it reads as text: a path, path.join's pieces, a quoted name, a non-module's name anywhere (Tandem #4096's rule)", () => {
  const files = new Set(["src/app/shell.tsx", "src/app/other.tsx", "test/fixtures/day.json", "docs/a.md", "test/hui.test.ts", "src/index.ts"]);
  const t = `import fs from "node:fs";\nconst read = (p) => fs.readFileSync(p, "utf8");\nconst shell = read("src/app/shell.tsx");\nconst o = fs.readFileSync(path.join(ROOT, "src", "app", "other.tsx"));\nconst day = load(\"fixtures\" + "/day.json");\n// see docs/a.md; index.ts unquoted says too little\n`;
  assert.deepEqual(references("test/hui.test.ts", t, files).sort(), ["docs/a.md", "src/app/other.tsx", "src/app/shell.tsx", "test/fixtures/day.json"]);
  assert.deepEqual(textNamed(`x "shell.tsx"`, files), ["src/app/shell.tsx"], "a source's name counts in quotes");
  assert.deepEqual(textNamed("shell.tsx day.json", files), ["test/fixtures/day.json"], "a non-module's name counts anywhere, a source's doesn't");
  assert.deepEqual(references("src/app/x.ts", `const a = "shell.tsx";`, files), [], "only a test reads by name");
});

test("a test that scans a directory depends on every file added under it", async () => {
  const files = new Set([...FILES, "flows/agent/a.flow.ts", "test/flows.test.ts"]);
  const t = `const all = fs.readdirSync(path.join(ROOT, "flows", "agent"));`;
  assert.deepEqual(scannedDirs(t, new Set(["flows", "flows/agent", "src"])), ["flows/agent"]);
  assert.deepEqual(scannedDirs(`const s = "flows/agent";`, new Set(["flows/agent"])), [], "naming a directory without scanning it is not reading it");
  const dist = await distances(["test/flows.test.ts"], { read: async (p) => (p === "test/flows.test.ts" ? t : null), files });
  const commits = [{ sha: sha("m"), subject: "Edit (#21)", pr: 21, files: ["flows/agent/a.flow.ts"], added: [] }, { sha: sha("p"), subject: "Add (#20)", pr: 20, files: ["flows/agent/b.flow.ts"], added: ["flows/agent/b.flow.ts"] }];
  const c = culprit(commits, dist);
  assert.equal(c.pr, 20);
  assert.match(c.how, /added flows\/agent\/b\.flow\.ts under flows\/agent\/, which a test 1 reference from the failure scans/);
});

test("PRs tied at the closest file: the one whose change touches the names the failing assertion uses wins, not the newest", async () => {
  const test = `test("rail", () => {\n  assert.match(shell, /railBadge\\(e, \\{ activityNew: railActivityNew/, "Activity's number on the rail is Teams' badge");\n});`;
  const f = { file: "test/hui.test.ts", text: `  error: "Activity's number on the rail is Teams' badge"\n  code: 'ERR_ASSERTION'` };
  const ties = [{ pr: 4089, sha: sha("b"), file: "src/app/shell.tsx", how: "changed src/app/shell.tsx, 1 reference from the failure", distance: 1 }, { pr: 4081, sha: sha("c"), file: "src/app/shell.tsx", how: "changed src/app/shell.tsx, 1 reference from the failure", distance: 1 }];
  const diffs = { [sha("b")]: "+  useEffect(() => (listReady ? markListPaintedAfterFrame() : undefined), [listReady]);", [sha("c")]: "-          count: railBadge(e, { activityNew: railActivityNew, chats: chatCount })\n+          count: railBadge(e, { activityNew: countsHeld ? 0 : railActivityNew })" };
  const s = { read: async () => test, diff: async (x) => diffs[x] };
  const won = await evidence({ ...ties[0], ties }, f, { src: s, testSha: sha("n") });
  assert.equal(won.pr, 4081);
  assert.match(won.how, /of 2 pull requests that did, its change has 3 of the names the failing assertion uses/);
  assert.deepEqual([...codeNames("assert.match(shell, /railBadge/); const row_who = 1; plain words here")].sort(), ["railBadge", "row_who"]);
  assert.equal((await evidence({ ...ties[0], ties }, { ...f, text: "" }, { src: s, testSha: sha("n") })).pr, 4089, "no evidence: the newest still wins");
});

test("a test's graph doesn't follow another test file its sources name: a planner's list of tests isn't code the test runs", async () => {
  // Tandem, 2026-11-26: places-motion-window.test.ts -> its helper -> the WebKit planner -> the test planner, which names
  // native-auth.test.ts in a list -> that test names Windows' EngineHost.cs: a flake was blamed on a Windows change.
  const src = {
    "test/a.test.ts": 'import { h } from "./helpers/h.ts";',
    "test/helpers/h.ts": 'import { plan } from "../../scripts/plan.ts";',
    "scripts/plan.ts": 'export const SLOW = ["test/b.test.ts"];',
    "test/b.test.ts": 'const host = "app/Host.cs";',
    "app/Host.cs": "class Host {}",
  };
  const files = new Set(Object.keys(src));
  const dist = await distances(["test/a.test.ts"], { read: async (p) => src[p] ?? null, files });
  assert.deepEqual(Object.fromEntries(dist), { "test/a.test.ts": 0, "test/helpers/h.ts": 1, "scripts/plan.ts": 2 });
  assert.equal((await distances(["test/b.test.ts"], { read: async (p) => src[p] ?? null, files })).get("app/Host.cs"), 1, "a failing test's own references still count");
});

test("attribution: the PR closest to the failure is the culprit; type-only and unrelated changes are not", async () => {
  const dist = await distances(["test/x.test.ts"], { read: async (p) => SRC[p], files: FILES });
  assert.deepEqual(Object.fromEntries(dist), { "test/x.test.ts": 0, "src/x.ts": 1, "src/y.ts": 2 });
  assert.equal(culprit(COMMITS, dist).pr, 11);
  const tie = [{ sha: sha("m"), subject: "Also y (#14)", pr: 14, files: ["src/y.ts"] }, ...COMMITS];
  assert.equal(culprit(tie, dist).pr, 14, "a tie goes to the newest");
  assert.equal(culprit([{ sha: sha("q"), subject: "Only (#5)", pr: 5, files: ["docs/a.md"] }], dist).how, "the only pull request in the range");
  assert.equal(culprit(COMMITS.slice(0, 2), dist), null, "nothing reachable and more than one PR: unattributed");
});

test("analyse: a failure open past the walk is bisected among the older reds down to the green run, not left beyond the runs read", async () => {
  const g = run({ conclusion: "success", head_sha: sha("g") });
  const b = run({ head_sha: sha("b") });
  const u = run({ head_sha: sha("u") });
  const n = run({ head_sha: sha("n") });
  const logs = { [n.id]: TAP("x works", "test/x.test.ts"), [u.id]: TAP("x works", "test/x.test.ts"), [b.id]: TAP("x works", "test/x.test.ts") };
  const [v] = verdicts([n, u, b, g]);
  const r = await analyse("o/r", v, { a: fakeGitHub([n, u, b, g], logs), src: src(), maxWalk: 1 });
  const [x] = r.results;
  assert.equal(x.first.id, b.id, "it began at b, two runs past the walk");
  assert.equal(x.base.id, g.id);
  assert.equal(x.runs, 3);
  assert.equal(x.blame.pr, 11);
  // Began at u: b, older, passes it.
  const later = await analyse("o/r", v, { a: fakeGitHub([n, u, b, g], { ...logs, [b.id]: TAP("y works", "test/y.test.ts") }), src: src(), maxWalk: 1 });
  const y = later.results.find((z) => z.failure.key === x.failure.key);
  assert.equal(y.first.id, u.id);
  assert.equal(y.base.id, b.id);
  assert.equal(y.blame.pr, 12, "the only pull request between b and u");
  // Failing at the green run too: it began before the range, as before.
  const before = await analyse("o/r", verdicts([n, u, b, g])[0], { a: fakeGitHub([n, u, b, g], { ...logs, [g.id]: TAP("x works", "test/x.test.ts") }), src: src(), maxWalk: 1 });
  assert.equal(before.results[0].why, "where it began is beyond the runs read");
});

test("analyse: a red verdict covering a range of commits names the PR that broke it, and two red runs in a row confirm it", async () => {
  const g = run({ conclusion: "success", head_sha: sha("g") });
  const b = run({ head_sha: sha("b") });
  const n = run({ head_sha: sha("n") });
  const gh = fakeGitHub([n, b, g], { [n.id]: TAP("x works", "test/x.test.ts"), [b.id]: TAP("x works", "test/x.test.ts") });
  const [v] = verdicts([n, b, g]);
  const r = await analyse("o/r", v, { a: gh, src: src() });
  assert.equal(r.results.length, 1);
  const [x] = r.results;
  assert.equal(x.first.id, b.id);
  assert.equal(x.base.id, g.id);
  assert.equal(x.runs, 2);
  assert.equal(x.confirmed, true);
  assert.equal(x.blame.pr, 11);
  const only = await analyse("o/r", verdicts([n, g])[0], { a: fakeGitHub([n, g], { [n.id]: TAP("x works", "test/x.test.ts") }), src: src() });
  assert.equal(only.results[0].blame.pr, 11, "one red run over the whole range still finds #11");
  assert.equal(only.results[0].confirmed, false, "one run of attempt 1 is not confirmed: the rerun decides");
  const verify = (conclusion) => run({ event: "workflow_dispatch", head_branch: `auto-revert/verify-${"n".repeat(12)}`, head_sha: sha("n"), conclusion });
  const again = verify("failure");
  const reproduced = await analyse("o/r", verdicts([n, g])[0], { a: fakeGitHub([n, g], { [n.id]: TAP("x works", "test/x.test.ts"), [again.id]: TAP("x works", "test/x.test.ts") }, { dispatched: [again] }), src: src() });
  assert.equal(reproduced.results[0].confirmed, true, "it failed again in the verify run at the same commit");
  const passed = await analyse("o/r", verdicts([n, g])[0], { a: fakeGitHub([n, g], { [n.id]: TAP("x works", "test/x.test.ts") }, { dispatched: [verify("success")] }), src: src() });
  assert.equal(passed.results[0].flake, true, "it passed there: a flake");
  assert.equal(decide({ ...culprits(passed.results)[0] }, { minutes: 9, minRedMinutes: 0 }).action, "flake");
});

test("analyse: a failure that began in the newer run is blamed on the commits after the older red run only", async () => {
  const g = run({ conclusion: "success", head_sha: sha("g") });
  const b = run({ head_sha: sha("b") });
  const n = run({ head_sha: sha("n") });
  const logs = { [b.id]: TAP("x works", "test/x.test.ts"), [n.id]: [...TAP("x works", "test/x.test.ts"), ...TAP("readme", "README.md")] };
  const reads = async (_, p) => (p === "test/x.test.ts" ? `${SRC[p]}readFileSync("README.md");\n` : SRC[p] ?? null);
  const r = await analyse("o/r", verdicts([n, b, g])[0], { a: fakeGitHub([n, b, g], logs), src: src({ read: reads }) });
  const readme = r.results.find((x) => x.failure.test === "readme");
  assert.equal(readme.first.id, n.id);
  assert.equal(readme.base.id, b.id);
  assert.equal(readme.blame.pr, 13);
  assert.deepEqual(culprits(r.results).map((c) => c.pr), [13, 11], "two breaks in one range: both culprits, reverted in one cycle");
});

test("analyse: a list judge's red (Tandem's WebKit burst) is a failure per case, each traced to the merge that began it", async () => {
  const judged = (cs) => cs.map(([c, why]) => `2026-11-25T10:33:20.1Z ##[error]webkit failed test/x.test.ts:${c}, which test/webkit-known-failing.json doesn't list: ${why}`);
  const p = await parseLog([...judged([["x works", "Expected values to be strictly equal"]]), "##[error]webkit failed test/x.test.ts, which test/webkit-known-failing.json doesn't list: 2 subtests failed", "##[error]Process completed with exit code 1."]);
  assert.deepEqual(p.tests.map((t) => [t.name, t.location]), [["x works", "test/x.test.ts"], ["test/x.test.ts", "test/x.test.ts"]], "a case, and a file listed whole");
  const g = run({ conclusion: "success", head_sha: sha("g") });
  const b = run({ head_sha: sha("b") });
  const n = run({ head_sha: sha("n") });
  // The burst stayed red from b on one case; n's run fails a new one as well. Keyed by the judge's step, both were one failure.
  const logs = { [b.id]: judged([["x works", "Expected values to be strictly equal"]]), [n.id]: judged([["x works", "Expected values to be strictly equal"], ["readme", "see README.md"]]) };
  const reads = async (_, p) => (p === "test/x.test.ts" ? `${SRC[p]}readFileSync("README.md");\n` : SRC[p] ?? null);
  const r = await analyse("o/r", verdicts([n, b, g])[0], { a: fakeGitHub([n, b, g], logs), src: src({ read: reads }) });
  const readme = r.results.find((x) => x.failure.test === "readme");
  assert.equal(readme.first.id, n.id);
  assert.equal(readme.base.id, b.id);
  assert.equal(readme.blame.pr, 13);
  assert.deepEqual(culprits(r.results).map((c) => c.pr), [13, 11], "each case's own break, both reverted in one cycle");
});

test("analyse: a cached parse from an older parseLog is read again, so a burst red before #482 shows the cases it failed", async () => {
  const judged = (c) => [`##[error]webkit failed test/x.test.ts:${c}, which test/webkit-known-failing.json doesn't list: see README.md`];
  const g = run({ conclusion: "success", head_sha: sha("g") });
  const b = run({ head_sha: sha("b") });
  const n = run({ head_sha: sha("n") });
  // b's job was cached by the old parser: no tests. Read as such, the case began at n and #13 took the blame.
  const stale = { jobs: { [b.id * 10]: { tests: [], errors: ["##[error]Process completed with exit code 1."] } } };
  const r = await analyse("o/r", verdicts([n, b, g])[0], { a: fakeGitHub([n, b, g], { [b.id]: judged("readme"), [n.id]: judged("readme") }), src: src(), cache: stale });
  const [x] = r.results;
  assert.equal(x.first.id, b.id, "the stale entry is parsed again: the case failed at b already");
  assert.equal(stale.jobs[b.id * 10].v, PARSE_VERSION, "and cached again at this version");
});

test("cache: a completed run's jobs and a failed job's annotations are read once, and again only for an unfinished run", async () => {
  const jobsOf = (id, status) => [{ id: id * 10, name: "build", status, conclusion: status === "completed" ? "failure" : null, runner_id: 1, steps: [], html_url: "x" }];
  const cache = {};
  const done = run({ head_sha: sha("b") });
  const going = run({ status: "in_progress", conclusion: null, head_sha: sha("n") });
  const gh = () => fakeGitHub([going, done], {}, { jobsOf: { [done.id]: jobsOf(done.id, "completed"), [going.id]: jobsOf(going.id, "in_progress") } });
  const reads = (a, re) => a.calls.filter(([k, p]) => k === "get" && re.test(p)).length;
  const first = gh();
  const [a] = [first];
  for (const r of [done, going]) await runFailures("o/r", r, { a, files: new Set(), cache });
  const second = gh();
  for (const r of [done, going]) await runFailures("o/r", r, { a: second, files: new Set(), cache });
  assert.equal(reads(first, /\/jobs\?/), 2);
  assert.equal(reads(first, /annotations/), 1, "only the finished job has annotations to read");
  assert.equal(reads(second, /\/jobs\?/), 0, "neither run changed since: the unfinished run's jobs are read again only when its updated_at moves");
  assert.equal(reads(second, /annotations/), 0);
  assert.equal(cache.runJobs[`${done.id}/1/1`][0].html_url, undefined);
  assert.equal(await runJobs((p) => second.get(p), cache, "o/r", done).then((j) => j.length), 1);
});

test("cache: a run still going keeps its jobs list until the run's updated_at moves", async () => {
  const going = run({ status: "in_progress", conclusion: null, head_sha: sha("n"), updated_at: "2026-11-29T00:00:00Z" });
  const jobs = [{ id: going.id * 10, name: "build", status: "in_progress", conclusion: null, runner_id: 1, steps: [] }];
  const cache = {};
  const reads = () => { let n = 0; const a = fakeGitHub([going], {}, { jobsOf: { [going.id]: jobs } }); return { a, n: () => a.calls.filter(([k, p]) => k === "get" && /\/jobs\?/.test(p)).length }; };
  const one = reads();
  await runJobs((p) => one.a.get(p), cache, "o/r", going);
  const two = reads();
  assert.equal((await runJobs((p) => two.a.get(p), cache, "o/r", going)).length, 1);
  assert.equal(two.n(), 0, "nothing new since the last tick: no read");
  const three = reads();
  await runJobs((p) => three.a.get(p), cache, "o/r", { ...going, updated_at: "2026-11-29T00:01:00Z" });
  assert.equal(three.n(), 1, "the run changed: read again");
});

// GitHub's GraphQL for runs' jobs: byRun[run node id] is its check runs, each { id, databaseId, name, status, conclusion,
// steps, annotations } as GraphQL names them. Any REST read throws, so a test sees none was made.
function fakeChecks(byRun) {
  const calls = [];
  const all = Object.values(byRun).flat();
  const page = (list, after) => {
    const from = Number(after ?? 0);
    return { pageInfo: { hasNextPage: from + 100 < list.length, endCursor: String(from + 100) }, nodes: list.slice(from, from + 100).map(({ steps, annotations, ...c }) => c) };
  };
  return {
    calls,
    get: async (p) => {
      calls.push(`REST ${p}`);
      throw new Error(`REST ${p}`);
    },
    query: async (q, v) => {
      if (q.includes("... on CheckRun")) {
        calls.push(`detail ${v.ids.length}${v.notes ? " with notes" : ""}`);
        return { nodes: v.ids.map((id) => all.find((c) => c.id === id)).map((c) => c && { id: c.id, steps: { nodes: c.steps ?? [] }, ...(v.notes ? { annotations: { nodes: c.annotations ?? [] } } : {}) }) };
      }
      // The next pages, one alias a run: r0: node(id: "...") { ... after: "..." }.
      const more = [...q.matchAll(/r(\d+): node\(id: ("[^"]*")\).*?after: ("[^"]*")/g)];
      if (more.length) {
        calls.push(`more ${more.length}`);
        return Object.fromEntries(more.map(([, k, id, after]) => [`r${k}`, { checkSuite: { checkRuns: page(byRun[JSON.parse(id)], JSON.parse(after)) } }]));
      }
      calls.push(`jobs ${v.ids.length}`);
      return { nodes: v.ids.map((id) => byRun[id] && { id, checkSuite: { checkRuns: page(byRun[id]) } }) };
    },
  };
}
const graphCheck = (n, over = {}) => ({ id: `CR_${n}`, databaseId: n, name: `npm test (ubuntu-latest, ${n % 100}/9)`, status: "COMPLETED", conclusion: "SUCCESS", startedAt: at(20), completedAt: at(10), ...over });

test("jobs: a run's jobs are its check runs, read with GraphQL, runs a query at a time, steps and annotations only for the red ones", async () => {
  const green = run({ conclusion: "success", node_id: "WFR_3" });
  const older = run({ status: "in_progress", conclusion: null, node_id: "WFR_2", updated_at: at(1) });
  const going = run({ status: "in_progress", conclusion: null, node_id: "WFR_1", updated_at: at(1) });
  const a = fakeChecks({
    WFR_1: [graphCheck(1, { conclusion: "FAILURE", steps: [{ name: "npm test", number: 4, status: "COMPLETED", conclusion: "FAILURE" }], annotations: [{ annotationLevel: "FAILURE", title: "", message: "exit code 1", path: ".github" }] }), graphCheck(2, { status: "IN_PROGRESS", conclusion: null, completedAt: null })],
    WFR_2: [graphCheck(3, { conclusion: "SKIPPED" })],
  });
  const cache = {};
  Object.defineProperty(cache, "live", { value: new Map() });
  await markPartial("o/r", [going, older, green], a, null, cache);
  assert.deepEqual(a.calls, ["jobs 2", "detail 1 with notes"], "one query for both running runs' jobs, one for the red job's steps and annotations, no REST");
  assert.equal(going.partial, true);
  assert.deepEqual([...going.pending], ["npm test (ubuntu-latest)"]);
  assert.deepEqual(going.jobs[0], { id: 1, check_id: "CR_1", name: "npm test (ubuntu-latest, 1/9)", status: "completed", conclusion: "failure", started_at: at(20), completed_at: at(10), steps: [{ name: "npm test", number: 4, status: "completed", conclusion: "failure", started_at: null, completed_at: null }], annotations: [{ annotation_level: "failure", title: "", message: "exit code 1", path: ".github" }] }, "REST's shape: the check run's databaseId is the job's id");
  assert.equal(going.jobs[1].steps, undefined, "a job that isn't red is read without its steps");
  assert.equal(older.partial, false);
  // A run of 150 jobs: a second page of its check runs, and REST's two pages kept, so allJobs reads it whole without a call.
  const big = run({ status: "in_progress", conclusion: null, node_id: "WFR_4", updated_at: at(1) });
  const many = fakeChecks({ WFR_4: Array.from({ length: 150 }, (_, i) => graphCheck(1000 + i)) });
  assert.equal((await runJobs(many, cache, "o/r", big)).length, 100);
  assert.deepEqual(many.calls, ["jobs 1", "more 1"]);
  assert.equal((await markPartial("o/r", [big], many, null, cache))[0].jobs.length, 150);
  assert.deepEqual(many.calls, ["jobs 1", "more 1"], "both pages kept");
  // A token GraphQL refuses (one that can't read Checks): REST reads the jobs, as before.
  const refused = { ...fakeGitHub([], {}, { jobsOf: { [big.id]: [{ id: 7, name: "build", status: "completed", conclusion: "success", steps: [] }] } }), query: async () => { throw new Error("Resource not accessible by integration"); } };
  assert.deepEqual((await runJobs(refused, null, "o/r", big)).map((j) => j.id), [7]);
  assert.equal(refused.calls.filter(([k, p]) => k === "get" && /\/jobs\?/.test(p)).length, 1);
  // A finished run of exactly 100 jobs keeps its empty second page too, so the next tick reads nothing.
  const hundred = run({ conclusion: "success", node_id: "WFR_7" });
  const exact = fakeChecks({ WFR_7: Array.from({ length: 100 }, (_, i) => graphCheck(2000 + i)) });
  assert.equal((await markPartial("o/r", [hundred], exact, null, cache), (await runJobs(exact, cache, "o/r", hundred)).length), 100);
  const nextTick = JSON.parse(JSON.stringify(cache));
  Object.defineProperty(nextTick, "live", { value: new Map() });
  for (const page of [1, 2]) await runJobs(exact, nextTick, "o/r", hundred, { page });
  assert.deepEqual(exact.calls, ["jobs 1"], "both pages kept across ticks");
  // A run whose second page GraphQL doesn't answer is never kept cut short: REST reads it.
  const cut = run({ conclusion: "success", node_id: "WFR_8" });
  const stops = fakeChecks({ WFR_8: Array.from({ length: 150 }, (_, i) => graphCheck(3000 + i)) });
  const query = stops.query;
  stops.query = async (q, v) => (q.includes("after:") ? (stops.calls.push("more"), { r0: null }) : query(q, v));
  await assert.rejects(runJobs(stops, cache, "o/r", cut), /REST \/repos\/o\/r\/actions\/runs\/\d+\/jobs\?filter=latest/);
  assert.equal(cache.runJobs?.[`${cut.id}/1/1`], undefined);
  // Three runs of 150 jobs: their second pages in one query, not one a run (2026-12-04: 678 GraphQL reads in a judging run).
  const three = ["WFR_10", "WFR_11", "WFR_12"].map((node_id) => run({ status: "in_progress", conclusion: null, node_id, updated_at: at(1) }));
  const wide = fakeChecks(Object.fromEntries(three.map((r, k) => [r.node_id, Array.from({ length: 150 }, (_, i) => graphCheck(5000 + k * 1000 + i))])));
  await markPartial("o/r", three, wide, null, cache);
  assert.deepEqual(wide.calls, ["jobs 3", "more 3"]);
  assert.deepEqual(three.map((r) => r.jobs.length), [150, 150, 150]);
  // A batch GitHub's gateway gives up on (HTTP 502) is read again in halves, not by REST.
  const four = ["WFR_20", "WFR_21", "WFR_22", "WFR_23"].map((node_id) => run({ status: "in_progress", conclusion: null, node_id, updated_at: at(1) }));
  const flaky = fakeChecks(Object.fromEntries(four.map((r, k) => [r.node_id, [graphCheck(9000 + k)]])));
  const answer = flaky.query;
  flaky.query = async (q, v) => {
    if (v?.ids?.length > 2) {
      flaky.calls.push(`502 ${v.ids.length}`);
      throw new Error("QUERY /graphql: gh: HTTP 502");
    }
    return answer(q, v);
  };
  await markPartial("o/r", four, flaky, null, cache);
  assert.deepEqual(flaky.calls, ["502 4", "jobs 2", "jobs 2"]);
  assert.ok(four.every((r) => r.jobs.length === 1));
  // An earlier attempt has no GraphQL read of its own (LATEST check runs are the newest attempt's): REST, as before.
  await assert.rejects(runJobs(a, cache, "o/r", { ...green, run_attempt: 2 }, { attempt: 1 }), /REST \/repos\/o\/r\/actions\/runs\/\d+\/attempts\/1\/jobs/);
});

test("graphqlData: GraphQL's rate limit (HTTP 200, RATE_LIMITED) waits for the reset once, then stops the tick; a read keeps its data beside other errors", async () => {
  const limited = { data: null, errors: [{ type: "RATE_LIMITED", message: "API rate limit already exceeded for installation ID 1." }] };
  const answers = (...xs) => { const left = [...xs]; return async () => left.shift(); };
  const waits = [];
  assert.deepEqual(await graphqlData(answers(limited, { data: { ok: 1 } }), { retry: async (e) => (waits.push(e.message), true) }), { ok: 1 });
  assert.equal(waits.length, 1);
  assert.ok(isRateLimit({ message: waits[0] }), "untilReset sees a rate limit");
  await assert.rejects(graphqlData(answers(limited, limited), { retry: async () => true }), (e) => isRateLimit(e), "tried once more only");
  await assert.rejects(graphqlData(answers(limited), { partial: true, retry: async () => false }), (e) => isRateLimit(e), "a reset past the deadline: the tick stops (rerun_at)");
  const gone = { data: { nodes: [null] }, errors: [{ type: "NOT_FOUND", message: "Could not resolve to a node" }] };
  assert.deepEqual(await graphqlData(answers(gone), { partial: true, retry: async () => true }), { nodes: [null] });
  await assert.rejects(graphqlData(answers(gone), { retry: async () => true }), /Could not resolve/, "a mutation's error throws");
});

test("jobs: a red job read with GraphQL is judged from its own annotations, and a passing job's steps are read when a job's failure needs them", async () => {
  const red = run({ node_id: "WFR_5" });
  const a = fakeChecks({ WFR_5: [graphCheck(5, { name: "build", conclusion: "FAILURE", steps: [{ name: "Build", number: 3, status: "COMPLETED", conclusion: "FAILURE" }], annotations: [{ annotationLevel: "FAILURE", title: "infra", message: "the runner lost its connection" }] })] });
  a.lines = async function* () { yield "2026-12-04T10:00:00Z ##[error]Process completed with exit code 1."; };
  const got = await runFailures("o/r", red, { a, files: new Set(), cache: null });
  assert.match(got.infra ?? got.dropped?.join(" ") ?? "", /the runner lost its connection/, "its annotation says infrastructure");
  assert.ok(!a.calls.some((c) => c.startsWith("REST")), "no REST annotations read");
  const later = run({ conclusion: "success", node_id: "WFR_6", head_sha: sha("n") });
  const b = fakeChecks({ WFR_6: [graphCheck(6, { name: "build", steps: [{ name: "Build", number: 3, status: "COMPLETED", conclusion: "SUCCESS" }] })] });
  assert.equal((await laterPass("o/r", [later, red], red, { job: "build", step: "Build", key: "job build :: Build" }, { a: b })), later);
  assert.deepEqual(b.calls, ["jobs 1", "detail 1"], "the passing job's steps, read since its step is what passed");
});

test("analyse: a PR already reverted while the failure stayed is not blamed again; the next closest is", async () => {
  const g = run({ conclusion: "success", head_sha: sha("g") });
  const b = run({ head_sha: sha("b") });
  const n = run({ head_sha: sha("n") });
  const logs = { [b.id]: TAP("x works", "test/x.test.ts"), [n.id]: TAP("x works", "test/x.test.ts") };
  const s = src({
    commits: async (base, head) => {
      if (base === sha("b")) return [{ sha: sha("r"), subject: 'Revert "Breaks y (#11)" (#11) (#20)', pr: 20, files: ["src/y.ts"] }];
      return [...COMMITS.slice(2), { sha: sha("o"), subject: "Also x (#10)", pr: 10, files: ["src/x.ts"] }];
    },
  });
  const r = await analyse("o/r", verdicts([n, b, g])[0], { a: fakeGitHub([n, b, g], logs), src: s });
  assert.equal(r.results[0].blame.pr, 10);
  assert.equal(revertOf('Revert "First run (#3877)" (#3969) (#4050)'), 3969);
  assert.equal(revertOf("Fix the build (#4050)"), null);
});

test("a failing test file is blamed only on a PR that changes its own import graph, not a file its failure merely names (Tandem #6797)", async () => {
  const files = new Set([...FILES, "test/helpers/reply-box.ts", "test/other-window.test.ts"]);
  const g = run({ conclusion: "success", head_sha: sha("g") });
  const n = run({ head_sha: sha("n") });
  const gh = () => fakeGitHub([n, g], { [n.id]: TAP("x works", "test/x.test.ts", "see test/helpers/reply-box.ts:9") });
  const named = { sha: sha("n"), subject: "Reply box (#6797)", pr: 6797, files: ["test/helpers/reply-box.ts", "test/other-window.test.ts"] };
  const only = async (commits) => (await analyse("o/r", verdicts([n, g])[0], { a: gh(), src: src({ files: async () => files, commits: async () => commits }) })).results[0];
  const one = await only([named]);
  assert.equal(one.blame, null, "the range's one PR changed only a file the test doesn't import");
  assert.match(one.why, /#6797 changed test\/helpers\/reply-box\.ts, which test\/x\.test\.ts does not import or read \(its import graph is 3 files\), so it is cleared/);
  const two = await only([named, { sha: sha("b"), subject: "Breaks y (#11)", pr: 11, files: ["src/y.ts"] }]);
  assert.equal(two.blame.pr, 11, "a PR inside the graph is still blamed, and the one outside is passed over");
  const self = await only([named, { sha: sha("b"), subject: "Edits the test (#12)", pr: 12, files: ["test/x.test.ts"] }]);
  assert.equal(self.blame.pr, 12);
});

test("a file the failure's message names by its bare name names the pull request that changed it, before any import is followed", async () => {
  // test/workflow-checkout.test.ts reads the fail-fast action's file and scans the workflows. Of 7 pull requests in the
  // range, #34 changed .github/workflows/windows-tray.yml, the file its message names; #35 changed the action, 1 reference away.
  const files = new Set([...FILES, "test/workflow-checkout.test.ts", ".github/workflows/windows-tray.yml", ".github/workflows/ci.yml", ".github/actions/pr-fail-fast/action.yml", "docs/ci/windows-tray.yml"]);
  const reads = { ...SRC, "test/workflow-checkout.test.ts": `const action = read(".github/actions/pr-fail-fast/action.yml");\nfor (const wf of fs.readdirSync(".github/workflows")) test(wf, () => {});\n` };
  const range = [
    { sha: sha("7"), parent: sha("6"), subject: "Docs (#37)", pr: 37, files: ["README.md"] },
    { sha: sha("6"), parent: sha("5"), subject: "Types (#36)", pr: 36, files: ["src/z.ts"] },
    { sha: sha("5"), parent: sha("4"), subject: "Fail fast (#35)", pr: 35, files: [".github/actions/pr-fail-fast/action.yml"] },
    { sha: sha("4"), parent: sha("3"), subject: "Tray build (#34)", pr: 34, files: [".github/workflows/windows-tray.yml"] },
    { sha: sha("3"), parent: sha("2"), subject: "Ci (#33)", pr: 33, files: [".github/workflows/ci.yml"] },
    { sha: sha("2"), parent: sha("1"), subject: "Readme (#32)", pr: 32, files: ["README.md"] },
    { sha: sha("1"), parent: sha("g"), subject: "Other (#31)", pr: 31, files: ["src/x.ts"] },
  ];
  const g = run({ conclusion: "success", head_sha: sha("g") });
  const n = run({ head_sha: sha("7") });
  const fail = [
    "# Subtest: windows-tray.yml",
    "not ok 12 - windows-tray.yml",
    "  ---",
    "  duration_ms: 1.2",
    "  location: '/home/runner/work/r/r/test/workflow-checkout.test.ts:2:39'",
    "  failureType: 'testCodeFailure'",
    "  error: 'windows-tray.yml: no action is downloaded from this repository'",
    "  code: 'ERR_ASSERTION'",
    "  stack: |-",
    "    TestContext.<anonymous> (file:///home/runner/work/r/r/test/workflow-checkout.test.ts:2:39)",
    "  ...",
  ];
  const blame = async (commits) => (await analyse("o/r", verdicts([n, g])[0], { a: fakeGitHub([n, g], { [n.id]: fail }), src: src({ files: async () => files, read: async (_, p) => reads[p] ?? null, commits: async () => commits }) })).results[0].blame;
  const one = await blame(range);
  assert.equal(one.pr, 34, `${one.pr}: ${one.how}`);
  assert.equal(one.how, "changed .github/workflows/windows-tray.yml, which the failure's message names");
  assert.deepEqual(one.ties.map((t) => t.pr), [34]);
  // Two pull requests changed a windows-tray.yml: both are suspects, so a repository that reverts only one named alone opens an issue.
  const two = await blame([{ sha: sha("8"), parent: sha("7"), subject: "Tray docs (#38)", pr: 38, files: ["docs/ci/windows-tray.yml"] }, ...range]);
  assert.deepEqual(two.ties.map((t) => t.pr), [38, 34]);
  const c = { pr: two.pr, sha: two.sha, confirmed: true, failures: [{ failure: {}, prs: 8, blame: two }] };
  assert.equal(decide(c, { minutes: 0, minRedMinutes: 0, namedOnly: true }).action, "issue");
  // A fix to the named file on main since settles it.
  const fixed = { pr: 34, sha: sha("4"), confirmed: true, failures: [{ failure: { job: "npm test", roots: ["test/workflow-checkout.test.ts"] }, prs: 7, blame: one }] };
  assert.match(decide(fixed, { minutes: 0, minRedMinutes: 0, changedLater: [{ sha: sha("9"), pr: 39, files: [".github/workflows/windows-tray.yml"] }] }).reason, /#39 .* changed \.github\/workflows\/windows-tray\.yml on main since/);
  // A name with a directory is a path: its end, or the checkout's path before it. Never a temp or package path, or a file:line.
  const index = [{ sha: sha("2"), pr: 2, files: ["src/other/index.ts"] }, { sha: sha("1"), pr: 1, files: ["src/app/index.ts", ".vscode/settings.json", "lib/index.ts"] }];
  for (const said of ["src/app/index.ts does not export foo", "app/index.ts does not export foo", "/home/runner/work/r/r/src/app/index.ts does not export foo"]) assert.deepEqual(messageNamed(index, said).ties.map((t) => t.pr), [1], said);
  assert.deepEqual(messageNamed(index, "index.ts does not export foo").ties.map((t) => t.pr), [2, 1], "a bare name: every pull request that changed one");
  for (const said of ['ENOENT: no such file or directory, open "/tmp/t-1/settings.json"', "node_modules/ws/lib/index.ts is stale", "at run (src/app/index.ts:9:3)"]) assert.equal(messageNamed(index, said), null, said);
});

test("an infrastructure-only red is no verdict: the run before it decides", async () => {
  const infra = [job({ steps: [] }), job({ log: "getaddrinfo ENOTFOUND registry.npmjs.org" }), job({ log: "The runner has received a shutdown signal." }), job({ conclusion: "cancelled" }), job({ steps: [{ name: "Run actions/checkout@v7", conclusion: "failure" }] }), job({ unreadable: true }), job({ infra: "pool down" })];
  for (const j of infra) assert.equal(classifyFailure({ conclusion: "failure" }, [j]).infra, true, JSON.stringify(j));
  assert.equal(classifyFailure({ conclusion: "failure" }, [job()]).infra, false);
  const g = run({ conclusion: "success", head_sha: sha("g") });
  const n = run({ head_sha: sha("n") });
  const gh = fakeGitHub([n, g], { [n.id]: ["2026-11-19T23:13:09.1Z ##[error]getaddrinfo ENOTFOUND registry.npmjs.org"] });
  const r = await analyse("o/r", verdicts([n, g])[0], { a: gh, src: src() });
  assert.match(r.infra, /ENOTFOUND/);
});
test("a job that fails with no failing test starts from the files its failing step runs, in the workflow at that commit", async () => {
  const yml = `jobs:\n  native:\n    steps:\n      - name: Build\n        run: make\n      - name: The window covers nothing\n        run: node test/x.test.ts --app "$RUNNER_TEMP/a"\n      - name: Upload\n        uses: actions/upload-artifact@v7\n        with:\n          path: src/z.ts\n`;
  assert.match(stepBlock(yml, "The window covers nothing"), /node test\/x\.test\.ts/);
  assert.doesNotMatch(stepBlock(yml, "The window covers nothing"), /src\/z\.ts/, "the step ends where the next begins");
  assert.match(stepBlock("      - run: npm run check -- --strict\n", "Run npm run check -- --strict"), /npm run check/);
  const g = run({ conclusion: "success", head_sha: sha("g") });
  const n = run({ head_sha: sha("n"), run_attempt: 2 });
  const gh = fakeGitHub([n, g], { [n.id]: ["2026-11-19T23:13:09.1Z ##[error]Process completed with exit code 1."] });
  const jobsGet = gh.get;
  gh.get = async (p) => (p.includes(`/runs/${n.id}/jobs?`) ? { jobs: [{ id: n.id * 10, name: "native", status: "completed", conclusion: "failure", runner_id: 1, steps: [{ name: "The window covers nothing", conclusion: "failure" }] }] } : jobsGet(p));
  const r = await analyse("o/r", verdicts([n, g])[0], { a: gh, src: src({ read: async (_, p) => (p === ".github/workflows/ci.yml" ? yml : SRC[p] ?? null) }) });
  assert.deepEqual(r.results[0].failure.roots, ["test/x.test.ts"]);
  assert.equal(r.results[0].blame.pr, 11);
});

// Gatefold, 2026-12-03, replayed: main run 47209166097 failed its unit tests on a Swift test that #974, the range's one pull
// request, had added. The job's log names no test file ("Expectation failed: await mousedown(...) == (text withheld)"), but
// its check run's annotation does, at failure level: GatefoldTests/RecoveredWordTests.swift line 62. The failure's roots
// were only what its step runs (scripts/ci-within.py), and it was left "unattributed: no pull request in the range touches
// what it reaches".
test("a failing job's failure annotation names a repository file: a pull request that added or changed it is the culprit", async () => {
  const files = new Set([".github/workflows/app.yml", "scripts/ci-within.py", "GatefoldTests/RecoveredWordTests.swift", "Gatefold/Reader/ReaderJS.swift", "Gatefold/Reader/RecoveredPress.swift"]);
  const app = 'on: push\njobs:\n  unit:\n    name: Unit tests (iPhone Duo)\n    runs-on: macos-latest\n    steps:\n      - name: Unit tests\n        id: tests\n        run: |\n          set -o pipefail\n          python3 -I scripts/ci-within.py --until "$STEP_UNTIL" -- xcodebuild test-without-building -only-testing:GatefoldTests 2>&1 | tee "$RUNNER_TEMP/unit.log" | tail -200\n';
  const log = [
    "2026-12-03T22:53:13.9949100Z \tRecoveredWordTests.thePresssOwnClickLeavesItsWordSelected()",
    "2026-12-03T22:53:14.0000000Z ✘ Test run with 599 tests in 90 suites failed after 715.911 seconds with 1 issue.",
    "2026-12-03T22:53:14.1000000Z ##[error]Process completed with exit code 65.",
    "2026-12-03T22:53:19.6985680Z ##[error]Expectation failed: await mousedown(web, 40 + 12, 24 - 12) == (text withheld)",
  ];
  const notes = [
    { path: ".github", start_line: 5, annotation_level: "warning", message: "Node.js 20 is deprecated." },
    { path: "GatefoldTests/RecoveredWordTests.swift", start_line: 62, annotation_level: "failure", message: "Expectation failed: await mousedown(web, 40 + 12, 24 - 12) == (text withheld)" },
    { path: ".github", start_line: 216, annotation_level: "failure", message: "Process completed with exit code 65." },
  ];
  // Gatefold's main lands a pull request as a merge commit ("Merge pull request #974 from ..."), as git log reads it.
  const pr974 = parseLog1e(`\x1e${sha("b")}\x1f${sha("g")} ${sha("p")}\x1f2026-12-03T21:32:39Z\x1fMerge pull request #974 from ourostack/fix/dropped-long-press-recovers\n\nM\tGatefold/Reader/ReaderJS.swift\nA\tGatefold/Reader/RecoveredPress.swift\nA\tGatefoldTests/RecoveredWordTests.swift\n`)[0];
  const replay = async (commits, at = notes) => {
    const g = run({ conclusion: "success", head_sha: sha("g"), path: ".github/workflows/app.yml" });
    const b = run({ head_sha: sha("b"), path: ".github/workflows/app.yml" });
    const jobsOf = { [b.id]: [{ id: b.id * 10, name: "Unit tests (iPhone Duo)", status: "completed", conclusion: "failure", runner_id: 1, steps: [{ name: "Unit tests", conclusion: "failure" }] }] };
    const read = async (_, p) => (p === ".github/workflows/app.yml" ? app : null);
    const a = fakeGitHub([b, g], { [b.id]: log }, { jobsOf, annotations: { [b.id * 10]: at } });
    return (await analyse("o/r", verdicts([b, g])[0], { a, src: src({ files: async () => files, read, commits: async () => commits }) })).results[0];
  };
  const r = await replay([pr974]);
  assert.deepEqual([...r.failure.roots].sort(), ["GatefoldTests/RecoveredWordTests.swift", "scripts/ci-within.py"], "the annotated test file, beside what the step runs; never .github or a warning's path");
  assert.equal(r.blame?.pr, 974, `blamed: ${r.why}`);
  assert.equal(r.blame.distance, 0);
  assert.match(r.why, /changed GatefoldTests\/RecoveredWordTests\.swift/);
  assert.equal(r.touched, true, "its pull request changed the failing test itself");
  const none = await replay([{ sha: sha("b"), subject: "Unrelated (#12)", pr: 12, files: ["src/z.ts"] }, { sha: sha("c"), subject: "Also unrelated (#11)", pr: 11, files: ["src/y.ts"] }]);
  assert.equal(none.blame, null, "a range that changed neither the test nor what its step runs blames no one");
  assert.equal(none.why, "no pull request in the range touches what it reaches");
});

// Tandem, 2026-11-26, replayed: the release's engine build is a job of a reusable workflow ci.yml calls ("stage / build-and-sign"),
// and it failed on every run from the merge that added a gh shim's action before its steps, with a line that names no file.
test("a job's failing step that nothing explains is blamed on the setup its earlier steps ran, read from its reusable workflow", async () => {
  const files = new Set([...FILES, ".github/workflows/ci.yml", ".github/workflows/release-stage.yml", ".github/actions/api-count/action.yml", ".github/actions/api-count/gh", ".github/actions/gh-retry/gh", ".github/actions/sign/action.yml", "engine/crates/tandem/src/main.rs", "engine/crates/tandem/tests/mock_serve.rs", "release/engine.ts"]);
  const ci = "on: push\njobs:\n  plan:\n    runs-on: ubuntu-latest\n    steps:\n      - run: node release/plan.ts\n  stage:\n    needs: plan\n    uses: ./.github/workflows/release-stage.yml\n";
  const stage = (cmd) => `on: workflow_call\njobs:\n  build-and-sign:\n    runs-on: macos-latest\n    steps:\n      - uses: actions/checkout@v7\n      - uses: ./.github/actions/api-count\n        continue-on-error: true\n      - uses: "./.github/actions/gh-retry" # quoted\n      - name: Build the Mac engine on an exact cache miss\n        run: ${cmd}\n      - name: Sign\n        uses: ./.github/actions/sign\n`;
  const log = [
    "2026-11-26T18:33:30.1Z error: could not compile `tandem` (bin \"tandem\")",
    "2026-11-26T18:33:30.2Z   could not execute process `rustc --crate-name tandem --edition=2021 crates/tandem/src/main.rs --error-format=json` (never executed)",
    "2026-11-26T18:33:30.3Z   Resource temporarily unavailable (os error 35)",
    "2026-11-26T18:33:30.4Z ##[error]Process completed with exit code 101.",
  ];
  const shim = { sha: sha("b"), subject: "ci: count each step's GitHub API calls (#6981)", pr: 6981, files: [".github/actions/api-count/action.yml", ".github/actions/api-count/gh", ".github/workflows/ci.yml", ".github/workflows/release-stage.yml"] };
  const range = [
    { sha: sha("n"), subject: "The draft guard's test times one request (#7137)", pr: 7137, files: ["engine/crates/tandem/tests/mock_serve.rs", "release/engine.ts"] },
    { sha: sha("u"), subject: "Unrelated (#7139)", pr: 7139, files: ["src/z.ts"] },
    shim,
  ];
  const replay = async (cmd, commits = range) => {
    const g = run({ conclusion: "success", head_sha: sha("g") });
    const b = run({ head_sha: sha("b") });
    const n = run({ head_sha: sha("n") });
    const jobsOf = Object.fromEntries([b, n].map((r) => [r.id, [{ id: r.id * 10, name: "stage / build-and-sign", status: "completed", conclusion: "failure", runner_id: 1, steps: [{ name: "Build the Mac engine on an exact cache miss", conclusion: "failure" }] }]]));
    const read = async (_, p) => ({ ".github/workflows/ci.yml": ci, ".github/workflows/release-stage.yml": stage(cmd) })[p] ?? SRC[p] ?? null;
    return (await analyse("o/r", verdicts([n, b, g])[0], { a: fakeGitHub([n, b, g], { [b.id]: log, [n.id]: log }, { jobsOf }), src: src({ files: async () => files, read, commits: async () => commits }) })).results[0];
  };
  const r = await replay("(cd engine && cargo build --release --locked -p tandem)");
  assert.deepEqual(r.failure.roots, [], "the failing line and the cargo step name no file of the tree");
  assert.deepEqual(r.failure.setup, [".github/actions/api-count/action.yml", ".github/actions/api-count/gh", ".github/actions/gh-retry/gh"], "the local actions run before it, not the one after");
  assert.equal(r.blame.pr, 6981);
  assert.equal(r.blame.distance, 0);
  assert.match(r.why, /changed \.github\/actions\/api-count\/action\.yml, the setup the job ran before its failing step/);
  assert.equal(r.confirmed, true, "red the same way on both runs");
  const [c] = culprits([r]);
  assert.equal(decide(c, { minutes: 30, minRedMinutes: 0, namedOnly: true }).action, "revert", "named alone among three pull requests: reverted, not an issue");
  assert.equal(r.touched, false, "the setup isn't what the failure names");
  assert.match(knownBefore(r, { pr: 6981, earlier: [{ run: run({ head_sha: sha("e") }), keys: new Set([r.failure.key]) }] }), /failed the same way on main before #6981/, "a failure main already had stays main's");
  const fixed = [{ sha: sha("f"), subject: "gh wrappers take the next gh on the PATH (#7194)", pr: 7194, files: [".github/actions/api-count/gh"] }];
  assert.equal(decide(c, { minutes: 30, minRedMinutes: 0, namedOnly: true, changedLater: fixed }).action, "skip", "a later change to the setup settles it");
  const script = await replay("node release/engine.ts");
  assert.equal(script.blame.pr, 7137, "a pull request that changed what the failing step runs is blamed before the setup");
  const none = await replay("(cd engine && cargo build --release --locked -p tandem)", range.slice(0, 2));
  assert.equal(none.blame, null, "no pull request changed the setup either");
  assert.equal(none.why, "its failure names no file and its step runs none");
});

// A consuming app, 2026-12-02, replayed: a test whose fixture's dates aged past the store's retention failed on every run from
// a promote-only merge on, and the `if: always()` gate over its test jobs failed with it. The gate's log printed its needs'
// outputs, a test-time table naming test files; one of them quotes a document the merge edited. The gate's red was blamed on
// the merge one reference away, so the merge was no longer blamed only as the range's one pull request, and it was reverted.
test("a gate that failed because a job it needs failed is no failure of its own, so a lone suspect stays lone", async () => {
  const files = new Set([".github/workflows/ci.yml", "test/open-draft.test.ts", "test/affected.test.ts", "test/failure-copy.test.ts", "test/promote.test.ts", "scripts/fixture.ts", "scripts/promote.ts", "docs/train.md"]);
  const ci = [
    "on: push", "jobs:",
    "  changes:", "    runs-on: ubuntu-latest", "    steps:", "      - run: node scripts/changes.ts",
    "  npm-test:", "    name: npm test (${{ matrix.os }}, ${{ matrix.shard }}/${{ matrix.of || strategy.job-total }})", "    needs: changes", "    steps:", "      - name: npm test, one shard of the files", "        run: npm test",
    "  npm-test-windows:", "    name: npm test (${{ matrix.os }}, ${{ matrix.shard }}/${{ matrix.of || strategy.job-total }})", "    needs:", "      - changes", "    steps:", "      - name: npm test, one shard of the files", "        run: npm test",
    "  test-windows:", "    name: test (windows-latest)", "    needs: [changes, npm-test-windows] # its gate", "    if: ${{ always() }}", "    steps:", "      - name: Every test job of this system passed", "        shell: node {0}", "        env:", "          NEEDS: ${{ toJSON(needs) }}", "        run: |", "          if (Object.values(JSON.parse(process.env.NEEDS)).some((n) => n.result !== \"success\")) process.exit(1);",
    "  journeys:", "    name: smoke (windows-latest)", "    needs: [windows-engine]", "    if: ${{ !cancelled() }}", "    steps:", "      - name: Build the engine here", "        if: needs.windows-engine.result != 'success'", "        run: cargo build", "      - name: compose journey (strict)", "        run: node scripts/journey.ts",
    "  windows-engine:", "    name: Windows' engine binary", "    steps:", "      - run: cargo build",
  ].join("\n");
  const read = async (_, p) => ({
    ".github/workflows/ci.yml": ci,
    "test/open-draft.test.ts": `import { buildFixture } from "../scripts/fixture.ts";\n`,
    "scripts/fixture.ts": "export const buildFixture = () => 1;\n",
    "test/affected.test.ts": `const doc = "docs/train.md";\n`,
  })[p] ?? null;
  const name = "an opened conversation shows its messages";
  const gate = [
    "2026-12-02T06:58:10.1Z   NEEDS: {",
    `2026-12-02T06:58:10.1Z     "changes": { "result": "success", "outputs": { "win_times": "{\\"times\\":{\\"test/affected.test.ts\\":1200,\\"test/failure-copy.test.ts\\":80}}" } },`,
    "2026-12-02T06:58:10.2Z npm-test-windows: failure",
    "2026-12-02T06:58:10.3Z ##[error]Process completed with exit code 1.",
  ];
  const promote = { sha: sha("b"), parent: sha("g"), subject: "Promote: judge typing as a distribution (#21)", pr: 21, files: ["docs/train.md", "scripts/promote.ts", "test/promote.test.ts"], added: [], deleted: [] };
  const replay = async (needsFail, extra = () => []) => {
    const g = run({ conclusion: "success", head_sha: sha("g") });
    const b = run({ head_sha: sha("b") });
    const n = run({ head_sha: sha("n") });
    const job = (r, k, jobName, step, conclusion = "failure") => ({ id: r.id * 10 + k, name: jobName, status: "completed", conclusion, runner_id: 1, steps: [{ name: step, conclusion }] });
    const jobsOf = Object.fromEntries([b, n].map((r) => [r.id, [
      job(r, 1, "npm test (ubuntu-latest, 2/24)", "npm test, one shard of the files", needsFail ? "failure" : "success"),
      job(r, 2, "npm test (windows-latest, 1/1)", "npm test, one shard of the files", needsFail ? "failure" : "success"),
      job(r, 3, "test (windows-latest)", "Every test job of this system passed"),
      ...extra(r, job),
    ]]));
    const logs = Object.fromEntries([b, n].flatMap((r) => [[r.id * 10 + 1, TAP(name, "test/open-draft.test.ts")], [r.id * 10 + 2, TAP(name, "test/open-draft.test.ts")], [r.id * 10 + 3, gate], [r.id * 10 + 4, ["2026-12-02T06:58:11.1Z ##[error]compose journey: the reply box never drew"]], [r.id * 10 + 5, ["2026-12-02T06:50:11.1Z ##[error]the engine's build failed: a type error"]]]));
    const gh = fakeGitHub([n, b, g], {}, { jobsOf });
    gh.lines = (p) => (async function* () {
      yield* logs[Number(/jobs\/(\d+)\//.exec(p)[1])] ?? [];
    })();
    return (await analyse("o/r", verdicts([n, b, g])[0], { a: gh, src: src({ files: async () => files, read, commits: async () => [promote] }) })).results;
  };
  const results = await replay(true);
  assert.deepEqual(results.map((x) => x.failure.key), [`test/open-draft.test.ts :: ${name}`], "the gate's red is its test jobs' failure, not one of its own");
  assert.equal(results[0].blame.how, "the only pull request in the range");
  assert.match(results[0].ciOnly, /changed only paths the test doesn't load/, "a promote script, a document and another test: never the failing test's");
  assert.ok(culprits(results)[0].failures.every((x) => x.ciOnly), "every failure is ci-only, so it isn't reverted");
  const own = await replay(false);
  assert.deepEqual(own.map((x) => x.failure.key), ["job test (windows-latest) :: Every test job of this system passed"], "a gate whose needs passed keeps its own red");
  const ids = (n) => jobNeeds(ci, n).map((b) => b.id).sort();
  assert.deepEqual(ids("test (windows-latest)"), ["changes", "npm-test-windows"]);
  assert.deepEqual(ids("nope"), []);
  // A job that isn't a gate keeps its failure when a job it needs failed: its failing step reads no need's result (only an
  // earlier step's `if:` does), and it ran code of its own.
  const smoke = await replay(true, (r, job) => [job(r, 4, "smoke (windows-latest)", "compose journey (strict)"), job(r, 5, "Windows' engine binary", "Run cargo build")]);
  assert.ok(smoke.some((x) => x.failure.key === "job Windows' engine binary :: Run cargo build"), "its need failed on the code");
  assert.ok(smoke.some((x) => x.failure.key === "job smoke (windows-latest) :: compose journey (strict)"));
  // A gate whose need failed only as infra keeps its red: none of its needs failed with a failure of the code's.
  const infra = await replay(false, (r, job) => [job(r, 4, "npm test (windows-latest, 2/2)", "npm test, one shard of the files", "timed_out")]);
  assert.deepEqual(infra.map((x) => x.failure.key), ["job test (windows-latest) :: Every test job of this system passed"]);
});

test("isJob: a run's job name is a workflow job by id, name, matrix suffix, template with its matrix values, or its caller", () => {
  const blocks = jobBlocks([
    "jobs:",
    "  win:", "    name: npm test (${{ matrix.os }}, ${{ matrix.shard }}/2)", "    strategy:", "      matrix:", "        os: [windows-latest] # Windows", "        shard: ${{ fromJSON('[1, 2]') }}",
    "  any:", "    name: ${{ matrix.name }}", "    strategy:", "      matrix:", "        include: [{ name: a }]",
    "  checks:", "    name: main checks",
    "  shards:", "    name: main checks", "    strategy:", "      matrix:", "        shard: [1, 2]",
    "  stage:", "    uses: ./.github/workflows/stage.yml",
  ].join("\n"));
  const [win, any, checks, shards, stage] = blocks;
  assert.equal(isJob("npm test (windows-latest, 2/2)", win), true);
  assert.equal(isJob("npm test (ubuntu-latest, 2/2)", win), false, "another matrix's os");
  assert.equal(isJob("anything at all", any), false, "a name that is only an expression names no job");
  assert.equal(isJob("main checks", checks), true);
  assert.equal(isJob("main checks (1/2)", checks), false, "no matrix: no suffix");
  assert.equal(isJob("main checks (1/2)", shards), true);
  assert.equal(isJob("stage / build-and-sign", stage), true, "a reusable workflow's job is its caller's");
  assert.deepEqual(jobNeeds("jobs:\n  a:\n    needs: b\n  b:\n    steps: []\n", "a / x"), [], "a called workflow's job: its needs are in the file it runs");
  assert.equal(gateStep("      - name: All passed\n        env:\n          NEEDS: ${{ toJSON(needs) }}\n        run: node gate.js"), true);
  assert.equal(gateStep("      - name: Build here\n        if: needs.engine.result != 'success'\n        run: cargo build"), false, "only its if: reads a need");
  // A matrix's values are its direct keys' lists, flow or block; a key `include:` also sets could be anything.
  const [legs, os] = jobBlocks([
    "jobs:",
    "  native-mac-app:", "    name: native-mac-app (${{ matrix.legs }})", "    strategy:", "      matrix:", "        include:", "          - os: macos-14", "            legs: launch walk-1 walk-2", "          - legs: update",
    "  test:", "    name: test (${{ matrix.os }})", "    strategy:", "      matrix:", "        os:", "          - ubuntu-latest", "          - windows-latest", "        node: [18, 20]", "        exclude:", "          - os: windows-latest", "            node: 18",
  ].join("\n"));
  assert.equal(isJob("native-mac-app (menus walk-3 surfaces)", legs), true);
  assert.equal(isJob("test (ubuntu-latest)", os), true, "a block list, not the excluded value");
  assert.equal(isJob("test (macos-14)", os), false);
  assert.equal(isJob("x", { id: null, name: null, keyIndent: 4, lines: ['  "quoted":'] }), false, "a job read with no id or name is none");
  const one = (lines) => jobBlocks(["jobs:", ...lines].join("\n"))[0];
  assert.equal(isJob("build (ubuntu-latest)", one(["  build:", "    strategy:", "      matrix: ${{ fromJSON(needs.plan.outputs.matrix) }}", "    steps: []"])), true, "a matrix given as an expression");
  const test = (include) => one(["  test:", "    name: test (${{ matrix.os }})", "    strategy:", "      matrix:", "        os: [ubuntu-latest]", ...include, "    steps: []"]);
  assert.equal(isJob("test (macos-14)", test(["        include: [{ os: macos-14 }]"])), true, "a flow include");
  assert.equal(isJob("test (macos-14)", test(["        include: ${{ fromJSON(needs.plan.outputs.extra) }}"])), true, "an include from an expression");
  assert.equal(isJob("test (macos-14)", test(["        include:", "        - os: macos-14"])), true, "include's items at its own indent");
  assert.equal(isJob("test (macos-14)", test([])), false, "and with none, only its listed values");
});

test("a gate is judged in its own steps, an aliased gate too, by its exact name first, and a gate over a dropped gate goes with it", () => {
  const yml = [
    "jobs:",
    "  build:", "    steps:", "      - run: make",
    "  earlier-gate:", "    needs: [build]", "    if: always()", "    steps:", "      - name: Verify", "        env:", "          NEEDS: ${{ toJSON(needs) }}", "        run: node gate.js",
    "  real-journey:", "    name: smoke (${{ matrix.os }})", "    needs: [build]", "    strategy:", "      matrix:", "        os: [windows-latest]", "    steps:", "      - name: Verify", "        run: node scripts/verify-ui.ts",
    "  test-matrix:", "    name: test (${{ matrix.os }})", "    needs: [build]", "    strategy:", "      matrix:", "        os: ${{ fromJSON(needs.build.outputs.os) }}", "    steps:", "      - run: npm test",
    "  test-windows:", "    name: test (windows-latest)", "    needs: [build, test-matrix]", "    if: always()", "    steps: &gate-steps", "      - name: All passed", "        env:", "          NEEDS: ${{ toJSON(needs) }}", "        run: node gate.js",
    "  test-ubuntu:", "    needs: [build]", "    if: always()", "    steps: *gate-steps",
  ].join("\n");
  assert.equal(isGate(yml, "earlier-gate", "Verify"), true);
  assert.equal(isGate(yml, "smoke (windows-latest)", "Verify"), false, "another job's step of the same name is not its own");
  assert.equal(isGate(yml, "test-ubuntu", "All passed"), true, "its steps are the anchor's");
  assert.deepEqual(jobNeeds(yml, "test (windows-latest)").map((b) => b.id), ["build", "test-matrix"], "the exact name before an earlier template");
});

test("a gate over a gate over a failed build: both go, and the build's failure stays", async () => {
  const files = new Set([".github/workflows/ci.yml"]);
  const ci = [
    "jobs:",
    "  build:", "    steps:", "      - name: compile", "        run: make",
    "  gate1:", "    needs: [build]", "    if: always()", "    steps:", "      - name: Check 1", "        run: test ${{ needs.build.result }} = success",
    "  gate2:", "    needs: [gate1]", "    if: always()", "    steps:", "      - name: Check 2", "        run: test ${{ needs.gate1.result }} = success",
  ].join("\n");
  const red = run({ head_sha: sha("b") });
  const job = (k, name, step) => ({ id: red.id * 10 + k, name, status: "completed", conclusion: "failure", runner_id: 1, steps: [{ name: step, conclusion: "failure" }] });
  const gh = fakeGitHub([red], {}, { jobsOf: { [red.id]: [job(3, "gate2", "Check 2"), job(2, "gate1", "Check 1"), job(1, "build", "compile")] } });
  gh.lines = () => (async function* () {
    yield "2026-12-02T06:58:10.1Z ##[error]Process completed with exit code 2.";
  })();
  const r = await runFailures("o/r", red, { a: gh, files, read: async (p) => (p === ".github/workflows/ci.yml" ? ci : null) });
  assert.deepEqual(r.failures.map((f) => f.key), ["job build :: compile"]);
});

test("#257: a report-only or continue-on-error job's red, or one already red on the green run before, blames no one", async () => {
  const yml = [
    "on: push", "jobs:", "  build:", "    runs-on: ubuntu-latest", "    steps:", "      - run: make",
    "  probe:", "    name: Hitch probe", "    continue-on-error: true", "    steps:", "      - name: Build for Release", "        run: make release",
    "  matrix:", "    name: \"Lint\"", "    continue-on-error: true", "    strategy:", "      matrix:", "        continue-on-error: false",
  ].join("\n");
  assert.deepEqual([...softJobs(yml)].sort(), ["Hitch probe", "Lint", "matrix", "probe"]);
  assert.equal(softJob("Lint (ubuntu-latest)", softJobs(yml)), true);
  assert.equal(softJob("Gallery hitch probe (main and releases, report only)"), true);
  assert.equal(softJob("build", softJobs(yml)), false);
  const read = async (_, p) => (p === ".github/workflows/ci.yml" ? yml : SRC[p] ?? null);
  const failing = (r, name, step = "Build for Release") => ({ id: r.id * 10, name, status: "completed", conclusion: "failure", runner_id: 1, steps: [{ name: step, conclusion: "failure" }] });
  const errorLog = ["2026-11-21T03:20:00.0Z src/y.ts:1:1: error: sending 'node' risks causing data races"];
  // Only the continue-on-error job failed: nothing of the code's.
  {
    const g = run({ conclusion: "success", head_sha: sha("g") });
    const n = run({ head_sha: sha("n") });
    const gh = fakeGitHub([n, g], { [n.id]: errorLog }, { jobsOf: { [n.id]: [failing(n, "Hitch probe")] } });
    const r = await analyse("o/r", verdicts([n, g])[0], { a: gh, src: src({ read }) });
    assert.match(r.infra, /report-only/);
    assert.equal(r.results, undefined);
  }
  // Main is red for another job (a flake) and the probe failed too: the probe is not a failure, so only the other is judged.
  {
    const g = run({ conclusion: "success", head_sha: sha("g") });
    const n = run({ head_sha: sha("n") });
    const jobs = [failing(n, "Gallery hitch probe (main and releases, report only)"), { ...failing(n, "build", "Run make"), id: n.id * 10 + 1 }];
    const gh = fakeGitHub([n, g], { [n.id]: errorLog }, { jobsOf: { [n.id]: jobs } });
    const r = await analyse("o/r", verdicts([n, g])[0], { a: gh, src: src({ read }) });
    assert.deepEqual(r.results.map((x) => x.failure.job), ["build"]);
  }
  // A job the workflow does not mark, red on the green run before the range too: it did not begin in the range.
  {
    const g = run({ conclusion: "success", head_sha: sha("g") });
    const n = run({ head_sha: sha("n") });
    const gh = fakeGitHub([n, g], { [n.id]: errorLog, [g.id]: errorLog }, { jobsOf: { [n.id]: [failing(n, "build")], [g.id]: [failing(g, "build")] } });
    const r = await analyse("o/r", verdicts([n, g])[0], { a: gh, src: src({ read: async (_, p) => (p === ".github/workflows/ci.yml" ? "jobs:\n  build:\n    steps:\n      - name: Build for Release\n        run: make\n" : SRC[p] ?? null) }) });
    assert.equal(r.results[0].blame, null);
    assert.equal(r.results[0].base, null);
  }
});

const job = (over = {}) => ({ name: "test", conclusion: "failure", runner_id: 3, steps: [{ name: "Run tests", conclusion: "failure" }], log: "AssertionError: 1 !== 2", ...over });

test("guards: a fix or revert that landed since, or one that is open, holds the revert; an unconfirmed culprit waits", () => {
  const c = { pr: 11, sha: sha("b"), subject: "Breaks y (#11)", confirmed: true };
  assert.equal(decide(c, { minutes: 0, minRedMinutes: 0 }).action, "revert");
  assert.match(decide(c, { later: [{ sha: sha("f"), subject: "Fix y (main red since #11) (#21)" }], minutes: 0, minRedMinutes: 0 }).reason, /names #11/);
  assert.equal(fixLanded([{ sha: sha("f"), subject: "Fix z (#110)" }], 11), undefined);
  assert.match(decide(c, { openPrs: [{ number: 9, title: "anything", head: { ref: "revert-11-breaks" } }], minutes: 0, minRedMinutes: 0 }).reason, /#9/);
  assert.equal(fixPrOpen([{ number: 3, title: "Fix", body: `after ${sha("b").slice(0, 7)}`, head: { ref: "f" } }], { number: 11 }, sha("b")).number, 3);
  assert.equal(decide({ ...c, confirmed: false }, { minutes: 90, minRedMinutes: 0 }).action, "wait");
  // revertOnlyNamed: one picked from several pull requests in its range gets an issue; one named alone is reverted.
  const several = { ...c, failures: [{ prs: 4, failure: {} }] };
  assert.equal(decide(several, { minutes: 0, minRedMinutes: 0, namedOnly: true }).action, "issue");
  assert.match(decide(several, { minutes: 0, minRedMinutes: 0, namedOnly: true }).reason, /picked from 4 pull requests/);
  assert.equal(decide({ ...c, failures: [{ prs: 1, failure: {} }] }, { minutes: 0, minRedMinutes: 0, namedOnly: true }).action, "revert");
  assert.equal(decide(several, { minutes: 0, minRedMinutes: 0 }).action, "revert", "off by default");
  // Named alone by the failure (Tandem, #5789, 2026-11-25): it names a file only this pull request in the range changed, so
  // it's reverted, the job that only adds the others up riding along; a file two changed, or one a reference away, isn't.
  const names = (distance, ties = [{ pr: 11 }]) => ({ prs: 2, failure: {}, blame: { pr: 11, distance, ties } });
  assert.equal(decide({ ...c, failures: [names(0), names(1)] }, { minutes: 0, minRedMinutes: 0, namedOnly: true }).action, "revert");
  assert.equal(decide({ ...c, failures: [names(1)] }, { minutes: 0, minRedMinutes: 0, namedOnly: true }).action, "issue", "a reference away is a pick among several");
  assert.equal(decide({ ...c, failures: [names(0, [{ pr: 11 }, { pr: 12 }])] }, { minutes: 0, minRedMinutes: 0, namedOnly: true }).action, "issue", "two changed a file it names");
  assert.match(decide(c, { minutes: 59, minRedMinutes: 60 }).reason, /under 60m/);
});

test("check: Tandem acts the moment a culprit is confirmed, one revert per culprit, and a dry run changes nothing", async () => {
  const g = run({ conclusion: "success", head_sha: sha("g") });
  const b = run({ head_sha: sha("b"), updated_at: at(35) });
  const n = run({ head_sha: sha("n"), updated_at: at(2) });
  const logs = { [b.id]: TAP("x works", "test/x.test.ts"), [n.id]: TAP("x works", "test/x.test.ts") };
  const cfg = { workflows: ["ci"], minRedMinutes: 0 };
  const dry = fakeGitHub([n, b, g], logs);
  const lines = [];
  await check("o/r", cfg, { a: dry, now: NOW, apply: false, log: (l) => lines.push(l), source: async () => src() });
  assert.ok(lines.some((l) => /would open revert PR "Revert "Breaks y" \(#11\)"/.test(l)), lines.join("\n"));
  assert.ok(!lines.some((l) => /rerun/.test(l)), "a culprit confirmed by two red runs in a row needs no rerun");
  assert.equal(dry.calls.filter((c) => !["get", "lines", "query"].includes(c[0])).length, 0);
  const live = fakeGitHub([n, b, g], logs);
  await check("o/r", cfg, { a: live, now: NOW, apply: true, log() {}, source: async () => src() });
  const writes = live.calls.filter((c) => !["get", "lines", "query"].includes(c[0])).map((c) => (c[0] === "gql" ? c[1].slice(0, 20) : `${c[0]} ${c[1]}`));
  assert.deepEqual(writes, ["mutation($id:ID!,$t:", "post /repos/o/r/issues/99/comments"], "no auto-merge: GitHub would merge it before its head passed its failures");
});

test("settled: a failure whose test a later commit changed reverts nothing; a later run that passed it settles nothing on its own", async () => {
  assert.equal(jobKey("npm test (ubuntu-latest, 3/14)"), "npm test (ubuntu-latest)");
  assert.equal(jobKey("devbox npm (4/7)"), "devbox npm");
  const f = { job: "npm test (ubuntu-latest)", file: "test/x.test.ts", roots: ["test/x.test.ts"] };
  const changedLater = [{ sha: sha("f"), pr: 21, files: ["test/x.test.ts"] }];
  assert.match(settledBy(f, { changedLater }), /#21 \(fffffffff\) changed test\/x\.test\.ts/);
  assert.equal(settledBy(f, { changedLater: [{ sha: sha("f"), pr: 21, files: ["src/y.ts"] }] }), null);
  const c = { pr: 11, sha: sha("b"), subject: "Breaks y (#11)", confirmed: true, failures: [{ failure: f }, { failure: { ...f, job: "other", roots: ["test/w.test.ts"] } }] };
  assert.equal(decide(c, { minutes: 0, minRedMinutes: 0, changedLater }).action, "revert", "one failure not settled still reverts");
  assert.equal(decide({ ...c, failures: c.failures.slice(0, 1) }, { minutes: 0, minRedMinutes: 0, changedLater }).action, "skip");
});

test("check: Tandem, #6242: a merge that edits a file a repository-wide test scans, failing on every push after it, is named and reverted, through a jobs list that answers 502", async () => {
  // test/candidates.test.ts imports src/x.ts and scans src/candidates; it fails naming the folder whose README #22 edited.
  // #21 changed src/x.ts, a reference away: it was the pick among three, and revertOnlyNamed opened an issue instead.
  const files = new Set([...FILES, "test/candidates.test.ts", "src/candidates/quote/README.md", "src/candidates/card/README.md"]);
  const reads = { ...SRC, "test/candidates.test.ts": `import { x } from "../src/x.ts";\nconst all = fs.readdirSync(path.join(ROOT, "src/candidates"));\ntest("every candidate README names its upstream API", () => { for (const d of all) assert.match(read(d + "/README.md"), /Upstream/, d); });\n` };
  const range = [
    { sha: sha("c"), subject: "Unrelated (#23)", pr: 23, files: ["src/z.ts"] },
    { sha: sha("q"), subject: "Quote's README links its port (#22)", pr: 22, files: ["src/candidates/quote/README.md"], added: [] },
    { sha: sha("b"), subject: "Runtime (#21)", pr: 21, files: ["src/x.ts"] },
  ];
  const s = src({ files: async () => files, read: async (_, p) => reads[p] ?? null, commits: async (base, head) => (base === sha("g") ? range : []) });
  const g = run({ conclusion: "success", head_sha: sha("g") });
  const r1 = run({ head_sha: sha("c"), updated_at: at(35) });
  const r2 = run({ head_sha: sha("n"), updated_at: at(2), run_attempt: 2 });
  const fail = TAP("every candidate README names its upstream API", "test/candidates.test.ts", "'src/candidates/quote'");
  const gh = fakeGitHub([r2, r1, g], { [r1.id]: fail, [r2.id]: fail });
  const get = gh.get;
  gh.get = async (p) => {
    if (/\/jobs\?.*per_page=100/.test(p)) throw new Error(`GET ${p}: gh: Server Error (HTTP 502)`);
    return get(p);
  };
  const lines = [];
  await check("o/r", { workflows: ["ci"], minRedMinutes: 0, revertOnlyNamed: true }, { a: gh, now: NOW, apply: false, log: (l) => lines.push(l), source: async () => s });
  assert.ok(lines.some((l) => /-> #22 \(changed src\/candidates\/quote\/README\.md under src\/candidates\/quote\/, which the failure names/.test(l)), lines.join("\n"));
  assert.ok(lines.some((l) => /would open revert PR "Revert "Quote's README links its port" \(#22\)"/.test(l)), lines.join("\n"));
  assert.ok(!lines.some((l) => /#21|#23|an issue/.test(l)), lines.join("\n"));
  assert.ok(gh.calls.some(([, p]) => /\/jobs\?.*per_page=50&page=1$/.test(p)), "the 502'd page was read as pages of 50");
  const dist = await distances(["test/candidates.test.ts"], { read: async (p) => reads[p] ?? null, files });
  assert.equal(culprit([{ sha: sha("q"), pr: 22, files: ["src/candidates/quote/README.md"] }], dist, ["src/candidates"]).distance, 1, "naming the scanned directory itself names no one file in it");
  assert.equal(culprit([{ sha: sha("q"), pr: 22, files: ["src/candidates/quote/README.md"] }], dist, ["src/candidates/quote"]).distance, 0);
  assert.equal(culprit([{ sha: sha("q"), pr: 22, files: ["src/other/quote/README.md"] }], Object.assign(new Map(dist), { dirs: new Map() }), ["src/other/quote"]).distance, Infinity, "a named directory no test scans is not followed");
});

test("ghError: gh's own error, not GH_DEBUG's request trace before it", () => {
  const stderr = "* Request at 2026-11-27 23:44:01\n* Request to https://api.github.com/repos/o/r/actions/runs/1/jobs\n> GET /repos/o/r/actions/runs/1/jobs HTTP/1.1\n< HTTP/2.0 502 Bad Gateway\n* Request took 10s\n{\n  \"message\": \"Server Error\"\n}\ngh: Server Error (HTTP 502)\n";
  assert.match(ghError(stderr), /gh: Server Error \(HTTP 502\)$/);
  assert.doesNotMatch(ghError(stderr), /Request at/);
});

test("check: #4262: a red run at an older commit reverts nothing while a newer main run that passed the test starts a cause check, or once a newer PR changed the test", async () => {
  const g = run({ conclusion: "success", head_sha: sha("g") });
  const b = run({ head_sha: sha("b"), updated_at: at(35) });
  const n = run({ head_sha: sha("n"), updated_at: at(2) });
  const f = run({ head_sha: sha("f"), status: "in_progress", conclusion: null });
  const logs = { [b.id]: TAP("x works", "test/x.test.ts"), [n.id]: TAP("x works", "test/x.test.ts") };
  const cfg = { workflows: ["ci"], minRedMinutes: 0 };
  const fix = [{ sha: sha("f"), at: at(1), subject: "Fake the clock (#21)", body: "" }];
  const passed = fakeGitHub([f, n, b, g], { ...logs, [f.id]: ["ok 4 - x works"] }, { jobsOf: { [f.id]: [{ id: f.id * 10, name: "npm test (ubuntu-latest, 3/14)", status: "completed", conclusion: "success" }] } });
  const lines = [];
  await check("o/r", cfg, { a: passed, now: NOW, apply: true, log: (l) => lines.push(l), source: async () => src({ later: async () => fix }) });
  assert.ok(lines.some((l) => new RegExp(`culprit #11 .*revert pending: \`x works\` \\(test/x\\.test\\.ts\\) passed in https://x/run/${f.id} at f{9} on main since, which contains #11; a cause check runs it`).test(l)), lines.join("\n"));
  assert.ok(!passed.calls.some((c) => c[0] === "gql"), "no revert");
  const changed = fakeGitHub([f, n, b, g], logs);
  const commits = async (base, head) => (head === "refs/remotes/origin/main" ? [{ sha: sha("f"), pr: 21, files: ["test/x.test.ts"] }] : src().commits(base, head));
  lines.length = 0;
  await check("o/r", cfg, { a: changed, now: NOW, apply: true, log: (l) => lines.push(l), source: async () => src({ later: async () => fix, commits }) });
  assert.ok(lines.some((l) => /culprit #11 .*not reverting: #21 \(f{9}\) changed test\/x\.test\.ts on main since/.test(l)), lines.join("\n"));
  assert.ok(!changed.calls.some((c) => c[0] === "gql"), "no revert");
});

test("check: one red run over the range dispatches its workflow on a verify branch at that commit, re-runs its failed jobs once, and waits", async () => {
  const g = run({ conclusion: "success", head_sha: sha("g") });
  const n = run({ head_sha: sha("n") });
  const gh = fakeGitHub([n, g], { [n.id]: TAP("x works", "test/x.test.ts") });
  const lines = [];
  await check("o/r", { workflows: ["ci"], minRedMinutes: 0 }, { a: gh, now: NOW, apply: true, log: (l) => lines.push(l), source: async () => src() });
  assert.deepEqual(gh.calls.filter((c) => c[0] === "post" || c[0] === "gql").map((c) => [c[1], c[2]]), [
    [`/repos/o/r/actions/runs/${n.id}/rerun-failed-jobs`, {}],
    ["/repos/o/r/git/refs", { ref: `refs/heads/auto-revert/verify-${"n".repeat(12)}`, sha: sha("n") }],
    ["/repos/o/r/actions/workflows/ci.yml/dispatches", { ref: `auto-revert/verify-${"n".repeat(12)}` }],
  ]);
  const again = fakeGitHub([{ ...n, run_attempt: 2 }, g], { [n.id]: TAP("x works", "test/x.test.ts") });
  await check("o/r", { workflows: ["ci"], minRedMinutes: 0 }, { a: again, now: NOW, apply: true, log() {}, source: async () => src() });
  assert.ok(!again.calls.some((c) => /rerun-failed-jobs/.test(c[1] ?? "")), "a second attempt is never re-run");
  assert.ok(lines.some((l) => /culprit #11 .*revert pending: not yet reproduced/.test(l)), lines.join("\n"));
});

test("check: a workflow with verifySha is verified on main, with the red commit as its input: no branch is made, and its run is found by its title", async () => {
  // gatefold, ourostack/.github#540: a verify branch at a red commit whose workflow files differ from main's is refused
  // (HTTP 403: the token can't write workflow files), so its verify run never started.
  const cfg = { workflows: ["ci"], minRedMinutes: 0, verifySha: { ci: "sha" } };
  const g = run({ conclusion: "success", head_sha: sha("g"), head_branch: "main" });
  const n = run({ head_sha: sha("n"), head_branch: "main" });
  const gh = fakeGitHub([n, g], { [n.id]: TAP("x works", "test/x.test.ts") });
  const lines = [];
  await check("o/r", cfg, { a: gh, now: NOW, apply: true, log: (l) => lines.push(l), source: async () => src() });
  assert.deepEqual(gh.calls.filter((c) => c[0] === "post" || c[0] === "gql").map((c) => [c[1], c[2]]), [
    [`/repos/o/r/actions/runs/${n.id}/rerun-failed-jobs`, {}],
    ["/repos/o/r/actions/workflows/ci.yml/dispatches", { ref: "main", inputs: { sha: sha("n") } }],
  ], `dispatched on main with the commit, and no verify branch\n${lines.join("\n")}`);

  // With verifyInput too, the failed jobs and the commit both go in.
  const VI = { input: "jobs", unrun: "^Full suite passed on tree ", same: "\\(([a-z0-9-]+)\\) / Tests$" };
  const APP = { name: "App", path: ".github/workflows/app.yml", workflow_id: 2, head_branch: "main" };
  const appGreen = run({ ...APP, conclusion: "success", head_sha: sha("g") });
  const app = run({ ...APP, head_sha: sha("n") });
  const shard = { id: app.id * 10, name: "iPad place shard (ipad-place-late) / Tests", status: "completed", conclusion: "failure", completed_at: at(40), runner_id: 1, steps: [{ name: "This shard's tests", conclusion: "failure" }] };
  const both = fakeGitHub([app, appGreen], {}, { jobsOf: { [app.id]: [shard] } });
  await check("o/r", { minRedMinutes: 0, verifyInput: { app: VI }, verifySha: { app: "sha" } }, { a: both, now: NOW, apply: true, log() {}, source: async () => src() });
  assert.deepEqual(both.calls.filter((c) => c[0] === "post" && /dispatches$/.test(c[1])).map((c) => c[2]),
    [{ ref: "main", inputs: { jobs: "iPad place shard (ipad-place-late) / Tests", sha: sha("n") } }]);
  assert.ok(!both.calls.some((c) => c[0] === "post" && /git\/refs/.test(c[1])), "no verify branch");

  // The verify run's own commit is main's head when it was dispatched, not the red commit: it is found by its title.
  const onMain = (conclusion, title = `Verify ${sha("n")}`, over = {}) =>
    run({ event: "workflow_dispatch", head_branch: "main", head_sha: sha("m"), display_title: title, name: title, conclusion, ...over });
  const again = onMain("failure");
  const reproduced = await analyse("o/r", verdicts([n, g])[0], { a: fakeGitHub([n, g], { [n.id]: TAP("x works", "test/x.test.ts"), [again.id]: TAP("x works", "test/x.test.ts") }, { dispatched: [again] }), src: src(), cfg });
  assert.equal(reproduced.results[0].confirmed, true, "it failed again in the verify run on main for this commit");
  const passed = await analyse("o/r", verdicts([n, g])[0], { a: fakeGitHub([n, g], { [n.id]: TAP("x works", "test/x.test.ts") }, { dispatched: [onMain("success")] }), src: src(), cfg });
  assert.equal(passed.results[0].flake, true, "it passed there: a flake");
  // Neither another commit's verify run, a hand-run on main, nor another workflow's verify run says anything of this one.
  for (const other of [onMain("success", `Verify ${sha("u")}`), onMain("success", "ci"), onMain("success", `Verify ${sha("n")}`, { workflow_id: 9 })]) {
    const r = await analyse("o/r", verdicts([n, g])[0], { a: fakeGitHub([n, g], { [n.id]: TAP("x works", "test/x.test.ts") }, { dispatched: [other] }), src: src(), cfg });
    assert.equal(r.results[0].flake, false, `${other.display_title} (workflow ${other.workflow_id}) isn't this commit's verify run`);
  }
});

test("check: a workflow with verifyInput verifies only its failed jobs; a failure counts as verified only where a verify run ran its job", async () => {
  // gatefold, 2026-11-30: one shard failed and red-main's verify run re-ran the whole App suite (59 macOS jobs, 934 job-min)
  // at the same commit while main's own retry of that shard waited 30 min for a Mac.
  const VI = { input: "jobs", unrun: "^Full suite passed on tree ", same: "\\(([a-z0-9-]+)\\) / Tests$" };
  const cfg = { minRedMinutes: 0, verifyInput: { app: VI } };
  const APP = { name: "App", path: ".github/workflows/app.yml", workflow_id: 2 };
  const g = run({ ...APP, conclusion: "success", head_sha: sha("g") });
  const job = (id, name, conclusion = "failure", step = "This shard's tests") => ({ id, name, status: "completed", conclusion, completed_at: at(40), runner_id: 1, steps: [{ name: step, conclusion }] });
  const n = run({ ...APP, head_sha: sha("n") });
  const shard = (name = "iPad place shard (ipad-place-late) / Tests") => job(n.id * 10, name);
  const proof = job(n.id * 10 + 1, "Full suite passed on tree abc", "failure", "Run python3 -I scripts/ci-retry.py proof");
  const dispatches = (gh) => gh.calls.filter((c) => c[0] === "post" && /dispatches$/.test(c[1])).map((c) => c[2]);
  const gh = fakeGitHub([n, g], {}, { jobsOf: { [n.id]: [shard(), proof] } });
  const first = [];
  await check("o/r", cfg, { a: gh, now: NOW, apply: true, log: (l) => first.push(l), source: async () => src() });
  assert.deepEqual(dispatches(gh), [{ ref: `auto-revert/verify-${"n".repeat(12)}`, inputs: { jobs: "iPad place shard (ipad-place-late) / Tests" } }],
    `only the failed shard; the proof job, which a verify run of some jobs never runs, isn't asked for\n${first.join("\n")}`);

  // Scope: verifyInput is App's alone. Another workflow keeps today's full verify run, with no inputs it doesn't declare.
  const ciGreen = run({ conclusion: "success", head_sha: sha("g") });
  const ci = run({ head_sha: sha("n") });
  const other = fakeGitHub([ci, ciGreen], { [ci.id]: TAP("x works", "test/x.test.ts") });
  const ciLines = [];
  await check("o/r", { ...cfg, workflows: ["ci"] }, { a: other, now: NOW, apply: true, log: (l) => ciLines.push(l), source: async () => src() });
  assert.deepEqual(dispatches(other), [{ ref: `auto-revert/verify-${"n".repeat(12)}` }], `ci isn't App: the whole workflow, as before\n${ciLines.join("\n")}`);

  // A verify run that passed, created long after main's failures ended. Only a job it ran counts.
  const verify = run({ ...APP, event: "workflow_dispatch", head_branch: `auto-revert/verify-${"n".repeat(12)}`, head_sha: sha("n"), conclusion: "success", created_at: at(5) });
  const judged = async (failed, ran) => {
    const a = fakeGitHub([n, g], {}, { dispatched: [verify], jobsOf: { [n.id]: failed, [verify.id]: ran } });
    return { a, r: await analyse("o/r", verdicts([n, g])[0], { a, src: src(), cfg }) };
  };
  const ok = (name) => job(verify.id * 10, name, "success");
  const skipped = (name) => ({ ...job(verify.id * 10 + 2, name, "skipped"), steps: [] });
  const none = await judged([shard()], [skipped("iPad place shard (ipad-place-late) / Tests")]);
  assert.equal(none.r.results[0].flake, false, "the verify run skipped its job: not verified, however late the verify run began");
  const ran = await judged([shard()], [ok("iPad place shard (ipad-place-late) / Tests")]);
  assert.equal(ran.r.results[0].flake, true, "it ran the job and passed it: a flake");
  const retried = await judged([shard("Retry (ipad-place-late) / Tests")], [ok("iPad place shard (ipad-place-late) / Tests")]);
  assert.equal(retried.r.results[0].flake, true, "main failed the shard's retry; the verify run ran the shard under its first-try name");
  const failedAgain = run({ ...verify, conclusion: "failure" });
  const again = fakeGitHub([n, g], {}, { dispatched: [failedAgain], jobsOf: { [n.id]: [shard("Retry (ipad-place-late) / Tests")], [failedAgain.id]: [job(failedAgain.id * 10, "iPad place shard (ipad-place-late) / Tests")] } });
  const reproduced = await analyse("o/r", verdicts([n, g])[0], { a: again, src: src(), cfg });
  assert.equal(reproduced.results[0].confirmed, true, "it failed again there under the first-try name: reproduced");
  const withProof = await judged([shard(), proof], [ok("iPad place shard (ipad-place-late) / Tests"), skipped("Full suite passed on tree abc")]);
  assert.deepEqual(withProof.r.results.map((x) => [x.flake, x.passedVerify, Boolean(x.outside)]), [[true, true, false], [false, false, true]], "the proof job, which a verify run of some jobs never runs, is out of judgement");

  // Nothing ran it: the next tick verifies it again, VERIFY_RUNS at most at one commit.
  const lines = [];
  const next = fakeGitHub([n, g], {}, { dispatched: [verify], jobsOf: { [n.id]: [shard(), proof], [verify.id]: [skipped("iPad place shard (ipad-place-late) / Tests")] } });
  await check("o/r", cfg, { a: next, now: NOW, apply: true, log: (l) => lines.push(l), source: async () => src() });
  assert.deepEqual(dispatches(next), [{ ref: `auto-revert/verify-${"n".repeat(12)}`, inputs: { jobs: "iPad place shard (ipad-place-late) / Tests" } }], lines.join("\n"));
  const many = Array.from({ length: 3 }, (_, i) => run({ ...verify, created_at: at(5 - i) }));
  const capped = fakeGitHub([n, g], {}, { dispatched: many, jobsOf: { [n.id]: [shard()], ...Object.fromEntries(many.map((m) => [m.id, []])) } });
  await check("o/r", cfg, { a: capped, now: NOW, apply: true, log() {}, source: async () => src() });
  assert.deepEqual(dispatches(capped), [], "three verify runs at this commit: no fourth; two red runs in a row confirm");
});

test("check: with verifyInput, a job a verify run never runs (the proof job) is out of judgement: not verified, not a flake, never dispatched for", async () => {
  // Re-review of the gatefold opt-in, 2026-11-29: App's proof job fails on every red run. Counted as verified, it was called
  // a flake that "passed when its workflow ran again", sent the culprit to a cause check of 10 full App runs and held its
  // revert; and alone pending, it dispatched a verify run with no inputs, the full suite.
  const VI = { input: "jobs", unrun: "^Full suite passed on tree ", same: "\\(([a-z0-9-]+)\\) / Tests$" };
  const cfg = { minRedMinutes: 0, verifyInput: { app: VI } };
  const APP = { name: "App", path: ".github/workflows/app.yml", workflow_id: 2 };
  const SHARD = "iPad place shard (ipad-place-late) / Tests";
  const job = (id, name, conclusion = "failure", step = "This shard's tests") => ({ id, name, status: "completed", conclusion, completed_at: at(40), runner_id: 1, steps: [{ name: step, conclusion }] });
  const proofOf = (r, tree = "abc") => job(r.id * 10 + 1, `Full suite passed on tree ${tree}`, "failure", "Run python3 -I scripts/ci-retry.py proof");
  const skipped = (id, name) => ({ ...job(id, name, "skipped"), steps: [] });
  const dispatches = (gh) => gh.calls.filter((c) => c[0] === "post" && /dispatches$/.test(c[1])).map((c) => c[2]);
  const tick = async (gh) => {
    const lines = [];
    await check("o/r", cfg, { a: gh, now: NOW, apply: true, log: (l) => lines.push(l), source: async () => src() });
    return lines;
  };

  // The shard failed again in the verify run; the proof job was skipped there, as it always is.
  for (const head of ["n", "m"]) {
    const g = run({ ...APP, conclusion: "success", head_sha: sha("g") });
    const n = run({ ...APP, head_sha: sha(head) });
    const verify = run({ ...APP, event: "workflow_dispatch", head_branch: `auto-revert/verify-${head.repeat(12)}`, head_sha: sha(head), conclusion: "failure", created_at: at(5) });
    const jobsOf = { [n.id]: [job(n.id * 10, SHARD), proofOf(n)], [verify.id]: [job(verify.id * 10, SHARD), skipped(verify.id * 10 + 2, "Full suite passed on tree abc")] };
    const r = await analyse("o/r", verdicts([n, g])[0], { a: fakeGitHub([n, g], {}, { dispatched: [verify], jobsOf }), src: src(), cfg });
    assert.deepEqual(r.results.map((x) => [x.failure.job, x.confirmed, x.flake, x.passedVerify, Boolean(x.outside)]), [
      [SHARD, true, false, false, false],
      ["Full suite passed on tree abc", false, false, false, true],
    ], head);
    assert.ok(culprits(r.results).every((c) => c.failures.every((x) => !x.outside)), "a culprit is judged by its other failures alone");
    const gh = fakeGitHub([n, g], {}, { dispatched: [verify], jobsOf });
    const lines = await tick(gh);
    assert.ok(!lines.some((l) => /Full suite passed on tree abc` passed when its workflow ran again/.test(l)), `${head}: the proof job never ran again\n${lines.join("\n")}`);
    assert.ok(!lines.some((l) => /Full suite passed on tree abc.*\(flake\)/.test(l)), `${head}: not a flake\n${lines.join("\n")}`);
  }

  // Two red runs in a row on the shard confirm it; the proof job's name carries its tree, so it is new at each commit. Nothing
  // is left to verify: no verify run, least of all the full suite.
  {
    const g = run({ ...APP, conclusion: "success", head_sha: sha("g") });
    const m = run({ ...APP, head_sha: sha("m") });
    const n = run({ ...APP, head_sha: sha("n") });
    const gh = fakeGitHub([n, m, g], {}, { jobsOf: { [n.id]: [job(n.id * 10, SHARD), proofOf(n, "t2")], [m.id]: [job(m.id * 10, SHARD), proofOf(m, "t1")] } });
    const lines = await tick(gh);
    assert.ok(!dispatches(gh).some((d) => d.ref === `auto-revert/verify-${"n".repeat(12)}`), `no verify run for the proof job alone\n${lines.join("\n")}`);
  }

  // A red run whose only failure is the proof job is judged as before: a full verify run, and its verdict.
  {
    const g = run({ ...APP, conclusion: "success", head_sha: sha("g") });
    const n = run({ ...APP, head_sha: sha("n") });
    const gh = fakeGitHub([n, g], {}, { jobsOf: { [n.id]: [proofOf(n)] } });
    const lines = await tick(gh);
    assert.deepEqual(dispatches(gh), [{ ref: `auto-revert/verify-${"n".repeat(12)}` }], `the full suite, as before\n${lines.join("\n")}`);
    const full = run({ ...APP, event: "workflow_dispatch", head_branch: `auto-revert/verify-${"n".repeat(12)}`, head_sha: sha("n"), conclusion: "success", created_at: at(5) });
    const a = fakeGitHub([n, g], {}, { dispatched: [full], jobsOf: { [n.id]: [proofOf(n)], [full.id]: [job(full.id * 10, SHARD, "success"), job(full.id * 10 + 1, "Full suite passed on tree abc", "success")] } });
    const r = await analyse("o/r", verdicts([n, g])[0], { a, src: src(), cfg });
    assert.deepEqual(r.results.map((x) => [x.flake, Boolean(x.outside)]), [[true, false]], "the full verify run passed it: a flake, as before");
  }

  // At a commit whose verify run ran only a shard (attempt 1 failed it; the re-run's attempt 2 passed it and left the proof
  // job red), that run says nothing of the proof job: not a flake, and a full verify run is dispatched.
  {
    const g = run({ ...APP, conclusion: "success", head_sha: sha("g") });
    const n = run({ ...APP, head_sha: sha("n") });
    const some = run({ ...APP, event: "workflow_dispatch", head_branch: `auto-revert/verify-${"n".repeat(12)}`, head_sha: sha("n"), conclusion: "success", created_at: at(5) });
    const jobsOf = { [n.id]: [proofOf(n)], [some.id]: [job(some.id * 10, SHARD, "success"), skipped(some.id * 10 + 2, "Full suite passed on tree abc")] };
    const r = await analyse("o/r", verdicts([n, g])[0], { a: fakeGitHub([n, g], {}, { dispatched: [some], jobsOf }), src: src(), cfg });
    assert.deepEqual(r.results.map((x) => [x.confirmed, x.flake, x.passedVerify]), [[false, false, false]], "the verify run skipped the proof job: not verified");
    const gh = fakeGitHub([n, g], {}, { dispatched: [some], jobsOf });
    const lines = await tick(gh);
    assert.ok(!lines.some((l) => /\(flake\)|declined revert/.test(l)), lines.join("\n"));
    assert.deepEqual(dispatches(gh), [{ ref: `auto-revert/verify-${"n".repeat(12)}` }], `a full verify run now\n${lines.join("\n")}`);
    // Even past VERIFY_RUNS of some jobs: its tree-named key never repeats, so nothing else would ever judge it. Once a full
    // run has been made, the cap holds.
    const three = Array.from({ length: 3 }, (_, i) => run({ ...some, created_at: at(5 - i) }));
    const capped = fakeGitHub([n, g], {}, { dispatched: three, jobsOf: { [n.id]: [proofOf(n)], ...Object.fromEntries(three.map((x) => [x.id, [job(x.id * 10, SHARD, "success"), skipped(x.id * 10 + 2, "Full suite passed on tree abc")]])) } });
    const capLines = await tick(capped);
    assert.deepEqual(dispatches(capped), [{ ref: `auto-revert/verify-${"n".repeat(12)}` }], `one full run past the cap\n${capLines.join("\n")}`);
    const full = run({ ...some, conclusion: "failure", created_at: at(1) });
    const partOf = (x) => [job(x.id * 10, SHARD, "success"), skipped(x.id * 10 + 2, "Full suite passed on tree abc")];
    const withFull = fakeGitHub([n, g], {}, { dispatched: [full, ...three], jobsOf: { ...Object.fromEntries(three.map((x) => [x.id, partOf(x)])), [n.id]: [proofOf(n)], [full.id]: [job(full.id * 10, SHARD, "success"), job(full.id * 10 + 1, "Full suite passed on tree abc", "failure", "Run python3 -I scripts/ci-retry.py proof")] } });
    await tick(withFull);
    assert.deepEqual(dispatches(withFull), [], "a full run was made: the cap holds");
    // One past the cap at most: a full run that never got to the proof job (its changes job failed) gets no other.
    const broken = run({ ...some, conclusion: "failure", created_at: at(1) });
    const noProof = fakeGitHub([n, g], {}, { dispatched: [broken, ...three], jobsOf: { ...Object.fromEntries(three.map((x) => [x.id, partOf(x)])), [n.id]: [proofOf(n)], [broken.id]: [job(broken.id * 10, "What this change touches", "failure", "Run python3 -I scripts/ci-changes.py"), skipped(broken.id * 10 + 2, "Full suite passed on tree abc")] } });
    await tick(noProof);
    assert.deepEqual(dispatches(noProof), [], "VERIFY_RUNS + 1 at one commit at most");
  }
});

test("check: with verifyInput, a verify run still going doesn't hide one that finished: a shard it reproduced is confirmed now", async () => {
  const VI = { input: "jobs", unrun: "^Full suite passed on tree ", same: "\\(([a-z0-9-]+)\\) / Tests$" };
  const cfg = { minRedMinutes: 0, verifyInput: { app: VI } };
  const APP = { name: "App", path: ".github/workflows/app.yml", workflow_id: 2 };
  const job = (id, name, conclusion = "failure") => ({ id, name, status: "completed", conclusion, completed_at: at(40), runner_id: 1, steps: [{ name: "This shard's tests", conclusion }] });
  const g = run({ ...APP, conclusion: "success", head_sha: sha("g") });
  const n = run({ ...APP, head_sha: sha("n") });
  const branch = `auto-revert/verify-${"n".repeat(12)}`;
  const done = run({ ...APP, event: "workflow_dispatch", head_branch: branch, head_sha: sha("n"), conclusion: "failure", created_at: at(20) });
  const going = run({ ...APP, event: "workflow_dispatch", head_branch: branch, head_sha: sha("n"), status: "in_progress", conclusion: null, created_at: at(5) });
  const A = "iPad place shard (ipad-place-late) / Tests";
  const B = "Duo shard (duo-scroll) / Tests";
  const jobsOf = { [n.id]: [job(n.id * 10, A), job(n.id * 10 + 1, B)], [done.id]: [job(done.id * 10, A)], [going.id]: [] };
  const r = await analyse("o/r", verdicts([n, g])[0], { a: fakeGitHub([n, g], {}, { dispatched: [going, done], jobsOf }), src: src(), cfg });
  assert.deepEqual(r.results.map((x) => [x.failure.job, x.confirmed, x.flake]), [[A, true, false], [B, false, false]], "A failed again in the finished run; B waits on the one going");
  const gh = fakeGitHub([n, g], {}, { dispatched: [going, done], jobsOf });
  const lines = [];
  await check("o/r", cfg, { a: gh, now: NOW, apply: true, log: (l) => lines.push(l), source: async () => src() });
  assert.deepEqual(gh.calls.filter((c) => c[0] === "post" && /dispatches$/.test(c[1])), [], `one is going: no other\n${lines.join("\n")}`);
});

test("check: a run still going whose test job already failed is judged for that job now: its verify run is dispatched at once", async () => {
  // ci's test shard failed early while an unrelated job that waits on a Mac pass ran 31 more minutes.
  const g = run({ conclusion: "success", head_sha: sha("g") });
  const n = run({ head_sha: sha("n"), status: "in_progress", conclusion: null });
  const jobs = [
    { id: n.id * 10, name: "npm test (ubuntu-latest, 3/14)", status: "completed", conclusion: "failure", completed_at: at(25), runner_id: 1, steps: [{ name: "npm test", conclusion: "failure" }] },
    { id: n.id * 10 + 1, name: "fast-record", status: "in_progress", conclusion: null, runner_id: 2, steps: [] },
  ];
  const logs = { [n.id]: TAP("x works", "test/x.test.ts") };
  const gh = fakeGitHub([n, g], logs, { jobsOf: { [n.id]: jobs } });
  const lines = [];
  await check("o/r", { workflows: ["ci"], minRedMinutes: 0 }, { a: gh, now: NOW, apply: true, log: (l) => lines.push(l), source: async () => src() });
  assert.ok(lines.some((l) => /culprit #11 .*revert pending: not yet reproduced/.test(l)), lines.join("\n"));
  assert.ok(lines.some((l) => /ci red at n{9} \(run \d+, failed 00:15Z\), red 25m/.test(l)), "red since its job failed, not since the run last changed");
  assert.deepEqual(gh.calls.filter((c) => c[0] === "post").map((c) => c[1]), ["/repos/o/r/git/refs", "/repos/o/r/actions/workflows/ci.yml/dispatches"], "the verify run now; a run still going isn't re-run");
  const cache = {};
  await runJobs((p) => fakeGitHub([], {}, { jobsOf: { [n.id]: jobs.slice(0, 1) } }).get(p), cache, "o/r", n);
  assert.equal(cache.runJobs, undefined, "a running run's list, every job listed so far finished, isn't kept: later jobs aren't created yet");
  // A job still running says nothing.
  const running = fakeGitHub([n, g], logs, { jobsOf: { [n.id]: jobs.map((j) => ({ ...j, status: "in_progress", conclusion: null })) } });
  lines.length = 0;
  await check("o/r", { workflows: ["ci"], minRedMinutes: 0 }, { a: running, now: NOW, apply: true, log: (l) => lines.push(l), source: async () => src() });
  assert.ok(lines.includes("o/r: main is not red") && !running.calls.some((c) => c[0] === "post"), lines.join("\n"));
  // A newer completed green supersedes it, and its jobs aren't read.
  const newer = fakeGitHub([run({ conclusion: "success", head_sha: sha("f") }), n, g], logs, { jobsOf: { [n.id]: jobs } });
  lines.length = 0;
  await check("o/r", { workflows: ["ci"], minRedMinutes: 0 }, { a: newer, now: NOW, apply: true, log: (l) => lines.push(l), source: async () => src() });
  assert.ok(lines.includes("o/r: main is not red") && !newer.calls.some((c) => c[1].includes(`/runs/${n.id}/jobs`)), lines.join("\n"));
});

test("analyse: a job a running run hasn't finished is neither failed nor passed there: its range and failures come from the runs that judged it", async () => {
  // Each push its own run. b (#11 breaks y) fails lint and e2e; e2e is slow.
  const lint = { name: "lint", status: "completed", conclusion: "failure", runner_id: 1, steps: [{ name: "lint", conclusion: "failure" }] };
  const e2e = { name: "e2e", status: "completed", conclusion: "failure", runner_id: 1, steps: [{ name: "e2e", conclusion: "failure" }] };
  const going = { ...e2e, status: "in_progress", conclusion: null, steps: [] };
  const g = run({ conclusion: "success", head_sha: sha("g") });
  const fails = (r) => ({ [r.id]: TAP("lints", "test/x.test.ts"), [`${r.id}.1`]: TAP("y works", "test/x.test.ts") });
  const judge = async (b, n, jobsOf) => {
    const gh = fakeGitHub([n, b, g], { ...fails(b), ...fails(n) }, { jobsOf });
    const lines = [];
    await check("o/r", { workflows: ["ci"], minRedMinutes: 0 }, { a: gh, now: NOW, apply: false, log: (l) => lines.push(l), source: async () => src() });
    return lines;
  };
  // b still running e2e, n finished red on both: e2e began after g, not after b.
  let b = run({ head_sha: sha("b"), status: "in_progress", conclusion: null });
  let n = run({ head_sha: sha("n") });
  let lines = await judge(b, n, { [b.id]: [{ ...lint, id: b.id * 10 }, { ...going, id: b.id * 10 + 1 }], [n.id]: [{ ...lint, id: n.id * 10 }, { ...e2e, id: n.id * 10 + 1 }] });
  assert.ok(lines.some((l) => /"y works": failing since n{9} \(run \d+\), passing at g{9}, 1 run, unconfirmed -> #11/.test(l)), lines.join("\n"));
  // n still running e2e, b finished red on both: e2e's failure at b still counts.
  b = run({ head_sha: sha("b") });
  n = run({ head_sha: sha("n"), status: "in_progress", conclusion: null });
  lines = await judge(b, n, { [b.id]: [{ ...lint, id: b.id * 10 }, { ...e2e, id: b.id * 10 + 1 }], [n.id]: [{ ...lint, id: n.id * 10 }, { ...going, id: n.id * 10 + 1 }] });
  assert.ok(lines.some((l) => /"y works": failing since b{9} \(run \d+\), passing at g{9}/.test(l)) && lines.some((l) => /"lints": failing since b{9}.*, 2 runs/.test(l)), lines.join("\n"));
});

test("check: a red run on infrastructure only blames nothing and re-runs its failed and cancelled jobs once", async () => {
  // Tandem's rollup says a cancelled job "cancelled, not judged" with title=infra (2026-11-26: #7039 was blamed for one).
  const g = run({ conclusion: "success", head_sha: sha("g") });
  const n = run({ head_sha: sha("n") });
  const lost = [{ id: n.id * 10, name: "test (windows-latest)", status: "completed", conclusion: "failure", runner_id: 1, steps: [{ name: "Every test job of this system passed", conclusion: "success" }] }];
  const gh = fakeGitHub([n, g], {}, { jobsOf: { [n.id]: lost } });
  const lines = [];
  await check("o/r", { workflows: ["ci"], minRedMinutes: 0 }, { a: gh, now: NOW, apply: true, log: (l) => lines.push(l), source: async () => src() });
  assert.ok(lines.some((l) => /on infrastructure only/.test(l)), lines.join("\n"));
  assert.deepEqual(gh.calls.filter((c) => c[0] === "post" || c[0] === "gql").map((c) => c[1]), [`/repos/o/r/actions/runs/${n.id}/rerun-failed-jobs`]);
  const again = fakeGitHub([{ ...n, run_attempt: 2 }, g], {}, { jobsOf: { [n.id]: lost } });
  await check("o/r", { workflows: ["ci"], minRedMinutes: 0 }, { a: again, now: NOW, apply: true, log() {}, source: async () => src() });
  assert.ok(!again.calls.some((c) => /rerun-failed-jobs/.test(c[1] ?? "")), "once: a second attempt is never re-run");
});

test("check: a red run's failed jobs past its first 100 are read: it is not called infrastructure, nor re-run as such", async () => {
  // A consuming app's main run had 200 jobs, and its four failed test jobs were all on page 2 (2026-11-28).
  const g = run({ conclusion: "success", head_sha: sha("g") });
  const n = run({ head_sha: sha("n") });
  const passed = Array.from({ length: 100 }, (_, i) => ({ id: 9000 + i, name: `shard ${i} / Tests`, status: "completed", conclusion: "success", runner_id: 1, steps: [] }));
  const failed = [{ id: n.id * 10, name: "npm test (ubuntu-latest, 3/14)", status: "completed", conclusion: "failure", runner_id: 1, steps: [{ name: "npm test", conclusion: "failure" }] }];
  const gh = fakeGitHub([n, g], { [n.id]: TAP("x works", "test/x.test.ts") }, { jobsOf: { [n.id]: (page) => (page === 1 ? passed : page === 2 ? failed : []) } });
  const lines = [];
  await check("o/r", { workflows: ["ci"], minRedMinutes: 0 }, { a: gh, now: NOW, apply: false, log: (l) => lines.push(l), source: async () => src() });
  assert.ok(!lines.some((l) => /on infrastructure only/.test(l)), lines.join("\n"));
  assert.ok(lines.some((l) => /red at/.test(l) && /1 failure/.test(l)), lines.join("\n"));
});

test("check: a red on infrastructure only is not re-run once a newer push of its workflow exists, running or not", async () => {
  // A consuming app's main run was re-run while a newer commit's ran: about 38 Mac jobs for nothing (2026-11-28).
  const g = run({ conclusion: "success", head_sha: sha("g") });
  const n = run({ head_sha: sha("n") });
  const newer = run({ status: "in_progress", conclusion: null, head_sha: sha("m") });
  const lost = [{ id: n.id * 10, name: "test (windows-latest)", status: "completed", conclusion: "failure", runner_id: 1, steps: [{ name: "Every test job of this system passed", conclusion: "success" }] }];
  const gh = fakeGitHub([newer, n, g], {}, { jobsOf: { [n.id]: lost, [newer.id]: [] } });
  const lines = [];
  await check("o/r", { workflows: ["ci"], minRedMinutes: 0 }, { a: gh, now: NOW, apply: true, log: (l) => lines.push(l), source: async () => src() });
  assert.ok(!gh.calls.some((c) => /rerun-failed-jobs/.test(c[1] ?? "")), lines.join("\n"));
  assert.ok(lines.some((l) => l.includes(`not re-running run ${n.id}: run ${newer.id}`)), lines.join("\n"));
  // rerunOnly too.
  const only = fakeGitHub([newer, n, g], {}, { jobsOf: { [n.id]: lost, [newer.id]: [] } });
  await check("o/r", { workflows: ["ci"] }, { a: only, now: NOW, apply: true, log() {}, source: async () => assert.fail("no clone"), rerunOnly: true });
  assert.ok(!only.calls.some((c) => /rerun-failed-jobs/.test(c[1] ?? "")));
});

test("check: a red is not re-run when main's ref is at a newer commit its workflow has a run at, though the run list missed it", async () => {
  // gatefold's App run 46915450757 (9aeee88d, 2026-12-02): at 17:07Z GitHub's run list for main's pushes still named it the
  // newest, though run 46930154067 had been running since 17:02 and 46931249527 was created at 17:04. It was re-run; the
  // re-run never started and sat queued about 20 h. Main's ref can't lag: it named the newer commit.
  const g = run({ conclusion: "success", head_sha: sha("g") });
  const n = run({ head_sha: sha("n"), head_branch: "main" });
  const newer = run({ status: "in_progress", conclusion: null, head_sha: sha("m"), head_branch: "main" });
  const lost = [{ id: n.id * 10, name: "test (windows-latest)", status: "completed", conclusion: "failure", runner_id: 1, steps: [{ name: "Every test job of this system passed", conclusion: "success" }] }];
  const stale = (over) => fakeGitHub([n, g], {}, { jobsOf: { [n.id]: lost }, head: sha("m"), atHead: [newer], ...over });
  let gh = stale();
  const lines = [];
  await check("o/r", { workflows: ["ci"], minRedMinutes: 0 }, { a: gh, now: NOW, apply: true, log: (l) => lines.push(l), source: async () => src() });
  assert.ok(!gh.calls.some((c) => /rerun-failed-jobs/.test(c[1] ?? "")), lines.join("\n"));
  assert.ok(lines.some((l) => l.includes(`not re-running run ${n.id}: main is at mmmmmmmmm now, where run ${newer.id} decides`)), lines.join("\n"));
  gh = stale();
  await check("o/r", { workflows: ["ci"] }, { a: gh, now: NOW, apply: true, log() {}, source: async () => assert.fail("no clone"), rerunOnly: true });
  assert.ok(!gh.calls.some((c) => /rerun-failed-jobs/.test(c[1] ?? "")), "rerunOnly too");
  // Main moved to a commit its workflow has no run at (a Markdown-only push its paths-ignore skips): nothing else decides.
  gh = stale({ atHead: [] });
  await check("o/r", { workflows: ["ci"], minRedMinutes: 0 }, { a: gh, now: NOW, apply: true, log() {}, source: async () => src() });
  assert.ok(gh.calls.some((c) => /rerun-failed-jobs/.test(c[1] ?? "")), "no run at main's head: re-run");
  // Main still at the red run's commit: re-run, and the head's runs aren't read.
  gh = stale({ head: sha("n") });
  await check("o/r", { workflows: ["ci"], minRedMinutes: 0 }, { a: gh, now: NOW, apply: true, log() {}, source: async () => src() });
  assert.ok(gh.calls.some((c) => /rerun-failed-jobs/.test(c[1] ?? "")) && !gh.calls.some((c) => /head_sha=/.test(c[1] ?? "")), "main at its commit: re-run");
  // The ref can't be read: as before, the run list alone decides.
  gh = stale({ head: null });
  await check("o/r", { workflows: ["ci"], minRedMinutes: 0 }, { a: gh, now: NOW, apply: true, log() {}, source: async () => src() });
  assert.ok(gh.calls.some((c) => /rerun-failed-jobs/.test(c[1] ?? "")), "an unreadable ref: re-run");
});

test("check: a red run is not verified on a branch once a newer push of its workflow exists, running or not", async () => {
  // A consuming app's main run was verified at its commit while a newer commit's run, which decides, was already running
  // (2026-11-28): a second full run of Mac jobs for nothing.
  const g = run({ conclusion: "success", head_sha: sha("g") });
  const n = run({ head_sha: sha("n") });
  const newer = run({ status: "in_progress", conclusion: null, head_sha: sha("m") });
  const gh = fakeGitHub([newer, n, g], { [n.id]: TAP("x works", "test/x.test.ts") }, { jobsOf: { [newer.id]: [] } });
  const lines = [];
  await check("o/r", { workflows: ["ci"], minRedMinutes: 0 }, { a: gh, now: NOW, apply: true, log: (l) => lines.push(l), source: async () => src() });
  assert.ok(!gh.calls.some((c) => c[0] === "post" && /dispatches|git\/refs/.test(c[1] ?? "")), lines.join("\n"));
  assert.ok(lines.some((l) => l.includes(`not verifying run ${n.id}: run ${newer.id}`)), lines.join("\n"));
});

test("check: red by run number but green by commit order is not red, and nothing is written", async () => {
  const g = run({ conclusion: "success", head_sha: sha("g") });
  const n = run({ conclusion: "success", head_sha: sha("n") });
  const b = run({ head_sha: sha("b") });
  const gh = fakeGitHub([b, n, g], { [b.id]: TAP("x works", "test/x.test.ts") });
  const lines = [];
  const order = async () => new Map([[sha("g"), 1], [sha("b"), 2], [sha("n"), 3]]);
  await check("o/r", { workflows: ["ci"], minRedMinutes: 0 }, { a: gh, now: NOW, apply: true, log: (l) => lines.push(l), source: async () => src({ order }) });
  assert.ok(lines.includes("o/r: main is not red"), lines.join("\n"));
  assert.ok(!gh.calls.some((c) => c[0] === "post" || c[0] === "gql"));
});

test("check: a repository with \"rerun\": false never re-runs a main run, and still verifies on a branch", async () => {
  const g = run({ conclusion: "success", head_sha: sha("g") });
  const n = run({ head_sha: sha("n") });
  const gh = fakeGitHub([n, g], { [n.id]: TAP("x works", "test/x.test.ts") });
  await check("o/r", { workflows: ["ci"], minRedMinutes: 0, rerun: false }, { a: gh, now: NOW, apply: true, log() {}, source: async () => src() });
  assert.ok(!gh.calls.some((c) => /rerun-failed-jobs/.test(c[1] ?? "")));
  assert.ok(gh.calls.some((c) => c[0] === "post" && /dispatches/.test(c[1])));
});

test("check: rerunOnly re-runs the failed jobs of a first red and does nothing else", async () => {
  const g = run({ conclusion: "success", head_sha: sha("g") });
  const n = run({ head_sha: sha("n") });
  const gh = fakeGitHub([n, g], {});
  await check("o/r", { workflows: ["ci"] }, { a: gh, now: NOW, apply: true, log() {}, source: async () => assert.fail("no clone"), rerunOnly: true });
  assert.deepEqual(gh.calls.filter((c) => c[0] !== "get" && c[0] !== "lines").map((c) => c[1]), [`/repos/o/r/actions/runs/${n.id}/rerun-failed-jobs`]);
});

test("check: a newer completed green run means main is not red, in one call", async () => {
  const red = run({});
  const gh = fakeGitHub([run({ conclusion: "success" }), red], {});
  const lines = [];
  await check("o/r", { workflows: ["ci"] }, { a: gh, now: NOW, apply: false, log: (l) => lines.push(l), source: async () => src() });
  assert.deepEqual(lines, ["o/r: main is not red"]);
  assert.equal(gh.calls.length, 1);
});

test("the revert body names each failure, where it began and why the PR", async () => {
  const g = run({ conclusion: "success", head_sha: sha("g") });
  const n = run({ head_sha: sha("n"), run_attempt: 2 });
  const r = await analyse("o/r", verdicts([n, g])[0], { a: fakeGitHub([n, g], { [n.id]: TAP("x works", "test/x.test.ts") }), src: src() });
  const [c] = culprits(r.results);
  const body = revertBody({ repo: "o/r", c, run: n, minutes: 12 });
  assert.match(body, /Automatic revert of #11 \(Breaks y\)/);
  assert.match(body, /`x works` \(test\/x\.test\.ts\): first failed in https:\/\/x\/run\/\d+ \(nnnnnnnnn\), passed in https:\/\/x\/run\/\d+ \(ggggggggg\); of the 3 pull requests between, #11 changed src\/y\.ts, 2 references from the failure/);
  assert.ok(body.endsWith(MARKER));
});

test("check: a revert GitHub refuses over a merge conflict is said once on its culprit and doesn't fail the tick", async () => {
  const g = run({ conclusion: "success", head_sha: sha("g") });
  const b = run({ head_sha: sha("b"), updated_at: at(35) });
  const n = run({ head_sha: sha("n"), updated_at: at(2) });
  const logs = { [b.id]: TAP("x works", "test/x.test.ts"), [n.id]: TAP("x works", "test/x.test.ts") };
  const tick = async (comments, error = "POST /graphql: gh: Merge conflict") => {
    const gh = fakeGitHub([n, b, g], logs, { comments });
    const gql = gh.graphql;
    gh.graphql = async (q, v) => (q.includes("revertPullRequest") ? Promise.reject(new Error(error)) : gql(q, v));
    const prev = process.exitCode;
    process.exitCode = undefined;
    try {
      await check("o/r", { workflows: ["ci"], minRedMinutes: 0 }, { a: gh, now: NOW, apply: true, log() {}, source: async () => src() });
      return { code: process.exitCode ?? 0, said: gh.calls.filter((c) => c[0] === "post" && c[1] === "/repos/o/r/issues/11/comments").map((c) => c[2].body) };
    } finally {
      process.exitCode = prev;
    }
  };
  const first = await tick([]);
  assert.equal(first.code, 0);
  assert.equal(first.said.length, 1);
  assert.ok(first.said[0].startsWith(CONFLICT_MARKER) && first.said[0].includes("conflicts with main"), first.said[0]);
  assert.deepEqual(await tick([{ body: first.said[0] }]), { code: 0, said: [] }, "said once");
  assert.deepEqual(await tick([], "POST /graphql: gh: Something else (HTTP 500)"), { code: 1, said: [] }, "any other refusal still fails the tick");
});

test("revert: apply opens it without auto-merge and comments the owner", async () => {
  const c = { pr: 11, subject: "Breaks y (#11)", failures: [] };
  const calls = [];
  const a = {
    get: async () => ({ node_id: "PR_node" }),
    post: async (p, b) => calls.push(["post", p, b]),
    graphql: async (q) => {
      calls.push(["gql", q.slice(0, 30)]);
      return { revertPullRequest: { revertPullRequest: { id: "N", number: 99, url: "https://x/pull/99" } } };
    },
  };
  const logs = [];
  assert.equal(await revert("ourostack/desk", c, { run: run(), minutes: 3, apply: false, a, log: (l) => logs.push(l) }), null);
  assert.equal(calls.length, 0);
  const made = await revert("ourostack/desk", c, { run: run(), minutes: 3, apply: true, a, log: (l) => logs.push(l) });
  assert.equal(made.number, 99);
  assert.ok(logs.some((l) => /a later tick merges it once its failures pass at its head/.test(l)));
  assert.deepEqual(calls.filter((x) => x[0] === "gql").length, 1, "the revert only, no auto-merge");
  assert.match(calls.at(-1)[2].body, /Owner: tooling coordinator \(session 4deb13bb\)/);
});

test("land: the tool's own revert gets auto-merge once its head's required checks are green, never with a failed check; where GitHub refuses auto-merge, it is merged", async () => {
  assert.equal(landable({ check_runs: [{ name: "ci checks", status: "completed", conclusion: "success" }] }, ["ci checks"]).ok, true);
  assert.match(landable({ check_runs: [] }, ["ci checks"]).why, /waiting for ci checks/);
  assert.match(landable({ check_runs: [{ name: "ci checks", status: "completed", conclusion: "success" }, { name: "x", status: "completed", conclusion: "failure" }] }, ["ci checks"]).why, /failed/);
  assert.equal(landable({ check_runs: [{ name: "a", status: "in_progress" }] }, null).ok, false);
  const mine = { number: 99, node_id: "R99", title: 'Revert "Breaks y" (#11)', body: `x\n${MARKER}`, head: { ref: "revert-11-breaks", sha: sha("h") } };
  const other = { number: 98, title: "Revert something", body: "by hand", head: { ref: "revert-5-x", sha: sha("i") } };
  const green = { checks: { [sha("h")]: { check_runs: [{ name: "ci checks", status: "completed", conclusion: "success" }] } } };
  // Auto-merge, which a merge queue takes as joining it (a merge call there is refused, HTTP 405) and rearm-merges keeps
  // up to date with a base that must be.
  const gh = fakeGitHub([], {}, green);
  await landReverts("o/r", [mine, other], { a: gh, required: ["ci checks"], apply: true, log() {} });
  assert.deepEqual(gh.calls.filter((c) => c[0] === "gql").map((c) => ({ ...c[2], b: undefined })), [{ id: "R99", sha: sha("h"), h: 'Revert "Breaks y" (#11) (#99)', b: undefined }], "a revert someone else opened is theirs to merge; armed on the head judged, so a later push leaves it off");
  assert.equal(gh.calls.filter((c) => c[0] === "put").length, 0);
  // A pull request GitHub can merge now takes no auto-merge ("clean status"), nor does a repository without it.
  for (const refusal of ["Pull request is in clean status", "Pull request Auto merge is not allowed for this repository", "Pull request Protected branch rules not configured for this branch"]) {
    const now = fakeGitHub([], {}, green);
    now.graphql = async (q, v) => (now.calls.push(["gql", q.slice(0, 40), v]), Promise.reject(new Error(`POST /graphql: ${refusal}`)));
    await landReverts("o/r", [mine], { a: now, required: ["ci checks"], apply: true, log() {} });
    const put = now.calls.find((c) => c[0] === "put");
    assert.equal(put?.[1], "/repos/o/r/pulls/99/merge", refusal);
    assert.deepEqual({ ...put[2], commit_message: undefined }, { merge_method: "squash", sha: sha("h"), commit_title: 'Revert "Breaks y" (#11) (#99)', commit_message: undefined });
  }
});

// A proven revert's head and its check runs, answered a page of 100 at a time.
const landPr = { number: 99, node_id: "R99", title: 'Revert "Breaks y" (#11)', body: `x\n${MARKER}`, head: { ref: "revert-11-breaks", sha: sha("h") } };
const checkRun = (name, conclusion, mins, over = {}) => ({ name, status: "completed", conclusion, started_at: at(mins), ...over });
const paged = (all, comments = []) => {
  const gh = fakeGitHub([], {}, { comments });
  const get = gh.get;
  gh.get = async (p) => {
    const m = /\/commits\/\w+\/check-runs\?per_page=100&page=(\d+)/.exec(p);
    if (!m) return get(p);
    gh.calls.push(["get", p]);
    return { check_runs: all.slice((m[1] - 1) * 100, m[1] * 100) };
  };
  return gh;
};
const armed = (gh) => gh.calls.some((c) => c[0] === "gql" && c[2]?.h);
const landsWith = async (runs, required = ["ci checks"]) => {
  const gh = paged([...runs, checkRun("ci checks", "success", 5)]);
  await landReverts("o/r", [landPr], { a: gh, required, apply: true, log() {} });
  return armed(gh);
};

test("land: each check is judged by its newest run across the head's suites and pages, and a revert a failed check holds says so once", async () => {
  const pr = landPr;
  // An old verify suite's cancelled shard, replaced by a later pass of the same check: green.
  let gh = paged([checkRun("npm test (ubuntu-latest, 3/14)", "cancelled", 40), checkRun("npm test (ubuntu-latest, 3/14)", "success", 10), checkRun("ci checks", "success", 5)]);
  await landReverts("o/r", [pr], { a: gh, required: ["ci checks"], apply: true, log() {} });
  assert.ok(armed(gh), "the newest run of each check counts");
  // 136 check runs: one failed on the second page holds it, and says so once.
  const many = [...Array.from({ length: 135 }, (_, i) => checkRun(`job ${i}`, "success", 20)), checkRun("ci checks", "success", 5)];
  many[120] = checkRun("job 120", "failure", 20);
  gh = paged(many);
  const lines = [];
  await landReverts("o/r", [pr], { a: gh, required: ["ci checks"], apply: true, log: (l) => lines.push(l) });
  const said = gh.calls.filter((c) => c[0] === "post" && c[1] === "/repos/o/r/issues/99/comments").map((c) => c[2].body);
  assert.ok(!armed(gh) && lines.includes("o/r: revert #99 not merged yet: a check failed") && said.length === 1, lines.join("\n"));
  assert.ok(said[0].startsWith("Held, not merged: each failure it reverts for passed at this head (hhhhhhhhh), but `job 120` failed there") && said[0].endsWith(`<!-- auto-revert held: checks ${sha("h")} -->`), said[0]);
  gh = paged(many, [{ body: said[0] }]);
  await landReverts("o/r", [pr], { a: gh, required: ["ci checks"], apply: true, log() {} });
  assert.ok(!gh.calls.some((c) => c[0] === "post"), "said once");
});

// A verify run dispatched at the head skips the jobs its workflow runs on pull_request only, and its skipped check run of
// one stands for nothing, listed after the pull_request run's or before it.
const skippedAfter = (conclusion) => [[checkRun("e2e", conclusion, 40), checkRun("e2e", "skipped", 10)], [checkRun("e2e", "skipped", 10), checkRun("e2e", conclusion, 40)]];
test("land: a verify run's skipped job after the pull_request run's failure of it still holds the revert", async () => {
  for (const runs of skippedAfter("failure")) assert.equal(await landsWith(runs), false);
});

test("land: a verify run's skipped job after the pull_request run's pass of it doesn't hold the revert", async () => {
  for (const runs of skippedAfter("success")) assert.equal(await landsWith(runs, ["ci checks", "e2e"]), true, "e2e, a required check, passed");
});

test("land: two runs of a check started at the same moment: the higher id is the newer, whichever is listed first", async () => {
  const one = (c) => checkRun("e2e", c, 10, { id: 1 });
  const two = (c) => checkRun("e2e", c, 10, { id: 2 });
  assert.equal(await landsWith([one("failure"), two("success")]), true);
  assert.equal(await landsWith([two("success"), one("failure")]), true);
  assert.equal(await landsWith([one("success"), two("failure")]), false);
  assert.equal(await landsWith([two("failure"), one("success")]), false);
});

test("checkFailures: null unless every failed check is a run here and all it failed reads as the code's", async () => {
  const r = run({ event: "pull_request", head_sha: sha("h") });
  const lint = { id: r.id * 10, name: "lint", status: "completed", conclusion: "failure", runner_id: 1, steps: [{ name: "lint", conclusion: "failure" }] };
  const shard = { id: r.id * 10 + 1, name: "npm test (ubuntu-latest, 3/14)", status: "completed", conclusion: "cancelled", runner_id: 1, steps: [{ name: "npm test", conclusion: "cancelled" }] };
  const files = new Set(["test/clock.test.ts"]);
  const failed = (name, n) => ({ name, status: "completed", conclusion: "failure", details_url: `https://github.com/o/r/actions/runs/${r.id}/job/${r.id * 10 + n}` });
  const at_ = (jobs) => fakeGitHub([r], { [`job:${lint.id}`]: TAP("the clock is pinned", "test/clock.test.ts") }, { jobsOf: { [r.id]: jobs } });
  const got = await checkFailures("o/r", { check_runs: [failed("lint", 0)] }, { a: at_([lint]), files });
  assert.deepEqual(got.map((f) => f.key), ["test/clock.test.ts :: the clock is pinned"]);
  assert.equal(await checkFailures("o/r", { check_runs: [failed("lint", 0), { name: "Another app", status: "completed", conclusion: "failure", details_url: "https://ci.example.com/build/7" }] }, { a: at_([lint]), files }), null, "a check that isn't a run here");
  assert.equal(await checkFailures("o/r", { check_runs: [failed("lint", 0)] }, { a: at_([lint, shard]), files }), null, "a cancelled shard beside the failure found");
  const unread = at_([lint, { ...shard, conclusion: "failure", steps: [{ name: "npm test", conclusion: "failure" }] }]);
  unread.lines = (p) => (/jobs\/(\d+)\//.exec(p)[1] === String(shard.id) ? (async function* () { throw new Error("HTTP 502"); })() : (async function* () { yield* TAP("the clock is pinned", "test/clock.test.ts"); })());
  assert.equal(await checkFailures("o/r", { check_runs: [failed("lint", 0)] }, { a: unread, files }), null, "a log it couldn't read");
});

test("land: one revert GitHub won't merge is logged with its error, and the others still land", async () => {
  const pr = (n, s) => ({ number: n, node_id: `R${n}`, title: `Revert "Breaks ${n}" (#${n - 50})`, body: `x\n${MARKER}`, head: { ref: `revert-${n - 50}-breaks`, sha: sha(s) } });
  const ok = { check_runs: [{ name: "ci checks", status: "completed", conclusion: "success" }] };
  const gh = fakeGitHub([], {}, { checks: { [sha("h")]: ok, [sha("i")]: ok } });
  gh.graphql = async (q, v) => {
    gh.calls.push(["gql", q.slice(0, 40), v]);
    if (v.id === "R98") throw new Error("POST /graphql: Pull request is in clean status");
    return {};
  };
  gh.put = async (p) => {
    gh.calls.push(["put", p]);
    throw new Error(`PUT ${p}: Changes must be made through the merge queue (HTTP 405)`);
  };
  const lines = [];
  await landReverts("o/r", [pr(98, "h"), pr(99, "i")], { a: gh, required: ["ci checks"], apply: true, log: (l) => lines.push(l) });
  assert.ok(lines.includes("o/r: revert #98 not landed this tick: HTTP 405 (PUT /repos/o/r/pulls/98/merge: Changes must be made through the merge queue (HTTP 405)); the next tick tries again"), lines.join("\n"));
  assert.ok(gh.calls.some((c) => c[0] === "gql" && c[2].id === "R99"), "the next revert still lands");
  // A hold that throws is that revert's alone too.
  const held = fakeGitHub([], {}, { checks: { [sha("i")]: ok } });
  const said = [];
  await landReverts("o/r", [pr(98, "h"), pr(99, "i")], { a: held, required: ["ci checks"], apply: true, log: (l) => said.push(l), hold: async (p) => (p.number === 98 ? Promise.reject(new Error("GET /x: Not Found (HTTP 404)")) : null) });
  assert.ok(said.some((l) => /revert #98 not landed this tick: HTTP 404/.test(l)) && held.calls.some((c) => c[0] === "gql" && c[2].id === "R99"), said.join("\n"));
});

test("land: a revert whose own checks fail only with main's known failures, none its culprit's, lands over them", async () => {
  // Tandem's #4641 (reverting #4635) waited 33 minutes: its gate failed on #4640's clock test, red on main without it.
  const known = knownOnMain([{ results: [
    { failure: { key: "test/compose.test.ts :: the @ picker offers the chat's members" }, blame: { pr: 4635 } },
    { failure: { key: "site/browser.test.mjs :: every use of the real clock is pinned" }, blame: { pr: 4640 } },
    { failure: { key: "test/x.test.ts :: a flake" }, blame: null },
  ] }]);
  const gate = { key: "job pr gate :: Every pull request job", test: null, job: "pr gate" };
  const clock = { key: "site/browser.test.mjs :: every use of the real clock is pinned", test: "every use of the real clock is pinned", job: "npm test" };
  assert.equal(onlyKnown([clock], known, 4635), true);
  assert.equal(onlyKnown([clock, gate], known, 4635), false, "a gate's own failure counts unless runFailures dropped it as a gate over a failed need (isGate)");
  assert.equal(onlyKnown([clock, { key: "test/compose.test.ts :: the @ picker offers the chat's members", test: "x" }], known, 4635), false, "never over its own culprit's failure: then it doesn't fix main");
  assert.equal(onlyKnown([{ key: "test/new.test.ts :: something else", test: "y" }], known, 4635), false, "never over a failure main doesn't have");
  assert.equal(onlyKnown([], known, 4635), false, "nothing of its own to judge");
  assert.equal(onlyKnown([{ key: "test/x.test.ts :: a flake", test: "a flake" }], known, 4635), true, "a known flake on main");
  // landReverts: a failed gate, still nothing running, merges only with failuresOf saying so.
  const mine = { number: 4641, title: 'Revert "Everyone in @" (#4635)', body: `x\n${MARKER}`, head: { ref: "revert-4635-everyone", sha: sha("h") } };
  const checks = { check_runs: [
    { name: "pr gate", status: "completed", conclusion: "failure", details_url: "https://github.com/o/r/actions/runs/7/job/70" },
    { name: "npm test (ubuntu-latest, 2/5)", status: "completed", conclusion: "failure", details_url: "https://github.com/o/r/actions/runs/7/job/71" },
  ] };
  const gh = fakeGitHub([], {}, { checks: { [sha("h")]: checks } });
  await landReverts("o/r", [mine], { a: gh, required: ["pr gate"], apply: true, log() {}, known, failuresOf: async () => [clock] });
  // Merged, not armed: auto-merge never merges over a failed required check.
  const merged = (x) => x.calls.filter((c) => c[0] === "put").map((c) => [c[1], c[2].sha]);
  assert.deepEqual(merged(gh), [["/repos/o/r/pulls/4641/merge", sha("h")]]);
  assert.ok(!gh.calls.some((c) => c[0] === "gql"), "not armed");
  // One armed before is merged the same way, not left behind its auto-merge.
  const armed = fakeGitHub([], {}, { checks: { [sha("h")]: checks } });
  await landReverts("o/r", [{ ...mine, auto_merge: { merge_method: "squash" } }], { a: armed, required: ["pr gate"], apply: true, log() {}, known, failuresOf: async () => [clock] });
  assert.deepEqual(merged(armed), [["/repos/o/r/pulls/4641/merge", sha("h")]]);
  const held = fakeGitHub([], {}, { checks: { [sha("h")]: checks } });
  await landReverts("o/r", [mine], { a: held, required: ["pr gate"], apply: true, log() {}, known, failuresOf: async () => [{ key: "test/new.test.ts :: y", test: "y" }] });
  assert.equal(held.calls.filter((c) => c[0] === "gql" || c[0] === "put").length, 0);
  const running = fakeGitHub([], {}, { checks: { [sha("h")]: { check_runs: [...checks.check_runs, { name: "x", status: "in_progress" }] } } });
  await landReverts("o/r", [mine], { a: running, required: ["pr gate"], apply: true, log() {}, known, failuresOf: async () => [clock] });
  assert.equal(running.calls.filter((c) => c[0] === "gql" || c[0] === "put").length, 0, "not while a check still runs");
});

test("land: a revert that fails only main's known failures, with its failure's shard cancelled, merges only once its head's verify run passed that failure; one that showed nothing gets one more try, then a comment", async () => {
  // A consuming app, 2026-12-02: a revert's ci failed a lint job with only main's known failures, and fail-fast cancelled the
  // shard that runs the window test it reverted for. It merged over the known failures, and main still failed the test.
  const F = { key: "test/window.test.ts :: the window opens", test: "the window opens", file: "test/window.test.ts", job: "npm test (ubuntu-latest)" };
  const clock = { key: "site/browser.test.mjs :: every use of the real clock is pinned", test: "every use of the real clock is pinned", file: "site/browser.test.mjs", job: "lint" };
  const known = new Map([[F.key, 21], [clock.key, 22]]);
  const red = run({ head_sha: sha("p") });
  const pr = { number: 99, node_id: "R", title: 'Revert "Opens windows" (#21)', body: `x\n${MARKER}`, head: { ref: "revert-21-opens", sha: sha("h") } };
  const checks = { check_runs: [
    { name: "lint", status: "completed", conclusion: "failure", details_url: "https://github.com/o/r/actions/runs/7/job/70" },
    { name: "npm test (ubuntu-latest, 3/14)", status: "completed", conclusion: "cancelled", details_url: "https://github.com/o/r/actions/runs/7/job/71" },
  ] };
  // A verify run at the revert's head, with its jobs: [name, conclusion, log], each job its own log.
  const at = (conclusion, jobs, over = {}) => {
    const r = run({ event: "workflow_dispatch", head_branch: `auto-revert/verify-${"h".repeat(12)}`, head_sha: sha("h"), conclusion, ...over });
    const js = jobs.map(([name, c], i) => ({ id: r.id * 10 + i, name, status: "completed", conclusion: c, steps: [{ name: "test", conclusion: c }] }));
    return { runs: [r], jobsOf: { [r.id]: js }, logs: Object.fromEntries(jobs.map(([, , log], i) => [`job:${js[i].id}`, log ?? []])) };
  };
  const both = (...vs) => ({ runs: vs.flatMap((v) => v.runs), jobsOf: Object.assign({}, ...vs.map((v) => v.jobsOf)), logs: Object.assign({}, ...vs.map((v) => v.logs)) });
  const land = async (v = null, comments = []) => {
    const gh = fakeGitHub([], v?.logs ?? {}, { checks: { [sha("h")]: checks }, dispatched: v?.runs ?? [], jobsOf: v?.jobsOf ?? {}, comments });
    const lines = [];
    const hold = (p) => revertProof("o/r", p, 21, red, [F], { a: gh, files: new Set([F.file, clock.file]), apply: true, log: (l) => lines.push(l) });
    await landReverts("o/r", [pr], { a: gh, required: [], apply: true, log: (l) => lines.push(l), known, failuresOf: async () => [clock], hold });
    const did = (re) => gh.calls.some((c) => !["get", "lines", "query"].includes(c[0]) && re.test(`${c[0]} ${c[1]}`));
    const posted = gh.calls.filter((c) => c[0] === "post" && /comments$/.test(c[1])).map((c) => c[2].body);
    return { lines, merged: did(/^(put .*\/merge|gql )/), closed: gh.calls.find((c) => c[0] === "patch")?.[2], dispatched: did(/dispatches$/), reran: did(/rerun-failed-jobs$/), comment: posted[0] };
  };
  let t = await land();
  assert.ok(!t.merged && t.dispatched, t.lines.join("\n"));
  assert.ok(t.lines.includes("o/r: revert #99 not merged yet: `the window opens` (test/window.test.ts) hasn't passed on its head's verify run"), t.lines.join("\n"));
  // Passed in the second job's own log: auto-merge on.
  t = await land(at("success", [["lint", "success", [`ok 1 - ${clock.test}`]], ["npm test (ubuntu-latest, 3/14)", "success", ["ok 4 - the window opens"]]]));
  assert.ok(t.merged && !t.dispatched, t.lines.join("\n"));
  // Fail-fast there too: another job failed and the failure's shard was cancelled. Not a pass: its failed jobs run once more.
  const failFast = (over) => at("failure", [["lint", "failure", TAP(clock.test, clock.file)], ["npm test (ubuntu-latest, 3/14)", "cancelled"]], over);
  t = await land(failFast());
  assert.ok(!t.merged && !t.closed && !t.dispatched && t.reran, t.lines.join("\n"));
  assert.ok(t.lines.some((l) => /not merged yet: `the window opens` .* hasn't passed on its head's verify run \(https:\/\/x\/run\/\d+\); trying once more/.test(l)), t.lines.join("\n"));
  // The second try showed nothing either: no third, and one comment on the revert naming the run, never one a tick.
  const second = failFast({ run_attempt: 2 });
  t = await land(second);
  assert.ok(!t.merged && !t.dispatched && !t.reran, t.lines.join("\n"));
  const url = second.runs[0].html_url;
  assert.ok(t.lines.some((l) => l.includes(`hasn't passed in 2 tries at its head; the last: ${url}`)), t.lines.join("\n"));
  assert.ok(t.comment.startsWith(`Held, not merged: ci.yml ran twice at this revert's head (hhhhhhhhh) and never showed \`the window opens\` (test/window.test.ts) passing (${url}). Run it again (\`gh run rerun ${second.runs[0].id} --failed -R o/r\`) and the next tick reads it, or run it at hhhhhhhhh yourself and merge this pull request by hand.`), t.comment);
  assert.ok(t.comment.endsWith(`<!-- auto-revert held: retries ${sha("h")} -->`), t.comment);
  t = await land(second, [{ body: t.comment }]);
  assert.ok(!t.comment && !t.merged, "said once");
  // A verify run cancelled whole is dispatched once more; after two, it is said instead.
  const cancelled = () => at("cancelled", [["npm test (ubuntu-latest, 3/14)", "cancelled"]]);
  t = await land(cancelled());
  assert.ok(!t.merged && t.dispatched && !t.comment, t.lines.join("\n"));
  t = await land(both(cancelled(), cancelled()));
  assert.ok(!t.merged && !t.dispatched && t.comment.includes(`never showed \`the window opens\` (test/window.test.ts) passing. Run it again (\`gh workflow run ci.yml --ref auto-revert/verify-${"h".repeat(12)} -R o/r\`)`), t.comment);
  // It failed there: the revert doesn't fix it, so #21 isn't its cause; its data keeps that, for attribution.
  t = await land(at("failure", [["npm test (ubuntu-latest, 3/14)", "failure", TAP(F.test, F.file)]]));
  assert.ok(!t.merged && t.closed?.state === "closed", t.lines.join("\n"));
  assert.match(t.comment, /^Closed, not merged: `the window opens` \(test\/window\.test\.ts\) still failed when its workflow ran at this revert's head \(https:\/\/x\/run\/\d+\), so reverting #21 doesn't fix it and #21 isn't its cause\./);
});

// revertProof alone: the red run at p, its culprit's parent at g, the revert's head at h.
const proofRed = () => run({ head_sha: sha("p") });
const proofPr = { number: 99, title: 'Revert "Adds x" (#21)', body: "", head: { ref: "revert-21-adds", sha: sha("h") } };
// A verify run at h: its conclusion and jobs, [name, conclusion, log, steps].
const verifyAt = (conclusion, jobs, over = {}) => {
  const r = run({ event: "workflow_dispatch", head_branch: `auto-revert/verify-${"h".repeat(12)}`, head_sha: sha("h"), conclusion, ...over });
  const js = jobs.map(([name, c, , steps], i) => ({ id: r.id * 10 + i, name, status: "completed", conclusion: c, steps: steps ?? [{ name: "test", conclusion: c }] }));
  return { r, jobsOf: { [r.id]: js }, logs: Object.fromEntries(jobs.map(([, , log], i) => [`job:${js[i].id}`, log ?? []])) };
};
const prove = async (f, v, { source = null, gh = null, comments = [], prRuns = [], files = new Set(), culprit = sha("p") } = {}) => {
  const a = gh ?? fakeGitHub([], v?.logs ?? {}, { dispatched: v ? [v.r] : [], jobsOf: v?.jobsOf ?? {}, comments, prRuns });
  const lines = [];
  const got = await revertProof("o/r", proofPr, 21, proofRed(), [f], { a, files, src: source, parent: source ? sha("g") : null, culpritSha: source ? culprit : null, apply: true, log: (l) => lines.push(l) });
  return { got, lines, a, posted: a.calls.filter((c) => c[0] === "post").map((c) => [c[1], c[2]]) };
};

test("proof: a test or job its culprit added is gone at its revert's head: the jobs that ran it passing, or the whole run passing once the job is gone, prove it", async () => {
  const F = { key: "test/new.test.ts :: the new case", test: "the new case", file: "test/new.test.ts", job: "npm test (ubuntu-latest)" };
  const wf = ".github/workflows/ci.yml";
  const yml = "jobs:\n  t:\n    name: npm test\n    steps:\n      - run: npm test\n";
  const at = (g, p) => ({ read: async (sha_, path) => ({ [sha("g")]: g, [sha("p")]: p })[sha_]?.[path] ?? null });
  const test = `test("${F.test}", () => {});\n`;
  // Its shard passed, and its log can't show the case (the revert took it away).
  const shard = verifyAt("success", [["npm test (ubuntu-latest, 3/14)", "success", ["ok 1 - another case"]]]);
  assert.equal((await prove(F, shard, { source: at({ [wf]: yml }, { [wf]: yml, [F.file]: test }) })).got, null, "the file is new");
  assert.equal((await prove(F, shard, { source: at({ [wf]: yml, [F.file]: "// none yet\n" }, { [wf]: yml, [F.file]: test }) })).got, null, "the case is new");
  const there = await prove(F, shard, { source: at({ [wf]: yml, [F.file]: test }, { [wf]: yml, [F.file]: test }) });
  assert.match(there.got?.why ?? "", /hasn't passed on its head's verify run/, "a case its parent had must show passing");
  // The job is new: the run passing whole proves it; a run that failed doesn't.
  const lint = (c) => verifyAt(c, [["lint", c]]);
  const jobNew = at({ [wf]: "jobs:\n  lint:\n    steps:\n      - run: lint\n" }, { [wf]: yml, [F.file]: test });
  assert.equal((await prove(F, lint("success"), { source: jobNew })).got, null);
  assert.ok((await prove(F, lint("failure"), { source: jobNew })).got, "not a pass");
  // Judged at the culprit's own commit (c), not the red one (p): a case a later pull request added is not the culprit's,
  // and a file the culprit's commit can't be read at is no proof it was added.
  const three = (g, c, p) => ({ read: async (sha_, path) => ({ [sha("g")]: g, [sha("c")]: c, [sha("p")]: p })[sha_]?.[path] ?? null });
  const later = three({ [wf]: yml }, { [wf]: yml }, { [wf]: yml, [F.file]: test });
  assert.ok((await prove(F, shard, { source: later, culprit: sha("c") })).got, "a later pull request added it");
  const unread = three({ [wf]: yml }, { [wf]: yml, [F.file]: test }, { [wf]: yml, [F.file]: test });
  assert.equal((await prove(F, shard, { source: unread, culprit: sha("c") })).got, null, "the culprit added it");
  // Each of its jobs is judged: one the culprit added is proven by the run passing, one it had must show the case.
  const two = { ...F, key: "test/x.test.ts :: x works", test: "x works", file: "test/x.test.ts", jobs: ["npm test (ubuntu-latest)", "e2e"] };
  const both = "jobs:\n  t:\n    name: npm test\n    steps:\n      - run: npm test\n  e2e:\n    steps:\n      - run: e2e\n";
  const e2eNew = three({ [wf]: yml, [two.file]: 'test("x works")' }, { [wf]: both, [two.file]: 'test("x works")' }, { [wf]: both, [two.file]: 'test("x works")' });
  const run2 = (log) => verifyAt("success", [["npm test (ubuntu-latest, 3/14)", "success", log]]);
  assert.equal((await prove(two, run2(["ok 1 - x works"]), { source: e2eNew, culprit: sha("c") })).got, null, "e2e is new, gone at the head; npm test showed it");
  assert.ok((await prove(two, run2(["ok 1 - another case"]), { source: e2eNew, culprit: sha("c") })).got, "npm test was there before: it must show the case");
});

test("proof: the workflow at a revert's head the clone lacks is read at the red commit: a job it lets fail is no failure there", async () => {
  const F = { key: "test/x.test.ts :: x works", test: "x works", file: "test/x.test.ts", job: "npm test (ubuntu-latest)" };
  const yml = "jobs:\n  probe:\n    continue-on-error: true\n    steps:\n      - run: probe\n  t:\n    name: npm test\n    steps:\n      - run: npm test\n";
  const test = `test("${F.test}", () => {});\n`;
  const source = { read: async (s_, p) => (s_ === sha("h") ? null : { ".github/workflows/ci.yml": yml, [F.file]: test }[p] ?? null) };
  const v = verifyAt("failure", [["probe", "failure", TAP(F.test, F.file)], ["npm test (ubuntu-latest, 3/14)", "success", ["ok 4 - x works"]]]);
  const t = await prove(F, v, { source, files: new Set([F.file]) });
  assert.equal(t.got, null, t.lines.join("\n"));
});

test("proof: the revert's own pull_request run that passed it proves it; a refused dispatch and a job that runs on push only are each said once, and the revert stays held", async () => {
  const F = { key: "test/x.test.ts :: x works", test: "x works", file: "test/x.test.ts", job: "npm test (ubuntu-latest)" };
  const own = verifyAt("success", [["npm test (ubuntu-latest, 3/14)", "success", ["ok 4 - x works"]]], { event: "pull_request", head_branch: "revert-21-adds" });
  let t = await prove(F, null, { gh: fakeGitHub([], own.logs, { prRuns: [own.r], jobsOf: own.jobsOf }) });
  assert.equal(t.got, null, t.lines.join("\n"));
  assert.ok(!t.posted.some(([p]) => /dispatches$|git\/refs$/.test(p)), "nothing dispatched");
  // No workflow_dispatch trigger: one comment naming it and the next step, and no dispatch on a later tick.
  const refusing = (msg, comments = []) => {
    const gh = fakeGitHub([], {}, { comments });
    gh.post = async (p, b) => {
      gh.calls.push(["post", p, b]);
      if (/dispatches$/.test(p) && /422/.test(msg)) throw new Error(`POST ${p}: ${msg}`);
      if (/git\/refs$/.test(p) && /403/.test(msg)) throw new Error(`POST ${p}: ${msg}`);
    };
    return gh;
  };
  const no = "Workflow does not have 'workflow_dispatch' trigger (HTTP 422)";
  t = await prove(F, null, { gh: refusing(no) });
  const [where, said] = t.posted.find(([p]) => /comments$/.test(p));
  assert.equal(where, "/repos/o/r/issues/99/comments");
  assert.ok(said.body.startsWith(`Held, not merged: GitHub refused to run ci.yml at this revert's head (hhhhhhhhh), so nothing can show \`x works\` (test/x.test.ts) passing there: POST /repos/o/r/actions/workflows/ci.yml/dispatches: ${no}. Next: add \`workflow_dispatch:\` to the \`on:\` of \`.github/workflows/ci.yml\`, then update this branch (\`gh pr update-branch 99 -R o/r\`)`), said.body);
  assert.match(t.got.why, /GitHub refused the dispatch/);
  t = await prove(F, null, { gh: refusing(no, [{ body: said.body }]) });
  assert.ok(!t.posted.length && /GitHub refuses the dispatch/.test(t.got.why), "neither tried again nor said again");
  t = await prove(F, null, { gh: refusing("Resource not accessible by integration (HTTP 403)") });
  assert.ok(t.posted.some(([p, b]) => /comments$/.test(p) && /HTTP 403\)\. Next: give the token auto-revert writes with/.test(b.body)), JSON.stringify(t.posted));
  // A job its workflow runs on push only is skipped when dispatched: said once, held, no second try.
  const skipped = verifyAt("success", [["npm test (ubuntu-latest)", "skipped"]]);
  t = await prove(F, skipped);
  assert.ok(t.got && t.posted.length === 1 && /was skipped when ci\.yml ran at this revert's head .*: its `if:` skips it on a dispatched run/.test(t.posted[0][1].body), JSON.stringify(t.posted));
  t = await prove(F, skipped, { comments: [{ body: t.posted[0][1].body }] });
  assert.ok(t.got && !t.posted.length, "said once");
  // Skipped because a job it needs failed: that is tried once more, not said.
  t = await prove(F, verifyAt("failure", [["build", "failure"], ["npm test (ubuntu-latest)", "skipped"]]));
  assert.ok(t.got && t.posted.length === 1 && /rerun-failed-jobs$/.test(t.posted[0][0]), JSON.stringify(t.posted));
});

test("proof: the revert's own pull_request run is read whatever its verify run did, and nothing is said on the revert while that run is still going", async () => {
  const F = { key: "test/x.test.ts :: x works", test: "x works", file: "test/x.test.ts", job: "npm test (ubuntu-latest)" };
  const pass = verifyAt("success", [["npm test (ubuntu-latest, 3/14)", "success", ["ok 4 - x works"]]], { event: "pull_request", head_branch: "revert-21-adds" });
  const with_ = (v, pr, over = {}) => fakeGitHub([], { ...v?.logs, ...pr.logs }, { dispatched: v ? [v.r] : [], prRuns: [pr.r], jobsOf: { ...v?.jobsOf, ...pr.jobsOf }, ...over });
  // Its verify run skipped the job (push only), or tried twice and never showed it: its pull_request run passing proves it.
  for (const v of [verifyAt("success", [["npm test (ubuntu-latest)", "skipped"]]), verifyAt("failure", [["npm test (ubuntu-latest, 3/14)", "cancelled"]], { run_attempt: 2 })]) {
    const t = await prove(F, null, { gh: with_(v, pass) });
    assert.equal(t.got, null, t.lines.join("\n"));
    assert.ok(!t.posted.length, "nothing said, nothing run again");
  }
  // Its verify run failing it still closes the revert, whatever its pull_request run did.
  const t = await prove(F, null, { gh: with_(verifyAt("failure", [["npm test (ubuntu-latest, 3/14)", "failure", TAP(F.test, F.file)]]), pass), files: new Set([F.file]) });
  assert.ok(t.got?.closed, t.lines.join("\n"));
  // Its pull_request run still going, with no workflow_dispatch to fall back on: no "refused" comment yet.
  const going = verifyAt(null, [], { event: "pull_request", head_branch: "revert-21-adds", status: "in_progress" });
  const gh = with_(null, going);
  gh.post = async (p, b) => {
    gh.calls.push(["post", p, b]);
    if (/dispatches$/.test(p)) throw new Error(`POST ${p}: Workflow does not have 'workflow_dispatch' trigger (HTTP 422)`);
  };
  const w = await prove(F, null, { gh });
  assert.ok(!w.posted.some(([p_]) => /comments$/.test(p_)) && w.got.why.endsWith(`its pull_request run is still going (${going.r.html_url})`), JSON.stringify(w));
});

test("proof: a verify run GitHub won't re-run is dispatched once more instead, and a refusal then is said once, never tried again in silence", async () => {
  const F = { key: "test/x.test.ts :: x works", test: "x works", file: "test/x.test.ts", job: "npm test (ubuntu-latest)" };
  const cancelled = verifyAt("failure", [["npm test (ubuntu-latest, 3/14)", "cancelled"]]);
  const posting = (v, refuse, comments = []) => {
    const gh = fakeGitHub([], v.logs, { dispatched: [v.r], jobsOf: v.jobsOf, comments });
    gh.post = async (p, b) => {
      gh.calls.push(["post", p, b]);
      const hit = refuse.find(([re]) => re.test(p));
      if (hit) throw new Error(`POST ${p}: ${hit[1]}`);
    };
    return gh;
  };
  const did = (t, re) => t.posted.some(([p]) => re.test(p));
  // Never started (startup_failure): not re-run, dispatched again.
  let t = await prove(F, null, { gh: posting(verifyAt("startup_failure", []), []) });
  assert.ok(!did(t, /rerun-failed-jobs$/) && did(t, /dispatches$/), JSON.stringify(t.posted));
  // The re-run refused (HTTP 403): dispatched again instead.
  t = await prove(F, null, { gh: posting(cancelled, [[/rerun-failed-jobs$/, "Resource not accessible by integration (HTTP 403)"]]) });
  assert.ok(did(t, /rerun-failed-jobs$/) && did(t, /dispatches$/), JSON.stringify(t.posted));
  // And the dispatch refused too: said once, with what to do; a later tick neither tries again nor says it again.
  t = await prove(F, null, { gh: posting(cancelled, [[/rerun-failed-jobs$/, "Resource not accessible by integration (HTTP 403)"], [/dispatches$/, "Resource not accessible by integration (HTTP 403)"]]) });
  const said = t.posted.find(([p]) => /comments$/.test(p))?.[1].body ?? "";
  assert.ok(said.startsWith("Held, not merged: GitHub refused to run ci.yml at this revert's head") && said.includes("Next: give the token auto-revert writes with"), said);
  t = await prove(F, null, { gh: posting(cancelled, [], [{ body: said }]) });
  assert.ok(!t.posted.length && /GitHub refuses the dispatch/.test(t.got.why), JSON.stringify(t.posted));
  // A successful run's re-run hint re-runs the whole run (a --failed re-run of it does nothing); a verifySha repository's
  // dispatch hint dispatches on main with the commit.
  const ok = verifyAt("success", [["npm test (ubuntu-latest, 3/14)", "success", ["ok 1 - another"]]], { run_attempt: 2 });
  t = await prove(F, null, { gh: posting(ok, []) });
  assert.ok(t.posted[0]?.[1].body.includes(`(\`gh run rerun ${ok.r.id} -R o/r\`)`), JSON.stringify(t.posted));
  const red = proofRed();
  const gh = fakeGitHub([], {}, { dispatched: [run({ ...red, event: "workflow_dispatch", head_branch: verifyBranch(sha("h")), head_sha: sha("h"), conclusion: "cancelled" }), run({ ...red, event: "workflow_dispatch", head_branch: verifyBranch(sha("h")), head_sha: sha("h"), conclusion: "cancelled" })] });
  await revertProof("o/r", proofPr, 21, red, [F], { a: gh, files: new Set(), cfg: { verifySha: { ci: "sha" } }, apply: true, log() {} });
  const hint = gh.calls.find((c) => c[0] === "post" && /comments$/.test(c[1]))?.[2].body ?? "";
  assert.ok(hint.includes(`(\`gh workflow run ci.yml --ref main -f sha=${sha("h")} -R o/r\`)`), hint);
});

test("proof: every job a failure failed in must pass it, and a job's own failure needs its failing step to have run and passed; the revert's data keeps the jobs", async () => {
  const jobs = ["npm test (ubuntu-latest)", "npm test (macos-latest)"];
  const F = { key: "test/x.test.ts :: x works", test: "x works", file: "test/x.test.ts", job: jobs[0], jobs };
  const body = revertBody({ repo: "o/r", c: { pr: 21, sha: sha("p"), subject: "Adds x (#21)", failures: [{ failure: F, first: proofRed(), base: run(), runs: 2, prs: 1, blame: { how: "changed it" } }] }, run: proofRed(), minutes: 3 });
  assert.deepEqual(revertData(body).failures[0].jobs, jobs);
  const ok = ["ok 4 - x works"];
  assert.ok((await prove(F, verifyAt("failure", [[`${jobs[0]}`, "success", ok], [jobs[1], "cancelled"]]))).got, "one of its jobs cancelled");
  assert.equal((await prove(F, verifyAt("success", [[jobs[0], "success", ok], [jobs[1], "success", ok]]))).got, null);
  const B = { key: "job build :: Build the app", test: null, file: null, job: "build", step: "Build the app" };
  const steps = (c) => [{ name: "Set up job", conclusion: "success" }, { name: "Build the app", conclusion: c }];
  assert.ok((await prove(B, verifyAt("success", [["build", "success", [], steps("skipped")]]))).got, "its failing step skipped");
  assert.equal((await prove(B, verifyAt("success", [["build", "success", [], steps("success")]]))).got, null);
});

test("passedIn: a file under Not run is skipped, and where a log says which file a passing case is in, it must be the failure's", async () => {
  const F = { key: "test/x.test.ts :: x works", test: "x works", file: "test/x.test.ts" };
  const passed = (lines) => passedIn((async function* () { yield* lines; })(), F);
  assert.equal(await passed(["WebKit judged 3 files", "Not run:", "  test/x.test.ts", "done"]), false, "named only as not run");
  assert.equal(await passed(["WebKit judged test/x.test.ts"]), true, "a judge with no TAP names the file it judged");
  assert.equal(await passed(["ok 4 - x works"]), true, "a case with no file said");
  const wrapped = (file) => [`# Subtest: /home/runner/work/r/r/${file}`, "    # Subtest: x works", "    ok 1 - x works", "    1..1", `ok 1 - /home/runner/work/r/r/${file}`];
  assert.equal(await passed(wrapped("test/other.test.ts")), false, "another file's case of that name");
  assert.equal(await passed(wrapped("test/x.test.ts")), true);
  const located = (file) => ["ok 4 - x works", "  ---", "  duration_ms: 1.2", `  location: '/home/runner/work/r/r/${file}:3:1'`, "  ...", "ok 5 - next"];
  assert.equal(await passed(located("test/other.test.ts")), false);
  assert.equal(await passed(located("test/x.test.ts")), true);
  // A Windows shard's backslashed paths read as paths, and a file matches whole or after a "/", never inside another name.
  const win = (file) => `D:\\a\\r\\r\\${file.replace(/\//g, "\\")}`;
  assert.equal(await passed([`# Subtest: ${win("test/x.test.ts")}`, "    ok 1 - x works", `ok 1 - ${win("test/x.test.ts")}`]), true);
  assert.equal(await passed([`# Subtest: ${win("test/other.test.ts")}`, "    ok 1 - x works", `ok 1 - ${win("test/other.test.ts")}`]), false);
  assert.equal(await passed(["ok 4 - x works", "  ---", `  location: '${win("test/x.test.ts")}:3:1'`, "  ..."]), true);
  assert.equal(await passed(["Not run:", `  ${win("test/x.test.ts")}`]), false);
  assert.equal(await passed(wrapped("subtest/x.test.ts")), false, "subtest/x.test.ts is another file");
  assert.equal(await passed(located("subtest/x.test.ts")), false);
  assert.equal(await passed(["WebKit judged subtest/x.test.ts"]), false);
  assert.equal(await passed(["Not run:", "  subtest/x.test.ts", "ok 4 - x works"]), true, "another file not run");
});

test("analyse: a pull request whose revert's head still failed a failure is passed over for it while it fails from the same commit; the next closest is blamed", async () => {
  const g = run({ conclusion: "success", head_sha: sha("g") });
  const n = run({ head_sha: sha("n") });
  const two = COMMITS.map((c) => (c.pr === 12 ? { ...c, files: ["src/x.ts"] } : c));
  const source = src({ commits: async (base, head) => two.slice(two.findIndex((c) => c.sha === head), base === sha("g") ? two.length : two.findIndex((c) => c.sha === base)) });
  const blamed = async (ruledOut) => {
    const r = await analyse("o/r", verdicts([n, g])[0], { a: fakeGitHub([n, g], { [n.id]: TAP("x works", "test/x.test.ts") }), src: source, ruledOut });
    return r.results[0].blame?.pr;
  };
  assert.equal(await blamed(null), 12, "src/x.ts is closest");
  assert.equal(await blamed(new Set([`12|test/x.test.ts :: x works|${sha("n")}`])), 11);
  assert.equal(await blamed(new Set([`12|test/x.test.ts :: x works|${sha("e")}`])), 12, "cleared in another red stretch");
});

test("git log parsing: each first-parent commit's files, and its PR when it is a squash or GitHub's merge of a pull request", () => {
  const out = `\x1e${sha("n")}\x1f${sha("u")}\x1f2026-11-19T23:00:00Z\x1fNewest (#3877) (#13)\n\nM\tREADME.md\nA\tsrc/x.ts\n\x1e${sha("m")}\x1f${sha("u")} ${sha("v")}\x1f2026-11-19T22:00:00Z\x1fMerge branch (#7)\n\nsrc/y.ts\n`;
  const cs = parseLog1e(out);
  assert.deepEqual(cs.map((c) => [c.pr, c.files, c.added]), [[13, ["README.md", "src/x.ts"], ["src/x.ts"]], [null, ["src/y.ts"], []]]);
  const merged = parseLog1e(`\x1e${sha("q")}\x1f${sha("u")} ${sha("v")}\x1f2026-12-03T21:32:39Z\x1fMerge pull request #974 from ourostack/fix/dropped-long-press-recovers\n\nA\tsrc/w.ts\n`)[0];
  assert.deepEqual([merged.pr, merged.parent, merged.added], [974, sha("u"), ["src/w.ts"]], "GitHub's merge commit for a pull request is that pull request, its first parent the main it landed on");
  const moved = parseLog1e(`\x1e${sha("r")}\x1f${sha("n")}\x1f2026-11-19T23:30:00Z\x1fMove a test (#14)\n\nR100\ttest/a.test.ts\ttest/b.test.ts\nD\ttest/c.test.ts\n`)[0];
  assert.deepEqual([moved.files, moved.added, moved.deleted], [["test/b.test.ts", "test/c.test.ts"], ["test/b.test.ts"], ["test/a.test.ts", "test/c.test.ts"]], "a rename adds its new path and removes its old one");
});

test("main --self checks only that repo; a green ci and green Mac guards are one call each; --as-of never acts", async () => {
  const lines = [];
  const orig = console.log;
  console.log = (l) => lines.push(l);
  try {
    await main(["--self", "teams-microsoft/tandem"], NOW, fakeGitHub([run({ conclusion: "success" })], {}), { source: async () => src() });
  } finally {
    console.log = orig;
  }
  assert.deepEqual(lines, ["auto-revert: dry run (pass --apply to act)", "teams-microsoft/tandem: main is not red", "auto-revert: 2 API calls (2 read, 0 write)"]);
  await assert.rejects(main(["--self", "o/r", "--apply", "--as-of", at(5)], NOW, fakeGitHub([], {})), /never acts/);
});

test("config: Tandem counts ci and its Mac guards' tag runs, ignores its newest-commit gates, acts at once and runs as its own caller; ourostack repos keep the hour", () => {
  const t = CONFIG.repos["teams-microsoft/tandem"];
  assert.equal(t.enabled, false);
  assert.deepEqual(t.workflows, ["ci", "mac-guards"]);
  assert.deepEqual(t.tagRuns, ["mac-guards"], "main's Mac guards run on each promoted release's tag, not on a push");
  assert.deepEqual(t.ignoreWorkflows, ["first-run-gate", "basics"]);
  assert.equal(t.minRedMinutes, 0);
  assert.equal(CONFIG.minRedMinutes, 60);
  assert.ok(Object.entries(CONFIG.repos).filter(([r]) => r.startsWith("ourostack/") && r !== "ourostack/gatefold").every(([, c]) => c.enabled));
  for (const r of ["hackamore", "ouro-ui-core", "m365crawl", "ouro-ui", "ouro-ui-apple", "gatefold"]) assert.ok(OWNERS.repos[`ourostack/${r}`], `${r} has an owner`);
});

test("main: an exhausted rate limit warns, stops the tick and never fails it", async () => {
  const lines = [];
  const orig = console.log;
  console.log = (l) => lines.push(l);
  const prev = process.exitCode;
  const gh = fakeGitHub([], {});
  gh.get = async () => {
    throw new Error("GET /repos/o/r/actions/runs: gh: API rate limit exceeded for user ID 1.");
  };
  try {
    await main(["--self", "o/r"], NOW, gh, { source: async () => src() });
    assert.equal(process.exitCode ?? 0, 0);
  } finally {
    console.log = orig;
    process.exitCode = prev;
  }
  assert.ok(lines.some((l) => /^::warning::.*rate limit/.test(l)));
});

test("main: any other failed read still fails the tick", async () => {
  const orig = console.log;
  console.log = () => {};
  const prev = process.exitCode;
  const gh = fakeGitHub([], {});
  gh.get = async () => {
    throw new Error("HTTP 500");
  };
  try {
    await main(["--self", "o/r"], NOW, gh, { source: async () => src() });
    assert.equal(process.exitCode, 1);
  } finally {
    console.log = orig;
    process.exitCode = prev;
  }
});

test("known: a failure main already had, or an open known flake, is not the culprit's, unless the culprit changed what failed", () => {
  const md = [
    "# Main's flakes",
    "| Cause | Fix |",
    "| `test/old.test.ts` | fixed by #1 |",
    "## Open known flakes",
    "",
    "Auto-revert never blames a pull request for these.",
    "- `test/sent-echo-window.test.ts:348`: Windows runners' stalls and the reply box's B172 (#5243, #5247)",
    "| `test/b.test.ts` | watched |",
    "## Fixed",
    "- `test/fixed.test.ts`: fixed by #2",
  ].join("\n");
  const flakes = openFlakes(md);
  assert.deepEqual([...flakes.keys()], ["test/sent-echo-window.test.ts", "test/b.test.ts"], "only under the open heading, a line ref dropped");
  const x = (over = {}) => ({ failure: { key: "test/x.test.ts :: x works", file: "test/x.test.ts", test: "x works" }, touched: false, ...over });
  const seen = [{ run: run({ head_sha: sha("e"), created_at: at(300) }), keys: new Set(["test/x.test.ts :: x works"]) }];
  assert.match(knownBefore(x(), { pr: 11, earlier: seen }), /failed the same way on main before #11: https:\/\/x\/run\/\d+ \(eeeeeeeee, /);
  assert.equal(knownBefore(x({ touched: true }), { pr: 11, earlier: seen }), null, "the culprit changed the test or what its failure names");
  assert.equal(knownBefore(x(), { pr: 11, earlier: [{ ...seen[0], keys: new Set(["test/x.test.ts :: another test"]) }] }), null, "never failed this way before");
  const sent = x({ failure: { key: "test/sent-echo-window.test.ts :: a name picked with @", file: "test/sent-echo-window.test.ts", test: "a name picked with @" } });
  assert.match(knownBefore(sent, { pr: 5241, flakes, flakeDoc: "docs/main-flake-table.md" }), /open known flake in docs\/main-flake-table\.md: .*B172/);
  assert.equal(knownBefore({ ...sent, touched: true }, { pr: 5241, flakes }), null);
});

test("check: Tandem, #5252: a failure main had on a run in the 24 hours before the range reverts nothing and posts the evidence; one the PR changed still reverts", async () => {
  // e: an earlier red of the same test, 5 hours before the green g; then #11 lands and b, n fail it again.
  const e = run({ head_sha: sha("e"), created_at: at(300), updated_at: at(290) });
  const old = run({ head_sha: sha("o"), created_at: at(60 * 30), updated_at: at(60 * 30) });
  const g = run({ conclusion: "success", head_sha: sha("g"), created_at: at(70) });
  const b = run({ head_sha: sha("b"), updated_at: at(35) });
  const n = run({ head_sha: sha("n"), updated_at: at(2) });
  const logs = { [e.id]: TAP("x works", "test/x.test.ts"), [old.id]: TAP("w works", "test/w.test.ts"), [b.id]: TAP("x works", "test/x.test.ts"), [n.id]: TAP("x works", "test/x.test.ts") };
  const cfg = { workflows: ["ci"], minRedMinutes: 0 };
  const gh = fakeGitHub([n, b, g, e, old], logs);
  const lines = [];
  await check("o/r", cfg, { a: gh, now: NOW, apply: true, log: (l) => lines.push(l), source: async () => src() });
  assert.ok(lines.some((l) => /culprit #11 .*not reverting: it failed the same way on main before #11: https:\/\/x\/run\/\d+ \(eeeeeeeee/.test(l)), lines.join("\n"));
  assert.ok(!gh.calls.some((c) => c[0] === "gql"), "no revert");
  const posted = gh.calls.filter((c) => c[0] === "post");
  assert.equal(posted.length, 1);
  assert.equal(posted[0][1], "/repos/o/r/issues/11/comments");
  assert.ok(posted[0][2].body.startsWith(KNOWN_MARKER) && /`x works` \(test\/x\.test\.ts\): it failed the same way on main before #11/.test(posted[0][2].body), posted[0][2].body);
  const again = fakeGitHub([n, b, g, e, old], logs, { comments: [{ body: `${KNOWN_MARKER} ...` }] });
  await check("o/r", cfg, { a: again, now: NOW, apply: true, log() {}, source: async () => src() });
  assert.ok(!again.calls.some((c) => c[0] === "post"), "the evidence is posted once per pull request");
  // #11 changed the failing test itself: main having failed it before doesn't clear it.
  const touching = COMMITS.map((c) => (c.pr === 11 ? { ...c, files: ["src/y.ts", "test/x.test.ts"] } : c));
  const commits = async (base, head) => {
    const order = touching.map((c) => c.sha);
    return touching.slice(order.indexOf(head), base === sha("g") ? order.length : order.indexOf(base));
  };
  const live = fakeGitHub([n, b, g, e, old], logs);
  lines.length = 0;
  await check("o/r", cfg, { a: live, now: NOW, apply: true, log: (l) => lines.push(l), source: async () => src({ commits }) });
  assert.ok(lines.some((l) => /culprit #11 .*: revert$/.test(l)), lines.join("\n"));
  assert.ok(live.calls.some((c) => c[0] === "gql"), "revert opened");
  // A range with a known failure and a new one: reverted for the new one only.
  const both = { ...logs, [b.id]: [...TAP("x works", "test/x.test.ts"), ...TAP("y works", "test/x.test.ts", "src/y.ts")], [n.id]: [...TAP("x works", "test/x.test.ts"), ...TAP("y works", "test/x.test.ts", "src/y.ts")] };
  const mixed = fakeGitHub([n, b, g, e, old], both);
  lines.length = 0;
  await check("o/r", cfg, { a: mixed, now: NOW, apply: false, log: (l) => lines.push(l), source: async () => src() });
  assert.ok(lines.some((l) => /not blaming #11 for test\/x\.test\.ts :: x works: it failed the same way/.test(l)), lines.join("\n"));
  assert.ok(lines.some((l) => /would open revert PR "Revert "Breaks y" \(#11\)"/.test(l)), "y works never failed before: still reverted");
  // A red run more than 24 hours before the range, of another test, clears nothing: a new failure still reverts (the tests above).
  const reds = await earlierReds("o/r", n, g.created_at, { a: fakeGitHub([n, b, g, e, old], logs), files: FILES });
  assert.deepEqual(reds.map((x) => x.run.id), [e.id], "only the 24 hours before the range, and never the range's own runs");
});

test("check: a failure in a test the flake table names as an open known flake reverts nothing", async () => {
  const g = run({ conclusion: "success", head_sha: sha("g"), created_at: at(70) });
  const b = run({ head_sha: sha("b"), updated_at: at(35) });
  const n = run({ head_sha: sha("n"), updated_at: at(2) });
  const logs = { [b.id]: TAP("x works", "test/x.test.ts"), [n.id]: TAP("x works", "test/x.test.ts") };
  const doc = "## Open known flakes\n- `test/x.test.ts`: the runner stalls (#40)\n";
  const read = async (_, p) => (p === "docs/flakes.md" ? doc : SRC[p] ?? null);
  const gh = fakeGitHub([n, b, g], logs);
  const lines = [];
  await check("o/r", { workflows: ["ci"], minRedMinutes: 0, knownFlakes: "docs/flakes.md" }, { a: gh, now: NOW, apply: false, log: (l) => lines.push(l), source: async () => src({ read }) });
  assert.ok(lines.some((l) => /culprit #11 .*not reverting: test\/x\.test\.ts is an open known flake in docs\/flakes\.md: `test\/x\.test\.ts`: the runner stalls \(#40\)/.test(l)), lines.join("\n"));
  assert.ok(lines.some((l) => /would post the evidence on #11/.test(l)));
  assert.ok(!lines.some((l) => /would open revert PR/.test(l)));
});

test("lone: a range's one pull request is cleared only when it changed existing test files and documents, none the failure is or reaches", () => {
  const f = { key: "test/x.test.ts :: x works", file: "test/x.test.ts" };
  const pr = (files, over = {}) => ({ pr: 5241, sha: sha("t"), files, added: [], deleted: [], ...over });
  assert.match(loneCleared(pr(["test/organization.test.ts"]), f), /#5241 was blamed only as the range's one pull request, and it changed only test files and documents \(test\/organization\.test\.ts\)/, "a test's types only");
  assert.ok(loneCleared(pr(["test/organization.test.ts", "docs/notes.md"]), f), "and a document");
  assert.equal(loneCleared(pr(["test/new.test.ts"], { added: ["test/new.test.ts"] }), f), null, "an added test file moves the shards' files");
  assert.equal(loneCleared(pr(["test/b.test.ts"], { added: ["test/b.test.ts"], deleted: ["test/a.test.ts"] }), f), null, "a rename too");
  assert.equal(loneCleared(pr(["test/old.test.ts"], { deleted: ["test/old.test.ts"] }), f), null, "a removed one too");
  for (const x of ["src/x.ts", "test/helpers/window.ts", "test/fixtures/a.json", "scripts/test-shard.ts", ".github/workflows/ci.yml", "package.json", "package-lock.json", ".github/README.md"])
    assert.equal(loneCleared(pr(["test/organization.test.ts", x]), f), null, x);
  assert.equal(loneCleared(pr(["test/x.test.ts"]), f), null, "the failing test itself");
});

test("check: #5252: the range's one pull request, a test's types only, isn't reverted and gets the evidence; one that added a test file goes to a cause check", async () => {
  const g = run({ conclusion: "success", head_sha: sha("g"), created_at: at(70) });
  const b = run({ head_sha: sha("b"), updated_at: at(35) });
  const n = run({ head_sha: sha("n"), updated_at: at(2) });
  const logs = { [b.id]: TAP("x works", "test/x.test.ts"), [n.id]: TAP("x works", "test/x.test.ts") };
  const cfg = { workflows: ["ci"], minRedMinutes: 0 };
  const lone = (c) => async () => [{ sha: sha("n"), parent: sha("b"), subject: "Type the organization test (#5241)", pr: 5241, ...c }];
  const gh = fakeGitHub([n, b, g], logs);
  const lines = [];
  await check("o/r", cfg, { a: gh, now: NOW, apply: true, log: (l) => lines.push(l), source: async () => src({ commits: lone({ files: ["test/organization.test.ts"], added: [], deleted: [] }) }) });
  assert.ok(lines.some((l) => /culprit #5241 .*not reverting: #5241 was blamed only as the range's one pull request/.test(l)), lines.join("\n"));
  assert.ok(!gh.calls.some((c) => c[0] === "gql"), "no revert");
  const posted = gh.calls.filter((c) => c[0] === "post");
  assert.deepEqual(posted.map((c) => c[1]), ["/repos/o/r/issues/5241/comments"]);
  assert.match(posted[0][2].body, /none of its failures is #5241's/);
  const added = fakeGitHub([n, b, g], logs);
  lines.length = 0;
  await check("o/r", cfg, { a: added, now: NOW, apply: true, log: (l) => lines.push(l), source: async () => src({ commits: lone({ files: ["test/organization.test.ts"], added: ["test/organization.test.ts"], deleted: [] }) }) });
  assert.ok(lines.some((l) => /culprit #5241 .*revert pending: #5241 is blamed .* only as the range's one pull request: nothing it changed reaches it; a cause check runs it/.test(l)), lines.join("\n"));
  assert.ok(!added.calls.some((c) => c[0] === "gql"), "an added test file can shift what each shard runs, so its cause decides, not the range alone");
});

test("a new issue is written with ISSUE_TOKEN when it is set; reads with READ_TOKEN; other writes, pull request comments too, with GH_TOKEN", () => {
  const env = { GH_TOKEN: "pat", READ_TOKEN: "read", ISSUE_TOKEN: "issue" };
  assert.equal(envFor("GET", "/repos/o/r/issues?state=open", env).GH_TOKEN, "read");
  assert.equal(envFor("QUERY", "/graphql", env).GH_TOKEN, "read", "a GraphQL read: the caller's token, which reads Checks");
  assert.equal(envFor("POST", "/graphql", env).GH_TOKEN, "pat", "a mutation stays the PAT's");
  assert.equal(envFor("POST", "/repos/o/r/issues", env).GH_TOKEN, "issue", "an issue for a suspect: the PAT was refused with 403");
  assert.equal(envFor("POST", "/repos/o/r/issues/42/comments", env).GH_TOKEN, "pat", "a comment is on a pull request: the caller's token, pull-requests: read, was refused with 403");
  assert.equal(envFor("POST", "/repos/o/r/pulls", env).GH_TOKEN, "pat", "a revert pull request stays the PAT's, so its checks run");
  assert.equal(envFor("PUT", "/repos/o/r/pulls/7/merge", env).GH_TOKEN, "pat");
  assert.equal(envFor("POST", "/repos/o/r/issues", { GH_TOKEN: "pat" }).GH_TOKEN, "pat", "no ISSUE_TOKEN: as before");
});

test("check: Tandem, #7976: a culprit is reverted only for a failure that itself failed again at the same commit, not one that passed there", async () => {
  // #11 is blamed for two failures in one red run. The verify run fails "x works" again, but main failed it before #11 (e),
  // so it is dropped; "y works" passed in the verify run. Nothing left reproduced: declined as a flake, never reverted.
  const e = run({ head_sha: sha("e"), created_at: at(300), updated_at: at(290) });
  const g = run({ conclusion: "success", head_sha: sha("g"), created_at: at(70) });
  const n = run({ head_sha: sha("n"), updated_at: at(2) });
  const verify = run({ event: "workflow_dispatch", head_branch: `auto-revert/verify-${"n".repeat(12)}`, head_sha: sha("n") });
  const both = [...TAP("x works", "test/x.test.ts"), ...TAP("y works", "test/x.test.ts", "src/y.ts")];
  const cfg = { workflows: ["ci"], minRedMinutes: 0, flakeIssue: { title: "Health: auto-revert declined a revert", labels: ["delivery-health"] } };
  const logs = { [e.id]: TAP("x works", "test/x.test.ts"), [n.id]: both, [verify.id]: TAP("x works", "test/x.test.ts") };
  const gh = fakeGitHub([n, g, e], logs, { dispatched: [verify] });
  const lines = [];
  await check("o/r", cfg, { a: gh, now: NOW, apply: true, log: (l) => lines.push(l), source: async () => src() });
  assert.ok(lines.some((l) => /not blaming #11 for test\/x\.test\.ts :: x works/.test(l)), lines.join("\n"));
  assert.ok(lines.some((l) => /culprit #11 .*not reverting: passed when its workflow was dispatched at the same commit: a flake/.test(l)), lines.join("\n"));
  assert.ok(lines.some((l) => /declined revert, a flake to fix: #11: `y works` \(test\/x\.test\.ts\) failed in main's `ci` \(https:\/\/x\/run\/\d+\) and passed when https:\/\/x\/run\/\d+ ran/.test(l)), lines.join("\n"));
  assert.ok(!gh.calls.some((c) => c[0] === "gql"), "no revert");
  const issue = gh.calls.find((c) => c[0] === "post" && c[1] === "/repos/o/r/issues");
  assert.equal(issue?.[2].title, cfg.flakeIssue.title);
  assert.deepEqual(issue[2].labels, ["delivery-health"]);
  assert.ok(issue[2].body.includes(FLAKE_MARKER) && /- #11: `y works`/.test(issue[2].body) && /- #11: `x works` \(test\/x\.test\.ts\) failed on main at e{9} .*, before #11's tree/.test(issue[2].body), issue[2].body);
  // "y works" fails again too: reproduced, so #11 is reverted as fast as before, and the body says so.
  const again = run({ event: "workflow_dispatch", head_branch: `auto-revert/verify-${"n".repeat(12)}`, head_sha: sha("n") });
  const live = fakeGitHub([n, g, e], { ...logs, [again.id]: both }, { dispatched: [again] });
  lines.length = 0;
  await check("o/r", cfg, { a: live, now: NOW, apply: true, log: (l) => lines.push(l), source: async () => src() });
  assert.ok(lines.some((l) => /culprit #11 .*: revert$/.test(l)), lines.join("\n"));
  assert.ok(live.calls.some((c) => c[0] === "gql"), "reverted");
  const listed = live.calls.find((c) => c[0] === "post" && c[1] === "/repos/o/r/issues")?.[2].body ?? "";
  assert.ok(/- #11: `x works`.*before #11's tree/.test(listed) && !/y works/.test(listed), `only the failure main already had is listed: ${listed}`);
  // Still running: it waits for the verify run rather than reverting on the failure main already had.
  assert.equal(reproducedNow({ failures: [{ confirmed: false, flake: false }] }).action, "wait");
});

test("flakeIssue: a new declined revert is added to the one open issue by its title, once; none open, one is opened", async () => {
  const cfg = { title: "Flakes auto-revert declined", labels: ["delivery-health"] };
  const old = "#5: `a` (test/a.test.ts) failed in main's `ci` (u) and passed when v ran at the same commit (aaaaaaaaa)";
  const gh = fakeGitHub([], {}, { issues: [{ number: 8, title: cfg.title, body: `head\n\n- ${old}` }] });
  await flakeIssue("o/r", cfg, [old, "#6: `b` new", "#6: `b` new"], { apply: true, a: gh, log() {} });
  assert.deepEqual(gh.calls.filter((c) => c[0] !== "get"), [["patch", "/repos/o/r/issues/8", { body: `head\n\n- ${old}\n- #6: \`b\` new` }]]);
  assert.ok(gh.calls.some((c) => c[0] === "get" && /labels=delivery-health/.test(c[1])));
  const same = fakeGitHub([], {}, { issues: [{ number: 8, title: cfg.title, body: `- ${old}` }] });
  await flakeIssue("o/r", cfg, [old], { apply: true, a: same, log() {} });
  assert.equal(same.calls.filter((c) => c[0] !== "get").length, 0, "already listed: no write");
  const dry = fakeGitHub([], {});
  const lines = [];
  await flakeIssue("o/r", cfg, [old], { apply: false, a: dry, log: (l) => lines.push(l) });
  assert.equal(dry.calls.length, 0);
  assert.match(lines[0], /would open the flake issue "Flakes auto-revert declined"/);
  assert.equal(envFor("PATCH", "/repos/o/r/issues/8", { GH_TOKEN: "pat", ISSUE_TOKEN: "issue" }).GH_TOKEN, "issue", "the issue's edit, like its opening, with ISSUE_TOKEN");
});

// 2026-11-28, as it happened in a consuming app: main's burst went red at p, the commit of #21 (release promotion code that
// the failing test doesn't reach; the range's one pull request), on a racy test. It failed again when the burst ran at p,
// then passed at d (#22), after #21. Commits, oldest first: g, p (#21), d (#22).
const ROWS = "rows draw again only when their own message changed";
const ROWS_KEY = `test/rows.test.ts :: ${ROWS}`;
const BURST = { name: "burst", path: ".github/workflows/burst.yml" };
// pFiles: what #21 changed. By default a file the test imports, so only a later pass, not the range alone, starts a cause check.
const rowsSrc = (pFiles = ["src/rows.ts"]) => src({
  files: async () => new Set(["test/rows.test.ts", "src/rows.ts", "release/promote.ts", "src/other.ts", ".github/workflows/burst.yml", ".github/actions/setup-webkit/action.yml", "scripts/burst.mjs"]),
  read: async (_, p) => ({
    "test/rows.test.ts": `import { rows } from "../src/rows.ts";\n`,
    "src/rows.ts": "export const rows = 1;\n",
    ".github/workflows/burst.yml": "jobs:\n  shard:\n    name: npm test\n    steps:\n      - uses: ./.github/actions/setup-webkit\n      - run: node scripts/burst.mjs\n",
  })[p] ?? null,
  commits: async (base, head) => {
    const shas = [sha("d"), sha("p"), sha("g")];
    const range = [
      { sha: sha("d"), parent: sha("p"), subject: "Later (#22)", pr: 22, files: ["src/other.ts"] },
      { sha: sha("p"), parent: sha("g"), subject: "Promote releases (#21)", pr: 21, files: pFiles },
    ];
    return range.slice(head === "refs/remotes/origin/main" ? 0 : shas.indexOf(head), shas.indexOf(base));
  },
  order: async () => new Map([[sha("e"), 0], [sha("g"), 1], [sha("p"), 2], [sha("d"), 3]]),
  later: async (x) => (x === sha("p") ? [{ sha: sha("d"), subject: "Later (#22)", body: "" }] : []),
});
// later: the burst's run at d (null: none yet), its test job's conclusion and log; cause: [side, failed, status] per cause run.
// greenLog: a failing job's log in the green run g (a job the workflow lets fail); prRuns: the pull_request runs.
function rowsCase({ later = {}, job = "success", laterLog = [`ok 7 - ${ROWS}`], verified = true, cause = [], causeWf = "burst", open = [], extra = [], jobsOf = {}, also = [], extraLogs = {}, greenLog = null, prRuns = [] } = {}) {
  const g = run({ ...BURST, conclusion: "success", head_sha: sha("g"), created_at: at(70) });
  const red = run({ ...BURST, head_sha: sha("p"), updated_at: at(20) });
  const verify = run({ ...BURST, event: "workflow_dispatch", head_branch: `auto-revert/verify-${"p".repeat(12)}`, head_sha: sha("p") });
  const d = later && run({ ...BURST, head_sha: sha("d"), status: "in_progress", conclusion: null, ...later });
  const fail = [...TAP(ROWS, "test/rows.test.ts"), ...also];
  const logs = { [red.id]: fail, [verify.id]: fail, ...Object.fromEntries(Object.keys(jobsOf).map((id) => [id, [`ok 7 - ${ROWS}`]])), ...extraLogs, ...(greenLog ? { [g.id]: greenLog } : {}) };
  if (d) {
    jobsOf[d.id] = [{ id: d.id * 10, name: "npm test (ubuntu-latest, 3/14)", status: "completed", conclusion: job }];
    logs[d.id] = laterLog;
  }
  const causeRuns = cause.map(([c, failed, status = "completed", conclusion], i) => {
    const r = run({ ...BURST, event: "workflow_dispatch", head_branch: `auto-revert/verify-${c.repeat(12)}-cause-21-${i % 5 + 1}-${causeWf}`, head_sha: sha(c), status, conclusion: status === "completed" ? (conclusion ?? (failed ? "failure" : "success")) : null });
    if (failed) logs[r.id] = fail;
    return r;
  });
  const checks = { [sha("h")]: { check_runs: [{ name: "ci checks", status: "completed", conclusion: "success" }] } };
  const gh = Object.assign(fakeGitHub([d, red, g].filter(Boolean), logs, { dispatched: [...(verified ? [verify] : []), ...causeRuns, ...extra], jobsOf, open, checks, prRuns }), { open });
  return { gh, g, red, verify, d, causeRuns };
}
const CAUSE_CFG = { workflows: ["burst"], bisectRuns: ["burst"], minRedMinutes: 0, rerun: false, flakeIssue: { title: "Flakes auto-revert declined", labels: [] } };
const side = (c, failures, status) => Array.from({ length: 5 }, (_, i) => [c, i < failures, status]);
// over: what replaces rowsSrc's own reads.
const tick = async (gh, cfg = CAUSE_CFG, pFiles = undefined, over = {}) => {
  const lines = [];
  await check("o/r", cfg, { a: gh, now: NOW, apply: true, log: (l) => lines.push(l), source: async () => ({ ...rowsSrc(pFiles), ...over }) });
  return lines;
};
const writes = (gh) => gh.calls.filter((c) => !["get", "lines", "query"].includes(c[0]));
const rowsRevert = (red, g, verify) => {
  const c = { pr: 21, sha: sha("p"), parent: sha("g"), subject: "Promote releases (#21)", failures: [{ failure: { key: ROWS_KEY, test: ROWS, file: "test/rows.test.ts", job: "npm test (ubuntu-latest)", roots: ["test/rows.test.ts"] }, first: red, base: g, runs: 1, confirmed: true, verify, prs: 1, blame: { how: "was the only pull request in the range" } }] };
  return { number: 99, node_id: "R", title: 'Revert "Promote releases" (#21)', body: revertBody({ repo: "o/r", c, run: red, minutes: 3 }), head: { ref: "revert-21-promote", sha: sha("h") } };
};
// The burst dispatched at the revert's head (sha "h"): its test shard's conclusion and log, as rowsCase options.
const headVerify = (job = "success", log = [`ok 7 - ${ROWS}`]) => {
  const r = run({ ...BURST, event: "workflow_dispatch", head_branch: `auto-revert/verify-${"h".repeat(12)}`, head_sha: sha("h"), conclusion: job === "success" ? "success" : "failure" });
  return { extra: [r], jobsOf: { [r.id]: [{ id: r.id * 10, name: "npm test (ubuntu-latest, 3/14)", status: "completed", conclusion: job }] }, extraLogs: { [r.id]: log } };
};

test("cause: a reproduced failure a later main run passed, at a commit with the culprit, is run 5 times at the culprit's parent and at the culprit, not reverted", async () => {
  // The reproduction rule holds first: before the verify run at the red commit fails it, the culprit waits, and no cause check runs.
  const unverified = rowsCase({ verified: false });
  let lines = await tick(unverified.gh);
  assert.ok(lines.some((l) => /culprit #21 .*revert pending: not yet reproduced/.test(l)), lines.join("\n"));
  assert.ok(!writes(unverified.gh).some((c) => c[0] === "gql" || /-cause-/.test(JSON.stringify(c))), "neither a revert nor a cause check");
  // Reproduced, and passed at d since: a cause check, 5 runs on their own branches at each commit, and no revert.
  const { gh, d } = rowsCase();
  lines = await tick(gh);
  assert.ok(lines.some((l) => l.includes(`culprit #21 "Promote releases (#21)": revert pending: \`${ROWS}\` (test/rows.test.ts) passed in https://x/run/${d.id} at ddddddddd on main since, which contains #21; a cause check runs it at #21's parent (ggggggggg) and at #21 (ppppppppp)`)), lines.join("\n"));
  assert.ok(!writes(gh).some((c) => c[0] === "gql"), "no revert");
  const refs = writes(gh).filter((c) => c[1] === "/repos/o/r/git/refs").map((c) => c[2].ref);
  assert.equal(refs.length, 10);
  assert.deepEqual([refs[0], refs[9]], [`refs/heads/auto-revert/verify-${"g".repeat(12)}-cause-21-1-burst`, `refs/heads/auto-revert/verify-${"p".repeat(12)}-cause-21-5-burst`]);
  assert.deepEqual(writes(gh).filter((c) => /dispatches$/.test(c[1]))[0][2], { ref: `auto-revert/verify-${"g".repeat(12)}-cause-21-1-burst` });
  // A workflow that takes a repeat count and a file filter: one run at each commit, of the failing file only.
  const repeat = rowsCase();
  await tick(repeat.gh, { ...CAUSE_CFG, repeatInput: "repeat", testInput: "files" });
  assert.deepEqual(writes(repeat.gh).filter((c) => /dispatches$/.test(c[1])).map((c) => c[2]), [
    { ref: `auto-revert/verify-${"g".repeat(12)}-cause-21-1-burst`, inputs: { repeat: "5", files: "test/rows.test.ts" } },
    { ref: `auto-revert/verify-${"p".repeat(12)}-cause-21-1-burst`, inputs: { repeat: "5", files: "test/rows.test.ts" } },
  ]);
  // Runs at the parent already there (another culprit's at that commit are not): only the culprit's side is dispatched.
  const half = rowsCase({ cause: side("g", 0) });
  await tick(half.gh);
  assert.deepEqual([...new Set(writes(half.gh).filter((c) => /dispatches$/.test(c[1])).map((c) => c[2].ref.slice(0, 31)))], [`auto-revert/verify-${"p".repeat(12)}`]);
});

test("cause: a failure two red runs confirmed, which passed when its workflow ran again at the red commit, starts a cause check, not a revert", async () => {
  const g = run({ ...BURST, conclusion: "success", head_sha: sha("g"), created_at: at(70) });
  const first = run({ ...BURST, head_sha: sha("p"), updated_at: at(30) });
  const red = run({ ...BURST, head_sha: sha("d"), updated_at: at(20) });
  const passed = run({ ...BURST, event: "workflow_dispatch", head_branch: `auto-revert/verify-${"d".repeat(12)}`, head_sha: sha("d"), conclusion: "success" });
  const fail = TAP(ROWS, "test/rows.test.ts");
  const gh = fakeGitHub([red, first, g], { [first.id]: fail, [red.id]: fail }, { dispatched: [passed] });
  const lines = await tick(gh);
  assert.ok(lines.some((l) => l.includes(`culprit #21 "Promote releases (#21)": revert pending: \`${ROWS}\` (test/rows.test.ts) passed when its workflow ran again at ddddddddd; a cause check runs it`)), lines.join("\n"));
  assert.ok(!writes(gh).some((c) => c[0] === "gql"), "no revert");
});

test("laterPass: a log that couldn't be read counts as nothing and is read again on the next tick", async () => {
  const red = run({ head_sha: sha("b") });
  const later = run({ head_sha: sha("n") });
  const f = { key: "test/x.test.ts :: x works", test: "x works", file: "test/x.test.ts", job: "npm test (ubuntu-latest)" };
  const gh = fakeGitHub([], { [later.id]: ["ok 4 - x works"] }, { jobsOf: { [later.id]: [{ id: later.id * 10, name: "npm test (ubuntu-latest, 3/14)", status: "completed", conclusion: "success" }] } });
  const lines = gh.lines;
  gh.lines = () => (async function* () { throw new Error("HTTP 502"); })();
  const cache = {};
  assert.equal(await laterPass("o/r", [later, red], red, f, { a: gh, cache }), null);
  assert.equal(cache.passes, undefined, "nothing kept");
  gh.lines = lines;
  assert.equal((await laterPass("o/r", [later, red], red, f, { a: gh, cache }))?.id, later.id);
});

test("cause: still running, it reverts nothing and dispatches nothing again", async () => {
  const { gh } = rowsCase({ cause: [...side("g", 1), ...side("p", 0, "in_progress")] });
  const lines = await tick(gh);
  assert.ok(lines.some((l) => /culprit #21 .*revert pending: .*; its cause check is running$/.test(l)), lines.join("\n"));
  assert.deepEqual(writes(gh), [], "no revert, no dispatch, no branch deleted");
});

// 2026-12-03: every run of a cause check was cancelled, so it judged nothing; reading its verdict's key threw, and every check of a
// consuming app said "could not check" for six hours.
test("cause: a check whose runs were all cancelled judged nothing: it runs once more at each side, then is inconclusive, never a crash", async () => {
  const cancelled = (c, k) => Array.from({ length: k }, () => [c, false, "completed", "cancelled"]);
  const { gh } = rowsCase({ cause: [...cancelled("g", 5), ...cancelled("p", 5)] });
  const lines = await tick(gh);
  assert.ok(lines.some((l) => /culprit #21 .*revert pending: .*its cause check at #21's parent .* judged nothing \(each run cancelled or failed on infrastructure only\), so it runs again$/.test(l)), lines.join("\n"));
  assert.equal(writes(gh).filter((c) => /\/actions\/workflows\/[^/]+\/dispatches$/.test(c[1])).length, 10, "5 more at each side");
  assert.ok(!writes(gh).some((c) => c[0] === "gql"), "no revert");
  const again = rowsCase({ cause: [...cancelled("g", 10), ...cancelled("p", 10)] });
  const said = await tick(again.gh);
  assert.ok(said.some((l) => /declined revert, no cause found: #21/.test(l)), said.join("\n"));
  assert.ok(said.some((l) => /judged nothing in 10 and 10 runs/.test(l)), said.join("\n"));
  assert.ok(!writes(again.gh).some((c) => c[0] === "gql" || /dispatches$/.test(c[1])), "no revert, and no more runs");
});

test("an error judging one culprit or one workflow is said with its stack, and the rest are still judged", async () => {
  const { gh } = rowsCase({ cause: [...side("g", 0), ...side("p", 2)] });
  const get = gh.get;
  const live = `auto-revert/verify-${"g".repeat(12)}-cause-21-1-burst`;
  gh.get = async (p) => {
    if (p.includes(`head_sha=${sha("g")}`)) throw new TypeError("Cannot read properties of undefined (reading 'failure')");
    if (p.includes("/git/matching-refs/heads/auto-revert/verify-")) return [{ ref: `refs/heads/${live}` }];
    return get(p);
  };
  const before = process.exitCode;
  try {
    const lines = await tick(gh);
    assert.ok(lines.some((l) => /^::error::o\/r: burst: culprit #21 could not be judged: TypeError: Cannot read properties of undefined \(reading 'failure'\)\n\s+at /.test(l)), lines.join("\n"));
    assert.equal(process.exitCode, 1, "the run still goes red");
    assert.ok(!lines.some((l) => l.includes(`delete ${live}`)) && !gh.calls.some((c) => c[0] === "del"), "the culprit it couldn't judge keeps its cause branches");
    const broken = rowsCase();
    const said = await tick(broken.gh, CAUSE_CFG, undefined, { files: async () => { throw new TypeError("x is undefined"); } });
    assert.ok(said.some((l) => /^::error::o\/r: burst could not be judged: TypeError: x is undefined/.test(l)), said.join("\n"));
  } finally { process.exitCode = before; }
});

test("cause: the parent failing 1 of 5 and the culprit 2 of 5 is a race on main: no revert, a line in the flake issue, and an open revert is closed, not merged", async () => {
  const { gh, causeRuns } = rowsCase({ cause: [...side("g", 1), ...side("p", 2)] });
  const lines = await tick(gh);
  assert.ok(lines.some((l) => /culprit #21 .*not reverting: .*failed in 1 of 5 runs at #21's parent \(ggggggggg\) and in 2 of 5 runs at #21 \(ppppppppp\).*: a race on main, not #21's/.test(l)), lines.join("\n"));
  assert.ok(!writes(gh).some((c) => c[0] === "gql"), "no revert");
  const issue = writes(gh).find((c) => c[1] === "/repos/o/r/issues");
  assert.ok(issue[2].body.includes(`- #21: \`${ROWS}\` (test/rows.test.ts) passed in`) && issue[2].body.includes(causeRuns[0].html_url) && issue[2].body.includes(causeRuns[5].html_url), issue[2].body);
  // The revert opened before main passed at d is green and main is green now: judged again, closed, naming the runs.
  const live = rowsCase({ later: { status: "completed", conclusion: "success" }, cause: [...side("g", 1), ...side("p", 2)], open: [{}] });
  const pr = Object.assign(live.gh.open[0], rowsRevert(live.red, live.g, live.verify));
  assert.deepEqual(revertData(pr.body).failures.map((f) => f.key), [ROWS_KEY]);
  const said = await tick(live.gh);
  assert.ok(said.some((l) => /main is not red/.test(l)) && said.some((l) => /close revert #99: .*a race on main, not #21's/.test(l)), said.join("\n"));
  assert.ok(!writes(live.gh).some((c) => c[0] === "put"), "not merged");
  const comment = writes(live.gh).find((c) => c[1] === "/repos/o/r/issues/99/comments");
  assert.ok(comment[2].body.startsWith("Closed, not merged:") && comment[2].body.includes(live.causeRuns[0].html_url), comment[2].body);
  assert.deepEqual(writes(live.gh).find((c) => c[0] === "patch"), ["patch", "/repos/o/r/pulls/99", { state: "closed" }]);
  assert.ok(writes(live.gh).some((c) => c[1] === "/repos/o/r/issues"), "the flake issue gets it");
});

test("cause: a check given its failures' files runs on branches named for them, so runs made for other files never count", async () => {
  const cfg = { ...CAUSE_CFG, verifyInput: { burst: { input: "jobs" } }, filesInput: "tests" };
  const files = { input: "tests", files: ["test/rows.test.ts"] };
  const tagged = causeWf({ path: ".github/workflows/burst.yml" }, files);
  assert.match(tagged, /^burst-f[0-9a-f]{8}$/);
  assert.notEqual(tagged, causeWf({ path: ".github/workflows/burst.yml" }, { ...files, files: ["test/a.test.ts", "test/rows.test.ts"] }), "another set of files, other branches");
  assert.equal(causeWf({ path: ".github/workflows/burst.yml" }, null), "burst", "no files: the branches as before");
  // Runs from a check without the files (or for fewer of them): not counted, so the check runs again on its own branches.
  const old = rowsCase({ cause: [...side("g", 0), ...side("p", 2)] });
  await tick(old.gh, cfg);
  const sent = writes(old.gh).filter((c) => /dispatches$/.test(c[1])).map((c) => c[2]).filter((b) => /-cause-/.test(b.ref));
  assert.ok(sent.length && sent.every((b) => b.ref.endsWith(`-${tagged}`) && b.inputs.tests === "test/rows.test.ts" && b.inputs.jobs === "npm test (ubuntu-latest)"), JSON.stringify(sent));
  // Its own runs, on its own branches, decide it.
  const own = rowsCase({ cause: [...side("g", 0), ...side("p", 2)], causeWf: tagged });
  const lines = await tick(own.gh, cfg);
  assert.ok(lines.some((l) => /culprit #21 .*: revert: .*so #21 caused it/.test(l)), lines.join("\n"));
});

test("cause: the parent passing 5 of 5 and the culprit failing reverts, and an open revert merges", async () => {
  const { gh } = rowsCase({ cause: [...side("g", 0), ...side("p", 2)] });
  const lines = await tick(gh);
  assert.ok(lines.some((l) => /culprit #21 .*: revert: .*failed in 0 of 5 runs at #21's parent \(ggggggggg\) and in 2 of 5 runs at #21 \(ppppppppp\).*, so #21 caused it/.test(l)), lines.join("\n"));
  assert.ok(writes(gh).some((c) => c[0] === "gql"), "reverted");
  const live = rowsCase({ later: { status: "completed", conclusion: "success" }, cause: [...side("g", 0), ...side("p", 2)], open: [{}], ...headVerify() });
  Object.assign(live.gh.open[0], rowsRevert(live.red, live.g, live.verify));
  await tick(live.gh);
  const arm = writes(live.gh).find((c) => c[0] === "gql" && c[2]?.h);
  assert.equal(arm?.[2].h, 'Revert "Promote releases" (#21) (#99)');
  assert.ok(!arm[2].b.includes("<!--"), "the merge message carries no hidden data");
});


test("land: a green revert gets auto-merge only once its head's verify run passed its failure; one its head still fails is closed", async () => {
  const open = (opts = {}) => {
    const live = rowsCase({ later: null, open: [{}], ...opts });
    Object.assign(live.gh.open[0], rowsRevert(live.red, live.g, live.verify), opts.auto ? { auto_merge: { merge_method: "squash" } } : {});
    return live;
  };
  const armed = (gh) => writes(gh).some((c) => c[0] === "gql" && c[2]?.h);
  // Its checks are green, and nothing ran its failure at its head yet: not armed, and the burst is dispatched there.
  const none = open();
  let lines = await tick(none.gh);
  assert.ok(lines.includes(`o/r: revert #99 not merged yet: \`${ROWS}\` (test/rows.test.ts) hasn't passed on its head's verify run`), lines.join("\n"));
  assert.ok(!armed(none.gh) && !writes(none.gh).some((c) => c[0] === "put"), "not merged");
  assert.deepEqual(writes(none.gh).filter((c) => /dispatches$/.test(c[1])).map((c) => c[2]), [{ ref: `auto-revert/verify-${"h".repeat(12)}` }]);
  // At maxProbes, with another probe run going, its proof run waits for room (a consuming app's revert proof made its third, 2026-12-04).
  const full = open({ extra: [run({ ...BURST, event: "workflow_dispatch", head_branch: `auto-revert/verify-${"z".repeat(12)}-cause-9-1-burst`, head_sha: sha("z"), status: "in_progress", conclusion: null })] });
  lines = await tick(full.gh, { ...CAUSE_CFG, maxProbes: 1 });
  assert.ok(lines.some((l) => /revert #99: its proof run waits: 1 of its probe runs are queued or running, the cap \(maxProbes 1\)/.test(l)), lines.join("\n"));
  assert.ok(!writes(full.gh).some((c) => /dispatches$/.test(c[1])), "no proof run");
  // With auto-merge on before that (someone turned it on), it is turned off.
  const auto = open({ auto: true });
  lines = await tick(auto.gh);
  assert.ok(lines.some((l) => /revert #99 held: .* hasn't passed on its head's verify run; turn its auto-merge off/.test(l)) && auto.gh.calls.some((c) => c[0] === "gql" && c[1].includes("disablePullRequestAuto")), lines.join("\n"));
  // It passed there: auto-merge on, so a merge queue or a base that must be up to date takes it from here.
  const passed = open(headVerify());
  await tick(passed.gh);
  assert.ok(armed(passed.gh), "armed");
  // It failed there: closed, saying so, and its data keeps which failure its head still failed.
  const failed = open(headVerify("failure", TAP(ROWS, "test/rows.test.ts")));
  lines = await tick(failed.gh);
  assert.ok(!armed(failed.gh) && !writes(failed.gh).some((c) => c[0] === "put"), "not merged");
  const close = writes(failed.gh).find((c) => c[0] === "patch");
  assert.deepEqual([close[1], close[2].state, revertData(close[2].body).cleared], ["/repos/o/r/pulls/99", "closed", [ROWS_KEY]]);
  assert.match(writes(failed.gh).find((c) => c[1] === "/repos/o/r/issues/99/comments")[2].body, /still failed when its workflow ran at this revert's head .*, so reverting #21 doesn't fix it and #21 isn't its cause/);
});

test("proof: a head rearm-merges brought up to date needs its own pass: the old head's verify run or pull_request run proves nothing of it", async () => {
  // Armed at h, which its verify run (or its own pull_request run) proved; rearm-merges then merged main (d) into it as u.
  const up = (opts = {}) => {
    const live = rowsCase({ later: null, open: [{}], ...opts });
    Object.assign(live.gh.open[0], rowsRevert(live.red, live.g, live.verify), { auto_merge: { merge_method: "squash" } });
    live.gh.open[0].head = { ...live.gh.open[0].head, sha: sha("u") };
    return live.gh;
  };
  const fresh = (gh) => writes(gh).some((c) => /dispatches$/.test(c[1]) && c[2].ref === `auto-revert/verify-${"u".repeat(12)}`);
  const disarmed = (gh) => writes(gh).some((c) => c[0] === "gql" && c[1].includes("disablePullRequestAuto"));
  const own = (sha_) => {
    const r = run({ ...BURST, event: "pull_request", head_branch: "revert-21-promote", head_sha: sha(sha_), conclusion: "success" });
    return { prRuns: [r], jobsOf: { [r.id]: [{ id: r.id * 10, name: "npm test (ubuntu-latest, 3/14)", status: "completed", conclusion: "success" }] }, extraLogs: { [`job:${r.id * 10}`]: [`ok 7 - ${ROWS}`] }, r };
  };
  // A clean merge of main into h that touched nothing the test reaches: still its own pass, never h's.
  const merged = {
    updated: async (s_) => (s_ === sha("u") ? { from: sha("h"), main: sha("d") } : null),
    commits: async (base, head) => (base === sha("h") ? [{ sha: sha("d"), pr: 22, files: ["src/other.ts"] }] : rowsSrc().commits(base, head)),
  };
  for (const opts of [headVerify(), own("h")]) {
    const gh = up(opts);
    const lines = await tick(gh, CAUSE_CFG, undefined, merged);
    assert.ok(fresh(gh) && disarmed(gh), lines.join("\n"));
    assert.ok(lines.some((l) => l.includes(`revert #99 held: \`${ROWS}\` (test/rows.test.ts) hasn't passed on its head's verify run`)), lines.join("\n"));
  }
  // Its own pull_request run at u passing proves u.
  const mine = own("u");
  const gh = up(mine);
  const lines = await tick(gh);
  assert.ok(!fresh(gh) && !disarmed(gh) && lines.some((l) => l.includes(`its own burst run (${mine.r.html_url}) ran its failures and passed them`)), lines.join("\n"));
});

test("check: the fail-fast incident end to end: a revert whose own run failed only main's known failure and cancelled its failure's shard is held, its verify run tried twice, said once, and landed only once its head passed it and no check it can't read stands", async () => {
  // As it happened in a consuming app (2026-12-02): main failed a window test and a clock test (red before the range too, so
  // main's own); the revert's pull_request run failed the clock test and fail-fast cancelled the window test's shard. Over
  // main's known failures it merged, the window test never run, and main still failed it.
  const CLOCK = "every use of the real clock is pinned";
  const shard = "npm test (ubuntu-latest, 3/14)";
  const clockLog = TAP(CLOCK, "test/clock.test.ts");
  // A run's jobs: lint, the window test's shard and the required aggregate, each [conclusion, log].
  const jobsOf_ = (r, [lint, test, gate = null]) => [
    { id: r.id * 10, name: "lint", conclusion: lint, log: lint === "failure" ? clockLog : [] },
    { id: r.id * 10 + 1, name: shard, conclusion: test, log: test === "success" ? [`ok 7 - ${ROWS}`] : [] },
    ...(gate ? [{ id: r.id * 10 + 2, name: "ci checks", conclusion: gate, log: [] }] : []),
  ].map((j) => ({ ...j, status: "completed", steps: [{ name: j.name, conclusion: j.conclusion }] }));
  // Each job as the check run it reports on the revert's head.
  const checksOf = (r, js, at_) => js.map((j) => ({ name: j.name, status: "completed", conclusion: j.conclusion, started_at: at_, details_url: `https://github.com/o/r/actions/runs/${r.id}/job/${j.id}` }));
  const own = run({ ...BURST, event: "pull_request", head_branch: "revert-21-promote", head_sha: sha("h") });
  const tickAt = async (verifyRun = null, comments = [], ownJobs = ["failure", "cancelled", "failure"]) => {
    const vjobs = verifyRun ? jobsOf_(verifyRun.r, verifyRun.c) : [];
    const ojobs = jobsOf_(own, ownJobs);
    const live = rowsCase({ later: null, open: [{}], also: clockLog, greenLog: clockLog, prRuns: [own], extra: verifyRun ? [verifyRun.r] : [], jobsOf: { [own.id]: ojobs, ...(verifyRun ? { [verifyRun.r.id]: vjobs } : {}) }, extraLogs: Object.fromEntries([...ojobs, ...vjobs].map((j) => [`job:${j.id}`, j.log])) });
    Object.assign(live.gh.open[0], rowsRevert(live.red, live.g, live.verify));
    const get = live.gh.get;
    // The verify run's jobs report on the same commit, after the pull_request run's.
    const checks = { check_runs: [...checksOf(own, ojobs, at(50)), ...(verifyRun ? checksOf(verifyRun.r, vjobs, at(10)) : [])] };
    live.gh.get = async (p) => (p.includes(`/commits/${sha("h")}/check-runs`) ? (live.gh.calls.push(["get", p]), checks) : /\/issues\/99\/comments/.test(p) ? (live.gh.calls.push(["get", p]), comments) : get(p));
    const lines = await tick(live.gh);
    const w = writes(live.gh);
    return { lines, landed: w.some((c) => c[0] === "put" || (c[0] === "gql" && c[2]?.h)), dispatched: w.some((c) => /dispatches$/.test(c[1])), reran: w.some((c) => /rerun-failed-jobs$/.test(c[1])), comment: w.find((c) => c[1] === "/repos/o/r/issues/99/comments")?.[2].body };
  };
  const verifyRun = (c, over = {}) => ({ r: run({ ...BURST, event: "workflow_dispatch", head_branch: `auto-revert/verify-${"h".repeat(12)}`, head_sha: sha("h"), conclusion: c.includes("failure") || c.includes("cancelled") ? "failure" : "success", ...over }), c });
  // Its own run cancelled the shard: no proof, so its workflow is dispatched at its head, and it doesn't land over the
  // known failure.
  let t = await tickAt();
  assert.ok(!t.landed && t.dispatched, t.lines.join("\n"));
  assert.ok(t.lines.includes(`o/r: revert #99 not merged yet: \`${ROWS}\` (test/rows.test.ts) hasn't passed on its head's verify run`), t.lines.join("\n"));
  // The verify run there failed fast the same way: its failed jobs run once more.
  t = await tickAt(verifyRun(["failure", "cancelled"]));
  assert.ok(!t.landed && t.reran && !t.dispatched, t.lines.join("\n"));
  // Cancelled again: no third try, one comment, still held.
  const twice = verifyRun(["failure", "cancelled"], { run_attempt: 2 });
  t = await tickAt(twice);
  assert.ok(!t.landed && !t.reran && !t.dispatched && t.comment.includes(twice.r.html_url), t.lines.join("\n"));
  t = await tickAt(twice, [{ body: t.comment }]);
  assert.ok(!t.landed && !t.comment, "said once");
  // The second try ran it and passed it. Its shard's newest check is the verify run's pass, but the required aggregate
  // failed in the pull_request run beside a cancelled shard: that may hide a failure of its own, so it is held, said once.
  const passed = verifyRun(["failure", "success"], { run_attempt: 2 });
  t = await tickAt(passed);
  assert.ok(!t.landed && /failed there, and not only with failures main already has/.test(t.comment ?? ""), t.lines.join("\n"));
  // Its pull_request run's failed jobs passed when run again: only main's known failure is left, so it is merged over it.
  t = await tickAt(passed, [], ["failure", "success", "success"]);
  assert.ok(t.landed && t.lines.some((l) => /revert #99 fails only what main already fails without it \(every use of the real clock is pinned\); merge it/.test(l)), t.lines.join("\n"));
});

test("judge: a revert a person closed in this red stretch isn't opened again; a culprit whose revert's head still failed it is passed over for it; a later stretch is judged afresh", async () => {
  // This tool's closed revert of #21, as the closed pull requests list it (pull-requests: read is all that reads them).
  const closedRevert = (t, edit = (d) => d) => {
    const pr = rowsRevert(t.red, t.g, t.verify);
    return { number: 99, state: "closed", merged_at: null, body: pr.body.replace(/<!-- auto-revert: (\{.*?\}) -->/s, (_, j) => `<!-- auto-revert: ${JSON.stringify(edit(JSON.parse(j)))} -->`) };
  };
  const listing = (t, closed) => {
    const get = t.gh.get;
    t.gh.get = async (p) => (p.includes("/pulls?state=closed") ? (t.gh.calls.push(["get", p]), closed instanceof Error ? Promise.reject(closed) : closed) : get(p));
    return t.gh;
  };
  const next = (edit) => {
    const t = rowsCase({ later: null });
    return listing(t, [closedRevert(t, edit)]);
  };
  const after = next();
  let lines = await tick(after);
  assert.ok(lines.some((l) => /culprit #21 .*: not reverting: its revert #99 was closed, not merged, for the same failures/.test(l)), lines.join("\n"));
  assert.ok(!writes(after).some((c) => c[0] === "gql"), "no second revert");
  assert.ok(after.calls.some((c) => c[0] === "get" && c[1] === "/repos/o/r/pulls?state=closed&sort=updated&direction=desc&per_page=100&page=1"));
  // One closed for another failure, or for this one in an earlier red stretch (it first failed at another commit then), doesn't stop it.
  // Nor does one its own head cleared (of another failure): no person kept it.
  for (const edit of [(d) => ({ ...d, failures: d.failures.map((f) => ({ ...f, key: "test/other.test.ts :: another" })) }), (d) => ({ ...d, failures: d.failures.map((f) => ({ ...f, first: sha("e") })) }), (d) => ({ ...d, cleared: ["test/other.test.ts :: another"] })]) {
    const gh = next(edit);
    await tick(gh);
    assert.ok(writes(gh).some((c) => c[0] === "gql"), "reverted");
  }
  // Its closed pull requests unreadable: not reverted on a guess, and the tick goes on.
  const blind = rowsCase({ later: null });
  lines = await tick(listing(blind, new Error("GET /repos/o/r/pulls?state=closed: Not Found (HTTP 404)")));
  assert.ok(lines.some((l) => /culprit #21 .*: not reverting: its closed pull requests can't be read, so whether a person closed a revert of it isn't known/.test(l)), lines.join("\n"));
  // Closed because its head still failed it: #21 is passed over for it while it fails from p, so nothing else in the
  // range left, it is unattributed, not reverted again and not skipped forever as a person's close.
  const t = rowsCase({ later: null });
  lines = await tick(listing(t, [closedRevert(t, (d) => ({ ...d, cleared: [ROWS_KEY] }))]));
  assert.ok(lines.some((l) => l.includes(`unattributed: #21 cleared, its revert still failing it at its head; no other pull request in the range touches what it reaches`)), lines.join("\n"));
  assert.ok(!writes(t.gh).some((c) => c[0] === "gql"), "no revert");
});

test("cause: a later green run at a commit before the culprit, or one that skipped the test, starts no cause check: the revert goes ahead", async () => {
  const pass = { name: "npm test (ubuntu-latest, 3/14)", status: "completed", conclusion: "success" };
  // A bisect run at g, before #21 in commit order, though created after the red run.
  const bisect = run({ ...BURST, event: "workflow_dispatch", head_branch: `auto-revert/bisect-${"g".repeat(12)}`, head_sha: sha("g"), conclusion: "success" });
  const before = rowsCase({ later: null, extra: [bisect], jobsOf: { [bisect.id]: [{ ...pass, id: bisect.id * 10 }] } });
  let lines = await tick(before.gh);
  assert.ok(lines.some((l) => /culprit #21 .*: revert$/.test(l)), lines.join("\n"));
  assert.ok(!writes(before.gh).some((c) => /-cause-/.test(JSON.stringify(c))), "no cause check");
  for (const later of [{ laterLog: [`ok 7 - ${ROWS} # SKIP`] }, { laterLog: ["Not run: 1 cases that failed on main's last two runs too:", `  test/rows.test.ts > ${ROWS}`, "| test/rows.test.ts | 3 | 0 | 1 | 9 |"] }, { job: "skipped" }, { laterLog: ["ok 7 - another test"] }]) {
    const { gh } = rowsCase(later);
    lines = await tick(gh);
    assert.ok(lines.some((l) => /culprit #21 .*: revert$/.test(l)), `${JSON.stringify(later)}\n${lines.join("\n")}`);
    assert.ok(!writes(gh).some((c) => /-cause-/.test(JSON.stringify(c))), "no cause check");
  }
  // A known-failing list's judge, with no TAP: its log naming the file it judged is the test run.
  const judged = rowsCase({ laterLog: ["| test/rows.test.ts | 3 | 0 | 0 | 9 |"] });
  lines = await tick(judged.gh);
  assert.ok(lines.some((l) => /culprit #21 .*revert pending: .*a cause check runs it/.test(l)), lines.join("\n"));
});

test("lone: a burst red blamed only as the range's one pull request, which changed CI scripts and another test, blames nobody: a flake line, no revert", async () => {
  // As it happened in a consuming app: the window test failed in the burst, again at the same commit, and the range's one
  // pull request had changed only a CI script and that script's own test.
  const ci = ["scripts/main-reopen.ts", "test/main-closed.test.ts"];
  const { gh, red } = rowsCase({ later: null });
  const lines = await tick(gh, CAUSE_CFG, ci);
  assert.ok(lines.some((l) => /culprit #21 .*not reverting: #21 was blamed only as the range's one pull request, and it changed only paths the test doesn't load \(scripts\/main-reopen\.ts, test\/main-closed\.test\.ts\)/.test(l)), lines.join("\n"));
  assert.ok(!writes(gh).some((c) => c[0] === "gql" || /-cause-/.test(JSON.stringify(c))), "no revert, no cause check");
  const issue = writes(gh).find((c) => c[1] === "/repos/o/r/issues");
  assert.ok(issue[2].body.includes(`- #21: \`${ROWS}\` (test/rows.test.ts) failed in main's \`burst\` (${red.html_url}) at ppppppppp and passed at ggggggggg; #21 was blamed only`), issue[2].body);
  // What the test's job runs isn't CI-only for it: its workflow, a local action it uses, a script a step runs. A change there
  // goes to a cause check.
  for (const runs of [".github/workflows/burst.yml", ".github/actions/setup-webkit/action.yml", "scripts/burst.mjs"]) {
    const own = rowsCase({ later: null });
    const said = await tick(own.gh, CAUSE_CFG, [runs]);
    assert.ok(said.some((l) => /culprit #21 .*revert pending: .*only as the range's one pull request: nothing it changed reaches it; a cause check runs it/.test(l)), `${runs}\n${said.join("\n")}`);
  }
  // A rename out of product code moved product code: not CI-only.
  const f = { test: ROWS, file: "test/rows.test.ts" };
  assert.equal(ciOnlyCleared({ pr: 21, files: ["scripts/polyfill.ts"], deleted: ["src/polyfill.ts"], added: ["scripts/polyfill.ts"] }, f), null);
  assert.match(ciOnlyCleared({ pr: 21, files: ["scripts/main-reopen.ts", "docs/x.md"], deleted: [], added: [] }, f), /changed only paths the test doesn't load/);
  // A repository's outsideRelease paths (a website's folder) are not loaded by a test either; a product file beside them is.
  const site = { pr: 22, files: ["site/web/src/index.css"], deleted: [], added: [] };
  assert.equal(ciOnlyCleared(site, f), null);
  assert.match(ciOnlyCleared(site, f, new Set(), ["^site/"]), /changed only paths the test doesn't load/);
  assert.equal(ciOnlyCleared({ ...site, files: [...site.files, "src/app/a.ts"] }, f, new Set(), ["^site/"]), null);
});

test("lone: a culprit nothing of which reaches the failure is reverted only when its parent passes every cause run and it fails one; a reachable one as before", async () => {
  const code = ["release/promote.ts"];
  // Reproducing at the culprit is not enough: 5 runs at its parent and 5 at it, and no revert yet.
  const first = rowsCase({ later: null });
  let lines = await tick(first.gh, CAUSE_CFG, code);
  assert.ok(lines.some((l) => /culprit #21 .*revert pending: #21 is blamed for .* only as the range's one pull request: nothing it changed reaches it; a cause check runs it at #21's parent \(g{9}\) and at #21 \(p{9}\)/.test(l)), lines.join("\n"));
  assert.equal(writes(first.gh).filter((c) => /dispatches$/.test(c[1])).length, 10);
  assert.ok(!writes(first.gh).some((c) => c[0] === "gql"));
  // The parent passed 5 of 5 and the culprit failed 2: reverted.
  const caused = rowsCase({ later: null, cause: [...side("g", 0), ...side("p", 2)] });
  lines = await tick(caused.gh, CAUSE_CFG, code);
  assert.ok(lines.some((l) => /culprit #21 .*: revert: .*failed in 0 of 5 runs at #21's parent .* and in 2 of 5 runs at #21 .*, so #21 caused it/.test(l)), lines.join("\n"));
  assert.ok(writes(caused.gh).some((c) => c[0] === "gql"), "reverted");
  // The parent failed it too: a race on main.
  const race = rowsCase({ later: null, cause: [...side("g", 1), ...side("p", 2)] });
  lines = await tick(race.gh, CAUSE_CFG, code);
  assert.ok(lines.some((l) => /culprit #21 .*not reverting: .*: a race on main, not #21's/.test(l)) && !writes(race.gh).some((c) => c[0] === "gql"), lines.join("\n"));
  // A culprit that reaches one of its failures is reverted on reproducing, as before, though another failure in the run is
  // one nothing it changed reaches.
  const mixed = rowsCase({ later: null, also: TAP("a window opens", "test/window.test.ts") });
  lines = await tick(mixed.gh);
  assert.ok(lines.some((l) => /"a window opens": .*-> #21 \(the only pull request in the range/.test(l)) && lines.some((l) => /culprit #21 .*: revert$/.test(l)), lines.join("\n"));
  // A culprit whose change the test imports is reverted on reproducing, with no cause check, as before.
  const reachable = rowsCase({ later: null });
  lines = await tick(reachable.gh);
  assert.ok(lines.some((l) => /-> #21 \(changed src\/rows\.ts, 1 reference from the failure/.test(l)) && lines.some((l) => /culprit #21 .*: revert$/.test(l)), lines.join("\n"));
  assert.ok(writes(reachable.gh).some((c) => c[0] === "gql") && !writes(reachable.gh).some((c) => /-cause-/.test(JSON.stringify(c))));
});

test("earlier: a test that failed main's burst at a commit before the suspect's tree clears it, though the burst passed in between and the red is a bisect run's", async () => {
  // Main e, g, p (#21), d. The burst failed the window test at e, passed at g, then failed at p. The red at e is a bisect run,
  // dispatched after g's run: neither a push run nor created before the range began, so it was never read, and #21, whose
  // change the test imports, was blamed.
  const earlier = (c, over = {}) => run({ ...BURST, event: "workflow_dispatch", head_branch: `auto-revert/bisect-${c.repeat(12)}`, head_sha: sha(c), created_at: at(40), updated_at: at(35), ...over });
  const e = earlier("e");
  const cleared = rowsCase({ later: null, extra: [e], extraLogs: { [e.id]: TAP(ROWS, "test/rows.test.ts") } });
  let lines = await tick(cleared.gh);
  assert.ok(lines.some((l) => new RegExp(`culprit #21 .*not reverting: it failed the same way on main before #21: https://x/run/${e.id} \\(e{9}`).test(l)), lines.join("\n"));
  assert.ok(!writes(cleared.gh).some((c) => c[0] === "gql" || /-cause-/.test(JSON.stringify(c))), "no revert, no cause check");
  const issue = writes(cleared.gh).find((c) => c[1] === "/repos/o/r/issues");
  assert.ok(issue[2].body.includes(`- #21: \`${ROWS}\` (test/rows.test.ts) failed on main at eeeeeeeee (https://x/run/${e.id}), before #21's tree, so main already had it and #21 isn't blamed`), issue[2].body);
  // A red at a commit that isn't before #21's tree (not on main's first-parent line) clears nothing.
  const z = earlier("z", { run_number: 1 });
  const elsewhere = rowsCase({ later: null, extra: [z], extraLogs: { [z.id]: TAP(ROWS, "test/rows.test.ts") } });
  lines = await tick(elsewhere.gh);
  assert.ok(lines.some((l) => /culprit #21 .*: revert$/.test(l)) && writes(elsewhere.gh).some((c) => c[0] === "gql"), lines.join("\n"));
  // #21 changed the failing test: still blamed, as before.
  const ownE = earlier("e");
  const changed = rowsCase({ later: null, extra: [ownE], extraLogs: { [ownE.id]: TAP(ROWS, "test/rows.test.ts") } });
  lines = await tick(changed.gh, CAUSE_CFG, ["test/rows.test.ts"]);
  assert.ok(lines.some((l) => /-> #21 \(changed test\/rows\.test\.ts, which the failure names/.test(l)) && lines.some((l) => /culprit #21 .*: revert$/.test(l)) && writes(changed.gh).some((c) => c[0] === "gql"), lines.join("\n"));
});

test("earlier: the tool's open revert of a suspect main failed the test before is closed, not merged", async () => {
  const e = run({ ...BURST, event: "workflow_dispatch", head_branch: `auto-revert/bisect-${"e".repeat(12)}`, head_sha: sha("e"), created_at: at(40), updated_at: at(35) });
  const live = rowsCase({ later: { status: "completed", conclusion: "success" }, open: [{}], extra: [e], extraLogs: { [e.id]: TAP(ROWS, "test/rows.test.ts") } });
  Object.assign(live.gh.open[0], rowsRevert(live.red, live.g, live.verify));
  const lines = await tick(live.gh);
  assert.ok(lines.some((l) => new RegExp(`close revert #99: main already failed it before #21's tree: https://x/run/${e.id} \\(e{9}\\)`).test(l)), lines.join("\n"));
  assert.ok(!writes(live.gh).some((c) => c[0] === "put" || /-cause-/.test(JSON.stringify(c))), "not merged, no cause check");
  assert.deepEqual(writes(live.gh).find((c) => c[0] === "patch"), ["patch", "/repos/o/r/pulls/99", { state: "closed" }]);
  assert.ok(writes(live.gh).find((c) => c[1] === "/repos/o/r/issues")[2].body.includes("before #21's tree"));
  // A revert opened before the rule keeps no range start (nor whether its culprit changed the test): not closed by it.
  const proof = headVerify();
  const old = rowsCase({ later: null, open: [{}], extra: [e, ...proof.extra], jobsOf: proof.jobsOf, extraLogs: { [e.id]: TAP(ROWS, "test/rows.test.ts"), ...proof.extraLogs } });
  const pr = Object.assign(old.gh.open[0], rowsRevert(old.red, old.g, old.verify));
  pr.body = pr.body.replace(/,"before":"[^"]*"/g, "");
  assert.ok(!revertData(pr.body).failures[0].before);
  const said = await tick(old.gh);
  assert.ok(!said.some((l) => /close revert #99/.test(l)) && writes(old.gh).some((c) => c[0] === "gql" && c[2]?.h), said.join("\n"));
});

test("earlier: the same test is the same file and case, or the same file where a log names no case", () => {
  const f = { key: `test/rows.test.ts :: ${ROWS}`, test: ROWS, file: "test/rows.test.ts" };
  const red = (g) => [{ run: run({ head_sha: sha("e") }), keys: new Set([g.key]), failures: [g] }];
  const x = { failure: f };
  assert.match(knownBefore(x, { pr: 21, earlier: red({ key: "test/rows.test.ts :: test/rows.test.ts", test: "test/rows.test.ts", file: "test/rows.test.ts" }) }), /failed the same way on main before #21/);
  assert.equal(knownBefore(x, { pr: 21, earlier: red({ key: "test/rows.test.ts :: another case", test: "another case", file: "test/rows.test.ts" }) }), null, "another case in the same file is another test");
});

// A consuming app, 2026-11-29: three window tests failed on two main runs in a row. The merge that broke them, two imports
// from them, was picked from the range's five pull requests, so revertOnlyNamed opened an issue and eight ticks reverted
// nothing while main stayed red. A pick from several is settled by its cause check: one run of the
// failing workflow at its parent and one at it, since the failure already reproduced.
// Here: ci red at n (#11 picked from #11, #12 and #13, two references away), and again at the verify run there.
const PICK_CFG = { workflows: ["ci"], minRedMinutes: 0, rerun: false, revertOnlyNamed: true };
function pickCase(cause = []) {
  const g = run({ conclusion: "success", head_sha: sha("g") });
  const red = run({ head_sha: sha("n"), updated_at: at(20) });
  const verify = run({ event: "workflow_dispatch", head_branch: `auto-revert/verify-${"n".repeat(12)}`, head_sha: sha("n") });
  const fail = TAP("x works", "test/x.test.ts");
  const logs = { [red.id]: fail, [verify.id]: fail };
  const causeRuns = cause.map(([c, failed]) => {
    const r = run({ event: "workflow_dispatch", head_branch: `auto-revert/verify-${c.repeat(12)}-cause-11-1-ci`, head_sha: sha(c), conclusion: failed ? "failure" : "success" });
    if (failed) logs[r.id] = fail;
    return r;
  });
  return fakeGitHub([red, g], logs, { dispatched: [verify, ...causeRuns] });
}
const pickTick = async (gh) => {
  const lines = [];
  await check("o/r", PICK_CFG, { a: gh, now: NOW, apply: true, log: (l) => lines.push(l), source: async () => src() });
  return lines;
};

test("picked: a reproduced culprit picked from several runs once at its parent and once at it, not an issue", async () => {
  const gh = pickCase();
  const lines = await pickTick(gh);
  assert.ok(lines.some((l) => /culprit #11 "Breaks y \(#11\)": revert pending: #11 was picked from 3 pull requests in the range \(changed src\/y\.ts, 2 references from the failure\); a cause check runs it at #11's parent \(g{9}\) and at #11 \(b{9}\)$/.test(l)), lines.join("\n"));
  assert.deepEqual(writes(gh).filter((c) => /dispatches$/.test(c[1])).map((c) => c[2].ref), [`auto-revert/verify-${"g".repeat(12)}-cause-11-1-ci`, `auto-revert/verify-${"b".repeat(12)}-cause-11-1-ci`]);
  assert.ok(!writes(gh).some((c) => c[0] === "gql" || c[1] === "/repos/o/r/issues"), "neither a revert nor an issue yet");
});

test("picked: passing at its parent and failing at it reverts the pick; failing at its parent too, or passing at both, opens the issue", async () => {
  const caused = pickCase([["g", false], ["b", true]]);
  let lines = await pickTick(caused);
  assert.ok(lines.some((l) => /culprit #11 .*: revert: #11 was picked from 3 .*failed in 0 of 1 run at #11's parent \(g{9}\) and in 1 of 1 run at #11 \(b{9}\).*, so #11 caused it/.test(l)), lines.join("\n"));
  assert.ok(writes(caused).some((c) => c[0] === "gql"), "reverted");
  for (const cause of [[["g", true], ["b", true]], [["g", false], ["b", false]]]) {
    const gh = pickCase(cause);
    lines = await pickTick(gh);
    assert.ok(lines.some((l) => /culprit #11 .*: an issue, not a revert: #11 was picked from 3 pull requests in the range .*at #11's parent/.test(l)), lines.join("\n"));
    assert.ok(!writes(gh).some((c) => c[0] === "gql") && writes(gh).some((c) => c[1] === "/repos/o/r/issues"), "an issue, no revert");
  }
});

// The message GitHub's primary rate limit refused a consuming app's write token with, 08:04 to 08:13Z on 2026-11-29.
const LIMITED = "gh: API rate limit exceeded for user ID 1. If you reach out to GitHub Support for help, please include the request ID 0000:0000:0000000:0000000:00000000 and timestamp 2026-11-29 08:04:20 UTC. For more on scraping GitHub and how it may affect your rights, please review our Terms of Service (https://docs.github.com/en/site-policy/github-terms/github-terms-of-service). (HTTP 403)";

test("rate limit: gh's refusal still reads as one once cut to its last 200 characters", () => {
  assert.ok(isRateLimit(new Error(`POST /repos/o/r/git/refs: ${ghError(`* Request at x\n${LIMITED}\n`)}`)));
});

test("rate limit: a refused call waits for the reset and is tried once more when the reset comes before the deadline; otherwise it keeps the reset", async () => {
  const refused = () => new Error(`GET /repos/o/r/actions/runs: ${LIMITED}`);
  const slept = [];
  const opts = { reset: async () => NOW + 4 * 60000, now: () => NOW, sleep: async (ms) => slept.push(ms) };
  assert.equal(await untilReset(refused(), { ...opts, deadline: NOW + 10 * 60000 }), true);
  assert.deepEqual(slept, [4 * 60000 + 1000]);
  const late = refused();
  assert.equal(await untilReset(late, { ...opts, deadline: NOW + 2 * 60000 }), false);
  assert.equal(late.reset, NOW + 4 * 60000);
  assert.equal(await untilReset(new Error("GET x: gh: Not Found (HTTP 404)"), { ...opts, deadline: NOW + 10 * 60000 }), false);
  assert.equal(slept.length, 1);
});

test("rate limit: a refused log or annotations read ends the tick and asks for a run after the reset, not a red judged infrastructure or a log kept as empty", async () => {
  const g = run({ conclusion: "success", head_sha: sha("g") });
  const red = run({ head_sha: sha("n") });
  for (const what of ["lines", "annotations"]) {
    const gh = fakeGitHub([red, g], { [red.id]: TAP("x works", "test/x.test.ts") });
    const err = Object.assign(new Error(`GET /repos/o/r/actions/jobs/${red.id * 10}/logs: ${LIMITED}`), { reset: NOW + 33 * 60000 });
    if (what === "lines") gh.lines = () => (async function* () { throw err; })();
    else {
      gh.lines = () => (async function* () {})();
      const get = gh.get;
      gh.get = async (p) => (p.includes("/annotations") ? Promise.reject(err) : get(p));
    }
    const cache = {};
    await assert.rejects(runFailures("o/r", red, { a: gh, files: FILES, cache }), /rate limit/);
    assert.equal(what === "lines" ? cache.jobs : cache.notes, undefined, `${what}: nothing kept`);
    const lines = [];
    const out = [];
    const orig = console.log;
    console.log = (l) => lines.push(l);
    const prev = process.exitCode;
    CONFIG.repos["o/r"] = { workflows: ["ci"], minRedMinutes: 0, rerun: false };
    try {
      await main(["--self", "o/r"], NOW, gh, { source: async () => src(), output: (k, v) => out.push([k, v]) });
      assert.equal(process.exitCode ?? 0, 0);
    } finally {
      console.log = orig;
      process.exitCode = prev;
      delete CONFIG.repos["o/r"];
    }
    assert.ok(!lines.some((l) => /infrastructure only|no culprit/.test(l)), lines.join("\n"));
    assert.deepEqual(out, [["rerun_at", String((NOW + 33 * 60000) / 1000)]], `${what}: ${lines.join("\n")}`);
  }
});

// A consuming app, 2026-11-29: a Windows journey broke in a range of six merges whose push runs a shared concurrency group
// had cancelled. Nothing a merge changed is in the failing test's reach, so auto-revert said "no culprit" on every tick, and
// the break showed only when two release candidates failed ci 90 minutes later. Main here, oldest first: g (green ci), then
// #1 (CI), #2 (docs), #3 (the break), #4 (engine), #5 (shell) and #6 (newest, red twice: its run and its verify run).
const SCAN_MAIN = [
  { c: "b", pr: 1, files: [".github/workflows/record.yml"] },
  { c: "d", pr: 2, files: ["docs/mail.md"] },
  { c: "k", pr: 3, files: ["src/app/meeting.tsx"] },
  { c: "e", pr: 4, files: ["engine/main.rs"] },
  { c: "s", pr: 5, files: ["src/app/shell.tsx"] },
  { c: "n", pr: 6, files: ["src/app/sidecar.tsx"] },
].map(({ c, pr, files }, i, all) => ({ sha: sha(c), parent: sha(i ? all[i - 1].c : "g"), subject: `Merge ${pr} (#${pr})`, pr, files }));
const scanSrc = () => src({
  files: async () => new Set(["test/chats.test.ts", "scripts/chats.ts", ...SCAN_MAIN.flatMap((c) => c.files)]),
  read: async (_, p) => ({ "test/chats.test.ts": `import { chats } from "../scripts/chats.ts";\n`, "scripts/chats.ts": "export const chats = 1;\n" })[p] ?? null,
  commits: async (base, head) => {
    const order = [sha("g"), ...SCAN_MAIN.map((c) => c.sha)];
    return SCAN_MAIN.slice(order.indexOf(base), order.indexOf(head)).reverse();
  },
  order: async () => new Map([sha("g"), ...SCAN_MAIN.map((c) => c.sha)].map((s, i) => [s, i])),
});
const SCAN_CFG = { workflows: ["ci"], bisectRuns: ["ci"], minRedMinutes: 0, rerun: false, revertOnlyNamed: true };
// bisect: [commit, failed] for each ci run already dispatched on auto-revert/bisect-<sha> inside the range; inflight: other
// probe runs listed with them (maxProbes counts those queued or running).
function scanCase({ bisect = [], open = [], inflight = [] } = {}) {
  const g = run({ conclusion: "success", head_sha: sha("g") });
  const red = run({ head_sha: sha("n"), updated_at: at(20) });
  const verify = run({ event: "workflow_dispatch", head_branch: `auto-revert/verify-${"n".repeat(12)}`, head_sha: sha("n") });
  const fail = TAP("chats open in the real window", "test/chats.test.ts");
  const logs = { [red.id]: fail, [verify.id]: fail };
  const jobsOf = {};
  const runs = bisect.map(([c, failed]) => {
    const r = run({ event: "workflow_dispatch", head_branch: `auto-revert/bisect-${c.repeat(12)}`, head_sha: sha(c), conclusion: failed ? "failure" : "success", created_at: at(15), updated_at: at(5) });
    if (failed) logs[r.id] = fail;
    // A passed bisect run ran the job that fails (a bisect run judges only the jobs it ran).
    else jobsOf[r.id] = [{ id: r.id * 10, name: "npm test (ubuntu-latest, 3/14)", status: "completed", conclusion: "success", steps: [] }];
    return r;
  });
  return Object.assign(fakeGitHub([red, g], logs, { dispatched: [verify, ...runs, ...inflight], open, jobsOf }), { red });
}
const scanTick = async (gh) => {
  const lines = [];
  await check("o/r", SCAN_CFG, { a: gh, now: NOW, apply: true, log: (l) => lines.push(l), source: async () => scanSrc() });
  return lines;
};

test("scan: a reproduced failure nothing in its range of several reaches runs its workflow once at each commit inside the range", async () => {
  const gh = scanCase();
  const lines = await scanTick(gh);
  assert.ok(lines.some((l) => /"chats open in the real window": failing since n{9} .*unattributed: no pull request in the range touches what it reaches/.test(l)), lines.join("\n"));
  assert.ok(lines.some((l) => /dispatch ci\.yml once at each of 5 commits from #1 to #5, to find where it began/.test(l)), lines.join("\n"));
  assert.deepEqual(writes(gh).filter((c) => /dispatches$/.test(c[1])).map((c) => c[2].ref), ["b", "d", "k", "e", "s"].map((c) => `auto-revert/bisect-${c.repeat(12)}`));
  assert.ok(!writes(gh).some((c) => c[0] === "gql" || c[1] === "/repos/o/r/issues"), "neither a revert nor an issue");
  // Once they ran, the range is the one merge that broke it, and its cause check judges that; none is dispatched again.
  const again = scanCase({ bisect: [["b", false], ["d", false], ["k", true], ["e", true], ["s", true]] });
  const said = await scanTick(again);
  assert.ok(said.some((l) => /culprit #3 .*revert pending: .*a cause check runs it at #3's parent \(d{9}\) and at #3 \(k{9}\)/.test(l)), said.join("\n"));
  assert.ok(!writes(again).some((c) => /bisect-/.test(JSON.stringify(c))), "nothing dispatched again");
});

// #557's review: a bisect run given some jobs must not bound the range of a failure in a job it skipped, nor end main's red.
test("scan: a bisect run named the red run's failed jobs judges only the jobs it ran", async () => {
  // n (red) fails the chats test in npm test and journey j2 in its own job. A bisect run at d ran npm test only and passed it.
  const g = run({ conclusion: "success", head_sha: sha("g") });
  const red = run({ head_sha: sha("n"), updated_at: at(20) });
  const d = run({ event: "workflow_dispatch", head_branch: `auto-revert/bisect-${"d".repeat(12)}`, head_sha: sha("d"), conclusion: "success", created_at: at(15), updated_at: at(5) });
  // Both failures reproduced at n (its verify run), so each is scanned.
  const verify = run({ event: "workflow_dispatch", head_branch: `auto-revert/verify-${"n".repeat(12)}`, head_sha: sha("n") });
  const fail = TAP("chats open in the real window", "test/chats.test.ts");
  const journey = TAP("j2 sends", "test/j2.test.ts");
  const jobsOf = {
    [red.id]: [{ id: 1, name: "npm test (ubuntu-latest, 3/14)", status: "completed", conclusion: "failure", runner_id: 1, steps: [{ name: "npm test", conclusion: "failure" }] }, { id: 2, name: "journeys (ubuntu-latest, 2/10)", status: "completed", conclusion: "failure", runner_id: 1, steps: [{ name: "journeys", conclusion: "failure" }] }],
    [d.id]: [{ id: 3, name: "npm test (ubuntu-latest, 3/14)", status: "completed", conclusion: "success", steps: [] }, { id: 4, name: "journeys (ubuntu-latest, ${{ matrix.group }})", status: "completed", conclusion: "skipped", steps: [] }],
    [verify.id]: [{ id: 5, name: "npm test (ubuntu-latest, 3/14)", status: "completed", conclusion: "failure", runner_id: 1, steps: [{ name: "npm test", conclusion: "failure" }] }, { id: 6, name: "journeys (ubuntu-latest, 2/10)", status: "completed", conclusion: "failure", runner_id: 1, steps: [{ name: "journeys", conclusion: "failure" }] }],
  };
  const gh = fakeGitHub([red, g], { "job:1": fail, "job:2": journey, "job:5": fail, "job:6": journey }, { dispatched: [verify, d], jobsOf });
  const lines = [];
  await check("o/r", { ...SCAN_CFG, verifyInput: { ci: { input: "jobs" } } }, { a: gh, now: NOW, apply: false, log: (l) => lines.push(l), source: async () => scanSrc() });
  assert.ok(lines.some((l) => /"chats open in the real window": failing since n{9}.*passing at d{9}/.test(l)), lines.join("\n"));
  assert.ok(lines.some((l) => /"j2 sends": failing since n{9}.*passing at g{9}/.test(l)), `d skipped journeys: g bounds j2's range\n${lines.join("\n")}`);
  // j2's range still holds d: a scan for it runs there. Each range's runs name its own failure's job only: npm test for chats'
  // three commits, journeys for j2's five, so a journey's bisect never runs every job the red run failed.
  const scans = lines.filter((l) => /would dispatch ci\.yml once at each of/.test(l));
  assert.deepEqual(scans.map((l) => /once at each of (\d+) commit/.exec(l)[1]), ["3", "5"], lines.join("\n"));
  assert.deepEqual(scans.map((l) => /its failed job only \(([^)]+\))\)/.exec(l)?.[1]), ["npm test (ubuntu-latest)", "journeys (ubuntu-latest)"], lines.join("\n"));
  // With filesInput, j2's failure, which names no file, no longer keeps chats' runs whole: they run chats' file alone.
  const filed = fakeGitHub([red, g], { "job:1": fail, "job:2": journey, "job:5": fail, "job:6": journey }, { dispatched: [verify, d], jobsOf });
  await check("o/r", { ...SCAN_CFG, verifyInput: { ci: { input: "jobs" } }, filesInput: "tests" }, { a: filed, now: NOW, apply: true, log() {}, source: async () => scanSrc() });
  const bisectRefs = writes(filed).filter((c) => /dispatches$/.test(c[1]) && c[2].ref.includes("bisect-")).map((c) => c[2].ref);
  assert.deepEqual(bisectRefs.filter((ref) => branchFiles(ref)).map((ref) => [...branchFiles(ref)].join()), ["test/chats.test.ts", "test/chats.test.ts", "test/chats.test.ts"], bisectRefs.join("\n"));
  assert.equal(bisectRefs.filter((ref) => !branchFiles(ref)).length, 5, `j2's five run its job whole\n${bisectRefs.join("\n")}`);
  // A second run at d that skipped journeys too: d isn't sent a third, and the rest of j2's range is.
  const d2 = { ...d, id: d.id + 1000, run_number: d.id + 1000 };
  const twice = [];
  await check("o/r", { ...SCAN_CFG, verifyInput: { ci: { input: "jobs" } } }, { a: fakeGitHub([red, g], { "job:1": fail, "job:2": journey, "job:5": fail, "job:6": journey }, { dispatched: [verify, d, d2], jobsOf: { ...jobsOf, [d2.id]: jobsOf[d.id] } }), now: NOW, apply: false, log: (l) => twice.push(l), source: async () => scanSrc() });
  assert.deepEqual(twice.filter((l) => /would dispatch ci\.yml once at each of/.test(l)).map((l) => /once at each of (\d+) commit/.exec(l)[1]), ["3", "4"], twice.join("\n"));
  // d still running: neither range sends it again, and nothing it has yet to finish counts as judged.
  const going = { ...d, status: "in_progress", conclusion: null };
  const running = fakeGitHub([red, g], { "job:1": fail, "job:2": journey, "job:5": fail, "job:6": journey }, { dispatched: [verify, going], jobsOf: { ...jobsOf, [d.id]: [{ ...jobsOf[d.id][0], status: "in_progress", conclusion: null }, jobsOf[d.id][1]] } });
  await check("o/r", { ...SCAN_CFG, verifyInput: { ci: { input: "jobs" } } }, { a: running, now: NOW, apply: true, log() {}, source: async () => scanSrc() });
  const sentTo = writes(running).filter((c) => /dispatches$/.test(c[1])).map((c) => c[2].ref).filter((ref) => ref.includes("bisect-"));
  assert.ok(sentTo.length && !sentTo.includes(`auto-revert/bisect-${"d".repeat(12)}`), sentTo.join(", "));
  // With no bisect run, both failures share the range: an open fix for the chats test holds only its scan, not j2's.
  const fixing = [{ number: 71, title: "Chats open again", body: "test/chats.test.ts fails on main", head: { ref: "lane/chats" }, labels: [{ name: "fixes-main" }] }];
  const held = [];
  await check("o/r", { ...SCAN_CFG, verifyInput: { ci: { input: "jobs" } } }, { a: fakeGitHub([red, g], { "job:1": fail, "job:2": journey, "job:5": fail, "job:6": journey }, { dispatched: [verify], jobsOf, open: fixing }), now: NOW, apply: true, log: (l) => held.push(l), source: async () => scanSrc() });
  assert.ok(held.some((l) => /not scanning: a fix is open \(#71\)/.test(l)) && held.some((l) => /dispatch ci\.yml once at each of/.test(l)), held.join("\n"));
});

test("bisectBranch: a set of files names its branch, which reads back as the same set; one too long or odd runs whole jobs", () => {
  const files = { input: "tests", files: ["test/a.test.ts", "test/sub/b.test.ts"] };
  const { ref } = bisectBranch(sha("c"), files);
  assert.equal(ref, `auto-revert/bisect-${"c".repeat(12)}-files-test+a.test.ts,test+sub+b.test.ts`);
  assert.ok(!ref.slice("auto-revert/".length).includes("/"), "one path component: the caller's auto-revert/bisect-* filter matches it");
  assert.deepEqual([...branchFiles(ref)], files.files);
  assert.equal(branchFiles(`auto-revert/bisect-${"c".repeat(12)}`), null, "a plain branch: whole jobs");
  assert.deepEqual(bisectBranch(sha("c"), { ...files, files: Array.from({ length: 12 }, (_, i) => `test/long-name-${i}.test.ts`) }), { ref: `auto-revert/bisect-${"c".repeat(12)}`, files: null });
  assert.deepEqual(bisectBranch(sha("c"), { ...files, files: ["test/a b.test.ts"] }).files, null);
});

// #568's review: a bisect run at C5 for a.test.ts ran npm test, and a newer red's b.test.ts, in the same job, broke before C5.
test("scan: a bisect run given a.test.ts never bounds b.test.ts, and its commit is scanned again for b", async () => {
  const g = run({ conclusion: "success", head_sha: sha("g") });
  const red = run({ head_sha: sha("n"), updated_at: at(20) });
  const verify = run({ event: "workflow_dispatch", head_branch: `auto-revert/verify-${"n".repeat(12)}`, head_sha: sha("n") });
  const d = run({ event: "workflow_dispatch", head_branch: bisectBranch(sha("d"), { input: "tests", files: ["test/chats.test.ts"] }).ref, head_sha: sha("d"), conclusion: "success", created_at: at(15), updated_at: at(5) });
  const both = [...TAP("chats open in the real window", "test/chats.test.ts"), ...TAP("calls ring", "test/calls.test.ts")];
  const shard = (id, conclusion) => ({ id, name: "npm test (ubuntu-latest, 1/1)", status: "completed", conclusion, runner_id: 1, steps: [{ name: "npm test", conclusion }] });
  const gh = fakeGitHub([red, g], { "job:1": both, "job:2": both }, { dispatched: [verify, d], jobsOf: { [red.id]: [shard(1, "failure")], [verify.id]: [shard(2, "failure")], [d.id]: [shard(3, "success")] } });
  const lines = [];
  const files = new Set(["test/chats.test.ts", "test/calls.test.ts", "scripts/chats.ts", ...SCAN_MAIN.flatMap((c) => c.files)]);
  await check("o/r", { ...SCAN_CFG, verifyInput: { ci: { input: "jobs" } }, filesInput: "tests" }, { a: gh, now: NOW, apply: true, log: (l) => lines.push(l), source: async () => ({ ...scanSrc(), files: async () => files }) });
  assert.ok(lines.some((l) => /"chats open in the real window": failing since n{9}.*passing at d{9}/.test(l)), lines.join("\n"));
  assert.ok(lines.some((l) => /"calls ring": failing since n{9}.*passing at g{9}/.test(l)), `d ran only chats: g bounds calls\n${lines.join("\n")}`);
  const refs = writes(gh).filter((c) => /dispatches$/.test(c[1])).map((c) => c[2].ref);
  assert.ok(refs.includes(bisectBranch(sha("d"), { input: "tests", files: ["test/calls.test.ts"] }).ref), `d is run again, for calls' file\n${refs.join("\n")}`);
  assert.ok(refs.every((ref) => [...branchFiles(ref)].length === 1), `each range's runs name its own failure's file only\n${refs.join("\n")}`);
});

test("verdicts: a passed bisect run below a red is a step of its walk, and with no red above it says nothing", () => {
  const g = run({ conclusion: "success", head_sha: sha("g") });
  const b = run({ event: "workflow_dispatch", head_branch: `auto-revert/bisect-${"b".repeat(12)}`, head_sha: sha("b"), conclusion: "success", bisect: true, judged: new Set(["npm test (ubuntu-latest)"]) });
  const n = run({ head_sha: sha("n") });
  const order = new Map([sha("g"), sha("b"), sha("n")].map((x, i) => [x, i + 1]));
  const [quiet] = verdicts([b, g], order);
  assert.deepEqual([quiet.state, quiet.green?.id, quiet.reds], ["green", g.id, []], "main isn't red with nothing red in it");
  assert.deepEqual(verdicts([n, b, g], order)[0].reds.map((r) => r.id), [n.id, b.id]);
});

test("markPartial: a bisect run still going has judged only the jobs it finished", async () => {
  const going = run({ event: "workflow_dispatch", head_branch: `auto-revert/bisect-${"d".repeat(12)}`, status: "in_progress", conclusion: null, bisect: true, updated_at: at(1) });
  await markPartial("o/r", [going], async () => ({ jobs: [{ id: 1, name: "npm test (ubuntu-latest, 1/2)", status: "in_progress", conclusion: null }, { id: 2, name: "typecheck", status: "completed", conclusion: "success" }, { id: 3, name: "journeys (ubuntu-latest, ${{ matrix.group }})", status: "completed", conclusion: "skipped" }] }));
  assert.deepEqual([...going.judged], ["typecheck"]);
  assert.deepEqual([...going.pending], ["npm test (ubuntu-latest)"]);
});

test("scan and verify: verify and bisect runs take the failing tests' files through filesInput, a bisect run on a branch that names them", async () => {
  const gh = scanCase();
  const lines = [];
  await check("o/r", { ...SCAN_CFG, verifyInput: { ci: { input: "jobs" } }, filesInput: "tests" }, { a: gh, now: NOW, apply: true, log: (l) => lines.push(l), source: async () => scanSrc() });
  const bodies = writes(gh).filter((c) => /dispatches$/.test(c[1])).map((c) => c[2]);
  assert.ok(bodies.length, lines.join("\n"));
  assert.deepEqual([...new Set(bodies.map((b) => JSON.stringify(b.inputs)))], [JSON.stringify({ jobs: "npm test (ubuntu-latest)", tests: "test/chats.test.ts" })]);
  assert.ok(bodies.every((b) => /^auto-revert\/bisect-[0-9a-z]{12}-files-test\+chats\.test\.ts$/.test(b.ref) && [...branchFiles(b.ref)].join() === "test/chats.test.ts"), JSON.stringify(bodies));
  const posts = [];
  const red = run({ head_sha: sha("n") });
  await dispatchVerify("o/r", red, { apply: true, a: { post: async (p, b) => posts.push([p, b]) }, log() {}, input: "jobs", jobs: ["npm test (ubuntu-latest)"], files: { input: "tests", files: ["test/chats.test.ts"] } });
  assert.deepEqual(posts.filter(([p]) => p.endsWith("/dispatches")).map(([, b]) => b.inputs), [{ jobs: "npm test (ubuntu-latest)", tests: "test/chats.test.ts" }]);
});

test("scan: an open fixes-main pull request that names the failing test or job holds the scan, so a fix in flight isn't raced", async () => {
  for (const fix of [{ title: "Fix the chats journey", body: "test/chats.test.ts fails on main since #6" }, { title: "Chats open again in the real window", body: "Repairs `npm test (ubuntu-latest)` on main." }]) {
    const gh = scanCase({ open: [{ number: 71, ...fix, head: { ref: "lane/chats" }, labels: [{ name: "fixes-main" }] }] });
    const lines = await scanTick(gh);
    assert.ok(lines.some((l) => /not scanning: a fix is open \(#71\)/.test(l)), lines.join("\n"));
    assert.ok(!writes(gh).some((c) => /bisect-/.test(JSON.stringify(c))), "no scan");
  }
  // A culprit blamed for that failure isn't reverted over the fix either.
  const c = { pr: 3, sha: sha("k"), confirmed: true, failures: [{ prs: 1, failure: { file: "test/chats.test.ts", job: "npm test (ubuntu-latest)" } }] };
  const fixing = [{ number: 71, title: "Chats open again", body: "test/chats.test.ts", labels: [{ name: "fixes-main" }] }];
  assert.equal(decide(c, { minutes: 0, minRedMinutes: 0, openPrs: fixing }).reason, "a fix or revert PR is already open (#71)");
  assert.equal(decide(c, { minutes: 0, minRedMinutes: 0, openPrs: [{ ...fixing[0], labels: [] }] }).action, "revert");
  // Not labelled fixes-main, or naming another test: the scan goes ahead.
  for (const other of [{ title: "Fix the chats journey", body: "test/chats.test.ts", labels: [] }, { title: "Fix mail", body: "test/mail.test.ts", labels: [{ name: "fixes-main" }] }]) {
    const gh = scanCase({ open: [{ number: 72, ...other, head: { ref: "lane/x" } }] });
    await scanTick(gh);
    assert.ok(writes(gh).some((c) => /bisect-/.test(JSON.stringify(c))), JSON.stringify(other));
  }
});

// A consuming app's six bisect runs at once held 144 queued hosted jobs while its runners were short (2026-12-04).
const probeRun = (status = "in_progress") => run({ event: "workflow_dispatch", head_branch: `auto-revert/verify-${"z".repeat(12)}-cause-9-1-ci`, head_sha: sha("z"), status, conclusion: status === "completed" ? "success" : null });
const dispatchedRefs = (gh) => writes(gh).filter((c) => /dispatches$/.test(c[1])).map((c) => c[2].ref);

test("scan: with maxProbes, a tick at the cap dispatches no bisect run, and below it only as many as there is room for, spread over the range", async () => {
  const sentFor = async (inflight) => {
    const gh = scanCase({ inflight });
    const lines = [];
    await check("o/r", { ...SCAN_CFG, maxProbes: 2 }, { a: gh, now: NOW, apply: true, log: (l) => lines.push(l), source: async () => scanSrc() });
    return { refs: dispatchedRefs(gh), lines };
  };
  const full = await sentFor([probeRun("queued"), probeRun()]);
  assert.deepEqual(full.refs, [], full.lines.join("\n"));
  assert.ok(full.lines.some((l) => /not scanning yet: 2 of its probe runs are queued or running, the cap \(maxProbes 2\)/.test(l)), full.lines.join("\n"));
  assert.deepEqual((await sentFor([probeRun("queued"), probeRun("completed")])).refs, [`auto-revert/bisect-${"k".repeat(12)}`], "one free: the range's middle");
  assert.deepEqual((await sentFor([])).refs, ["d", "e"].map((c) => `auto-revert/bisect-${c.repeat(12)}`), "two free: its thirds");
});

test("check: with maxProbes, a verify run and a cause check wait while the cap's probe runs go", async () => {
  const g = run({ conclusion: "success", head_sha: sha("g") });
  const n = run({ head_sha: sha("n") });
  const verifyTick = async (dispatched, cfg = { bisectRuns: ["ci"] }) => {
    const gh = fakeGitHub([n, g], { [n.id]: TAP("x works", "test/x.test.ts") }, { dispatched });
    const lines = [];
    await check("o/r", { workflows: ["ci"], minRedMinutes: 0, rerun: false, maxProbes: 1, ...cfg }, { a: gh, now: NOW, apply: true, log: (l) => lines.push(l), source: async () => src() });
    return { refs: dispatchedRefs(gh), lines };
  };
  const held = await verifyTick([probeRun()]);
  assert.deepEqual(held.refs, [], held.lines.join("\n"));
  assert.ok(held.lines.some((l) => /not verifying yet: 1 of its probe runs are queued or running/.test(l)), held.lines.join("\n"));
  assert.deepEqual((await verifyTick([])).refs, [`auto-revert/verify-${"n".repeat(12)}`]);
  // Its bisect runs switched off (not in bisectRuns), a verifyInput workflow's probes are still counted and capped.
  const off = await verifyTick([probeRun()], { verifyInput: { ci: { input: "jobs" } } });
  assert.deepEqual(off.refs, [], off.lines.join("\n"));
  assert.deepEqual((await verifyTick([], { verifyInput: { ci: { input: "jobs" } } })).refs, [`auto-revert/verify-${"n".repeat(12)}`]);
  // The bisect runs found #3: its cause check waits for room too.
  const gh = scanCase({ bisect: [["b", false], ["d", false], ["k", true], ["e", true], ["s", true]], inflight: [probeRun(), probeRun("queued")] });
  const lines = [];
  await check("o/r", { ...SCAN_CFG, maxProbes: 2 }, { a: gh, now: NOW, apply: true, log: (l) => lines.push(l), source: async () => scanSrc() });
  assert.ok(lines.some((l) => /culprit #3 .*a cause check runs it at #3's parent \(d{9}\) and at #3 \(k{9}\) when there is room/.test(l)), lines.join("\n"));
  assert.ok(!writes(gh).some((c) => /-cause-/.test(JSON.stringify(c))), "no cause run");
  // Its ten runs (5 at each side) never fit a cap of 2: with one going it waits, and with none going it starts alone.
  const causeRuns = async (inflight, maxProbes = 2) => {
    const one = scanCase({ bisect: [["b", false], ["d", false], ["k", true], ["e", true], ["s", true]], inflight });
    await check("o/r", { ...SCAN_CFG, maxProbes }, { a: one, now: NOW, apply: true, log() {}, source: async () => scanSrc() });
    return writes(one).filter((c) => /dispatches$/.test(c[1]) && /-cause-/.test(c[2].ref)).length;
  };
  assert.equal(await causeRuns([probeRun()]), 0, "1 going and 10 more: over the cap");
  assert.equal(await causeRuns([]), 10, "alone");
  assert.equal(await causeRuns([], 0), 0, "maxProbes 0 dispatches none");
});

// The lead's ruling (2026-12-04): a consuming app's proof run and two cause checks held 69 running jobs while its release's
// plan and build-and-sign sat queued. While a release job waits for a runner, nothing is dispatched.
test("check: while a yieldTo workflow's job waits for a runner, the tick dispatches nothing; once its jobs run, it dispatches again", async () => {
  const g = run({ conclusion: "success", head_sha: sha("g") });
  const n = run({ head_sha: sha("n") });
  const release = run({ name: "release main", workflow_id: 9, path: ".github/workflows/release-main.yml", status: "in_progress", conclusion: null });
  const tick = async (jobs, over = {}) => {
    const gh = fakeGitHub([n, g], { [n.id]: TAP("x works", "test/x.test.ts") }, { jobsOf: { [release.id]: jobs } });
    const get = gh.get;
    gh.get = async (p) => (p.includes("/workflows/release-main.yml/runs") ? { workflow_runs: [{ ...release, ...over }] } : get(p));
    const lines = [];
    await check("o/r", { workflows: ["ci"], minRedMinutes: 0, rerun: false, yieldTo: ["release-main"] }, { a: gh, now: NOW, apply: true, log: (l) => lines.push(l), source: async () => src() });
    return { refs: dispatchedRefs(gh), lines };
  };
  const waiting = await tick([{ id: 1, name: "plan", status: "completed", conclusion: "success" }, { id: 2, name: "build-and-sign (macos-latest)", status: "queued", conclusion: null }]);
  assert.deepEqual(waiting.refs, [], waiting.lines.join("\n"));
  assert.ok(waiting.lines.some((l) => /dispatching nothing this tick: release-main's job "build-and-sign \(macos-latest\)" \(run \d+\) waits for a runner/.test(l)), waiting.lines.join("\n"));
  assert.ok(waiting.lines.some((l) => /not verifying yet: release-main's job .* waits for a runner, and a release outranks a probe \(yieldTo\)/.test(l)), waiting.lines.join("\n"));
  // A run that hasn't started waits whole, with no jobs listed yet (release-main run 47422734967 was pending so), as does a
  // job waiting inside one in progress.
  for (const status of ["queued", "pending", "requested", "waiting"]) assert.deepEqual((await tick([], { status })).refs, [], `a run ${status} with no jobs`);
  assert.deepEqual((await tick([{ id: 2, name: "build-and-sign (macos-latest)", status: "waiting", conclusion: null }])).refs, [], "a job waiting");
  assert.deepEqual((await tick([{ id: 2, name: "build-and-sign (macos-latest)", status: "in_progress", conclusion: null }])).refs, [`auto-revert/verify-${"n".repeat(12)}`], "its jobs running: the verify run goes");
});

test("scan: below maxProbes the oldest failure's range is bisected first", async () => {
  // e (#4) failed calls; n (#6) failed chats and calls, and so did its verify run. Calls began in #1..#4, chats in #5..#6.
  const g = run({ conclusion: "success", head_sha: sha("g"), created_at: at(90) });
  const e = run({ head_sha: sha("e"), created_at: at(50), updated_at: at(40) });
  const red = run({ head_sha: sha("n"), created_at: at(30), updated_at: at(20) });
  const verify = run({ event: "workflow_dispatch", head_branch: `auto-revert/verify-${"n".repeat(12)}`, head_sha: sha("n") });
  const chats = TAP("chats open in the real window", "test/chats.test.ts");
  const calls = TAP("calls ring", "test/calls.test.ts");
  const gh = fakeGitHub([red, e, g], { [red.id]: [...chats, ...calls], [e.id]: calls, [verify.id]: [...chats, ...calls] }, { dispatched: [verify] });
  const files = new Set(["test/chats.test.ts", "test/calls.test.ts", "scripts/chats.ts", ...SCAN_MAIN.flatMap((c) => c.files)]);
  const lines = [];
  await check("o/r", { ...SCAN_CFG, maxProbes: 1 }, { a: gh, now: NOW, apply: true, log: (l) => lines.push(l), source: async () => ({ ...scanSrc(), files: async () => files }) });
  assert.deepEqual(dispatchedRefs(gh), [`auto-revert/bisect-${"d".repeat(12)}`], `calls, red since e, goes before chats, red since n\n${lines.join("\n")}`);
});

test("scan: an open fixes-main pull request linking a run the failure failed in holds its scan; one linking another run, or unlabelled, doesn't", async () => {
  const tick = async (pr) => {
    const open = [];
    const gh = scanCase({ open });
    open.push(pr(gh.red));
    const lines = await scanTick(gh);
    return { lines, scanned: writes(gh).some((c) => /bisect-/.test(JSON.stringify(c))) };
  };
  const fix = (labels, other = 0) => (red) => ({ number: 73, title: "Fixes main", body: `Main run: https://github.com/o/r/actions/runs/${red.id + other}/job/5`, head: { ref: "fixes-main/x" }, labels });
  const held = await tick(fix([{ name: "fixes-main" }]));
  assert.ok(held.lines.some((l) => /not scanning: a fix is open \(#73\)/.test(l)) && !held.scanned, held.lines.join("\n"));
  assert.ok((await tick(fix([{ name: "fixes-main" }], 1000))).scanned, "another run");
  assert.ok((await tick(fix([]))).scanned, "not labelled fixes-main");
});

// Tandem's cause check for #11033 ran all of ci 10 times (2026-12-03): its runs at a culprit and its parent, and a bisect's,
// had no red run at their commit for ci to read its failed jobs from, so they now name them through the repo's verifyInput.
// A probe's test jobs run only the failing tests' files (filesInput), where every failure is a test in a known file and the red
// run has ended; otherwise each named job runs whole, as before.
test("namedFiles: the failing tests' files only when every failure is a test in a file and the red run has ended", () => {
  const cfg = { filesInput: "tests" };
  const tests = [{ test: "a", file: "test/b.test.ts", job: "npm test (ubuntu-latest)" }, { test: "c", file: "test/a.test.ts", job: "npm test (windows-latest)" }, { test: "d", file: "test/a.test.ts", job: "npm test (ubuntu-latest)" }];
  assert.deepEqual(namedFiles(cfg, tests), { input: "tests", files: ["test/a.test.ts", "test/b.test.ts"] });
  assert.equal(namedFiles({}, tests), null, "no filesInput: whole jobs");
  assert.equal(namedFiles(cfg, tests, false), null, "the red run still going: a failure found later would be left out");
  assert.equal(namedFiles(cfg, [...tests, { test: null, file: null, job: "typecheck", step: "tsc" }]), null, "a job's own failure has no file to run");
  assert.equal(namedFiles(cfg, [...tests, { test: "e", file: null, job: "npm test (ubuntu-latest)" }]), null, "a test whose file the log doesn't name");
  assert.equal(namedFiles(cfg, [{ test: "f", file: "src/x.ts", job: "npm test (ubuntu-latest)" }]), null, "not a test file");
});

test("dispatchAt drops each optional input an older commit's workflow lacks, and only those", async () => {
  const sent = [];
  // An older commit: neither input; a newer one: jobs but not yet tests.
  const lacks = (names) => ({ post: async (p, b) => {
    sent.push(b.inputs ?? {});
    const extra = Object.keys(b.inputs ?? {}).filter((k) => names.includes(k));
    if (extra.length) throw new Error(`POST ${p}: Unexpected inputs provided: ${JSON.stringify(extra)} (HTTP 422)`);
    return {};
  } });
  const inputs = { jobs: "npm test (ubuntu-latest)", tests: "test/a.test.ts" };
  await dispatchAt("o/r", "ci.yml", "b", inputs, { a: lacks(["jobs", "tests"]), log() {}, optional: ["tests", "jobs"] });
  assert.deepEqual(sent, [inputs, {}]);
  sent.length = 0;
  await dispatchAt("o/r", "ci.yml", "b", inputs, { a: lacks(["tests"]), log() {}, optional: ["tests", "jobs"] });
  assert.deepEqual(sent, [inputs, { jobs: "npm test (ubuntu-latest)" }]);
  await assert.rejects(dispatchAt("o/r", "ci.yml", "b", { ...inputs, sha: "x" }, { a: lacks(["sha"]), log() {}, optional: ["tests", "jobs"] }), /Unexpected inputs/, "an input that isn't optional is no fallback");
});

test("dispatchCause and dispatchScan name the failed jobs through verifyInput, and a commit from before that input gets a whole run", async () => {
  const red = { path: ".github/workflows/ci.yml", name: "ci" };
  const cfg = { verifyInput: { ci: { input: "jobs" } } };
  const failures = [{ job: "npm test (windows-latest)" }, { job: "x", jobs: ["rich, rich menu (windows-latest)"] }, { job: "npm test (windows-latest)" }];
  const named = namedJobs(cfg, red, failures);
  assert.deepEqual(named, { input: "jobs", jobs: ["npm test (windows-latest)", "rich, rich menu (windows-latest)"] });
  assert.equal(namedJobs({}, red, failures), null, "no verifyInput: the whole workflow, as before");
  assert.equal(namedJobs({ verifyInput: { app: { input: "jobs" } } }, red, failures), null, "another workflow's verifyInput");
  assert.equal(namedJobs({ verifyInput: { ci: { input: "jobs", unrun: "^proof" } } }, red, [...failures, { job: "proof (ubuntu-latest)" }]), null, "a job such a run never runs: it couldn't judge that failure");
  const parent = "p".repeat(40), culprit = "c".repeat(40);
  const posts = [], lines = [];
  // The parent's ci.yml is from before it took `jobs`: GitHub refuses the input there.
  const a = {
    post: async (p, b) => {
      posts.push([p, b]);
      if (p.endsWith("/dispatches") && b.inputs?.jobs !== undefined && (b.ref.startsWith(causePrefix(parent, 11033)) || b.ref.endsWith(parent.slice(0, 12)))) throw new Error(`POST ${p}: Unexpected inputs provided: ["jobs"] (HTTP 422)`);
      return {};
    },
  };
  await dispatchCause("o/r", red, [parent, culprit], 11033, { n: 2, cfg, named, apply: true, a, log: (l) => lines.push(l) });
  const jobs = "npm test (windows-latest)\nrich, rich menu (windows-latest)";
  const sent = posts.filter(([p]) => p.endsWith("/ci.yml/dispatches")).map(([, b]) => b);
  assert.deepEqual(sent, [
    { ref: causeBranch(parent, 11033, 1, "ci"), inputs: { jobs } }, { ref: causeBranch(parent, 11033, 1, "ci") },
    { ref: causeBranch(parent, 11033, 2, "ci"), inputs: { jobs } }, { ref: causeBranch(parent, 11033, 2, "ci") },
    { ref: causeBranch(culprit, 11033, 1, "ci"), inputs: { jobs } }, { ref: causeBranch(culprit, 11033, 2, "ci"), inputs: { jobs } },
  ]);
  assert.ok(lines[0].includes("its failed jobs only (npm test (windows-latest); rich, rich menu (windows-latest))"), lines[0]);
  assert.ok(lines.some((l) => l.includes(`ci.yml on ${causeBranch(parent, 11033, 1, "ci")} takes no jobs input yet: dispatched without it`)), lines.join("\n"));
  // A bisect run takes them too, and the parent's, from before the input, runs whole.
  posts.length = 0;
  await dispatchScan("o/r", red, [{ sha: culprit, pr: 5 }, { sha: parent, pr: 4 }], { apply: true, a, log() {}, named });
  assert.deepEqual(posts.filter(([p]) => p.endsWith("/dispatches")).map(([, b]) => b), [{ ref: `auto-revert/bisect-${culprit.slice(0, 12)}`, inputs: { jobs } }, { ref: `auto-revert/bisect-${parent.slice(0, 12)}`, inputs: { jobs } }, { ref: `auto-revert/bisect-${parent.slice(0, 12)}` }]);
  posts.length = 0;
  await dispatchScan("o/r", red, [{ sha: culprit, pr: 5 }], { apply: true, a, log() {} });
  assert.deepEqual(posts.filter(([p]) => p.endsWith("/dispatches")).map(([, b]) => b), [{ ref: `auto-revert/bisect-${culprit.slice(0, 12)}` }], "no verifyInput: whole, as before");
  // Any refusal but "Unexpected inputs" is no fallback: it stays the dispatch's error, as before.
  const other = { post: async (p) => { if (p.endsWith("/dispatches")) throw new Error(`POST ${p}: Workflow does not have 'workflow_dispatch' trigger (HTTP 422)`); return {}; } };
  await assert.rejects(dispatchCause("o/r", red, [culprit], 11033, { n: 1, cfg, named, apply: true, a: other, log() {} }), /workflow_dispatch' trigger/);
});

// A cause check runs once at each commit with the failing files repeated only when every failure is a test in a file: a job's
// own failure repeats only by running the workflow again, and one run would try it once (63dc56ab, 2026-12-03).
test("causeRepeats: one run of n repeats only for test failures in files; a commit from before the repeats gets n runs", async () => {
  const cfg = { repeatInput: "repeat", testInput: "tests", verifyInput: { ci: { input: "jobs" } } };
  const t = (file, test = "x works") => ({ key: `${file} :: ${test}`, test, file, job: "npm test (windows-latest)" });
  const step = { key: "job smoke, compose (windows-latest) :: Run journeys", test: null, file: null, job: "smoke, compose (windows-latest)" };
  assert.equal(causeRepeats(cfg, [t("test/a.test.ts"), t("test/b.test.ts")]), true);
  assert.equal(causeRepeats(cfg, [t("test/a.test.ts"), step]), false, "a job's own failure: n runs");
  assert.equal(causeRepeats(cfg, []), false);
  assert.equal(causeRepeats({ testInput: "tests" }, [t("test/a.test.ts")]), false, "no repeatInput");
  const red = { path: ".github/workflows/ci.yml", name: "ci" };
  const named = namedJobs(cfg, red, [t("test/a.test.ts")]);
  const parent = "p".repeat(40), culprit = "c".repeat(40), posts = [], lines = [];
  // The parent's ci is from before the repeats: GitHub refuses them there.
  const a = {
    post: async (p, b) => {
      posts.push([p, b]);
      if (p.endsWith("/dispatches") && b.inputs?.repeat !== undefined && b.ref.startsWith(causePrefix(parent, 7))) throw new Error(`POST ${p}: Unexpected inputs provided: ["repeat", "tests"] (HTTP 422)`);
      return {};
    },
  };
  await dispatchCause("o/r", red, [parent, culprit], 7, { n: 3, cfg, tests: ["test/a.test.ts"], named, repeat: true, apply: true, a, log: (l) => lines.push(l) });
  const sent = posts.filter(([p]) => p.endsWith("/dispatches")).map(([, b]) => b);
  const jobs = "npm test (windows-latest)";
  assert.deepEqual(sent, [
    { ref: causeBranch(parent, 7, 1, "ci"), inputs: { repeat: "3", tests: "test/a.test.ts", jobs } },
    { ref: causeBranch(parent, 7, 1, "ci"), inputs: { jobs } }, { ref: causeBranch(parent, 7, 2, "ci"), inputs: { jobs } }, { ref: causeBranch(parent, 7, 3, "ci"), inputs: { jobs } },
    { ref: causeBranch(culprit, 7, 1, "ci"), inputs: { repeat: "3", tests: "test/a.test.ts", jobs } },
  ], "one run of 3 repeats at the culprit; at the parent, refused, 3 runs of its failed jobs");
  assert.match(lines[0], /dispatch ci\.yml once with 3 repeats at each of p{9} and c{9} \(test\/a\.test\.ts\)/);
  assert.ok(lines.some((l) => l.includes(`ci.yml at ${parent.slice(0, 9)} takes no repeat input yet: 3 runs there instead`)), lines.join("\n"));
  // Without repeat: n runs, never the repeats or the files.
  posts.length = 0;
  await dispatchCause("o/r", red, [culprit], 7, { n: 2, cfg, tests: ["test/a.test.ts"], named, repeat: false, apply: true, a, log() {} });
  assert.deepEqual(posts.filter(([p]) => p.endsWith("/dispatches")).map(([, b]) => b), [{ ref: causeBranch(culprit, 7, 1, "ci"), inputs: { jobs } }, { ref: causeBranch(culprit, 7, 2, "ci"), inputs: { jobs } }]);
});

// #558's review: a side of n single tries (a commit that refused the repeats) needs all n, even beside a side of one run.
test("causeVerdict: each side needs its own count of runs, so one passing try of n never clears a parent", () => {
  const pass = (id) => ({ run: { id, html_url: `u${id}` }, keys: new Set() });
  const fail = (id) => ({ run: { id, html_url: `u${id}` }, keys: new Set(["test/a.test.ts :: x works"]) });
  const keys = ["test/a.test.ts :: x works"];
  assert.equal(causeVerdict(keys, [pass(1)], [fail(2)], [5, 1]).verdict, "inconclusive", "the parent's n tries: 1 of 5 listed");
  assert.equal(causeVerdict(keys, [pass(1), pass(3), pass(4), pass(5), pass(6)], [fail(2)], [5, 1]).verdict, "caused");
  assert.equal(causeVerdict(keys, [pass(1)], [fail(2)], [1, 1]).verdict, "caused", "both sides repeated in one run");
  assert.equal(causeVerdict(keys, [pass(1)], [fail(2)], 1).verdict, "caused", "one count for both, as before");
  assert.equal(causeVerdict(keys, [fail(1)], [fail(2)], [5, 1]).verdict, "race");
});

// #558's review: with repeatInput, a parent that refused the repeats got 5 single tries. One of them passing, the other four
// not listed yet, never reads as "caused" beside the culprit's one run of repeats.
test("cause: with repeatInput, a side of n single tries needs all n, by its branches; a side of one run of repeats needs one", async () => {
  const cfg = { ...CAUSE_CFG, repeatInput: "repeat", testInput: "tests" };
  const withRefs = (gh, counts) => Object.assign(gh, { get: ((get) => async (p) => {
    const m = /\/git\/matching-refs\/heads\/auto-revert\/verify-(\w)\w{11}-cause-21-$/.exec(p);
    if (m) return Array.from({ length: counts[m[1]] ?? 0 }, (_, i) => ({ ref: `refs/heads/auto-revert/verify-${m[1].repeat(12)}-cause-21-${i + 1}-burst` }));
    return get(p);
  })(gh.get) });
  const fallback = withRefs(rowsCase({ cause: [["g", false], ["p", true]] }).gh, { g: 5, p: 1 });
  const lines = await tick(fallback, cfg);
  assert.ok(!lines.some((l) => /so #21 caused it/.test(l)), lines.join("\n"));
  assert.ok(lines.some((l) => /runs missing: 5 and 1 needed/.test(l)), lines.join("\n"));
  const repeated = withRefs(rowsCase({ cause: [["g", false], ["p", true]] }).gh, { g: 1, p: 1 });
  const ok = await tick(repeated, cfg);
  assert.ok(ok.some((l) => /failed in 0 of 1 run of 5 repeats at #21's parent \(ggggggggg\) and in 1 of 1 run of 5 repeats at #21 \(ppppppppp\).*, so #21 caused it/.test(l)), ok.join("\n"));
});
