import assert from "node:assert/strict";
import { test } from "node:test";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { OWNERS } from "./red-main.mjs";
import {
  pruneVerify,
  CONFIG, OutOfDate, REPORT_MARKER, UNKNOWN_MARKER, unknownIssue, unknownTitle, SUSPECT_MARKER, reportLines, takesFiles, earnedOf, commentOnly, codeBlame, analyse, envFor, ghError, check, classifyFailure, culprit, culprits, decide, distances, fixLanded, unfixed, otherSuspects, fixPrOpen, ignored, main, report, reportTitle,
  KNOWN_MARKER, MAX_PAGES, FLAKE_MARKER, graphqlData, passedIn, verifyBranch, codeNames, gateStep, isGate, skipsOncePassed, isJob, jobBlocks, jobNeeds, isRateLimit, resetIn, untilReset, flakeIssue, reproducedNow, otherTestsOnly, earlierReds, evidence, jobKey, knownBefore, laterPass, loneCleared, ciOnlyCleared, messageNamed, openFlakes, softJob, softJobs, markPartial, mentions, parseLog, parseLog1e, parseNotes, PARSE_VERSION, LIST_FRESH_MS, HIDDEN_FRESH_MS, HIDDEN_READS, HIDDEN_KEPT_MS, HIDDEN_SCAN_MS, PAGE, mayRerun, readHistory, references, revertOf, prefetchJobs, runFailures, runJobs, scannedDirs, settledBy, stepBlock, textNamed, verdicts, withoutJobs, pinned } from "./auto-revert.mjs";
import { closeReports, rerunFailed, probeRuns, forgetProbes, verifyRefs, forgetVerifyRefs, overFaults, transport, suspectIssue, postKnown, getTagged, endpointOf, waitingFor } from "./auto-revert.mjs";
import { bisectBranch, branchFiles, causeBranch, causeGen, causeOf, causePrefix, causeRepeats, causeVerdict, causeWf, dispatchAt, dispatchCause, dispatchScan, dispatchVerify, namedFiles, namedJobs } from "./auto-revert.mjs";

// A cause branch this tool made, without its generation (each one it makes carries one: asserted), so a test reads which index
// went at which side; the generation's own tests read whole names (gref).
const GEN = /^(auto-revert\/verify-\w{12}-cause-\d+-\d+)-(\d{13})-/;
const plain = (ref) => {
  if (!String(ref).includes("-cause-")) return ref;
  assert.match(ref, GEN, `a cause branch made without its generation: ${ref}`);
  return ref.replace(GEN, "$1-");
};
const unGen = (b) => (b?.ref?.includes("-cause-") ? { ...b, ref: plain(b.ref) } : b);
// A ref path or name (refs/heads/..., /repos/o/r/git/refs/heads/...) with its cause branch read by plain.
const plainPath = (p) => String(p).replace(/auto-revert\/verify-.*$/, (b) => plain(b));

const NOW = Date.UTC(2026, 10, 20, 0, 40);
const at = (m) => new Date(NOW - m * 60000).toISOString();
const sha = (c) => c.repeat(40);
let ids = 100;
const run = (over = {}) => {
  const id = ids++;
  return { id, run_number: id, workflow_id: 1, name: "ci", path: ".github/workflows/ci.yml", event: "push", status: "completed", conclusion: "failure", run_attempt: 1, head_sha: sha("a"), created_at: at(60), run_started_at: at(60), updated_at: at(30), html_url: `https://x/run/${id}`, ...over };
};
// Another run like `r`, with its own id: GitHub never lists one run twice.
const another = ({ id, run_number, html_url, ...r }, over = {}) => run({ ...r, ...over });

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
// A run with no log (a green) is whole unless a fixture says otherwise: it lists its test job passed, and that job's log
// passes every test the fixture fails elsewhere, so it bounds them (ranThere). A log a fixture gives is read as given.
function fakeGitHub(runs, logs, { open = [], checks = {}, dispatched = [], jobsOf = {}, comments = [], issues = [], closedIssues = [], prRuns = [], closed = [], graphql = () => ({}), head = null, atHead = [], annotations = {} } = {}) {
  const calls = [];
  const tested = [...new Set(Object.values(logs).flatMap((l) => (Array.isArray(l) ? l : [])).map((l) => /\bnot ok \d+ - (.+?)(\s+#\s.*)?$/.exec(String(l))?.[1]).filter(Boolean))];
  const whole = tested.map((t, i) => `ok ${900 + i} - ${t}`);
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
      const jobs = /\/runs\/(\d+)\/(?:attempts\/(\d+)\/)?jobs/.exec(p);
      // An earlier attempt's jobs are jobsOf["<run>/<attempt>"], or the run's own when a fixture gives none.
      if (jobs?.[2] && jobsOf[`${jobs[1]}/${jobs[2]}`]) return { jobs: jobsOf[`${jobs[1]}/${jobs[2]}`] };
      // A function in jobsOf answers each page of the run's jobs (page 1 when the path names none).
      if (jobs && typeof jobsOf[jobs[1]] === "function") return { jobs: jobsOf[jobs[1]](Number(/[?&]page=(\d+)/.exec(p)?.[1] ?? 1)) };
      if (jobs && jobsOf[jobs[1]]) return { jobs: jobsOf[jobs[1]] };
      if (jobs) {
        const ok = !logs[jobs[1]];
        return { jobs: [{ id: Number(jobs[1]) * 10, name: "npm test (ubuntu-latest, 3/14)", status: "completed", conclusion: ok ? "success" : "failure", runner_id: 1, steps: [{ name: "npm test", conclusion: ok ? "success" : "failure" }] }] };
      }
      if (p.includes("/annotations")) return annotations[/check-runs\/(\d+)\/annotations/.exec(p)?.[1]] ?? [];
      if (/\/issues\/\d+\/comments/.test(p)) return comments;
      if (/\/issues\?state=open/.test(p)) return issues;
      if (/\/issues\?state=closed/.test(p)) return closedIssues;
      if (p.includes("/pulls?state=open")) return open;
      if (p.includes("/pulls?state=closed")) return closed;
      const cr = /\/commits\/(\w+)\/check-runs/.exec(p);
      if (cr) return checks[cr[1]] ?? { check_runs: [] };
      if (/\/pulls\/\d+$/.test(p)) return { node_id: "PR_node" };
      if (p.includes("/contents/")) throw new Error(`GET ${p}: Not Found (HTTP 404)`);
      throw new Error(p);
    },
    lines: (p) => {
      calls.push(["lines", p]);
      return (async function* () {
        const id = Number(/jobs\/(\d+)\//.exec(p)[1]);
        yield* logs[`job:${id}`] ?? logs[id / 10] ?? whole;
      })();
    },
    post: async (p, b) => calls.push(["post", p, b]),
    put: async (p, b) => calls.push(["put", p, b]),
    patch: async (p, b) => calls.push(["patch", p, b]),
    del: async (p) => calls.push(["del", p]),
    // A query is a read ("query"); "gql" is a mutation.
    graphql: async (q, v) => (calls.push([q.startsWith("query") ? "query" : "gql", q.slice(0, 40), v]), graphql(q, v)),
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

test("readHistory: with --cache, a red main's older pages come from the last tick's list, read in full again after LIST_FRESH_MS", async () => {
  const live = [{ path: ".github/workflows/ci.yml", type: "file" }];
  // Newest first: eight reds, then the green that ends the list, three runs a page.
  const old = [...Array(8)].map(() => run()).concat(run({ conclusion: "success" }));
  const list = (runs) => { const pages = []; return [pages, async (p) => (pages.push(p), p.includes("/contents/") ? live : { workflow_runs: runs.slice((Number(/&page=(\d+)/.exec(p)?.[1] ?? 1) - 1) * 3, Number(/&page=(\d+)/.exec(p)?.[1]) * 3) })]; };
  const ids = (rs) => rs.map((r) => r.id);
  const cache = {}, opts = { workflows: ["ci"], perPage: 3, cache, now: 0 };
  let [pages, get] = list(old);
  const first = await readHistory("o/r", get, opts);
  assert.equal(pages.filter((p) => p.includes("&page=")).length, 3);
  assert.deepEqual(ids(first), ids(old));
  assert.equal(cache.lists["/repos/o/r/actions/workflows/ci.yml/runs?branch=main&event=push&per_page=3"].runs.length, 9);

  // A new red run: page 1 is read and reaches into the kept list, so pages 2 and 3 are served from it.
  const now = [run(), ...old];
  [pages, get] = list(now);
  const next = await readHistory("o/r", get, { ...opts, now: LIST_FRESH_MS - 1 });
  assert.deepEqual(pages.filter((p) => p.includes("&page=")).map((p) => /&page=\d+/.exec(p)[0]), ["&page=1", "&page=4"], "page 4 had only one kept run left, so it is read");
  assert.deepEqual(ids(next), ids(now), "the same runs a full read gives");

  // Past LIST_FRESH_MS from the last full read, or with a kept run still going, every page is read again.
  for (const [over, at] of [[{}, LIST_FRESH_MS], [{ status: "in_progress", conclusion: null }, 1]]) {
    const c = { lists: { ...cache.lists } };
    const key = Object.keys(c.lists)[0];
    c.lists[key] = { at: 0, runs: c.lists[key].runs.map((r, i) => (i === 5 ? { ...r, ...over } : r)) };
    [pages, get] = list(now);
    await readHistory("o/r", get, { ...opts, cache: c, now: at });
    assert.equal(pages.filter((p) => p.includes("&page=")).length, 4, JSON.stringify(over));
  }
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
  assert.deepEqual(pages.map((p) => p.split("?")[0]), ["/repos/o/r/actions/runs", "/repos/o/r/contents/.github/workflows", "/repos/o/r/actions/runs", "/repos/o/r/actions/runs"], "read once, no more pages hunting the gone workflow's green, and the failed and timed out runs past a full page (#1129)");

  // A green main reads no file list.
  pages.length = 0;
  await readHistory("o/r", async (p) => (pages.push(p), { workflow_runs: [run({ conclusion: "success" })] }));
  assert.equal(pages.length, 3, "its runs, and its newest failed and timed-out ones (#1197)");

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

// A repository's run lists as GitHub pages and filters them, newest first (#1129): `push` is every push run of main.
function lists(push, { disabled = [], files = ["ci", "deploy"], state = null } = {}) {
  const calls = [];
  const get = async (p) => {
    calls.push(p);
    if (p.includes("/contents/.github/workflows")) return files.map((f) => ({ path: `.github/workflows/${f}.yml`, type: "file" }));
    const q = new URL(p, "https://x").searchParams;
    const which = /\/actions\/workflows\/(\d+)$/.exec(p);
    if (which) return state ? state() : { id: Number(which[1]), state: disabled.includes(Number(which[1])) ? "disabled_manually" : "active" };
    const one = /\/actions\/workflows\/(\d+)\/runs/.exec(p);
    const all = push.filter((r) => (!one || r.workflow_id === Number(one[1])) && (!q.get("status") || r.conclusion === q.get("status")));
    const per = Number(q.get("per_page"));
    return { total_count: all.length, workflow_runs: all.slice((Number(q.get("page") ?? 1) - 1) * per, Number(q.get("page") ?? 1) * per) };
  };
  return { calls, get };
}
// `n` green ci runs, newest first, run after whatever is older than `minutes` ago.
const busy = (n, minutes = 1) => [...Array(n)].map((_, i) => run({ run_number: 100_000 - i, conclusion: "success", head_sha: sha("n"), created_at: at(minutes + i / 100), updated_at: at(minutes) }));
const deploy = (over = {}) => run({ workflow_id: 2, name: "deploy", path: ".github/workflows/deploy.yml", ...over });
const verdictOf = (runs, name) => verdicts(runs).find((v) => v.workflow === name);

test("check: a red workflow whose failing run is older than the newest push runs is still reported (#1129)", async () => {
  // 60: past the first page, where a green busy main's read stops. 320: past all MAX_PAGES.
  for (const n of [60, 320]) {
    const red = deploy({ run_number: 2, head_sha: sha("b"), created_at: at(95), run_started_at: at(95), updated_at: at(90) });
    const green = deploy({ run_number: 1, conclusion: "success", head_sha: sha("g"), created_at: at(200), updated_at: at(190) });
    const tick = async (push, now) => {
      const gh = fakeGitHub([], { [red.id]: TAP("x is y", "test/x.test.ts") });
      const listed = lists(push);
      const logs = [];
      await check("o/r", {}, { a: { ...gh, get: (p) => (/\/actions\/(workflows[/?]|runs\?)|\/contents\/\.github\/workflows$/.test(p) && !p.includes("head_sha=") && !p.includes("event=workflow_dispatch") ? listed.get(p) : gh.get(p)) }, now, apply: false, log: (l) => logs.push(l), source: async () => src() });
      return logs.join("\n");
    };
    // While it was in sight it was younger than minRedMinutes, so nothing reported it.
    assert.match(await tick([red, green], NOW - 80 * 60000), /red 10m[\s\S]*report pending/);
    assert.match(await tick([...busy(n), red, green], NOW), /o\/r: deploy red at b+ .*, red 90m/, `${n} newer runs`);
  }
});

// GitHub as a tick saw it in #1197: the plain run lists answered `old`, an old copy, while the filtered ones held `held`.
function oldCopy(old, held) {
  const [plain, filtered] = [lists(old), lists(held)];
  return (p) => (/[?&]status=/.test(p) ? filtered : plain).get(p);
}
const RUNS_PATH = /\/actions\/(workflows[/?]|runs\?)(?!.*(head_sha=|event=workflow_dispatch))|\/contents\/\.github\/workflows$/;
const overRuns = (gh, listed) => ({ ...gh, get: (p) => (RUNS_PATH.test(p) ? listed(p) : gh.get(p)) });

test("check: a day-old run list beside a newer failed run is not judged and closes no report (#1197)", async () => {
  const report = { number: 5, title: "Main red: #11 broke main's ci", body: REPORT_MARKER };
  const green = run({ run_number: 1, conclusion: "success", head_sha: sha("g"), created_at: at(1500), updated_at: at(1490) });
  const red = run({ run_number: 2, head_sha: sha("b"), created_at: at(1600), updated_at: at(1590) });
  const failed = run({ run_number: 3, head_sha: sha("n"), created_at: at(90), updated_at: at(80) });
  // A list that ends inside the tick's pages, one that doesn't, and a workflow's own.
  for (const [cfg, older] of [[{}, []], [{}, busy(320, 2000)], [{ workflows: ["ci"] }, []]]) {
    for (const old of [[green, ...older], [red, ...older]]) {
      const gh = fakeGitHub([], { [red.id]: TAP("x is y", "test/x.test.ts") }, { issues: [report] });
      const a = overRuns(gh, oldCopy(old, [failed, ...old]));
      await assert.rejects(check("o/r", cfg, { a, now: NOW, apply: true, log: () => {}, source: async () => src() }), OutOfDate);
      assert.deepEqual(gh.calls.filter((c) => !["get", "lines", "query"].includes(c[0])), [], JSON.stringify(cfg));
    }
  }
});

test("readHistory: a red from a run list without a newer pass is not judged (#1197)", async () => {
  const red = run({ run_number: 1, head_sha: sha("b"), created_at: at(1600) });
  const green = run({ run_number: 2, conclusion: "success", head_sha: sha("g"), created_at: at(90) });
  for (const opts of [{}, { workflows: ["ci"] }]) {
    await assert.rejects(readHistory("o/r", oldCopy([red], [green, red]), { ...opts, now: NOW }), OutOfDate);
  }
});

test("check: a newer timed-out run makes an old complete list untrustworthy (#1197)", async () => {
  const green = run({ conclusion: "success", created_at: at(1500), updated_at: at(1490) });
  const failed = run({ conclusion: "timed_out", created_at: at(90), updated_at: at(80) });
  for (const cfg of [{}, { workflows: ["ci"] }]) {
    const gh = fakeGitHub([], {}, { issues: [{ number: 5, body: REPORT_MARKER }] });
    const a = overRuns(gh, oldCopy([green], [failed, green]));
    await assert.rejects(check("o/r", cfg, { a, now: NOW, apply: true, log: () => {}, source: async () => src() }), OutOfDate);
    assert.deepEqual(gh.calls.filter((c) => !["get", "lines", "query"].includes(c[0])), []);
  }
});

test("check: a cached hidden failure contradicts an old workflow list even beyond the current scan (#1197)", async () => {
  const green = deploy({ run_number: 1, conclusion: "success", created_at: at(1600), updated_at: at(1590) });
  const failed = deploy({ run_number: 2, created_at: at(1200), updated_at: at(1190) });
  const newer = Array.from({ length: 101 }, (_, i) => run({ created_at: at(1000 + i), updated_at: at(990 + i) }));
  const push = [...busy(320), ...newer, failed, green];
  const listed = lists(push), stale = lists([green]);
  const cache = { hidden: { "o/r": { 2: failed } }, hiddenScan: { "o/r": { at: NOW, next: {} } } };
  const gh = fakeGitHub([], {}, { issues: [{ number: 5, body: REPORT_MARKER }] });
  const a = overRuns(gh, (p) => (/\/actions\/workflows\/2\/runs/.test(p) && !p.includes("status=") ? stale : listed).get(p));
  await assert.rejects(check("o/r", {}, { a, cache, now: NOW, apply: true, log: () => {}, source: async () => src() }), OutOfDate);
  assert.deepEqual(gh.calls.filter((c) => !["get", "lines", "query"].includes(c[0])), []);
  assert.equal(cache.settled?.["o/r|2"], undefined);
});

test("readHistory: a hidden workflow's own list without its newest failure is not judged, and the failures read are kept (#1197)", async () => {
  const before = deploy({ run_number: 1, created_at: at(1600), updated_at: at(1590) });
  const failed = deploy({ run_number: 2, created_at: at(90), updated_at: at(80) });
  const push = [...busy(320), failed, before];
  const listed = lists(push), own = lists([...busy(320), before]);
  const scan = { at: NOW, next: { failure: 1, timed_out: 1 } };
  const cache = { hiddenScan: { "o/r": structuredClone(scan) } };
  const get = (p) => (/\/actions\/workflows\/2\/runs/.test(p) && !p.includes("status=") ? own : listed).get(p);
  await assert.rejects(readHistory("o/r", get, { cache, now: NOW }), OutOfDate);
  assert.deepEqual(cache.hiddenScan["o/r"], scan, "an untrustworthy workflow list saves no scan progress");
  // The next tick, answered in full, judges it.
  assert.equal(verdictOf(await readHistory("o/r", listed.get, { cache, now: NOW }), "deploy").state, "red");
});

test("main: an out-of-date run list is a warning that judges nothing, not a failed run (#1197)", async (t) => {
  const green = run({ conclusion: "success", created_at: at(1500) });
  const failed = run({ created_at: at(90) });
  const gh = overRuns(fakeGitHub([], {}), oldCopy([green], [failed, green]));
  const logs = [];
  t.mock.method(console, "log", (l) => logs.push(l));
  const before = process.exitCode;
  await main(["--self", "o/r", "--apply"], NOW, gh, { source: async () => src() });
  assert.match(logs.join("\n"), /::warning::o\/r: judged nothing: .*out of date/);
  assert.equal(process.exitCode, before);
});

test("readHistory: a red workflow's last pass older than the newest push runs is still found (#1129)", async () => {
  const red = deploy({ run_number: 100_001, created_at: at(0.5) });
  const green = deploy({ run_number: 1, conclusion: "success", created_at: at(500) });
  const got = await readHistory("o/r", lists([red, ...busy(320), green]).get, { now: NOW });
  assert.equal(verdictOf(got, "deploy").state, "red");
  assert.equal(verdictOf(got, "deploy").green?.id, green.id);
});

test("readHistory: the calls a tick makes don't grow with the number of workflows (#1129)", async () => {
  const reads = async (n) => {
    const push = [...busy(320), ...[...Array(n)].map((_, i) => deploy({ workflow_id: 10 + i, name: `w${i}`, run_number: n - i, created_at: at(100 + i) }))];
    const gh = lists(push);
    await readHistory("o/r", gh.get, { now: NOW });
    return gh.calls.length;
  };
  assert.equal(await reads(0), 3, "a green busy main: its runs, and its failed and timed out runs");
  assert.equal(await reads(HIDDEN_READS), 3 * HIDDEN_READS + 4, "plus the workflow files, and each one's state, runs and newest pass (#1197)");
  assert.equal(await reads(90), await reads(HIDDEN_READS), "never more than HIDDEN_READS workflows");
  assert.equal(await reads(2000), 3 * HIDDEN_READS + 4 + MAX_PAGES - 1, "nor more than MAX_PAGES of failures");
});

test("readHistory: a workflow that passed since its old failure is read once with --cache, and again after a new failure (#1129)", async () => {
  const red = deploy({ run_number: 2, created_at: at(200) });
  const green = deploy({ run_number: 3, conclusion: "success", created_at: at(150) });
  const cache = {};
  const own = async (push) => {
    const gh = lists(push);
    (await readHistory("o/r", gh.get, { cache, now: NOW })).settle();
    return gh.calls.filter((p) => p.includes("/actions/workflows/2/runs")).length;
  };
  assert.equal(await own([...busy(320), green, red]), 1);
  assert.equal(await own([...busy(320), green, red]), 0);
  assert.equal(await own([...busy(320), deploy({ run_number: 4, created_at: at(100) }), green, red]), 2, "its runs, and its newest pass (#1197)");
});

test("readHistory: an old failure out of sight stays there for a disabled or removed workflow, or past HIDDEN_FRESH_MS (#1129)", async () => {
  const red = (minutes) => deploy({ created_at: at(minutes), updated_at: at(minutes) });
  const seen = async (r, opts) => Boolean(verdictOf(await readHistory("o/r", lists([...busy(320), r], opts).get, { now: NOW }), "deploy"));
  assert.equal(await seen(red(100)), true);
  assert.equal(await seen(red(100), { disabled: [2] }), false);
  assert.equal(await seen(red(100), { files: ["ci"] }), false);
  assert.equal(await seen(red(HIDDEN_FRESH_MS / 60000 + 1)), false);
});

test("readHistory: a hidden timed out run is found too (#1129)", async () => {
  const got = await readHistory("o/r", lists([...busy(320), deploy({ conclusion: "timed_out", created_at: at(100), updated_at: at(90) })]).get, { now: NOW });
  assert.equal(verdictOf(got, "deploy").state, "red");
});

test("readHistory: a hidden failure behind more than 100 newer ones is found on the first read, and kept from then on (#1129)", async () => {
  const red = deploy({ created_at: at(5000), updated_at: at(4990) });
  const flaky = (n) => [...Array(n)].map((_, i) => run({ run_number: 5000 - i, created_at: at(1000 + i), updated_at: at(1000 + i) }));
  const cache = {};
  const read = async (n) => {
    const gh = lists([...busy(320), ...flaky(n), red]);
    const got = await readHistory("o/r", gh.get, { cache, now: NOW });
    return [verdictOf(got, "deploy")?.state, gh.calls.filter((p) => p.includes("status=failure")).length];
  };
  assert.deepEqual(await read(150), ["red", 2]);
  assert.deepEqual(await read(700), ["red", 1]);
});

test("readHistory: every hidden red is judged within a few ticks, however many stay red (#1129)", async () => {
  const n = 2 * HIDDEN_READS + 1;
  const reds = [...Array(n)].map((_, i) => deploy({ workflow_id: 10 + i, name: `w${i}`, run_number: 50 - i, created_at: at(3000 + i), updated_at: at(3000 + i) }));
  let cache = {};
  const judged = [], unread = [];
  for (let tick = 0; tick < 3; tick++) {
    const gh = lists([...busy(320), ...reds]);
    const got = await readHistory("o/r", gh.get, { cache, now: NOW + tick * 10 * 60000 });
    judged.push(verdicts(got).filter((v) => v.state === "red").length);
    unread.push(got.unread);
    assert.ok(gh.calls.length <= 3 * HIDDEN_READS + 6 + 3, `${gh.calls.length} calls`);
    cache = JSON.parse(JSON.stringify(cache));
  }
  assert.deepEqual(judged, [HIDDEN_READS, 2 * HIDDEN_READS, n], "those read on an earlier tick stay judged");
  assert.deepEqual(unread, [n - HIDDEN_READS, n - 2 * HIDDEN_READS, 0]);
});

test("readHistory: a run that ends red behind 100 newer failures is found by the daily scan (#1129)", async () => {
  const flaky = [...Array(150)].map((_, i) => run({ run_number: 5000 - i, created_at: at(1000 + i), updated_at: at(1000 + i) }));
  const late = deploy({ status: "in_progress", conclusion: null, created_at: at(5000), updated_at: at(4990) });
  const cache = {};
  const read = async (r, now) => verdictOf(await readHistory("o/r", lists([...busy(320), ...flaky, r]).get, { cache, now }), "deploy")?.state;
  assert.equal(await read(late, NOW), undefined);
  const red = { ...late, status: "completed", conclusion: "failure", updated_at: at(-5) };
  assert.equal(await read(red, NOW + HIDDEN_SCAN_MS), "red");
});

test("readHistory: failures past a scan's pages are read on the next ticks, which say so until then (#1129)", async () => {
  const flaky = [...Array(100 * MAX_PAGES + 50)].map((_, i) => run({ run_number: 5000 - i, created_at: at(1000 + i), updated_at: at(1000 + i) }));
  const red = deploy({ created_at: at(5000), updated_at: at(4990) });
  let cache = {};
  const tick = async (n) => {
    const gh = lists([...busy(320), ...flaky, red]);
    const got = await readHistory("o/r", gh.get, { cache, now: NOW + n * 10 * 60000 });
    cache = JSON.parse(JSON.stringify(cache));
    return [verdictOf(got, "deploy")?.state, got.unread, gh.calls.filter((p) => p.includes("status=failure")).length];
  };
  assert.deepEqual(await tick(0), [undefined, 1, MAX_PAGES]);
  assert.deepEqual(await tick(1), ["red", 0, 2]);
  assert.deepEqual(await tick(2), ["red", 0, 1]);
});

test("readHistory: a list kept for a workflow's next turn stands in at a 30 minute cadence, until a newer run is known (#1129)", async () => {
  const n = HIDDEN_READS + 1;
  const reds = [...Array(n)].map((_, i) => deploy({ workflow_id: 10 + i, name: `w${i}`, run_number: 50 - i, created_at: at(3000 + i), updated_at: at(3000 + i) }));
  const old = deploy({ workflow_id: 10, name: "nightly", run_number: 1, created_at: at(4000), updated_at: at(4000) });
  let cache = {};
  const tick = async (i, push, ignore = []) => {
    const got = await readHistory("o/r", lists([...busy(320), ...push, old]).get, { cache, ignore, now: NOW + i * 30 * 60000 });
    cache = JSON.parse(JSON.stringify(cache));
    return got;
  };
  assert.equal((await tick(0, reds)).unread, 1);
  for (const i of [1, 2, 3]) assert.equal((await tick(i, reds)).unread, 0, `tick ${i}`);
  // The next tick's turn passes over one of them, which has failed again since its list was read, or whose list holds a run
  // ignored since.
  const order = Object.entries(cache.hiddenRead["o/r"]).sort(([, x], [, y]) => y - x);
  const last = Number(order[0][0]);
  const kept = JSON.stringify(cache);
  const again = deploy({ workflow_id: last, name: `w${last - 10}`, run_number: 60, created_at: at(2000), updated_at: at(2000) });
  const turn = Object.fromEntries(reds.map((r) => [r.workflow_id, r.workflow_id === last ? NOW : 0]));
  const passOver = (c) => ((cache = JSON.parse(c)), (cache.hiddenRead["o/r"] = { ...turn }));
  passOver(kept);
  const got = await tick(3, [again, ...reds]);
  assert.equal(got.unread, 1);
  assert.ok(!got.some((r) => r.workflow_id === last), "its old failure isn't judged as the newest");
  // Or whose newer run was still going when its list was read, and has failed since.
  const going = JSON.parse(kept);
  Object.values(going.lists).find((l) => l.runs[0]?.workflow_id === last).runs.unshift({ ...again, status: "in_progress", conclusion: null });
  passOver(JSON.stringify(going));
  assert.equal((await tick(3, [again, ...reds])).unread, 1);
  passOver(kept);
  assert.ok(!(await tick(3, reds, ["nightly"])).some((r) => r.name === "nightly"));
  assert.ok(HIDDEN_KEPT_MS > 2 * 30 * 60000);
});

test("check: a hidden pass is read again until its report is closed (#1129)", async () => {
  const red = deploy({ run_number: 1, created_at: at(300), updated_at: at(290) });
  const green = deploy({ run_number: 2, conclusion: "success", created_at: at(200), updated_at: at(190) });
  const cache = {};
  const reads = async (refused, apply = true) => {
    const gh = fakeGitHub([], {});
    const listed = lists([...busy(320), green, red]);
    const get = async (p) => {
      if (/\/repos\/o\/r\/issues\?/.test(p) && refused) throw new Error("HTTP 502");
      return /\/actions\/(workflows[/?]|runs\?)|\/contents\/\.github\/workflows$/.test(p) && !p.includes("event=workflow_dispatch") ? listed.get(p) : gh.get(p);
    };
    await check("o/r", {}, { a: { ...gh, get }, now: NOW, apply, cache, log: () => {}, source: async () => src() });
    return listed.calls.filter((p) => p.includes("/actions/workflows/2/runs")).length;
  };
  assert.equal(await reads(false, false), 1, "a dry run closes nothing");
  assert.equal(await reads(true), 1);
  assert.equal(await reads(false), 1, "the refused close is tried again");
  assert.equal(await reads(false), 0);
});

test("readHistory: the last pass of a workflow failing for longer than its pages reach is still found (#1129)", async () => {
  const reds = [...Array(PAGE * MAX_PAGES)].map((_, i) => deploy({ run_number: 5000 - i, created_at: at(1000 + i), updated_at: at(1000 + i) }));
  const green = deploy({ run_number: 1, conclusion: "success", created_at: at(9000), updated_at: at(9000) });
  const pass = async (push) => verdictOf(await readHistory("o/r", lists([...busy(320), ...push]).get, { now: NOW }), "deploy").green?.id;
  assert.equal(await pass([...reds, green]), green.id);
  assert.equal(await pass(reds), undefined, "none when it never passed");
  // A cancelled run may be red by a failed job, with nothing but skipped runs down to the pass.
  const skipped = reds.slice(1).map((r) => ({ ...r, conclusion: "skipped" }));
  const seen = { ...reds[0], conclusion: "cancelled", created_at: at(0.5) };
  const got = await readHistory("o/r", lists([seen, ...busy(320), ...skipped, green]).get, { now: NOW });
  assert.ok(got.some((r) => r.id === green.id));
});

test("readHistory: a hidden red judged from a cancelled run's failed job stays red with --cache (#1129)", async () => {
  const red = deploy({ run_number: 1, created_at: at(300), updated_at: at(290) });
  const green = deploy({ run_number: 2, conclusion: "success", created_at: at(200), updated_at: at(190) });
  const cancelled = deploy({ run_number: 3, conclusion: "cancelled", created_at: at(100), run_started_at: at(100), updated_at: at(90) });
  let cache = {};
  const state = async (push) => {
    const got = await readHistory("o/r", lists([...busy(320), ...push]).get, { cache, now: NOW });
    got.settle();
    cache = JSON.parse(JSON.stringify(cache));
    return got.filter((r) => r.workflow_id === 2).map((r) => r.id);
  };
  const first = await state([cancelled, green, red]);
  assert.ok(first.includes(cancelled.id));
  assert.deepEqual(await state([cancelled, green, red]), first, "the same runs are judged on the next tick");
  const again = deploy({ run_number: 4, conclusion: "success", created_at: at(80), updated_at: at(70) });
  await state([again, cancelled, green, red]);
  assert.deepEqual(await state([again, cancelled, green, red]), [], "a pass after it settles it");
});

test("readHistory: a hidden red whose workflow's state GitHub doesn't tell is not judged (#1129)", async () => {
  const red = deploy({ created_at: at(100), updated_at: at(90) });
  for (const state of [() => ({}), () => null, () => { throw new Error("HTTP 502"); }]) {
    const cache = {};
    const got = await readHistory("o/r", lists([...busy(320), red], { state }).get, { cache, now: NOW });
    assert.equal(verdictOf(got, "deploy"), undefined);
    assert.equal(got.unread, 1);
    assert.equal(verdictOf(await readHistory("o/r", lists([...busy(320), red]).get, { cache, now: NOW }), "deploy").state, "red", "judged once it is told");
  }
  await assert.rejects(readHistory("o/r", lists([...busy(320), red], { state: () => { throw new Error("API rate limit exceeded"); } }).get, { now: NOW }), /rate limit/);
});

test("readHistory: a kept list isn't judged again once a read of its workflow's state failed (#1129)", async () => {
  const reds = [...Array(HIDDEN_READS + 1)].map((_, i) => deploy({ workflow_id: 10 + i, name: `w${i}`, run_number: 50 - i, created_at: at(3000 + i), updated_at: at(3000 + i) }));
  const cache = {};
  const tick = async (i, state) => (await readHistory("o/r", lists([...busy(320), ...reds], { state }).get, { cache, now: NOW + i * 60000 })).unread;
  assert.equal(await tick(0), 1);
  assert.equal(await tick(1), 0);
  assert.equal(await tick(2, () => null), HIDDEN_READS);
  // The one passed over next was read on the last tick, untold.
  const order = Object.entries(cache.hiddenRead["o/r"]).sort(([, x], [, y]) => y - x);
  cache.hiddenRead["o/r"] = Object.fromEntries(reds.map((r) => [r.workflow_id, r.workflow_id === Number(order[0][0]) ? NOW : 0]));
  assert.equal(await tick(3), 1);
  assert.equal(await tick(4), 0);
  // A refusal for the quota ends the tick, and leaves its list as untold as any other.
  const first = Number(Object.entries(cache.hiddenRead["o/r"]).sort(([, x], [, y]) => x - y)[0][0]);
  await assert.rejects(tick(5, () => { throw new Error("API rate limit exceeded"); }), /rate limit/);
  cache.hiddenRead["o/r"] = Object.fromEntries(reds.map((r) => [r.workflow_id, r.workflow_id === first ? NOW : 0]));
  assert.equal(await tick(6), 1);
});

test("check: verify branches are pruned only once every workflow that may be red is read (#1129)", async () => {
  const red = deploy({ created_at: at(100), updated_at: at(90) });
  const branches = async (state) => {
    const gh = fakeGitHub([], {});
    const listed = lists([...busy(320), red], { state, disabled: [2] });
    const asked = [];
    const get = (p) => (asked.push(p), /\/actions\/(workflows\/|runs\?)|\/contents\/\.github\/workflows$/.test(p) ? listed.get(p) : gh.get(p));
    await check("o/r", {}, { a: { ...gh, get }, now: NOW, apply: true, log: () => {}, source: async () => src() });
    return asked.filter((p) => p.includes("auto-revert/verify-")).length;
  };
  assert.equal(await branches(() => ({})), 0);
  assert.equal(await branches(null), 1);
});

test("readHistory: a failure found out of sight and older than RELEASE_FRESH_MS is not re-run (#1129)", async () => {
  const rerun = async (minutes) => {
    const got = await readHistory("o/r", lists([...busy(320), deploy({ created_at: at(minutes), updated_at: at(minutes) })]).get, { now: NOW });
    return mayRerun({}, verdictOf(got, "deploy").reds[0]);
  };
  assert.equal(await rerun(60), true);
  assert.equal(await rerun(7 * 60), false);
});

test("readHistory: a newer run in an old hidden failure's workflow keeps its re-run (#1129)", async () => {
  const red = deploy({ run_number: 2, created_at: at(7 * 60), updated_at: at(7 * 60) });
  const cancelled = deploy({ run_number: 3, conclusion: "cancelled", created_at: at(70), updated_at: at(60) });
  const got = await readHistory("o/r", lists([...busy(320), cancelled, red]).get, { now: NOW });
  assert.deepEqual(got.filter((r) => r.workflow_id === 2).map((r) => mayRerun({}, r)), [true, false]);
});

test("readHistory: with --cache, a hidden failure's re-run is followed to its pass (#1129)", async () => {
  const red = deploy({ created_at: at(100), updated_at: at(90) });
  const cache = {};
  const read = async (r) => {
    const got = await readHistory("o/r", lists([...busy(320), r]).get, { cache, now: NOW });
    got.settle();
    return verdictOf(got, "deploy");
  };
  assert.equal((await read(red)).state, "red");
  const again = { ...red, run_attempt: 2, status: "in_progress", conclusion: null, updated_at: at(1) };
  assert.equal((await read(again))?.state, "none", "still listed while it runs again");
  assert.equal((await read({ ...again, status: "completed", conclusion: "success" }))?.state, "green");
  assert.equal(await read({ ...again, status: "completed", conclusion: "success" }), undefined, "then it is read no more");
});

test("readHistory: a tagRuns workflow's main runs are its runs dispatched on a release tag, never a verify branch or a hand-run on a branch", async () => {
  const pages = [];
  const tagged = (tag, extra = {}) => run({ event: "workflow_dispatch", head_branch: tag, ...extra });
  const runs = [tagged("v0.2.40", { run_number: 9 }), tagged("auto-revert/verify-abc"), tagged("main"), tagged("v0.3.0-alpha.1"), tagged("v0.2.39", { conclusion: "success", run_number: 8 })];
  const got = await readHistory("o/r", async (p) => (p.includes("status=") || pages.push(p), { workflow_runs: p.includes("/mac-guards.yml/") ? runs : [run({ conclusion: "success" })] }), { workflows: ["ci", "mac-guards"], tagRuns: ["mac-guards"] });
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
    if (!p.includes("status=")) pages.push(p.split("?")[0]);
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
  assert.ok(lines.some((l) => /culprit #12 .*report pending: #12 is blamed for `w works` \(.+?\) only as the range's one pull request: nothing it changed reaches it; a cause check runs it at #12's parent \(b{9}\) and at #12 \(u{9}\)/.test(l)), lines.join("\n"));
  assert.ok(lines.some((l) => /would dispatch ci\.yml once at each of b{9} and u{9}, one try of the 5 each needs/.test(l)) && !lines.some((l) => /would report #/.test(l)), lines.join("\n"));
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
  assert.deepEqual(references("test/hui.test.ts", t, files).sort(), ["src/app/other.tsx", "src/app/shell.tsx", "test/fixtures/day.json"], "a comment names docs/a.md, it doesn't read it");
  assert.deepEqual(references("test/hui.test.ts", `/* docs/a.md */\nconst doc = read("docs/a.md");`, files), ["docs/a.md"], "code that names it reads it");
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
  const later = await analyse("o/r", v, { a: fakeGitHub([n, u, b, g], { ...logs, [b.id]: [...TAP("y works", "test/y.test.ts"), "2026-11-19T23:13:12.6Z ok 6 - x works"] }), src: src(), maxWalk: 1 });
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
  const logs = { [b.id]: [...TAP("x works", "test/x.test.ts"), "2026-11-19T23:13:12.6Z ok 6 - readme"], [n.id]: [...TAP("x works", "test/x.test.ts"), ...TAP("readme", "README.md")] };
  const reads = async (_, p) => (p === "test/x.test.ts" ? `${SRC[p]}readFileSync("README.md");\n` : SRC[p] ?? null);
  const r = await analyse("o/r", verdicts([n, b, g])[0], { a: fakeGitHub([n, b, g], logs), src: src({ read: reads }) });
  const readme = r.results.find((x) => x.failure.test === "readme");
  assert.equal(readme.first.id, n.id);
  assert.equal(readme.base.id, b.id);
  assert.equal(readme.blame.pr, 13);
  assert.deepEqual(culprits(r.results).map((c) => c.pr), [13, 11], "two breaks in one range: both culprits, reverted in one cycle");
});

// #627: a run that selects its cases omits the rest, and a case it never ran is unknown there, not passed. Main, oldest
// first: c0 (green), c1 (#30 changes the alpha test), c2 (#31, a document), c3 (#32, a document).
test("analyse: a case a selective run omitted is unknown there: only a run that ran it and passed bounds its failure", async () => {
  const files = new Set(["test/alpha.test.ts", "test/beta.test.ts", "src/alpha.ts", "docs/notes.md"]);
  const order = ["3", "2", "1", "0"].map(sha);
  const merges = [
    { sha: sha("3"), parent: sha("2"), subject: "Notes again (#32)", pr: 32, files: ["docs/notes.md"] },
    { sha: sha("2"), parent: sha("1"), subject: "Notes (#31)", pr: 31, files: ["docs/notes.md"] },
    { sha: sha("1"), parent: sha("0"), subject: "Alpha's test (#30)", pr: 30, files: ["test/alpha.test.ts"] },
  ];
  const s = src({ files: async () => files, read: async (_, p) => (p === "test/alpha.test.ts" ? `import { a } from "../src/alpha.ts";\n` : null), commits: async (base, head) => merges.slice(order.indexOf(head), order.indexOf(base)) });
  const alpha = TAP("alpha", "test/alpha.test.ts");
  const ran = (...names) => names.map((t, i) => `2026-11-19T23:13:12.6Z ok ${i + 1} - ${t}`);
  const judge = async (runs, logs, maxWalk = 8) => (await analyse("o/r", verdicts(runs)[0], { a: fakeGitHub(runs, logs), src: s, maxWalk })).results.find((x) => x.failure.test === "alpha");
  // The issue's example: c1's green ran beta only, and c2 fails alpha. c1 neither bounds alpha nor clears what came before it.
  let c1 = run({ conclusion: "success", head_sha: sha("1") });
  let c2 = run({ head_sha: sha("2") });
  let x = await judge([c2, c1], { [c2.id]: alpha, [`job:${c1.id * 10}`]: ran("beta") });
  assert.equal(x.base, null, "c1 never ran alpha");
  assert.equal(x.blame, null);
  assert.equal(x.why, "where it began is beyond the runs read");
  assert.deepEqual(culprits([x]), [], "nothing is blamed or reverted");
  // The control: c1's green ran alpha and passed it, so it bounds the failure, and #31 began it.
  x = await judge([c2, c1], { [c2.id]: alpha, [`job:${c1.id * 10}`]: ran("alpha", "beta") });
  assert.equal(x.base?.id, c1.id);
  assert.equal(x.blame?.pr, 31);
  // A log the quota refuses ends the tick: the range isn't left unbounded for want of budget.
  const limited = fakeGitHub([c2, c1], { [c2.id]: alpha });
  const lines = limited.lines;
  limited.lines = (p) => (p.includes(`/jobs/${c1.id * 10}/`) ? (async function* () { throw new Error("HTTP 403: API rate limit exceeded"); })() : lines(p));
  await assert.rejects(analyse("o/r", verdicts([c2, c1])[0], { a: limited, src: s }), (e) => isRateLimit(e));
  // An older red run that omitted alpha (it ran and failed beta) is passed over: c0's green, which ran it, bounds it.
  const c0 = run({ conclusion: "success", head_sha: sha("0") });
  c1 = run({ head_sha: sha("1") });
  c2 = run({ head_sha: sha("2") });
  x = await judge([c2, c1, c0], { [c2.id]: alpha, [c1.id]: TAP("beta", "test/beta.test.ts") });
  assert.equal(x.first.id, c2.id);
  assert.equal(x.base?.id, c0.id, "c1 never ran alpha: c0 bounds it");
  assert.equal(x.blame?.pr, 30);
  // Past the walk, bisection passes over a red run that omitted alpha too.
  const c3 = run({ head_sha: sha("3") });
  x = await judge([c3, c2, c1, c0], { [c3.id]: alpha, [c2.id]: alpha, [c1.id]: TAP("beta", "test/beta.test.ts") }, 1);
  assert.equal(x.first.id, c2.id);
  assert.equal(x.base?.id, c0.id, "bisection: c1 never ran alpha");
  assert.equal(x.blame?.pr, 30);
  // An omitting red doesn't end the walk either: with no green read, c1, older, ran alpha and passed it.
  const gamma = (...also) => [...TAP("gamma", "test/beta.test.ts"), ...also];
  x = await judge([c3, c2, c1], { [c3.id]: alpha, [c2.id]: gamma(), [c1.id]: gamma("2026-11-19T23:13:12.6Z ok 6 - alpha") });
  assert.equal(x.base?.id, c1.id, "the walk goes past c2 to c1");
  // Nor does a green that omitted alpha stop bisection: c1 still bounds it.
  x = await judge([c3, c2, c1, c0], { [c3.id]: alpha, [c2.id]: alpha, [c1.id]: gamma("2026-11-19T23:13:12.6Z ok 6 - alpha"), [`job:${c0.id * 10}`]: ran("beta") }, 1);
  assert.equal(x.first.id, c2.id);
  assert.equal(x.base?.id, c1.id);
  assert.equal(x.blame?.pr, 31);
  // A green that omitted alpha bounds no bisection: the red stays open and unattributed.
  x = await judge([c3, c2, c1, c0], { [c3.id]: alpha, [c2.id]: alpha, [c1.id]: alpha, [`job:${c0.id * 10}`]: ran("beta") }, 1);
  assert.equal(x.base, null, "c0 never ran alpha");
  assert.equal(x.blame, null);
  assert.deepEqual(culprits([x]), []);
});

// #629: a log that names a case's file without a result line passing that case leaves it unknown there, in the walk and in
// bisection with the green as its fallback base. Same main as #627's: c0 (green), c1 (#30), c2 (#31), c3 (#32).
test("analyse: a run whose log names alpha's file but never passes alpha bounds no alpha failure", async () => {
  const files = new Set(["test/alpha.test.ts", "src/alpha.ts", "docs/notes.md"]);
  const order = ["3", "2", "1", "0"].map(sha);
  const merges = [
    { sha: sha("3"), parent: sha("2"), subject: "Notes again (#32)", pr: 32, files: ["docs/notes.md"] },
    { sha: sha("2"), parent: sha("1"), subject: "Notes (#31)", pr: 31, files: ["docs/notes.md"] },
    { sha: sha("1"), parent: sha("0"), subject: "Alpha's test (#30)", pr: 30, files: ["test/alpha.test.ts"] },
  ];
  const s = src({ files: async () => files, read: async (_, p) => (p === "test/alpha.test.ts" ? `import { a } from "../src/alpha.ts";\n` : null), commits: async (base, head) => merges.slice(order.indexOf(head), order.indexOf(base)) });
  const alpha = TAP("alpha", "test/alpha.test.ts");
  const judge = async (runs, logs, maxWalk = 8) => (await analyse("o/r", verdicts(runs)[0], { a: fakeGitHub(runs, logs), src: s, maxWalk })).results.find((x) => x.failure.test === "alpha");
  const stamp = (l) => l.map((x) => `2026-11-19T23:13:12.6Z ${x}`);
  const file = "/home/runner/work/r/r/test/alpha.test.ts";
  const unproven = {
    "beta passed and alpha was skipped (spec reporter)": ["▶ test/alpha.test.ts", "  ✔ beta (1.1ms)", "  ↓ alpha (skipped)", "✔ test/alpha.test.ts (2.0ms)"],
    "beta passed and alpha was skipped (TAP)": [`# Subtest: ${file}`, "    ok 1 - beta", "    ok 2 - alpha # SKIP", `ok 1 - ${file}`],
    "beta passed and alpha was omitted (spec reporter)": ["▶ test/alpha.test.ts", "  ✔ beta (1.1ms)", "✔ test/alpha.test.ts (2.0ms)"],
    "beta passed and alpha was omitted (TAP)": [`# Subtest: ${file}`, "    ok 1 - beta", "    1..1", `ok 1 - ${file}`],
    "only a selected-cases list names alpha": ["Running only the selected cases:", "  test/alpha.test.ts > alpha", "1 selected, 0 run"],
    "only an ONLY list names alpha": ["node --test --test-only test/alpha.test.ts", "# ONLY: test/alpha.test.ts alpha"],
  };
  for (const [why, log] of Object.entries(unproven)) {
    // The per-failure walk: c1's green never passed alpha, so it neither bounds the failure at c2 nor blames #31.
    let c1 = run({ conclusion: "success", head_sha: sha("1") });
    const c2 = run({ head_sha: sha("2") });
    let x = await judge([c2, c1], { [c2.id]: alpha, [`job:${c1.id * 10}`]: stamp(log) });
    assert.equal(x.base, null, `walk: ${why}`);
    assert.deepEqual(culprits([x]), [], `walk: ${why}`);
    // Bisection with the green as its fallback base: c0's green never passed alpha, so the failure stays unbounded.
    const c0 = run({ conclusion: "success", head_sha: sha("0") });
    c1 = run({ head_sha: sha("1") });
    const c2b = run({ head_sha: sha("2") });
    const c3 = run({ head_sha: sha("3") });
    x = await judge([c3, c2b, c1, c0], { [c3.id]: alpha, [c2b.id]: alpha, [c1.id]: alpha, [`job:${c0.id * 10}`]: stamp(log) }, 1);
    assert.equal(x.base, null, `bisection: ${why}`);
    assert.deepEqual(culprits([x]), [], `bisection: ${why}`);
  }
  // The control: a real result line passing alpha bounds it, in both paths.
  const passed = stamp(["▶ test/alpha.test.ts", `# Subtest: ${file}`, "    ok 1 - beta", "    ok 2 - alpha", `ok 1 - ${file}`]);
  const c1 = run({ conclusion: "success", head_sha: sha("1") });
  const c2 = run({ head_sha: sha("2") });
  let x = await judge([c2, c1], { [c2.id]: alpha, [`job:${c1.id * 10}`]: passed });
  assert.equal(x.base?.id, c1.id, "walk: alpha passed at c1");
  assert.equal(x.blame?.pr, 31);
  const c0 = run({ conclusion: "success", head_sha: sha("0") });
  const r1 = run({ head_sha: sha("1") });
  const r2 = run({ head_sha: sha("2") });
  const c3 = run({ head_sha: sha("3") });
  x = await judge([c3, r2, r1, c0], { [c3.id]: alpha, [r2.id]: alpha, [r1.id]: alpha, [`job:${c0.id * 10}`]: passed }, 1);
  assert.equal(x.first.id, r1.id);
  assert.equal(x.base?.id, c0.id, "bisection: alpha passed at the green");
  assert.equal(x.blame?.pr, 30);
});

// #633: a list judge's row that leaves alpha skipped or unpassed bounds no alpha failure, in the walk and in bisection with the
// green as its fallback base, and a pass kept in the cache under the old rule is read again. Same main as #629's.
test("analyse: a list judge's row that may have skipped alpha bounds no alpha failure, nor does an old cached pass of it", async () => {
  const files = new Set(["test/alpha.test.ts", "src/alpha.ts", "docs/notes.md"]);
  const order = ["3", "2", "1", "0"].map(sha);
  const merges = [
    { sha: sha("3"), parent: sha("2"), subject: "Notes again (#32)", pr: 32, files: ["docs/notes.md"] },
    { sha: sha("2"), parent: sha("1"), subject: "Notes (#31)", pr: 31, files: ["docs/notes.md"] },
    { sha: sha("1"), parent: sha("0"), subject: "Alpha's test (#30)", pr: 30, files: ["test/alpha.test.ts"] },
  ];
  const s = src({ files: async () => files, read: async (_, p) => (p === "test/alpha.test.ts" ? `import { a } from "../src/alpha.ts";\n` : null), commits: async (base, head) => merges.slice(order.indexOf(head), order.indexOf(base)) });
  const alpha = TAP("alpha", "test/alpha.test.ts");
  const judge = async (runs, logs, { maxWalk = 8, cache = null, gh = fakeGitHub(runs, logs) } = {}) => (await analyse("o/r", verdicts(runs)[0], { a: gh, src: s, maxWalk, cache })).results.find((x) => x.failure.test === "alpha");
  const stamp = (l) => l.map((x) => `2026-11-19T23:13:12.6Z ${x}`);
  const H = ["| File | Passed | Failed | Skipped | Seconds |", "| --- | ---: | ---: | ---: | ---: |"];
  const sibling = "##[error]webkit failed test/alpha.test.ts:beta, which test/webkit-known-failing.json doesn't list: boom";
  const skipRow = "| test/alpha.test.ts | 1 | 0 | 1 | 12 |", noneRow = "| test/alpha.test.ts | 0 | 0 | 1 | 12 |";
  const unproven = { "beta passed, alpha may be skipped": [...H, skipRow], "nothing passed": [...H, noneRow], "beta passed, alpha may be skipped, beside a sibling's failure": [sibling, ...H, skipRow], "nothing passed, beside a sibling's failure": [...H, noneRow, sibling] };
  for (const [why, log] of Object.entries(unproven)) {
    const c1 = run({ conclusion: "success", head_sha: sha("1") });
    const c2 = run({ head_sha: sha("2") });
    let x = await judge([c2, c1], { [c2.id]: alpha, [`job:${c1.id * 10}`]: stamp(log) });
    assert.equal(x.base, null, `walk: ${why}`);
    assert.deepEqual(culprits([x]), [], `walk: ${why}`);
    const c0 = run({ conclusion: "success", head_sha: sha("0") });
    const r1 = run({ head_sha: sha("1") }), r2 = run({ head_sha: sha("2") }), c3 = run({ head_sha: sha("3") });
    x = await judge([c3, r2, r1, c0], { [c3.id]: alpha, [r2.id]: alpha, [r1.id]: alpha, [`job:${c0.id * 10}`]: stamp(log) }, { maxWalk: 1 });
    assert.equal(x.base, null, `bisection: ${why}`);
    assert.deepEqual(culprits([x]), [], `bisection: ${why}`);
  }
  // The controls: a row with nothing skipped or failed and a pass, or a TAP line passing alpha, bounds it in both paths.
  for (const [why, log] of [["a clean row", [...H, "| test/alpha.test.ts | 2 | 0 | 0 | 9 |"]], ["a TAP line", ["ok 2 - alpha"]]]) {
    const c1 = run({ conclusion: "success", head_sha: sha("1") });
    const c2 = run({ head_sha: sha("2") });
    let x = await judge([c2, c1], { [c2.id]: alpha, [`job:${c1.id * 10}`]: stamp(log) });
    assert.equal(x.base?.id, c1.id, `walk: ${why}`);
    assert.equal(x.blame?.pr, 31, `walk: ${why}`);
    const c0 = run({ conclusion: "success", head_sha: sha("0") });
    const r1 = run({ head_sha: sha("1") }), r2 = run({ head_sha: sha("2") }), c3 = run({ head_sha: sha("3") });
    x = await judge([c3, r2, r1, c0], { [c3.id]: alpha, [r2.id]: alpha, [r1.id]: alpha, [`job:${c0.id * 10}`]: stamp(log) }, { maxWalk: 1 });
    assert.equal(x.base?.id, c0.id, `bisection: ${why}`);
    assert.equal(x.blame?.pr, 30, `bisection: ${why}`);
  }
  // A cache restored from a tick before #633 kept `true` for the skip row: it is read again, and found no pass.
  const key = "test/alpha.test.ts :: alpha";
  let c1 = run({ conclusion: "success", head_sha: sha("1") });
  let c2 = run({ head_sha: sha("2") });
  const old = { passes: { [`${c1.id * 10}/${key}`]: true } };
  let x = await judge([c2, c1], { [c2.id]: alpha, [`job:${c1.id * 10}`]: stamp([...H, skipRow]) }, { cache: old });
  assert.equal(x.base, null, "walk: the old cached pass is read again");
  const refused = new Set();
  const refuse = (runs, logs, job) => {
    const gh = fakeGitHub(runs, logs);
    const lines = gh.lines;
    gh.lines = (p) => (p.includes(`/jobs/${job}/`) ? (refused.add(job), (async function* () { throw new Error("read again"); })()) : lines(p));
    return gh;
  };
  const read = (_, job) => refused.has(job);
  let gh = refuse([c2, c1], { [c2.id]: alpha, [`job:${c1.id * 10}`]: stamp([...H, "| test/alpha.test.ts | 2 | 0 | 0 | 9 |"]) }, c1.id * 10);
  x = await judge([c2, c1], {}, { cache: JSON.parse(JSON.stringify(old)), gh });
  assert.equal(x.base, null, "and the no pass it found is kept in its place");
  assert.ok(!read(gh, c1.id * 10), "without reading the log");
  const c0 = run({ conclusion: "success", head_sha: sha("0") });
  const r1 = run({ head_sha: sha("1") }), r2 = run({ head_sha: sha("2") }), c3 = run({ head_sha: sha("3") });
  const oldGreen = { passes: { [`${c0.id * 10}/${key}`]: true } };
  x = await judge([c3, r2, r1, c0], { [c3.id]: alpha, [r2.id]: alpha, [r1.id]: alpha, [`job:${c0.id * 10}`]: stamp([...H, skipRow]) }, { maxWalk: 1, cache: oldGreen });
  assert.equal(x.base, null, "bisection: the old cached pass at the green is read again");
  // A pass under this rule is kept, and the next tick reuses it without reading the log.
  c1 = run({ conclusion: "success", head_sha: sha("1") });
  c2 = run({ head_sha: sha("2") });
  const kept = {};
  const logs = { [c2.id]: alpha, [`job:${c1.id * 10}`]: stamp([...H, "| test/alpha.test.ts | 2 | 0 | 0 | 9 |"]) };
  x = await judge([c2, c1], logs, { cache: kept });
  assert.equal(x.base?.id, c1.id);
  const next = JSON.parse(JSON.stringify(kept));
  gh = refuse([c2, c1], logs, c1.id * 10);
  x = await judge([c2, c1], logs, { cache: next, gh });
  assert.equal(x.base?.id, c1.id, "the kept pass bounds it again");
  assert.ok(!read(gh, c1.id * 10), "without reading the log");
});

// #653: a WebKit window-test reporter lists a known-failing case that didn't run as a bullet, beside a clean row for its
// file where another case passed. The bullet, with either apostrophe and whatever its list's path, leaves alpha unproven in
// the walk and in bisection with the green as its fallback base, and a pass kept under the old rule is read again. A bullet
// for beta, or for another file's alpha, leaves the row's proof of alpha as it was; so do a clean row alone and a TAP `ok`.
const didntRun = (fileTest, { apos = "'", list = "test/webkit-known-failing.json" } = {}) => `- Listed but didn${apos}t run (renamed or gone), so take it off ${list}: ${fileTest} (#1)`;
const DIDNT_RUN = {
  clean: "| test/alpha.test.ts | 1 | 0 | 0 | 3 |",
  unproven: {
    "a ' bullet for alpha": [didntRun("test/alpha.test.ts:alpha")],
    "a ’ bullet for alpha": [didntRun("test/alpha.test.ts:alpha", { apos: "’" })],
    "a bullet for alpha naming another list": [didntRun("test/alpha.test.ts:alpha", { apos: "’", list: "e2e/known-failing.firefox.json" })],
  },
  proven: {
    "no bullet": [],
    "a bullet for beta": [didntRun("test/alpha.test.ts:beta")],
    "a bullet for another file's alpha": [didntRun("test/y.test.ts:alpha", { apos: "’" })],
  },
};
test("analyse: a reporter's bullet that alpha was listed but didn't run leaves its file's clean row no proof of alpha", async () => {
  const files = new Set(["test/alpha.test.ts", "src/alpha.ts", "docs/notes.md"]);
  const order = ["3", "2", "1", "0"].map(sha);
  const merges = [
    { sha: sha("3"), parent: sha("2"), subject: "Notes again (#32)", pr: 32, files: ["docs/notes.md"] },
    { sha: sha("2"), parent: sha("1"), subject: "Notes (#31)", pr: 31, files: ["docs/notes.md"] },
    { sha: sha("1"), parent: sha("0"), subject: "Alpha's test (#30)", pr: 30, files: ["test/alpha.test.ts"] },
  ];
  const s = src({ files: async () => files, read: async (_, p) => (p === "test/alpha.test.ts" ? `import { a } from "../src/alpha.ts";\n` : null), commits: async (base, head) => merges.slice(order.indexOf(head), order.indexOf(base)) });
  const alpha = TAP("alpha", "test/alpha.test.ts");
  const judge = async (runs, logs, { maxWalk = 8, cache = null } = {}) => (await analyse("o/r", verdicts(runs)[0], { a: fakeGitHub(runs, logs), src: s, maxWalk, cache })).results.find((x) => x.failure.test === "alpha");
  const stamp = (l) => l.map((x) => `2026-11-19T23:13:12.6Z ${x}`);
  const walk = async (log, cache) => {
    const c1 = run({ conclusion: "success", head_sha: sha("1") });
    const c2 = run({ head_sha: sha("2") });
    return [c1, await judge([c2, c1], { [c2.id]: alpha, [`job:${c1.id * 10}`]: stamp(log) }, { cache: cache?.(c1) })];
  };
  const bisection = async (log, cache) => {
    const c0 = run({ conclusion: "success", head_sha: sha("0") });
    const r1 = run({ head_sha: sha("1") }), r2 = run({ head_sha: sha("2") }), c3 = run({ head_sha: sha("3") });
    return [c0, await judge([c3, r2, r1, c0], { [c3.id]: alpha, [r2.id]: alpha, [r1.id]: alpha, [`job:${c0.id * 10}`]: stamp(log) }, { maxWalk: 1, cache: cache?.(c0) })];
  };
  const old = (green) => ({ passes: { [`${green.id * 10}/rule 4: test/alpha.test.ts :: alpha`]: true } });
  for (const [why, bullet] of Object.entries(DIDNT_RUN.unproven)) {
    for (const log of [[...CASE_PROOF.H, DIDNT_RUN.clean, ...bullet], [...bullet, ...CASE_PROOF.H, DIDNT_RUN.clean]]) {
      for (const [path, history] of [["walk", walk], ["bisection", bisection]]) {
        for (const [kept, cache] of [["", null], [", over a pass kept under rule 4", old]]) {
          const [, x] = await history(log, cache);
          assert.equal(x.base, null, `${path}: ${why}${kept}`);
          assert.deepEqual(culprits([x]), [], `${path}: ${why}${kept}`);
        }
      }
    }
  }
  for (const [why, log] of [...Object.entries(DIDNT_RUN.proven).map(([w, b]) => [`a clean row and ${w}`, [...CASE_PROOF.H, DIDNT_RUN.clean, ...b]]), ["a TAP ok", ["ok 1 - beta", "ok 2 - alpha"]]]) {
    let [base, x] = await walk(log);
    assert.equal(x.base?.id, base.id, `walk: ${why}`);
    assert.equal(x.blame?.pr, 31, `walk: ${why}`);
    [base, x] = await bisection(log);
    assert.equal(x.base?.id, base.id, `bisection: ${why}`);
    assert.equal(x.blame?.pr, 30, `bisection: ${why}`);
  }
});

// #636: a files-only bisect run (`auto-revert/bisect-<sha>-files-…`) judges only the jobs and files it ran (markPartial's
// `judged`): that says what it covered, not that a case in them passed. Read through readHistory and markPartial, as check
// reads it, it bounds alpha only where its log proves alpha passed, in the walk and in bisection with the green as its
// fallback base. Main, oldest first: c0 (green, which ran beta only), c1 (#30), c2 (#31), c3 (#32); the bisect run is at c1.
const CASE_PROOF = {
  H: ["| File | Passed | Failed | Skipped | Seconds |", "| --- | ---: | ---: | ---: | ---: |"],
  sibling: "##[error]webkit failed test/alpha.test.ts:beta, which test/webkit-known-failing.json doesn't list: boom",
};
CASE_PROOF.unproven = {
  "alpha omitted": ["ok 1 - beta"],
  "alpha skipped (TAP # SKIP)": ["ok 1 - beta", "ok 2 - alpha # SKIP"],
  "a 1|0|1 row": [...CASE_PROOF.H, "| test/alpha.test.ts | 1 | 0 | 1 | 12 |"],
  "a 0|0|1 row": [...CASE_PROOF.H, "| test/alpha.test.ts | 0 | 0 | 1 | 12 |"],
  "an empty log": [],
  "a sibling's failure alone": [CASE_PROOF.sibling],
  "a sibling's failure beside a row with a blank Skipped count": [CASE_PROOF.sibling, ...CASE_PROOF.H, "| test/alpha.test.ts | 1 | 0 |  | 12 |"],
};
CASE_PROOF.proven = { "a TAP pass of alpha": ["ok 1 - beta", "ok 2 - alpha"], "a clean row": [...CASE_PROOF.H, "| test/alpha.test.ts | 1 | 0 | 0 | 12 |"] };
test("analyse: a files-only bisect run read through readHistory and markPartial bounds alpha only where its log proves alpha passed", async () => {
  const files = new Set(["test/alpha.test.ts", "src/alpha.ts", "docs/notes.md"]);
  const order = ["3", "2", "1", "0"].map(sha);
  const pos = new Map(order.map((x, i) => [x, order.length - i]));
  const merges = [
    { sha: sha("3"), parent: sha("2"), subject: "Notes again (#32)", pr: 32, files: ["docs/notes.md"] },
    { sha: sha("2"), parent: sha("1"), subject: "Notes (#31)", pr: 31, files: ["docs/notes.md"] },
    { sha: sha("1"), parent: sha("0"), subject: "Alpha's test (#30)", pr: 30, files: ["test/alpha.test.ts"] },
  ];
  const s = src({ files: async () => files, read: async (_, p) => (p === "test/alpha.test.ts" ? `import { a } from "../src/alpha.ts";\n` : null), commits: async (base, head) => merges.slice(order.indexOf(head), order.indexOf(base)) });
  const alpha = TAP("alpha", "test/alpha.test.ts");
  const stamp = (l) => l.map((x) => `2026-11-19T23:13:12.6Z ${x}`);
  const bisectAt = (c) => run({ event: "workflow_dispatch", head_branch: bisectBranch(sha(c), { input: "tests", files: ["test/alpha.test.ts"] }).ref, head_sha: sha(c), conclusion: "success" });
  const judge = async (push, bisect, logs, maxWalk) => {
    const gh = fakeGitHub(push, logs, { dispatched: [bisect] });
    const runs = await readHistory("o/r", (p) => gh.get(p), { workflows: ["ci"], bisectRuns: ["ci"], now: NOW });
    assert.ok(runs.some((r) => r.id === bisect.id && r.bisect), "readHistory reads the bisect run");
    const [v] = verdicts(await markPartial("o/r", runs, gh, pos), pos);
    assert.deepEqual([...(runs.find((r) => r.id === bisect.id).judgedFiles ?? [])], ["test/alpha.test.ts"]);
    return (await analyse("o/r", v, { a: gh, src: s, maxWalk })).results.find((x) => x.failure.test === "alpha");
  };
  const walk = (log) => {
    const c0 = run({ conclusion: "success", head_sha: sha("0") });
    const b1 = bisectAt("1");
    const c2 = run({ head_sha: sha("2") });
    return [[c2, c0], b1, { [c2.id]: alpha, [`job:${c0.id * 10}`]: stamp(["ok 1 - beta"]), [`job:${b1.id * 10}`]: stamp(log) }, 8];
  };
  const bisection = (log) => {
    const c0 = run({ conclusion: "success", head_sha: sha("0") });
    const b1 = bisectAt("1");
    const c2 = run({ head_sha: sha("2") });
    const c3 = run({ head_sha: sha("3") });
    return [[c3, c2, c0], b1, { [c3.id]: alpha, [c2.id]: alpha, [`job:${c0.id * 10}`]: stamp(["ok 1 - beta"]), [`job:${b1.id * 10}`]: stamp(log) }, 1];
  };
  for (const [why, log] of Object.entries(CASE_PROOF.unproven)) {
    let x = await judge(...walk(log));
    assert.equal(x.base, null, `walk: ${why}`);
    assert.deepEqual(culprits([x]), [], `walk: ${why}`);
    x = await judge(...bisection(log));
    assert.equal(x.base, null, `bisection: ${why}`);
    assert.deepEqual(culprits([x]), [], `bisection: ${why}`);
  }
  for (const [why, log] of Object.entries(CASE_PROOF.proven)) {
    let args = walk(log);
    let x = await judge(...args);
    assert.equal(x.base?.id, args[1].id, `walk: ${why}`);
    assert.equal(x.blame?.pr, 31, `walk: ${why}`);
    args = bisection(log);
    x = await judge(...args);
    assert.equal(x.base?.id, args[1].id, `bisection: ${why}`);
    assert.equal(x.blame?.pr, 31, `bisection: ${why}`);
  }
});

// #636's review: a verify run at the red commit that passed says the failure is a flake only where it ran that case and its
// log proves it passed, the same proof a run that bounds a range needs (ranThere), with verifyInput's runs of some jobs too.
test("analyse: a passed verify run at the same commit makes alpha a flake only where its log proves alpha passed", async () => {
  const files = new Set(["test/alpha.test.ts", "src/alpha.ts"]);
  const s = src({ files: async () => files, read: async (_, p) => (p === "test/alpha.test.ts" ? `import { a } from "../src/alpha.ts";\n` : null) });
  const stamp = (l) => l.map((x) => `2026-11-19T23:13:12.6Z ${x}`);
  for (const cfg of [{}, { verifyInput: { ci: { input: "jobs" } } }]) {
    const judge = async (log) => {
      const g = run({ conclusion: "success", head_sha: sha("g") });
      const red = run({ head_sha: sha("n") });
      const vr = run({ event: "workflow_dispatch", head_branch: verifyBranch(sha("n")), head_sha: sha("n"), conclusion: "success" });
      const gh = fakeGitHub([red, g], { [red.id]: TAP("alpha", "test/alpha.test.ts"), [`job:${vr.id * 10}`]: stamp(log) }, { dispatched: [vr] });
      const r = await analyse("o/r", verdicts([red, g])[0], { a: gh, src: s, cfg });
      return r.results.find((x) => x.failure.test === "alpha");
    };
    const mode = cfg.verifyInput ? "verifyInput" : "whole";
    for (const [why, log] of Object.entries(CASE_PROOF.unproven)) {
      const x = await judge(log);
      assert.deepEqual([x.flake, x.passedVerify, x.confirmed], [false, false, false], `${mode}: ${why}`);
      assert.equal(reproducedNow({ failures: [x] })?.action, "wait", `${mode}: ${why}`);
    }
    for (const [why, log] of Object.entries(CASE_PROOF.proven)) {
      const x = await judge(log);
      assert.deepEqual([x.flake, x.passedVerify], [true, true], `${mode}: ${why}`);
    }
  }
});

// A tick through main() and the real transport of a file-selected bisection: green c0 (ran beta only), a bisect run at c1
// (#30, notes) that ran only test/alpha.test.ts with `row` as its log (a row, or the log's lines), then reds at c2 (#31,
// alpha's source) and c3. `seed`: the cache it starts from.
const fileSelectedTick = async (row, seed = null) => {
  const merges = [
    { sha: sha("3"), parent: sha("2"), subject: "Notes (#32)", pr: 32, files: ["docs/notes.md"] },
    { sha: sha("2"), parent: sha("1"), subject: "Alpha's source (#31)", pr: 31, files: ["src/alpha.ts"] },
    { sha: sha("1"), parent: sha("0"), subject: "Notes (#30)", pr: 30, files: ["docs/notes.md"] },
  ];
  const order = merges.map((c) => c.sha).concat(sha("0"));
  const files = new Set(["test/alpha.test.ts", "src/alpha.ts", "docs/notes.md"]);
  const source = async () => src({
    files: async () => files,
    read: async (_, p) => (p === "test/alpha.test.ts" ? `import { a } from "../src/alpha.ts";\n` : null),
    commits: async (base, head) => merges.slice(order.indexOf(head), order.indexOf(base)),
    order: async () => new Map(order.map((x, i) => [x, order.length - i])),
  });
  let id = 7000;
  const runAt = (c, minutes, conclusion, over = {}) => {
    const i = id++;
    return { id: i, node_id: `WR_${i}`, run_number: i, workflow_id: 1, name: "ci", path: ".github/workflows/ci.yml", event: "push", head_branch: "main", status: "completed", conclusion, run_attempt: 1, head_sha: sha(c), created_at: at(minutes), run_started_at: at(minutes), updated_at: at(minutes - 20), html_url: `https://x/run/${i}`, ...over };
  };
  const g = runAt("0", 200, "success");
  const c2 = runAt("2", 150, "failure");
  const c3 = runAt("3", 120, "failure");
  const b1 = runAt("1", 90, "success", { event: "workflow_dispatch", head_branch: bisectBranch(sha("1"), { input: "tests", files: ["test/alpha.test.ts"] }).ref });
  const jobs = {}, logs = {};
  for (const [r, ok, log] of [[g, true, ["ok 1 - beta"]], [c2, false, TAP("alpha", "test/alpha.test.ts")], [c3, false, TAP("alpha", "test/alpha.test.ts")], [b1, true, Array.isArray(row) ? row : [...CASE_PROOF.H, row]]]) {
    jobs[r.id] = [{ id: r.id * 10, name: "npm test (ubuntu-latest, 1/1)", status: "completed", conclusion: ok ? "success" : "failure", runner_id: 1, started_at: r.run_started_at, completed_at: r.updated_at, steps: [{ name: "Set up job", number: 1, conclusion: "success" }, { name: "npm test", number: 2, conclusion: ok ? "success" : "failure" }] }];
    logs[r.id * 10] = log;
  }
  const w = tickWorld({ repo: "o/r", ci: [b1, c3, c2, g], jobs, logs });
  const dir = mkdtempSync(join(tmpdir(), "tick-"));
  CONFIG.repos["o/r"] = { workflows: ["ci"], bisectRuns: ["ci"], filesInput: "tests", filesOnly: ["ci"], minRedMinutes: 0, rerun: false };
  try {
    if (seed) writeFileSync(join(dir, "c.json"), JSON.stringify(seed));
    const t = await tickOf(w, join(dir, "c.json"), { source });
    return { w, t, cache: JSON.parse(readFileSync(join(dir, "c.json"), "utf8")), reported: w.writes.filter(([m, p]) => m === "POST" && /^\/issues(\/\d+\/comments)?$/.test(p)).map(([, p, title]) => title ?? p) };
  } finally {
    delete CONFIG.repos["o/r"];
    rmSync(dir, { recursive: true, force: true });
  }
};

// #636's review, end to end: a file-selected bisection whose row (1|0|1) may be alpha's skip, then two reds, opened an issue
// on #31 and commented on it. Through main() and the real transport, #31 is never named: the red, over two hours old, gets the
// issue of unknown cause (#1086). A clean row still reports #31.
const NAMELESS = [unknownTitle("ci")];
test("main: a file-selected bisect run's 1|0|1 row before two reds reports no culprit; a clean row reports #31", async () => {
  const tick = fileSelectedTick;
  const skipped = await tick("| test/alpha.test.ts | 1 | 0 | 1 | 12 |");
  assert.deepEqual(skipped.reported, NAMELESS, skipped.t.lines.join("\n"));
  assert.ok(skipped.t.lines.some((l) => /no culprit to report/.test(l)), skipped.t.lines.join("\n"));
  const clean = await tick("| test/alpha.test.ts | 1 | 0 | 0 | 12 |");
  assert.deepEqual(clean.reported, ["Main red: #31 broke main's ci", "/issues/31/comments"], clean.t.lines.join("\n"));
  // #648: under a header whose columns come in another order, with a blank last one, Seconds was read as Passed by position,
  // and a skip-only row (`| 9 | 0 | 0 | 1 |`) reported #31. Read by the header's names, it proves nothing, nor does a pass
  // kept under the old rule. A clean row under the header, by name, and a TAP `ok` still report #31.
  const reordered = ["| File | Seconds | Passed | Failed |  |", "| test/alpha.test.ts | 9 | 0 | 0 | 1 |"];
  const blind = await tick(reordered);
  assert.deepEqual(blind.reported, NAMELESS, blind.t.lines.join("\n"));
  const oldRule = Object.fromEntries(Object.entries(clean.cache.passes).map(([k, v]) => [k.replace(/\/rule \d+: /, "/rule 3: "), v]));
  assert.ok(Object.values(oldRule).some(Boolean), "the clean row's pass was kept");
  const stale = await tick(reordered, { passes: oldRule });
  assert.deepEqual(stale.reported, NAMELESS, `a pass kept under rule 3 is read again\n${stale.t.lines.join("\n")}`);
  for (const [why, log] of [["a clean row by its header's names", ["| File | Seconds | Passed | Failed | Skipped |  |", "| test/alpha.test.ts | 9 | 1 | 0 | 0 | 0 |"]], ["a TAP ok", CASE_PROOF.proven["a TAP pass of alpha"]]]) {
    const ok = await tick(log);
    assert.deepEqual(ok.reported, ["Main red: #31 broke main's ci", "/issues/31/comments"], `${why}\n${ok.t.lines.join("\n")}`);
  }
});

// #653, end to end: the bisect run's log has a clean row for alpha's file (beta passed) and the reporter's bullet that alpha
// was listed but didn't run. Through main(), #31 is never named, nor over a pass of that log kept under rule 4. A bullet for
// beta or for another file's alpha, a clean row alone and a TAP `ok` still report #31.
test("main: a bisect run's clean row beside a bullet that alpha didn't run reports no culprit; a sibling's bullet still reports #31", async () => {
  const tick = fileSelectedTick;
  const clean = await tick(DIDNT_RUN.clean);
  assert.deepEqual(clean.reported, ["Main red: #31 broke main's ci", "/issues/31/comments"], clean.t.lines.join("\n"));
  const rule4 = Object.fromEntries(Object.entries(clean.cache.passes).map(([k, v]) => [k.replace(/\/rule \d+: /, "/rule 4: "), v]));
  assert.ok(Object.values(rule4).some(Boolean), "the clean row's pass was kept");
  for (const [why, bullet] of Object.entries(DIDNT_RUN.unproven)) {
    const log = [...CASE_PROOF.H, DIDNT_RUN.clean, ...bullet];
    for (const [kept, seed] of [["", null], [", over a pass kept under rule 4", { passes: rule4 }]]) {
      const x = await tick(log, seed);
      assert.deepEqual(x.reported, NAMELESS, `${why}${kept}\n${x.t.lines.join("\n")}`);
      assert.ok(x.t.lines.some((l) => /no culprit to report/.test(l)), `${why}${kept}\n${x.t.lines.join("\n")}`);
    }
  }
  for (const [why, log] of [...Object.entries(DIDNT_RUN.proven).map(([w, b]) => [`a clean row and ${w}`, [...CASE_PROOF.H, DIDNT_RUN.clean, ...b]]), ["a TAP ok", CASE_PROOF.proven["a TAP pass of alpha"]]]) {
    const ok = await tick(log);
    assert.deepEqual(ok.reported, ["Main red: #31 broke main's ci", "/issues/31/comments"], `${why}\n${ok.t.lines.join("\n")}`);
  }
});

test("analyse: a list judge's red (Tandem's WebKit burst) is a failure per case, each traced to the merge that began it", async () => {
  const judged = (cs) => cs.map(([c, why]) => `2026-11-25T10:33:20.1Z ##[error]webkit failed test/x.test.ts:${c}, which test/webkit-known-failing.json doesn't list: ${why}`);
  const p = await parseLog([...judged([["x works", "Expected values to be strictly equal"]]), "##[error]webkit failed test/x.test.ts, which test/webkit-known-failing.json doesn't list: 2 subtests failed", "##[error]Process completed with exit code 1."]);
  assert.deepEqual(p.tests.map((t) => [t.name, t.location]), [["x works", "test/x.test.ts"], ["test/x.test.ts", "test/x.test.ts"]], "a case, and a file listed whole");
  const g = run({ conclusion: "success", head_sha: sha("g") });
  const b = run({ head_sha: sha("b") });
  const n = run({ head_sha: sha("n") });
  // The burst stayed red from b on one case; n's run fails a new one as well. Keyed by the judge's step, both were one failure.
  // b's judge row says the file's other case passed there (#636: its failure of x works alone proves nothing of readme).
  const logs = { [b.id]: [...judged([["x works", "Expected values to be strictly equal"]]), "2026-11-25T10:33:21.1Z | test/x.test.ts | 1 | 1 | 0 | 9 |"], [n.id]: judged([["x works", "Expected values to be strictly equal"], ["readme", "see README.md"]]) };
  const reads = async (_, p) => (p === "test/x.test.ts" ? `${SRC[p]}readFileSync("README.md");\n` : SRC[p] ?? null);
  const passed = { [`job:${g.id * 10}`]: ["2026-11-25T10:20:20.1Z | test/x.test.ts | 2 | 0 | 0 | 9 |"] };
  const r = await analyse("o/r", verdicts([n, b, g])[0], { a: fakeGitHub([n, b, g], { ...logs, ...passed }), src: src({ read: reads }) });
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
// steps, annotations } as GraphQL names them (annotations null: a field GraphQL answered with an error). Any REST read throws,
// so a test sees none was made.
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
        return { nodes: v.ids.map((id) => all.find((c) => c.id === id)).map((c) => c && { id: c.id, steps: { nodes: c.steps ?? [] }, ...(v.notes ? { annotations: c.annotations === null ? null : { nodes: c.annotations ?? [] } } : {}) }) };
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

test("jobs: a finished red job's annotations read with GraphQL are never read again over REST, in that tick or a later one", async () => {
  const red = run({ node_id: "WFR_7" });
  const tick = (cache, annotations = [{ annotationLevel: "FAILURE", title: "infra", message: "the runner lost its connection" }]) => {
    Object.defineProperty(cache, "live", { value: new Map() });
    const a = fakeChecks({ WFR_7: [graphCheck(7, { name: "build", conclusion: "FAILURE", steps: [{ name: "Build", number: 3, status: "COMPLETED", conclusion: "FAILURE" }], annotations })] });
    a.lines = async function* () { yield "2026-12-04T10:00:00Z ##[error]Process completed with exit code 1."; };
    return a;
  };
  const cache = {};
  const a = tick(cache);
  await prefetchJobs(a, cache, [red]);
  const got = await runFailures("o/r", red, { a, files: new Set(), cache });
  assert.match(got.infra ?? got.dropped?.join(" ") ?? "", /the runner lost its connection/, "judged from the annotations its jobs were read with");
  assert.deepEqual(a.calls, ["jobs 1", "detail 1 with notes"], "no REST annotations read in the tick that read its jobs");
  const kept = JSON.parse(JSON.stringify(cache));
  const b = tick(kept);
  assert.match((await runFailures("o/r", red, { a: b, files: new Set(), cache: kept })).infra ?? "", /the runner lost its connection/);
  assert.deepEqual(b.calls, [], "a later tick reads nothing: its jobs and annotations are kept");
  // A field GraphQL answered with an error (annotations: null) is unread, never "no annotations": REST is asked.
  const c = tick({}, null);
  const unread = await runFailures("o/r", red, { a: c, files: new Set(), cache: null });
  assert.ok(c.calls.includes("REST /repos/o/r/check-runs/7/annotations?per_page=100"), c.calls.join(", "));
  assert.match(unread.infra ?? unread.dropped?.join(" ") ?? "", /annotations unreadable/);
});

test("jobs: GraphQL's quota refusal as gh gives it (HTTP 403, \"already exceeded\") stops the tick; no run's jobs are read by REST instead", async () => {
  // 2026-12-09 13:46Z: a consuming app's judging run took this for a token that can't read Checks and read 222 runs' jobs by
  // REST, 652 calls in one tick, while the installation's quota ran dry.
  const refusal = new Error("QUERY /graphql: gh: API rate limit already exceeded for site ID installation.");
  assert.ok(isRateLimit(refusal));
  const red = run({ node_id: "WFR_8" });
  const calls = [];
  const a = { query: async () => (calls.push("graphql"), Promise.reject(refusal)), get: async (p) => (calls.push(`REST ${p}`), { jobs: [] }) };
  await assert.rejects(prefetchJobs(a, {}, [red]), (e) => isRateLimit(e));
  await assert.rejects(runJobs(a, {}, "o/r", red), (e) => isRateLimit(e));
  assert.ok(!calls.some((c) => c.startsWith("REST")), calls.join(", "));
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
  const c = { pr: two.pr, sha: two.sha, confirmed: true, failures: [{ failure: {}, prs: 8, blame: two, confirmed: true }] };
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
  const native = (r, conclusion) => ({ jobs: [{ id: r.id * 10, name: "native", status: "completed", conclusion, runner_id: 1, steps: [{ name: "The window covers nothing", conclusion }] }] });
  gh.get = async (p) => (p.includes(`/runs/${n.id}/jobs?`) ? native(n, "failure") : p.includes(`/runs/${g.id}/jobs?`) ? native(g, "success") : jobsGet(p));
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
    const unit = (r, conclusion) => [{ id: r.id * 10, name: "Unit tests (iPhone Duo)", status: "completed", conclusion, runner_id: 1, steps: [{ name: "Unit tests", conclusion }] }];
    const jobsOf = { [b.id]: unit(b, "failure"), [g.id]: unit(g, "success") };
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
    const build = (r, conclusion) => [{ id: r.id * 10, name: "stage / build-and-sign", status: "completed", conclusion, runner_id: 1, steps: [{ name: "Build the Mac engine on an exact cache miss", conclusion }] }];
    const jobsOf = { [b.id]: build(b, "failure"), [n.id]: build(n, "failure"), [g.id]: build(g, "success") };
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
  assert.equal(decide(c, { minutes: 30, minRedMinutes: 0, namedOnly: true }).action, "report", "named alone among three pull requests: reported, not a suspect issue");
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
    jobsOf[g.id] = [job(g, 1, "npm test (ubuntu-latest, 2/24)", "npm test, one shard of the files", "success"), job(g, 2, "npm test (windows-latest, 1/1)", "npm test, one shard of the files", "success"), job(g, 3, "test (windows-latest)", "Every test job of this system passed", "success")];
    const logs = Object.fromEntries([[g.id * 10 + 1, [`ok 1 - ${name}`]], [g.id * 10 + 2, [`ok 1 - ${name}`]], ...[b, n].flatMap((r) => [[r.id * 10 + 1, TAP(name, "test/open-draft.test.ts")], [r.id * 10 + 2, TAP(name, "test/open-draft.test.ts")], [r.id * 10 + 3, gate], [r.id * 10 + 4, ["2026-12-02T06:58:11.1Z ##[error]compose journey: the reply box never drew"]], [r.id * 10 + 5, ["2026-12-02T06:50:11.1Z ##[error]the engine's build failed: a type error"]]])]);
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

test("guards: a fix or revert that landed since, or a fix that is open, holds the report; an unconfirmed culprit waits", () => {
  const c = { pr: 11, sha: sha("b"), subject: "Breaks y (#11)", confirmed: true };
  assert.equal(decide(c, { minutes: 0, minRedMinutes: 0 }).action, "report");
  assert.match(decide(c, { later: [{ sha: sha("f"), subject: "Fix y (main red since #11) (#21)" }], minutes: 0, minRedMinutes: 0 }).reason, /names #11/);
  assert.equal(fixLanded([{ sha: sha("f"), subject: "Fix z (#110)" }], 11), undefined);
  assert.match(decide(c, { openPrs: [{ number: 9, title: "anything", head: { ref: "revert-11-breaks" } }], minutes: 0, minRedMinutes: 0 }).reason, /#9/);
  assert.equal(fixPrOpen([{ number: 3, title: "Fix", body: `after ${sha("b").slice(0, 7)}`, head: { ref: "f" } }], { number: 11 }, sha("b")).number, 3);
  assert.equal(decide({ ...c, confirmed: false }, { minutes: 90, minRedMinutes: 0 }).action, "wait");
  // revertOnlyNamed: one picked from several pull requests in its range gets an issue; one named alone is reverted.
  const several = { ...c, failures: [{ prs: 4, failure: {}, confirmed: true }] };
  assert.equal(decide(several, { minutes: 0, minRedMinutes: 0, namedOnly: true }).action, "issue");
  assert.match(decide(several, { minutes: 0, minRedMinutes: 0, namedOnly: true }).reason, /picked from 4 pull requests/);
  assert.equal(decide({ ...c, failures: [{ prs: 1, failure: {}, confirmed: true }] }, { minutes: 0, minRedMinutes: 0, namedOnly: true }).action, "report");
  assert.equal(decide(several, { minutes: 0, minRedMinutes: 0 }).action, "report", "off by default");
  // Named alone by the failure (Tandem, #5789, 2026-11-25): it names a file only this pull request in the range changed, so
  // it's reverted, the job that only adds the others up riding along; a file two changed, or one a reference away, isn't.
  const names = (distance, ties = [{ pr: 11 }], confirmed = true) => ({ prs: 2, failure: {}, confirmed, blame: { pr: 11, distance, ties } });
  assert.equal(decide({ ...c, failures: [names(0), names(1)] }, { minutes: 0, minRedMinutes: 0, namedOnly: true }).action, "report");
  assert.equal(decide({ ...c, failures: [names(1)] }, { minutes: 0, minRedMinutes: 0, namedOnly: true }).action, "issue", "a reference away is a pick among several");
  assert.equal(decide({ ...c, failures: [names(0, [{ pr: 11 }, { pr: 12 }])] }, { minutes: 0, minRedMinutes: 0, namedOnly: true }).action, "issue", "two changed a file it names");
  assert.equal(decide({ ...c, failures: [names(0, undefined, false), names(1)] }, { minutes: 0, minRedMinutes: 0, namedOnly: true }).action, "issue", "a failure that failed once names no one alone");
  assert.match(decide(c, { minutes: 59, minRedMinutes: 60 }).reason, /under 60m/);
});

// Fix forward, no rollbacks (a consuming app's ruling, 2026-12-04): a confirmed culprit gets a report, never a revert.
test("check: a confirmed culprit gets one fixes-main issue, assigned to its author, and a comment on it; never a revert; a dry run changes nothing", async () => {
  const g = run({ conclusion: "success", head_sha: sha("g") });
  const b = run({ head_sha: sha("b"), updated_at: at(35) });
  const n = run({ head_sha: sha("n"), updated_at: at(2) });
  const logs = { [b.id]: TAP("x works", "test/x.test.ts"), [n.id]: TAP("x works", "test/x.test.ts") };
  const cfg = { workflows: ["ci"], minRedMinutes: 0 };
  const dry = fakeGitHub([n, b, g], logs);
  const lines = [];
  await check("o/r", cfg, { a: dry, now: NOW, apply: false, log: (l) => lines.push(l), source: async () => src() });
  assert.ok(lines.some((l) => /culprit #11 "Breaks y \(#11\)": report$/.test(l)) && lines.some((l) => /would report #11: the issue "Main red: #11 broke main's ci" and a comment on it/.test(l)), lines.join("\n"));
  assert.ok(!lines.some((l) => /rerun/.test(l)), "a culprit confirmed by two red runs in a row needs no rerun");
  assert.equal(dry.calls.filter((c) => !["get", "lines", "query"].includes(c[0])).length, 0);
  // Live: the issue, assigned to #11's author, then the comment on #11 linking it. No revert, no branch, no dispatch.
  const live = (issues = [], refuse = false, comments = []) => {
    const gh = fakeGitHub([n, b, g], logs, { issues, comments });
    const get = gh.get;
    gh.get = async (p) => (/\/pulls\/11$/.test(p) ? { number: 11, user: { login: "dev1" }, labels: [{ name: "lane:window" }, { name: "bug" }] } : get(p));
    gh.post = async (p, body) => {
      gh.calls.push(["post", p, body]);
      if (refuse && p === "/repos/o/r/issues" && body.assignees) throw new Error("POST /repos/o/r/issues: gh: Validation Failed (HTTP 422)");
      return p === "/repos/o/r/issues" ? { number: 500, html_url: "https://x/issues/500" } : {};
    };
    return gh;
  };
  const gh = live();
  await check("o/r", cfg, { a: gh, now: NOW, apply: true, log() {}, source: async () => src() });
  const w = writes(gh);
  assert.deepEqual(w.map((c) => `${c[0]} ${c[1]}`), ["post /repos/o/r/issues", "post /repos/o/r/issues/11/comments"], JSON.stringify(w));
  const [issue, comment] = w.map((c) => c[2]);
  assert.deepEqual([issue.title, issue.labels, issue.assignees], ["Main red: #11 broke main's ci", ["fixes-main", "lane:window"], ["dev1"]]);
  for (const body of [issue.body, comment.body]) {
    assert.ok(body.includes("- `x works` in `test/x.test.ts`, job `npm test (ubuntu-latest)`: failed in 2 main runs. #11 changed src/y.ts") && body.includes("fix it forward") && body.endsWith(`${REPORT_MARKER}.`), body);
  }
  assert.ok(comment.body.includes("Tracked in https://x/issues/500"), comment.body);
  // An open report for #11, whatever workflow it named, is never repeated for what it lists.
  const open = [{ number: 500, html_url: "https://x/issues/500", title: "Main red: #11 broke main's soaks", body: issue.body }];
  const again = live(open, false, [{ body: `Tracked in https://x/issues/500.\n\n${REPORT_MARKER}.` }]);
  await check("o/r", cfg, { a: again, now: NOW, apply: true, log() {}, source: async () => src() });
  assert.deepEqual(writes(again), []);
  // #640: one whose comment never landed gets the comment alone.
  const uncommented = live(open);
  await check("o/r", cfg, { a: uncommented, now: NOW, apply: true, log() {}, source: async () => src() });
  assert.deepEqual(writes(uncommented).map((c) => c[1]), ["/repos/o/r/issues/11/comments"]);
  assert.ok(writes(uncommented)[0][2].body.includes("Tracked in https://x/issues/500"));
  // Its author can't be assigned (HTTP 422): the issue still goes to its lane, unassigned.
  const lane = live([], true);
  await check("o/r", cfg, { a: lane, now: NOW, apply: true, log() {}, source: async () => src() });
  const made = writes(lane).filter((c) => c[1] === "/repos/o/r/issues").at(-1)[2];
  assert.deepEqual([made.labels, made.assignees], [["fixes-main", "lane:window"], undefined]);
});

test("report: bot authors and the installation-token assignment refusal leave the issue unassigned; other 403s throw", async () => {
  const r = { name: "ci", html_url: "https://x/run/9" };
  const fail = { failure: { key: "k", test: "t", file: "test/t.test.ts", job: "test" }, first: { id: 1, head_sha: sha("f"), html_url: "https://x/run/1" }, base: { id: 0, head_sha: sha("e"), html_url: "https://x/run/0" }, prs: 1, runs: 2, confirmed: true, blame: { how: "changed test/t.test.ts" } };
  const refusal = "Assigning agents is not supported with GitHub App installation tokens. Use a user token (personal access token or OAuth token) instead. (HTTP 403)";
  const runReport = async (type, error) => {
    const calls = [];
    const a = {
      get: async (p) => (/\/pulls\/7$/.test(p) ? { user: { login: "dev1", type }, labels: [{ name: "lane:window" }] } : []),
      post: async (p, body) => {
        calls.push([p, body]);
        if (p === "/repos/o/r/issues" && body.assignees && error) throw new Error(error);
        return { html_url: "https://x/issues/8" };
      },
    };
    const result = report("o/r", { pr: 7, sha: sha("7"), failures: [fail] }, { run: r, minutes: 30, apply: true, a, log() {} });
    return { calls, result };
  };
  for (const [type, error, attempts] of [["Bot", null, 1], ["User", refusal, 2]]) {
    const { calls, result } = await runReport(type, error);
    await result;
    const issues = calls.filter(([p]) => p === "/repos/o/r/issues");
    assert.equal(issues.length, attempts);
    assert.deepEqual(issues.at(-1)[1].labels, ["fixes-main", "lane:window"]);
    assert.equal(issues.at(-1)[1].assignees, undefined);
    if (attempts === 2) assert.deepEqual(issues[0][1].assignees, ["dev1"]);
    assert.equal(calls.at(-1)[0], "/repos/o/r/issues/7/comments");
  }
  for (const error of ["API rate limit exceeded (HTTP 403)", "Resource not accessible by integration (HTTP 403)"]) {
    const { calls, result } = await runReport("User", error);
    await assert.rejects(result, (e) => e.message === error);
    assert.deepEqual(calls.map(([p]) => p), ["/repos/o/r/issues"]);
  }
});

// A red's failures nearly always share one range: it's said once, the reproduced failures go first, each names its file and
// job, and a file that failed whole (its own Windows path as its test) reads as that file.
test("reportLines: one range said once, reproduced first, each with its file and job, at most 20", () => {
  const first = { id: 2, head_sha: "f".repeat(40), html_url: "https://x/run/2" };
  const base = { id: 1, head_sha: "e".repeat(40), html_url: "https://x/run/1" };
  const at = (test, extra = {}) => ({ failure: { test, file: "test/a.test.ts", job: "npm test (window 3)" }, first, base, prs: 17, runs: 1, confirmed: false, blame: { how: "changed src/a.ts, 2 references from the failure" }, ...extra });
  const lines = reportLines({ pr: 7, failures: [at("once"), at("test\\\\a.test.ts", { failure: { test: "test\\\\a.test.ts", file: "test/a.test.ts", jobs: ["npm test (windows 1)"] } }), at("twice", { runs: 2, confirmed: true })] });
  assert.deepEqual(lines, [
    "",
    "First failed at [fffffffff](https://x/run/2), after passing at [eeeeeeeee](https://x/run/1). Of the 17 pull requests between, these failures point to #7:",
    "",
    "- `twice` in `test/a.test.ts`, job `npm test (window 3)`: failed in 2 main runs. #7 changed src/a.ts, 2 references from the failure.",
    "- `once` in `test/a.test.ts`, job `npm test (window 3)`: failed once so far. #7 changed src/a.ts, 2 references from the failure.",
    "- `test/a.test.ts` as a whole, job `npm test (windows 1)`: failed once so far. #7 changed src/a.ts, 2 references from the failure.",
  ]);
  const many = reportLines({ pr: 7, failures: Array.from({ length: 23 }, (_, i) => at(`t${i}`)) });
  assert.equal(many.filter((l) => l.startsWith("- ")).length, 20);
  assert.equal(many.at(-1), "And 3 more, in the runs above.");
});

// A report costs its lane time, so it names only what it earned (the lead's ruling for a consuming app, 2026-12-05).
test("earnedOf: a report names reproduced failures and the one its cause check found; a flake goes to the flake issue, a one-off nowhere", () => {
  const f = (key, over = {}) => ({ failure: { key }, confirmed: false, flake: false, ...over });
  const { earned, flaky, once } = earnedOf([f("twice", { confirmed: true }), f("caused"), f("flaky", { flake: true }), f("once")], "caused");
  assert.deepEqual(earned.map((x) => [x.failure.key, Boolean(x.caused)]), [["twice", false], ["caused", true]]);
  assert.deepEqual([flaky.map((x) => x.failure.key), once.map((x) => x.failure.key)], [["flaky"], ["once"]]);
  assert.deepEqual(earnedOf([f("once")]).earned, []);
});

// #12227 was blamed for Tandem window tests through files their helpers named in comments, and through a helper where it
// had reworded one comment (2026-12-05): neither is a change reaching the test through code.
test("a blame needs a code link: a comment-only change is set aside, and a window test reaches the code it runs last", async () => {
  const files = new Set(["test/w-window.test.ts", "test/helpers/h.ts", "src/app/a.ts", "src/app/b.ts", "docs/d.md"]);
  const SRCS = { "test/w-window.test.ts": `import { h } from "./helpers/h.ts";\n// the window's look: docs/d.md\n`, "test/helpers/h.ts": `export const h = 1;\n` };
  const read = async (p) => SRCS[p] ?? null;
  const commits = [
    { sha: sha("4"), parent: sha("3"), subject: "App (#4)", pr: 4, files: ["src/app/a.ts"] },
    { sha: sha("3"), parent: sha("2"), subject: "Docs (#3)", pr: 3, files: ["docs/d.md"] },
    { sha: sha("2"), parent: sha("1"), subject: "Helper comment (#2)", pr: 2, files: ["test/helpers/h.ts"] },
  ];
  const diffs = { [`${sha("2")}:test/helpers/h.ts`]: "-// The old words\n+// The new words" };
  const src = { diff: async (s, p) => diffs[`${s}:${p}`] ?? "-a\n+b" };
  const exercises = [{ tests: "-window\\.test\\.ts$", dirs: ["src/app"] }];
  const dist = await distances(["test/w-window.test.ts"], { read, files, exercises });
  assert.equal(dist.get("docs/d.md"), undefined, "a comment names it, nothing reads it");
  assert.equal(culprit(commits, dist).pr, 2, "the helper it imports is closer than the app it runs");
  const b = await codeBlame(commits, (cs) => culprit(cs, dist), src);
  assert.deepEqual([b.pr, b.how], [4, "changed src/app/a.ts, in src/app/, which the failing test runs"], "#2 only reworded a comment");
  const plain = await distances(["test/w-window.test.ts"], { read, files });
  assert.equal(await codeBlame(commits, (cs) => culprit(cs, plain), src), null, "without exercises, nothing it reaches changed in code");
  diffs[`${sha("2")}:test/helpers/h.ts`] = "-export const h = 1; // one\n+export const h = 2; // one";
  assert.equal((await codeBlame(commits, (cs) => culprit(cs, dist), src)).pr, 2, "a code change in it keeps the blame");
  assert.ok(commentOnly("-  /** Old. */\n+  /** New. */\n-x(); // a\n+x(); // b\n+\n") && !commentOnly("-x(1);\n+x(2);"));
  assert.ok(!commentOnly("-unlock();\n-write();\n+write();\n+unlock();"), "moving a statement is a change");
  assert.ok(!commentOnly("-/* note */ return true;\n+/* note */ return false;"), "code after an inline block comment counts");
  // A pull request tied through a comment-only file and also through real code at that distance stays tied (#581's review).
  const near = new Map([["src/real.ts", 0], ["src/comment.ts", 0], ["src/also-real.ts", 0]]);
  diffs[`${sha("6")}:src/comment.ts`] = "-// old\n+// new";
  const tied = [
    { sha: sha("7"), parent: sha("6"), subject: "Real (#11)", pr: 11, files: ["src/real.ts"] },
    { sha: sha("6"), parent: sha("5"), subject: "Both (#10)", pr: 10, files: ["src/comment.ts", "src/also-real.ts"] },
  ];
  assert.deepEqual((await codeBlame(tied, (cs) => culprit(cs, near), src)).ties.map((t) => [t.pr, t.file]), [[11, "src/real.ts"], [10, "src/also-real.ts"]]);
});

// A consuming app's agents share one author login: an unlabelled pull request's report names the session its commits name.
test("report: a pull request with no lane label gets its Session: trailer named in the issue; a labelled one doesn't", async () => {
  const r = { name: "ci", html_url: "https://x/run/9" };
  const fail = { failure: { key: "k", test: "t", file: "test/t.test.ts", job: "test" }, first: { id: 1, head_sha: sha("f"), html_url: "https://x/run/1" }, base: { id: 0, head_sha: sha("e"), html_url: "https://x/run/0" }, prs: 1, runs: 2, confirmed: true, blame: { how: "changed test/t.test.ts, which the failure names" } };
  const posted = async (labels) => {
    const calls = [];
    const a = { get: async (p) => (/\/pulls\/7$/.test(p) ? { user: { login: "agents" }, labels } : []), post: async (p, body) => (calls.push([p, body]), { html_url: "https://x/issues/8" }) };
    const src = { message: async (s) => (s === sha("7") ? "Fix it (#7)\n\nSession: 88931e48-aaaa\n\n* more\n\nSession: 88931e48-aaaa\n" : "") };
    await report("o/r", { pr: 7, sha: sha("7"), failures: [fail] }, { run: r, minutes: 30, apply: true, a, log() {}, src });
    return calls.find(([p]) => p === "/repos/o/r/issues")[1].body;
  };
  assert.match(await posted([]), /^Main's `ci` .*\n\n#7 has no `lane:` label; its commits name session `88931e48-aaaa`\.\n\nFirst failed/);
  assert.doesNotMatch(await posted([{ name: "lane:window" }]), /Session|session/);
});

// No revert machinery runs at all: an old revert pull request this tool once opened gets no proof run, no merge and no close.
test("check: nothing dispatches a revert proof, and no revert pull request is merged, armed or closed", async () => {
  const g = run({ conclusion: "success", head_sha: sha("g") });
  const b = run({ head_sha: sha("b"), updated_at: at(35) });
  const n = run({ head_sha: sha("n"), updated_at: at(2) });
  const logs = { [b.id]: TAP("x works", "test/x.test.ts"), [n.id]: TAP("x works", "test/x.test.ts") };
  const old = { number: 99, node_id: "R99", title: 'Revert "Breaks y" (#11)', body: 'x\n<!-- auto-revert: {"run":1,"pr":11,"failures":[{"key":"k"}]} -->\nOpened by tools/red-main/auto-revert.mjs in ourostack/.github.', head: { ref: "revert-11-breaks", sha: sha("h") }, labels: [] };
  const checks = { [sha("h")]: { check_runs: [{ name: "ci checks", status: "completed", conclusion: "success" }] } };
  const gh = fakeGitHub([n, b, g], logs, { open: [old], checks });
  await check("o/r", { workflows: ["ci"], minRedMinutes: 0 }, { a: gh, now: NOW, apply: true, log() {}, source: async () => src() });
  const w = writes(gh);
  assert.ok(!w.some((c) => c[0] === "gql" || c[0] === "put" || c[0] === "patch"), JSON.stringify(w));
  assert.ok(!w.some((c) => /dispatches$|git\/refs$/.test(c[1]) || /revert-|verify-h{12}/.test(JSON.stringify(c[2] ?? {}))), JSON.stringify(w));
  assert.ok(!w.some((c) => c[1] === "/repos/o/r/issues/99/comments"), "nothing said on it");
});

test("settled: a failure whose test a later commit changed reports nothing; a later run that passed it settles nothing on its own", async () => {
  assert.equal(jobKey("npm test (ubuntu-latest, 3/14)"), "npm test (ubuntu-latest)");
  assert.equal(jobKey("devbox npm (4/7)"), "devbox npm");
  const f = { job: "npm test (ubuntu-latest)", file: "test/x.test.ts", roots: ["test/x.test.ts"] };
  const changedLater = [{ sha: sha("f"), pr: 21, files: ["test/x.test.ts"] }];
  assert.match(settledBy(f, { changedLater }), /#21 \(fffffffff\) changed test\/x\.test\.ts/);
  assert.equal(settledBy(f, { changedLater: [{ sha: sha("f"), pr: 21, files: ["src/y.ts"] }] }), null);
  const c = { pr: 11, sha: sha("b"), subject: "Breaks y (#11)", confirmed: true, failures: [{ failure: f }, { failure: { ...f, job: "other", roots: ["test/w.test.ts"] } }] };
  assert.equal(decide(c, { minutes: 0, minRedMinutes: 0, changedLater }).action, "report", "one failure not settled is still reported");
  assert.equal(decide({ ...c, failures: c.failures.slice(0, 1) }, { minutes: 0, minRedMinutes: 0, changedLater }).action, "skip");
});

test("check: Tandem, #6242: a merge that edits a file a repository-wide test scans, failing on every push after it, is named and reported, through a jobs list that answers 502", async () => {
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
  assert.ok(lines.some((l) => /would report #22: the issue "Main red: #22 broke main's /.test(l)), lines.join("\n"));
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

test("check: #4262: a red run at an older commit reports nothing while a newer main run that passed the test starts a cause check, or once a newer PR changed the test", async () => {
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
  assert.ok(lines.some((l) => new RegExp(`culprit #11 .*report pending: \`x works\` \\(test/x\\.test\\.ts\\) passed in https://x/run/${f.id} at f{9} on main since, which contains #11; a cause check runs it`).test(l)), lines.join("\n"));
  assert.ok(!passed.calls.some((c) => isReport(c)), "no report");
  const changed = fakeGitHub([f, n, b, g], logs);
  const commits = async (base, head) => (head === "refs/remotes/origin/main" ? [{ sha: sha("f"), pr: 21, files: ["test/x.test.ts"] }] : src().commits(base, head));
  lines.length = 0;
  await check("o/r", cfg, { a: changed, now: NOW, apply: true, log: (l) => lines.push(l), source: async () => src({ later: async () => fix, commits }) });
  assert.ok(lines.some((l) => /culprit #11 .*not reporting: #21 \(f{9}\) changed test\/x\.test\.ts on main since/.test(l)), lines.join("\n"));
  assert.ok(!changed.calls.some((c) => isReport(c)), "no report");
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
  assert.ok(lines.some((l) => /culprit #11 .*report pending: not yet reproduced/.test(l)), lines.join("\n"));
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
  // #643's review: its list of dispatches on main is read from an hour before the red run, so it never grows past MAX_PAGES.
  const since = encodeURIComponent(`>=${new Date(Date.parse(n.created_at) - 3600_000).toISOString()}`);
  assert.ok(gh.calls.some((c) => c[0] === "get" && c[1] === `/repos/o/r/actions/workflows/1/runs?event=workflow_dispatch&branch=main&per_page=100&created=${since}`), JSON.stringify(gh.calls.filter((c) => c[0] === "get" && /workflows\/1\/runs/.test(c[1]))));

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
  const many = Array.from({ length: 3 }, (_, i) => another(verify, { created_at: at(5 - i) }));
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
    const a = fakeGitHub([n, g], {}, { dispatched: [full], jobsOf: { [n.id]: [proofOf(n)], [full.id]: [job(full.id * 10, SHARD, "success"), job(full.id * 10 + 1, "Full suite passed on tree abc", "success", "Run python3 -I scripts/ci-retry.py proof")] } });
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
    assert.ok(!lines.some((l) => /\(flake\)|not reported/.test(l)), lines.join("\n"));
    assert.deepEqual(dispatches(gh), [{ ref: `auto-revert/verify-${"n".repeat(12)}` }], `a full verify run now\n${lines.join("\n")}`);
    // Even past VERIFY_RUNS of some jobs: its tree-named key never repeats, so nothing else would ever judge it. Once a full
    // run has been made, the cap holds.
    const three = Array.from({ length: 3 }, (_, i) => another(some, { created_at: at(5 - i) }));
    const capped = fakeGitHub([n, g], {}, { dispatched: three, jobsOf: { [n.id]: [proofOf(n)], ...Object.fromEntries(three.map((x) => [x.id, [job(x.id * 10, SHARD, "success"), skipped(x.id * 10 + 2, "Full suite passed on tree abc")]])) } });
    const capLines = await tick(capped);
    assert.deepEqual(dispatches(capped), [{ ref: `auto-revert/verify-${"n".repeat(12)}` }], `one full run past the cap\n${capLines.join("\n")}`);
    const full = another(some, { conclusion: "failure", created_at: at(1) });
    const partOf = (x) => [job(x.id * 10, SHARD, "success"), skipped(x.id * 10 + 2, "Full suite passed on tree abc")];
    const withFull = fakeGitHub([n, g], {}, { dispatched: [full, ...three], jobsOf: { ...Object.fromEntries(three.map((x) => [x.id, partOf(x)])), [n.id]: [proofOf(n)], [full.id]: [job(full.id * 10, SHARD, "success"), job(full.id * 10 + 1, "Full suite passed on tree abc", "failure", "Run python3 -I scripts/ci-retry.py proof")] } });
    await tick(withFull);
    assert.deepEqual(dispatches(withFull), [], "a full run was made: the cap holds");
    // One past the cap at most: a full run that never got to the proof job (its changes job failed) gets no other.
    const broken = another(some, { conclusion: "failure", created_at: at(1) });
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
  assert.ok(lines.some((l) => /culprit #11 .*report pending: not yet reproduced/.test(l)), lines.join("\n"));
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
    const passed = [{ ...lint, id: g.id * 10, conclusion: "success", steps: [{ name: "lint", conclusion: "success" }] }, { ...e2e, id: g.id * 10 + 1, conclusion: "success", steps: [{ name: "e2e", conclusion: "success" }] }];
    const gh = fakeGitHub([n, b, g], { ...fails(b), ...fails(n) }, { jobsOf: { ...jobsOf, [g.id]: passed } });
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

// Poopalz's Duo tour fails when its Mac is busy (poopalz#273): four of five such runs read as broken code.
test("check: a job in ignoreJobs is left out: alone it doesn't make main red, and beside a real failure only that one is judged", async () => {
  const cfg = { workflows: ["ci"], minRedMinutes: 0, ignoreJobs: ["Duo tour / "] };
  const g = run({ conclusion: "success", head_sha: sha("g") });
  const n = run({ head_sha: sha("n") });
  const job = (id, name, conclusion) => ({ id, name, status: "completed", conclusion, runner_id: 1, steps: [{ name: "Test", conclusion }] });
  const tour = job(n.id * 10, "Duo tour / iPhone", "failure");
  const tick = async (jobs, config, newest = n) => {
    const gh = fakeGitHub([{ ...newest }, g], {}, { jobsOf: { [n.id]: jobs } });
    const lines = [];
    await check("o/r", config, { a: gh, now: NOW, apply: true, log: (l) => lines.push(l), source: async () => src() });
    return { said: lines.join("\n"), writes: gh.calls.filter((c) => c[0] === "post") };
  };
  const alone = await tick([tour, job(n.id * 10 + 1, "App tests", "success")], cfg);
  assert.match(alone.said, /main is not red/);
  assert.deepEqual(alone.writes, [], "nothing is run again or reported");
  const counted = await tick([tour, job(n.id * 10 + 1, "App tests", "success")], { ...cfg, ignoreJobs: undefined });
  assert.doesNotMatch(counted.said, /main is not red/, "without the list the same run is red");
  assert.doesNotMatch((await tick([], cfg)).said, /main is not red/, "a red run with no jobs to read stays red");
  assert.doesNotMatch((await tick([tour, job(n.id * 10 + 1, "App tests", "failure")], cfg)).said, /main is not red/, "a real failure beside it still counts");
  const going = { ...n, status: "in_progress", conclusion: null };
  assert.match((await tick([tour, { ...job(n.id * 10 + 1, "App tests", null), status: "in_progress" }], cfg, going)).said, /main is not red/, "nor does it count while the rest still runs");

  const get = async () => ({ jobs: [tour, job(n.id * 10 + 1, "App tests", "failure")] });
  const { failures = [] } = await runFailures("o/r", { ...n, id: 991 }, { a: withoutJobs({ get, lines: async function* () {} }, cfg.ignoreJobs), files: [] });
  assert.ok(!failures.some((f) => /Duo tour/.test(f.job)), "the left-out job is never one of the failures");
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
  // GitHub skipped the run at main's head whole: it decides nothing either (#997).
  gh = stale({ atHead: [{ ...newer, status: "completed", conclusion: "skipped" }] });
  await check("o/r", { workflows: ["ci"], minRedMinutes: 0 }, { a: gh, now: NOW, apply: true, log() {}, source: async () => src() });
  assert.ok(gh.calls.some((c) => /rerun-failed-jobs/.test(c[1] ?? "")), "a skipped run at main's head: re-run");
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

// ourostack/desk's Main tests, run 52441638416: attempt 1 skipped every job, and attempt 2 ran them (ourostack/.github#985).
const SKIPPED = ["Windows", "Find the last tested commit", "Linux"].map((name, i) => ({ id: 7000 + i, name, status: "completed", conclusion: "skipped" }));
test("check: a run whose first attempt skipped every job has its second attempt's failed jobs re-run, once", async () => {
  const reruns = async (attempt, first) => {
    const g = run({ conclusion: "success", head_sha: sha("g") });
    const n = run({ head_sha: sha("n"), run_attempt: attempt });
    const gh = fakeGitHub([n, g], { [n.id]: TAP("x works", "test/x.test.ts") }, { jobsOf: { [`${n.id}/1`]: first } });
    await check("o/r", { workflows: ["ci"] }, { a: gh, now: NOW, apply: true, log() {}, source: async () => assert.fail("no clone"), rerunOnly: true });
    return gh.calls.filter((c) => /rerun-failed-jobs/.test(c[1])).length;
  };
  assert.equal(await reruns(2, SKIPPED), 1);
  assert.equal(await reruns(3, SKIPPED), 0, "its one re-run is spent");
  assert.equal(await reruns(2, [...SKIPPED.slice(1), { ...SKIPPED[0], conclusion: "failure" }]), 0, "a job of attempt 1 ran");
  assert.equal(await reruns(2, []), 0, "no job listed proves nothing");
});

test("markPartial: a second attempt still going is judged by the jobs it failed when the first skipped every job", async () => {
  const judged = async (first, over = {}) => {
    const n = run({ run_attempt: 2, status: "in_progress", conclusion: null, ...over });
    const now = [{ id: 1, name: "Linux", status: "completed", conclusion: "failure", completed_at: at(5) }, { id: 2, name: "Windows", status: "in_progress", conclusion: null }];
    await markPartial("o/r", [n], fakeGitHub([n], {}, { jobsOf: { [n.id]: now, [`${n.id}/1`]: first } }));
    return n;
  };
  const second = await judged(SKIPPED);
  assert.equal(second.partial, true);
  assert.equal(second.rerunning, undefined, "it isn't a re-run");
  assert.equal(second.failedAt, at(5));
  assert.equal((await judged(SKIPPED, { status: "completed", conclusion: "cancelled", run_started_at: at(40), updated_at: at(8) })).partial, true, "nor when it was cancelled later");
  const real = await judged([{ id: 3, name: "Linux", status: "completed", conclusion: "success" }]);
  assert.equal(real.partial, false, "after a real first attempt, that attempt's jobs stand");
});

test("check: a newer completed green run means main is not red, after freshness checks and a read of the open issues", async () => {
  const red = run({});
  const gh = fakeGitHub([run({ conclusion: "success" }), red], {});
  const lines = [];
  await check("o/r", { workflows: ["ci"] }, { a: gh, now: NOW, apply: false, log: (l) => lines.push(l), source: async () => src() });
  assert.deepEqual(lines, ["o/r: main is not red"]);
  assert.equal(gh.calls.length, 4, "the list, its newest failed and timed-out runs (#1197) and the open issues");
});

test("passedIn: a file under Not run is skipped, and where a log says which file a passing case is in, it must be the failure's", async () => {
  const F = { key: "test/x.test.ts :: x works", test: "x works", file: "test/x.test.ts" };
  const passed = (lines) => passedIn((async function* () { yield* lines; })(), F);
  assert.equal(await passed(["WebKit judged 3 files", "Not run:", "  test/x.test.ts", "done"]), false, "named only as not run");
  assert.equal(await passed(["| test/x.test.ts | 2 | 0 | 0 | 9 |"]), true, "a list judge's row for the file it judged");
  // #636: a sibling's failure says the file ran, not that this case passed, and a blank count is unknown, not 0.
  const yFail = "##[error]webkit failed test/x.test.ts:y works, which test/webkit-known-failing.json doesn't list: boom";
  assert.equal(await passed([yFail]), false, "a list judge that failed another case of the file, with no row");
  assert.equal(await passed([yFail, "| File | Passed | Failed | Skipped | Seconds |", "| test/x.test.ts | 1 | 1 |  | 9 |"]), false, "nor beside a row with a blank Skipped count");
  assert.equal(await passed(["| test/x.test.ts | 1 | 0 |  | 9 |"]), false, "a row with a blank count, read by position");
  assert.equal(await passed([yFail, "| test/x.test.ts | 1 | 1 | 0 | 9 |"]), true, "a clean row beside the sibling the judge named");
  // #629: with no TAP, a mention of the file that isn't a list judge's verdict on it is no pass of the case.
  assert.equal(await passed(["WebKit judged test/x.test.ts"]), false, "a free-form mention of the file");
  assert.equal(await passed(["▶ test/x.test.ts", "  ✔ y works (1ms)", "  ↓ x works (skipped)"]), false, "another case passed, this one skipped");
  assert.equal(await passed(["▶ test/x.test.ts", "  ✔ y works (1ms)"]), false, "another case passed, this one omitted");
  assert.equal(await passed(["Running only the selected cases:", "  test/x.test.ts > x works"]), false, "named only in a selected-cases list");
  assert.equal(await passed(["# ONLY: test/x.test.ts x works"]), false, "named only in an ONLY list");
  const wholeFail = "##[error]webkit failed test/x.test.ts, which test/webkit-known-failing.json doesn't list: 2 subtests failed";
  const otherFail = "##[error]webkit failed test/x.test.ts:y works, which test/webkit-known-failing.json doesn't list: boom";
  assert.equal(await passed([wholeFail]), false, "a judge's whole-file failure proves no case of it");
  assert.equal(await passed([wholeFail, "| test/x.test.ts | 0 | 1 | 0 | 9 |"]), false, "nor does its row beside that failure");
  assert.equal(await passed([otherFail, wholeFail]), false, "nor another case's failure beside it: the failure it doesn't name may be this one");
  const file = (lines) => passedIn((async function* () { yield* lines; })(), { test: "test/x.test.ts", file: "test/x.test.ts" });
  assert.equal(await file(["| test/x.test.ts | 2 | 0 | 0 | 9 |"]), true, "a file listed whole passes by its row");
  assert.equal(await file([otherFail, "| test/x.test.ts | 1 | 1 | 0 | 9 |"]), false, "but not where a case of it failed");
  assert.equal(await passed(["##[error]webkit failed test/x.test.ts:x works, which test/webkit-known-failing.json doesn't list: boom", "| test/x.test.ts | 1 | 1 | 0 | 9 |"]), false, "the judge failed this case");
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
  assert.equal(await passed(["| subtest/x.test.ts | 2 | 0 | 0 | 9 |"]), false);
  assert.equal(await passed(["Not run:", "  subtest/x.test.ts", "ok 4 - x works"]), true, "another file not run");
});

// #633: a list judge's row proves a case only when nothing in its file was skipped or failed unnamed and one case passed.
test("passedIn: a list judge's row is read by its header's counts: a skip, no pass or an unknown header proves nothing", async () => {
  const F = { key: "test/x.test.ts :: x works", test: "x works", file: "test/x.test.ts" };
  const passed = (lines) => passedIn((async function* () { yield* lines; })(), F);
  const H = ["| File | Passed | Failed | Skipped | Seconds |", "| --- | ---: | ---: | ---: | ---: |"];
  const sibling = "##[error]webkit failed test/x.test.ts:y works, which test/webkit-known-failing.json doesn't list: boom";
  for (const [why, row] of [["another case passed and this one may have been skipped", "| test/x.test.ts | 1 | 0 | 1 | 12 |"], ["nothing passed", "| test/x.test.ts | 0 | 0 | 1 | 12 |"], ["nothing ran", "| test/x.test.ts | 0 | 0 | 0 | 12 |"]]) {
    assert.equal(await passed([...H, row]), false, why);
    assert.equal(await passed([sibling, ...H, row]), false, `${why}, a sibling's failure before it`);
    assert.equal(await passed([...H, row, sibling]), false, `${why}, a sibling's failure after it`);
  }
  assert.equal(await passed([...H, "| test/x.test.ts | 2 | 0 | 0 | 9 |"]), true, "nothing skipped or failed, one passed");
  assert.equal(await passed([...H, "| test/x.test.ts | 1 | 0 | 1 | 12 |", "ok 4 - x works"]), true, "a TAP line naming the case still proves it");
  assert.equal(await passed([sibling, ...H, "| test/x.test.ts | 1 | 1 | 0 | 9 |"]), true, "its one failure is the sibling the judge named");
  assert.equal(await passed([sibling, ...H, "| test/x.test.ts | 1 | 2 | 0 | 9 |"]), false, "a failure the judge didn't name may be this case");
  assert.equal(await passed(["| File | Seconds | Passed | Failed | Skipped |", "| test/x.test.ts | 0 | 2 | 0 | 0 |"]), true, "counts by the header's columns");
  assert.equal(await passed(["| File | Seconds | Passed | Failed | Skipped |", "| test/x.test.ts | 3 | 0 | 0 | 1 |"]), false, "not by position");
  assert.equal(await passed(["| File | A | B | C | D |", "| test/x.test.ts | 2 | 0 | 0 | 9 |"]), false, "an unknown header");
  assert.equal(await passed(["| File | Total | Seconds |", "| test/x.test.ts | 2 | 9 |"]), false, "a header with no pass, fail and skip columns");
  assert.equal(await passed([H[0], "| test/x.test.ts | 2 | 0 | 0 |"]), false, "a row that doesn't fit its header");
  assert.equal(await passed(["| File | Passed | Failed | Skipped | Todo | Seconds |", "| test/x.test.ts | 2 | 0 | 0 | 1 | 9 |"]), false, "a count the rule doesn't know");
  // #648: a header with a blank cell is still the header: its columns are read by name, never by position.
  assert.equal(await passed(["| File | Seconds | Passed | Failed |  |", "| test/x.test.ts | 9 | 0 | 0 | 1 |"]), false, "Seconds is not Passed");
  assert.equal(await passed(["| File | Passed | Failed | Skipped | Seconds |  |", "| test/x.test.ts | 2 | 0 | 0 | 9 | 1 |"]), false, "a blank header's nonzero count");
  assert.equal(await passed(["| File | Passed | Failed | Skipped | Seconds |  |", "| test/x.test.ts | 2 | 0 | 0 | 9 | 0 |"]), true, "a blank header's zero");
  assert.equal(await passed(["| test/x.test.ts | 2 | 0 | 0 | 9 | 1 |"]), false, "a row wider than the judge's table, read by position");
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

test("main --self checks only that repo; a green ci and green Mac guards are three calls each (the runs and the newest failed and timed-out ones), and the open issues one; --as-of never acts", async () => {
  const lines = [];
  const orig = console.log;
  console.log = (l) => lines.push(l);
  try {
    await main(["--self", "teams-microsoft/tandem"], NOW, fakeGitHub([run({ conclusion: "success" })], {}), { source: async () => src() });
  } finally {
    console.log = orig;
  }
  assert.deepEqual(lines, ["auto-revert: dry run (pass --apply to act)", "teams-microsoft/tandem: main is not red", "auto-revert: 7 API calls (7 read, 0 write); most read: 3 actions/workflows/ci.yml/runs, 3 actions/workflows/mac-guards.yml/runs, 1 issues"]);
  await assert.rejects(main(["--self", "o/r", "--apply", "--as-of", at(5)], NOW, fakeGitHub([], {})), /never acts/);
});

test("main: a caller only re-runs while the central cron still reports for its repository, and reports once its row is gone (#997)", async () => {
  const g = run({ conclusion: "success", head_sha: sha("g") });
  const n = run({ head_sha: sha("n") });
  const rerun = `/repos/o/r/actions/runs/${n.id}/rerun-failed-jobs`;
  const tick = async () => {
    const gh = fakeGitHub([n, g], { [n.id]: TAP("x works", "test/x.test.ts") });
    const lines = [];
    const orig = console.log;
    console.log = (l) => lines.push(l);
    let cloned = false;
    try {
      await main(["--self", "o/r", "--apply"], NOW, gh, { source: async () => { cloned = true; return src(); } });
    } finally {
      console.log = orig;
    }
    return { writes: gh.calls.filter((c) => c[0] !== "get" && c[0] !== "lines").map((c) => c[1]), cloned, lines };
  };
  CONFIG.repos["o/r"] = { enabled: true, workflows: ["ci"] };
  try {
    const both = await tick();
    assert.deepEqual(both.writes, [rerun]);
    assert.equal(both.cloned, false, "it judges nothing");
    assert.match(both.lines.join("\n"), /the central cron still reports here/);
    const file = /\/([^/]+)\.yml/.exec(n.path)[1];
    CONFIG.repos["o/r"] = { enabled: true, workflows: ["ci"], ownRerun: [file] };
    assert.deepEqual((await tick()).writes, [], "the repository's own workflow decides what runs again");
    CONFIG.repos["o/r"] = { workflows: ["ci"], ownRerun: [file] };
    assert.ok(!(await tick()).writes.includes(rerun), "nor once it reports");
    CONFIG.repos["o/r"] = { workflows: ["ci"], ownRerun: ["another"] };
    assert.ok((await tick()).writes.includes(rerun), "another workflow's rule holds nothing here");
    CONFIG.repos["o/r"] = { workflows: ["ci"] };
    const alone = await tick();
    assert.ok(alone.writes.includes(rerun));
    assert.equal(alone.cloned, true, "it judges main itself");
  } finally {
    delete CONFIG.repos["o/r"];
  }
});

test("the shared workflow starts a machine only for an ending that can change a verdict (#997)", () => {
  const text = readFileSync(new URL("../../.github/workflows/auto-revert-reusable.yml", import.meta.url), "utf8");
  const condition = /^    if: >-\n((?:      .+\n)+)/m.exec(text)[1];
  const starts = new Function("github", "contains", "fromJSON", "startsWith", `return (${condition})`);
  const ask = (github) => starts(github, (list, x) => list.includes(x), JSON.parse, (x, y) => x.startsWith(y));
  const after = (event, conclusion, display_title = "CI") => ask({ event_name: "workflow_run", event: { workflow_run: { event, conclusion, display_title } } });
  assert.equal(after("push", "failure"), true);
  assert.equal(after("push", "cancelled"), true, "a job may have failed before it was cancelled");
  assert.equal(after("workflow_dispatch", "success", `Verify ${sha("n")}`), true, "a verify run on main that passes shows a flake");
  for (const [event, conclusion] of [["push", "success"], ["push", "skipped"], ["schedule", "success"], ["schedule", "failure"], ["workflow_dispatch", "success"]]) assert.equal(after(event, conclusion), false, `${event} ${conclusion}`);
  assert.equal(ask({ event_name: "schedule", event: {} }), true);
  const central = readFileSync(new URL("../../.github/workflows/auto-revert.yml", import.meta.url), "utf8");
  const restores = (y) => /restore-keys: (\S+)/.exec(y)[1];
  assert.deepEqual([...text.matchAll(/^\s*runs-on: (.+)$/gm)].map((m) => m[1]), ["ubuntu-24.04"], "factory pins every image, and its own test can't read this one");
  assert.ok(!restores(text).startsWith(restores(central)) && !restores(central).startsWith(restores(text)), "neither restores the other's records");
});

test("config: Tandem counts ci and its Mac guards' tag runs, ignores its newest-commit gates, acts at once and runs as its own caller; ourostack repos keep the hour", () => {
  const t = CONFIG.repos["teams-microsoft/tandem"];
  assert.equal(t.enabled, false);
  assert.deepEqual(t.workflows, ["ci", "mac-guards"]);
  assert.deepEqual(t.tagRuns, ["mac-guards"], "main's Mac guards run on each promoted release's tag, not on a push");
  assert.deepEqual(t.ignoreWorkflows, ["first-run-gate", "basics"]);
  assert.equal(t.minRedMinutes, 0);
  assert.equal(CONFIG.minRedMinutes, 60);
  assert.deepEqual(CONFIG.repos["ourostack/poopalz"].ignoreJobs, ["Duo tour / "], "its own workflow runs a spoiled tour again");
  assert.ok(Object.entries(CONFIG.repos).filter(([r]) => r.startsWith("ourostack/") && !["ourostack/anyhoo", "ourostack/poopalz"].includes(r)).every(([, c]) => c.enabled || c.startsRuns === false), "one moved off the central cron starts no runs");
  for (const r of ["hackamore", "ouro-ui-core", "m365crawl", "ouro-ui", "ouro-ui-apple", "anyhoo"]) assert.ok(OWNERS.repos[`ourostack/${r}`], `${r} has an owner`);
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

test("check: Tandem, #5252: a failure main had on a run in the 24 hours before the range reports nothing and posts the evidence; one the PR changed is still reported", async () => {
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
  assert.ok(lines.some((l) => /culprit #11 .*not reporting: it failed the same way on main before #11: https:\/\/x\/run\/\d+ \(eeeeeeeee/.test(l)), lines.join("\n"));
  assert.ok(!gh.calls.some((c) => isReport(c)), "no report");
  const posted = gh.calls.filter((c) => c[0] === "post");
  // Nobody is blamed, and the red still gets its issue (#1086).
  assert.deepEqual(posted.map((c) => c[2].title ?? c[1]), ["/repos/o/r/issues/11/comments", unknownTitle("ci")]);
  assert.match(posted[1][2].body, /No pull request is named because it failed the same way on main before #11/);
  assert.equal(posted[0][1], "/repos/o/r/issues/11/comments");
  assert.ok(posted[0][2].body.startsWith(KNOWN_MARKER) && /`x works` \(test\/x\.test\.ts\): it failed the same way on main before #11/.test(posted[0][2].body), posted[0][2].body);
  const again = fakeGitHub([n, b, g, e, old], logs, { comments: [{ body: `${KNOWN_MARKER} ...` }] });
  await check("o/r", cfg, { a: again, now: NOW, apply: true, log() {}, source: async () => src() });
  assert.ok(!again.calls.some((c) => c[0] === "post" && /comments$/.test(c[1])), "the evidence is posted once per pull request");
  // #11 also broke another test, which an open fix names: a comment that none of its failures is #11's would be untrue.
  const two = () => [TAP("x works", "test/x.test.ts"), TAP("y works", "test/y.test.ts")].flat();
  const fixing = fakeGitHub([n, b, g, e, old], { ...logs, [b.id]: two(), [n.id]: two() }, { open: [{ number: 71, title: "y opens again", body: "test/y.test.ts", head: { ref: "lane/y" }, labels: [{ name: "fixes-main" }] }] });
  lines.length = 0;
  await check("o/r", cfg, { a: fixing, now: NOW, apply: true, log: (l) => lines.push(l), source: async () => src({ files: async () => new Set([...FILES, "test/y.test.ts"]), read: async (_, f) => (f === "test/y.test.ts" ? SRC["test/x.test.ts"] : SRC[f] ?? null) }) });
  assert.ok(lines.some((l) => /not judging #11 for .*y works.*\(#71\)/.test(l)), lines.join("\n"));
  assert.ok(!fixing.calls.some((c) => c[0] === "post" && /issues\/11\/comments/.test(c[1])), "no comment that clears #11");
  // #11 changed the failing test itself: main having failed it before doesn't clear it.
  const touching = COMMITS.map((c) => (c.pr === 11 ? { ...c, files: ["src/y.ts", "test/x.test.ts"] } : c));
  const commits = async (base, head) => {
    const order = touching.map((c) => c.sha);
    return touching.slice(order.indexOf(head), base === sha("g") ? order.length : order.indexOf(base));
  };
  const live = fakeGitHub([n, b, g, e, old], logs);
  lines.length = 0;
  await check("o/r", cfg, { a: live, now: NOW, apply: true, log: (l) => lines.push(l), source: async () => src({ commits }) });
  assert.ok(lines.some((l) => /culprit #11 .*: report$/.test(l)), lines.join("\n"));
  assert.ok(live.calls.some((c) => isReport(c)), "reported");
  // A range with a known failure and a new one: reverted for the new one only.
  const both = { ...logs, [b.id]: [...TAP("x works", "test/x.test.ts"), ...TAP("y works", "test/x.test.ts", "src/y.ts")], [n.id]: [...TAP("x works", "test/x.test.ts"), ...TAP("y works", "test/x.test.ts", "src/y.ts")] };
  const mixed = fakeGitHub([n, b, g, e, old], both);
  lines.length = 0;
  await check("o/r", cfg, { a: mixed, now: NOW, apply: false, log: (l) => lines.push(l), source: async () => src() });
  assert.ok(lines.some((l) => /not blaming #11 for test\/x\.test\.ts :: x works: it failed the same way/.test(l)), lines.join("\n"));
  assert.ok(lines.some((l) => /would report #11: /.test(l)), "y works never failed before: still reported");
  // A red run more than 24 hours before the range, of another test, clears nothing: a new failure is still reported (the tests above).
  const reds = await earlierReds("o/r", n, g.created_at, { a: fakeGitHub([n, b, g, e, old], logs), files: FILES });
  assert.deepEqual(reds.map((x) => x.run.id), [e.id], "only the 24 hours before the range, and never the range's own runs");
});

test("probeRuns: a commit's probe runs, every one finished, are read once across ticks; one still going, an empty list, a dispatch there within LIST_FRESH_MS, or LIST_FRESH_MS read them again", async () => {
  const b = sha("b");
  const min = 60_000;
  const done = run({ event: "workflow_dispatch", head_sha: b, head_branch: verifyBranch(b), conclusion: "failure" });
  const going = run({ event: "workflow_dispatch", head_sha: b, head_branch: verifyBranch(b), status: "in_progress", conclusion: null });
  // Another workflow's dispatched run at the commit, always going: not this tool's, so it never keeps the list from being kept.
  const release = run({ event: "workflow_dispatch", head_sha: b, head_branch: "main", name: "release", status: "in_progress", conclusion: null });
  let listed = [release, done];
  const reads = [];
  const a = { get: async (p) => (reads.push(p), { workflow_runs: listed }), post: async () => ({}) };
  // Each tick saves the cache and the next restores it.
  let cache = {};
  const tick = async (now, o = {}) => {
    cache = JSON.parse(JSON.stringify(cache));
    return (await probeRuns(a, cache, "o/r", b, 20, { now, ...o })).map((r) => r.id);
  };
  assert.deepEqual(await tick(NOW), [done.id]);
  assert.deepEqual(await tick(NOW + 5 * min), [done.id]);
  assert.equal(reads.length, 1, "every run finished: the next tick reads nothing");
  assert.match(reads[0], /^\/repos\/o\/r\/actions\/runs\?head_sha=b{40}&event=workflow_dispatch&per_page=20$/);
  await tick(NOW + 6 * min, { asOf: at(1) });
  assert.equal(reads.length, 2, "a replay of the past reads as ever");
  // This tool dispatches a verify run there, and a read before GitHub has made it lists only the finished one: not kept, so
  // the next tick sees the new run going rather than starting another.
  await dispatchVerify("o/r", run({ head_sha: b, path: ".github/workflows/ci.yml" }), { apply: true, a, log() {}, cache, now: NOW + 7 * min });
  assert.deepEqual(await tick(NOW + 7 * min), [done.id]);
  listed = [going, done];
  assert.deepEqual(await tick(NOW + 8 * min), [going.id, done.id]);
  assert.equal(reads.length, 4);
  listed = [{ ...going, status: "completed", conclusion: "success" }, done];
  await tick(NOW + 20 * min);
  await tick(NOW + 25 * min);
  assert.equal(reads.length, 6, "finished, but within LIST_FRESH_MS of the dispatch: read each tick");
  await tick(NOW + 7 * min + LIST_FRESH_MS);
  await tick(NOW + 12 * min + LIST_FRESH_MS);
  assert.equal(reads.length, 7, "past the dispatch's LIST_FRESH_MS: kept again");
  await tick(NOW + 7 * min + 2 * LIST_FRESH_MS);
  assert.equal(reads.length, 8, "LIST_FRESH_MS after it was read: read again, so a re-run of a finished run is seen");
  // No probe run there at all: never kept, as a dispatched run GitHub hasn't made yet would read the same.
  listed = [release];
  await tick(NOW + 7 * min + 3 * LIST_FRESH_MS);
  await tick(NOW + 8 * min + 3 * LIST_FRESH_MS);
  assert.equal(reads.length, 10);
  forgetProbes(cache, b, NOW);
  assert.deepEqual(cache.probes, {});
});

test("earlierReds finds earlier failures through skipped runs without reading old failures", async (t) => {
  for (const skipped of [0, 60, 99, 120, 220]) {
    for (const useHistory of [false, true]) {
      await t.test(`${skipped} skipped, ${useHistory ? "truncated history" : "list read"}`, async () => {
        const n = run({ created_at: at(0) });
        const g = run({ conclusion: "success", created_at: at(15) });
        const skips = Array.from({ length: skipped }, (_, i) => run({ conclusion: "skipped", created_at: at(20 + i) }));
        const e = run({ created_at: at(600), updated_at: at(600) });
        const old = run({ created_at: at(1500), updated_at: at(1500) });
        const listed = [n, g, ...skips, e, old];
        const gh = fakeGitHub(listed, { [e.id]: TAP("x works", "test/x.test.ts"), [old.id]: TAP("x works", "test/x.test.ts") });
        const get = gh.get;
        gh.get = async (p) => {
          if (!p.includes("created=")) return get(p);
          gh.calls.push(["get", p]);
          const query = new URL(p, "https://example.test").searchParams;
          const [from, to] = query.get("created").split("..").map(Date.parse);
          const eligible = listed.filter((r) => Date.parse(r.created_at) >= from && Date.parse(r.created_at) <= to);
          const page = Number(query.get("page") ?? 1);
          return { workflow_runs: eligible.slice((page - 1) * 100, page * 100) };
        };
        const history = [];
        history.rawByWf = new Map([["1|push", { runs: listed.slice(0, 100), complete: false }]]);
        const ask = (before) => earlierReds("o/r", n, before, { a: gh, files: FILES, until: new Date(NOW).toISOString(), history: useHistory ? history : null });
        assert.deepEqual((await ask(g.created_at)).map((x) => x.run.id), [e.id]);
        assert.deepEqual((await ask(at(16))).map((x) => x.run.id), [e.id]);
        const reads = gh.calls.filter((c) => c[0] === "get" && c[1].includes("created="));
        assert.equal(reads.length, useHistory && skipped < 99 ? 0 : Math.floor((skipped + 3) / 100) + 1);
      });
    }
  }
});

test("earlierReds keeps its cap on failed runs after paging past skipped runs", async () => {
  const n = run({ created_at: at(0) });
  const g = run({ conclusion: "success", created_at: at(15) });
  const skips = Array.from({ length: 120 }, (_, i) => run({ conclusion: "skipped", created_at: at(20 + i) }));
  const failures = Array.from({ length: 15 }, (_, i) => run({ created_at: at(200 + i), updated_at: at(200 + i) }));
  const listed = [n, g, ...skips, ...failures];
  const gh = fakeGitHub(listed, Object.fromEntries(failures.map((r) => [r.id, TAP("x works", "test/x.test.ts")])));
  const get = gh.get;
  gh.get = async (p) => {
    if (!p.includes("created=")) return get(p);
    gh.calls.push(["get", p]);
    const page = Number(new URL(p, "https://example.test").searchParams.get("page") ?? 1);
    return { workflow_runs: listed.slice((page - 1) * 100, page * 100) };
  };
  const reds = await earlierReds("o/r", n, g.created_at, { a: gh, files: FILES, until: new Date(NOW).toISOString() });
  assert.deepEqual(reds.map((x) => x.run.id), failures.slice(0, 12).map((r) => r.id));
  assert.equal(gh.calls.filter((c) => c[0] === "get" && /\/jobs\?/.test(c[1])).length, 12);
  assert.equal(gh.calls.filter((c) => c[0] === "get" && c[1].includes("created=")).length, 2);
});

test("earlierReds counts a run once that moved onto the next page between reads", async () => {
  const n = run({ created_at: at(0) });
  const skips = Array.from({ length: 120 }, (_, i) => run({ conclusion: "skipped", created_at: at(20 + i) }));
  const e = run({ created_at: at(600), updated_at: at(600) });
  const listed = [n, ...skips, e];
  const gh = fakeGitHub(listed, { [e.id]: TAP("x works", "test/x.test.ts") });
  const get = gh.get;
  gh.get = async (p) => {
    if (!p.includes("created=")) return get(p);
    const page = Number(new URL(p, "https://example.test").searchParams.get("page") ?? 1);
    return { workflow_runs: page === 1 ? listed.slice(0, 100) : listed.slice(99) };
  };
  const reds = await earlierReds("o/r", n, at(15), { a: gh, files: FILES, until: new Date(NOW).toISOString() });
  assert.deepEqual(reds.map((x) => x.run.id), [e.id]);
});

test("earlierReds: a tick reads a workflow's runs once for every range, and each range gets the runs a read of its own would", async () => {
  const g = run({ conclusion: "success", head_sha: sha("g"), created_at: at(70) });
  const n = run({ head_sha: sha("n"), created_at: at(5) });
  const e1 = run({ head_sha: sha("e"), created_at: at(200) });
  const e2 = run({ head_sha: sha("f"), created_at: at(400) });
  const logs = { [n.id]: TAP("x works", "test/x.test.ts"), [e1.id]: TAP("x works", "test/x.test.ts"), [e2.id]: TAP("y works", "test/x.test.ts") };
  const ask = (a, before) => earlierReds("o/r", n, before, { a, files: FILES, until: new Date(NOW).toISOString() });
  // Newest first, as a tick asks; the last is past the first read's margin (24 hours further back than its range).
  const ranges = [at(100), at(300), at(150), at(100 + 50 * 60)];
  const gh = fakeGitHub([n, g, e1, e2], logs);
  const together = [];
  for (const before of ranges) together.push((await ask(gh, before)).map((x) => x.run.id));
  const alone = [];
  for (const before of ranges) alone.push((await ask(fakeGitHub([n, g, e1, e2], logs), before)).map((x) => x.run.id));
  assert.deepEqual(together, alone);
  assert.deepEqual(together, [[e1.id, e2.id], [e2.id], [e1.id, e2.id], []]);
  const lists = gh.calls.filter((c) => c[0] === "get" && c[1].includes("created="));
  assert.equal(lists.length, 2, "one list for the first three ranges, and one for the range past its margin");
  // A list GitHub cut at 100 is every older range's newest 100 too: no read for a range past its margin.
  const many = fakeGitHub([n, ...Array.from({ length: 99 }, (_, i) => run({ conclusion: "success", created_at: at(10 + i) }))], logs);
  await ask(many, at(100));
  await ask(many, at(100 + 50 * 60));
  assert.equal(many.calls.filter((c) => c[0] === "get" && c[1].includes("created=")).length, 1);
  assert.match(lists[0][1], /^\/repos\/o\/r\/actions\/workflows\/1\/runs\?per_page=100&created=[^&]+&branch=main&event=push$/);
});

test("check: a failure in a test the flake table names as an open known flake reports nothing", async () => {
  const g = run({ conclusion: "success", head_sha: sha("g"), created_at: at(70) });
  const b = run({ head_sha: sha("b"), updated_at: at(35) });
  const n = run({ head_sha: sha("n"), updated_at: at(2) });
  const logs = { [b.id]: TAP("x works", "test/x.test.ts"), [n.id]: TAP("x works", "test/x.test.ts") };
  const doc = "## Open known flakes\n- `test/x.test.ts`: the runner stalls (#40)\n";
  const read = async (_, p) => (p === "docs/flakes.md" ? doc : SRC[p] ?? null);
  const gh = fakeGitHub([n, b, g], logs);
  const lines = [];
  await check("o/r", { workflows: ["ci"], minRedMinutes: 0, knownFlakes: "docs/flakes.md" }, { a: gh, now: NOW, apply: false, log: (l) => lines.push(l), source: async () => src({ read }) });
  assert.ok(lines.some((l) => /culprit #11 .*not reporting: test\/x\.test\.ts is an open known flake in docs\/flakes\.md: `test\/x\.test\.ts`: the runner stalls \(#40\)/.test(l)), lines.join("\n"));
  assert.ok(lines.some((l) => /would post the evidence on #11/.test(l)));
  assert.ok(!lines.some((l) => /would report #/.test(l)));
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

test("check: #5252: the range's one pull request, a test's types only, isn't reported and gets the evidence; one that added a test file goes to a cause check", async () => {
  const g = run({ conclusion: "success", head_sha: sha("g"), created_at: at(70) });
  const b = run({ head_sha: sha("b"), updated_at: at(35) });
  const n = run({ head_sha: sha("n"), updated_at: at(2) });
  const logs = { [b.id]: TAP("x works", "test/x.test.ts"), [n.id]: TAP("x works", "test/x.test.ts") };
  const cfg = { workflows: ["ci"], minRedMinutes: 0 };
  const lone = (c) => async () => [{ sha: sha("n"), parent: sha("b"), subject: "Type the organization test (#5241)", pr: 5241, ...c }];
  const gh = fakeGitHub([n, b, g], logs);
  const lines = [];
  await check("o/r", cfg, { a: gh, now: NOW, apply: true, log: (l) => lines.push(l), source: async () => src({ commits: lone({ files: ["test/organization.test.ts"], added: [], deleted: [] }) }) });
  assert.ok(lines.some((l) => /culprit #5241 .*not reporting: #5241 was blamed only as the range's one pull request/.test(l)), lines.join("\n"));
  assert.ok(!gh.calls.some((c) => isReport(c)), "no report");
  const posted = gh.calls.filter((c) => c[0] === "post");
  assert.deepEqual(posted.map((c) => c[2].title ?? c[1]), ["/repos/o/r/issues/5241/comments", unknownTitle("ci")]);
  assert.match(posted[0][2].body, /none of its failures is #5241's/);
  const added = fakeGitHub([n, b, g], logs);
  lines.length = 0;
  await check("o/r", cfg, { a: added, now: NOW, apply: true, log: (l) => lines.push(l), source: async () => src({ commits: lone({ files: ["test/organization.test.ts"], added: ["test/organization.test.ts"], deleted: [] }) }) });
  assert.ok(lines.some((l) => /culprit #5241 .*report pending: #5241 is blamed .* only as the range's one pull request: nothing it changed reaches it; a cause check runs it/.test(l)), lines.join("\n"));
  assert.ok(!added.calls.some((c) => isReport(c)), "an added test file can shift what each shard runs, so its cause decides, not the range alone");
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

test("check: Tandem, #7976: a culprit is reported only for a failure that itself failed again at the same commit, not one that passed there", async () => {
  // #11 is blamed for two failures in one red run. The verify run fails "x works" again, but main failed it before #11 (e),
  // so it is dropped; "y works" passed in the verify run. Nothing left reproduced: declined as a flake, never reverted.
  const e = run({ head_sha: sha("e"), created_at: at(300), updated_at: at(290) });
  const g = run({ conclusion: "success", head_sha: sha("g"), created_at: at(70) });
  const n = run({ head_sha: sha("n"), updated_at: at(2) });
  const verify = run({ event: "workflow_dispatch", head_branch: `auto-revert/verify-${"n".repeat(12)}`, head_sha: sha("n") });
  const both = [...TAP("x works", "test/x.test.ts"), ...TAP("y works", "test/x.test.ts", "src/y.ts")];
  const cfg = { workflows: ["ci"], minRedMinutes: 0, flakeIssue: { title: "Health: auto-revert declined a revert", labels: ["delivery-health"] } };
  // The verify run's log passes "y works" (#636's review: a verify run that never shows it passing says nothing of it).
  const logs = { [e.id]: TAP("x works", "test/x.test.ts"), [n.id]: both, [verify.id]: [...TAP("x works", "test/x.test.ts"), "2026-11-19T23:13:12.6Z ok 6 - y works"] };
  const gh = fakeGitHub([n, g, e], logs, { dispatched: [verify] });
  const lines = [];
  await check("o/r", cfg, { a: gh, now: NOW, apply: true, log: (l) => lines.push(l), source: async () => src() });
  assert.ok(lines.some((l) => /not blaming #11 for test\/x\.test\.ts :: x works/.test(l)), lines.join("\n"));
  assert.ok(lines.some((l) => /culprit #11 .*not reporting: passed when its workflow was dispatched at the same commit: a flake/.test(l)), lines.join("\n"));
  assert.ok(lines.some((l) => /not reported, a flake to fix: #11: `y works` \(test\/x\.test\.ts\) failed in main's `ci` \(https:\/\/x\/run\/\d+\) and passed when https:\/\/x\/run\/\d+ ran/.test(l)), lines.join("\n"));
  assert.ok(!gh.calls.some((c) => isReport(c)), "no report");
  const issue = gh.calls.find((c) => c[0] === "post" && c[1] === "/repos/o/r/issues");
  assert.equal(issue?.[2].title, cfg.flakeIssue.title);
  assert.deepEqual(issue[2].labels, ["delivery-health"]);
  assert.ok(issue[2].body.includes(FLAKE_MARKER) && /- #11: `y works`/.test(issue[2].body) && /- #11: `x works` \(test\/x\.test\.ts\) failed on main at e{9} .*, before #11's tree/.test(issue[2].body), issue[2].body);
  // "y works" fails again too: reproduced, so #11 is reverted as fast as before, and the body says so.
  const again = run({ event: "workflow_dispatch", head_branch: `auto-revert/verify-${"n".repeat(12)}`, head_sha: sha("n") });
  const live = fakeGitHub([n, g, e], { ...logs, [again.id]: both }, { dispatched: [again] });
  lines.length = 0;
  await check("o/r", cfg, { a: live, now: NOW, apply: true, log: (l) => lines.push(l), source: async () => src() });
  assert.ok(lines.some((l) => /culprit #11 .*: report$/.test(l)), lines.join("\n"));
  assert.ok(live.calls.some((c) => isReport(c)), "reported");
  const listed = live.calls.find((c) => c[0] === "post" && c[1] === "/repos/o/r/issues" && c[2].body.includes(FLAKE_MARKER))?.[2].body ?? "";
  assert.ok(/- #11: `x works`.*before #11's tree/.test(listed) && !/y works/.test(listed), `only the failure main already had is listed: ${listed}`);
  // Still running: it waits for the verify run rather than reporting on the failure main already had.
  assert.equal(reproducedNow({ failures: [{ confirmed: false, flake: false }] }).action, "wait");
});

test("flakeIssue: a new not reported is added to the one open issue by its title, once; none open, one is opened", async () => {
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
  // index: the run's cause branch's (by default its place among the five of a side); over: its own fields (when it was made).
  const causeRuns = cause.map(([c, failed, status = "completed", conclusion, index, over], i) => {
    const r = run({ ...BURST, event: "workflow_dispatch", head_branch: `auto-revert/verify-${c.repeat(12)}-cause-21-${index ?? i % 5 + 1}-${causeWf}`, head_sha: sha(c), status, conclusion: status === "completed" ? (conclusion ?? (failed ? "failure" : "success")) : null, ...over });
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
// A report this tool made: its issue or its comment on the culprit.
const isReport = (c) => c[0] === "post" && String(c[2]?.body ?? "").includes(REPORT_MARKER);
const writes = (gh) => gh.calls.filter((c) => !["get", "lines", "query"].includes(c[0]));
test("cause: a reproduced failure a later main run passed, at a commit with the culprit, is run at the culprit's parent and at the culprit, a pair at a time, not reported", async () => {
  // The reproduction rule holds first: before the verify run at the red commit fails it, the culprit waits, and no cause check runs.
  const unverified = rowsCase({ verified: false });
  let lines = await tick(unverified.gh);
  assert.ok(lines.some((l) => /culprit #21 .*report pending: not yet reproduced/.test(l)), lines.join("\n"));
  assert.ok(!writes(unverified.gh).some((c) => isReport(c) || /-cause-/.test(JSON.stringify(c))), "neither a report nor a cause check");
  // Reproduced, and passed at d since: a cause check, its first pair on branches of their own (#625), and no revert.
  const { gh, d } = rowsCase();
  lines = await tick(gh);
  assert.ok(lines.some((l) => l.includes(`culprit #21 "Promote releases (#21)": report pending: \`${ROWS}\` (test/rows.test.ts) passed in https://x/run/${d.id} at ddddddddd on main since, which contains #21; a cause check runs it at #21's parent (ggggggggg) and at #21 (ppppppppp)`)), lines.join("\n"));
  assert.ok(!writes(gh).some((c) => isReport(c)), "no report");
  const refs = writes(gh).filter((c) => c[1] === "/repos/o/r/git/refs").map((c) => plainPath(c[2].ref));
  assert.deepEqual(refs, [`refs/heads/auto-revert/verify-${"g".repeat(12)}-cause-21-1-burst`, `refs/heads/auto-revert/verify-${"p".repeat(12)}-cause-21-1-burst`]);
  assert.deepEqual(unGen(writes(gh).filter((c) => /dispatches$/.test(c[1]))[0][2]), { ref: `auto-revert/verify-${"g".repeat(12)}-cause-21-1-burst` });
  // A workflow that takes a repeat count and a file filter: one run at each commit, of the failing file only.
  const repeat = rowsCase();
  await tick(repeat.gh, { ...CAUSE_CFG, repeatInput: "repeat", testInput: "files" });
  assert.deepEqual(writes(repeat.gh).filter((c) => /dispatches$/.test(c[1])).map((c) => unGen(c[2])), [
    { ref: `auto-revert/verify-${"g".repeat(12)}-cause-21-1-burst`, inputs: { repeat: "5", files: "test/rows.test.ts" } },
    { ref: `auto-revert/verify-${"p".repeat(12)}-cause-21-1-burst`, inputs: { repeat: "5", files: "test/rows.test.ts" } },
  ]);
  // Runs at the parent already there (another culprit's at that commit are not): only the culprit's side is dispatched.
  const half = rowsCase({ cause: side("g", 0) });
  await tick(half.gh);
  assert.deepEqual([...new Set(writes(half.gh).filter((c) => /dispatches$/.test(c[1])).map((c) => c[2].ref.slice(0, 31)))], [`auto-revert/verify-${"p".repeat(12)}`]);
});

test("cause: a failure two red runs confirmed, which passed when its workflow ran again at the red commit, starts a cause check, not a report", async () => {
  const g = run({ ...BURST, conclusion: "success", head_sha: sha("g"), created_at: at(70) });
  const first = run({ ...BURST, head_sha: sha("p"), updated_at: at(30) });
  const red = run({ ...BURST, head_sha: sha("d"), updated_at: at(20) });
  const passed = run({ ...BURST, event: "workflow_dispatch", head_branch: `auto-revert/verify-${"d".repeat(12)}`, head_sha: sha("d"), conclusion: "success" });
  const fail = TAP(ROWS, "test/rows.test.ts");
  const gh = fakeGitHub([red, first, g], { [first.id]: fail, [red.id]: fail }, { dispatched: [passed] });
  const lines = await tick(gh);
  assert.ok(lines.some((l) => l.includes(`culprit #21 "Promote releases (#21)": report pending: \`${ROWS}\` (test/rows.test.ts) passed when its workflow ran again at ddddddddd; a cause check runs it`)), lines.join("\n"));
  assert.ok(!writes(gh).some((c) => isReport(c)), "no report");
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

// #644: a red job's log that couldn't be read (a 503) was kept in cache.jobs as the job's parse, so every later tick took it
// for the job's final answer and never found its failing tests. It is read again on the next tick.
test("main: a red job's log that can't be read on one tick is read again on the next, and its failing test is found", async () => {
  const dir = mkdtempSync(join(tmpdir(), "tick-"));
  try {
    const w = tickWorld({ ...tandemMain(), repo: "ourostack/flow-review" });
    const cache = join(dir, "c.json");
    const redLogs = new Set(w.ci.filter((r) => r.conclusion === "failure").map((r) => String(r.id * 10 + 2)));
    w.before = (m, p) => {
      const job = /\/actions\/jobs\/(\d+)\/logs$/.exec(p)?.[1];
      if (m === "GET" && redLogs.has(job)) throw new Error(`GET ${p}: HTTP 503: Service Unavailable`);
    };
    const one = await tickOf(w, cache);
    assert.ok(!one.lines.some((l) => /test\/x\.test\.ts "x works"/.test(l)), one.lines.join("\n"));
    w.before = null;
    const two = await tickOf(w, cache, { now: NOW + 5 * 60000 });
    assert.ok(two.calls["GET actions/jobs/N/logs"] >= 1, `read again\n${JSON.stringify(two.calls)}`);
    assert.ok(two.lines.some((l) => /test\/x\.test\.ts "x works": failing since b{9}/.test(l)), two.lines.join("\n"));
    const three = await tickOf(w, cache, { now: NOW + 10 * 60000 });
    assert.ok(!three.calls["GET actions/jobs/N/logs"], `a log once read is kept\n${JSON.stringify(three.calls)}`);
    // A cache written before the fix holds the unreadable parse: it is read again too.
    const kept = JSON.parse(readFileSync(cache, "utf8"));
    for (const id of redLogs) kept.jobs[id] = { tests: [], errors: [], unreadableLog: true, v: PARSE_VERSION };
    writeFileSync(cache, JSON.stringify(kept));
    const four = await tickOf(w, cache, { now: NOW + 15 * 60000 });
    assert.equal(four.calls["GET actions/jobs/N/logs"], redLogs.size, `an old unreadable parse is read again\n${JSON.stringify(four.calls)}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("laterPass: the failures judged together read a passing job's log once, each answered as alone", async () => {
  const red = run({ head_sha: sha("b") });
  const later = run({ head_sha: sha("n") });
  const job = "npm test (ubuntu-latest)";
  const f = (n) => ({ key: `test/${n}.test.ts :: ${n} works`, test: `${n} works`, file: `test/${n}.test.ts`, job });
  const [x, y, z] = [f("x"), f("y"), f("z")];
  const gh = fakeGitHub([], { [later.id]: ["not ok 3 - x works", "ok 4 - y works", "ok 5 - z works # SKIP"] }, { jobsOf: { [later.id]: [{ id: later.id * 10, name: "npm test (ubuntu-latest, 3/14)", status: "completed", conclusion: "success" }] } });
  let reads = 0;
  const lines = gh.lines;
  gh.lines = (p) => (reads++, lines(p));
  const cache = {};
  const also = [x, y, z];
  assert.equal(await laterPass("o/r", [later, red], red, x, { a: gh, cache, also }), null);
  assert.equal((await laterPass("o/r", [later, red], red, y, { a: gh, cache, also }))?.id, later.id);
  assert.equal(await laterPass("o/r", [later, red], red, z, { a: gh, cache, also }), null);
  assert.equal(reads, 1, "one log read for three failures");
});

test("cause: still running, it reports nothing and dispatches nothing again", async () => {
  // The parent passing so far: a parent that failed it would stop the check (#625).
  const { gh } = rowsCase({ cause: [...side("g", 0), ...side("p", 0, "in_progress")] });
  const lines = await tick(gh);
  assert.ok(lines.some((l) => /culprit #21 .*report pending: .*; its cause check is running$/.test(l)), lines.join("\n"));
  assert.deepEqual(writes(gh), [], "no revert, no dispatch, no branch deleted");
});

// 2026-12-03: every run of a cause check was cancelled, so it judged nothing; reading its verdict's key threw, and every check of a
// consuming app said "could not check" for six hours.
test("cause: a check whose runs were all cancelled judged nothing: it runs again a pair at a time, then is inconclusive, never a crash", async () => {
  const cancelled = (c, k) => Array.from({ length: k }, () => [c, false, "completed", "cancelled"]);
  const { gh } = rowsCase({ cause: [...cancelled("g", 5), ...cancelled("p", 5)] });
  const lines = await tick(gh);
  assert.ok(lines.some((l) => /culprit #21 .*report pending: .*its cause check at #21's parent .* judged nothing \(each run cancelled or failed on infrastructure only\), so it runs again$/.test(l)), lines.join("\n"));
  assert.deepEqual(writes(gh).filter((c) => /\/actions\/workflows\/[^/]+\/dispatches$/.test(c[1])).map((c) => plain(c[2].ref)), [`auto-revert/verify-${"g".repeat(12)}-cause-21-6-burst`, `auto-revert/verify-${"p".repeat(12)}-cause-21-6-burst`], "one more pair, on new branches");
  assert.ok(!writes(gh).some((c) => isReport(c)), "no report");
  const again = rowsCase({ cause: [...cancelled("g", 10), ...cancelled("p", 10)] });
  const said = await tick(again.gh);
  assert.ok(said.some((l) => /not reported, no cause found: #21/.test(l)), said.join("\n"));
  assert.ok(said.some((l) => /judged nothing in 10 and 10 runs/.test(l)), said.join("\n"));
  assert.ok(!writes(again.gh).some((c) => isReport(c) || /dispatches$/.test(c[1])), "no report, and no more runs");
});

test("an error judging one culprit or one workflow is said with its stack, and the rest are still judged", async () => {
  const { gh, causeRuns } = rowsCase({ cause: [...side("g", 0), ...side("p", 2)] });
  const get = gh.get;
  const live = `auto-revert/verify-${"g".repeat(12)}-cause-21-1-burst`;
  const pFailed = causeRuns.find((r) => r.head_sha === sha("p") && r.conclusion === "failure");
  gh.get = async (p) => {
    if (p.includes(`/actions/runs/${pFailed.id}/jobs`)) throw new TypeError("Cannot read properties of undefined (reading 'failure')");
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

test("cause: the parent failing 1 of 5 and the culprit 2 of 5 is a race on main: no report, and a line in the flake issue", async () => {
  const { gh, causeRuns } = rowsCase({ cause: [...side("g", 1), ...side("p", 2)] });
  const lines = await tick(gh);
  assert.ok(lines.some((l) => /culprit #21 .*not reporting: .*failed in 1 of 5 runs at #21's parent \(ggggggggg\) and in 2 of 5 runs at #21 \(ppppppppp\).*: a race on main, not #21's/.test(l)), lines.join("\n"));
  assert.ok(!writes(gh).some((c) => isReport(c) || c[2]?.body?.includes(REPORT_MARKER)), "no revert, no report");
  const issue = writes(gh).find((c) => c[1] === "/repos/o/r/issues");
  assert.ok(issue[2].body.includes(`- #21: \`${ROWS}\` (test/rows.test.ts) passed in`) && issue[2].body.includes(causeRuns[0].html_url) && issue[2].body.includes(causeRuns[5].html_url), issue[2].body);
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
  const sent = writes(old.gh).filter((c) => /dispatches$/.test(c[1])).map((c) => unGen(c[2])).filter((b) => /-cause-/.test(b.ref));
  assert.ok(sent.length && sent.every((b) => b.ref.endsWith(`-${tagged}`) && b.inputs.tests === "test/rows.test.ts" && b.inputs.jobs === "npm test (ubuntu-latest)"), JSON.stringify(sent));
  // Its own runs, on its own branches, decide it.
  const own = rowsCase({ cause: [...side("g", 0), ...side("p", 2)], causeWf: tagged });
  const lines = await tick(own.gh, cfg);
  assert.ok(lines.some((l) => /culprit #21 .*: report: .*so #21 caused it/.test(l)), lines.join("\n"));
});

test("cause: the parent passing 5 of 5 and the culprit failing reports it, and nothing is reverted", async () => {
  const { gh } = rowsCase({ cause: [...side("g", 0), ...side("p", 2)] });
  const lines = await tick(gh);
  assert.ok(lines.some((l) => /culprit #21 .*: report: .*failed in 0 of 5 runs at #21's parent \(ggggggggg\) and in 2 of 5 runs at #21 \(ppppppppp\).*, so #21 caused it/.test(l)), lines.join("\n"));
  assert.ok(writes(gh).some((c) => c[1] === "/repos/o/r/issues" && c[2].title === "Main red: #21 broke main's burst") && !writes(gh).some((c) => c[0] === "gql"), "reported, not reverted");
});

// #642: a parent run that didn't fail the key cleared it, whatever its log said. A parent run passes a key only with the proof
// a run needs to bound a range (ranThere: a TAP `ok`, or a list judge's clean row); without it the cause is unknown.
// #642's review: a verifyInput's `same` makes a retry's job and its first try one job for the parent's proof too, as for a
// verify run: main failed the test in its retry job, and the dispatched cause runs ran the shard under its first try's name.
test("main: a cause check with verifyInput's same proves the parent's pass in its first try's job, and reports", async () => {
  const jobsOf = {};
  const { gh, red, verify, d, g, causeRuns } = rowsCase({ cause: [...side("g", 0), ...side("p", 2)], jobsOf });
  const job = (r, name, conclusion) => [{ id: r.id * 10, name, status: "completed", conclusion, runner_id: 1, steps: [{ name: "npm test", conclusion }] }];
  jobsOf[red.id] = job(red, "Retry (s1) / Tests", "failure");
  jobsOf[g.id] = job(g, "Retry (s1) / Tests", "success");
  jobsOf[d.id] = job(d, "Retry (s1) / Tests", "success");
  jobsOf[verify.id] = job(verify, "Shard (s1) / Tests", "failure");
  for (const r of causeRuns) jobsOf[r.id] = job(r, "Shard (s1) / Tests", r.conclusion);
  const lines = [];
  const orig = console.log;
  console.log = (l) => lines.push(String(l));
  const prev = process.exitCode;
  CONFIG.repos["o/r"] = { ...CAUSE_CFG, verifyInput: { burst: { input: "jobs", same: "\\(([a-z0-9-]+)\\) / Tests$" } } };
  try {
    await main(["--self", "o/r", "--apply"], NOW, gh, { source: async () => rowsSrc() });
  } finally {
    console.log = orig;
    process.exitCode = prev;
    delete CONFIG.repos["o/r"];
  }
  assert.ok(lines.some((l) => /culprit #21 .*: report: .*so #21 caused it/.test(l)), lines.join("\n"));
});

test("main: a cause check clears the parent of a key only where the parent's log shows it passing; otherwise nothing is written", async () => {
  const unreadable = async function* () {
    throw new Error("HTTP 502");
  };
  // Each parent cause run's test job's log (null: the fixture's own, a TAP `ok` for the test).
  const cases = {
    "a row with a skip beside its pass": [["| test/rows.test.ts | 1 | 0 | 1 | 9 |"], false],
    "a log that never names the test": [["ok 1 - another test"], false],
    "a log that can't be read": [unreadable, false],
    "a TAP ok": [null, true],
    "a clean row": [["| test/rows.test.ts | 3 | 0 | 0 | 9 |"], true],
  };
  for (const [why, [log, reports]] of Object.entries(cases)) {
    const { gh, causeRuns } = rowsCase({ cause: [...side("g", 0), ...side("p", 2)] });
    const parents = new Set(causeRuns.filter((r) => r.head_sha === sha("g")).map((r) => r.id * 10));
    const own = gh.lines;
    gh.lines = (p) => {
      if (!log || !parents.has(Number(/jobs\/(\d+)\//.exec(p)[1]))) return own(p);
      gh.calls.push(["lines", p]);
      return typeof log === "function" ? log() : (async function* () { yield* log; })();
    };
    const lines = [];
    const orig = console.log;
    console.log = (l) => lines.push(String(l));
    const prev = process.exitCode;
    CONFIG.repos["o/r"] = CAUSE_CFG;
    try {
      await main(["--self", "o/r", "--apply"], NOW, gh, { source: async () => rowsSrc() });
    } finally {
      console.log = orig;
      process.exitCode = prev;
      delete CONFIG.repos["o/r"];
    }
    const issue = writes(gh).filter((c) => c[1] === "/repos/o/r/issues" && c[2].title === "Main red: #21 broke main's burst");
    const comment = writes(gh).filter((c) => c[1] === "/repos/o/r/issues/21/comments");
    if (reports) {
      assert.ok(lines.some((l) => /culprit #21 .*: report: .*so #21 caused it/.test(l)), `${why}\n${lines.join("\n")}`);
      assert.deepEqual([issue.length, comment.length], [1, 1], `${why}: reported`);
    } else {
      assert.ok(lines.some((l) => /culprit #21 .*not reporting: .*cause unknown: it isn't shown passing at #21's parent in 5 of 5 runs/.test(l)), `${why}\n${lines.join("\n")}`);
      assert.deepEqual(writes(gh), [], `${why}: no issue, no comment, no flake line`);
    }
  }
});


test("cause: a later green run at a commit before the culprit, or one that skipped the test, starts no cause check: the report goes ahead", async () => {
  const pass = { name: "npm test (ubuntu-latest, 3/14)", status: "completed", conclusion: "success" };
  // A bisect run at g, before #21 in commit order, though created after the red run.
  const bisect = run({ ...BURST, event: "workflow_dispatch", head_branch: `auto-revert/bisect-${"g".repeat(12)}`, head_sha: sha("g"), conclusion: "success" });
  const before = rowsCase({ later: null, extra: [bisect], jobsOf: { [bisect.id]: [{ ...pass, id: bisect.id * 10 }] } });
  let lines = await tick(before.gh);
  assert.ok(lines.some((l) => /culprit #21 .*: report$/.test(l)), lines.join("\n"));
  assert.ok(!writes(before.gh).some((c) => /-cause-/.test(JSON.stringify(c))), "no cause check");
  for (const later of [{ laterLog: [`ok 7 - ${ROWS} # SKIP`] }, { laterLog: ["Not run: 1 cases that failed on main's last two runs too:", `  test/rows.test.ts > ${ROWS}`, "| test/rows.test.ts | 3 | 0 | 1 | 9 |"] }, { job: "skipped" }, { laterLog: ["ok 7 - another test"] }]) {
    const { gh } = rowsCase(later);
    lines = await tick(gh);
    assert.ok(lines.some((l) => /culprit #21 .*: report$/.test(l)), `${JSON.stringify(later)}\n${lines.join("\n")}`);
    assert.ok(!writes(gh).some((c) => /-cause-/.test(JSON.stringify(c))), "no cause check");
  }
  // A known-failing list's judge, with no TAP: its row for the file it judged is the test run.
  const judged = rowsCase({ laterLog: ["| test/rows.test.ts | 3 | 0 | 0 | 9 |"] });
  lines = await tick(judged.gh);
  assert.ok(lines.some((l) => /culprit #21 .*report pending: .*a cause check runs it/.test(l)), lines.join("\n"));
});

test("lone: a burst red blamed only as the range's one pull request, which changed CI scripts and another test, blames nobody: a flake line, no report", async () => {
  // As it happened in a consuming app: the window test failed in the burst, again at the same commit, and the range's one
  // pull request had changed only a CI script and that script's own test.
  const ci = ["scripts/main-reopen.ts", "test/main-closed.test.ts"];
  const { gh, red } = rowsCase({ later: null });
  const lines = await tick(gh, CAUSE_CFG, ci);
  assert.ok(lines.some((l) => /culprit #21 .*not reporting: #21 was blamed only as the range's one pull request, and it changed only paths the test doesn't load \(scripts\/main-reopen\.ts, test\/main-closed\.test\.ts\)/.test(l)), lines.join("\n"));
  assert.ok(!writes(gh).some((c) => isReport(c) || /-cause-/.test(JSON.stringify(c))), "no report, no cause check");
  const issue = writes(gh).find((c) => c[1] === "/repos/o/r/issues");
  assert.ok(issue[2].body.includes(`- #21: \`${ROWS}\` (test/rows.test.ts) failed in main's \`burst\` (${red.html_url}) at ppppppppp and passed at ggggggggg; #21 was blamed only`), issue[2].body);
  // What the test's job runs isn't CI-only for it: its workflow, a local action it uses, a script a step runs. A change there
  // goes to a cause check.
  for (const runs of [".github/workflows/burst.yml", ".github/actions/setup-webkit/action.yml", "scripts/burst.mjs"]) {
    const own = rowsCase({ later: null });
    const said = await tick(own.gh, CAUSE_CFG, [runs]);
    assert.ok(said.some((l) => /culprit #21 .*report pending: .*only as the range's one pull request: nothing it changed reaches it; a cause check runs it/.test(l)), `${runs}\n${said.join("\n")}`);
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

test("lone: a culprit nothing of which reaches the failure is reported only when its parent passes every cause run and it fails one; a reachable one as before", async () => {
  const code = ["release/promote.ts"];
  // Reproducing at the culprit is not enough: the first pair of the 5 runs each side needs (#625), and no revert yet.
  const first = rowsCase({ later: null });
  let lines = await tick(first.gh, CAUSE_CFG, code);
  assert.ok(lines.some((l) => /culprit #21 .*report pending: #21 is blamed for .* only as the range's one pull request: nothing it changed reaches it; a cause check runs it at #21's parent \(g{9}\) and at #21 \(p{9}\)/.test(l)), lines.join("\n"));
  assert.equal(writes(first.gh).filter((c) => /dispatches$/.test(c[1])).length, 2);
  assert.ok(!writes(first.gh).some((c) => isReport(c)));
  // The parent passed 5 of 5 and the culprit failed 2: reverted.
  const caused = rowsCase({ later: null, cause: [...side("g", 0), ...side("p", 2)] });
  lines = await tick(caused.gh, CAUSE_CFG, code);
  assert.ok(lines.some((l) => /culprit #21 .*: report: .*failed in 0 of 5 runs at #21's parent .* and in 2 of 5 runs at #21 .*, so #21 caused it/.test(l)), lines.join("\n"));
  assert.ok(writes(caused.gh).some((c) => isReport(c)), "reported");
  // The parent failed it too: a race on main.
  const race = rowsCase({ later: null, cause: [...side("g", 1), ...side("p", 2)] });
  lines = await tick(race.gh, CAUSE_CFG, code);
  assert.ok(lines.some((l) => /culprit #21 .*not reporting: .*: a race on main, not #21's/.test(l)) && !writes(race.gh).some((c) => isReport(c)), lines.join("\n"));
  // A culprit that reaches one of its failures is reverted on reproducing, as before, though another failure in the run is
  // one nothing it changed reaches.
  const mixed = rowsCase({ later: null, also: TAP("a window opens", "test/window.test.ts") });
  lines = await tick(mixed.gh);
  assert.ok(lines.some((l) => /"a window opens": .*-> #21 \(the only pull request in the range/.test(l)) && lines.some((l) => /culprit #21 .*: report$/.test(l)), lines.join("\n"));
  // A culprit whose change the test imports is reverted on reproducing, with no cause check, as before.
  const reachable = rowsCase({ later: null });
  lines = await tick(reachable.gh);
  assert.ok(lines.some((l) => /-> #21 \(changed src\/rows\.ts, 1 reference from the failure/.test(l)) && lines.some((l) => /culprit #21 .*: report$/.test(l)), lines.join("\n"));
  assert.ok(writes(reachable.gh).some((c) => isReport(c)) && !writes(reachable.gh).some((c) => /-cause-/.test(JSON.stringify(c))));
});

test("earlier: a test that failed main's burst at a commit before the suspect's tree clears it, though the burst passed in between and the red is a bisect run's", async () => {
  // Main e, g, p (#21), d. The burst failed the window test at e, passed at g, then failed at p. The red at e is a bisect run,
  // dispatched after g's run: neither a push run nor created before the range began, so it was never read, and #21, whose
  // change the test imports, was blamed.
  const earlier = (c, over = {}) => run({ ...BURST, event: "workflow_dispatch", head_branch: `auto-revert/bisect-${c.repeat(12)}`, head_sha: sha(c), created_at: at(40), updated_at: at(35), ...over });
  const e = earlier("e");
  const cleared = rowsCase({ later: null, extra: [e], extraLogs: { [e.id]: TAP(ROWS, "test/rows.test.ts") } });
  let lines = await tick(cleared.gh);
  assert.ok(lines.some((l) => new RegExp(`culprit #21 .*not reporting: it failed the same way on main before #21: https://x/run/${e.id} \\(e{9}`).test(l)), lines.join("\n"));
  assert.ok(!writes(cleared.gh).some((c) => isReport(c) || /-cause-/.test(JSON.stringify(c))), "no report, no cause check");
  const issue = writes(cleared.gh).find((c) => c[1] === "/repos/o/r/issues");
  assert.ok(issue[2].body.includes(`- #21: \`${ROWS}\` (test/rows.test.ts) failed on main at eeeeeeeee (https://x/run/${e.id}), before #21's tree, so main already had it and #21 isn't blamed`), issue[2].body);
  // A red at a commit that isn't before #21's tree (not on main's first-parent line) clears nothing.
  const z = earlier("z", { run_number: 1 });
  const elsewhere = rowsCase({ later: null, extra: [z], extraLogs: { [z.id]: TAP(ROWS, "test/rows.test.ts") } });
  lines = await tick(elsewhere.gh);
  assert.ok(lines.some((l) => /culprit #21 .*: report$/.test(l)) && writes(elsewhere.gh).some((c) => isReport(c)), lines.join("\n"));
  // #21 changed the failing test: still blamed, as before.
  const ownE = earlier("e");
  const changed = rowsCase({ later: null, extra: [ownE], extraLogs: { [ownE.id]: TAP(ROWS, "test/rows.test.ts") } });
  lines = await tick(changed.gh, CAUSE_CFG, ["test/rows.test.ts"]);
  assert.ok(lines.some((l) => /-> #21 \(changed test\/rows\.test\.ts, which the failure names/.test(l)) && lines.some((l) => /culprit #21 .*: report$/.test(l)) && writes(changed.gh).some((c) => isReport(c)), lines.join("\n"));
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
  const causeRuns = cause.map(([c, failed, pr = 11]) => {
    const r = run({ event: "workflow_dispatch", head_branch: `auto-revert/verify-${c.repeat(12)}-cause-${pr}-1-ci`, head_sha: sha(c), conclusion: failed ? "failure" : "success" });
    if (failed) logs[r.id] = fail;
    return r;
  });
  return fakeGitHub([red, g], logs, { dispatched: [verify, ...causeRuns] });
}
const pickTick = async (gh, over = {}) => {
  const lines = [];
  await check("o/r", PICK_CFG, { a: gh, now: NOW, apply: true, log: (l) => lines.push(l), source: async () => src(over) });
  return lines;
};

test("picked: a reproduced culprit picked from several runs once at its parent and once at it, not an issue", async () => {
  const gh = pickCase();
  const lines = await pickTick(gh);
  assert.ok(lines.some((l) => /culprit #11 "Breaks y \(#11\)": report pending: #11 was picked from 3 pull requests in the range \(changed src\/y\.ts, 2 references from the failure\); a cause check runs it at #11's parent \(g{9}\) and at #11 \(b{9}\)$/.test(l)), lines.join("\n"));
  assert.deepEqual(writes(gh).filter((c) => /dispatches$/.test(c[1])).map((c) => plain(c[2].ref)), [`auto-revert/verify-${"g".repeat(12)}-cause-11-1-ci`, `auto-revert/verify-${"b".repeat(12)}-cause-11-1-ci`]);
  assert.ok(!writes(gh).some((c) => isReport(c) || c[1] === "/repos/o/r/issues"), "neither a report nor an issue yet");
});

test("picked: passing at its parent and failing at it reports the pick; failing at its parent too, or passing at both, opens the issue", async () => {
  const caused = pickCase([["g", false], ["b", true]]);
  let lines = await pickTick(caused);
  assert.ok(lines.some((l) => /culprit #11 .*: report: #11 was picked from 3 .*failed in 0 of 1 run at #11's parent \(g{9}\) and in 1 of 1 run at #11 \(b{9}\).*, so #11 caused it/.test(l)), lines.join("\n"));
  assert.ok(writes(caused).some((c) => isReport(c)), "reported");
  for (const cause of [[["g", true], ["b", true]], [["g", false], ["b", false]]]) {
    const gh = pickCase(cause);
    lines = await pickTick(gh);
    assert.ok(lines.some((l) => /culprit #11 .*: a suspect issue: #11 was picked from 3 pull requests in the range .*at #11's parent/.test(l)), lines.join("\n"));
    assert.ok(!writes(gh).some((c) => isReport(c)) && writes(gh).some((c) => c[1] === "/repos/o/r/issues"), "a suspect issue, no report");
  }
});

// A consuming app, 2026-12-28: a pick was cleared, and nothing named the others that were as close to the failure.
test("picked: a suspect issue names the others tied with it, and the older ones first when the failure was already there", async () => {
  // #12 changes src/y.ts too, so it ties with #11 and is picked, as the newer.
  const tied = COMMITS.map((c) => (c.pr === 12 ? { ...c, files: ["src/y.ts"] } : c));
  const commits = async (base, head) => {
    const order = tied.map((c) => c.sha);
    return tied.slice(order.indexOf(head), base === sha("g") ? order.length : order.indexOf(base));
  };
  for (const [failed, says] of [[true, /Look at these first: #11\. /], [false, /As close to a failure above as #12, and not checked on their own for it: #11\./]]) {
    const gh = pickCase([["b", failed, 12], ["u", failed, 12]]);
    await pickTick(gh, { commits });
    const made = writes(gh).filter((c) => c[1] === "/repos/o/r/issues");
    assert.equal(made.length, 1);
    assert.match(made[0][2].title, /#12 is one suspect/);
    assert.match(made[0][2].body, says);
    assert.ok(!writes(gh).some((c) => isReport(c)), "nobody is reported");
  }
  // A failure left out before the check, as main already had it, names nobody.
  const posts = [];
  const f = (key, prs) => ({ failure: { key, test: key, file: "test/x.test.ts" }, first: { html_url: "u", head_sha: sha("n") }, base: { html_url: "u", head_sha: sha("g") }, prs: 3, blame: { pr: 12, ties: prs.map((pr) => ({ pr })) } });
  const whole = { pr: 12, failures: [f("had", [13, 12]), f("new", [12, 11])] };
  await suspectIssue("o/r", whole, "why", { run: { name: "ci", html_url: "u" }, before: ["new"], judged: { ...whole, failures: [whole.failures[1]] }, apply: true, log() {}, lists: null, a: { get: async () => [], post: async (p, b) => (posts.push(b), {}) } });
  assert.match(posts[0].body, /Look at these first: #11\. /);
  assert.doesNotMatch(posts[0].body, /#13/);
  const ties = [30, 29, 28].map((pr) => ({ pr }));
  const c = (over = {}) => ({ pr: 29, failures: [{ failure: { key: "a" }, blame: { pr: 29, ties, ...over } }] });
  assert.deepEqual(otherSuspects(c(), ["a"]).map((l) => l.match(/#\d+/g)), [["#28", "#29"]], "a newer one can't have broken what was already there");
  assert.equal(otherSuspects(c({ ties: [{ pr: 29 }] })).length, 0);
  assert.equal(otherSuspects(c({ ties: undefined })).length, 0);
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
  // The refusal's own headers name the reset, whatever /rate_limit shows: it can be the reset of GitHub's other count.
  await untilReset(Object.assign(refused(), { resetAt: NOW + 60000 }), { ...opts, deadline: NOW + 10 * 60000 });
  assert.equal(slept[1], 60000 + 1000);
});

test("rate limit: a refusal's headers give the reset once its count is spent, and a minute on for a secondary limit or no headers", () => {
  const said = (left) => `HTTP/2.0 403 Forbidden\r\nX-Ratelimit-Remaining: ${left}\r\nX-Ratelimit-Reset: ${NOW / 1000 + 240}\r\n\r\n{"message":"x"}`;
  assert.equal(resetIn(said(0), NOW), NOW + 240000);
  assert.equal(resetIn(said(12), NOW), NOW + 60000);
  assert.equal(resetIn(undefined, NOW), NOW + 60000);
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
const scanTick = async (gh, cfg = {}) => {
  const lines = [];
  await check("o/r", { ...SCAN_CFG, ...cfg }, { a: gh, now: NOW, apply: true, log: (l) => lines.push(l), source: async () => scanSrc() });
  return lines;
};

test("scan: a reproduced failure nothing in its range of several reaches runs its workflow once at each commit inside the range", async () => {
  const gh = scanCase();
  const lines = await scanTick(gh, { minRedMinutes: 60 });
  assert.ok(lines.some((l) => /"chats open in the real window": failing since n{9} .*unattributed: no pull request in the range touches what it reaches/.test(l)), lines.join("\n"));
  assert.ok(lines.some((l) => /dispatch ci\.yml once at each of 5 commits from #1 to #5, to find where it began/.test(l)), lines.join("\n"));
  assert.deepEqual(writes(gh).filter((c) => /dispatches$/.test(c[1])).map((c) => c[2].ref), ["b", "d", "k", "e", "s"].map((c) => `auto-revert/bisect-${c.repeat(12)}`));
  assert.ok(!writes(gh).some((c) => isReport(c) || c[1] === "/repos/o/r/issues"), "neither a report nor an issue");
  // Once they ran, the range is the one merge that broke it, and its cause check judges that; none is dispatched again.
  const again = scanCase({ bisect: [["b", false], ["d", false], ["k", true], ["e", true], ["s", true]] });
  const said = await scanTick(again);
  assert.ok(said.some((l) => /culprit #3 .*report pending: .*a cause check runs it at #3's parent \(d{9}\) and at #3 \(k{9}\)/.test(l)), said.join("\n"));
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
    [g.id]: [{ id: 7, name: "npm test (ubuntu-latest, 3/14)", status: "completed", conclusion: "success", runner_id: 1, steps: [{ name: "npm test", conclusion: "success" }] }, { id: 8, name: "journeys (ubuntu-latest, 2/10)", status: "completed", conclusion: "success", runner_id: 1, steps: [{ name: "journeys", conclusion: "success" }] }],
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

// A consuming app, 2026-12-28: one merge broke many tests, and an open fix for one of them held the report on all of them. A
// pull request about something else, whose title had the word "fix" in it, held another report.
test("guards: an open fix holds only the failures it names, and a pull request that only mentions the culprit is no fix", () => {
  const failing = (file, over = {}) => ({ prs: 1, confirmed: true, failure: { file, job: "npm test", key: file }, ...over });
  const c = { pr: 11, sha: sha("b"), confirmed: true, failures: [failing("test/a.test.ts"), failing("test/b.test.ts", { confirmed: false })] };
  const one = [{ number: 71, title: "Chats open again", body: "test/a.test.ts", labels: [{ name: "fixes-main" }] }];
  const left = unfixed(c, one);
  assert.deepEqual(left.c.failures.map((x) => x.failure.file), ["test/b.test.ts"]);
  assert.deepEqual(left.held.map((y) => y.fix.number), [71]);
  assert.equal(left.c.confirmed, false, "only the failure that is being fixed had reproduced");
  assert.equal(decide(left.c, { minutes: 0, minRedMinutes: 0, openPrs: left.openPrs }).action, "wait");
  // Naming the culprit or the job they share as well doesn't make it a fix for the other file.
  for (const more of ["broken by #11", "in npm test"]) {
    const u = unfixed(c, [{ ...one[0], title: "Fix chats", body: `test/a.test.ts, ${more}` }]);
    assert.deepEqual(u.c.failures.map((x) => x.failure.file), ["test/b.test.ts"], more);
    assert.equal(decide({ ...u.c, confirmed: true }, { minutes: 0, minRedMinutes: 0, openPrs: u.openPrs }).action, "report", more);
  }
  // One that names only the job is for all of it, and so is a revert of the culprit that names one test.
  for (const all of [{ body: "npm test" }, { title: "Revert the change", body: "#11 broke test/a.test.ts" }, { title: "app: revert the change (#11)" , body: "test/a.test.ts" }]) {
    const prs = [{ ...one[0], ...all }], u = unfixed(c, prs);
    assert.equal(u.c, c);
    assert.match(decide(u.c, { minutes: 0, minRedMinutes: 0, openPrs: u.openPrs }).reason, /#71/);
  }
  const both = [{ ...one[0], body: "test/a.test.ts test/b.test.ts" }];
  assert.equal(decide(unfixed(c, both).c, { minutes: 0, minRedMinutes: 0, openPrs: both }).reason, "a fix PR is already open (#71)");
  assert.equal(unfixed(c, []).c, c);
  // A revert of something else is for the file it names, and a fix for a file and a job with no file holds both.
  assert.deepEqual(unfixed(c, [{ ...one[0], title: "Revert #9" }]).c.failures.map((x) => x.failure.file), ["test/b.test.ts"]);
  const named = { prs: 1, confirmed: true, failure: { job: "test", key: "test" } };
  assert.deepEqual(unfixed({ ...c, failures: [c.failures[0], named] }, one).c.failures, [named], "a path under test/ doesn't name the job called test");
  assert.deepEqual(unfixed({ ...c, failures: [...c.failures, named] }, [{ ...one[0], body: "test/a.test.ts and the test job" }]).c.failures.map((x) => x.failure.file), ["test/b.test.ts"]);
  const lint = { prs: 1, confirmed: true, failure: { job: "lint", key: "lint" } };
  assert.deepEqual(unfixed({ ...c, failures: [...c.failures, lint] }, [{ ...one[0], body: "Fixes test/a.test.ts and the lint job" }]).c.failures.map((x) => x.failure.file), ["test/b.test.ts"]);

  const about = (title, over = {}) => fixPrOpen([{ number: 8, title, body: "#11 merged at noon", head: { ref: "lane/x" }, ...over }], { number: 11 }, sha("b"))?.number;
  assert.equal(about("Show who can fix a build"), undefined);
  for (const title of ["Fix the chats journey", "Fixes main: chats open again", "app(ui): repair the header", "Chats: a fix for #11", "Revert the header change"]) assert.equal(about(title), 8, title);
  assert.equal(about("Chats open again", { labels: [{ name: "fixes-main" }] }), 8);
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
  assert.equal(decide(c, { minutes: 0, minRedMinutes: 0, openPrs: fixing }).reason, "a fix PR is already open (#71)");
  assert.equal(decide(c, { minutes: 0, minRedMinutes: 0, openPrs: [{ ...fixing[0], labels: [] }] }).action, "report");
  // Not labelled fixes-main, or naming another test: the scan goes ahead.
  for (const other of [{ title: "Fix the chats journey", body: "test/chats.test.ts", labels: [] }, { title: "Fix mail", body: "test/mail.test.ts", labels: [{ name: "fixes-main" }] }]) {
    const gh = scanCase({ open: [{ number: 72, ...other, head: { ref: "lane/x" } }] });
    await scanTick(gh);
    assert.ok(writes(gh).some((c) => /bisect-/.test(JSON.stringify(c))), JSON.stringify(other));
  }
});

// A consuming app's six bisect runs at once held 144 queued hosted jobs while its runners were short (2026-12-04).
const probeRun = (status = "in_progress") => run({ event: "workflow_dispatch", head_branch: `auto-revert/verify-${"z".repeat(12)}-cause-9-1-ci`, head_sha: sha("z"), status, conclusion: status === "completed" ? "success" : null });
const dispatchedRefs = (gh) => writes(gh).filter((c) => /dispatches$/.test(c[1])).map((c) => plain(c[2].ref));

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
  // Its pair (one run at each side, #625) needs 2 of a cap of 2: with one going it waits, and with none going it goes.
  const causeRuns = async (inflight, maxProbes = 2) => {
    const one = scanCase({ bisect: [["b", false], ["d", false], ["k", true], ["e", true], ["s", true]], inflight });
    await check("o/r", { ...SCAN_CFG, maxProbes }, { a: one, now: NOW, apply: true, log() {}, source: async () => scanSrc() });
    return writes(one).filter((c) => /dispatches$/.test(c[1]) && /-cause-/.test(c[2].ref)).length;
  };
  assert.equal(await causeRuns([probeRun()]), 0, "1 going and 10 more: over the cap");
  assert.equal(await causeRuns([]), 2, "one pair");
  assert.equal(await causeRuns([], 0), 0, "maxProbes 0 dispatches none");
});

// The lead's ruling (2026-12-04): a consuming app's proof run and two cause checks held 69 running jobs while its release's
// plan and build-and-sign sat queued. While a release job waits for a runner, nothing is dispatched.
test("check: while a yieldTo workflow's job waits for a runner, the tick dispatches nothing; once its jobs run, it dispatches again", async () => {
  const g = run({ conclusion: "success", head_sha: sha("g") });
  const n = run({ head_sha: sha("n") });
  const release = run({ name: "release main", workflow_id: 9, path: ".github/workflows/release-main.yml", status: "in_progress", conclusion: null });
  const tick = async (jobs, over = {}, newer = [], past20 = false) => {
    const gh = fakeGitHub([n, g], { [n.id]: TAP("x works", "test/x.test.ts") }, { jobsOf: { [release.id]: jobs } });
    const get = gh.get;
    const all = [...newer, { ...release, ...over }];
    gh.get = async (p) => {
      if (!p.includes("/workflows/release-main.yml/runs")) return get(p);
      const status = /[?&]status=(\w+)/.exec(p)?.[1];
      return { workflow_runs: status ? all.filter((r) => r.status === status) : past20 ? all.slice(0, 20) : all };
    };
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
  // One release run at a time, the newest push's pending in its group behind it: that one waits for the group, not a runner.
  const behind = [{ ...release, id: release.id + 1, status: "pending" }];
  assert.deepEqual((await tick([{ id: 2, name: "build-and-sign (macos-latest)", status: "in_progress", conclusion: null }], {}, behind)).refs, [`auto-revert/verify-${"n".repeat(12)}`], "a run pending behind one whose jobs run: the verify run goes");
  assert.deepEqual((await tick([], { status: "queued" }, behind)).refs, [], "behind one queued for a runner: nothing goes");
  // 19 runs a newer push replaced push the running one off the newest 20: it's read by status.
  const replaced = Array.from({ length: 19 }, (_, i) => ({ ...release, id: release.id + 100 + i, status: "completed", conclusion: "cancelled" }));
  const past = [{ ...release, id: release.id + 200, status: "pending" }, ...replaced];
  assert.deepEqual((await tick([{ id: 2, name: "build-and-sign (macos-latest)", status: "in_progress", conclusion: null }], {}, past, true)).refs, [`auto-revert/verify-${"n".repeat(12)}`], "a running one past the newest 20 still counts");
  assert.deepEqual((await tick([{ id: 2, name: "build-and-sign (macos-latest)", status: "queued", conclusion: null }], {}, past, true)).refs, [], "and its queued job still holds them");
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
  await dispatchCause("o/r", red, [{ sha: parent, i: 2 }, { sha: culprit, i: 2 }], 11033, { n: 2, cfg, named, apply: true, a, log: (l) => lines.push(l), now: NOW });
  const jobs = "npm test (windows-latest)\nrich, rich menu (windows-latest)";
  const sent = posts.filter(([p]) => p.endsWith("/ci.yml/dispatches")).map(([, b]) => unGen(b));
  assert.deepEqual(sent, [
    { ref: causeBranch(parent, 11033, 2, "ci"), inputs: { jobs } }, { ref: causeBranch(parent, 11033, 2, "ci") },
    { ref: causeBranch(culprit, 11033, 2, "ci"), inputs: { jobs } },
  ], "one try at each side, on its branch");
  assert.ok(lines[0].includes("its failed jobs only (npm test (windows-latest); rich, rich menu (windows-latest))"), lines[0]);
  assert.ok(lines.some((l) => l.includes(`ci.yml on ${causeBranch(parent, 11033, 2, "ci", causeGen(NOW))} takes no jobs input yet: dispatched without it`)), lines.join("\n"));
  // A bisect run takes them too, and the parent's, from before the input, runs whole.
  posts.length = 0;
  await dispatchScan("o/r", red, [{ sha: culprit, pr: 5 }, { sha: parent, pr: 4 }], { apply: true, a, log() {}, named });
  assert.deepEqual(posts.filter(([p]) => p.endsWith("/dispatches")).map(([, b]) => b), [{ ref: `auto-revert/bisect-${culprit.slice(0, 12)}`, inputs: { jobs } }, { ref: `auto-revert/bisect-${parent.slice(0, 12)}`, inputs: { jobs } }, { ref: `auto-revert/bisect-${parent.slice(0, 12)}` }]);
  posts.length = 0;
  await dispatchScan("o/r", red, [{ sha: culprit, pr: 5 }], { apply: true, a, log() {} });
  assert.deepEqual(posts.filter(([p]) => p.endsWith("/dispatches")).map(([, b]) => b), [{ ref: `auto-revert/bisect-${culprit.slice(0, 12)}` }], "no verifyInput: whole, as before");
  // Any refusal but "Unexpected inputs" is no fallback: it stays the dispatch's error, as before.
  const other = { post: async (p) => { if (p.endsWith("/dispatches")) throw new Error(`POST ${p}: Workflow does not have 'workflow_dispatch' trigger (HTTP 422)`); return {}; } };
  await assert.rejects(dispatchCause("o/r", red, [{ sha: culprit, i: 1 }], 11033, { n: 1, cfg, named, apply: true, a: other, log() {} }), /workflow_dispatch' trigger/);
});

// A consuming app's WebKit burst takes no jobs input: each probe of a red burst ran the whole burst, 38 jobs, and two held 75
// of the repository's 245 running jobs (2026-12-05). A workflow in `filesOnly` is given the failing tests' files alone.
test("a filesOnly workflow's verify, cause and bisect runs are given the failing tests' files alone; one from before the input runs whole", async () => {
  const red = { path: ".github/workflows/webkit-burst.yml", name: "webkit burst", head_sha: "r".repeat(40) };
  const cfg = { filesInput: "tests", filesOnly: ["webkit-burst"] };
  const failures = [{ job: "webkit burst", test: "drag", file: "test/b-window.test.ts" }, { job: "webkit burst", test: "drop", file: "test/a-window.test.ts" }];
  const files = namedFiles(cfg, failures);
  assert.equal(namedJobs(cfg, red, failures), null, "no jobs input");
  assert.ok(takesFiles(cfg, red) && !takesFiles(cfg, { path: ".github/workflows/ci.yml" }) && !takesFiles({ filesInput: "tests" }, red));
  const parent = "p".repeat(40), culprit = "c".repeat(40);
  const posts = [];
  // The parent's webkit-burst.yml is from before it took `tests`: GitHub refuses the input there.
  const a = {
    post: async (p, b) => {
      posts.push([p, b]);
      if (p.endsWith("/dispatches") && b.inputs?.tests !== undefined && b.ref.includes(parent.slice(0, 12))) throw new Error(`POST ${p}: Unexpected inputs provided: ["tests"] (HTTP 422)`);
      return {};
    },
  };
  const sent = () => posts.filter(([p]) => p.endsWith("/webkit-burst.yml/dispatches")).map(([, b]) => unGen(b));
  const tests = "test/a-window.test.ts test/b-window.test.ts";
  const scanned = bisectBranch(culprit, files).ref;
  await dispatchScan("o/r", red, [{ sha: culprit, pr: 5 }, { sha: parent, pr: 4 }], { apply: true, a, log() {}, files, alone: takesFiles(cfg, red) });
  assert.deepEqual(sent(), [{ ref: scanned, inputs: { tests } }, { ref: bisectBranch(parent, files).ref, inputs: { tests } }, { ref: bisectBranch(parent, files).ref }]);
  assert.equal(scanned, `auto-revert/bisect-${culprit.slice(0, 12)}-files-test+a-window.test.ts,test+b-window.test.ts`, "its branch names its files, so it judges only those");
  posts.length = 0;
  await dispatchCause("o/r", red, [{ sha: culprit, i: 1 }], 7, { n: 1, cfg, files, apply: true, a, log() {} });
  assert.deepEqual(sent(), [{ ref: causeBranch(culprit, 7, 1, causeWf(red, files)), inputs: { tests } }]);
  posts.length = 0;
  await dispatchVerify("o/r", red, { apply: true, a, log() {}, files, alone: true });
  assert.deepEqual(sent(), [{ ref: verifyBranch(red.head_sha), inputs: { tests } }]);
  // Not in filesOnly: whole runs, as before.
  posts.length = 0;
  await dispatchScan("o/r", red, [{ sha: culprit, pr: 5 }], { apply: true, a, log() {}, files });
  await dispatchCause("o/r", red, [{ sha: culprit, i: 1 }], 7, { n: 1, cfg: { filesInput: "tests" }, files, apply: true, a, log() {} });
  await dispatchVerify("o/r", red, { apply: true, a, log() {}, files });
  assert.deepEqual(sent(), [{ ref: `auto-revert/bisect-${culprit.slice(0, 12)}` }, { ref: causeBranch(culprit, 7, 1, "webkit-burst") }, { ref: verifyBranch(red.head_sha) }]);
});

// A cause check runs once at each commit with the failing files repeated only when every failure is a test in a file: a job's
// own failure repeats only by running the workflow again, and one run would try it once (63dc56ab, 2026-12-03).
test("causeRepeats: one run of n repeats only for test failures in files; a commit from before the repeats gets single tries, one at a time", async () => {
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
  const deleted = [];
  a.del = async (p) => deleted.push(p);
  await dispatchCause("o/r", red, [{ sha: parent, i: 1, repeat: true }, { sha: culprit, i: 1, repeat: true }], 7, { n: 3, cfg, tests: ["test/a.test.ts"], named, apply: true, a, log: (l) => lines.push(l) });
  const sent = posts.filter(([p]) => p.endsWith("/dispatches")).map(([, b]) => unGen(b));
  const jobs = "npm test (windows-latest)";
  assert.deepEqual(sent, [
    { ref: causeBranch(parent, 7, 1, "ci"), inputs: { repeat: "3", tests: "test/a.test.ts", jobs } },
    { ref: causeBranch(parent, 7, 2, "ci"), inputs: { jobs } },
    { ref: causeBranch(culprit, 7, 1, "ci"), inputs: { repeat: "3", tests: "test/a.test.ts", jobs } },
  ], "one run of 3 repeats at the culprit; at the parent, refused, one try of its failed jobs on the next branch, not 3 at once");
  assert.deepEqual(deleted.map(plainPath), [`/repos/o/r/git/refs/heads/${causeBranch(parent, 7, 1, "ci")}`], "the refused branch made no run: deleted, so it never reads as one in flight");
  assert.match(lines[0], /dispatch ci\.yml once with 3 repeats at each of p{9} and c{9} \(test\/a\.test\.ts\)/);
  assert.ok(lines.some((l) => l.includes(`ci.yml at ${parent.slice(0, 9)} takes no repeat input yet: single tries there instead, one at a time`)), lines.join("\n"));
  // Without repeat: one try on its branch, never the repeats or the files.
  posts.length = 0;
  await dispatchCause("o/r", red, [{ sha: culprit, i: 3 }], 7, { n: 2, cfg, tests: ["test/a.test.ts"], named, apply: true, a, log() {} });
  assert.deepEqual(posts.filter(([p]) => p.endsWith("/dispatches")).map(([, b]) => unGen(b)), [{ ref: causeBranch(culprit, 7, 3, "ci"), inputs: { jobs } }]);
});

// #558's review: a side of n single tries (a commit that refused the repeats) needs all n, even beside a side of one run.
test("causeVerdict: each side needs its own count of runs, so one passing try of n never clears a parent", () => {
  const pass = (id) => ({ run: { id, html_url: `u${id}` }, keys: new Set(), passes: new Set(["test/a.test.ts :: x works"]) });
  const fail = (id) => ({ run: { id, html_url: `u${id}` }, keys: new Set(["test/a.test.ts :: x works"]) });
  const keys = ["test/a.test.ts :: x works"];
  assert.equal(causeVerdict(keys, [pass(1)], [fail(2)], [5, 1]).verdict, "inconclusive", "the parent's n tries: 1 of 5 listed");
  assert.equal(causeVerdict(keys, [pass(1), pass(3), pass(4), pass(5), pass(6)], [fail(2)], [5, 1]).verdict, "caused");
  assert.equal(causeVerdict(keys, [pass(1)], [fail(2)], [1, 1]).verdict, "caused", "both sides repeated in one run");
  assert.equal(causeVerdict(keys, [pass(1)], [fail(2)], 1).verdict, "caused", "one count for both, as before");
  assert.equal(causeVerdict(keys, [fail(1)], [fail(2)], [5, 1]).verdict, "race");
  // #642: a parent run that didn't fail the key but whose log doesn't show it passing proves nothing.
  const unproven = { run: { id: 7, html_url: "u7" }, keys: new Set() };
  const v = causeVerdict(keys, [pass(1), unproven], [fail(2)], [2, 1]);
  assert.deepEqual([v.verdict, v.unproven.map((r) => r.id)], ["unknown", [7]]);
  // A key a parent run failed (a race) doesn't outrank one the parent can't yet be shown to pass, which may prove caused.
  const other = "test/b.test.ts :: y works";
  const both = { run: { id: 8, html_url: "u8" }, keys: new Set([keys[0], other]) };
  const raceOnB = { run: { id: 9, html_url: "u9" }, keys: new Set([other]) };
  assert.equal(causeVerdict([...keys, other], [raceOnB], [both], 1).verdict, "unknown");
  assert.equal(causeVerdict([...keys, other], [{ ...raceOnB, passes: new Set(keys) }], [both], 1).verdict, "caused");
});

// #625's helpers: a cause branch of culprit #21's for burst, at a commit by its letter, and the workflow dispatches sent.
// With `t`, the branch of the generation a tick at `t` makes (causeGen); without, one made before generations.
const cref = (c, i, t = null) => `auto-revert/verify-${c.repeat(12)}-cause-21-${i}-${t == null ? "" : `${causeGen(t)}-`}burst`;
const sentOf = (gh) => writes(gh).filter((c) => /dispatches$/.test(c[1])).map((c) => unGen(c[2]));
// Each cause branch's whole name as sent, generation and all.
const sentRefs = (gh) => writes(gh).filter((c) => /dispatches$/.test(c[1]) && c[2].ref?.includes("-cause-")).map((c) => c[2].ref);
// The repository's verify branches, as GitHub lists them (a function: its own answer, or a throw).
const withCauseRefs = (gh, names) => Object.assign(gh, { get: ((get) => async (p) => {
  if (!p.includes("/git/matching-refs/heads/auto-revert/verify-")) return get(p);
  gh.calls.push(["get", p]);
  return typeof names === "function" ? names() : names.map((n) => ({ ref: `refs/heads/${n}` }));
})(gh.get) });
const pass = (c, i) => [c, false, "completed", undefined, i];
const fail = (c, i) => [c, true, "completed", undefined, i];
const cancel = (c, i) => [c, false, "completed", "cancelled", i];
const going = (c, i) => [c, false, "in_progress", undefined, i];
// One tick of main --self o/r --apply with `cfg` as its row.
const mainTick = async (gh, cfg = CAUSE_CFG) => {
  const lines = [];
  const orig = console.log;
  console.log = (l) => lines.push(String(l));
  const prev = process.exitCode;
  CONFIG.repos["o/r"] = cfg;
  try {
    await main(["--self", "o/r", "--apply"], NOW, gh, { source: async () => rowsSrc() });
  } finally {
    console.log = orig;
    process.exitCode = prev;
    delete CONFIG.repos["o/r"];
  }
  return lines;
};

// #558's review: with repeatInput, a parent that refused the repeats got 5 single tries. One of them passing, the other four
// not listed yet, never reads as "caused" beside the culprit's one run of repeats.
test("cause: with repeatInput, a side of n single tries needs all n, by its branches; a side of one run of repeats needs one", async () => {
  const cfg = { ...CAUSE_CFG, repeatInput: "repeat", testInput: "tests" };
  const withRefs = (gh, counts) => Object.assign(gh, { get: ((get) => async (p) => {
    if (p.endsWith("/git/matching-refs/heads/auto-revert/verify-")) {
      return Object.entries(counts).flatMap(([k, n]) => Array.from({ length: n }, (_, i) => ({ ref: `refs/heads/auto-revert/verify-${k.repeat(12)}-cause-21-${i + 1}-burst` })));
    }
    const m = /\/git\/matching-refs\/heads\/auto-revert\/verify-(\w)\w{11}-cause-21-$/.exec(p);
    if (m) return Array.from({ length: counts[m[1]] ?? 0 }, (_, i) => ({ ref: `refs/heads/auto-revert/verify-${m[1].repeat(12)}-cause-21-${i + 1}-burst` }));
    return get(p);
  })(gh.get) });
  const fallback = withRefs(rowsCase({ cause: [["g", false], ["p", true]] }).gh, { g: 5, p: 1 });
  const lines = await tick(fallback, cfg);
  assert.ok(!lines.some((l) => /so #21 caused it/.test(l)), lines.join("\n"));
  // Four of its five branches with no run listed yet: in flight (#625).
  assert.ok(lines.some((l) => /its cause check is running$/.test(l)), lines.join("\n"));
  // Every branch's run listed, four cancelled: one judged of the five it needs, so one more single try goes there, without the
  // repeats.
  const one = rowsCase({ cause: [...[1, 2, 3, 4].map((k) => cancel("g", k)), pass("g", 5), fail("p", 1)] });
  const tried = await tick(withRefs(one.gh, { g: 5, p: 1 }), cfg);
  assert.ok(tried.some((l) => /has 1 of 5 runs at #21's parent and 1 of 1 at #21: one more run at its parent goes/.test(l)), tried.join("\n"));
  assert.deepEqual(sentOf(one.gh), [{ ref: cref("g", 6) }]);
  const repeated = withRefs(rowsCase({ cause: [pass("g", 1), fail("p", 1)] }).gh, { g: 1, p: 1 });
  const ok = await tick(repeated, cfg);
  assert.ok(ok.some((l) => /failed in 0 of 1 run of 5 repeats at #21's parent \(ggggggggg\) and in 1 of 1 run of 5 repeats at #21 \(ppppppppp\).*, so #21 caused it/.test(l)), ok.join("\n"));
});

// #625: a cause check sent its workflow 5 times at each side at once, and a consuming app's ten cause checks went out within
// 20 seconds, six Mac jobs each, while its release guards waited. One pair at a time, and one pair in flight per repository.
test("cause (#625): without repeats, one run at the parent and one at the culprit; the next pair goes only once both finish", async () => {
  const fresh = rowsCase();
  await tick(fresh.gh);
  assert.deepEqual(sentOf(fresh.gh), [{ ref: cref("g", 1) }, { ref: cref("p", 1) }], "one pair, not five runs at each side");
  // Dispatched and not listed yet: its branches say the pair is in flight.
  const flying = withCauseRefs(rowsCase().gh, [cref("g", 1), cref("p", 1)]);
  let lines = await tick(flying);
  assert.ok(lines.some((l) => /culprit #21 .*; its cause check is running$/.test(l)), lines.join("\n"));
  assert.deepEqual(sentOf(flying), []);
  // The first pair passed at the parent and failed at the culprit: one pair is no five-run result, so the next pair goes.
  const one = rowsCase({ cause: [pass("g", 1), fail("p", 1)] });
  withCauseRefs(one.gh, [cref("g", 1), cref("p", 1)]);
  lines = await tick(one.gh);
  assert.deepEqual(sentOf(one.gh), [{ ref: cref("g", 2) }, { ref: cref("p", 2) }], lines.join("\n"));
  assert.ok(lines.some((l) => /culprit #21 .*report pending: .*its cause check .* has 1 of 5 runs at #21's parent and 1 of 5 at #21: one more pair goes/.test(l)), lines.join("\n"));
  assert.ok(!writes(one.gh).some((c) => isReport(c)) && !lines.some((l) => /not reporting|so #21 caused it/.test(l)), "no verdict from one pair");
  // One of the second pair still running: nothing more.
  const half = rowsCase({ cause: [pass("g", 1), fail("p", 1), going("g", 2), fail("p", 2)] });
  lines = await tick(half.gh);
  assert.deepEqual(sentOf(half.gh), [], lines.join("\n"));
  // The failed jobs alone, through verifyInput: each try runs only the affected job.
  const named = rowsCase({ cause: [pass("g", 1), fail("p", 1)] });
  await tick(named.gh, { ...CAUSE_CFG, verifyInput: { burst: { input: "jobs" } } });
  assert.deepEqual(sentOf(named.gh), [{ ref: cref("g", 2), inputs: { jobs: "npm test (ubuntu-latest)" } }, { ref: cref("p", 2), inputs: { jobs: "npm test (ubuntu-latest)" } }]);
});

test("cause (#625): with repeats, one run of n repeats at each side; a parent that refuses them gets single tries, one at a time", async () => {
  const cfg = { ...CAUSE_CFG, repeatInput: "repeat", testInput: "files" };
  const repeat = { repeat: "5", files: "test/rows.test.ts" };
  const fresh = rowsCase();
  await tick(fresh.gh, cfg);
  assert.deepEqual(sentOf(fresh.gh), [{ ref: cref("g", 1), inputs: repeat }, { ref: cref("p", 1), inputs: repeat }]);
  // The parent's workflow is from before the repeats: one try there, on branch 2, never 5 at once. Branch 1 made nothing, so
  // it goes.
  const refused = rowsCase();
  const post = refused.gh.post;
  refused.gh.post = async (p, b) => {
    if (/dispatches$/.test(p) && b.inputs?.repeat && b.ref.startsWith(causePrefix(sha("g"), 21))) throw new Error(`POST ${p}: Unexpected inputs provided: ["repeat", "files"] (HTTP 422)`);
    return post(p, b);
  };
  const lines = await tick(refused.gh, cfg);
  assert.deepEqual(sentOf(refused.gh), [{ ref: cref("g", 2) }, { ref: cref("p", 1), inputs: repeat }], lines.join("\n"));
  assert.ok(writes(refused.gh).some((c) => c[0] === "del" && plainPath(c[1]).endsWith(`/git/refs/heads/${cref("g", 1)}`)), "the refused branch is deleted");
  // Its next sweep: the parent's single try passed, and the culprit's run of repeats failed. The parent needs 5 tries, by
  // its branches; the culprit has its one run: only the parent's next try goes, without the repeats.
  const next = rowsCase({ cause: [pass("g", 2), fail("p", 1)] });
  withCauseRefs(next.gh, [cref("g", 2), cref("p", 1)]);
  const said = await tick(next.gh, cfg);
  assert.deepEqual(sentOf(next.gh), [{ ref: cref("g", 3) }], said.join("\n"));
  assert.ok(!said.some((l) => /so #21 caused it/.test(l)), said.join("\n"));
  // A run of repeats cancelled: its retry goes past the single tries' branches, so the side still needs one run.
  const retry = rowsCase({ cause: [cancel("g", 1), fail("p", 1)] });
  withCauseRefs(retry.gh, [cref("g", 1), cref("p", 1)]);
  await tick(retry.gh, cfg);
  assert.deepEqual(sentOf(retry.gh), [{ ref: cref("g", 6), inputs: repeat }]);
  const retried = rowsCase({ cause: [cancel("g", 1), pass("g", 6), fail("p", 1)] });
  withCauseRefs(retried.gh, [cref("g", 1), cref("g", 6), cref("p", 1)]);
  const done = await tick(retried.gh, cfg);
  assert.ok(done.some((l) => /failed in 0 of 1 run of 5 repeats at #21's parent \(ggggggggg\) and in 1 of 1 run of 5 repeats at #21 \(ppppppppp\).*, so #21 caused it/.test(l)), done.join("\n"));
  assert.deepEqual(sentOf(retried.gh), []);
});

test("cause (#625): a sweep with cancelled runs resumes on new branches, never counts a run twice or a cancelled one as a pass, and five of each decide", async () => {
  const parent = [pass("g", 1), cancel("g", 2), pass("g", 3), cancel("g", 4), pass("g", 5)];
  const culprit = [fail("p", 1), pass("p", 2), fail("p", 3), pass("p", 4), pass("p", 5)];
  const first = rowsCase({ cause: [...parent, ...culprit] });
  let lines = await tick(first.gh);
  assert.deepEqual(sentOf(first.gh), [{ ref: cref("g", 6) }], `the parent's next try only: the culprit has its five\n${lines.join("\n")}`);
  assert.ok(lines.some((l) => /has 3 of 5 runs at #21's parent and 5 of 5 at #21/.test(l)), lines.join("\n"));
  assert.ok(!writes(first.gh).some((c) => isReport(c)));
  const second = rowsCase({ cause: [...parent, cancel("g", 6), ...culprit] });
  await tick(second.gh);
  assert.deepEqual(sentOf(second.gh), [{ ref: cref("g", 7) }]);
  const third = rowsCase({ cause: [...parent, cancel("g", 6), pass("g", 7), ...culprit] });
  await tick(third.gh);
  assert.deepEqual(sentOf(third.gh), [{ ref: cref("g", 8) }]);
  // The complete verdict: five passes at the parent, two failures in five at the culprit.
  const done = rowsCase({ cause: [...parent, cancel("g", 6), pass("g", 7), pass("g", 8), ...culprit] });
  lines = await tick(done.gh);
  assert.ok(lines.some((l) => /culprit #21 .*: report: .*failed in 0 of 5 runs at #21's parent \(ggggggggg\) and in 2 of 5 runs at #21 \(ppppppppp\).*, so #21 caused it/.test(l)), lines.join("\n"));
  assert.deepEqual(sentOf(done.gh), []);
  assert.ok(writes(done.gh).some((c) => c[1] === "/repos/o/r/issues" && c[2].title === "Main red: #21 broke main's burst"), "reported");
  // A side out of tries (twice the runs it needs listed) short of five judged: no cause found, and nothing more runs.
  const spent = rowsCase({ cause: [pass("g", 1), ...[2, 3, 4, 5, 6, 7, 8, 9, 10].map((i) => cancel("g", i)), ...culprit] });
  lines = await tick(spent.gh);
  assert.ok(lines.some((l) => /not reported, no cause found: #21/.test(l)) && lines.some((l) => /runs missing: 5 and 5 needed/.test(l)), lines.join("\n"));
  assert.deepEqual(sentOf(spent.gh), []);
});

test("cause (#625): a parent that fails the failure stops the check: a race on main, with no more runs at either side", async () => {
  const lead = rowsCase({ cause: [fail("g", 1), going("p", 1)] });
  let lines = await tick(lead.gh);
  assert.ok(lines.some((l) => /culprit #21 .*not reporting: .*failed in 1 of 1 run at #21's parent \(ggggggggg\).*: a race on main, not #21's/.test(l)), lines.join("\n"));
  assert.deepEqual(sentOf(lead.gh), []);
  assert.ok(!writes(lead.gh).some((c) => isReport(c)), "no report");
  assert.ok(writes(lead.gh).some((c) => c[1] === "/repos/o/r/issues" && c[2].title === "Flakes auto-revert declined"), "a line in the flake issue");
  const both = rowsCase({ cause: [fail("g", 1), fail("p", 1)] });
  lines = await tick(both.gh);
  assert.ok(lines.some((l) => /a race on main, not #21's/.test(l)), lines.join("\n"));
  assert.deepEqual(sentOf(both.gh), [], "no second pair");
});

test("main (#625): a pair in flight is never dispatched again while its branches or runs can't be told", async () => {
  // The ref list malformed, or unread: the pair may be in flight, so nothing is sent and nothing is pruned.
  for (const [why, refs] of [["a ref without its name", () => [{}]], ["a ref list that can't be read", () => { throw new Error("HTTP 502"); }]]) {
    const { gh } = rowsCase();
    withCauseRefs(gh, refs);
    const lines = await mainTick(gh);
    assert.deepEqual(sentOf(gh), [], `${why}\n${lines.join("\n")}`);
    assert.ok(lines.some((l) => /culprit #21 .*report pending: .*its cause check waits: its branches can't be read, so a run there may be in flight/.test(l)), `${why}\n${lines.join("\n")}`);
    assert.ok(!gh.calls.some((c) => c[0] === "del"), `${why}: nothing pruned`);
  }
  // The pair's runs listed without their branch: unknown, so held.
  const blank = rowsCase({ extra: [run({ ...BURST, event: "workflow_dispatch", head_branch: null, head_sha: sha("g"), status: "queued", conclusion: null })] });
  withCauseRefs(blank.gh, [cref("g", 1), cref("p", 1)]);
  const lines = await mainTick(blank.gh);
  assert.deepEqual(sentOf(blank.gh), [], lines.join("\n"));
  // Its branches there and its runs not listed yet: running.
  const listedNot = withCauseRefs(rowsCase().gh, [cref("g", 1), cref("p", 1)]);
  const said = await mainTick(listedNot);
  assert.deepEqual(sentOf(listedNot), [], said.join("\n"));
  assert.ok(said.some((l) => /culprit #21 .*; its cause check is running$/.test(l)), said.join("\n"));
});

// #625's review: a tick that skipped the check (an infra-only red) let its branches be pruned. A side of single tries is told
// by its runs' branches too, so it never reads as one run of repeats, and one pass never clears the parent.
test("cause (#625): a side of single tries whose branches were pruned still needs all n, by its runs' branches", async () => {
  const cfg = { ...CAUSE_CFG, repeatInput: "repeat", testInput: "files" };
  const pruned = rowsCase({ cause: [pass("g", 2), fail("p", 1)] });
  const lines = await tick(withCauseRefs(pruned.gh, []), cfg);
  assert.ok(!lines.some((l) => /so #21 caused it/.test(l)), lines.join("\n"));
  assert.deepEqual(sentOf(pruned.gh), [{ ref: cref("g", 3) }], lines.join("\n"));
});

// #625's review: a branch made and never given its run (its dispatch lost, or its job stopped between the two) read as a run
// in flight forever, and with one check in flight per repository held every other. In flight for LIST_FRESH_MS from when a
// tick first saw it without a run (kept in --cache), then lost: pruned, and the check goes on past it.
test("cause (#625): a branch with no run is in flight for LIST_FRESH_MS from when a tick first saw it, then pruned, and the next pair goes", async () => {
  const cache = {};
  const at = async (now) => {
    const { gh } = rowsCase();
    withCauseRefs(gh, [cref("g", 1), cref("p", 1)]);
    const lines = [];
    await check("o/r", CAUSE_CFG, { a: gh, now, apply: true, cache, log: (l) => lines.push(l), source: async () => rowsSrc() });
    return { gh, lines };
  };
  const first = await at(NOW);
  assert.deepEqual(sentOf(first.gh), [], first.lines.join("\n"));
  assert.ok(first.lines.some((l) => /its cause check is running$/.test(l)), first.lines.join("\n"));
  const later = await at(NOW + LIST_FRESH_MS - 60000);
  assert.deepEqual(sentOf(later.gh), [], "still in flight within the window");
  const lost = await at(NOW + LIST_FRESH_MS);
  assert.deepEqual(sentOf(lost.gh), [{ ref: cref("g", 2) }, { ref: cref("p", 2) }], lost.lines.join("\n"));
  assert.deepEqual(lost.gh.calls.filter((c) => c[0] === "del").map((c) => c[1].split("/heads/")[1]).sort(), [cref("g", 1), cref("p", 1)], "the lost branches are pruned");
  assert.ok(!lost.gh.calls.some((c) => c[0] === "get" && /actions\/runs\?branch=auto-revert/.test(c[1])), "main is red: a pruned branch's runs are left alone");
  // Without a cache there is no first sight to count from: unknown, so in flight.
  const { gh } = rowsCase();
  await check("o/r", CAUSE_CFG, { a: withCauseRefs(gh, [cref("g", 1), cref("p", 1)]), now: NOW + 10 * LIST_FRESH_MS, apply: true, log() {}, source: async () => rowsSrc() });
  assert.deepEqual(sentOf(gh), []);
});

// A branch with no listed run below a side's newest listed one is in flight too: only branches past the newest listed run were,
// so parent branches 1-5 with runs listed at 1, 2, 4 and 5 sent a sixth while the third's run could still be on its way.
const gap = { g: [1, 2, 3, 4, 5], p: [1, 2, 3, 4, 5] };
// Each side's branches by index (one made before generations), or by whole name.
const gapRefs = (refs = gap) => Object.entries(refs).flatMap(([c, ks]) => ks.map((k) => (typeof k === "string" ? k : cref(c, k))));
const gapRuns = (g = [1, 2, 4, 5]) => [...g.map((k) => pass("g", k)), ...[1, 2, 3, 4, 5].map((k) => fail("p", k))];
const deleted = (gh) => gh.calls.filter((c) => c[0] === "del").map((c) => c[1].split("/heads/")[1]).sort();
const gapTick = async ({ g, now = NOW, cache } = {}) => {
  const { gh } = rowsCase({ cause: gapRuns(g) });
  withCauseRefs(gh, gapRefs());
  const lines = [];
  await check("o/r", CAUSE_CFG, { a: gh, now, apply: true, cache, log: (l) => lines.push(l), source: async () => rowsSrc() });
  return { gh, lines };
};
test("cause: a parent branch with no run below its newest listed one is in flight, so no sixth goes while the third is unlisted", async () => {
  const { gh, lines } = await gapTick();
  assert.deepEqual(sentOf(gh), [], lines.join("\n"));
  assert.ok(lines.some((l) => /culprit #21 .*; its cause check is running$/.test(l)), lines.join("\n"));
  assert.ok(!lines.some((l) => /so #21 caused it|no cause found/.test(l)), lines.join("\n"));
  assert.deepEqual(deleted(gh), [], "no branch pruned while the third is uncertain");
});
test("cause: a fresh cache's first sight of a middle branch with no run waits LIST_FRESH_MS, then prunes it and goes on past it", async () => {
  const cache = {};
  const first = await gapTick({ cache });
  assert.deepEqual(sentOf(first.gh), [], first.lines.join("\n"));
  assert.deepEqual(deleted(first.gh), []);
  assert.deepEqual(Object.keys(cache.unlisted), [`o/r|${cref("g", 3)}`], "its first sight is kept, and only its");
  const later = await gapTick({ cache, now: NOW + LIST_FRESH_MS - 60000 });
  assert.deepEqual(sentOf(later.gh), [], later.lines.join("\n"));
  assert.deepEqual(deleted(later.gh), [], "still in flight within the window");
  const lost = await gapTick({ cache, now: NOW + LIST_FRESH_MS });
  assert.deepEqual(sentOf(lost.gh), [{ ref: cref("g", 6) }], lost.lines.join("\n"));
  assert.ok(deleted(lost.gh).includes(cref("g", 3)), "the lost branch is pruned");
  assert.ok(!deleted(lost.gh).some((n) => n !== cref("g", 3)), `only the lost branch: ${deleted(lost.gh)}`);
  // Without a cache there is no first sight to count from: in flight.
  const bare = await gapTick({ now: NOW + 10 * LIST_FRESH_MS });
  assert.deepEqual(sentOf(bare.gh), []);
  assert.deepEqual(deleted(bare.gh), []);
});
test("cause: once the middle branch's run is listed and finished, the check decides on all five, sends nothing more, and forgets its first sight", async () => {
  const cache = {};
  await gapTick({ cache });
  const running = await gapTick({ cache, g: [1, 2, 4, 5] });
  assert.deepEqual(sentOf(running.gh), []);
  const { gh } = rowsCase({ cause: [...gapRuns(), going("g", 3)] });
  withCauseRefs(gh, gapRefs());
  const lines = [];
  await check("o/r", CAUSE_CFG, { a: gh, now: NOW, apply: true, cache, log: (l) => lines.push(l), source: async () => rowsSrc() });
  assert.deepEqual(sentOf(gh), [], lines.join("\n"));
  assert.deepEqual(deleted(gh), [], "a running third keeps the check's branches");
  const done = await gapTick({ cache, g: [1, 2, 3, 4, 5] });
  assert.deepEqual(sentOf(done.gh), [], done.lines.join("\n"));
  assert.ok(done.lines.some((l) => /culprit #21 .*: report: .*failed in 0 of 5 runs at #21's parent \(ggggggggg\) and in 5 of 5 runs at #21 \(ppppppppp\).*, so #21 caused it/.test(l)), done.lines.join("\n"));
  assert.deepEqual(Object.keys(cache.unlisted), [], "a branch whose run is listed is no longer unlisted");
});
test("cause: five listed and finished runs at each side, every branch listed, decide with nothing more sent", async () => {
  const done = await gapTick({ g: [1, 2, 3, 4, 5] });
  assert.deepEqual(sentOf(done.gh), [], done.lines.join("\n"));
  assert.ok(done.lines.some((l) => /failed in 0 of 5 runs at #21's parent \(ggggggggg\) and in 5 of 5 runs at #21 \(ppppppppp\).*, so #21 caused it/.test(l)), done.lines.join("\n"));
  assert.ok(writes(done.gh).some((c) => c[1] === "/repos/o/r/issues" && c[2].title === "Main red: #21 broke main's burst"), "reported");
});

// The legacy path ran a side whose five runs were all cancelled again on branches 1-5. An old cancelled run at an index
// whose replacement isn't listed yet never made that index run: the parent's third stays in flight, so no sixth goes early.
const relisted = (g = [1, 2, 4, 5]) => [...[1, 2, 3, 4, 5].map((k) => cancel("g", k)), ...gapRuns(g)];
// `fn` with Date.now at `now`: a dispatch records its creation by the clock (cache.causeSent), so each tick's clock is its own.
const atClock = async (now, fn) => {
  const clock = Date.now;
  Date.now = () => now;
  try {
    return await fn();
  } finally {
    Date.now = clock;
  }
};
const legacyTick = async ({ g, now = NOW, cache, refs = gap } = {}) => {
  const { gh } = rowsCase({ cause: relisted(g) });
  withCauseRefs(gh, gapRefs(refs));
  const lines = [];
  await atClock(now, () => check("o/r", CAUSE_CFG, { a: gh, now, apply: true, cache, log: (l) => lines.push(l), source: async () => rowsSrc() }));
  return { gh, lines };
};
test("cause: an index the legacy path ran again holds the check while its replacement isn't listed, though its old run was", async () => {
  const { gh, lines } = await legacyTick();
  assert.deepEqual(sentOf(gh), [], lines.join("\n"));
  assert.ok(lines.some((l) => /culprit #21 .*; its cause check is running$/.test(l)), lines.join("\n"));
  assert.ok(!lines.some((l) => /so #21 caused it|no cause found/.test(l)), lines.join("\n"));
  assert.deepEqual(deleted(gh), [], "no branch pruned while the third is uncertain");
});
test("cause: a re-run index with no listed replacement waits LIST_FRESH_MS from first sight, then is lost, pruned, and the sixth goes", async () => {
  const cache = {};
  const first = await legacyTick({ cache });
  assert.deepEqual(sentOf(first.gh), [], first.lines.join("\n"));
  assert.deepEqual(Object.keys(cache.unlisted), [`o/r|${cref("g", 3)}`], "its first sight is kept, and only its");
  const later = await legacyTick({ cache, now: NOW + LIST_FRESH_MS - 60000 });
  assert.deepEqual(sentOf(later.gh), [], later.lines.join("\n"));
  assert.deepEqual(deleted(later.gh), []);
  const lost = await legacyTick({ cache, now: NOW + LIST_FRESH_MS });
  assert.deepEqual(sentOf(lost.gh), [{ ref: cref("g", 6) }], lost.lines.join("\n"));
  assert.deepEqual(deleted(lost.gh), [cref("g", 3)], "only the lost branch is pruned");
  // Pruned: its old run alone is left. The sixth, just made, is in flight while a list omits it (#671), and once it is lost
  // the check goes on as before.
  const gone = await legacyTick({ cache, now: NOW + LIST_FRESH_MS + 60000, refs: { g: [1, 2, 4, 5], p: gap.p } });
  assert.deepEqual(sentOf(gone.gh), [], gone.lines.join("\n"));
  assert.deepEqual(deleted(gone.gh), []);
  const sixth = await legacyTick({ cache, now: NOW + 2 * LIST_FRESH_MS, refs: { g: [1, 2, 4, 5], p: gap.p } });
  assert.deepEqual(sentOf(sixth.gh), [{ ref: cref("g", 6) }], sixth.lines.join("\n"));
  // Without a cache there is no first sight to count from: in flight.
  const bare = await legacyTick({ now: NOW + 10 * LIST_FRESH_MS });
  assert.deepEqual(sentOf(bare.gh), []);
  assert.deepEqual(deleted(bare.gh), []);
});
test("cause: once every re-run index's replacement is listed and finished, the check decides on five, as without the old runs", async () => {
  const cache = {};
  await legacyTick({ cache });
  const done = await legacyTick({ cache, g: [1, 2, 3, 4, 5] });
  assert.deepEqual(sentOf(done.gh), [], done.lines.join("\n"));
  assert.ok(done.lines.some((l) => /culprit #21 .*: report: .*failed in 0 of 5 runs at #21's parent \(ggggggggg\) and in 5 of 5 runs at #21 \(ppppppppp\).*, so #21 caused it/.test(l)), done.lines.join("\n"));
  assert.deepEqual(Object.keys(cache.unlisted), [], "a re-run index whose replacement is listed is no longer unlisted");
  // A replacement cancelled too has run: not held, and with its share (twice five) listed the check decides on what judged.
  const twice = rowsCase({ cause: [...relisted(), cancel("g", 3)] });
  withCauseRefs(twice.gh, gapRefs());
  const lines = [];
  await check("o/r", CAUSE_CFG, { a: twice.gh, now: NOW, apply: true, log: (l) => lines.push(l), source: async () => rowsSrc() });
  assert.deepEqual(sentOf(twice.gh), [], lines.join("\n"));
  assert.ok(lines.some((l) => /culprit #21 .*failed in 0 of 4 runs at #21's parent .*: no cause found \(runs missing: 5 and 5 needed\)/.test(l)), lines.join("\n"));
});

// The legacy path sent both sides again together, on the same branches 1-5, once every run at both had judged nothing: five
// cancelled at each side (made at(90)), then five more at each (at(60)). A replacement listed at one side shows the other
// side's are on the way too, though none is listed there yet; with none listed at either, only a branch this tool made itself
// (cache.causeSent) rules a retry out, and without it each such index is in flight until it is lost (#665).
const FIRST = { created_at: at(90) }, RETRY = { created_at: at(60) };
const sent5 = (c, f, over) => [1, 2, 3, 4, 5].map((k) => [...f(c, k), over]);
const firstSent = [...sent5("g", cancel, FIRST), ...sent5("p", cancel, FIRST)];
const parentSeen = [...firstSent, ...sent5("g", pass, RETRY)];
const culpritSeen = [...firstSent, ...sent5("p", fail, RETRY)];
const fiveOf = (...cs) => cs.flatMap((c) => [1, 2, 3, 4, 5].map((k) => cref(c, k))).sort();
const retryTick = async (cause, { now = NOW, cache, refs = gap } = {}) => {
  const { gh } = rowsCase({ cause });
  withCauseRefs(gh, gapRefs(refs));
  const lines = [];
  await atClock(now, () => check("o/r", CAUSE_CFG, { a: gh, now, apply: true, cache, log: (l) => lines.push(l), source: async () => rowsSrc() }));
  return { gh, lines };
};
const holds = ({ gh, lines }, why) => {
  assert.deepEqual(sentOf(gh), [], `${why}\n${lines.join("\n")}`);
  assert.ok(lines.some((l) => /culprit #21 .*; its cause check is running$/.test(l)), `${why}\n${lines.join("\n")}`);
  assert.ok(!lines.some((l) => /so #21 caused it|no cause found|a race on main/.test(l)), `${why}\n${lines.join("\n")}`);
  assert.deepEqual(deleted(gh), [], `${why}: nothing pruned while uncertain`);
};
const unlistedOf = (cache) => Object.keys(cache.unlisted ?? {}).map((k) => k.slice("o/r|".length)).sort();
test("cause: the legacy retry's parent replacements listed and passed, the culprit's not yet: the culprit's five are in flight, so no sixth goes", async () => {
  holds(await retryTick(parentSeen), "without a cache");
  const cache = {};
  holds(await retryTick(parentSeen, { cache }), "first sight");
  assert.deepEqual(unlistedOf(cache), fiveOf("p"), "the culprit's five, and only they, wait");
});
test("cause: the legacy retry's culprit replacements listed, the parent's not yet: the parent's five are in flight, so no sixth goes", async () => {
  holds(await retryTick(culpritSeen), "without a cache");
  const cache = {};
  holds(await retryTick(culpritSeen, { cache }), "first sight");
  assert.deepEqual(unlistedOf(cache), fiveOf("g"), "the parent's five, and only they, wait");
});
test("cause: an unseen side's replacements wait LIST_FRESH_MS from first sight, then are lost and pruned, the next sample goes, and listed they decide", async () => {
  const cache = {};
  holds(await retryTick(parentSeen, { cache }), "first sight");
  holds(await retryTick(parentSeen, { cache, now: NOW + LIST_FRESH_MS - 60000 }), "within the window");
  const lost = await retryTick(parentSeen, { cache, now: NOW + LIST_FRESH_MS });
  assert.deepEqual(sentOf(lost.gh), [{ ref: cref("p", 6) }], lost.lines.join("\n"));
  assert.deepEqual(deleted(lost.gh), fiveOf("p"), "only the lost branches are pruned");
  // Pruned: their old runs alone are left. The sixth, just made, is in flight while a list omits it (#671), and once it is
  // lost the check goes on as before.
  holds(await retryTick(parentSeen, { cache, now: NOW + LIST_FRESH_MS + 60000, refs: { g: gap.g, p: [] } }), "the sixth just made, its ref omitted");
  const gone = await retryTick(parentSeen, { cache, now: NOW + 2 * LIST_FRESH_MS, refs: { g: gap.g, p: [] } });
  assert.deepEqual(sentOf(gone.gh), [{ ref: cref("p", 6) }], gone.lines.join("\n"));
  assert.deepEqual(deleted(gone.gh), []);
  // Listed and finished in time: the check decides on five at each side, as without the old runs, and forgets its first sight.
  const fresh = {};
  holds(await retryTick(parentSeen, { cache: fresh }), "first sight");
  const done = await retryTick([...parentSeen, ...sent5("p", fail, RETRY)], { cache: fresh });
  assert.deepEqual(sentOf(done.gh), [], done.lines.join("\n"));
  assert.ok(done.lines.some((l) => /culprit #21 .*: report: .*failed in 0 of 5 runs at #21's parent \(ggggggggg\) and in 5 of 5 runs at #21 \(ppppppppp\).*, so #21 caused it/.test(l)), done.lines.join("\n"));
  assert.deepEqual(unlistedOf(fresh), []);
});
test("cause: no legacy replacement listed at either side: a dispatch since the runs (an old probeHold) or a fresh cache holds both sides until they are lost", async () => {
  const sent = (t) => Date.parse(t.created_at);
  // The retry's own dispatch, kept: both sides are waiting for runs not listed yet.
  holds(await retryTick(firstSent, { cache: { probeHold: { [sha("g")]: sent(RETRY), [sha("p")]: sent(RETRY) } } }), "an old probeHold");
  // A fresh cache can't tell a retry from none: possibly pending, from first sight.
  const cache = {};
  holds(await retryTick(firstSent, { cache }), "a fresh cache");
  assert.deepEqual(unlistedOf(cache), fiveOf("g", "p"));
  holds(await retryTick(firstSent, { cache, now: NOW + LIST_FRESH_MS - 60000 }), "within the window");
  const lost = await retryTick(firstSent, { cache, now: NOW + LIST_FRESH_MS });
  assert.deepEqual(sentOf(lost.gh), [{ ref: cref("g", 6) }, { ref: cref("p", 6) }], lost.lines.join("\n"));
  assert.deepEqual(deleted(lost.gh), fiveOf("g", "p"), "the lost branches are pruned");
  // The sixth pair, just made, is in flight while a list omits it (#671); once it is lost the check goes on as before.
  holds(await retryTick(firstSent, { cache, now: NOW + LIST_FRESH_MS + 60000, refs: { g: [], p: [] } }), "the sixth pair just made, its refs omitted");
  const gone = await retryTick(firstSent, { cache, now: NOW + 2 * LIST_FRESH_MS, refs: { g: [], p: [] } });
  assert.deepEqual(sentOf(gone.gh), [{ ref: cref("g", 6) }, { ref: cref("p", 6) }], gone.lines.join("\n"));
});
test("cause: runs cancelled now with no retry sent (the last dispatch made them) send the next pair at once, as before", async () => {
  // This tool's own dispatches made the runs, each on a branch it made (cache.causeSent, as dispatchCause keeps them): nothing
  // is on the way. A probeHold alone can't say so (#665).
  const made = { probeHold: { [sha("g")]: Date.parse(FIRST.created_at) - 1000, [sha("p")]: Date.parse(FIRST.created_at) - 1000 }, causeSent: Object.fromEntries(fiveOf("g", "p").map((b) => [`o/r|${b}`, Date.parse(FIRST.created_at) - 1000])) };
  for (const [why, cache] of [["its dispatch kept", made], ["no cache", undefined]]) {
    const { gh, lines } = await retryTick(firstSent, { cache: structuredClone(cache) });
    assert.deepEqual(sentOf(gh), [{ ref: cref("g", 6) }, { ref: cref("p", 6) }], `${why}\n${lines.join("\n")}`);
    assert.ok(lines.some((l) => /judged nothing \(each run cancelled or failed on infrastructure only\), so it runs again$/.test(l)), `${why}\n${lines.join("\n")}`);
    assert.deepEqual(deleted(gh), [], why);
  }
  // One pair, cancelled now: the next pair.
  const one = await retryTick([cancel("g", 1), cancel("p", 1)].map((x) => [...x, FIRST]), { cache: structuredClone(made), refs: { g: [1], p: [1] } });
  assert.deepEqual(sentOf(one.gh), [{ ref: cref("g", 2) }, { ref: cref("p", 2) }], one.lines.join("\n"));
});
test("cause: the originals and the legacy retry all cancelled (ten and ten) end the check bounded: no cause found, nothing more sent or held", async () => {
  const spent = [...firstSent, ...sent5("g", cancel, RETRY), ...sent5("p", cancel, RETRY)];
  for (const now of [NOW, NOW + LIST_FRESH_MS]) {
    const cache = {};
    const { gh, lines } = await retryTick(spent, { cache, now });
    assert.ok(lines.some((l) => /not reported, no cause found: #21/.test(l)) && lines.some((l) => /culprit #21 .*judged nothing in 10 and 10 runs/.test(l)), lines.join("\n"));
    assert.deepEqual(sentOf(gh), [], lines.join("\n"));
    assert.deepEqual(unlistedOf(cache), [], "nothing waits");
    assert.deepEqual(deleted(gh), fiveOf("g", "p"), "its branches go: it is done");
  }
});

// #665: a legacy check's five cancelled at each side, none listed again, and a probeHold near its runs. The legacy path sent
// its retry with no minimum delay after the cancellations, and a cache saved before the retry (a later save failed) comes
// back with the originals' own probeHold: no time margin tells a retry from none. Each index is possibly pending, bounded:
// in flight from first sight (nothing sent, nothing pruned, the slot held) until it is lost under LIST_FRESH_MS.
const NEWEST = Date.parse(FIRST.created_at);
const holdAt = (g, p, extra = {}) => ({ ...extra, probeHold: { [sha("g")]: NEWEST + g, [sha("p")]: NEWEST + p } });
const waitsBounded = async (cause, cache, why) => {
  holds(await retryTick(cause, { cache }), `${why}: first sight`);
  assert.deepEqual(unlistedOf(cache), fiveOf("g", "p"), `${why}: both sides' five wait`);
  holds(await retryTick(cause, { cache, now: NOW + LIST_FRESH_MS - 1 }), `${why}: within the window`);
  const lost = await retryTick(cause, { cache, now: NOW + LIST_FRESH_MS });
  assert.deepEqual(sentOf(lost.gh), [{ ref: cref("g", 6) }, { ref: cref("p", 6) }], `${why}: lost\n${lost.lines.join("\n")}`);
  assert.deepEqual(deleted(lost.gh), fiveOf("g", "p"), `${why}: the lost branches are pruned`);
};
test("cause: a legacy check's probeHold at +30 s, +59.999 s, +60 s or +60.001 s after its newest run, at either side, waits bounded", async () => {
  for (const [g, p] of [[30_000, 30_000], [59_999, 59_999], [60_000, 60_000], [60_001, 60_001], [30_000, 60_001], [60_001, 30_000], [60_000, 59_999]]) {
    await waitsBounded(firstSent, holdAt(g, p), `probeHold +${g} ms at the parent, +${p} ms at #21`);
  }
});
test("cause: a legacy check's runs made in one second, read to the second or to the millisecond, with a probeHold in that second, wait bounded", async () => {
  for (const created_at of ["2026-11-19T23:10:00Z", "2026-11-19T23:10:00.000Z", "2026-11-19T23:10:00.437Z"]) {
    const cause = [...sent5("g", cancel, { created_at }), ...sent5("p", cancel, { created_at })];
    for (const off of [0, 437, 999, 1000]) {
      const t = Date.parse("2026-11-19T23:10:00Z") + off;
      await waitsBounded(cause, { probeHold: { [sha("g")]: t, [sha("p")]: t } }, `runs at ${created_at}, probeHold at +${off} ms`);
    }
  }
});
test("cause: a stale pre-retry cache restored (the originals' dispatch kept, a later save lost), at either side first, waits bounded", async () => {
  // As the legacy tick that sent the originals saved it: its probeHold a moment before they were made, nothing else of theirs.
  const stale = (g, p) => holdAt(g, p, { probes: {}, lists: {} });
  for (const [why, cache] of [["both at once", stale(-1000, -1000)], ["the parent's first", stale(-2000, -1000)], ["#21's first", stale(-1000, -2000)], ["a restored hold at +59.999 s", stale(59_999, 59_999)], ["at +60 s", stale(60_000, 60_000)], ["at +60.001 s", stale(60_001, 60_001)]]) {
    await waitsBounded(firstSent, cache, why);
  }
  // A replacement listed at one side: the other's five wait, as without the stale cache (#664).
  for (const [seen, other] of [[parentSeen, "p"], [culpritSeen, "g"]]) {
    const cache = stale(-1000, -1000);
    holds(await retryTick(seen, { cache }), `one side seen, ${other} unseen`);
    assert.deepEqual(unlistedOf(cache), fiveOf(other));
  }
});
// This tool's own pairs (one at a time, each on a branch it made): `k` of them sent, each cancelled once listed. Returns the
// runs (on the branches as made, generation and all) and the cache as each dispatch left it.
const ownPairs = async (k, cache = {}) => {
  const runs = [];
  const snaps = [];
  const names = (c) => runs.filter((x) => x[0] === c).map((x) => x[5].head_branch);
  for (let i = 1; i <= k; i++) {
    const now = NOW - (6 - i) * 3 * 60_000;
    // The dispatch reads the clock itself (its probeHold): the tick's.
    const clock = Date.now;
    Date.now = () => now;
    const { gh, lines } = await retryTick(runs, { cache, now, refs: { g: names("g"), p: names("p") } }).finally(() => (Date.now = clock));
    assert.deepEqual(sentOf(gh), [{ ref: cref("g", i) }, { ref: cref("p", i) }], `pair ${i}\n${lines.join("\n")}`);
    assert.deepEqual(sentRefs(gh), [cref("g", i, now), cref("p", i, now)], `pair ${i}: of its tick's generation`);
    snaps.push(structuredClone(cache));
    // GitHub's time, to the second, a moment after the dispatch.
    const made = (c) => ({ created_at: new Date(now + 5000).toISOString().replace(/\.\d+Z$/, "Z"), head_branch: cref(c, i, now) });
    runs.push([...cancel("g", i), made("g")], [...cancel("p", i), made("p")]);
  }
  return { runs, cache, snaps };
};
// The same pairs as the version before generations made and kept them: each name, and each key of its cache, without one.
const legacyRuns = (runs) => runs.map((x) => [...x.slice(0, 5), { ...x[5], head_branch: plain(x[5].head_branch) }]);
const legacyCache = (cache) => ({ ...structuredClone(cache), causeSent: Object.fromEntries(Object.entries(cache.causeSent ?? {}).map(([k, v]) => [plainPath(k), v])) });
test("cause: this tool's own pairs, cancelled, send the next pair at once from the dispatch it kept; one a stale cache lost waits bounded", async () => {
  const { runs: made, cache: kept, snaps } = await ownPairs(5);
  // As the version before generations made them: one a stale cache lost waits bounded (#665).
  const runs = legacyRuns(made);
  const cache = legacyCache(kept);
  const next = await retryTick(runs, { cache: structuredClone(cache) });
  assert.deepEqual(sentOf(next.gh), [{ ref: cref("g", 6) }, { ref: cref("p", 6) }], next.lines.join("\n"));
  assert.deepEqual(deleted(next.gh), []);
  const bare = await retryTick(runs);
  assert.deepEqual(sentOf(bare.gh), [{ ref: cref("g", 6) }, { ref: cref("p", 6) }], `no cache\n${bare.lines.join("\n")}`);
  // The cache saved before the fifth pair went, restored: the fifth pair's record is gone, so its two wait from first sight.
  const restored = legacyCache(snaps[3]);
  holds(await retryTick(runs, { cache: restored }), "the fifth pair's record lost");
  assert.deepEqual(unlistedOf(restored), [cref("g", 5), cref("p", 5)].sort());
  const lost = await retryTick(runs, { cache: restored, now: NOW + LIST_FRESH_MS });
  assert.deepEqual(sentOf(lost.gh), [{ ref: cref("g", 6) }, { ref: cref("p", 6) }], lost.lines.join("\n"));
  assert.deepEqual(deleted(lost.gh), [cref("g", 5), cref("p", 5)].sort());
  // With generations: a branch that carries one was made by this path, one run each, so the restored cache's lost record
  // holds nothing: the next pair goes at once, and nothing is pruned.
  const refs = { g: made.filter((x) => x[0] === "g").map((x) => x[5].head_branch), p: made.filter((x) => x[0] === "p").map((x) => x[5].head_branch) };
  for (const [why, c] of [["its dispatch kept", structuredClone(kept)], ["the fifth pair's record lost", structuredClone(snaps[3])], ["no cache", undefined]]) {
    const t = await retryTick(made, { cache: c, refs });
    assert.deepEqual(sentOf(t.gh), [{ ref: cref("g", 6) }, { ref: cref("p", 6) }], `${why}\n${t.lines.join("\n")}`);
    assert.deepEqual(deleted(t.gh), [], why);
  }
});

// Generation reuse: a cause branch lost and pruned, then made again at the same index (both sides empty, so the check starts
// over at 1), is a new branch. Its unlisted window starts afresh: the old branch's first sight (cache.unlisted, kept by key)
// never makes the new one lost at once, which pruned it and sent the next pair while its run could still be on the way.
// One cache across every tick, each tick's clock its own (the dispatch reads Date.now). `yielding`: release-main queued, so
// nothing is dispatched (yieldTo); `dispatch(ref)`: an error that dispatch throws; `collide`: branches whose creation finds
// the ref already there; `delFails`: every ref deletion's reply lost (the branch gone all the same).
const GEN_CFG = { ...CAUSE_CFG, yieldTo: ["release-main"] };
const RELEASE = { name: "release main", workflow_id: 9, path: ".github/workflows/release-main.yml" };
const genTick = async ({ cache, now, refs = {}, cause = [], yielding = false, dispatch = () => null, collide = [], delFails = false } = {}) => {
  const { gh } = rowsCase({ cause });
  withCauseRefs(gh, gapRefs({ g: [], p: [], ...refs }));
  const { get, post, del } = gh;
  gh.get = async (p) => (p.includes("/workflows/release-main.yml/runs") ? { workflow_runs: yielding ? [run({ ...RELEASE, status: "queued", conclusion: null })] : [] } : get(p));
  gh.post = async (p, b) => {
    if (p.endsWith("/git/refs") && collide.includes(b.ref.slice("refs/heads/".length))) throw new Error(`POST ${p}: Reference already exists (HTTP 422)`);
    const e = /dispatches$/.test(p) ? dispatch(b.ref) : null;
    if (e) throw e;
    return post(p, b);
  };
  gh.del = async (p) => {
    await del(p);
    if (delFails) throw new Error(`DELETE ${p}: HTTP 502: Bad Gateway`);
  };
  const lines = [];
  const clock = Date.now;
  Date.now = () => now;
  try {
    await check("o/r", GEN_CFG, { a: gh, now, apply: true, cache, log: (l) => lines.push(l), source: async () => rowsSrc() });
  } finally {
    Date.now = clock;
  }
  return { gh, lines };
};
const madeRefs = (gh) => writes(gh).filter((c) => c[0] === "post" && c[1].endsWith("/git/refs")).map((c) => c[2].ref.slice("refs/heads/".length)).sort();
const madeOf = (gh) => madeRefs(gh).map(plain).sort();
const pair = (k) => ({ g: [k], p: [k] });
const REFUSED = (ref) => new Error(`POST /repos/o/r/actions/workflows/burst.yml/dispatches: Workflow does not have 'workflow_dispatch' trigger (HTTP 422) [${ref}]`);
const UNKNOWN = (ref) => new Error(`POST /repos/o/r/actions/workflows/burst.yml/dispatches: HTTP 502: Bad Gateway [${ref}] (outcome unknown: a write isn't sent again blindly)`);
// Pair 1 (index 1 at each side) unlisted from `T` until lost at T + LIST_FRESH_MS, that tick as `last` says.
const losePair1 = async (cache, T, last = {}) => {
  holds(await genTick({ cache, now: T, refs: pair(1) }), "pair 1's first sight");
  holds(await genTick({ cache, now: T + LIST_FRESH_MS - 1, refs: pair(1) }), "pair 1 within its window");
  const lost = await genTick({ cache, now: T + LIST_FRESH_MS, refs: pair(1), ...last });
  assert.ok(deleted(lost.gh).includes(cref("g", 1)) && deleted(lost.gh).includes(cref("p", 1)), `pair 1 lost and pruned\n${lost.lines.join("\n")}`);
  return lost;
};
// Pair 1 made again at `R` (nothing listed at either side), then unlisted: held from a fresh first sight until lost after a
// fresh LIST_FRESH_MS, when it is pruned and pair 2 goes. Made again, it is a new generation: its own names (cref at R).
const remakePair1 = async (cache, R, why) => {
  const remade = await genTick({ cache, now: R });
  assert.deepEqual(sentOf(remade.gh), [{ ref: cref("g", 1) }, { ref: cref("p", 1) }], `${why}: pair 1 made again\n${remade.lines.join("\n")}`);
  assert.deepEqual(madeRefs(remade.gh), [cref("g", 1, R), cref("p", 1, R)], `${why}: a new creation, of its own generation`);
  for (const c of ["g", "p"]) assert.equal(cache.causeSent?.[`o/r|${cref(c, 1, R)}`], R, `${why}: ${c}'s creation recorded`);
  const again = { g: [cref("g", 1, R)], p: [cref("p", 1, R)] };
  const S = R + 60_000;
  holds(await genTick({ cache, now: S, refs: again }), `${why}: the new pair's first sight, not the old one's`);
  assert.deepEqual(unlistedOf(cache), [cref("g", 1, R), cref("p", 1, R)], why);
  for (const c of ["g", "p"]) assert.equal(cache.unlisted[`o/r|${cref(c, 1, R)}`], S, `${why}: ${c}'s window starts at its own first sight`);
  holds(await genTick({ cache, now: S + LIST_FRESH_MS - 1, refs: again }), `${why}: within the new window`);
  const gone = await genTick({ cache, now: S + LIST_FRESH_MS, refs: again });
  assert.deepEqual(sentOf(gone.gh), [{ ref: cref("g", 2) }, { ref: cref("p", 2) }], `${why}: lost after a fresh window\n${gone.lines.join("\n")}`);
  assert.deepEqual(deleted(gone.gh), [cref("g", 1, R), cref("p", 1, R)], `${why}: only the lost pair is pruned`);
};
test("cause: a pair lost under a yield, pruned and made again, waits a fresh LIST_FRESH_MS at both sides, never the old pair's", async () => {
  const cache = {};
  const lost = await losePair1(cache, NOW, { yielding: true });
  assert.deepEqual(sentOf(lost.gh), [], lost.lines.join("\n"));
  assert.deepEqual(deleted(lost.gh), [cref("g", 1), cref("p", 1)]);
  assert.ok(lost.lines.some((l) => /culprit #21 .*one more pair goes when there is room: release-main run \d+ \(queued\) waits for a runner, and a release outranks a probe \(yieldTo\)|culprit #21 .*runs it .* when there is room: release-main/.test(l)), lost.lines.join("\n"));
  await remakePair1(cache, NOW + LIST_FRESH_MS + 60_000, "after a yield");
});
test("cause: a pruned branch whose deletion reply was lost, made again, still starts a fresh window", async () => {
  const cache = {};
  await losePair1(cache, NOW, { yielding: true, delFails: true });
  // The deletions' replies lost: the old first sights may still be kept. The new creation alone must reset them.
  await remakePair1(cache, NOW + LIST_FRESH_MS + 60_000, "deletion reply lost");
});
test("cause: a side's lost branch made again while the other side is complete waits a fresh window, then its run decides", async () => {
  for (const [miss, full] of [["p", "g"], ["g", "p"]]) {
    const runs = (k) => [...[1, 2, 3, 4, 5].map((i) => pass("g", i)), ...[1, 2, 3, 4, 5].map((i) => fail("p", i))].filter(([c, , , , i]) => c === full || i <= k);
    const refs = (k) => ({ [full]: [1, 2, 3, 4, 5], [miss]: [1, 2, 3, 4, 5].filter((i) => i <= k) });
    const cache = {};
    holds(await genTick({ cache, now: NOW, refs: refs(5), cause: runs(4) }), `${miss}5's first sight`);
    assert.deepEqual(unlistedOf(cache), [cref(miss, 5)]);
    const lost = await genTick({ cache, now: NOW + LIST_FRESH_MS, refs: refs(5), cause: runs(4), yielding: true });
    assert.deepEqual(sentOf(lost.gh), [], lost.lines.join("\n"));
    assert.deepEqual(deleted(lost.gh), [cref(miss, 5)], `${miss}5 alone is lost`);
    const R = NOW + LIST_FRESH_MS + 60_000;
    const remade = await genTick({ cache, now: R, refs: refs(4), cause: runs(4) });
    assert.deepEqual(sentOf(remade.gh), [{ ref: cref(miss, 5) }], `${miss}5 made again, and only it\n${remade.lines.join("\n")}`);
    assert.deepEqual(madeRefs(remade.gh), [cref(miss, 5, R)]);
    // Listed and run under the name it was made with, its generation's.
    const again = { ...refs(4), [miss]: [1, 2, 3, 4, cref(miss, 5, R)] };
    holds(await genTick({ cache, now: R + 60_000, refs: again, cause: runs(4) }), `${miss}5's new first sight`);
    assert.equal(cache.unlisted[`o/r|${cref(miss, 5, R)}`], R + 60_000);
    holds(await genTick({ cache, now: R + 60_000 + LIST_FRESH_MS - 1, refs: again, cause: runs(4) }), `${miss}5 within its new window`);
    // Its run listed and finished: five of each decide, as without the lost branch, and nothing more goes.
    const done = await genTick({ cache, now: R + 120_000, refs: again, cause: [...runs(4), ...sideRuns(miss, [5], miss === "g" ? pass : fail, R)] });
    assert.deepEqual(sentOf(done.gh), [], done.lines.join("\n"));
    assert.ok(done.lines.some((l) => /culprit #21 .*: report: .*failed in 0 of 5 runs at #21's parent \(ggggggggg\) and in 5 of 5 runs at #21 \(ppppppppp\).*, so #21 caused it/.test(l)), done.lines.join("\n"));
    assert.deepEqual(unlistedOf(cache), []);
  }
});
test("cause: pair 2's dispatch refused outright, its branch deleted: pair 1 made again waits a fresh window", async () => {
  const cache = {};
  const lost = await losePair1(cache, NOW, { dispatch: REFUSED });
  assert.deepEqual(sentOf(lost.gh), [], lost.lines.join("\n"));
  const T = NOW + LIST_FRESH_MS;
  assert.deepEqual(madeRefs(lost.gh), [cref("g", 2, T)], "the parent's refused first: nothing more tried");
  assert.deepEqual(deleted(lost.gh), [cref("g", 1), cref("g", 2, T), cref("p", 1)], "the refused branch is cleaned up with the lost pair");
  assert.ok(lost.lines.some((l) => /could not dispatch #21's cause check for burst .*workflow_dispatch' trigger/.test(l)), lost.lines.join("\n"));
  assert.equal(cache.causeSent?.[`o/r|${cref("g", 2, T)}`], undefined, "a refused branch made no run: no creation is kept");
  await remakePair1(cache, NOW + LIST_FRESH_MS + 60_000, "after a refusal");
});
test("cause: pair 2's dispatch outcome unknown keeps its branch in flight; it is never read as absent, and pair 1 isn't made again under it", async () => {
  const cache = {};
  const T = NOW + LIST_FRESH_MS;
  const lost = await losePair1(cache, NOW, { dispatch: UNKNOWN });
  assert.deepEqual(madeRefs(lost.gh), [cref("g", 2, T)]);
  assert.deepEqual(deleted(lost.gh), [cref("g", 1), cref("p", 1)], "the unknown dispatch's branch stays");
  assert.equal(cache.causeSent?.[`o/r|${cref("g", 2, T)}`], T, "its creation is kept");
  // Its branch there, no run listed: in flight from its first sight; nothing made again at either side.
  const S = T + 60_000;
  const g2 = { g: [cref("g", 2, T)] };
  holds(await genTick({ cache, now: S, refs: g2 }), "the unknown dispatch's first sight");
  assert.deepEqual(unlistedOf(cache), [cref("g", 2, T)]);
  holds(await genTick({ cache, now: S + LIST_FRESH_MS - 1, refs: g2 }), "within its window");
  // Never listed: lost, bounded. The culprit's side, empty, starts over at 1: a new creation, its own fresh window.
  const gone = await genTick({ cache, now: S + LIST_FRESH_MS, refs: g2 });
  const V = S + LIST_FRESH_MS;
  assert.deepEqual(deleted(gone.gh), [cref("g", 2, T)]);
  assert.deepEqual(sentOf(gone.gh), [{ ref: cref("g", 3) }, { ref: cref("p", 1) }], gone.lines.join("\n"));
  assert.deepEqual(madeRefs(gone.gh), [cref("g", 3, V), cref("p", 1, V)]);
  const U = V + 60_000;
  holds(await genTick({ cache, now: U, refs: { g: [cref("g", 3, V)], p: [cref("p", 1, V)] } }), "p1 made again: a fresh first sight, not pair 1's");
  assert.equal(cache.unlisted[`o/r|${cref("p", 1, V)}`], U);
});
test("cause: a stale cache restored from after the prune (the remaking tick's save lost) still gives the new pair a fresh window", async () => {
  const cache = {};
  await losePair1(cache, NOW, { yielding: true });
  const restored = structuredClone(cache);
  const R = NOW + LIST_FRESH_MS + 60_000;
  const remade = await genTick({ cache, now: R });
  assert.deepEqual(sentOf(remade.gh), [{ ref: cref("g", 1) }, { ref: cref("p", 1) }], remade.lines.join("\n"));
  // The save after it lost: the restored cache has no record of the new pair.
  const S = R + 60_000;
  holds(await genTick({ cache: restored, now: S, refs: pair(1) }), "the new pair, its creation's record lost");
  assert.deepEqual(unlistedOf(restored), [cref("g", 1), cref("p", 1)]);
  holds(await genTick({ cache: restored, now: S + LIST_FRESH_MS - 1, refs: pair(1) }), "within its window");
  const gone = await genTick({ cache: restored, now: S + LIST_FRESH_MS, refs: pair(1) });
  assert.deepEqual(sentOf(gone.gh), [{ ref: cref("g", 2) }, { ref: cref("p", 2) }], gone.lines.join("\n"));
});
test("cause: a dispatch onto a branch already there is no new creation: its window goes on from the first sight", async () => {
  // Only a tick of the same generation (the same millisecond) can find its name taken: each other tick names its own.
  const cache = {};
  const own = { g: [cref("g", 1, NOW)], p: [cref("p", 1, NOW)] };
  holds(await genTick({ cache, now: NOW, refs: own }), "pair 1's first sight");
  // The branch list missed pair 1 for a tick: within its window from first sight it is in flight, not gone (#671).
  holds(await genTick({ cache, now: NOW, collide: [cref("g", 1, NOW), cref("p", 1, NOW)] }), "the list missed pair 1");
  // Only a cache with nothing of pair 1's (restored from before its first sight) sends it again, and finds both refs already
  // there: neither is made, and no creation is recorded.
  const restored = {};
  const again = await genTick({ cache: restored, now: NOW, collide: [cref("g", 1, NOW), cref("p", 1, NOW)] });
  assert.deepEqual(sentRefs(again.gh), [cref("g", 1, NOW), cref("p", 1, NOW)], again.lines.join("\n"));
  assert.deepEqual(madeRefs(again.gh), [], "neither made");
  assert.equal(restored.causeSent?.[`o/r|${cref("g", 1, NOW)}`], undefined);
  // A dispatch onto a branch already there keeps the first sight a cache has for it.
  const collided = rowsCase();
  const post = collided.gh.post;
  collided.gh.post = async (p, b) => (p.endsWith("/git/refs") ? Promise.reject(new Error(`POST ${p}: Reference already exists (HTTP 422)`)) : post(p, b));
  await dispatchCause("o/r", collided.red, [{ sha: sha("g"), i: 1 }, { sha: sha("p"), i: 1 }], 21, { n: 5, apply: true, a: collided.gh, log() {}, cache, now: NOW, gen: causeGen(NOW) });
  assert.deepEqual(sentRefs(collided.gh), [cref("g", 1, NOW), cref("p", 1, NOW)]);
  assert.equal(cache.causeSent?.[`o/r|${cref("g", 1, NOW)}`], undefined);
  for (const c of ["g", "p"]) assert.equal(cache.unlisted[`o/r|${cref(c, 1, NOW)}`], NOW, `${c}1's first sight is kept`);
  holds(await genTick({ cache, now: NOW + LIST_FRESH_MS - 1, refs: own }), "within the first window");
  const lost = await genTick({ cache, now: NOW + LIST_FRESH_MS, refs: own });
  assert.deepEqual(sentOf(lost.gh), [{ ref: cref("g", 2) }, { ref: cref("p", 2) }], lost.lines.join("\n"));
  assert.deepEqual(deleted(lost.gh), [cref("g", 1, NOW), cref("p", 1, NOW)]);
});

// #667's limit: a cache restored from before the tick that pruned a lost pair (the prune's save and the remaking tick's lost)
// still holds the old pair's first sight, expired. Before generations the remade pair had the old one's names, so it read as
// lost at once: it was pruned and pair 2 went while its runs could still be on the way, and with pair 2 judged and pair 1's
// runs still unlisted nothing was outstanding, so 3 to 6 could follow one after another. Each made again is its own
// generation now: no first sight of the old pair's applies to it.
// Side `c`'s runs at indices `ks` (pass, fail, cancel), on branches made before generations or, with `t`, of t's generation.
const sideRuns = (c, ks, f, t = null) => ks.map((k) => (t == null ? f(c, k) : [...f(c, k), { head_branch: cref(c, k, t) }]));
test("cause: a cache restored from before the prune (the prune's and the remaking tick's saves lost) never makes the remade pair lost: no second pair while it is pending", async () => {
  // Pair 1 as the version before generations made it, or as this one makes it (its own generation, at T0).
  for (const old of ["before generations", "a generation"]) {
    const cache = {};
    const T0 = NOW - 60_000;
    let first = pair(1);
    if (old === "a generation") {
      await genTick({ cache, now: T0 });
      first = { g: [cref("g", 1, T0)], p: [cref("p", 1, T0)] };
    }
    holds(await genTick({ cache, now: NOW, refs: first }), `${old}: pair 1's first sight`);
    holds(await genTick({ cache, now: NOW + LIST_FRESH_MS - 1, refs: first }), `${old}: pair 1 within its window`);
    // The last save that survives: pair 1's first sight, about to expire.
    const prePrune = structuredClone(cache);
    const lost = await genTick({ cache, now: NOW + LIST_FRESH_MS, refs: first, yielding: true });
    assert.deepEqual(deleted(lost.gh), gapRefs(first).sort(), `${old}: pair 1 lost and pruned`);
    const R = NOW + LIST_FRESH_MS + 60_000;
    const remade = await genTick({ cache, now: R });
    assert.deepEqual(madeRefs(remade.gh), [cref("g", 1, R), cref("p", 1, R)], `${old}: pair 1 made again, its own generation`);
    // Both saves lost: the cache from before the prune comes back, pair 1's old first sight expired in it.
    const restored = structuredClone(prePrune);
    const again = { g: [cref("g", 1, R)], p: [cref("p", 1, R)] };
    const S = R + 60_000;
    // Where 2 went and the fresh 1 was pruned: held, nothing sent, nothing pruned.
    holds(await genTick({ cache: restored, now: S, refs: again }), `${old}: the remade pair, under the restored cache`);
    for (const c of ["g", "p"]) assert.equal(restored.unlisted[`o/r|${cref(c, 1, R)}`], S, `${old}: ${c}1's window starts at its own first sight`);
    assert.deepEqual(unlistedOf(restored), [cref("g", 1, R), cref("p", 1, R)], `${old}: the old pair's expired first sights are forgotten`);
    // The next saves normal. Even with 2 judged before 1 (the parent passed, the culprit failed: as an older version, which sent
    // 2 there, left it), the remade 1 is in flight until its run is listed or its own window ends: no 3, and 1 is kept.
    const two = { g: [cref("g", 1, R), cref("g", 2, S)], p: [cref("p", 1, R), cref("p", 2, S)] };
    const judged2 = [...sideRuns("g", [2], pass, S), ...sideRuns("p", [2], fail, S)];
    for (const t of [S + 60_000, S + LIST_FRESH_MS - 1]) holds(await genTick({ cache: restored, now: t, refs: two, cause: judged2 }), `${old}: 2 judged, 1 unlisted at +${t - S} ms`);
    const unlisted1 = structuredClone(restored);
    // Its run listed and judged: the next pair goes, at 3.
    const listed = await genTick({ cache: restored, now: S + 120_000, refs: two, cause: [...judged2, ...sideRuns("g", [1], pass, R), ...sideRuns("p", [1], fail, R)] });
    assert.deepEqual(sentOf(listed.gh), [{ ref: cref("g", 3) }, { ref: cref("p", 3) }], `${old}: 1 listed\n${listed.lines.join("\n")}`);
    assert.ok(listed.lines.some((l) => /has 2 of 5 runs at #21's parent and 2 of 5 at #21: one more pair goes/.test(l)), listed.lines.join("\n"));
    assert.deepEqual(deleted(listed.gh), [], `${old}: nothing pruned`);
    // Never listed: lost after its own window, bounded, pruned, and only then the next pair.
    const gone = await genTick({ cache: unlisted1, now: S + LIST_FRESH_MS, refs: two, cause: judged2 });
    assert.deepEqual(deleted(gone.gh), [cref("g", 1, R), cref("p", 1, R)], `${old}: the remade 1 lost after its own window`);
    assert.deepEqual(sentOf(gone.gh), [{ ref: cref("g", 3) }, { ref: cref("p", 3) }], gone.lines.join("\n"));
  }
});
test("cause: a side's lost branch made again under a cache restored from before its prune waits its own window, then its run decides", async () => {
  for (const [miss, full] of [["p", "g"], ["g", "p"]]) {
    const runs = [...sideRuns(full, [1, 2, 3, 4, 5], full === "g" ? pass : fail), ...sideRuns(miss, [1, 2, 3, 4], miss === "g" ? pass : fail)];
    const refs = (last) => ({ [full]: [1, 2, 3, 4, 5], [miss]: [1, 2, 3, 4, ...(last ? [last] : [])] });
    const cache = {};
    holds(await genTick({ cache, now: NOW, refs: refs(5), cause: runs }), `${miss}5's first sight`);
    const prePrune = structuredClone(cache);
    const lost = await genTick({ cache, now: NOW + LIST_FRESH_MS, refs: refs(5), cause: runs, yielding: true });
    assert.deepEqual(deleted(lost.gh), [cref(miss, 5)], `${miss}5 alone is lost`);
    const R = NOW + LIST_FRESH_MS + 60_000;
    const remade = await genTick({ cache, now: R, refs: refs(), cause: runs });
    assert.deepEqual(madeRefs(remade.gh), [cref(miss, 5, R)], `${miss}5 made again, and only it`);
    const restored = structuredClone(prePrune);
    const S = R + 60_000;
    holds(await genTick({ cache: restored, now: S, refs: refs(cref(miss, 5, R)), cause: runs }), `${miss}5 remade, under the restored cache`);
    assert.deepEqual(unlistedOf(restored), [cref(miss, 5, R)]);
    holds(await genTick({ cache: restored, now: S + LIST_FRESH_MS - 1, refs: refs(cref(miss, 5, R)), cause: runs }), `${miss}5 within its own window`);
    const done = await genTick({ cache: restored, now: S + 120_000, refs: refs(cref(miss, 5, R)), cause: [...runs, ...sideRuns(miss, [5], miss === "g" ? pass : fail, R)] });
    assert.deepEqual(sentOf(done.gh), [], done.lines.join("\n"));
    assert.ok(done.lines.some((l) => /culprit #21 .*: report: .*failed in 0 of 5 runs at #21's parent \(ggggggggg\) and in 5 of 5 runs at #21 \(ppppppppp\).*, so #21 caused it/.test(l)), done.lines.join("\n"));
    assert.deepEqual(unlistedOf(restored), []);
  }
});
test("cause: branches made before generations and with one, mixed at each side, are one check's: held while one is unlisted, decided once it is listed", async () => {
  const T = NOW - 600_000;
  const refs = { g: [1, 2, cref("g", 3, T), cref("g", 4, T), cref("g", 5, T)], p: [1, 2, 3, cref("p", 4, T), cref("p", 5, T)] };
  const runs = [...sideRuns("g", [1, 2], pass), ...sideRuns("g", [3, 4], pass, T), ...sideRuns("p", [1, 2, 3], fail), ...sideRuns("p", [4, 5], fail, T)];
  for (const cache of [undefined, {}]) holds(await genTick({ cache, now: NOW, refs, cause: runs }), `g5's run unlisted (${cache ? "a cache" : "no cache"})`);
  const done = await genTick({ cache: {}, now: NOW, refs, cause: [...runs, ...sideRuns("g", [5], pass, T)] });
  assert.deepEqual(sentOf(done.gh), [], done.lines.join("\n"));
  assert.ok(done.lines.some((l) => /culprit #21 .*: report: .*failed in 0 of 5 runs at #21's parent \(ggggggggg\) and in 5 of 5 runs at #21 \(ppppppppp\).*, so #21 caused it/.test(l)), done.lines.join("\n"));
  // Short one at the parent: the next goes past both kinds, at 5, of this tick's generation; every branch is kept.
  const short = await genTick({ cache: {}, now: NOW, refs: { ...refs, g: refs.g.slice(0, 4) }, cause: runs });
  assert.deepEqual(sentRefs(short.gh), [cref("g", 5, NOW)], short.lines.join("\n"));
  assert.deepEqual(deleted(short.gh), []);
});
test("cause: two generations at one index: the older, unlisted past its window, is lost and pruned; the newer waits its own, and counts once listed", async () => {
  const A = NOW - 2 * LIST_FRESH_MS, B = NOW;
  const both = { g: [cref("g", 1, A), cref("g", 1, B)], p: [cref("p", 1, B)] };
  const cache = { unlisted: { [`o/r|${cref("g", 1, A)}`]: A } };
  const first = await genTick({ cache, now: B + 60_000, refs: both });
  assert.deepEqual(sentOf(first.gh), [], first.lines.join("\n"));
  assert.deepEqual(deleted(first.gh), [cref("g", 1, A)], "the older alone is lost");
  assert.ok(first.lines.some((l) => /culprit #21 .*; its cause check is running$/.test(l)), first.lines.join("\n"));
  assert.deepEqual(unlistedOf(cache), [cref("g", 1, B), cref("p", 1, B)]);
  // The older one's run listed late, cancelled, while the newer's isn't: one run at its branch is no legacy retry, and the
  // newer still waits.
  const newer = { g: [cref("g", 1, B)], p: [cref("p", 1, B)] };
  holds(await genTick({ cache, now: B + 120_000, refs: newer, cause: sideRuns("g", [1], cancel, A) }), "the older's run listed, the newer's not");
  // The newer's runs listed: they count, the older's cancelled one judged nothing, and the next pair goes at 2.
  const listed = await genTick({ cache, now: B + 180_000, refs: newer, cause: [...sideRuns("g", [1], cancel, A), ...sideRuns("g", [1], pass, B), ...sideRuns("p", [1], fail, B)] });
  assert.deepEqual(sentOf(listed.gh), [{ ref: cref("g", 2) }, { ref: cref("p", 2) }], listed.lines.join("\n"));
  assert.ok(listed.lines.some((l) => /has 1 of 5 runs at #21's parent and 1 of 5 at #21: one more pair goes/.test(l)), listed.lines.join("\n"));
  assert.deepEqual(unlistedOf(cache), []);
});
test("causeOf and causeBranch: a generation is digits after the index, under the same prefix; a branch without one reads as before", () => {
  const g = sha("g");
  const legacy = causeBranch(g, 21, 3, "burst");
  const made = causeBranch(g, 21, 3, "burst", causeGen(NOW));
  assert.equal(legacy, cref("g", 3));
  assert.equal(made, cref("g", 3, NOW));
  assert.ok(made.startsWith(causePrefix(g, 21)) && made.split("/").length === legacy.split("/").length, made);
  assert.match(made.slice(causePrefix(g, 21).length), /^3-\d{13}-burst$/);
  assert.equal(made.length - legacy.length, 14);
  assert.deepEqual(causeOf(legacy, g, 21, "burst"), { k: 3, gen: null });
  assert.deepEqual(causeOf(made, g, 21, "burst"), { k: 3, gen: causeGen(NOW) });
  for (const other of [causeBranch(g, 21, 3, "burst-fdeadbeef"), causeBranch(g, 21, 3, "burst2", causeGen(NOW)), causeBranch(g, 22, 3, "burst"), causeBranch(sha("p"), 21, 3, "burst"), `${causePrefix(g, 21)}3-123456789012-burst`, `${causePrefix(g, 21)}3-x795135200000-burst`, `${causePrefix(g, 21)}-burst`, verifyBranch(g)]) {
    assert.equal(causeOf(other, g, 21, "burst"), null, other);
  }
  // A workflow whose name starts with digits is never read as a generation, nor another's branch as its.
  assert.deepEqual(causeOf(causeBranch(g, 21, 1, "2024-ci"), g, 21, "2024-ci"), { k: 1, gen: null });
  assert.equal(causeOf(causeBranch(g, 21, 1, "2024-ci"), g, 21, "ci"), null);
  assert.deepEqual(causeOf(causeBranch(g, 21, 1, "2024-ci", causeGen(NOW)), g, 21, "2024-ci"), { k: 1, gen: causeGen(NOW) });
});

// #625's burst: ten workflows red at #21, each a cause check, in one tick of main. Commits as rowsCase's: g, p (#21), d.
// `green`: the workflows whose run at d passed (green again on main). The dispatched runs on one branch list as GitHub's do:
// that branch's, counted; `branchList(branch, rows, path)` answers one (a page of it: `path`) in its place when it returns a body.
function burstCase(k, { cause = {}, refs = [], green = [], branchList = () => undefined } = {}) {
  const fail = TAP(ROWS, "test/rows.test.ts");
  const runs = [], dispatched = [], logs = {}, jobsOf = {};
  const wfs = Array.from({ length: k }, (_, i) => ({ name: `burst${i}`, path: `.github/workflows/burst${i}.yml`, workflow_id: 10 + i }));
  for (const w of wfs) {
    const g = run({ ...w, conclusion: "success", head_sha: sha("g"), created_at: at(70) });
    const red = run({ ...w, head_sha: sha("p"), updated_at: at(20) });
    const d = run({ ...w, head_sha: sha("d"), ...(green.includes(w.name) ? { conclusion: "success", updated_at: at(10) } : { status: "in_progress", conclusion: null }) });
    const verify = run({ ...w, event: "workflow_dispatch", head_branch: `auto-revert/verify-${"p".repeat(12)}`, head_sha: sha("p") });
    jobsOf[d.id] = [{ id: d.id * 10, name: "npm test (ubuntu-latest, 3/14)", status: "completed", conclusion: "success" }];
    Object.assign(logs, { [d.id]: [`ok 7 - ${ROWS}`], [red.id]: fail, [verify.id]: fail });
    runs.push(d, red, g);
    dispatched.push(verify);
    for (const [c, failed, status = "completed", conclusion, index, over] of cause[w.name] ?? []) {
      const r = run({ ...w, event: "workflow_dispatch", head_branch: `auto-revert/verify-${c.repeat(12)}-cause-21-${index}-${w.name}`, head_sha: sha(c), status, conclusion: status === "completed" ? (conclusion ?? (failed ? "failure" : "success")) : null, ...over });
      if (failed) logs[r.id] = fail;
      dispatched.push(r);
    }
  }
  const gh = withCauseRefs(fakeGitHub(runs, logs, { dispatched, jobsOf }), refs);
  const get = gh.get;
  gh.get = async (p) => {
    const on = /\/actions\/runs\?branch=([^&]+)&event=workflow_dispatch/.exec(p);
    if (!on) return get(p);
    gh.calls.push(["get", p]);
    const b = decodeURIComponent(on[1]);
    const rows = dispatched.filter((r) => r.head_branch === b);
    return branchList(b, rows, p) ?? { total_count: rows.length, workflow_runs: rows };
  };
  return gh;
}
test("main (#625): ten cause checks in one tick dispatch one pair; none goes while one is in flight, and a started one finishes first", async () => {
  const cfg = { minRedMinutes: 0, rerun: false, flakeIssue: CAUSE_CFG.flakeIssue };
  const ten = burstCase(10);
  let lines = await mainTick(ten, cfg);
  const sent = writes(ten).filter((c) => /dispatches$/.test(c[1]));
  assert.deepEqual(sent.map((c) => [c[1], plain(c[2].ref)]), [
    ["/repos/o/r/actions/workflows/burst0.yml/dispatches", "auto-revert/verify-gggggggggggg-cause-21-1-burst0"],
    ["/repos/o/r/actions/workflows/burst0.yml/dispatches", "auto-revert/verify-pppppppppppp-cause-21-1-burst0"],
  ], lines.join("\n"));
  assert.equal(lines.filter((l) => /culprit #21 .*report pending: .*a cause check runs it/.test(l)).length, 10, lines.join("\n"));
  assert.ok(lines.some((l) => /#21's cause check for burst9 waits: 1 cause check of the repository's is in flight, the cap \(causePairs 1\)/.test(l)), lines.join("\n"));
  // The next tick: burst0's pair dispatched, not listed yet. Nothing more goes.
  const flying = burstCase(10, { refs: ["auto-revert/verify-gggggggggggg-cause-21-1-burst0", "auto-revert/verify-pppppppppppp-cause-21-1-burst0"] });
  lines = await mainTick(flying, cfg);
  assert.deepEqual(writes(flying).filter((c) => /dispatches$/.test(c[1])), [], lines.join("\n"));
  // burst5's first pair finished: its next pair goes before any other check starts.
  // A check whose dispatch was refused outright sent nothing: the slot goes to the next one, the same tick.
  const refused = burstCase(3);
  const post = refused.post;
  refused.post = async (p, b) => {
    if (/burst0\.yml\/dispatches$/.test(p)) throw new Error(`POST ${p}: Workflow does not have 'workflow_dispatch' trigger (HTTP 422)`);
    return post(p, b);
  };
  lines = await mainTick(refused, cfg);
  assert.deepEqual(writes(refused).filter((c) => /dispatches$/.test(c[1])).map((c) => plain(c[2].ref)), ["auto-revert/verify-gggggggggggg-cause-21-1-burst1", "auto-revert/verify-pppppppppppp-cause-21-1-burst1"], lines.join("\n"));
  assert.ok(lines.some((l) => /could not dispatch #21's cause check for burst0 .*workflow_dispatch' trigger/.test(l)), lines.join("\n"));
  const next = burstCase(10, { cause: { burst5: [pass("g", 1), fail("p", 1)] } });
  lines = await mainTick(next, cfg);
  assert.deepEqual(writes(next).filter((c) => /dispatches$/.test(c[1])).map((c) => plain(c[2].ref)), ["auto-revert/verify-gggggggggggg-cause-21-2-burst5", "auto-revert/verify-pppppppppppp-cause-21-2-burst5"], lines.join("\n"));
});

// A parent that fails every failure settles the check (a race on main), but a branch of it with no listed run may still get
// one: it counts against causePairs and is kept until its run is listed or it is lost, and the verdict stays the same.
test("main: a check its parent settled, with a branch whose run isn't listed yet, holds the next check and keeps that branch", async () => {
  const cfg = { minRedMinutes: 0, rerun: false, flakeIssue: CAUSE_CFG.flakeIssue };
  const bref = (c, w) => `auto-revert/verify-${c.repeat(12)}-cause-21-1-${w}`;
  const race = (lines) => lines.some((l) => /culprit #21 .*not reporting: .*failed in 1 of 1 run at #21's parent \(ggggggggg\).*: a race on main, not #21's/.test(l));
  const sentRefs = (gh) => writes(gh).filter((c) => /dispatches$/.test(c[1])).map((c) => plain(c[2].ref));
  const cache = {};
  const at = async (now, cause) => {
    const gh = burstCase(2, { cause: { burst0: cause }, refs: [bref("g", "burst0"), bref("p", "burst0")] });
    const lines = [];
    CONFIG.repos["o/r"] = cfg;
    try {
      await atClock(now, () => check("o/r", cfg, { a: gh, now, apply: true, cache, log: (l) => lines.push(l), source: async () => rowsSrc() }));
    } finally {
      delete CONFIG.repos["o/r"];
    }
    return { gh, lines };
  };
  const held = await at(NOW, [fail("g", 1)]);
  assert.ok(race(held.lines), held.lines.join("\n"));
  assert.deepEqual(sentRefs(held.gh), [], held.lines.join("\n"));
  assert.ok(held.lines.some((l) => /#21's cause check for burst1 waits: 1 cause check of the repository's is in flight/.test(l)), held.lines.join("\n"));
  assert.ok(!deleted(held.gh).includes(bref("p", "burst0")), `the culprit's unlisted branch is kept: ${deleted(held.gh)}`);
  const within = await at(NOW + LIST_FRESH_MS - 60000, [fail("g", 1)]);
  assert.ok(race(within.lines));
  assert.deepEqual(sentRefs(within.gh), []);
  assert.ok(!deleted(within.gh).includes(bref("p", "burst0")));
  // Never listed: lost after LIST_FRESH_MS from its first sight, pruned, and the next check goes.
  const lost = await at(NOW + LIST_FRESH_MS, [fail("g", 1)]);
  assert.ok(race(lost.lines), lost.lines.join("\n"));
  assert.deepEqual(sentRefs(lost.gh), [bref("g", "burst1"), bref("p", "burst1")], lost.lines.join("\n"));
  assert.ok(deleted(lost.gh).includes(bref("p", "burst0")), "the lost branch is pruned");
  // Its run listed and finished: nothing of it is in flight, so the next check goes, and its branches go.
  const seen = await at(NOW + 2 * LIST_FRESH_MS, [fail("g", 1), fail("p", 1)]);
  assert.ok(seen.lines.some((l) => /a race on main, not #21's/.test(l)), seen.lines.join("\n"));
  assert.deepEqual(sentRefs(seen.gh), [bref("g", "burst1"), bref("p", "burst1")], seen.lines.join("\n"));
  assert.ok(deleted(seen.gh).includes(bref("p", "burst0")));
});

// Two cause checks in one tick, A and B, with causePairs 1: an A whose state is unknown or in flight holds B, in either order
// the tick judges them; a conclusive A frees its place and B's pair goes. A's and B's verdicts are as they'd be alone.
const PAIR_CFG = { minRedMinutes: 0, rerun: false, flakeIssue: CAUSE_CFG.flakeIssue };
const pairTick = async (gh, now = NOW, cache = {}) => {
  const lines = [];
  CONFIG.repos["o/r"] = PAIR_CFG;
  try {
    await check("o/r", PAIR_CFG, { a: gh, now, apply: true, cache, log: (l) => lines.push(l), source: async () => rowsSrc() });
  } finally {
    delete CONFIG.repos["o/r"];
  }
  return lines;
};
const judgedFirst = (lines, w) => lines.findIndex((l) => l.startsWith(`o/r: ${w} red at`));
const orders = [["burst0", "burst1"], ["burst1", "burst0"]];
for (const [A, B] of orders) {
  test(`main: A's index the legacy path ran again, its replacement unlisted, holds B's check (${A === "burst0" ? "A" : "B"} judged first)`, async () => {
    const aref = (c, i) => `auto-revert/verify-${c.repeat(12)}-cause-21-${i}-${A}`;
    const refs = ["g", "p"].flatMap((c) => [1, 2, 3, 4, 5].map((k) => aref(c, k)));
    const unknown = burstCase(2, { cause: { [A]: relisted() }, refs });
    const held = await pairTick(unknown);
    assert.ok(judgedFirst(held, A) >= 0 && judgedFirst(held, B) >= 0 && judgedFirst(held, A) < judgedFirst(held, B) === (A === "burst0"), held.join("\n"));
    assert.deepEqual(dispatchedRefs(unknown), [], held.join("\n"));
    assert.ok(held.some((l) => new RegExp(`#21's cause check for ${B} waits: 1 cause check of the repository's is in flight`).test(l)), held.join("\n"));
    assert.ok(held.some((l) => /culprit #21 .*; its cause check is running$/.test(l)), held.join("\n"));
    assert.ok(!held.some((l) => /so #21 caused it|no cause found/.test(l)), held.join("\n"));
    assert.deepEqual(deleted(unknown), [], "nothing pruned while A is uncertain");
    // Its replacement listed and finished: A decides as it would on five runs alone, and B's first pair goes.
    const done = burstCase(2, { cause: { [A]: relisted([1, 2, 3, 4, 5]) }, refs });
    const lines = await pairTick(done);
    assert.ok(lines.some((l) => /culprit #21 .*: report: .*failed in 0 of 5 runs at #21's parent \(ggggggggg\) and in 5 of 5 runs at #21 \(ppppppppp\).*, so #21 caused it/.test(l)), lines.join("\n"));
    assert.deepEqual(dispatchedRefs(done), [`auto-revert/verify-${"g".repeat(12)}-cause-21-1-${B}`, `auto-revert/verify-${"p".repeat(12)}-cause-21-1-${B}`], lines.join("\n"));
  });
}

// The legacy retry unseen at one or both sides of A: A holds B, in either order, and nothing of A's is pruned. A parent whose
// listed replacements fail the failure settles A's verdict (a race on main), but the culprit's unseen replacements still
// hold the slot and keep their branches until they are listed or lost.
for (const [A, B] of orders) {
  const aref = (c, i) => `auto-revert/verify-${c.repeat(12)}-cause-21-${i}-${A}`;
  const refs = ["g", "p"].flatMap((c) => [1, 2, 3, 4, 5].map((k) => aref(c, k)));
  const bRefs = ["g", "p"].map((c) => `auto-revert/verify-${c.repeat(12)}-cause-21-1-${B}`);
  const waits = (lines) => lines.some((l) => new RegExp(`#21's cause check for ${B} waits: 1 cause check of the repository's is in flight`).test(l));
  const order = A === "burst0" ? "A" : "B";
  test(`main: A's legacy retry unseen at a side, or at both, holds B's check and prunes nothing of A's (${order} judged first)`, async () => {
    for (const [why, cause] of [["parent seen", parentSeen], ["culprit seen", culpritSeen], ["neither seen", firstSent]]) {
      const gh = burstCase(2, { cause: { [A]: cause }, refs });
      const lines = await pairTick(gh);
      assert.deepEqual(dispatchedRefs(gh), [], `${why}\n${lines.join("\n")}`);
      assert.ok(waits(lines), `${why}\n${lines.join("\n")}`);
      assert.ok(lines.some((l) => /culprit #21 .*; its cause check is running$/.test(l)), `${why}\n${lines.join("\n")}`);
      assert.deepEqual(deleted(gh), [], `${why}: nothing pruned while A is uncertain`);
    }
  });
  test(`main: A's parent replacements disprove it while its culprit's are unseen: a race, and A still holds B and its culprit's branches (${order} judged first)`, async () => {
    const disproved = [...firstSent, ...sent5("g", fail, RETRY)];
    const race = (lines) => lines.some((l) => /culprit #21 .*not reporting: .*failed in 5 of 5 runs at #21's parent \(ggggggggg\).*: a race on main, not #21's/.test(l));
    const cache = {};
    const held = burstCase(2, { cause: { [A]: disproved }, refs });
    let lines = await pairTick(held, NOW, cache);
    assert.ok(race(lines), lines.join("\n"));
    assert.deepEqual(dispatchedRefs(held), [], lines.join("\n"));
    assert.ok(waits(lines), lines.join("\n"));
    assert.ok(!deleted(held).some((x) => x.startsWith(`auto-revert/verify-${"p".repeat(12)}-cause-21-`)), `the culprit's unseen branches are kept: ${deleted(held)}`);
    // Never listed: lost after LIST_FRESH_MS from first sight, pruned, the verdict the same, and B's first pair goes.
    const lost = burstCase(2, { cause: { [A]: disproved }, refs });
    lines = await pairTick(lost, NOW + LIST_FRESH_MS, cache);
    assert.ok(race(lines), lines.join("\n"));
    assert.deepEqual(dispatchedRefs(lost), bRefs, lines.join("\n"));
    assert.ok([1, 2, 3, 4, 5].every((k) => deleted(lost).includes(aref("p", k))), `the lost branches are pruned: ${deleted(lost)}`);
  });
  // #665: A's legacy originals, none listed again, with a probeHold near them (kept, or a stale pre-retry cache restored): A
  // holds B and prunes nothing until its ten are lost; then A, started, sends its next pair and B still waits its turn.
  test(`main: A's legacy check with a probeHold near its runs, kept or restored stale, holds B until its ten are lost (${order} judged first)`, async () => {
    const newest = Date.parse(FIRST.created_at);
    for (const off of [-1000, 30_000, 59_999, 60_000, 60_001]) {
      const why = `probeHold at ${off} ms`;
      const cache = { probeHold: { [sha("g")]: newest + off, [sha("p")]: newest + off } };
      const gh = burstCase(2, { cause: { [A]: firstSent }, refs });
      let lines = await pairTick(gh, NOW, cache);
      assert.deepEqual(dispatchedRefs(gh), [], `${why}\n${lines.join("\n")}`);
      assert.ok(waits(lines), `${why}\n${lines.join("\n")}`);
      assert.deepEqual(deleted(gh), [], `${why}: nothing pruned while A is uncertain`);
      const lost = burstCase(2, { cause: { [A]: firstSent }, refs });
      lines = await pairTick(lost, NOW + LIST_FRESH_MS, cache);
      assert.deepEqual(dispatchedRefs(lost), [aref("g", 6), aref("p", 6)], `${why}: lost\n${lines.join("\n")}`);
      assert.ok(waits(lines), `${why}: lost\n${lines.join("\n")}`);
      assert.deepEqual(deleted(lost).filter((x) => x.endsWith(`-${A}`)), refs.slice().sort(), `${why}: A's lost branches are pruned`);
    }
  });
}

// Check A at #21 (g, p), check B at #22 (p, d), each its own workflow. A's probe list at g holds a row that can't be placed
// (no head_branch): A's state is unknown.
function twoCulpritChecks({ A = "burst0", B = "burst1", bFirst = false, unplaceable = true, aCause = [], aRefs = [] } = {}) {
  const fail = TAP(ROWS, "test/rows.test.ts");
  const wa = { name: A, path: `.github/workflows/${A}.yml`, workflow_id: A === "burst0" ? 10 : 11 };
  const wb = { name: B, path: `.github/workflows/${B}.yml`, workflow_id: wa.workflow_id === 10 ? 11 : 10 };
  const logs = {}, jobsOf = {};
  // A: green at g, red at p, passed at d since; reproduced at p.
  const ag = run({ ...wa, conclusion: "success", head_sha: sha("g"), created_at: at(70) });
  const ared = run({ ...wa, head_sha: sha("p"), updated_at: at(20) });
  const ad = run({ ...wa, head_sha: sha("d"), status: "in_progress", conclusion: null });
  const averify = run({ ...wa, event: "workflow_dispatch", head_branch: `auto-revert/verify-${"p".repeat(12)}`, head_sha: sha("p") });
  jobsOf[ad.id] = [{ id: ad.id * 10, name: "npm test (ubuntu-latest, 3/14)", status: "completed", conclusion: "success" }];
  Object.assign(logs, { [ad.id]: [`ok 7 - ${ROWS}`], [ared.id]: fail, [averify.id]: fail });
  // B: green at p, red at d; reproduced at d. #22 changed nothing its test reaches: a cause check at p and d.
  const bp = run({ ...wb, conclusion: "success", head_sha: sha("p"), created_at: at(70) });
  const bred = run({ ...wb, head_sha: sha("d"), updated_at: at(20) });
  const bverify = run({ ...wb, event: "workflow_dispatch", head_branch: `auto-revert/verify-${"d".repeat(12)}`, head_sha: sha("d") });
  Object.assign(logs, { [bred.id]: fail, [bverify.id]: fail });
  const dispatched = [averify, bverify];
  for (const [c, failed, status = "completed", conclusion, index] of aCause) {
    const r = run({ ...wa, event: "workflow_dispatch", head_branch: `auto-revert/verify-${c.repeat(12)}-cause-21-${index}-${A}`, head_sha: sha(c), status, conclusion: status === "completed" ? (conclusion ?? (failed ? "failure" : "success")) : null });
    if (failed) logs[r.id] = fail;
    dispatched.push(r);
  }
  if (unplaceable) dispatched.push(run({ ...wa, event: "workflow_dispatch", head_branch: null, head_sha: sha("g"), status: "queued", conclusion: null }));
  const gh = fakeGitHub(bFirst ? [bred, bp, ad, ared, ag] : [ad, ared, ag, bred, bp], logs, { dispatched, jobsOf });
  // GitHub's dispatched runs at one commit list only that commit's.
  const get = gh.get;
  gh.get = async (p) => {
    const at = /\/actions\/runs\?head_sha=(\w+)&event=workflow_dispatch/.exec(p);
    if (!at) return get(p);
    gh.calls.push(["get", p]);
    return { workflow_runs: dispatched.filter((r) => r.head_sha === at[1]) };
  };
  return withCauseRefs(gh, aRefs);
}
for (const bFirst of [false, true]) {
  const [A, B] = bFirst ? ["burst1", "burst0"] : ["burst0", "burst1"];
  test(`main: A's cause check with an unplaceable probe row counts against causePairs and holds B's (${bFirst ? "B" : "A"} judged first)`, async () => {
    const aRefs = [`auto-revert/verify-${"g".repeat(12)}-cause-21-1-${A}`, `auto-revert/verify-${"p".repeat(12)}-cause-21-1-${A}`];
    const bRefs = [`auto-revert/verify-${"p".repeat(12)}-cause-22-1-${B}`, `auto-revert/verify-${"d".repeat(12)}-cause-22-1-${B}`];
    const bLine = (lines) => lines.find((l) => /culprit #22 /.test(l));
    const unknown = twoCulpritChecks({ A, B, bFirst, aRefs });
    const held = await pairTick(unknown);
    assert.ok(judgedFirst(held, A) >= 0 && judgedFirst(held, B) >= 0 && judgedFirst(held, A) < judgedFirst(held, B) === !bFirst, held.join("\n"));
    assert.ok(held.some((l) => /the probe runs at ggggggggg can't be told from what GitHub listed/.test(l)), held.join("\n"));
    assert.deepEqual(dispatchedRefs(unknown), [], held.join("\n"));
    assert.ok(held.some((l) => new RegExp(`#22's cause check for ${B} waits: 1 cause check of the repository's is in flight`).test(l)), held.join("\n"));
    assert.deepEqual(deleted(unknown), [], "nothing pruned while A is unknown");
    assert.ok(!held.some((l) => /culprit #21 /.test(l)), "A has no verdict while it is unknown");
    // A conclusive A (its parent failed it too: a race on main) frees its place: B's first pair goes, and B's verdict is the same.
    const race = twoCulpritChecks({ A, B, bFirst, unplaceable: false, aRefs, aCause: [fail("g", 1), fail("p", 1)] });
    const lines = await pairTick(race);
    assert.ok(lines.some((l) => /culprit #21 .*not reporting: .*a race on main, not #21's/.test(l)), lines.join("\n"));
    assert.deepEqual(dispatchedRefs(race), bRefs, lines.join("\n"));
    assert.equal(bLine(held), bLine(lines), `B's verdict is the same either way\n${held.join("\n")}`);
    // The same A with its row placed again: the same race.
    const fixed = await pairTick(twoCulpritChecks({ A, B, bFirst, unplaceable: false, aRefs, aCause: [fail("g", 1), fail("p", 1)] }));
    assert.ok(fixed.some((l) => /culprit #21 .*a race on main, not #21's/.test(l)), fixed.join("\n"));
  });
}

// #671: a well-formed ref list that omits a cause branch this tool made (cache.causeSent), or first saw (cache.unlisted),
// within LIST_FRESH_MS is GitHub's read-after-write lag, not proof the branch is gone. Check A (burst0) and check B
// (burst1), both eligible, causePairs 1, one cache across every tick, each tick's clock its own (the dispatch reads
// Date.now). `refs`: the ref list, whole names; `dispatch(ref)`: an error A's dispatch throws.
const omitTick = async (cache, now, { refs = [], dispatch = () => null, creates = null } = {}) => {
  const gh = burstCase(2, { refs });
  const post = gh.post;
  gh.post = async (p, b) => {
    const e = /burst0\.yml\/dispatches$/.test(p) ? dispatch(b.ref) : null;
    if (e) throw e;
    return post(p, b);
  };
  if (creates) refCreates(gh, creates);
  return { gh, lines: await atClock(now, () => pairTick(gh, now, cache)) };
};
// `gh`'s branch creations sent through the real transport (transport(send)), answered as GitHub does: `lose`, names whose
// first create lands and its answer is lost (an EOF); `blip`, names whose first create fails on a 502 before it lands;
// `there`, names already there before the first create (another tick's); `deny`, names whose first create is refused
// outright (that error); `then`, names whose creates after the first are refused (that error). Each name's later creates
// find it there once it is (HTTP 422).
const refCreates = (gh, { lose = [], blip = [], there = [], deny = {}, then = {} } = {}) => {
  const post = gh.post;
  const made = new Set(there);
  const tried = new Set();
  const send = async (method, p, b) => {
    const name = b.ref.slice("refs/heads/".length);
    const first = !tried.has(name);
    tried.add(name);
    if (first && deny[name]) throw deny[name];
    if (first && blip.includes(name)) throw new Error(`POST ${p}: HTTP 502: Bad Gateway`);
    if (!first && then[name]) throw then[name];
    if (made.has(name)) throw new Error(`POST ${p}: Reference already exists (HTTP 422)`);
    const r = await post(p, b);
    made.add(name);
    if (first && lose.includes(name)) throw new Error(`POST ${p}: Post "https://api.github.com${p}": unexpected EOF`);
    return r;
  };
  const http = transport(send, { sleep: async () => {}, wait: async () => false });
  gh.post = (p, b, o) => (p.endsWith("/git/refs") ? http("POST", p, b, o) : post(p, b, o));
  return gh;
};
// A's branch at index 1 of the generation a tick at `t` makes.
const aGen = (c, t) => causeBranch(sha(c), 21, 1, "burst0", causeGen(t));
const bWaits = (lines) => lines.some((l) => /#21's cause check for burst1 waits: 1 cause check of the repository's is in flight, the cap/.test(l));
// A is in flight: nothing dispatched (A's fresh pair or B's), B waits, A's verdict is unchanged, nothing pruned.
const aHolds = ({ gh, lines }, why) => {
  assert.deepEqual(dispatchedRefs(gh), [], `${why}\n${lines.join("\n")}`);
  assert.ok(bWaits(lines), `${why}: B waits\n${lines.join("\n")}`);
  assert.ok(lines.some((l) => /culprit #21 .*; its cause check is running$/.test(l)), `${why}\n${lines.join("\n")}`);
  assert.ok(!lines.some((l) => /so #21 caused it|no cause found|a race on main/.test(l)), `${why}\n${lines.join("\n")}`);
  assert.deepEqual(deleted(gh), [], `${why}: nothing pruned`);
};
// A's first pair (gen `t`) goes, and B waits.
const aSends = ({ gh, lines }, t, why) => {
  assert.deepEqual(writes(gh).filter((c) => /dispatches$/.test(c[1])).map((c) => c[2].ref), [aGen("g", t), aGen("p", t)], `${why}\n${lines.join("\n")}`);
  assert.ok(bWaits(lines), `${why}: B waits\n${lines.join("\n")}`);
};
test("cause (#671): a pair seen, then omitted from a well-formed empty ref list, stays in flight: no fresh pair, B waits, and the refs that reappear aren't pruned", async () => {
  const cache = {};
  const R = NOW;
  aSends(await omitTick(cache, R), R, "A's first pair");
  const both = [aGen("g", R), aGen("p", R)];
  const T = R + 60_000;
  aHolds(await omitTick(cache, T, { refs: both }), "the pair's first sight");
  assert.deepEqual(unlistedOf(cache), both.slice().sort());
  // A minute later, no collision: the ref list is well-formed and empty, and still no runs are listed. Read again in the
  // same tick (a dispatch forgets it), the pair is back: it must not be pruned.
  let reads = 0;
  const lagging = () => (reads++ ? both : []).map((n) => ({ ref: `refs/heads/${n}` }));
  aHolds(await omitTick(cache, T + 60_000, { refs: lagging }), "omitted from an empty list");
  assert.deepEqual(unlistedOf(cache), both.slice().sort(), "the first sights are kept");
  aHolds(await omitTick(cache, T + 120_000, { refs: both }), "the refs reappear");
  aHolds(await omitTick(cache, T + LIST_FRESH_MS - 1, { refs: [] }), "omitted again, within the window");
  // Past the window from first sight, still absent: lost. A's next pair goes (index 1 again: nothing listed), B waits.
  const lost = await omitTick(cache, T + LIST_FRESH_MS);
  aSends(lost, T + LIST_FRESH_MS, "lost after LIST_FRESH_MS");
  assert.deepEqual(deleted(lost.gh), []);
  assert.deepEqual(unlistedOf(cache), [], "the lost pair's first sights are forgotten");
});
test("cause (#671): the first tick after a successful dispatch, its refs not listed yet, holds A and B; past LIST_FRESH_MS from creation they're lost", async () => {
  const cache = {};
  const R = NOW;
  aSends(await omitTick(cache, R), R, "A's first pair");
  for (const c of ["g", "p"]) assert.equal(cache.causeSent?.[`o/r|${aGen(c, R)}`], R);
  assert.deepEqual(unlistedOf(cache), [], "no first sight yet");
  aHolds(await omitTick(cache, R + 60_000), "the first tick after it, its refs omitted");
  aHolds(await omitTick(structuredClone(cache), R + LIST_FRESH_MS - 1), "within its window from creation");
  // Listed late, within the window: kept, its first sight starts there.
  const late = structuredClone(cache);
  aHolds(await omitTick(late, R + 120_000, { refs: [aGen("g", R), aGen("p", R)] }), "the refs listed late");
  assert.equal(late.unlisted[`o/r|${aGen("g", R)}`], R + 120_000);
  // Never listed: lost once its window from creation ends; A's next pair goes, B waits.
  aSends(await omitTick(cache, R + LIST_FRESH_MS), R + LIST_FRESH_MS, "lost after LIST_FRESH_MS");
});
test("cause (#671): the first tick after a dispatch whose outcome is unknown, its ref not listed yet, holds A and B until LIST_FRESH_MS", async () => {
  const cache = {};
  const R = NOW;
  const sent = await omitTick(cache, R, { dispatch: UNKNOWN });
  assert.deepEqual(madeRefs(sent.gh), [aGen("g", R)], "the parent's made, its dispatch's outcome unknown: nothing more tried");
  assert.deepEqual(deleted(sent.gh), [], "its branch stays");
  assert.ok(bWaits(sent.lines), sent.lines.join("\n"));
  assert.deepEqual(dispatchedRefs(sent.gh).filter((r) => r.endsWith("-burst1")), []);
  assert.equal(cache.causeSent?.[`o/r|${aGen("g", R)}`], R);
  aHolds(await omitTick(cache, R + 60_000), "the first tick after it, its ref omitted");
  aHolds(await omitTick(cache, R + 120_000, { refs: [aGen("g", R)] }), "its ref listed late");
  aHolds(await omitTick(cache, R + 180_000), "omitted again");
  // Its first sight at R + 120 s; never listed: lost at R + 120 s + LIST_FRESH_MS, and A's pair goes.
  aHolds(await omitTick(cache, R + 120_000 + LIST_FRESH_MS - 1), "within the window from its first sight");
  aSends(await omitTick(cache, R + 120_000 + LIST_FRESH_MS), R + 120_000 + LIST_FRESH_MS, "lost");
});

// A branch's creation whose answer was lost (an EOF after GitHub made it) is tried again by the transport, which then finds
// it there (HTTP 422). Read as a branch already there, it had no record, so a well-formed list that omitted it read as no
// branch, and the next pair went while its run could be on the way (#674). It is held (cache.causeHeld), not recorded as
// made: it reads the same as a branch that was there before the create.
test("cause: a branch whose creation's answer was lost, found there on the retry, is held: a list that omits it holds A and B", async () => {
  const cache = {};
  const R = NOW;
  const g = aGen("g", R);
  const sent = await omitTick(cache, R, { dispatch: UNKNOWN, creates: { lose: [g] } });
  assert.deepEqual(madeRefs(sent.gh), [g], "made once");
  assert.deepEqual([cache.causeSent, cache.causeHeld?.[`o/r|${g}`]], [undefined, R], "held, not recorded as made");
  assert.deepEqual(deleted(sent.gh), [], "its dispatch's outcome unknown: its branch stays");
  aHolds(await omitTick(cache, R + 60_000), "the first tick after it, its ref omitted");
  aHolds(await omitTick(cache, R + LIST_FRESH_MS - 1), "within its window from creation");
  aSends(await omitTick(cache, R + LIST_FRESH_MS), R + LIST_FRESH_MS, "never listed: lost");
});
test("cause: a branch whose creation's answer was lost, its dispatch refused outright, is kept and held: its answer never said this tool made it", async () => {
  const cache = {};
  const g = aGen("g", NOW);
  const sent = await omitTick(cache, NOW, { dispatch: REFUSED, creates: { lose: [g] } });
  assert.deepEqual(madeRefs(sent.gh), [g], sent.lines.join("\n"));
  assert.deepEqual(deleted(sent.gh), [], "indistinguishable from a branch that was there: never deleted on that witness");
  assert.deepEqual(dispatchedRefs(sent.gh), [], "its place stays taken: B doesn't go");
  assert.deepEqual([cache.causeSent, cache.causeHeld?.[`o/r|${g}`]], [undefined, NOW]);
});
// dispatchCause at the parent alone, its branch's creation answered as `creates` says (refCreates), its dispatch as `dispatch`.
const causeAt = async ({ cache, creates, dispatch = () => null, now = NOW, gen = causeGen(NOW) }) => {
  const { gh, red } = rowsCase();
  const post = gh.post;
  gh.post = async (p, b) => {
    const e = /dispatches$/.test(p) ? dispatch(b.ref) : null;
    if (e) throw e;
    return post(p, b);
  };
  refCreates(gh, creates);
  const err = await atClock(now, () => dispatchCause("o/r", red, [{ sha: sha("g"), i: 1 }], 21, { n: 5, apply: true, a: gh, log() {}, cache, now, gen })).then(() => null, (e) => e);
  return { gh, err };
};
const G1 = cref("g", 1, NOW);
test("cause: a creation refused on its first answer is not this tool's: a 422 is a branch already there, any other refusal throws", async () => {
  // Already there: dispatched onto as before, no creation recorded, and a refused dispatch leaves the branch.
  for (const dispatch of [() => null, REFUSED]) {
    const cache = {};
    const { gh, err } = await causeAt({ cache, creates: { there: [G1] }, dispatch });
    assert.deepEqual(madeRefs(gh), []);
    assert.deepEqual(sentRefs(gh), dispatch === REFUSED ? [] : [G1], "dispatched onto (a refused dispatch lands nothing)");
    assert.deepEqual([cache.causeSent, cache.causeHeld], [undefined, undefined]);
    assert.deepEqual(deleted(gh), []);
    assert.equal(Boolean(err), dispatch === REFUSED);
    assert.equal(err?.held, undefined, "not held: a refused dispatch gives its place back");
  }
  // A 422 that isn't for a branch already there is a refusal too, never tried again.
  const cache = {};
  const unprocessable = await causeAt({ cache, creates: { deny: { [G1]: new Error("POST /repos/o/r/git/refs: Reference update failed (HTTP 422)") } } });
  assert.deepEqual([madeRefs(unprocessable.gh), sentRefs(unprocessable.gh), cache.causeSent?.[`o/r|${G1}`]], [[], [G1], undefined]);
  // Any other refusal throws: nothing dispatched, nothing recorded.
  const denied = await causeAt({ cache, creates: { deny: { [G1]: new Error("POST /repos/o/r/git/refs: Resource not accessible by integration (HTTP 403)") } } });
  assert.match(denied.err?.message ?? "", /HTTP 403/);
  assert.deepEqual([madeRefs(denied.gh), sentRefs(denied.gh), deleted(denied.gh)], [[], [], []]);
  assert.deepEqual([cache.causeSent, cache.causeHeld, cache.unlisted], [undefined, undefined, undefined]);
  // After a fault, only a branch found there is this tool's; another 422 is a refusal.
  const other = await causeAt({ cache, creates: { blip: [G1], then: { [G1]: new Error("POST /repos/o/r/git/refs: Reference update failed (HTTP 422)") } }, dispatch: REFUSED });
  assert.deepEqual([madeRefs(other.gh), deleted(other.gh), cache.causeSent, cache.causeHeld, cache.unlisted], [[], [], undefined, undefined, undefined]);
});
test("cause: a branch another tick made, found there after a fault, stays a collision: its older creation or first sight is kept", async () => {
  // Another tick made it (cache.causeSent), held it (cache.causeHeld) or first saw it (cache.unlisted) at NOW; this create,
  // 5 minutes on, failed on a 502 before it landed, and its retry found the branch there.
  const later = NOW + 5 * 60_000;
  for (const rec of ["causeSent", "causeHeld", "unlisted"]) {
    for (const dispatch of [() => null, REFUSED]) {
      const cache = { [rec]: { [`o/r|${G1}`]: NOW } };
      const { gh, err } = await causeAt({ cache, creates: { there: [G1], blip: [G1] }, dispatch, now: later });
      assert.deepEqual(madeRefs(gh), [], rec);
      assert.deepEqual(sentRefs(gh), dispatch === REFUSED ? [] : [G1], `${rec}: dispatched onto, as before`);
      assert.deepEqual([cache.causeSent, cache.causeHeld, cache.unlisted], ["causeSent", "causeHeld", "unlisted"].map((r) => (r === rec ? { [`o/r|${G1}`]: NOW } : undefined)), `${rec}: its older time kept, no fresh creation`);
      assert.deepEqual(deleted(gh), [], `${rec}: another's branch is never deleted`);
      assert.equal(Boolean(err), dispatch === REFUSED);
    }
  }
  // A fault before it landed, and none there: the retry makes it, a creation like any other.
  const cache = {};
  const { gh } = await causeAt({ cache, creates: { blip: [G1] }, now: later });
  assert.deepEqual(madeRefs(gh), [G1]);
  assert.equal(cache.causeSent?.[`o/r|${G1}`], later);
});

// a review's counterexample to #674: G1 was already there (an exact-name collision), this create failed on a 502
// before it landed, and its retry found G1 there (HTTP 422 after a fault). Nothing tells that from a creation whose answer
// was lost, so it is a reason to keep the branch (held, cache.causeHeld), never authority to delete it: only a creation
// whose own answer came (cache.causeSent) gives that.
test("cause: a branch found there after a fault, with no record of it, is held and never deleted; only a creation whose own answer came is", async () => {
  const cache = {};
  const { gh, err } = await causeAt({ cache, creates: { there: [G1], blip: [G1] }, dispatch: REFUSED });
  assert.deepEqual(deleted(gh), [], "the branch that was there is never deleted");
  assert.deepEqual(madeRefs(gh), [], "nothing created");
  assert.match(err?.message ?? "", /workflow_dispatch' trigger/);
  assert.equal(err?.held, true, "its place stays taken: the branch is kept, possibly in flight");
  assert.deepEqual([cache.causeSent, cache.causeHeld, cache.unlisted], [undefined, { [`o/r|${G1}`]: NOW }, undefined], "held, no creation recorded");
  // Its dispatch sent: dispatched onto, held the same way.
  const onto = {};
  const sent = await causeAt({ cache: onto, creates: { there: [G1], blip: [G1] } });
  assert.deepEqual([madeRefs(sent.gh), sentRefs(sent.gh), deleted(sent.gh)], [[], [G1], []]);
  assert.deepEqual([onto.causeSent, onto.causeHeld], [undefined, { [`o/r|${G1}`]: NOW }]);
  // A creation whose own answer came: recorded, and deleted when its dispatch is refused, as before.
  for (const dispatch of [() => null, REFUSED]) {
    const c = {};
    const made = await causeAt({ cache: c, creates: {}, dispatch });
    assert.deepEqual(madeRefs(made.gh), [G1]);
    assert.deepEqual(deleted(made.gh), dispatch === REFUSED ? [G1] : [], "a refused branch this tool made is deleted");
    assert.deepEqual([c.causeSent, c.causeHeld], [dispatch === REFUSED ? {} : { [`o/r|${G1}`]: NOW }, undefined]);
    assert.equal(made.err?.held, undefined, "a deleted branch gives its place back");
  }
});
test("cause: a held branch is pruned later only as an unrecorded branch of its name would be: listed with no run, lost LIST_FRESH_MS after its first sight", async () => {
  const cache = {};
  const R = NOW;
  const g = aGen("g", R);
  // The list missed g, which was there; this create faulted and its retry found it there; the dispatch is refused.
  const first = await omitTick(cache, R, { dispatch: REFUSED, creates: { there: [g], blip: [g] } });
  assert.deepEqual(deleted(first.gh), [], "never deleted on the ambiguous witness");
  assert.deepEqual(madeRefs(first.gh), [], first.lines.join("\n"));
  assert.deepEqual(dispatchedRefs(first.gh), [], "its place stays taken: B doesn't go");
  assert.equal(cache.causeHeld?.[`o/r|${g}`], R);
  assert.equal(cache.causeSent?.[`o/r|${g}`], undefined);
  aHolds(await omitTick(cache, R + 60_000), "omitted from a well-formed list, within its window");
  aHolds(await omitTick(cache, R + 120_000, { refs: [g] }), "listed, no run: its first sight");
  assert.equal(cache.unlisted[`o/r|${g}`], R + 120_000);
  aHolds(await omitTick(cache, R + 120_000 + LIST_FRESH_MS - 1, { refs: [g] }), "within the window from its first sight");
  // Lost, LIST_FRESH_MS after its first sight: pruned, exactly as a branch of that name with no record of ours.
  const T = R + 120_000 + LIST_FRESH_MS;
  const unrecorded = { unlisted: { [`o/r|${g}`]: R + 120_000 } };
  const lost = await omitTick(cache, T, { refs: [g] });
  const bare = await omitTick(unrecorded, T, { refs: [g] });
  assert.deepEqual(deleted(lost.gh), [g], lost.lines.join("\n"));
  assert.deepEqual([deleted(lost.gh), dispatchedRefs(lost.gh)], [deleted(bare.gh), dispatchedRefs(bare.gh)], "the same as an unrecorded branch");
});

// A's pair went at R; a tick later no red judges A (main went green, or only another workflow, B, is red), so no check's
// `recent` holds A's branches. A fresh witness (cache.causeSent, cache.causeHeld or cache.unlisted within LIST_FRESH_MS) with
// no finished run listed on the branch is still in flight: kept, and counted against causePairs, until its window ends.
// `green`: the workflows green again; `cause`: runs on A's branches (burstCase's); `refs`: the ref list; `branchList`: a
// branch's run list answered in GitHub's place (burstCase's).
const witnessTick = async (cache, now, { green = [], refs = [], cause = {} } = {}, branchList = undefined) => {
  const gh = burstCase(2, { refs, cause, green, branchList });
  return { gh, lines: await atClock(now, () => pairTick(gh, now, cache)) };
};
// A's pair of generation `t`, its runs as `how` (pass, going) says, at index 1.
const aRuns = (t, how) => ({ burst0: ["g", "p"].map((c) => how(c, `1-${causeGen(t)}`)) });
const STALE = `auto-revert/verify-${"e".repeat(12)}`;
// A's first pair at R, the ref list naming it once it is made (the tick's prune reads it again after the dispatch).
const aSendsListed = async (cache, R) => {
  let reads = 0;
  const refs = () => (reads++ ? [aGen("g", R), aGen("p", R)] : []).map((n) => ({ ref: `refs/heads/${n}` }));
  const sent = await omitTick(cache, R, { refs });
  aSends(sent, R, "A's first pair");
  assert.deepEqual(deleted(sent.gh), [], sent.lines.join("\n"));
  assert.equal(cache.noVerifyRefs?.["o/r"], undefined, "its branches were listed");
};
test("cause: main green a minute after A's pair went, its runs not listed yet: A's branches are kept until their window ends, and a stale verify branch is still pruned", async () => {
  const cache = {};
  const R = NOW;
  await aSendsListed(cache, R);
  const both = [aGen("g", R), aGen("p", R)];
  const refs = [...both, STALE];
  const greenAt = (t, c = cache, over = {}) => witnessTick(structuredClone(c), t, { green: ["burst0", "burst1"], refs, ...over });
  const once = await greenAt(R + 60_000);
  assert.ok(once.lines.some((l) => /^o\/r: main is not red$/.test(l)), once.lines.join("\n"));
  assert.deepEqual(deleted(once.gh), [STALE], `only the stale verify branch\n${once.lines.join("\n")}`);
  assert.deepEqual(writes(once.gh).filter((c) => c[0] !== "del"), [], "nothing else written");
  const runReads = (gh) => gh.calls.filter((c) => c[0] === "get" && /actions\/runs\?branch=auto-revert/.test(c[1])).map((c) => decodeURIComponent(c[1].match(/branch=([^&]+)/)[1])).sort();
  assert.deepEqual(runReads(once.gh), [...refs].sort(), "one read of each branch's runs: the kept ones' to judge them, the pruned one's to stop them");
  for (const b of both) assert.ok(once.lines.includes(`o/r: ${b}, dispatched or first seen 1m ago, has no run listed yet and no red judged its check: in flight, kept`), once.lines.join("\n"));
  assert.deepEqual(deleted((await greenAt(R + LIST_FRESH_MS - 1)).gh), [STALE], "within its window");
  assert.deepEqual(deleted((await greenAt(R + 60_000, cache, { cause: aRuns(R, going) })).gh), [STALE], "its runs going");
  // Settled (its runs listed and finished): neither held nor counted, pruned at once as before.
  assert.deepEqual(deleted((await greenAt(R + 60_000, cache, { cause: aRuns(R, pass) })).gh), [...refs].sort(), "settled: pruned");
  // Its window over, no run listed and no check keeps it: pruned, as before.
  assert.deepEqual(deleted((await greenAt(R + LIST_FRESH_MS)).gh), [...refs].sort(), "past its window");
  // A held branch (#674, #676) is held the same way, never deleted on that record alone; past its window it goes as before.
  const held = { causeHeld: { [`o/r|${both[0]}`]: R } };
  assert.deepEqual(deleted((await greenAt(R + 60_000, held)).gh), [both[1], STALE].sort(), "held: kept within its window");
  assert.deepEqual(deleted((await greenAt(R + LIST_FRESH_MS, held)).gh), [...refs].sort(), "held: pruned past its window");
  // So is one first seen with no run (cache.unlisted).
  const seen = { unlisted: { [`o/r|${both[0]}`]: R } };
  assert.deepEqual(deleted((await greenAt(R + 60_000, seen)).gh), [both[1], STALE].sort(), "first seen: kept within its window");
  // No witness: a stale verify branch and an unrecorded cause branch are pruned, their runs read once, to stop them.
  const bare = await greenAt(R + 60_000, {});
  assert.deepEqual(deleted(bare.gh), [...refs].sort());
  assert.deepEqual(runReads(bare.gh), [...refs].sort(), "no witness, no read but the one that stops them");
});
test("cause: B red after A's workflow went green, A's pair not listed yet: A holds the cause slot until its window ends; settled, B goes", async () => {
  const cache = {};
  const R = NOW;
  await aSendsListed(cache, R);
  const both = [aGen("g", R), aGen("p", R)];
  const bAt = (t) => ["g", "p"].map((c) => causeBranch(sha(c), 21, 1, "burst1", causeGen(t)));
  const bOnly = (t, over = {}) => witnessTick(structuredClone(cache), t, { green: ["burst0"], refs: both, ...over });
  for (const [t, over, why] of [[R + 60_000, {}, "not listed yet"], [R + LIST_FRESH_MS - 1, {}, "within its window"], [R + 60_000, { cause: aRuns(R, going) }, "its runs going"]]) {
    const { gh, lines } = await bOnly(t, over);
    assert.ok(!lines.some((l) => /o\/r: burst0 red at/.test(l)), `A isn't judged\n${lines.join("\n")}`);
    assert.deepEqual(sentRefs(gh), [], `${why}: B doesn't go\n${lines.join("\n")}`);
    assert.ok(bWaits(lines), `${why}: B waits\n${lines.join("\n")}`);
    assert.deepEqual(deleted(gh), [], `${why}: A's branches kept`);
  }
  // A settled (its runs listed and finished): its place is free, B's pair goes, and A's branches are pruned.
  const settled = await bOnly(R + 60_000, { cause: aRuns(R, pass) });
  assert.deepEqual(sentRefs(settled.gh), bAt(R + 60_000), settled.lines.join("\n"));
  assert.deepEqual(deleted(settled.gh), [...both].sort());
  // Past its window, never listed: lost, B goes, and A's branches are pruned.
  const lost = await bOnly(R + LIST_FRESH_MS);
  assert.deepEqual(sentRefs(lost.gh), bAt(R + LIST_FRESH_MS), lost.lines.join("\n"));
  assert.deepEqual(deleted(lost.gh), [...both].sort());
});
// A witnessed branch is settled only by a run list that is whole (every page's total_count the same and agreeing with the
// rows its short page holds, no run twice: allRuns) with every row placed on the branch (its head_branch, and a
// workflow_id), and only by runs of the branch's own workflow (the workflow part of its name, matched against each run's
// path), every one finished. Anything else is unknown: kept, and counted against causePairs, so B waits. Past its window
// the usual grounds apply.
const OTHER_WF = { name: "burst1", path: ".github/workflows/burst1.yml", workflow_id: 11 };
test("cause: a witnessed branch whose run list isn't whole, holds a row it can't place, or lists only another workflow's finished run is unknown: kept and counted, B waits", async () => {
  const cache = {};
  const R = NOW;
  await aSendsListed(cache, R);
  const [g, p] = [aGen("g", R), aGen("p", R)];
  const bAt = (t) => ["g", "p"].map((c) => causeBranch(sha(c), 21, 1, "burst1", causeGen(t)));
  // A's runs listed and finished at both sides; `list` answers g's list in its place.
  const tick = (t, list) => witnessTick(structuredClone(cache), t, { green: ["burst0"], refs: [g, p], cause: aRuns(R, pass) }, (b, rows) => (b === g ? list(rows) : undefined));
  const unknown = (lines) => lines.some((l) => l.startsWith(`o/r: ${g}, dispatched or first seen 1m ago, has runs that can't be read`) && l.endsWith(" and no red judged its check: in flight, kept"));
  const second = (rows, over) => [...rows, { ...rows[0], id: 9001, ...over }];
  const cases = [
    ["total_count 2 with one matching completed row", (rows) => ({ total_count: 2, workflow_runs: rows })],
    ["a second row with no head_branch", (rows) => ({ total_count: 2, workflow_runs: second(rows, { head_branch: null }) })],
    ["a second row on another branch", (rows) => ({ total_count: 2, workflow_runs: second(rows, { head_branch: p }) })],
    ["a second row with no workflow_id", (rows) => ({ total_count: 2, workflow_runs: second(rows, { workflow_id: undefined }) })],
    ["a second row with no id", (rows) => ({ total_count: 2, workflow_runs: second(rows, { id: undefined }) })],
    ["a second row with no path", (rows) => ({ total_count: 2, workflow_runs: second(rows, { path: undefined }) })],
    ["only another workflow's finished run", (rows) => ({ total_count: 1, workflow_runs: [{ ...rows[0], ...OTHER_WF }] })],
  ];
  for (const [why, list] of cases) {
    const { gh, lines } = await tick(R + 60_000, list);
    assert.ok(unknown(lines), `${why}: unknown\n${lines.join("\n")}`);
    assert.deepEqual(sentRefs(gh), [], `${why}: B doesn't go\n${lines.join("\n")}`);
    assert.ok(bWaits(lines), `${why}: counted, so B waits\n${lines.join("\n")}`);
    assert.deepEqual(deleted(gh), [p], `${why}: g kept, p settled and pruned\n${lines.join("\n")}`);
    // Past its window: no witness, so the usual grounds apply: B goes and A's branches are pruned.
    const past = await tick(R + LIST_FRESH_MS, list);
    assert.deepEqual(sentRefs(past.gh), bAt(R + LIST_FRESH_MS), `${why}: past its window\n${past.lines.join("\n")}`);
    assert.deepEqual(deleted(past.gh), [g, p].sort(), `${why}: past its window`);
  }
});
test("cause: a witnessed branch whose own workflow's runs are listed whole and finished is settled, whatever another workflow's run there is doing: B goes", async () => {
  const cache = {};
  const R = NOW;
  await aSendsListed(cache, R);
  const [g, p] = [aGen("g", R), aGen("p", R)];
  const bAt = (t) => ["g", "p"].map((c) => causeBranch(sha(c), 21, 1, "burst1", causeGen(t)));
  const T = R + 60_000;
  for (const [why, list] of [
    ["counted and whole", undefined],
    ["beside another workflow's finished run", (rows) => ({ total_count: 2, workflow_runs: [...rows, { ...rows[0], ...OTHER_WF, id: 9002 }] })],
    ["beside another workflow's run still going", (rows) => ({ total_count: 2, workflow_runs: [...rows, { ...rows[0], ...OTHER_WF, id: 9003, status: "in_progress", conclusion: null }] })],
  ]) {
    const { gh, lines } = await witnessTick(structuredClone(cache), T, { green: ["burst0"], refs: [g, p], cause: aRuns(R, pass) }, (b, rows) => (b === g ? list?.(rows) : undefined));
    assert.ok(!lines.some((l) => l.includes(`${g}, dispatched or first seen`)), `${why}: settled\n${lines.join("\n")}`);
    assert.deepEqual(sentRefs(gh), bAt(T), `${why}: B goes\n${lines.join("\n")}`);
    assert.deepEqual(deleted(gh), [g, p].sort(), `${why}: pruned`);
  }
});
// A run list is whole only as a whole: every page gives the same total_count, no run is listed twice, and the pages hold as
// many distinct runs as it counts (allRuns). Each page agreeing with its own count let a list that lost a run between its
// pages, or listed one twice, read as whole, so the run it hid never kept A's branch and B went (Tandem Foundation review).
// `hundred`: a full page of A's own finished runs on g, each its own; `pages(one, two)` answers page 1 and page 2.
const hundredOf = (rows) => Array.from({ length: 100 }, (_, i) => ({ ...rows[0], id: 70_000 + i }));
const pages = (one, two) => (rows, path) => (/&page=2$/.test(path) ? two(rows) : one(rows));
test("cause: a witnessed branch whose run list loses a run between pages or lists one twice is unknown: kept and counted, B waits", async () => {
  const cache = {};
  const R = NOW;
  await aSendsListed(cache, R);
  const [g, p] = [aGen("g", R), aGen("p", R)];
  const bAt = (t) => ["g", "p"].map((c) => causeBranch(sha(c), 21, 1, "burst1", causeGen(t)));
  const tick = (t, list) => witnessTick(structuredClone(cache), t, { green: ["burst0"], refs: [g, p], cause: aRuns(R, pass) }, (b, rows, path) => (b === g ? list(rows, path) : undefined));
  const unknown = (lines) => lines.some((l) => l.startsWith(`o/r: ${g}, dispatched or first seen 1m ago, has runs that can't be read: GET `) && l.endsWith("so its runs are unknown and no red judged its check: in flight, kept"));
  const cases = [
    ["page 1 counts 101 with 100 finished runs; page 2 counts 100 and lists none", pages((rows) => ({ total_count: 101, workflow_runs: hundredOf(rows) }), () => ({ total_count: 100, workflow_runs: [] }))],
    ["page 1 counts 101 with 100 finished runs; page 2 counts 101 and repeats page 1's last", pages((rows) => ({ total_count: 101, workflow_runs: hundredOf(rows) }), (rows) => ({ total_count: 101, workflow_runs: [hundredOf(rows)[99]] }))],
    ["one page counting 2 that lists one run twice", (rows) => ({ total_count: 2, workflow_runs: [rows[0], { ...rows[0] }] })],
  ];
  for (const [why, list] of cases) {
    const { gh, lines } = await tick(R + 60_000, list);
    assert.ok(unknown(lines), `${why}: unknown\n${lines.join("\n")}`);
    assert.deepEqual(sentRefs(gh), [], `${why}: B doesn't go\n${lines.join("\n")}`);
    assert.ok(bWaits(lines), `${why}: counted, so B waits\n${lines.join("\n")}`);
    assert.deepEqual(deleted(gh), [p], `${why}: g kept, p settled and pruned\n${lines.join("\n")}`);
    // Past its window: no witness, so the usual grounds apply: B goes and A's branches are pruned.
    const past = await tick(R + LIST_FRESH_MS, list);
    assert.deepEqual(sentRefs(past.gh), bAt(R + LIST_FRESH_MS), `${why}: past its window\n${past.lines.join("\n")}`);
    assert.deepEqual(deleted(past.gh), [g, p].sort(), `${why}: past its window`);
  }
  // A list whose two pages agree, 101 distinct finished runs of A's own workflow: whole, settled, B goes and A's are pruned.
  const T = R + 60_000;
  const whole = await tick(T, pages((rows) => ({ total_count: 101, workflow_runs: hundredOf(rows) }), (rows) => ({ total_count: 101, workflow_runs: [{ ...rows[0], id: 70_100 }] })));
  assert.ok(!whole.lines.some((l) => l.includes(`${g}, dispatched or first seen`)), `whole: settled\n${whole.lines.join("\n")}`);
  assert.ok(whole.gh.calls.some((c) => c[0] === "get" && c[1].includes(`branch=${encodeURIComponent(g)}&`) && /&page=2$/.test(c[1])), "both pages read");
  assert.deepEqual(sentRefs(whole.gh), bAt(T), `whole: B goes\n${whole.lines.join("\n")}`);
  assert.deepEqual(deleted(whole.gh), [g, p].sort(), "whole: pruned");
});
test("cause: a branch made and refused leaves no witness: a later tick where no red judges A neither holds nor counts it", async () => {
  const cache = {};
  const R = NOW;
  const g = aGen("g", R);
  const sent = await omitTick(cache, R, { dispatch: REFUSED });
  assert.deepEqual(deleted(sent.gh), [g], "made and refused: deleted at once");
  assert.equal(cache.causeSent?.[`o/r|${g}`], undefined, "and no record kept");
  // A's workflow green, B's (sent in its place) still red, and a lagging list still shows A's: no witness, so it is pruned
  // again, never held.
  const next = await witnessTick(cache, R + 60_000, { green: ["burst0"], refs: [g] });
  assert.deepEqual(deleted(next.gh), [g], next.lines.join("\n"));
  assert.ok(!next.lines.some((l) => l.includes(`${g}, dispatched or first seen`)), next.lines.join("\n"));
});

test("a tick's REST reads tally by endpoint, ids, shas and the query left out, for the summary's most-read list", async () => {
  const { counted, endpointOf } = await import("./auto-revert.mjs");
  assert.equal(endpointOf("/repos/o/r/actions/runs/47583044709/jobs?per_page=100"), "actions/runs/N/jobs");
  assert.equal(endpointOf("repos/o/r/actions/jobs/145850988359/logs"), "actions/jobs/N/logs");
  assert.equal(endpointOf("/repos/o/r/commits/0123456789abcdef0123456789abcdef01234567/pulls"), "commits/SHA/pulls");
  const a = counted({ get: async () => ({}), lines: async () => [] });
  await a.get("/repos/o/r/actions/runs/1/jobs");
  await a.get("/repos/o/r/actions/runs/2/jobs?page=2");
  await a.lines("/repos/o/r/actions/jobs/3/logs");
  assert.deepEqual(a.calls.by, { "actions/runs/N/jobs": 2, "actions/jobs/N/logs": 1 });
  assert.equal(a.calls.GET, 3);
});

test("a run list is asked with its last ETag: unchanged, GitHub's free 304 stands in the kept body, without the runs' heavy parts", async () => {
  const { counted, conditional, getTagged, TAGS_KEPT, TAGS_KEPT_MS } = await import("./auto-revert.mjs");
  const run = { id: 1, head_sha: "s", conclusion: "failure", repository: { big: 1 }, head_commit: { message: "m" }, actor: {} };
  const lists = "/repos/o/r/actions/runs?head_sha=s&event=workflow_dispatch&per_page=20";
  // gh api -i: the status line, headers, a blank line, then the body; a 304 is gh's error.
  const gh = async (args) => {
    if (args.includes("If-None-Match: W/\"1\"")) throw Object.assign(new Error("exit 1"), { stderr: "gh: HTTP 304" });
    return { stdout: `HTTP/2.0 200 OK\nEtag: W/"1"\r\nX-Ratelimit-Used: 9\r\n\r\n${JSON.stringify({ total_count: 1, workflow_runs: [run] })}` };
  };
  const plain = [];
  const base = { get: async (p) => (plain.push(p), { plain: p }), getTagged: (p, e) => getTagged(p, e, { gh, retry: (once) => once() }) };
  const cache = {};
  const a = conditional(counted(base), cache, 1000);
  assert.deepEqual(await a.get(lists), { total_count: 1, workflow_runs: [run] }, "the first read is GitHub's whole answer");
  assert.deepEqual(cache.etags[lists].body.workflow_runs, [{ id: 1, head_sha: "s", conclusion: "failure" }], "kept without the parts no reader takes");
  const again = await a.get(lists);
  assert.deepEqual(again.workflow_runs, [{ id: 1, head_sha: "s", conclusion: "failure" }]);
  again.workflow_runs[0].conclusion = "changed";
  assert.equal(cache.etags[lists].body.workflow_runs[0].conclusion, "failure", "a reader's change never reaches the kept body");
  assert.deepEqual([a.calls.GET, a.calls.free], [2, 1], "two reads, the second free");
  assert.deepEqual(await a.get("/repos/o/r/actions/runs/1/jobs"), { plain: "/repos/o/r/actions/runs/1/jobs" }, "not a run list: read as ever");
  const span = "/repos/o/r/actions/workflows/7/runs?per_page=100&created=2026-12-06T01:00:00.123Z..2026-12-06T02:00:00.456Z";
  await a.get(span);
  assert.ok(plain.includes(span) && !(span in cache.etags), "a list by `created=` is new each tick: read as ever, never kept");
  const failed = (stderr) => getTagged(lists, null, { gh: async () => { throw Object.assign(new Error("exit 1"), { stderr }); }, retry: (once) => once() });
  await assert.rejects(failed("gh: Not Found (HTTP 404)"), /^Error: GET \/repos\/o\/r\/actions\/runs\?.*HTTP 404/, "a refusal is thrown once, for the retries every read has");
  assert.deepEqual(await getTagged(lists, null, { gh: async () => ({ stdout: "HTTP/2.0 200 OK\nEtag: \r\nServer: github.com\r\n\r\n{}" }), retry: (once) => once() }), { etag: null, body: {} }, "an empty ETag header is none, not the next header");
  for (let i = 0; i < TAGS_KEPT + 5; i++) cache.etags[`/repos/o/r/actions/runs?head_sha=${i}`] = { etag: "e", body: {}, at: 1000 + i };
  conditional(counted(base), cache, 1000).prune();
  assert.equal(Object.keys(cache.etags).length, TAGS_KEPT, "past TAGS_KEPT the least recently read goes");
  assert.ok(!("/repos/o/r/actions/runs?head_sha=0" in cache.etags) && "/repos/o/r/actions/runs?head_sha=204" in cache.etags);
  conditional(counted(base), cache, 1000 + TAGS_KEPT_MS + TAGS_KEPT + 10).prune();
  assert.deepEqual(cache.etags, {}, "what no tick read for TAGS_KEPT_MS goes");
  const untagged = counted({ get: base.get });
  assert.equal(conditional(untagged, cache), untagged, "a reader with no ETag read: as it was");
});

// A recorded red tick: Tandem's ci run 47695872775 (2026-12-06), its WebKit shard 15/16 (job 146229804688). Its annotations as
// GraphQL gave them (newest first), and its log's error lines (the shard prints no TAP, so parseLog reads only these).
const RECORDED_NOTES = [ { "annotation_level": "failure", "title": "", "message": "Process completed with exit code 1.", "path": ".github" }, { "annotation_level": "failure", "title": "", "message": "webkit failed test/state-shot-window.test.ts:call controls stay visible for a slow picture without showing a tooltip, which test/webkit-known-failing.json doesn't list: locator.click: Timeout 30000ms exceeded. / Call log: /   - waiting for getByRole('button', { name: 'Join muted', exact: true })", "path": "test/state-shot-window.test.ts" }, { "annotation_level": "failure", "title": "", "message": "webkit failed test/state-ouro-reach-window.test.ts:the state explorer's Ouro pass: the first launches still reading, which test/webkit-known-failing.json doesn't list: 1 subtest failed", "path": "test/state-ouro-reach-window.test.ts" }, { "annotation_level": "failure", "title": "", "message": "webkit failed test/state-explorer-more-window.test.ts:the state explorer: the jump and find draws its first frame finished, which test/webkit-known-failing.json doesn't list: 2 subtests failed", "path": "test/state-explorer-more-window.test.ts" }, { "annotation_level": "failure", "title": "", "message": "webkit failed test/focus-ring-modality-window.test.ts:a meeting's sheet whose read lands while the jump is up leaves Esc's focus on the meeting pressed (#5805), which test/webkit-known-failing.json doesn't list: locator.waitFor: Timeout 30000ms exceeded. / Call log: /   - waiting for locator('[data-calendar-view][data-span=\\'week\\']') to be visible", "path": "test/focus-ring-modality-window.test.ts" }, { "annotation_level": "failure", "title": "", "message": "webkit failed test/first-row-network-window.test.ts:the cached Chat and Activity draw while a no-vault Mac signs in again, which test/webkit-known-failing.json doesn't list: Activity's cached item took 272 ms", "path": "test/first-row-network-window.test.ts" } ];
const RECORDED_LOG = [ "2026-12-06T20:37:10.0452296Z ##[error]webkit failed test/first-row-network-window.test.ts:the cached Chat and Activity draw while a no-vault Mac signs in again, which test/webkit-known-failing.json doesn't list: Activity's cached item took 272 ms", "2026-12-06T20:37:10.0491382Z ##[error]webkit failed test/focus-ring-modality-window.test.ts:a meeting's sheet whose read lands while the jump is up leaves Esc's focus on the meeting pressed (#5805), which test/webkit-known-failing.json doesn't list: locator.waitFor: Timeout 30000ms exceeded. / Call log: /   - waiting for locator('[data-calendar-view][data-span=\\'week\\']') to be visible", "2026-12-06T20:37:10.0497204Z ##[error]webkit failed test/state-explorer-more-window.test.ts:the state explorer: the jump and find draws its first frame finished, which test/webkit-known-failing.json doesn't list: 2 subtests failed", "2026-12-06T20:37:10.0501194Z ##[error]webkit failed test/state-ouro-reach-window.test.ts:the state explorer's Ouro pass: the first launches still reading, which test/webkit-known-failing.json doesn't list: 1 subtest failed", "2026-12-06T20:37:10.0507328Z ##[error]webkit failed test/state-shot-window.test.ts:call controls stay visible for a slow picture without showing a tooltip, which test/webkit-known-failing.json doesn't list: locator.click: Timeout 30000ms exceeded. / Call log: /   - waiting for getByRole('button', { name: 'Join muted', exact: true })", "2026-12-06T20:37:10.0512285Z ##[error]Process completed with exit code 1." ];

test("parseNotes: a recorded red tick's WebKit shard names the same failing tests from its annotations as parseLog from its log", async () => {
  const fromLog = await parseLog(RECORDED_LOG);
  assert.equal(fromLog.tests.length, 5);
  assert.deepEqual(parseNotes([...RECORDED_NOTES].reverse(), [{ name: "Judge", conclusion: "failure" }])?.tests, fromLog.tests);
});

test("parseNotes: only notes that explain the whole failure stand in for the log: a `not ok` with TAP's lines, one failed step, nothing unnamed", async () => {
  const fail = (message, title = "", path = ".github") => ({ annotation_level: "failure", title, message, path });
  const exit = fail("Process completed with exit code 1.");
  const one = [{ name: "npm test", conclusion: "failure" }];
  // A `not ok` whose message is the test's name and the lines TAP prints under it reads as parseLog reads that TAP.
  const tap = TAP("migrates", "test/x.test.ts", "see src/y.ts:3");
  const yaml = tap.slice(3, 9).map((l) => l.replace(/^\S+ /, "")).filter((l) => !/^\s*location:/.test(l));
  const nok = fail(["migrates", ...yaml].join("\n"), "not ok", "test/x.test.ts");
  const fromLog = (await parseLog(tap)).tests[0];
  assert.deepEqual(parseNotes([nok, exit], one), { tests: [{ ...fromLog, location: "test/x.test.ts" }], errors: [] }, "the same name and text, so failureMessage and evidence read it the same");
  // e8ebd50b's three (ourostack/.github#592): each leaves the job to its log.
  assert.equal(parseNotes([nok, exit, fail("Process completed with exit code 2.")], [...one, { name: "typecheck", conclusion: "failure" }]), null, "two failed steps: the other can fail with nothing annotated");
  assert.equal(parseNotes([nok, exit], [...one, { name: "typecheck", conclusion: "failure" }]), null, "two failed steps, one exit line kept");
  assert.equal(parseNotes([nok, fail('"slow" (test/z.test.ts:4:3) timed out after 120000 ms (--test-timeout).', "Test timed out", "test/z.test.ts"), exit], one), null, "a timeout's note names no test the notes explain");
  assert.equal(parseNotes([...Array.from({ length: 9 }, () => nok), exit], one), null, "9 tests and the exit line fill a step's 10: more may be cut");
  assert.equal(parseNotes(Array.from({ length: 9 }, () => nok), one), null, "no exit line: it was cut, or the step failed some other way");
  // Nor a `not ok` that can't name its file, has no name, or may have lost its end; a job with nothing named, a cap, or no list.
  assert.equal(parseNotes([fail("migrates\nerror: |-\n  boom", "not ok"), exit], one), null, "no file= given: GitHub's `.github`");
  assert.equal(parseNotes([fail("\nerror: boom", "not ok", "test/x.test.ts"), exit], one), null);
  assert.equal(parseNotes([fail(`migrates\nerror: ${"x".repeat(4096)}`, "not ok", "test/x.test.ts"), exit], one), null, "cut at 4,096");
  assert.equal(parseNotes([fail("screenshots: a picture moved", "screenshots"), exit], one), null, "no test named");
  assert.equal(parseNotes([nok, exit, ...Array.from({ length: 48 }, () => ({ annotation_level: "notice", title: "feel", message: "x", path: ".github" }))], one), null, "50 annotations: the job's cap");
  assert.equal(parseNotes(undefined, one), null, "a job read without its annotations");
  assert.equal(parseNotes([nok, exit], undefined), null, "or without its steps");
  // Colour and Windows line ends come off, as parseLog takes them off.
  assert.equal(parseNotes([fail("\u001b[31mwebkit failed test/x.test.ts:case, which l.json doesn't list: boom\u001b[39m\r\nmore"), exit], one)?.tests[0]?.text, "webkit: boom");
});

test("runFailures: a red job whose own annotations name its failing tests is judged from them, its log unread; one whose don't is read", async () => {
  const red = run({ node_id: "WFR_8" });
  const tick = (annotations) => {
    const cache = {};
    Object.defineProperty(cache, "live", { value: new Map() });
    const a = fakeChecks({ WFR_8: [graphCheck(8, { name: "window tests (WebKit, 15/16)", conclusion: "FAILURE", steps: [{ name: "Judge", number: 5, status: "COMPLETED", conclusion: "FAILURE" }], annotations })] });
    a.logs = 0;
    a.lines = async function* () { a.logs++; yield* RECORDED_LOG; };
    return { a, cache };
  };
  const failures = async (annotations) => {
    const { a, cache } = tick(annotations);
    await prefetchJobs(a, cache, [red]);
    const files = new Set(RECORDED_LOG.map((l) => / failed (\S+?\.test\.ts)/.exec(l)?.[1]).filter(Boolean));
    const got = await runFailures("o/r", red, { a, files, cache });
    return { logs: a.logs, failures: got.failures ?? [] };
  };
  const named = await failures(RECORDED_NOTES.map((x) => ({ annotationLevel: x.annotation_level.toUpperCase(), title: x.title, message: x.message, path: x.path })));
  const read = await failures([{ annotationLevel: "FAILURE", title: "", message: "Process completed with exit code 1.", path: ".github" }]);
  assert.equal(named.logs, 0, "named by its annotations: no log read");
  assert.equal(read.logs, 1, "no test named: its log is read");
  assert.equal(named.failures.length, 5);
  assert.deepEqual(named.failures, read.failures, "the same failures, keys, roots, texts and order either way");
});

test("runFailures: stopped jobs do not hide a cancelled job that exceeded its time limit", async () => {
  for (const attached of [false, true]) {
    const timed = { id: 71, name: "Mac tests", status: "completed", conclusion: "cancelled", runner_id: 1, steps: [{ name: "Test", status: "completed", conclusion: "cancelled" }] };
    const stopped = { id: 72, name: "Waiting tests", status: "completed", conclusion: "failure", runner_id: 1, steps: [{ name: "Stop failed run", status: "completed", conclusion: "failure" }] };
    const annotations = {
      71: [{ annotation_level: "failure", message: "The job running on runner has exceeded the maximum execution time of 30 minutes." }, { annotation_level: "failure", message: "The operation was canceled." }],
      72: [{ annotation_level: "failure", message: "Not run: this main run had already failed (Mac tests), so it can't be released. Main's next run tests this." }],
    };
    if (attached) for (const j of [timed, stopped]) j.annotations = annotations[j.id];
    const red = run({ jobs: [stopped, timed] });
    const a = fakeGitHub([red], { "job:71": ["##[error]The operation was canceled."] }, { annotations });
    const cache = { jobs: { 71: { v: 3, tests: [], errors: [] } } };
    const read = async () => "jobs:\n  mac:\n    name: Mac tests\n    steps:\n      - name: Test\n        run: node test/x.test.ts\n";
    const got = await runFailures("o/r", red, { a, files: FILES, cache, read });
    assert.deepEqual(got.failures?.map((f) => ({ job: f.job, step: f.step, roots: f.roots })), [
      { job: "Mac tests", step: "Test", roots: ["test/x.test.ts"] },
    ], attached ? "GraphQL annotations" : "REST annotations");
    assert.ok(!a.calls.some(([method, path]) => method === "lines" && path.includes("/72/")), "the stopped job's log is not read");
    assert.equal(timed.conclusion, "cancelled", "the API job is not mutated");
    assert.equal(timed.steps[0].conclusion, "cancelled");
  }
});

test("runFailures: manual and superseding cancellations are not failures, even beside a stopped job", async () => {
  for (const message of ["The operation was canceled.", "Cancelled by a newer run"]) {
    const red = run({ jobs: [
      { id: 71, name: "Mac tests", status: "completed", conclusion: "cancelled", runner_id: 1, steps: [{ name: "Test", conclusion: "cancelled" }], annotations: [{ annotation_level: "failure", message }] },
      { id: 72, name: "Waiting tests", status: "completed", conclusion: "failure", runner_id: 1, steps: [{ name: "Stop failed run", conclusion: "failure" }], annotations: [{ annotation_level: "failure", message: "Not run: this main run had already failed (Mac tests)" }] },
    ] });
    const a = fakeGitHub([red], {});
    const got = await runFailures("o/r", red, { a, files: FILES });
    assert.equal(got.failures, undefined, message);
    assert.ok(!a.calls.some(([method]) => method === "lines"), "neither cancellation nor stopped job needs a log");
  }
});

test("runFailures: an ordinary failed job is still judged beside stopped jobs with either annotation title", async () => {
  for (const title of ["", "infra"]) {
    const red = run({ jobs: [
      { id: 71, name: "Tests", status: "completed", conclusion: "failure", runner_id: 1, steps: [{ name: "Test", conclusion: "failure" }] },
      { id: 72, name: "Waiting tests", status: "completed", conclusion: "failure", runner_id: 1, steps: [{ name: "Stop failed run", conclusion: "failure" }], annotations: [{ annotation_level: "failure", title, message: "Not run: this main run had already failed (Tests)" }] },
    ] });
    const a = fakeGitHub([red], { "job:71": TAP("x works", "test/x.test.ts") });
    const got = await runFailures("o/r", red, { a, files: FILES });
    assert.deepEqual(got.failures?.map((f) => [f.job, f.test]), [["Tests", "x works"]]);
  }
});

// GitHub ends a run `cancelled` when the only job that didn't pass ran out of time, as it does one a person stopped.
const HUNG = [{ annotation_level: "failure", message: "The job has exceeded the maximum execution time of 1h0m0s" }, { annotation_level: "failure", message: "The operation was canceled." }];
const macJob = (id, notes, conclusion = "cancelled") => ({ id, name: "Mac tests", status: "completed", conclusion, runner_id: 1, steps: [{ name: "Test", status: "completed", conclusion }], ...(notes ? { annotations: notes } : {}) });
const hungMain = async (notes, conclusion, cfg = {}, logs = {}) => {
  const g = run({ conclusion: "success", head_sha: sha("g") });
  const red = run({ head_sha: sha("n") });
  const vr = run({ event: "workflow_dispatch", head_branch: verifyBranch(sha("n")), head_sha: sha("n"), conclusion });
  const stopped = { id: 72, name: "Waiting tests", status: "completed", conclusion: "failure", runner_id: 1, steps: [{ name: "Stop failed run", conclusion: "failure" }], annotations: [{ annotation_level: "failure", message: "Not run: this main run had already failed (Mac tests)" }] };
  const jobsOf = { [red.id]: [macJob(71, HUNG), stopped], [vr.id]: [macJob(81, notes, conclusion)], [g.id]: [macJob(61, null, "success")] };
  const gh = fakeGitHub([red, g], { "job:71": ["##[error]The operation was canceled."], "job:81": ["##[error]The operation was canceled."], ...logs }, { dispatched: [vr], jobsOf });
  const s = src({ read: async (_, p) => (p === ".github/workflows/ci.yml" ? "jobs:\n  mac:\n    name: Mac tests\n    steps:\n      - name: Test\n        run: node test/x.test.ts\n" : SRC[p] ?? null) });
  const { results } = await analyse("o/r", verdicts([red, g])[0], { a: gh, src: s, cfg });
  await check("o/r", { workflows: ["ci"], minRedMinutes: 0, rerun: false, ...cfg }, { a: gh, now: NOW, apply: true, log() {}, source: async () => s });
  return { results: results.map((x) => [x.failure.job, x.confirmed, x.flake]), verifies: gh.calls.filter(([m, p, b]) => m === "post" && /\/dispatches$/.test(p) && b.ref === verifyBranch(sha("n"))).length };
};
test("a verify run that ran out of time as main's did confirms the hang, and isn't started again", async () => {
  for (const cfg of [{}, { verifyInput: { ci: { input: "jobs" } } }]) {
    const mode = cfg.verifyInput ? "verifyInput" : "whole";
    assert.deepEqual(await hungMain(HUNG, "cancelled", cfg), { results: [["Mac tests", true, false]], verifies: 0 }, `${mode}: hung again`);
    assert.deepEqual(await hungMain([{ annotation_level: "failure", message: "The operation was canceled." }], "cancelled", cfg), { results: [["Mac tests", false, false]], verifies: 1 }, `${mode}: one somebody stopped says nothing, and runs again`);
    for (const why of ["The operation was canceled.", "Cancelled by a newer run"]) {
      const quoting = [{ annotation_level: "failure", message: `Expected output to contain:\n${HUNG[0].message}` }, { annotation_level: "failure", message: why }];
      assert.deepEqual(await hungMain(quoting, "cancelled", cfg), { results: [["Mac tests", false, false]], verifies: 1 }, `${mode}: nor does one whose failed test quotes GitHub`);
    }
    assert.deepEqual(await hungMain(null, "success", cfg), { results: [["Mac tests", false, true]], verifies: 0 }, `${mode}: one that passed is a flake`);
  }
});

test("a job that failed a test and then ran out of time is judged on both", async () => {
  const main = { "job:71": TAP("x works", "test/x.test.ts") };
  const passed = ["2026-12-29T10:00:00.0Z ok 1 - x works"];
  const both = async (...args) => (await hungMain(...args)).results.map(([, confirmed, flake]) => [confirmed, flake]);
  assert.deepEqual(await both(HUNG, "cancelled", {}, { ...main, "job:81": passed }), [[false, true], [true, false]], "the test passed, and the job hung again");
  assert.deepEqual(await both(null, "success", {}, { ...main, "job:81": passed }), [[false, true], [false, true]], "both passed");
  assert.deepEqual(await both(null, "failure", {}, { ...main, "job:81": main["job:71"] }), [[true, false], [false, false]], "the test failed again, with no hang");
});

test("runFailures: only GitHub's and the stop step's own words count, never a test's that quotes them", async () => {
  const STOP = "Not run: this main run had already failed";
  const quoting = { annotation_level: "failure", message: `Expected output to contain:\n${STOP} (Mac tests)` };
  for (const message of [STOP, `${STOP} (Tests), so it can't be released.`]) {
    const red = run({ jobs: [{ ...macJob(71, null, "failure"), name: "Tests" }, { ...macJob(72, null, "failure"), name: "Waiting tests" }] });
    const a = fakeGitHub([red], { "job:71": TAP("x works", "test/x.test.ts"), "job:72": ["##[error]stopped"] }, { annotations: { 71: [quoting], 72: [{ annotation_level: "failure", message }] } });
    // What the version before kept of them: joined, with nothing to tell a quote's line from an annotation's first.
    const before = { notes: { 71: { notes: quoting.message, paths: [] }, 72: { notes: message, paths: [] } } };
    for (const [kept, cache] of [["none", null], ["the version before's", before], ["this version's", before]]) {
      const got = await runFailures("o/r", red, { a, files: FILES, cache });
      assert.deepEqual(got.failures?.map((f) => [f.job, f.test]), [["Tests", "x works"]], `${message}, cache: ${kept}`);
    }
  }
  const quoted = [{ annotation_level: "failure", message: 'Expected output to contain:\nThe job has exceeded the maximum execution time of 1h0m0s' }, { annotation_level: "failure", message: "The operation was canceled." }];
  const red = run({ jobs: [macJob(71, quoted)] });
  assert.equal((await runFailures("o/r", red, { a: fakeGitHub([red], {}), files: FILES })).failures, undefined, "a person cancelled it");
});

test("cause: a run at the culprit that ran out of time failed there, as one that ended red did", async () => {
  const cause = [...Array.from({ length: 5 }, () => ["g", false]), ...Array.from({ length: 5 }, () => ["p", true, "completed", "cancelled"])];
  const judged = async (notes) => {
    const jobsOf = {};
    const { gh, g, d, red, verify, causeRuns } = rowsCase({ cause, jobsOf });
    const hung = (id) => [{ ...macJob(id * 10, notes), name: "npm test" }];
    jobsOf[red.id] = hung(red.id).map((j) => ({ ...j, annotations: HUNG }));
    jobsOf[verify.id] = [{ ...hung(verify.id)[0], annotations: HUNG }];
    jobsOf[red.id].push({ id: 72, name: "stopped", status: "completed", conclusion: "failure", runner_id: 1, steps: [{ name: "Stop", conclusion: "failure" }], annotations: [{ annotation_level: "failure", message: "Not run: this main run had already failed (npm test)" }] });
    verify.conclusion = "cancelled";
    for (const r of [g, d]) jobsOf[r.id] = [{ ...macJob(r.id * 10, null, "success"), name: "npm test" }];
    for (const r of causeRuns) jobsOf[r.id] = r.conclusion === "cancelled" ? hung(r.id) : [{ ...macJob(r.id * 10, null, "success"), name: "npm test" }];
    const lines = await tick(gh);
    return { said: lines.join("\n"), reported: writes(gh).some(isReport), dispatched: writes(gh).filter((c) => /\/dispatches$/.test(c[1])).length };
  };
  const hung = await judged(HUNG);
  assert.deepEqual([hung.reported, hung.dispatched], [true, 0], hung.said);
  const stopped = await judged([{ annotation_level: "failure", message: "The operation was canceled." }]);
  assert.deepEqual([stopped.reported, stopped.dispatched], [false, 1], stopped.said);
});

// A main run whose only bad job ran out of time ends `cancelled` as a whole (#1077).
const MAC_YML = "jobs:\n  mac:\n    name: Mac tests\n    steps:\n      - name: Test\n        run: node test/x.test.ts\n";
const macSrc = () => src({ read: async (_, p) => (p === ".github/workflows/ci.yml" ? MAC_YML : SRC[p] ?? null) });
const cancelledMain = (over = {}) => run({ head_sha: sha("n"), conclusion: "cancelled", run_started_at: at(70), updated_at: at(8), ...over });
const lintJob = { id: 73, name: "Lint", status: "completed", conclusion: "success", runner_id: 1, steps: [{ name: "Lint", status: "completed", conclusion: "success" }] };
const BY_HAND = [{ annotation_level: "failure", message: "The operation was canceled." }];
const BY_PUSH = [{ annotation_level: "failure", message: "Canceling since a higher priority waiting request for main exists" }, ...BY_HAND];

test("a main run whose only bad job ran out of time is red at the step that hung", async () => {
  const g = run({ conclusion: "success", head_sha: sha("g") });
  const red = cancelledMain();
  const jobsOf = { [red.id]: [macJob(71, null), lintJob], [g.id]: [macJob(61, null, "success"), lintJob] };
  const gh = fakeGitHub([red, g], { "job:71": ["##[error]The operation was canceled."] }, { jobsOf, annotations: { 71: HUNG } });
  const lines = [];
  await check("o/r", { workflows: ["ci"], minRedMinutes: 0, rerun: false }, { a: gh, now: NOW, apply: true, log: (l) => lines.push(l), source: async () => macSrc() });
  assert.ok(lines.some((l) => l.startsWith(`o/r: ci red at ${sha("n").slice(0, 7)}`)), lines.join("\n"));
  assert.equal(gh.calls.filter(([m, p]) => m === "post" && /\/dispatches$/.test(p)).length, 1, "a verify run is started");
  const [v] = verdicts(await markPartial("o/r", [red, g], gh));
  const { results } = await analyse("o/r", v, { a: gh, src: macSrc() });
  assert.deepEqual(results.map((x) => [x.failure.job, x.failure.step]), [["Mac tests", "Test"]]);
});

test("a main run that a person or a newer push cancelled, or whose retry covered the hang, is still not red", async () => {
  const gate = { ...lintJob, id: 74, name: "Real unfold" };
  for (const [why, notes, others] of [["by hand", BY_HAND, []], ["by a newer push", BY_PUSH, []], ["gate passed", HUNG, [gate]]]) {
    const g = run({ conclusion: "success", head_sha: sha("g") });
    const red = cancelledMain();
    const gh = fakeGitHub([red, g], {}, { jobsOf: { [red.id]: [macJob(71, notes), ...others] } });
    const [v] = verdicts(await markPartial("o/r", [red, g], gh));
    assert.deepEqual([v.state, red.partial], ["green", false], why);
  }
  // A runner that died gets the time-limit annotation too, but its step is never closed: that is no hung step.
  const lost = { ...macJob(71, HUNG), steps: [{ name: "Test", status: "in_progress", conclusion: null }] };
  const red = cancelledMain();
  await markPartial("o/r", [red], fakeGitHub([red], {}, { jobsOf: { [red.id]: [lost] } }));
  assert.equal(red.partial, false, "lost runner");
});

test("a hang that isn't the code's leaves its run without a verdict, so it hides and widens nothing", async () => {
  const unit = (id, conclusion) => ({ id, name: "Unit", status: "completed", conclusion, runner_id: 1, steps: [{ name: "Test", status: "completed", conclusion }] });
  const soft = "jobs:\n  mac:\n    name: Mac tests\n    continue-on-error: true\n    steps:\n      - name: Test\n        run: node test/x.test.ts\n";
  const kinds = {
    "named report-only": [{ ...macJob(71, HUNG), name: "Mac tests (report-only)" }, MAC_YML],
    "continue-on-error": [macJob(71, HUNG), soft],
    "hung in checkout": [{ ...macJob(71, HUNG), steps: [{ name: "Run actions/checkout@v4", status: "completed", conclusion: "cancelled" }] }, MAC_YML],
  };
  for (const [why, [hang, yml]] of Object.entries(kinds)) {
    const ask = async (runs, jobsOf) => {
      const gh = fakeGitHub(runs, {}, { jobsOf });
      const get = gh.get;
      gh.get = async (p) => (p.includes("/contents/") ? (gh.calls.push(["get", p]), { content: Buffer.from(yml).toString("base64") }) : get(p));
      const cache = {};
      const [v] = verdicts(await markPartial("o/r", runs, gh, null, cache));
      const contents = () => gh.calls.filter(([, p]) => p.includes("/contents/")).length;
      const first = contents();
      await markPartial("o/r", runs, gh, null, cache);
      assert.equal(contents(), first, `${why}: its workflow isn't read again next tick`);
      return v;
    };
    const g = run({ conclusion: "success", head_sha: sha("g") });
    const path = ".github/workflows/ci.yml";
    const brief = () => cancelledMain({ path, run_started_at: at(9), updated_at: at(8) });

    const alone = cancelledMain({ path });
    assert.equal((await ask([alone, g], { [alone.id]: [hang] })).state, "green", `${why}: alone`);

    const [oldBrief, newHang] = [brief(), cancelledMain({ path })];
    const over = await ask([newHang, oldBrief, g], { [newHang.id]: [hang], [oldBrief.id]: [unit(51, "failure")] });
    assert.deepEqual(over.reds.map((r) => r.id), [oldBrief.id], `${why}: newer than a brief run's failure`);

    const [oldHang, newBrief] = [cancelledMain({ path }), brief()];
    const under = await ask([newBrief, oldHang, g], { [oldHang.id]: [hang], [newBrief.id]: [unit(51, "failure")] });
    assert.deepEqual(under.reds.map((r) => r.id), [newBrief.id], `${why}: older than a brief run's failure`);

    const [passed, failed] = [cancelledMain({ path }), run({ path })];
    const bounds = await ask([failed, passed, g], { [passed.id]: [unit(50, "success"), hang], [failed.id]: [unit(51, "failure")] });
    assert.deepEqual([bounds.reds.map((r) => r.id), bounds.passing.map((x) => x.run.id)], [[failed.id], [passed.id]], `${why}: what its run passed still bounds a failure`);
  }
});

test("a hang whose workflow can't be read waits for a tick that can tell, and its shards share one read", async () => {
  const g = run({ conclusion: "success", head_sha: sha("g") });
  const red = cancelledMain();
  const shards = [1, 2, 3].map((i) => ({ ...macJob(70 + i, HUNG), name: `Mac tests (${i}/3)` }));
  const cache = {};
  const tick = async (answer) => {
    const gh = fakeGitHub([red, g], {}, { jobsOf: { [red.id]: shards } });
    const get = gh.get;
    let reads = 0;
    gh.get = async (p) => (p.includes("/contents/") ? (reads++, answer(p)) : get(p));
    const [v] = verdicts(await markPartial("o/r", [red, g], gh, null, cache));
    return [v.state, reads];
  };
  const fails = (status) => (p) => {
    throw new Error(`GET ${p}: gh: no (HTTP ${status})`);
  };
  assert.equal((await tick(fails(503)))[0], "green", "unread: no verdict yet");
  assert.deepEqual(await tick(() => ({ content: Buffer.from(MAC_YML).toString("base64") })), ["red", 1], "read once for three shards");
  const gone = cancelledMain();
  const gh = fakeGitHub([gone], {}, { jobsOf: { [gone.id]: shards } });
  const get = gh.get;
  gh.get = async (p) => (p.includes("/contents/") ? fails(404)(p) : get(p));
  assert.equal(verdicts(await markPartial("o/r", [gone], gh))[0].state, "red", "a workflow that isn't there is an answer");
});

test("a second attempt that hangs has failed again", async () => {
  const attempts = async (first, second, ...others) => {
    const red = cancelledMain({ run_attempt: 2 });
    const jobsOf = {
      [`${red.id}/1`]: [{ ...macJob(71, first[0], first[1]), started_at: at(70) }],
      [red.id]: [{ ...macJob(81, second), started_at: at(30) }, ...others],
    };
    await markPartial("o/r", [red], fakeGitHub([red], {}, { jobsOf }));
    return [red.partial, red.failedAgain];
  };
  assert.deepEqual(await attempts([null, "failure"], HUNG), [true, true], "failed, then hung");
  assert.deepEqual(await attempts([HUNG, "cancelled"], HUNG), [true, true], "hung both times");
  assert.deepEqual(await attempts([HUNG, "cancelled"], BY_HAND), [true, false], "hung, and its re-run was cancelled");
  assert.deepEqual(await attempts([BY_HAND, "cancelled"], BY_HAND), [false, false], "cancelled both times");
  const gate = { ...lintJob, id: 74, name: "Real unfold", started_at: at(30) };
  assert.deepEqual(await attempts([HUNG, "cancelled"], HUNG, gate), [false, false], "the second attempt's retry covered the hang");
});

test("a job that ran out of time again when it was re-run is reported as having failed again", async () => {
  const g = run({ conclusion: "success", head_sha: sha("g") });
  const red = cancelledMain({ run_attempt: 2 });
  const jobsOf = {
    [`${red.id}/1`]: [{ ...macJob(71, HUNG), started_at: at(70) }],
    [red.id]: [{ ...macJob(81, HUNG), started_at: at(30) }],
    [g.id]: [macJob(61, null, "success")],
  };
  const gh = fakeGitHub([red, g], {}, { jobsOf });
  // No verify run can be started, so the two attempts are all the proof there is.
  const post = gh.post;
  gh.post = async (p, body) => {
    if (/dispatches|git\/refs/.test(p)) throw new Error(`POST ${p}: gh: Resource not accessible by integration (HTTP 403)`);
    return post(p, body);
  };
  const lines = [];
  await check("o/r", { workflows: ["ci"], minRedMinutes: 0 }, { a: gh, now: NOW, apply: true, log: (l) => lines.push(l), source: async () => macSrc() });
  const said = gh.calls.filter(([m, p]) => m === "post" && /\/issues$/.test(p)).map(([, , b]) => b.body).join("\n");
  assert.match(said, /failed again when its jobs were re-run/, lines.join("\n"));
});

test("a bisect run judges a job that ran out of time, and fails it there", async () => {
  const judged = async (notes) => {
    const b = cancelledMain({ event: "workflow_dispatch", head_branch: `auto-revert/bisect-${"b".repeat(12)}`, head_sha: sha("b"), bisect: true });
    await markPartial("o/r", [b], fakeGitHub([b], {}, { jobsOf: { [b.id]: [macJob(71, notes)] } }));
    return [[...b.judged], b.partial];
  };
  assert.deepEqual(await judged(HUNG), [["Mac tests"], true]);
  assert.deepEqual(await judged(BY_HAND), [[], false]);
});

test("rerunFailed: the job that ran out of time in a cancelled run is the one re-run", async () => {
  const red = cancelledMain();
  const gh = fakeGitHub([red], {}, { jobsOf: { [red.id]: [macJob(71, HUNG), lintJob] } });
  assert.equal(await rerunFailed("o/r", red, { apply: true, a: gh, cancelled: true, log() {} }), true);
  assert.deepEqual(gh.calls.filter(([m]) => m === "post").map(([, p]) => p), ["/repos/o/r/actions/jobs/71/rerun"]);
});

test("yieldTo (waitingFor) is lazy: a red tick that dispatches nothing or is already at maxProbes reads no yieldTo workflow runs or jobs", async () => {
  const g = run({ conclusion: "success", head_sha: sha("g") });
  const n = run({ head_sha: sha("n") });
  const vGoing = run({ event: "workflow_dispatch", head_sha: sha("n"), head_branch: verifyBranch(sha("n")), status: "in_progress", conclusion: null });
  const gh = fakeGitHub([n, g], { [n.id]: TAP("x works", "test/x.test.ts") }, { dispatched: [vGoing] });
  const yieldReads = [];
  const origGet = gh.get;
  gh.get = async (p) => {
    if (p.includes("release-main")) yieldReads.push(p);
    return origGet(p);
  };
  const lines = [];
  await check("o/r", { workflows: ["ci"], verifyInput: { ci: { input: "jobs" } }, maxProbes: 1, minRedMinutes: 0, rerun: false, yieldTo: ["release-main"] }, { a: gh, now: NOW, apply: true, log: (l) => lines.push(l), source: async () => src() });
  assert.deepEqual(yieldReads, [], "no yieldTo runs or jobs read when no probe is dispatched");
  assert.ok(!lines.some((l) => /dispatching nothing this tick/.test(l)), lines.join("\n"));
});

test("earlierReds reuses readHistory's rawByWf when it covers the window, and falls back to runsFrom when truncated short of from", async () => {
  const g = run({ conclusion: "success", head_sha: sha("g"), created_at: at(70) });
  const n = run({ head_sha: sha("n"), created_at: at(5) });
  const e1 = run({ head_sha: sha("e"), created_at: at(200) });
  const logs = { [n.id]: TAP("x works", "test/x.test.ts"), [e1.id]: TAP("x works", "test/x.test.ts") };
  const gh = fakeGitHub([n, g, e1], logs);
  const hist = await readHistory("o/r", gh.get, { workflows: ["ci"], now: NOW });
  const beforeCalls = gh.calls.filter((c) => c[1].includes("created=")).length;
  const reds = await earlierReds("o/r", n, g.created_at, { a: gh, files: FILES, until: new Date(NOW).toISOString(), history: hist });
  assert.deepEqual(reds.map((x) => x.run.id), [e1.id]);
  assert.equal(gh.calls.filter((c) => c[1].includes("created=")).length, beforeCalls, "zero created= REST reads when readHistory already holds the complete workflow list");

  // Truncated history (incomplete and oldest run newer than `from`): must fall back to runsFrom.
  const truncated = [];
  truncated.rawByWf = new Map([["1|push", { runs: [n, g], complete: false }]]);
  const gh2 = fakeGitHub([n, g, e1], logs);
  const reds2 = await earlierReds("o/r", n, g.created_at, { a: gh2, files: FILES, until: new Date(NOW).toISOString(), history: truncated });
  assert.deepEqual(reds2.map((x) => x.run.id), [e1.id]);
  assert.equal(gh2.calls.filter((c) => c[1].includes("created=")).length, 1, "falls back to runsFrom when readHistory did not reach `from`");

  // Repo-wide /actions/runs (workflows: null) mixes workflows: each workflow's runs are kept under its own id, never the
  // whole list under raw[0].workflow_id, and earlierReds takes its workflow's from there (#583).
  const other = run({ workflow_id: 2, name: "other", path: ".github/workflows/other.yml", head_sha: sha("o"), created_at: at(150) });
  const mixedGh = fakeGitHub([n, g, other, e1], { ...logs, [other.id]: TAP("other fails", "test/y.test.ts") });
  const mixedHist = await readHistory("o/r", mixedGh.get, { workflows: null, now: NOW });
  assert.deepEqual([...mixedHist.rawByWf].map(([k, h]) => [k, h.runs.map((r) => r.id)]), [["1|push", [n.id, g.id, e1.id]], ["2|push", [other.id]]]);
  const mixedReds = await earlierReds("o/r", n, g.created_at, { a: mixedGh, files: FILES, until: new Date(NOW).toISOString(), history: mixedHist });
  assert.deepEqual(mixedReds.map((x) => x.run.id), [e1.id], "only its own workflow's reds");
  assert.equal(mixedGh.calls.filter((c) => c[1].includes("created=")).length, 0, "no created= read: the repo-wide list reaches `from`");
  // A repo-wide list cut short of `from` (more pages, its oldest run newer) is read again by created=.
  const short = await readHistory("o/r", fakeGitHub([n, g], logs).get, { workflows: null, now: NOW, perPage: 2, maxPages: 1 });
  const gh3 = fakeGitHub([n, g, e1], logs);
  assert.deepEqual((await earlierReds("o/r", n, g.created_at, { a: gh3, files: FILES, until: new Date(NOW).toISOString(), history: short })).map((x) => x.run.id), [e1.id]);
  assert.equal(gh3.calls.filter((c) => c[1].includes("created=")).length, 1);
});

test("parseLog ignores TAP # TODO and # SKIP directives (and their YAML blocks) while keeping real failures", async () => {
  const log = [
    "2026-12-14T10:00:00.0Z # Subtest: [TB-04] narrow: each place's name shows once there too",
    "2026-12-14T10:00:00.1Z     not ok 1 - [TB-04] narrow: each place's name shows once there too # TODO tracked in \\#21199",
    "2026-12-14T10:00:00.2Z       ---",
    "2026-12-14T10:00:00.2Z       duration_ms: 15.8",
    "2026-12-14T10:00:00.2Z       location: '/home/runner/work/r/r/test/helpers/window-toolbar-ledger.ts:42:3'",
    "2026-12-14T10:00:00.2Z       failureType: 'testCodeFailure'",
    "2026-12-14T10:00:00.2Z       error: 'AssertionError: expected 1 to equal 2'",
    "2026-12-14T10:00:00.2Z       ...",
    "2026-12-14T10:00:00.3Z     not ok 2 - bare todo case # TODO",
    "2026-12-14T10:00:00.4Z       ---",
    "2026-12-14T10:00:00.4Z       error: 'AssertionError: still TODO'",
    "2026-12-14T10:00:00.4Z       ...",
    "2026-12-14T10:00:00.5Z     not ok 3 - skipped case # SKIP windows only",
    "2026-12-14T10:00:00.6Z     not ok 4 - real failure \\#123",
    "2026-12-14T10:00:00.7Z       ---",
    "2026-12-14T10:00:00.7Z       location: '/home/runner/work/r/r/test/x.test.ts:10:3'",
    "2026-12-14T10:00:00.7Z       error: 'real boom'",
    "2026-12-14T10:00:00.7Z       ...",
    "2026-12-14T10:00:00.8Z     not ok 5 - real failure #123",
    "2026-12-14T10:00:00.9Z       ---",
    "2026-12-14T10:00:00.9Z       location: '/home/runner/work/r/r/test/y.test.ts:20:3'",
    "2026-12-14T10:00:00.9Z       error: 'second boom'",
    "2026-12-14T10:00:00.9Z       ...",
    "2026-12-14T10:00:01.0Z ok 6 - passing",
  ];
  const parsed = await parseLog(log);
  assert.deepEqual(
    parsed.tests.map((t) => ({ name: t.name, location: t.location })),
    [
      { name: "real failure \\#123", location: "/home/runner/work/r/r/test/x.test.ts:10:3" },
      { name: "real failure #123", location: "/home/runner/work/r/r/test/y.test.ts:20:3" },
    ],
  );
  assert.deepEqual(parsed.errors, [], "skipped # TODO / # SKIP YAML blocks do not leak error lines into errors");
});

test("verifyRefs memoizes matching-refs/heads/auto-revert/verify- once per tick and invalidates on forgetVerifyRefs; workflowFiles caches across ticks", async () => {
  const reads = [];
  const a = {
    get: async (p) => {
      reads.push(p);
      if (p.includes("/git/matching-refs/heads/auto-revert/verify-")) return [{ ref: "refs/heads/auto-revert/verify-aaaaaaaaaaaa-cause-7-1-ci" }];
      if (p.endsWith("/contents/.github/workflows")) return [{ type: "file", path: ".github/workflows/ci.yml" }];
      return { workflow_runs: [run({ head_sha: sha("a"), conclusion: "failure" })] };
    },
  };
  assert.deepEqual(await verifyRefs(a, "o/r"), ["auto-revert/verify-aaaaaaaaaaaa-cause-7-1-ci"]);
  assert.deepEqual(await verifyRefs(a, "o/r"), ["auto-revert/verify-aaaaaaaaaaaa-cause-7-1-ci"]);
  assert.equal(reads.filter((p) => p.includes("matching-refs")).length, 1, "verifyRefs reads matching-refs once per tick");
  forgetVerifyRefs(a, "o/r");
  await verifyRefs(a, "o/r");
  assert.equal(reads.filter((p) => p.includes("matching-refs")).length, 2, "forgetVerifyRefs invalidates the memoized list");

  const cache = {};
  await readHistory("o/r", a.get, { workflows: ["ci"], cache, now: NOW });
  await readHistory("o/r", a.get, { workflows: ["ci"], cache, now: NOW + 60_000 });
  assert.equal(reads.filter((p) => p.endsWith("/contents/.github/workflows")).length, 1, "workflowFiles cached for LIST_FRESH_MS");
  await readHistory("o/r", a.get, { workflows: ["ci"], cache, now: NOW + LIST_FRESH_MS + 1 });
  assert.equal(reads.filter((p) => p.endsWith("/contents/.github/workflows")).length, 2, "workflowFiles refreshes after LIST_FRESH_MS");
});

test("probeRuns deduplicates within a tick and reuses larger per_page cache entries", async () => {
  const b = sha("b");
  const done = run({ event: "workflow_dispatch", head_sha: b, head_branch: verifyBranch(b), conclusion: "failure" });
  const reads = [];
  const a = { get: async (p) => (reads.push(p), { workflow_runs: [done] }) };
  const cache = {};
  // Within-tick memoization: 100 satisfies both 100 and 20 in the same tick.
  assert.deepEqual((await probeRuns(a, cache, "o/r", b, 100, { now: NOW })).map((r) => r.id), [done.id]);
  assert.deepEqual((await probeRuns(a, cache, "o/r", b, 20, { now: NOW })).map((r) => r.id), [done.id]);
  assert.equal(reads.length, 1);
  // Across ticks: cached per_page=100 entry also satisfies per_page=20.
  assert.deepEqual((await probeRuns(a, JSON.parse(JSON.stringify(cache)), "o/r", b, 20, { now: NOW + 60_000 })).map((r) => r.id), [done.id]);
  assert.equal(reads.length, 1);
});

test("a GitHub outage is tried again 5, 20 and 60 s on before it fails the run; any other error at once", async () => {
  const waits = [];
  const sleep = async (ms) => waits.push(ms);
  let calls = 0;
  const flaky = async () => { calls += 1; if (calls < 4) throw new Error("gh: No server is currently available to service your request. (HTTP 503)"); return "ok"; };
  assert.equal(await overFaults(flaky, sleep), "ok");
  assert.deepEqual(waits, [5000, 20000, 60000]);
  await assert.rejects(overFaults(async () => { throw new Error("HTTP 503"); }, sleep), /503/);
  waits.length = 0;
  await assert.rejects(overFaults(async () => { throw new Error("HTTP 404"); }, sleep), /404/);
  assert.deepEqual(waits, [], "a 404 is an answer, not an outage");
});

// #630: a write whose answer was lost may have landed; sent again blindly, it opened a second issue or fired a second dispatch.
test("a read is tried again over a fault; a write whose answer was lost is looked for, and sent again only when it isn't there", async () => {
  // GitHub, offline: what each write made, which its reads list; the open issues' and GraphQL's first try is a 502. `faults` says how a write's
  // next sends fail: "lost" (made, then an EOF) or "refused" (a 502 before anything was made).
  const issues = [];
  const runs = [];
  const effects = [];
  const reads = [];
  const faults = new Map();
  const send = async (method, path, body) => {
    if (method === "GET" || method === "QUERY") {
      reads.push(path);
      if (/issues\?state=open|graphql/.test(path) && reads.filter((p) => p === path).length === 1) throw new Error(`${method} ${path}: HTTP 502: Bad Gateway`);
      if (method === "QUERY") return { data: {} };
      if (/\/issues\?state=open/.test(path)) return [...issues].reverse();
      if (/\/runs\?event=workflow_dispatch/.test(path)) return { workflow_runs: runs.filter((r) => path.includes(`branch=${encodeURIComponent(r.head_branch)}`)) };
      throw new Error(`GET ${path}: HTTP 404`);
    }
    const fault = faults.get(path)?.shift();
    if (fault === "refused") throw new Error(`${method} ${path}: HTTP 502: Bad Gateway`);
    effects.push([method, path, body?.title ?? body?.ref ?? null]);
    let made = "";
    if (/\/issues$/.test(path)) issues.push((made = { number: issues.length + 1, html_url: `https://x/issues/${issues.length + 1}`, ...body }));
    if (/\/dispatches$/.test(path)) runs.push({ id: runs.length + 1, head_branch: body.ref, created_at: new Date().toISOString() });
    if (fault === "lost") throw new Error(`${method} ${path}: Post "https://api.github.com${path}": unexpected EOF`);
    return made;
  };
  const waits = [];
  const http = transport(send, { sleep: async (ms) => waits.push(ms), wait: async () => false });
  const a = { get: (p) => http("GET", p), post: (p, b, o) => http("POST", p, b ?? {}, o) };
  const red = run({ name: "ci" });
  const c = { pr: 21, failures: [{ failure: { test: "alpha", file: "test/alpha.test.ts" }, first: red, base: red, prs: 3 }] };
  const title = "Main red: #21 is one suspect of several for main's ci";
  // An issue made, its answer lost: the read of the open issues is tried again, and the issue is found, not opened twice.
  faults.set("/repos/o/r/issues", ["lost"]);
  const made = await suspectIssue("o/r", c, "Picked from three", { run: red, apply: true, a, log: () => {} });
  assert.deepEqual(effects, [["POST", "/repos/o/r/issues", title]], "one issue");
  assert.equal(reads.filter((p) => p === "/repos/o/r/issues?state=open&per_page=100").length, 3, "read, tried again over its 502, then read to find the issue");
  assert.equal(made?.number, 1, "the issue it found is its answer");
  // A dispatch made, its answer lost: its run on the branch is found, and it isn't fired again.
  const ref = "auto-revert/verify-aaaaaaaaaaaa";
  const dispatches = "/repos/o/r/actions/workflows/ci.yml/dispatches";
  faults.set(dispatches, ["lost"]);
  await dispatchAt("o/r", "ci.yml", ref, {}, { a });
  assert.equal(effects.filter(([, p]) => p === dispatches).length, 1, "one dispatch");
  // A dispatch refused before anything was made: no run on its branch on two reads a wait apart (#637), so it is sent again,
  // and fires once.
  const other = "auto-revert/verify-bbbbbbbbbbbb";
  waits.length = 0;
  faults.set(dispatches, ["refused"]);
  await dispatchAt("o/r", "ci.yml", other, {}, { a });
  assert.deepEqual(effects.filter(([, p]) => p === dispatches).map(([, , r]) => r), [ref, other], "sent again once nothing was found");
  assert.deepEqual(waits, [5000, 20000], "looked for after the waits a read takes, absent both times");
  // Refused on every send: sent again once its absence is read twice, then looked for once more (the last wait) and its
  // outcome is unknown: two sends, not four.
  faults.set(dispatches, ["refused", "refused", "refused", "refused"]);
  waits.length = 0;
  const sentBefore = effects.length;
  await assert.rejects(dispatchAt("o/r", "ci.yml", "auto-revert/verify-cccccccccccc", {}, { a }), /HTTP 502: Bad Gateway \(outcome unknown/);
  assert.deepEqual(waits, [5000, 20000, 60000]);
  assert.deepEqual([faults.get(dispatches).length, effects.length - sentBefore], [2, 0], "two sends, both refused");
  // A write with nothing to find it by is never sent again: its error says its outcome is unknown.
  const rerun = "/repos/o/r/actions/runs/7/rerun-failed-jobs";
  faults.set(rerun, ["lost"]);
  await assert.rejects(http("POST", rerun, {}), /unexpected EOF \(outcome unknown/);
  assert.equal(effects.filter(([, p]) => p === rerun).length, 1, "one re-run");
  // A branch made twice is refused the second time, so making one is tried again like a read.
  faults.set("/repos/o/r/git/refs", ["refused"]);
  await http("POST", "/repos/o/r/git/refs", { ref: "refs/heads/x", sha: "a" });
  assert.equal(effects.filter(([, p]) => p === "/repos/o/r/git/refs").length, 1);
  // A GraphQL read (QUERY) is a read: tried again.
  assert.deepEqual(await http("QUERY", "/graphql", { query: "query { viewer { login } }" }), { data: {} });
});

// #637: after a lost write, a lookup that answers but is malformed (`{}`, `null`) or that GitHub hasn't caught up on yet (a
// well-formed empty list just after the write) read as absent, and the write was sent again: two dispatches, two issues, two
// comments. Only a well-formed list with no match, read twice a wait apart, proves nothing was made; anything else leaves the
// outcome unknown, and the next tick's reads find what it made before anything is written again.
test("a lost write whose lookup is malformed, null or not yet caught up is never sent again; only absence read twice is", async () => {
  const red = run({ name: "ci", html_url: "https://x/run/637" });
  const c = { pr: 21, failures: [{ failure: { key: "k", test: "alpha", file: "test/alpha.test.ts", jobs: ["npm test"] }, first: red, base: red, prs: 3 }] };
  const kinds = {
    dispatch: (a) => dispatchAt("o/r", "ci.yml", "auto-revert/verify-aaaaaaaaaaaa", {}, { a }),
    issue: (a) => suspectIssue("o/r", c, "Picked from three", { run: red, apply: true, a, log: () => {} }),
    comment: (a) => postKnown("o/r", c, ["it failed on main before"], { run: red, apply: true, a, log: () => {} }),
  };
  // How each lookup read after the write answers (`k`: the read's number since the write, `truth`: GitHub's real answer).
  // GitHub's count lags with its list (#643: a total_count beside no runs is unknown, not empty).
  const empty = (truth) => (Array.isArray(truth) ? [] : { ...truth, total_count: 0, workflow_runs: [] });
  const shapes = {
    "a malformed answer ({})": () => ({}),
    "a null answer": () => null,
    "a list of the wrong shape": (k, truth) => (Array.isArray(truth) ? { items: truth } : { workflow_runs: {} }),
    "a well-formed empty list just after the write, then the real one": (k, truth) => (k === 1 ? empty(truth) : truth),
    "a transient 502, then the real one": (k, truth) => {
      if (k === 1) throw new Error("GET: HTTP 502: Bad Gateway");
      return truth;
    },
  };
  const world = (shape, fault) => {
    const w = { effects: 0, sends: 0, waits: [], issues: [], runs: [], comments: [], sent: false, k: 0 };
    const send = async (method, path, body) => {
      if (method === "GET") {
        const truth = /\/issues\?state=open/.test(path) ? [...w.issues].reverse()
          : /\/issues\/\d+\/comments/.test(path) ? [...w.comments]
          : /\/runs\?event=workflow_dispatch/.test(path) ? { total_count: w.runs.length, workflow_runs: w.runs.filter((r) => path.includes(`branch=${encodeURIComponent(r.head_branch)}`)) }
          : null;
        if (!truth) throw new Error(`GET ${path}: HTTP 404`);
        // The read before the write (a report's look for one already open) is GitHub's own; each after it is the shape's.
        return w.sent ? shape(++w.k, structuredClone(truth)) : structuredClone(truth);
      }
      w.sends++;
      w.sent = true;
      w.k = 0;
      if (fault() === "refused") throw new Error(`${method} ${path}: HTTP 502: Bad Gateway`);
      w.effects++;
      let made = {};
      if (/\/issues$/.test(path)) w.issues.push((made = { number: w.issues.length + 1, html_url: `https://x/issues/${w.issues.length + 1}`, ...body }));
      if (/\/comments$/.test(path)) w.comments.push((made = { id: w.comments.length + 1, ...body, created_at: new Date().toISOString() }));
      if (/\/dispatches$/.test(path)) w.runs.push({ id: w.runs.length + 1, head_branch: body.ref, created_at: new Date().toISOString() });
      if (fault.lost) throw new Error(`${method} ${path}: Post "https://api.github.com${path}": unexpected EOF`);
      return made;
    };
    const http = transport(send, { sleep: async (ms) => w.waits.push(ms), wait: async () => false });
    w.a = { get: (p) => http("GET", p), post: (p, b, o) => http("POST", p, b ?? {}, o) };
    return w;
  };
  const lost = () => Object.assign(() => "lost", { lost: true });
  for (const [kind, write] of Object.entries(kinds)) {
    for (const [why, shape] of Object.entries(shapes)) {
      const w = world(shape, lost());
      const unknown = /malformed|null|wrong shape/.test(why);
      const got = await write(w.a).then(() => "done", (e) => e.message);
      assert.equal(w.effects, 1, `${kind}, ${why}: one effect`);
      assert.equal(w.sends, 1, `${kind}, ${why}: never sent again`);
      if (unknown) assert.match(got, /outcome unknown/, `${kind}, ${why}`);
      else assert.equal(got, "done", `${kind}, ${why}: what it made is found`);
    }
    // Nothing made (refused before GitHub made it), and a well-formed list without it on two reads a wait apart: sent again,
    // once, and it lands once.
    const refusedOnce = (() => {
      let n = 0;
      return () => (n++ === 0 ? "refused" : "ok");
    })();
    const w = world((k, truth) => truth, refusedOnce);
    assert.equal(await write(w.a).then(() => "done", (e) => e.message), "done", kind);
    assert.deepEqual([w.sends, w.effects], [2, 1], `${kind}: sent again once absence was read twice`);
    assert.deepEqual(w.waits, [5000, 20000], `${kind}: absence read after 5 s and again after 20 s`);
  }
});

// --- One tick's REST spend, offline (#583) ---------------------------------------------------------------------------------
// A synthetic GitHub behind the real transport (transport(send)) and the real conditional reads (getTagged over a fake gh):
// main's runs and their jobs, job logs, GraphQL's check runs, pull requests, issues and comments. Writes land in this world
// only. `calls` tallies every request by method and endpoint (endpointOf); `free` the 304s, which the rate limit doesn't
// count. A caller's workflow reads with a new GITHUB_TOKEN each tick, and GitHub ties an ETag to the token that read it, so
// an ETag from an earlier tick never answers 304 (`tick` names the token). `w.before(method, path)` may answer a request in
// GitHub's place (its value) or fail it (a throw); `w.after(method, path)` may lose a write's answer once it landed (a throw).
function tickWorld({ repo = "teams-microsoft/tandem", ci = [], guards = [], jobs = {}, logs = {}, open = [], issues = [], refs = [], lists = {} } = {}) {
  const w = { repo, ci, guards, jobs, logs, open, issues, refs, lists, comments: {}, calls: {}, free: 0, writes: [], tick: 0, limited: null };
  const count = (k) => (w.calls[k] = (w.calls[k] ?? 0) + 1);
  const all = () => [...w.ci, ...w.guards, ...Object.values(w.lists).flat()];
  const byQuery = (rs, q) => rs.filter((r) =>
    (!q.get("event") || r.event === q.get("event")) && (!q.get("branch") || r.head_branch === q.get("branch")) &&
    (!q.get("head_sha") || r.head_sha === q.get("head_sha")) && (!q.get("status") || r.status === q.get("status")));
  const page = (rs, q) => {
    const per = Number(q.get("per_page") ?? 30), n = Number(q.get("page") ?? 1);
    return { total_count: rs.length, workflow_runs: rs.slice((n - 1) * per, n * per) };
  };
  const answer = (method, path, body) => {
    if (w.limited?.(method, path)) throw new Error(`${method} ${path}: gh: API rate limit exceeded for installation ID 1. (HTTP 403)`);
    const instead = w.before?.(method, path);
    if (instead !== undefined) return instead;
    const [p, qs] = path.split("?");
    const q = new URLSearchParams(qs ?? "");
    const rest = p.replace(`/repos/${w.repo}`, "");
    if (method === "QUERY") return { data: graphql(body) };
    if (method !== "GET") {
      w.writes.push([method, rest, body?.title ?? body?.ref ?? null]);
      if (rest === "/issues") {
        const i = { number: 900 + w.issues.length, html_url: `https://x/issues/${900 + w.issues.length}`, ...body, labels: (body.labels ?? []).map((name) => ({ name })) };
        w.issues.push(i);
        w.after?.(method, path);
        return i;
      }
      const c = /^\/issues\/(\d+)\/comments$/.exec(rest);
      if (c) (w.comments[c[1]] ??= []).push({ body: body.body, created_at: new Date(NOW).toISOString() });
      if (method === "PATCH" && body?.state === "closed") w.issues = w.issues.filter((i) => `/issues/${i.number}` !== rest);
      if (method === "DELETE") w.refs = w.refs.filter((r) => `/git/${r.ref}` !== rest);
      w.after?.(method, path);
      return {};
    }
    let m;
    if ((m = /^\/actions\/workflows\/([^/]+)\/runs$/.exec(rest))) return page(byQuery(w.lists[m[1]] ?? (m[1] === "mac-guards.yml" ? w.guards : w.ci), q), q);
    if (rest === "/actions/runs") return page(byQuery(all(), q), q);
    if ((m = /^\/actions\/runs\/(\d+)\/jobs$/.exec(rest))) return { jobs: w.jobs[m[1]] ?? [] };
    if ((m = /^\/actions\/runs\/(\d+)$/.exec(rest))) return all().find((r) => r.id === Number(m[1]));
    if (rest === "/contents/.github/workflows") return ["ci", "mac-guards"].map((n) => ({ type: "file", path: `.github/workflows/${n}.yml` }));
    if (rest.startsWith("/git/matching-refs/")) return w.refs;
    if (rest === "/git/ref/heads/main") return { object: { sha: w.ci[0]?.head_sha } };
    if (rest === "/pulls") return w.open;
    if ((m = /^\/pulls\/(\d+)$/.exec(rest))) return { number: Number(m[1]), user: { login: "dev" }, labels: [] };
    if (rest === "/issues") {
      const want = q.get("labels")?.split(",") ?? [];
      return w.issues.filter((i) => want.every((l) => i.labels.some((x) => x.name === l))).toReversed();
    }
    if ((m = /^\/issues\/(\d+)\/comments$/.exec(rest))) return w.comments[m[1]] ?? [];
    if (/^\/check-runs\/\d+\/annotations$/.test(rest)) return [];
    if (/^\/actions\/jobs\/\d+\/logs$/.test(rest)) return "";
    throw new Error(`${method} ${path}: HTTP 404 (the tick world has no ${rest})`);
  };
  const graphql = ({ query, variables }) => {
    const jobOf = (id) => Object.values(w.jobs).flat().find((j) => `CR_${j.id}` === id);
    if (query.includes("on WorkflowRun")) {
      return { nodes: variables.ids.map((id) => ({ id, checkSuite: { checkRuns: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: (w.jobs[id.slice(3)] ?? []).map((j) => ({ id: `CR_${j.id}`, databaseId: j.id, name: j.name, status: j.status.toUpperCase(), conclusion: j.conclusion?.toUpperCase() ?? null, startedAt: j.started_at, completedAt: j.completed_at })) } } })) };
    }
    return { nodes: variables.ids.map((id) => ({ id, steps: { nodes: (jobOf(id)?.steps ?? []).map((s) => ({ ...s, status: "COMPLETED", conclusion: s.conclusion.toUpperCase() })) }, annotations: { nodes: [] } })) };
  };
  // Each request as GitHub's REST or GraphQL quota sees it.
  const send = async (method, path, body) => {
    count(method === "QUERY" || path === "/graphql" ? "graphql" : `${method} ${endpointOf(path)}`);
    return structuredClone(answer(method, path, body));
  };
  const etagOf = (path, body) => `W/"${w.tick}:${createHash("sha1").update(JSON.stringify(body)).digest("hex")}"`;
  const gh = async (args) => {
    const path = args.at(-1);
    const sent = args.includes("-H") ? args[args.indexOf("-H") + 1].replace(/^If-None-Match: /, "") : null;
    if (w.limited?.("GET", path)) throw Object.assign(new Error("exit 1"), { stderr: "gh: API rate limit exceeded for installation ID 1. (HTTP 403)" });
    const body = answer("GET", path);
    if (sent && sent === etagOf(path, body)) {
      w.free++;
      throw Object.assign(new Error("exit 1"), { stderr: "gh: HTTP 304" });
    }
    count(`GET ${endpointOf(path)}`);
    return { stdout: `HTTP/2.0 200 OK\r\nEtag: ${etagOf(path, body)}\r\n\r\n${JSON.stringify(body)}` };
  };
  w.api = (opts = {}) => {
    opts = { sleep: async () => {}, wait: async () => false, ...opts };
    const t = transport(send, opts);
    return {
      get: (p) => t("GET", p),
      getTagged: (p, etag) => getTagged(p, etag, { gh, retry: (once) => transport(once, opts)("GET", p) }),
      post: (p, b, o) => t("POST", p, b ?? {}, o),
      put: (p, b) => t("PUT", p, b ?? {}),
      patch: (p, b) => t("PATCH", p, b ?? {}),
      del: (p) => t("DELETE", p),
      lines: (p) => (async function* () {
        await t("GET", p);
        yield* w.logs[/jobs\/(\d+)\/logs/.exec(p)[1]] ?? [];
      })(),
      graphql: (q, v) => graphqlData(() => t("POST", "/graphql", { query: q, variables: v }), { retry: async () => false }),
      query: (q, v) => graphqlData(() => t("QUERY", "/graphql", { query: q, variables: v }), { partial: true, retry: async () => false }),
    };
  };
  w.send = send;
  return w;
}
// Tandem's main, as #583 measured it: ci green at g, then red at b (#11 breaks src/y.ts, which test/x.test.ts reaches), u and
// n, ten older greens behind g, and a green Mac guards run on the newest release tag. Each ci run has a lint job and two test
// shards; the red runs fail shard 1's `x works`, and the green runs pass it.
function tandemMain() {
  let id = 5000;
  const runAt = (c, minutes, conclusion, over = {}) => {
    const i = id++;
    return { id: i, node_id: `WR_${i}`, run_number: i, workflow_id: 1, name: "ci", path: ".github/workflows/ci.yml", event: "push", head_branch: "main", status: "completed", conclusion, run_attempt: 1, head_sha: sha(c), created_at: at(minutes), run_started_at: at(minutes), updated_at: at(minutes - 20), html_url: `https://x/run/${i}`, ...over };
  };
  const older = [...Array(10)].map((_, k) => runAt(String.fromCharCode(0x30 + k), 300 - k * 10, "success"));
  const ci = [runAt("g", 130, "success"), runAt("b", 110, "failure"), runAt("u", 90, "failure"), runAt("n", 70, "failure")];
  ci.unshift(...older);
  ci.reverse();
  const guards = [{ ...runAt("g", 120, "success"), workflow_id: 2, name: "mac guards", path: ".github/workflows/mac-guards.yml", event: "workflow_dispatch", head_branch: "v0.2.40" }];
  const jobs = {}, logs = {};
  for (const r of ci) {
    const red = r.conclusion === "failure";
    const job = (k, name, ok) => ({ id: r.id * 10 + k, name, status: "completed", conclusion: ok ? "success" : "failure", runner_id: 1, started_at: r.run_started_at, completed_at: r.updated_at, steps: [{ name: "Set up job", number: 1, conclusion: "success" }, { name: "npm test", number: 2, conclusion: ok ? "success" : "failure" }] });
    jobs[r.id] = [job(1, "lint", true), job(2, "npm test (ubuntu-latest, 1/2)", !red), job(3, "npm test (ubuntu-latest, 2/2)", true)];
    logs[r.id * 10 + 2] = red ? TAP("x works", "test/x.test.ts") : ["ok 1 - x works"];
  }
  return { ci, guards, jobs, logs, runAt };
}
// One tick of `main --self tandem --apply --cache`, as its caller runs it: `api` is the world's, through the real transport.
async function tickOf(w, cachePath, { now = NOW, opts = {}, source = async () => src() } = {}) {
  w.tick++;
  const before = { ...w.calls }, free = w.free, lines = [], out = [];
  const orig = console.log;
  console.log = (l) => lines.push(String(l));
  const prev = process.exitCode;
  try {
    await main(["--self", w.repo, "--apply", "--cache", cachePath], now, w.api(opts), { source, output: (k, v) => out.push([k, v]) });
  } finally {
    console.log = orig;
    process.exitCode = prev;
  }
  const calls = Object.fromEntries(Object.entries(w.calls).map(([k, n]) => [k, n - (before[k] ?? 0)]).filter(([, n]) => n));
  const rest = Object.entries(calls).filter(([k]) => k !== "graphql").reduce((s, [, n]) => s + n, 0);
  return { calls, rest, graphql: calls.graphql ?? 0, free: w.free - free, lines, out };
}
// Two failures: the harness's tandemMain, plus test/z.test.ts failing shard 2 at u and n, which #12 (src/z.ts) broke.
function twoCulprits() {
  const m = tandemMain();
  for (const r of m.ci) {
    if (["u", "n"].includes(r.head_sha[0])) {
      m.jobs[r.id][2] = { ...m.jobs[r.id][2], conclusion: "failure", steps: [{ name: "Set up job", number: 1, conclusion: "success" }, { name: "npm test", number: 2, conclusion: "failure" }] };
      m.logs[r.id * 10 + 3] = TAP("z works", "test/z.test.ts");
    } else m.logs[r.id * 10 + 3] = ["ok 1 - z works"];
    m.logs[r.id * 10 + 3] = [...m.logs[r.id * 10 + 3], "ok 2 - w works"];
  }
  return m;
}
const zSrc = (over = {}) => src({ files: async () => new Set([...FILES, "test/z.test.ts", "test/w.test.ts", "src/w.ts"]), read: async (_, p) => ({ "test/z.test.ts": `import { z } from "../src/z.ts";\n`, "test/w.test.ts": `import { w } from "../src/w.ts";\n` })[p] ?? SRC[p] ?? null, ...over });
// A tick's REST calls by endpoint, measured at 98127d8 (before #583's fix) and now, in the three worlds below: a green main,
// Tandem's red main (its row: two workflows, revertOnlyNamed) with two culprits, and the same red in a repository on the
// default row (every push workflow, re-runs on). Each world is ticked twice, five minutes apart, unchanged.
const BEFORE = { green: [4, 4], tandem: [21, 7], plain: [21, 7] };
// The reads a tick adds to check its run lists aren't out of date (#1197): the newest failed and timed-out runs of each list,
// and the newest pass of one that may read red.
const CHECKS = { green: 4, tandem: 5, plain: 3 };
const TICK_WORLDS = {
  green: ["teams-microsoft/tandem", () => ({ ...tandemMain(), ci: tandemMain().ci.slice(3) })],
  tandem: ["teams-microsoft/tandem", twoCulprits],
  plain: ["ourostack/flow-review", twoCulprits],
};
// `between(w, world)` changes the world after the first tick; `second` is the second tick's options.
const ticked = async (name, { between = () => {}, second = {} } = {}) => {
  const [repo, world] = TICK_WORLDS[name];
  const dir = mkdtempSync(join(tmpdir(), "tick-"));
  try {
    const m = world();
    const w = tickWorld({ ...m, repo });
    const one = await tickOf(w, join(dir, "c.json"), { source: zSrc });
    between(w, m);
    const two = await tickOf(w, join(dir, "c.json"), { now: NOW + 5 * 60000, source: zSrc, ...second });
    return { w, one, two };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
};

test("tick spend (#583): an unchanged tick and its repeat read each list once, and a green main reads only its runs", async (t) => {
  // Each workflow's list, and its newest failed and timed-out runs, which say whether the list is out of date (#1197).
  const lists = { "GET actions/workflows/ci.yml/runs": 3, "GET actions/workflows/mac-guards.yml/runs": 3 };
  const logs = { graphql: 2, "GET actions/jobs/N/logs": 8 };
  // Each new report reads its culprit's comments once, for a report closed before (#465).
  const reported = { "GET pulls/N": 2, "GET issues/N/comments": 2, "POST issues": 2, "POST issues/N/comments": 2 };
  const want = {
    // Green: no open pull requests, the open issues once per green run, and verify branches only until a read finds none.
    green: [{ ...lists, "GET issues": 1, "GET git/matching-refs/heads/auto-revert/verify-": 1 }, lists],
    // Red: each list once, the open pull requests once, and the open fixes-main issues once for both culprits when nothing
    // was opened since (the first tick opens two, so the second report reads it again and finds the first).
    tandem: [
      { ...lists, "GET actions/workflows/ci.yml/runs": 4, ...logs, "GET actions/runs": 1, "GET pulls": 1, "GET issues": 2, ...reported, "GET git/matching-refs/heads/auto-revert/verify-": 1 },
      { ...lists, "GET actions/workflows/ci.yml/runs": 4, "GET actions/runs": 1, "GET pulls": 1, "GET issues": 1, "GET git/matching-refs/heads/auto-revert/verify-": 1 },
    ],
    // The default row's push runs list also gives earlierReds its workflow's runs: no `created=` list of its own.
    plain: [
      { "GET actions/runs": 5, ...logs, "GET pulls": 1, "GET issues": 2, ...reported, "GET git/matching-refs/heads/auto-revert/verify-": 1 },
      { "GET actions/runs": 5, "GET pulls": 1, "GET issues": 1, "GET git/matching-refs/heads/auto-revert/verify-": 1 },
    ],
  };
  const rows = ["| World | First tick, before | First tick, after | Repeat, before | Repeat, after |", "| --- | --- | --- | --- | --- |"];
  for (const name of Object.keys(TICK_WORLDS)) {
    const { one, two, w } = await ticked(name);
    assert.deepEqual([one.calls, two.calls], want[name], name);
    assert.equal(one.free + two.free, 0, "a new token each tick: no 304 from an earlier tick's ETag");
    // The first tick may spend one read more per new report than before #583: its culprit's comments (#465).
    assert.ok(one.rest - CHECKS[name] <= BEFORE[name][0] + (one.calls["GET issues/N/comments"] ?? 0) && two.rest - CHECKS[name] < BEFORE[name][1], `${name}: ${one.rest}, ${two.rest}`);
    const reports = ["POST /issues", "POST /issues/12/comments", "POST /issues", "POST /issues/11/comments"];
    assert.deepEqual(w.writes.map(([m, p]) => `${m} ${p}`), name === "green" ? [] : reports, "each culprit reported once, on the first tick");
    rows.push(`| ${name} | ${BEFORE[name][0]} | ${one.rest} | ${BEFORE[name][1]} | ${two.rest} |`);
  }
  t.diagnostic(`REST calls per tick (GraphQL: 2, then 0, in the red worlds, unchanged)\n${rows.join("\n")}`);
});

test("tick spend (#583): a new head, a new failure and a rate limit's refusal are still seen in the next tick", async () => {
  // A new head: a green ci run at m, newer than every red, clears main.
  const head = await ticked("tandem", { between: (w, m) => w.ci.unshift(m.runAt("m", 10, "success")) });
  assert.ok(head.two.lines.includes("teams-microsoft/tandem: main is not red"), head.two.lines.join("\n"));
  assert.deepEqual(head.w.writes.slice(4).map(([m, p]) => `${m} ${p}`), ["PATCH /issues/901", "POST /issues/901/comments", "PATCH /issues/900", "POST /issues/900/comments"], "only its two reports closed");

  // A new failure: a red run at m (#14 changed src/w.ts) fails test/w.test.ts too. Failed once, it is verified at m first.
  const commits = [{ sha: sha("m"), parent: sha("n"), subject: "Adds w (#14)", pr: 14, files: ["src/w.ts"] }, ...COMMITS];
  const along = async (base, top) => commits.slice(commits.findIndex((c) => c.sha === top), base === sha("g") ? commits.length : commits.findIndex((c) => c.sha === base));
  const failure = await ticked("tandem", {
    between: (w, m) => {
      const r = m.runAt("m", 10, "failure");
      w.ci.unshift(r);
      const job = (k, name, ok) => ({ id: r.id * 10 + k, name, status: "completed", conclusion: ok ? "success" : "failure", runner_id: 1, started_at: r.run_started_at, completed_at: r.updated_at, steps: [{ name: "Set up job", number: 1, conclusion: "success" }, { name: "npm test", number: 2, conclusion: ok ? "success" : "failure" }] });
      w.jobs[r.id] = [job(1, "lint", true), job(2, "npm test (ubuntu-latest, 1/2)", false), job(3, "npm test (ubuntu-latest, 2/2)", false)];
      w.logs[r.id * 10 + 2] = TAP("x works", "test/x.test.ts");
      w.logs[r.id * 10 + 3] = [...TAP("z works", "test/z.test.ts"), ...TAP("w works", "test/w.test.ts")];
    },
    second: { source: async () => (await zSrc({ commits: along })) },
  });
  assert.ok(failure.two.lines.some((l) => /test\/w\.test\.ts "w works": failing since m{9} .*-> #14/.test(l)), failure.two.lines.join("\n"));
  assert.deepEqual(failure.w.writes.slice(4).map(([m, p, t]) => `${m} ${p} ${t ?? ""}`.trim()), ["POST /git/refs refs/heads/auto-revert/verify-mmmmmmmmmmmm", "POST /actions/workflows/ci.yml/dispatches auto-revert/verify-mmmmmmmmmmmm"]);

  // A rate limit's refusal, on the tick's first read or on the open issues its reports share: the tick stops, asks to run
  // after the reset, and writes nothing.
  const reset = NOW + 10 * 60000;
  const wait = async (e) => (isRateLimit(e) && (e.reset = reset), false);
  for (const refused of [() => true, (method, path) => path.includes("/issues?")]) {
    const limited = await ticked("tandem", { between: (w) => (w.limited = refused), second: { opts: { wait } } });
    assert.deepEqual(limited.two.out, [["rerun_at", String(Math.ceil(reset / 1000))]]);
    assert.ok(limited.two.lines.some((l) => /^::warning::GitHub's API rate limit is exhausted/.test(l)), limited.two.lines.join("\n"));
    assert.equal(limited.w.writes.length, 4, "nothing more written");
  }
});

// #585, and ouro-ui-apple's 19 reports of two failures (2026-12): GitHub dropped the labels of issues whose author couldn't set
// them, so a look for the label never found the open report.
test("main: a report GitHub made without its labels is opened once; a green run closes its workflow's report and suspect issues, and no other", async () => {
  await inTmp(async (dir) => {
    const world = tandemMain();
    const suspect = (number, wf) => ({ number, title: `Main red: #7 is one suspect of several for main's ${wf}`, body: `x ${SUSPECT_MARKER}`, labels: [] });
    const w = tickWorld({ ...world, repo: "ourostack/flow-review", issues: [suspect(1, "ci"), suspect(2, "other ci"), { ...suspect(3, "ci"), body: "a person's" }] });
    w.after = () => w.issues.forEach((i) => (i.labels = []));
    const cache = join(dir, "c.json");
    await tickOf(w, cache);
    const reports = () => w.issues.filter((i) => i.body.includes(REPORT_MARKER));
    const made = reports().length;
    assert.ok(made > 0);
    await tickOf(w, cache);
    assert.equal(reports().length, made, "found without its label");
    assert.ok(w.issues.some((i) => i.number === 1), "open while red");

    const green = world.runAt("m", 10, "success");
    w.ci.unshift(green);
    const t = await tickOf(w, cache);
    assert.deepEqual(w.issues.map((i) => i.number), [2, 3], t.lines.join("\n"));
    assert.ok(w.comments["1"][0].body.includes(green.html_url));
    assert.equal((await tickOf(w, cache)).calls["GET issues"], undefined, "read once per green run");
  });
});

test("the main tick retires a report independently of unrelated workflow failures (#1282)", async () => {
  await inTmp(async (dir) => {
    const world = tandemMain();
    const red = world.ci.find((r) => r.head_sha === sha("b"));
    red.html_url = `https://github.com/ourostack/flow-review/actions/runs/${red.id}`;
    const xs = [{ failure: { key: "job lint :: npm test", job: "lint", step: "npm test" }, first: red, confirmed: true }];
    const issue = { number: 501, title: reportTitle(7, red), body: [`Main's \`ci\` is red.`, ...reportLines({ pr: 7, failures: xs }), REPORT_MARKER].join("\n"), labels: [] };
    const w = tickWorld({ ...world, repo: "ourostack/flow-review", issues: [issue] });
    const tick = await tickOf(w, join(dir, "c.json"));
    assert.ok(w.writes.some(([method, path]) => method === "PATCH" && path === "/issues/501"), tick.lines.join("\n"));
    assert.ok(w.comments["501"][0].body.includes(world.ci[0].html_url));
    assert.equal(world.ci[0].conclusion, "failure");
    assert.ok(!w.issues.some((i) => i.number === 501), "the open-issue list used by the PR clock no longer offers this report");
  });
});

test("a report closes when all its failures passed in later main runs, while the workflow is still red (#1282)", async () => {
  const red = run({ head_branch: "main", head_sha: sha("b") });
  red.html_url = `https://github.com/o/r/actions/runs/${red.id}`;
  const firstPass = run({ head_branch: "main", head_sha: sha("u") });
  const lastPass = run({ head_branch: "main", head_sha: sha("n") });
  const failure = (name) => ({ key: `test/${name}.test.ts :: ${name} works`, test: `${name} works`, file: `test/${name}.test.ts`, job: "tests", jobs: ["tests"] });
  const xs = ["x", "z"].map((name) => ({ failure: failure(name), first: red, confirmed: true, runs: 2 }));
  const record = (rs) => `<!-- red-main failures: ${JSON.stringify({ run: red, failures: rs.map((x) => x.failure), more: 0 })} -->`;
  const body = (rs, structured) => [`Main's \`ci\` is red ([run](${red.html_url})).`, ...reportLines({ pr: 11, failures: rs }), REPORT_MARKER, structured ? record(rs) : ""].join("\n");
  // Old prose and new records both include failures added by the tool's later comments.
  for (const structured of [false, true]) {
    const issue = { number: 501, title: reportTitle(11, red), body: body(xs.slice(0, 1), structured) };
    const a = fakeGitHub([lastPass, firstPass, red], {
      "job:201": ["ok 1 - x works"],
      "job:202": ["ok 1 - z works"],
    }, {
      issues: [issue],
      comments: [{ body: body(xs.slice(1), structured) }],
      jobsOf: {
        [firstPass.id]: [{ id: 201, name: "tests", status: "completed", conclusion: "success" }],
        [lastPass.id]: [{ id: 202, name: "tests", status: "completed", conclusion: "success" }, { id: 203, name: "other", status: "completed", conclusion: "failure" }],
      },
    });
    const log = [];
    await closeReports("o/r", { runs: [lastPass, firstPass, red], apply: true, a, cache: {}, log: (s) => log.push(s) });
    const closed = a.calls.filter(([method]) => method === "patch");
    assert.deepEqual(closed, [["patch", "/repos/o/r/issues/501", { state: "closed", state_reason: "completed" }]], log.join("\n"));
    const comment = a.calls.find(([method]) => method === "post");
    assert.ok(comment[2].body.includes(firstPass.html_url));
    assert.ok(comment[2].body.includes(lastPass.html_url));
    assert.equal(lastPass.conclusion, "failure");
  }
});

test("a report stays open for an unseen, skipped, cancelled or unreadable failure, and never trusts another branch (#1282)", async () => {
  const red = run({ head_branch: "main", head_sha: sha("b") });
  red.html_url = `https://github.com/o/r/actions/runs/${red.id}`;
  const newer = run({ head_branch: "main", head_sha: sha("n") });
  const xs = ["x", "z"].map((name) => ({ failure: { key: `${name} works`, test: `${name} works`, job: "tests", jobs: ["tests"] }, first: red, confirmed: true }));
  const body = [`Main's \`ci\` is red.`, ...reportLines({ pr: 11, failures: xs }), REPORT_MARKER].join("\n");
  const issue = { number: 501, title: reportTitle(11, red), body };
  for (const [conclusion, log] of [["success", ["ok 1 - x works"]], ["skipped", ["ok 1 - x works", "ok 2 - z works"]], ["cancelled", ["ok 1 - x works", "ok 2 - z works"]], ["success", ["ok 1 - x works", "ok 2 - z works # SKIP"]]]) {
    const a = fakeGitHub([newer, red], { "job:201": log }, { issues: [issue], jobsOf: { [newer.id]: [{ id: 201, name: "tests", status: "completed", conclusion }] } });
    const lines = [];
    await closeReports("o/r", { runs: [newer, red], apply: true, a, log: (s) => lines.push(s) });
    assert.deepEqual(a.calls.filter(([method]) => ["post", "patch"].includes(method)), [], lines.join("\n"));
    if (conclusion === "success") assert.match(lines.join("\n"), /stays open.*z works.*passed since:.*x works/);
  }
  for (const over of [{ head_branch: "probe/check" }, { event: "workflow_dispatch" }, { name: "other ci" }]) {
    const a = fakeGitHub([{ ...red, ...over }, newer], {}, { issues: [issue] });
    await closeReports("o/r", { runs: [newer], apply: true, a, log() {} });
    assert.deepEqual(a.calls.filter(([method]) => ["post", "patch"].includes(method)), []);
  }
  const a = fakeGitHub([newer, red], {}, { issues: [issue] });
  a.lines = () => (async function* () { throw new Error("HTTP 503"); })();
  await closeReports("o/r", { runs: [newer, red], apply: true, a, log() {} });
  assert.deepEqual(a.calls.filter(([method]) => ["post", "patch"].includes(method)), []);
});

test("reports with truncated or malformed evidence stay open; dry runs write nothing (#1282)", async () => {
  const red = run({ head_branch: "main", head_sha: sha("b") });
  red.html_url = `https://github.com/o/r/actions/runs/${red.id}`;
  const newer = run({ head_branch: "main", head_sha: sha("n") });
  const x = { failure: { key: "job tests :: npm test", job: "tests", step: "npm test" }, first: red, confirmed: true };
  const body = [`Main's \`ci\` is red.`, ...reportLines({ pr: 11, failures: [x] }), REPORT_MARKER].join("\n");
  const jobsOf = { [newer.id]: [{ id: 201, name: "tests", status: "completed", conclusion: "success", steps: [{ name: "npm test", conclusion: "success" }] }] };
  for (const extra of ["", "\nAnd 1 more, in the runs above.", '\n<!-- red-main failures: {"run": -->', "\n- a failure that can't be read"]) {
    const a = fakeGitHub([newer, red], {}, { issues: [{ number: 501, title: reportTitle(11, red), body: body + extra }], jobsOf });
    const lines = [];
    await closeReports("o/r", { runs: [newer, red], apply: Boolean(extra), a, log: (s) => lines.push(s) });
    assert.deepEqual(a.calls.filter(([method]) => ["post", "patch"].includes(method)), []);
    if (!extra) assert.match(lines.join("\n"), /would close/);
  }
});

test("a historical pass cannot close a report after its failure recurs (#1282)", async () => {
  const red = run({ head_branch: "main", head_sha: sha("b") });
  red.html_url = `https://github.com/o/r/actions/runs/${red.id}`;
  const pass = run({ head_branch: "main", head_sha: sha("u") });
  const latest = run({ head_branch: "main", head_sha: sha("n") });
  const x = { failure: { key: "test/x.test.ts :: x works", test: "x works", file: "test/x.test.ts", job: "tests" }, first: red, confirmed: true };
  const issue = { number: 501, title: reportTitle(11, red), body: [`Main's \`ci\` is red.`, ...reportLines({ pr: 11, failures: [x] }), REPORT_MARKER].join("\n") };
  for (const name of ["x works", "another test"]) {
    const jobsOf = {
      [pass.id]: [{ id: 201, name: "tests", status: "completed", conclusion: "success" }],
      [latest.id]: [{ id: 202, name: "tests", status: "completed", conclusion: "failure", runner_id: 1, steps: [{ name: "npm test", conclusion: "failure" }] }],
    };
    const a = fakeGitHub([latest, pass, red], { "job:201": ["ok 1 - x works"], "job:202": TAP(name, "test/x.test.ts") }, { issues: [issue], jobsOf });
    const lines = [];
    await closeReports("o/r", { runs: [latest, pass, red], apply: true, a, cache: {}, log: (s) => lines.push(s) });
    assert.equal(a.calls.filter(([method]) => method === "patch").length, name === "x works" ? 0 : 1, lines.join("\n"));
    if (name === "x works") assert.match(lines.join("\n"), /newer failure.*x works/);
  }
});

test("one report's unavailable evidence doesn't stop other reports, but a quota refusal stops the tick (#1282)", async () => {
  const red = run({ head_branch: "main", head_sha: sha("b") });
  red.html_url = `https://github.com/o/r/actions/runs/${red.id}`;
  const newer = run({ head_branch: "main", head_sha: sha("n") });
  const x = { failure: { key: "job tests :: npm test", job: "tests", step: "npm test" }, first: red, confirmed: true };
  const issue = { number: 501, title: reportTitle(11, red), body: [`Main's \`ci\` is red.`, ...reportLines({ pr: 11, failures: [x] }), REPORT_MARKER].join("\n") };
  const jobsOf = { [newer.id]: [{ id: 201, name: "tests", status: "completed", conclusion: "success", steps: [{ name: "npm test", conclusion: "success" }] }] };
  const a = fakeGitHub([newer, red], {}, { issues: [{ ...issue, number: 500, body: issue.body.replace(`/runs/${red.id}`, "/runs/999999") }, issue], jobsOf });
  const get = a.get;
  a.get = async (p) => {
    if (p.endsWith("/runs/999999")) throw new Error("HTTP 404");
    return get(p);
  };
  const lines = [];
  await closeReports("o/r", { runs: [newer, red], apply: true, a, log: (s) => lines.push(s) });
  assert.deepEqual(a.calls.filter(([method]) => method === "patch").map(([, p]) => p), ["/repos/o/r/issues/501"], lines.join("\n"));
  assert.match(lines.join("\n"), /#500.*HTTP 404/);
  const tested = { ...issue, body: issue.body.replace("- job `tests`, step \"npm test\":", "- `x works`, job `tests`:") };
  const limited = fakeGitHub([newer, red], {}, { issues: [tested], jobsOf });
  limited.lines = () => (async function* () { throw new Error("API rate limit exceeded (HTTP 403)"); })();
  await assert.rejects(closeReports("o/r", { runs: [newer, red], apply: true, a: limited, log() {} }), /rate limit/);
});

test("tick spend (#583): a green main reads its verify branches until a read finds none, then again after LIST_FRESH_MS", async () => {
  const dir = mkdtempSync(join(tmpdir(), "tick-"));
  try {
    const [repo, world] = TICK_WORLDS.green;
    const w = tickWorld({ ...world(), repo, refs: [{ ref: "refs/heads/auto-revert/verify-aaaaaaaaaaaa" }] });
    const reads = [];
    for (const minutes of [0, 5, 10, 5 + LIST_FRESH_MS / 60000]) reads.push((await tickOf(w, join(dir, "c.json"), { now: NOW + minutes * 60000 })).calls["GET git/matching-refs/heads/auto-revert/verify-"] ?? 0);
    assert.deepEqual(reads, [1, 1, 0, 1], "found one (deleted), found none, skipped, read again");
    assert.deepEqual(w.writes, [["DELETE", "/git/refs/heads/auto-revert/verify-aaaaaaaaaaaa", null]]);
    // A red tick that ends before its read (here a rate limit, after a branch was made) leaves no "none" behind: the green
    // tick after it reads them again.
    const t = tickWorld({ ...twoCulprits(), repo });
    await tickOf(t, join(dir, "t.json"));
    t.refs.push({ ref: "refs/heads/auto-revert/verify-nnnnnnnnnnnn" });
    t.limited = (method, path) => path.includes("/issues?");
    await tickOf(t, join(dir, "t.json"), { now: NOW + 5 * 60000, opts: { wait: async () => false } });
    t.limited = null;
    t.ci.unshift({ ...t.ci[0], id: 6000, run_number: 6000, node_id: "WR_6000", head_sha: sha("m"), conclusion: "success" });
    const green = await tickOf(t, join(dir, "t.json"), { now: NOW + 10 * 60000 });
    assert.ok(green.lines.includes(`${repo}: main is not red`));
    assert.equal(green.calls["GET git/matching-refs/heads/auto-revert/verify-"], 1);
    assert.deepEqual(t.writes.at(-1), ["DELETE", "/git/refs/heads/auto-revert/verify-nnnnnnnnnnnn", null]);
    // Kept by repository: another repository in the same cache (the central cron's) still reads its own.
    const other = tickWorld({ ...world(), repo: "ourostack/flow-review" });
    assert.equal((await tickOf(other, join(dir, "c.json"), { now: NOW + 6 * 60000 })).calls["GET git/matching-refs/heads/auto-revert/verify-"], 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("waitingFor reads a running release's jobs as runJobs does: by GraphQL, once a tick by run id and attempt", async () => {
  const release = { id: 7000, node_id: "WR_7000", run_attempt: 1, workflow_id: 9, name: "release", path: ".github/workflows/release-main.yml", event: "push", head_branch: "main", status: "in_progress", conclusion: null, head_sha: sha("n"), created_at: at(5), updated_at: at(1) };
  const w = tickWorld({ lists: { "release-main.yml": [release] }, jobs: { 7000: [{ id: 70001, name: "build", status: "queued", conclusion: null }] } });
  const cache = {};
  Object.defineProperty(cache, "live", { value: new Map() });
  const a = w.api();
  for (let i = 0; i < 2; i++) assert.equal(await waitingFor("teams-microsoft/tandem", ["release-main"], a, cache), `release-main's job "build" (run 7000) waits for a runner`);
  assert.deepEqual(w.calls, { "GET actions/workflows/release-main.yml/runs": 2, graphql: 1 }, "no REST read of its jobs, and one GraphQL read for both");
  assert.deepEqual(Object.keys(cache), [], "nothing kept past the tick: a job just queued must be seen");
});

// #640: a report is an issue and then a comment on its culprit. One that stopped between them (the issue landed and its
// answer was lost with nothing to confirm it, or the comment failed) left the issue open and the culprit uncommented for good:
// the next tick found the issue and returned. The two are reconciled on their own: a later tick posts the comment, once, and
// only where a well-formed list of the culprit's comments shows it missing.
test("main: a report whose issue landed but whose comment didn't gets the comment on a later healthy tick, once", async () => {
  const fail = (e) => {
    throw e;
  };
  const stops = {
    "the issue landed and its confirmation threw": (w) => {
      let posted = false;
      w.after = (m, p) => {
        if (m === "POST" && p.endsWith("/issues") && !posted) {
          posted = true;
          fail(new Error(`POST ${p}: Post "https://api.github.com${p}": unexpected EOF`));
        }
      };
      w.before = (m, p) => (m === "GET" && posted && /\/issues\?state=open&per_page=100$/.test(p) ? fail(new Error(`GET ${p}: HTTP 403: Forbidden`)) : undefined);
    },
    "the comment failed": (w) => {
      w.before = (m, p) => (m === "POST" && /\/issues\/11\/comments$/.test(p) ? fail(new Error(`POST ${p}: HTTP 403: Resource not accessible by integration`)) : undefined);
    },
  };
  const reports = (w) => w.issues.filter((i) => String(i.body).includes(REPORT_MARKER));
  const comments = (w) => (w.comments["11"] ?? []).filter((m) => m.body.includes(REPORT_MARKER));
  for (const [why, stop] of Object.entries(stops)) {
    for (const unread of [null, {}, "a malformed list"]) {
      const dir = mkdtempSync(join(tmpdir(), "tick-"));
      try {
        const w = tickWorld({ ...tandemMain(), repo: "ourostack/flow-review" });
        const cache = join(dir, "c.json");
        stop(w);
        await tickOf(w, cache);
        assert.deepEqual([reports(w).length, comments(w).length], [1, 0], `${why}: the issue, and no comment`);
        w.before = w.after = null;
        // A comment list that can't be read, or is malformed, proves nothing: no comment yet.
        if (unread) {
          w.before = (m, p) => (m === "GET" && /\/issues\/11\/comments\?/.test(p) ? (unread === "a malformed list" ? { comments: [] } : unread) : undefined);
          const t = await tickOf(w, cache, { now: NOW + 5 * 60000 });
          assert.deepEqual([reports(w).length, comments(w).length], [1, 0], `${why}, then ${JSON.stringify(unread)}: nothing posted\n${t.lines.join("\n")}`);
          w.before = null;
        }
        const t = await tickOf(w, cache, { now: NOW + 10 * 60000 });
        assert.deepEqual([reports(w).length, comments(w).length], [1, 1], `${why}: the comment, once\n${t.lines.join("\n")}`);
        assert.ok(comments(w)[0].body.includes(reports(w)[0].html_url), "it names the open issue");
        const again = await tickOf(w, cache, { now: NOW + 15 * 60000 });
        assert.deepEqual([reports(w).length, comments(w).length], [1, 1], `${why}: never twice\n${again.lines.join("\n")}`);
        assert.ok(!again.calls["GET issues/N/comments"], "a comment this tool saw is not read for again");
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }
  }
});

// #641's review: a comment GitHub always refuses (a token without pull request writes, a locked conversation) is said once on
// the tick that reconciles it, and is neither sent again each tick nor fails the tick (which would stop its pruning).
test("main: a report's comment GitHub refuses on reconciling is logged and kept, not sent every tick nor failing it", async () => {
  const dir = mkdtempSync(join(tmpdir(), "tick-"));
  try {
    const w = tickWorld({ ...tandemMain(), repo: "ourostack/flow-review" });
    const cache = join(dir, "c.json");
    let tried = 0;
    w.before = (m, p) => {
      if (m === "POST" && /\/issues\/11\/comments$/.test(p)) throw (tried++, new Error(`POST ${p}: HTTP 403: Resource not accessible by integration`));
    };
    const posts = () => tried;
    await tickOf(w, cache);
    const before = posts();
    const t = await tickOf(w, cache, { now: NOW + 5 * 60000 });
    assert.equal(posts(), before + 1, "tried once on reconciling");
    assert.ok(!t.lines.some((l) => /::error::/.test(l)), t.lines.join("\n"));
    assert.ok(t.lines.some((l) => /could not post its comment on #11/.test(l)), t.lines.join("\n"));
    const next = await tickOf(w, cache, { now: NOW + 10 * 60000 });
    assert.equal(posts(), before + 1, `not sent again\n${next.lines.join("\n")}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// #640: an HTTP 200 `{}` for main's run list read as no runs: "main is not red", and the tick pruned a verify branch a red
// main still needed. A malformed or unread history is unknown: no verdict, and nothing pruned.
test("main: a malformed run list is no green: the tick can't check, and no verify branch is pruned", async () => {
  for (const [why, body] of [["{}", {}], ["null", null], ["a list of the wrong shape", { workflow_runs: {} }]]) {
    const dir = mkdtempSync(join(tmpdir(), "tick-"));
    try {
      const ref = { ref: `refs/heads/auto-revert/verify-${"n".repeat(12)}`, object: { sha: sha("n") } };
      const w = tickWorld({ ...tandemMain(), repo: "ourostack/flow-review", refs: [ref] });
      w.before = (m, p) => (m === "GET" && /\/actions\/runs\?branch=main&event=push/.test(p) ? body : undefined);
      const t = await tickOf(w, join(dir, "c.json"));
      assert.ok(!t.lines.some((l) => /main is not red/.test(l)), `${why}: not green\n${t.lines.join("\n")}`);
      assert.ok(t.lines.some((l) => /ourostack\/flow-review: could not check/.test(l)), `${why}\n${t.lines.join("\n")}`);
      assert.deepEqual(w.writes.filter(([m]) => m === "DELETE"), [], `${why}: nothing pruned`);
      assert.deepEqual(w.refs, [ref]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

// --- #643: a list that gates a write must hold the records it needs, and the whole of them ---------------------------------
const reportsIn = (w) => w.issues.filter((i) => String(i.body).includes(REPORT_MARKER));
const reportCommentsIn = (w) => (w.comments["11"] ?? []).filter((m) => String(m.body).includes(REPORT_MARKER));
const inTmp = async (fn) => {
  const dir = mkdtempSync(join(tmpdir(), "tick-"));
  try {
    return await fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
};
const lostOnce = (w, test) => {
  let lost = false;
  w.after = (m, p) => {
    if (!lost && test(m, p)) {
      lost = true;
      throw new Error(`${m} ${p}: Post "https://api.github.com${p}": unexpected EOF`);
    }
  };
};
const STRAY = { ref: "refs/heads/auto-revert/verify-zzzzzzzzzzzz" };

test("main: after a report issue's lost answer, a next tick's null or malformed open-issues list opens no second issue and prunes nothing", async () => {
  await inTmp(async (dir) => {
    const w = tickWorld({ ...tandemMain(), repo: "ourostack/flow-review", refs: [STRAY] });
    const cache = join(dir, "c.json");
    // The issue lands, its answer is lost, and the lookup for it fails: its outcome is unknown.
    lostOnce(w, (m, p) => m === "POST" && p.endsWith("/issues"));
    w.before = (m, p) => (m === "GET" && w.issues.length && /\/issues\?state=open&per_page=100$/.test(p) ? (() => { throw new Error(`GET ${p}: HTTP 403: Forbidden`); })() : undefined);
    await tickOf(w, cache);
    assert.deepEqual([reportsIn(w).length, reportCommentsIn(w).length], [1, 0]);
    w.after = null;
    let minutes = 5;
    for (const bad of [null, {}, [{}], [{ number: 900 }], "a malformed list", { items: [] }]) {
      w.before = (m, p) => (m === "GET" && /\/issues\?state=open&per_page=100$/.test(p) ? bad : undefined);
      const t = await tickOf(w, cache, { now: NOW + minutes++ * 60000 });
      assert.deepEqual([reportsIn(w).length, reportCommentsIn(w).length], [1, 0], `${JSON.stringify(bad)}: nothing written\n${t.lines.join("\n")}`);
      assert.ok(t.lines.some((l) => /open issues .*can't be told from what GitHub listed/.test(l)), t.lines.join("\n"));
      assert.ok(!t.lines.some((l) => /main is not red/.test(l)));
      assert.deepEqual(w.refs, [STRAY], `${JSON.stringify(bad)}: nothing pruned`);
    }
    w.before = null;
    const t = await tickOf(w, cache, { now: NOW + 30 * 60000 });
    assert.deepEqual([reportsIn(w).length, reportCommentsIn(w).length], [1, 1], `a healthy tick adds only the comment\n${t.lines.join("\n")}`);
    assert.ok(reportCommentsIn(w)[0].body.includes(reportsIn(w)[0].html_url));
    assert.deepEqual(w.refs, [], "a healthy tick prunes");
  });
});

test("main: a reported culprit read with a cold comment cache gets no second comment from a list whose records lack a body, or a partly read one", async () => {
  const marked = (n) => Array.from({ length: n }, (_, i) => ({ id: i + 1, body: `comment ${i}` }));
  const cases = {
    "[{}]": () => [{}],
    "a record without its body": () => [{ id: 1 }],
    "a full first page, then a malformed second": (page) => (page === 1 ? marked(100) : {}),
    "a full first page, then the report's comment on the second": (page, own) => (page === 1 ? marked(100) : own),
  };
  for (const [why, shape] of Object.entries(cases)) {
    await inTmp(async (dir) => {
      const w = tickWorld({ ...tandemMain(), repo: "ourostack/flow-review" });
      await tickOf(w, join(dir, "c.json"));
      assert.deepEqual([reportsIn(w).length, reportCommentsIn(w).length], [1, 1]);
      w.before = (m, p) => (m === "GET" && /\/issues\/11\/comments\?/.test(p) ? shape(Number(/[?&]page=(\d+)/.exec(p)?.[1] ?? 1), structuredClone(w.comments["11"])) : undefined);
      const t = await tickOf(w, join(dir, "cold.json"), { now: NOW + 5 * 60000 });
      assert.deepEqual([reportsIn(w).length, reportCommentsIn(w).length], [1, 1], `${why}: still one of each\n${t.lines.join("\n")}`);
    });
  }
});

// A main whose ci failed once, at n only: its failure is verified at n by a dispatch.
function onceRed() {
  const m = tandemMain();
  for (const r of m.ci.filter((x) => ["b", "u"].includes(x.head_sha[0]))) {
    r.conclusion = "success";
    m.jobs[r.id] = m.jobs[r.id].map((j) => ({ ...j, conclusion: "success", steps: j.steps.map((s) => ({ ...s, conclusion: "success" })) }));
    m.logs[r.id * 10 + 2] = ["ok 1 - x works"];
  }
  return m;
}
test("main: a lost dispatch whose confirmation lists a total_count without its run, or its run without a readable created_at, is never fired again", async () => {
  const ref = `auto-revert/verify-${"n".repeat(12)}`;
  const cases = {
    "total_count 1 with no runs": [() => ({ total_count: 1, workflow_runs: [] }), 1],
    "its run without created_at": [() => ({ total_count: 1, workflow_runs: [{ id: 1, head_branch: ref }] }), 1],
    // #648: null read as epoch 0, a time before the dispatch, so "absent": each of the two lookups proved nothing was made.
    "its run with created_at null": [() => ({ total_count: 1, workflow_runs: [{ id: 1, head_branch: ref, created_at: null }] }), 1],
    "its run with an unparseable created_at": [() => ({ total_count: 1, workflow_runs: [{ id: 1, head_branch: ref, created_at: "soon" }] }), 1],
    "its run with a numeric created_at": [() => ({ total_count: 1, workflow_runs: [{ id: 1, head_branch: ref, created_at: 0 }] }), 1],
    // #651: Date.parse("0") and Date.parse("2026") are finite, but no time GitHub writes; nor is a blank branch its branch.
    'its run with created_at "0"': [() => ({ total_count: 1, workflow_runs: [{ id: 1, head_branch: ref, created_at: "0" }] }), 1],
    'its run with created_at "2026"': [() => ({ total_count: 1, workflow_runs: [{ id: 1, head_branch: ref, created_at: "2026" }] }), 1],
    "its run with an empty head_branch": [() => ({ total_count: 1, workflow_runs: [{ id: 1, head_branch: "", created_at: new Date().toISOString() }] }), 1],
    "its run, listed with fractional seconds (control)": [() => ({ total_count: 1, workflow_runs: [{ id: 1, head_branch: ref, created_at: new Date().toISOString().replace(/\.\d+Z$/, ".5Z") }] }), 1],
    "a full page without it": [() => ({ total_count: 9, workflow_runs: Array.from({ length: 5 }, (_, i) => ({ id: i + 1, head_branch: ref, created_at: at(600) })) }), 1],
    "its run, listed (control)": [() => ({ total_count: 1, workflow_runs: [{ id: 1, head_branch: ref, created_at: new Date().toISOString() }] }), 1],
    "none, read twice (control: sent again)": [() => ({ total_count: 0, workflow_runs: [] }), 2],
  };
  for (const [why, [shape, sends]] of Object.entries(cases)) {
    await inTmp(async (dir) => {
      const w = tickWorld({ ...onceRed(), repo: "ourostack/flow-review" });
      lostOnce(w, (m, p) => m === "POST" && p.endsWith("/dispatches"));
      w.before = (m, p) => (m === "GET" && p.includes(`/actions/workflows/ci.yml/runs?event=workflow_dispatch&branch=${encodeURIComponent(ref)}`) ? shape() : undefined);
      const t = await tickOf(w, join(dir, "c.json"));
      assert.equal(w.writes.filter(([m, p]) => m === "POST" && p.endsWith("/dispatches")).length, sends, `${why}\n${t.lines.join("\n")}`);
    });
  }
});

test("main: a lost report issue or comment whose confirmation lists records without their fields, or a full page without it, is never sent again", async () => {
  const issues = (n) => Array.from({ length: n }, (_, i) => ({ number: i + 1, title: `Issue ${i}`, body: "", labels: [{ name: "fixes-main" }] }));
  const comments = (n) => Array.from({ length: n }, (_, i) => ({ id: i + 1, body: `comment ${i}` }));
  for (const [what, write, lookup, shapes] of [
    ["issue", (m, p) => m === "POST" && p.endsWith("/issues"), /\/issues\?state=open&per_page=100$/, { "[{}]": () => [{}], "a full first page without it": () => issues(100) }],
    ["comment", (m, p) => m === "POST" && p.endsWith("/issues/11/comments"), /\/issues\/11\/comments\?per_page=100&since=/, { "[{}]": () => [{}], "a full first page without it": () => comments(100) }],
  ]) {
    for (const [why, shape] of Object.entries(shapes)) {
      await inTmp(async (dir) => {
        const w = tickWorld({ ...tandemMain(), repo: "ourostack/flow-review" });
        lostOnce(w, write);
        w.before = (m, p) => (m === "GET" && lookup.test(p) && w.writes.length ? shape() : undefined);
        const t = await tickOf(w, join(dir, "c.json"));
        const sent = w.writes.filter(([m, p]) => write(m, `/repos/${w.repo}${p}`)).length;
        assert.equal(sent, 1, `${what}, ${why}: one effect\n${t.lines.join("\n")}`);
        assert.ok(t.lines.some((l) => /outcome unknown/.test(l)), t.lines.join("\n"));
      });
    }
  }
});

test("main: a history whose dispatch read lists a total_count without its runs, or runs without their fields, is no green and prunes nothing", async () => {
  const guard = (over = {}) => ({ id: 7100, node_id: "WR_7100", run_number: 7100, workflow_id: 2, name: "mac guards", path: ".github/workflows/mac-guards.yml", event: "workflow_dispatch", head_branch: "v0.2.41", status: "completed", conclusion: "failure", run_attempt: 1, head_sha: sha("n"), created_at: at(30), run_started_at: at(30), updated_at: at(20), html_url: "https://x/run/7100", ...over });
  for (const [why, bad] of [["total_count 1 with no runs", { total_count: 1, workflow_runs: [] }], ["[{}]", { total_count: 1, workflow_runs: [{}] }]]) {
    await inTmp(async (dir) => {
      const green = tandemMain();
      const w = tickWorld({ ...green, ci: green.ci.slice(3), guards: [guard()], repo: "teams-microsoft/tandem", refs: [STRAY] });
      w.before = (m, p) => (m === "GET" && /\/mac-guards\.yml\/runs\?event=workflow_dispatch/.test(p) ? bad : undefined);
      const t = await tickOf(w, join(dir, "c.json"));
      assert.ok(!t.lines.some((l) => /main is not red/.test(l)), `${why}: not green\n${t.lines.join("\n")}`);
      assert.ok(t.lines.some((l) => /teams-microsoft\/tandem: could not check/.test(l)), `${why}\n${t.lines.join("\n")}`);
      assert.deepEqual(w.refs, [STRAY], `${why}: nothing pruned`);
    });
  }
});

// --- #648: a run a decision reads must carry the fields it reads -----------------------------------------------------------
// A verify run at the red commit missing its branch or workflow read as another's: the tick found no verify run and
// dispatched again, though making the branch said it was there (HTTP 422). Unknown, it holds the dispatch and prunes nothing.
test("main: a verify run listed without its head_branch or workflow_id holds the dispatch; a well-formed one is waited on", async () => {
  const ref = `auto-revert/verify-${"n".repeat(12)}`;
  const vr = { id: 8100, node_id: "WR_8100", run_number: 8100, workflow_id: 1, name: "ci", path: ".github/workflows/ci.yml", event: "workflow_dispatch", head_branch: ref, status: "in_progress", conclusion: null, run_attempt: 1, head_sha: sha("n"), created_at: at(50), run_started_at: at(50), updated_at: at(40), html_url: "https://x/run/8100" };
  const { head_branch, ...noBranch } = vr;
  const { workflow_id, ...noWorkflow } = vr;
  const cases = {
    "without head_branch": [[noBranch], 0, true],
    "with head_branch null": [[{ ...vr, head_branch: null }], 0, true],
    "with an empty head_branch": [[{ ...vr, head_branch: "" }], 0, true],
    "with a blank head_branch": [[{ ...vr, head_branch: "  " }], 0, true],
    "without workflow_id": [[noWorkflow], 0, true],
    "well formed (control: waited on)": [[vr], 0, false],
    "none (control: dispatched)": [[], 1, false],
  };
  for (const [why, [listed, sends, unsure]] of Object.entries(cases)) {
    await inTmp(async (dir) => {
      const w = tickWorld({ ...onceRed(), repo: "ourostack/flow-review", refs: [STRAY], lists: { verify: listed } });
      w.before = (m, p) => {
        if (m === "POST" && p.endsWith("/git/refs") && listed.length) throw new Error(`POST ${p}: HTTP 422: Reference already exists`);
      };
      const t = await tickOf(w, join(dir, "c.json"));
      const log = `${why}\n${t.lines.join("\n")}`;
      assert.equal(w.writes.filter(([m, p]) => m === "POST" && p.endsWith("/dispatches")).length, sends, log);
      assert.ok(!t.lines.some((l) => /::error::/.test(l)), log);
      if (unsure) {
        assert.ok(t.lines.some((l) => /can't be told from what GitHub listed .*waits for a tick that can tell/.test(l)), log);
        assert.deepEqual(w.refs, [STRAY], `${why}: nothing pruned`);
      }
      if (why.startsWith("well formed")) assert.ok(t.lines.some((l) => /verifying at n{9}: run 8100 on auto-revert\/verify-n{12}/.test(l)), log);
    });
  }
});

// A failed Mac guards run on a release tag missing its head_branch was dropped as not a tag run: main read green and its
// verify branches were pruned. Unknown, the tick can't check; a well-formed one is red, and a well-formed green is green.
test("main: a tag run listed without its head_branch is no green and prunes nothing; well-formed tag runs are still judged", async () => {
  const guard = (over = {}) => ({ id: 7100, node_id: "WR_7100", run_number: 7100, workflow_id: 2, name: "mac guards", path: ".github/workflows/mac-guards.yml", event: "workflow_dispatch", head_branch: "v0.2.41", status: "completed", conclusion: "failure", run_attempt: 1, head_sha: sha("n"), created_at: at(30), run_started_at: at(30), updated_at: at(20), html_url: "https://x/run/7100", ...over });
  const { head_branch, ...noBranch } = guard();
  const older = { ...guard({ conclusion: "success", head_branch: "v0.2.40" }), id: 7000, run_number: 7000, head_sha: sha("g"), created_at: at(120) };
  const cases = {
    "a failed tag run without head_branch": [[noBranch, older], "unknown"],
    "a failed tag run with head_branch null": [[guard({ head_branch: null }), older], "unknown"],
    "a failed tag run with an empty head_branch": [[guard({ head_branch: "" }), older], "unknown"],
    "a failed tag run without workflow_id": [[{ ...guard(), workflow_id: undefined }, older], "unknown"],
    "a failed tag run, well formed (control)": [[guard(), older], "red"],
    "a green tag run, well formed (control)": [[guard({ conclusion: "success" }), older], "green"],
  };
  for (const [why, [listed, want]] of Object.entries(cases)) {
    await inTmp(async (dir) => {
      const green = tandemMain();
      const w = tickWorld({ ...green, ci: green.ci.slice(3), guards: listed, repo: "teams-microsoft/tandem", refs: [STRAY] });
      w.jobs[7100] = [{ id: 71001, name: "mac guards", status: "completed", conclusion: listed[0].conclusion, runner_id: 1, started_at: at(30), completed_at: at(20), steps: [{ name: "Set up job", number: 1, conclusion: "success" }, { name: "npm test", number: 2, conclusion: listed[0].conclusion }] }];
      w.logs[71001] = listed[0].conclusion === "failure" ? TAP("guard works", "test/guard.test.ts") : ["ok 1 - guard works"];
      const t = await tickOf(w, join(dir, "c.json"));
      const log = `${why}\n${t.lines.join("\n")}`;
      assert.equal(t.lines.some((l) => /main is not red/.test(l)), want === "green", log);
      assert.equal(t.lines.some((l) => /teams-microsoft\/tandem: could not check/.test(l)), want === "unknown", log);
      assert.equal(t.lines.some((l) => /mac guards red at n{9}/.test(l)), want === "red", log);
      if (want === "unknown") assert.deepEqual(w.refs, [STRAY], `${why}: nothing pruned`);
      if (want === "green") assert.deepEqual(w.refs, [], `${why}: a green main prunes`);
    });
  }
});

// A yieldTo workflow's run list answered `{}` read as no runs: nothing waited for a runner, and a probe went while the release
// may have been queued. A list that can't be read may be waiting; a queued release still blocks, and an empty list doesn't.
test("main: a malformed yieldTo run list dispatches no probe; a queued release blocks one, and none lets it go", async () => {
  const release = { id: 9100, node_id: "WR_9100", run_number: 9100, workflow_id: 9, name: "release main", path: ".github/workflows/release-main.yml", event: "push", head_branch: "main", status: "queued", conclusion: null, run_attempt: 1, head_sha: sha("n"), created_at: at(10), run_started_at: at(10), updated_at: at(10), html_url: "https://x/run/9100" };
  const cases = {
    "{}": [() => ({}), 0, /release-main's runs couldn't be read/],
    "null": [() => null, 0, /release-main's runs couldn't be read/],
    "[{}]": [() => ({ total_count: 1, workflow_runs: [{}] }), 0, /release-main's runs couldn't be read/],
    "total_count 1 with no runs": [() => ({ total_count: 1, workflow_runs: [] }), 0, /release-main's runs couldn't be read/],
    "a queued release (control)": [null, 0, /release-main run 9100 \(queued\) waits for a runner/],
    "none (control: dispatched)": [() => ({ total_count: 0, workflow_runs: [] }), 1, null],
  };
  for (const [why, [shape, sends, said]] of Object.entries(cases)) {
    await inTmp(async (dir) => {
      const w = tickWorld({ ...onceRed(), repo: "o/r", lists: { "release-main.yml": shape ? [] : [release] } });
      if (shape) w.before = (m, p) => (m === "GET" && p.includes("/actions/workflows/release-main.yml/runs") ? shape() : undefined);
      CONFIG.repos["o/r"] = { workflows: ["ci"], minRedMinutes: 0, rerun: false, yieldTo: ["release-main"] };
      try {
        const t = await tickOf(w, join(dir, "c.json"));
        const log = `${why}\n${t.lines.join("\n")}`;
        assert.equal(w.writes.filter(([m, p]) => m === "POST" && p.endsWith("/dispatches")).length, sends, log);
        if (said) assert.ok(t.lines.some((l) => /dispatching nothing this tick/.test(l) && said.test(l)), log);
      } finally {
        delete CONFIG.repos["o/r"];
      }
    });
  }
});

test("a verify branch main no longer needs has its unfinished runs cancelled before it goes", async () => {
  const [gone, kept] = ["auto-revert/verify-aaaaaaaaaaaa-cause-7-1-app", "auto-revert/verify-bbbbbbbbbbbb-app"];
  const make = (over = {}) => {
    const calls = [];
    return { calls, a: {
      get: async (p) => {
        if (p.includes("/git/matching-refs/")) return [gone, kept].map((n) => ({ ref: `refs/heads/${n}` }));
        calls.push(["get", p]);
        return { workflow_runs: [
          { id: 1, head_branch: gone, status: "queued" }, { id: 2, head_branch: gone, status: "in_progress" },
          { id: 3, head_branch: gone, status: "completed" }, { id: 4, head_branch: "main", status: "in_progress" },
        ] };
      },
      post: async (p) => { calls.push(["post", p]); },
      del: async (p) => { calls.push(["del", p]); },
      ...over,
    } };
  };
  const writesOf = (calls) => calls.filter((c) => c[0] !== "get").map((c) => c.join(" "));
  const del = `del /repos/o/r/git/refs/heads/${gone}`;
  const one = make();
  await pruneVerify("o/r", new Set([kept]), { apply: true, stop: true, a: one.a, log: () => {} });
  assert.deepEqual(writesOf(one.calls), ["post /repos/o/r/actions/runs/1/cancel", "post /repos/o/r/actions/runs/2/cancel", del]);
  const refused = make({ post: async () => { throw new Error("HTTP 409"); } });
  await pruneVerify("o/r", new Set([kept]), { apply: true, stop: true, a: refused.a, log: () => {} });
  assert.deepEqual(writesOf(refused.calls), [del], "a run that can't be cancelled doesn't keep the branch");
  const tried = [];
  const first = make({ post: async (p) => { tried.push(p); if (p.includes("/runs/1/")) throw new Error("HTTP 409"); } });
  await pruneVerify("o/r", new Set([kept]), { apply: true, stop: true, a: first.a, log: () => {} });
  assert.equal(tried.length, 2, "a run that ended first doesn't keep the next one going");
  const limited = make({ post: async () => { throw Object.assign(new Error("HTTP 403: API rate limit exceeded"), { status: 403 }); } });
  await assert.rejects(pruneVerify("o/r", new Set([kept]), { apply: true, stop: true, a: limited.a, log: () => {} }), /rate limit/);
  assert.deepEqual(writesOf(limited.calls), [], "a rate limit leaves the branch for the next tick");
  const red = make();
  await pruneVerify("o/r", new Set([kept]), { apply: true, a: red.a, log: () => {} });
  assert.deepEqual(red.calls, [["del", `/repos/o/r/git/refs/heads/${gone}`]], "while main has a red, its runs are neither read nor cancelled");
  const dry = make();
  await pruneVerify("o/r", new Set([kept]), { apply: false, stop: true, a: dry.a, log: () => {} });
  assert.deepEqual(dry.calls, [], "a dry tick stops nothing");
});

// #442: two reds in a row confirmed a failure while the newer one's re-run was going, which then passed at the same commit.
test("rerunning (#442): two reds in a row confirm nothing while the newer is being run again; ended red, or reproduced by a verify run, they do", async () => {
  const world = (second, dispatched = []) => {
    const g = run({ conclusion: "success", head_sha: sha("g") });
    const b = run({ head_sha: sha("b"), updated_at: at(35) });
    const n = run({ head_sha: sha("n"), updated_at: at(2), ...second });
    const fail = TAP("x works", "test/x.test.ts");
    return { n, runs: [n, b, g], gh: fakeGitHub([n, b, g], { [b.id]: fail, [n.id]: fail, ...Object.fromEntries(dispatched.map((r) => [r.id, fail])) }, { dispatched }) };
  };
  const tickIt = async ({ gh }) => {
    const lines = [];
    // An earlier attempt's jobs are the run's here.
    const get = gh.get;
    gh.get = (p) => get(p.replace(/\/attempts\/\d+/, ""));
    await check("o/r", { workflows: ["ci"], minRedMinutes: 0, rerun: false }, { a: gh, now: NOW, apply: true, log: (l) => lines.push(l), source: async () => src() });
    return { lines: lines.join("\n"), reports: gh.calls.filter(isReport).length };
  };
  const going = world({ run_attempt: 2, status: "in_progress", conclusion: null });
  let t = await tickIt(going);
  assert.equal(t.reports, 0, t.lines);
  assert.ok(t.lines.includes(`not yet reproduced: ${going.n.html_url} is being run again at ${"n".repeat(9)}, and that attempt or the verify run at the same commit decides`), t.lines);
  // The control: the attempt ended red.
  t = await tickIt(world({ run_attempt: 2 }));
  assert.ok(t.reports > 0, t.lines);
  // Refused a verify run too (#770), it still waits for the attempt that is going.
  const refused = world({ run_attempt: 2, status: "in_progress", conclusion: null });
  const post = refused.gh.post;
  refused.gh.post = async (p, b) => {
    if (/dispatches$|git\/refs$/.test(p)) throw new Error(`POST ${p}: gh: Resource not accessible by integration (HTTP 403)`);
    return post(p, b);
  };
  t = await tickIt(refused);
  assert.equal(t.reports, 0, t.lines);
  // Three reds in a row: the two older ones confirm it, whatever the newest's attempt does.
  const three = world({ run_attempt: 2, status: "in_progress", conclusion: null });
  const [n, b, g] = three.runs;
  const u = run({ head_sha: sha("u"), run_number: n.run_number - 0.5, updated_at: at(20) });
  const fail = TAP("x works", "test/x.test.ts");
  t = await tickIt({ gh: fakeGitHub([n, u, b, g], { [n.id]: fail, [u.id]: fail, [b.id]: fail }) });
  assert.ok(t.reports > 0, t.lines);
  // A verify run at the same commit reproduced it: that decides, whatever the attempt does.
  const verify = run({ event: "workflow_dispatch", head_branch: verifyBranch(sha("n")), head_sha: sha("n") });
  t = await tickIt(world({ run_attempt: 2, status: "in_progress", conclusion: null }, [verify]));
  assert.ok(t.reports > 0, t.lines);
});

test("readHistory (#442): as of a time its re-run was going, a run is that attempt still running", async () => {
  const r = run({ run_attempt: 2, conclusion: "success", created_at: at(60), run_started_at: at(20), updated_at: at(5) });
  const get = async () => ({ workflow_runs: [r] });
  const asOf = async (m) => (await readHistory("o/r", get, { workflows: ["ci"], asOf: at(m) })).find((x) => x.id === r.id);
  assert.deepEqual([(await asOf(10)).status, (await asOf(10)).run_attempt], ["in_progress", 2]);
  assert.deepEqual([(await asOf(30)).status, (await asOf(30)).run_attempt], ["in_progress", 1], "before its re-run, its first");
});

// #466: a run a newer push cancelled had passed every shard of the failing job, but only whole green runs bounded a range, so a
// pull request from before that run was blamed. The run it names is in a repository this account can't read: these are its facts.
test("superseded (#466): a cancelled or running run whose finished jobs passed the failure bounds its range; one that didn't prove it doesn't", async () => {
  const shard = (r, k, conclusion) => ({ id: r.id * 10 + k, name: `npm test (ubuntu-latest, ${k + 1}/2)`, status: conclusion ? "completed" : "in_progress", conclusion, runner_id: 1, steps: [{ name: "npm test", conclusion }] });
  const judge = async ({ conclusions, log, over = {} }) => {
    const g = run({ conclusion: "success", head_sha: sha("g") });
    const b = run({ conclusion: "cancelled", head_sha: sha("b"), run_started_at: at(40), updated_at: at(20), ...over });
    const n = run({ head_sha: sha("n") });
    const logs = { [n.id]: TAP("x works", "test/x.test.ts"), [`job:${b.id * 10}`]: log, [`job:${b.id * 10 + 1}`]: ["ok 1 - other"] };
    const gh = fakeGitHub([n, b, g], logs, { jobsOf: { [b.id]: conclusions.map((c, k) => shard(b, k, c)) } });
    const [v] = verdicts(await markPartial("o/r", [n, b, g], gh));
    // n's pull request changed src/x.ts; b's (#11) changed src/y.ts, further from the test.
    const { results } = await analyse("o/r", v, { a: gh, src: src({ commits: async (base, head) => (await src().commits(base, head)).map((c) => (c.pr === 13 ? { ...c, files: ["src/z.ts"] } : c)) }) });
    return { x: results[0], b, g };
  };
  let r = await judge({ conclusions: ["success", "success"], log: ["ok 4 - x works"] });
  assert.equal(r.x.base?.id, r.b.id, "the cancelled run passed it");
  assert.notEqual(r.x.blame?.pr, 11, "#11 was in the run that passed it");
  // Still going, its test jobs done.
  r = await judge({ conclusions: ["success", "success"], log: ["ok 4 - x works"], over: { status: "in_progress", conclusion: null } });
  assert.equal(r.x.base?.id, r.b.id);
  // A shard was cancelled or is still going, or no log shows the test: nothing proven, so the range goes back to the green.
  for (const c of [{ conclusions: ["success", null], log: ["ok 4 - x works"], over: { status: "in_progress", conclusion: null } }, { conclusions: ["cancelled", "success"], log: ["ok 1 - other"] }, { conclusions: ["success", "success"], log: ["ok 1 - other"] }]) {
    r = await judge(c);
    assert.equal(r.x.base?.id, r.g.id, JSON.stringify(c));
    assert.equal(r.x.blame?.pr, 11);
  }
});

test("superseded (#466): a test that fails in two jobs is bounded only by a run that passed it in both", async () => {
  const jobs = (r, conclusions) => conclusions.map((conclusion, k) => ({ id: r.id * 10 + k, name: k ? "windows tests" : "linux tests", status: "completed", conclusion, runner_id: 1, steps: [{ name: "npm test", conclusion }] }));
  for (const [windows, log, bounds] of [["success", ["ok 4 - x works"], true], ["cancelled", ["ok 4 - x works"], false], ["success", ["ok 1 - other"], false]]) {
    const g = run({ conclusion: "success", head_sha: sha("g") });
    const b = run({ conclusion: "cancelled", head_sha: sha("b"), run_started_at: at(40), updated_at: at(20) });
    const n = run({ head_sha: sha("n") });
    const logs = { [n.id]: TAP("x works", "test/x.test.ts"), ...Object.fromEntries([0, 1].map((k) => [`job:${n.id * 10 + k}`, TAP("x works", "test/x.test.ts")])), [`job:${b.id * 10}`]: ["ok 4 - x works"], [`job:${b.id * 10 + 1}`]: log };
    const gh = fakeGitHub([n, b, g], logs, { jobsOf: { [n.id]: jobs(n, ["failure", "failure"]), [b.id]: jobs(b, ["success", windows]), [g.id]: jobs(g, ["success", "success"]) } });
    const { results } = await analyse("o/r", verdicts(await markPartial("o/r", [n, b, g], gh))[0], { a: gh, src: src() });
    assert.equal(results.length, 1);
    assert.equal(results[0].base?.id, bounds ? b.id : g.id, `${windows} ${log}`);
  }
});

test("superseded (#466): with no green run read, a cancelled run just before the oldest red bounds the range, and at most three are read", async () => {
  const cancelled = (c) => run({ conclusion: "cancelled", head_sha: sha(c), run_started_at: at(40), updated_at: at(20) });
  const olds = ["b", "c", "d", "e", "f"].map(cancelled).reverse(); // newest first
  const n = run({ head_sha: sha("n") });
  const judge = async (passes, cut = []) => {
    const gh = fakeGitHub([n, ...olds], { [n.id]: TAP("x works", "test/x.test.ts"), ...Object.fromEntries(olds.map((r) => [`job:${r.id * 10}`, [r === passes ? "ok 4 - x works" : "ok 1 - other"]])) }, { jobsOf: Object.fromEntries(olds.map((r) => [r.id, [{ id: r.id * 10, name: "npm test (ubuntu-latest, 3/14)", status: "completed", conclusion: "success", runner_id: 1, steps: [] }, { id: r.id * 10 + 1, name: cut.includes(r) ? "npm test (ubuntu-latest, 4/14)" : "lint", status: "completed", conclusion: "cancelled" }]])) });
    const { results } = await analyse("o/r", verdicts(await markPartial("o/r", [n, ...olds], gh))[0], { a: gh, src: src() });
    return { base: results[0].base?.id, read: new Set(gh.calls.filter((c) => c[0] === "lines" && olds.some((r) => c[1].includes(`/${r.id * 10}/`))).map((c) => c[1])).size };
  };
  assert.deepEqual(await judge(olds[0]), { base: olds[0].id, read: 1 });
  assert.deepEqual(await judge(null), { base: undefined, read: 3 });
  // Runs whose shards didn't all pass use up none of the three.
  assert.deepEqual(await judge(olds[4], olds.slice(0, 4)), { base: olds[4].id, read: 1 });
});

test("superseded (#466): a job's own failure is bounded by a cancelled run only when every job of its name passed there", async () => {
  const jobs = (r, conclusions) => conclusions.map((conclusion, k) => ({ id: r.id * 10 + k, name: `build (${k + 1}/2)`, status: "completed", conclusion, runner_id: 1, steps: [{ name: "Compile", conclusion }] }));
  for (const [second, bounds] of [["success", true], ["cancelled", false]]) {
    const g = run({ conclusion: "success", head_sha: sha("g") });
    const b = run({ conclusion: "cancelled", head_sha: sha("b"), run_started_at: at(40), updated_at: at(20) });
    const n = run({ head_sha: sha("n") });
    const gh = fakeGitHub([n, b, g], { [n.id]: ["2026-11-21T03:20:00.0Z src/y.ts:1:1: error: no such thing"] }, { jobsOf: { [n.id]: jobs(n, ["failure", "success"]), [b.id]: jobs(b, ["success", second]), [g.id]: jobs(g, ["success", "success"]) } });
    const { results } = await analyse("o/r", verdicts(await markPartial("o/r", [n, b, g], gh))[0], { a: gh, src: src() });
    assert.equal(results[0].base?.id, bounds ? b.id : g.id, second);
  }
});

// #465: a fix forward merged, and the culprit was acted on again: its workflow's newest red was still from before the fix.
test("fixed forward (#465): a commit on main that links a run only the culprit failed holds the report; a run two of them failed doesn't", () => {
  const fails = (pr, key, failedIn, over = {}) => ({ blame: { pr, sha: sha("b"), subject: `#${pr}` }, failure: { key }, confirmed: true, failedIn, ...over });
  const fix = (id) => [{ sha: sha("f"), subject: "Fix y (#21)", body: `Fixes https://github.com/o/r/actions/runs/${id}/job/7` }];
  const says = (results, pr, id) => decide(culprits(results).find((c) => c.pr === pr), { later: fix(id), minutes: 90, minRedMinutes: 0 }).action;
  const alone = [fails(11, "a", [901, 900])];
  assert.equal(says(alone, 11, 900), "skip");
  assert.equal(says(alone, 11, 9001), "report", "another run");
  // #12 broke b in run 900 too: a fix that links it may be either's. 901 is #11's alone.
  const both = [...alone, fails(12, "b", [900])];
  assert.deepEqual([says(both, 11, 900), says(both, 12, 900), says(both, 11, 901)], ["report", "report", "skip"]);
  assert.equal(says([...alone, { failure: { key: "c" }, blame: null, failedIn: [900] }], 11, 900), "report", "beside a failure nobody is blamed for");
  assert.equal(says([...alone, fails(12, "b", [900], { confirmed: false, flake: true })], 11, 900), "report", "the fix may be the flake's");
  assert.equal(says([...alone, fails(11, "f", [900], { confirmed: false, flake: true })], 11, 900), "report", "blamed on the same pull request or not");
});

test("fixed forward (#465): a culprit whose report was closed is reported again for a red that report doesn't cover", async () => {
  const fail = { failure: { key: "k", test: "t", file: "test/t.test.ts", job: "test" }, first: { id: 1, head_sha: sha("f"), html_url: "https://x/run/1" }, base: { id: 0, head_sha: sha("e"), html_url: "https://x/run/0" }, prs: 1, runs: 2, confirmed: true, blame: { how: "changed test/t.test.ts" } };
  const said = { body: `Main's \`ci\` is red. Tracked in https://github.com/o/r/issues/8.\n\n${REPORT_MARKER}.`, created_at: at(200) };
  const url = (id) => `https://x/run/${id}`;
  // The report as it is written, for run 5.
  const bodyOf = (failures, id = 5) => [`Main's \`ci\` in o/r has been red for 30 minutes ([run](${url(id)})), and #7 broke it.`, ...reportLines({ pr: 7, failures }), REPORT_MARKER].join("\n");
  const closed = (over = {}) => ({ number: 8, state: "closed", html_url: "https://github.com/o/r/issues/8", title: reportTitle(7, { name: "ci" }), body: bodyOf([fail]), ...over });
  const fixed = (body) => [{ sha: sha("f"), subject: "Fix t (#21)", body }];
  const again = async ({ comments = [said], issue = closed(), later = fixed("Fixes #8"), failures = [fail], name = "ci", id = 9, cache = {}, added = [] } = {}) => {
    const posts = [];
    let reads = 0;
    const a = {
      get: async (p) => {
        if (/\/issues\/(7|8)(\/comments|$)/.test(p)) reads++;
        if (/\/issues\/7\/comments/.test(p)) return comments;
        if (/\/issues\/8\/comments/.test(p)) return added;
        if (/\/issues\/8$/.test(p)) {
          if (issue instanceof Error) throw issue;
          return issue;
        }
        return /\/pulls\/7$/.test(p) ? { user: { login: "agents" }, labels: [] } : [];
      },
      post: async (p, body) => (posts.push([p, body]), { number: 9, html_url: "https://github.com/o/r/issues/9" }),
    };
    const lines = [];
    await report("o/r", { pr: 7, sha: sha("7"), failures }, { run: { id, name, head_sha: sha("n"), html_url: url(id) }, minutes: 30, apply: true, a, cache, log: (l) => lines.push(l), src: { message: async () => "", later: async () => later } });
    return { posts: posts.length, said: posts[1]?.[1].body, reads, lines: lines.join("\n") };
  };
  const cache = {};
  const held = await again({ cache });
  assert.equal(held.posts, 0, "the red is from before the commit that fixes the report");
  assert.match(held.lines, /not reported again: #7's report .*issues\/8 was closed/);
  const next = await again({ cache });
  assert.deepEqual([next.posts, next.reads], [0, 0], "nor read again the next tick");
  assert.equal((await again({ id: 5, later: [] })).posts, 0, "the run it was made for, closed by hand");
  // A fix that didn't work: its own run is red, or a later one's, so no commit after the red fixes the report.
  assert.equal((await again({ later: [] })).posts, 2, "a red at the fix");
  for (const body of ["Fix 8 broken links", "Relates to #8", "Fixes #80", "Fixes other/repo#8"]) assert.equal((await again({ later: fixed(body) })).posts, 2, body);
  for (const body of ["Closes https://github.com/o/r/issues/8", "fixed: o/r#8"]) assert.equal((await again({ later: fixed(body) })).posts, 0, body);
  const fresh = await again({ comments: [] });
  assert.equal(fresh.posts, 2, "never reported before");
  assert.match(fresh.said, /links one of these runs and says `Fixes #9`\./, "the comment asks for the line that ends it");
  assert.equal((await again({ comments: [{ ...said, body: said.body.replace(REPORT_MARKER, "") }] })).posts, 2, "a person's comment is no report");
  // The closed report says nothing of another failure, or of another workflow; past the 20 it lists, it says how many more.
  const nth = (k) => ({ ...fail, failure: { ...fail.failure, key: `k${k}`, test: `t${k}` } });
  assert.equal((await again({ failures: [fail, nth(2)], cache })).posts, 2, "a failure it never named");
  assert.equal((await again({ failures: [fail, nth(2)], added: [{ body: [...reportLines({ pr: 7, failures: [nth(2)] }), REPORT_MARKER].join("\n") }] })).posts, 0, "one a comment added to it (#1041)");
  assert.equal((await again({ name: "mac-guards" })).posts, 2, "another workflow");
  const many = Array.from({ length: 21 }, (_, k) => nth(k));
  assert.equal((await again({ issue: closed({ body: bodyOf(many) }), failures: many })).posts, 0, "21, one left out of its list");
  assert.equal((await again({ issue: closed({ body: bodyOf(many) }), failures: [...many, fail] })).posts, 2, "one more than it knew of");
  // Deleted, it says nothing; any other failed read writes nothing.
  assert.equal((await again({ issue: new Error("GET /repos/o/r/issues/8: This issue was deleted (HTTP 410)") })).posts, 2);
  await assert.rejects(again({ issue: new Error("GET /repos/o/r/issues/8: HTTP 502") }), /502/);
  await assert.rejects(again({ comments: [{}] }), "a list that can't be read");
});

// #677: the repeats' dispatch was refused on a held branch, and the single try after it was refused too, on a branch of its
// own: that second error said nothing of the first branch, so the check's place was freed with a run possibly on its way.
test("cause (#677): a held branch keeps the check's place when the single try after its refused repeats is refused too", async () => {
  for (const [creates, held] of [[{ there: [G1], blip: [G1] }, true], [{}, undefined]]) {
    const { gh, red } = rowsCase();
    const post = gh.post;
    gh.post = async (p, b) => {
      if (/dispatches$/.test(p)) throw b.inputs?.repeat ? new Error('POST /dispatches: Unexpected inputs provided: ["repeat"] (HTTP 422)') : REFUSED(b.ref);
      return post(p, b);
    };
    refCreates(gh, creates);
    const err = await atClock(NOW, () => dispatchCause("o/r", red, [{ sha: sha("g"), i: 1, repeat: true }], 21, { n: 5, cfg: { repeatInput: "repeat", testInput: "files" }, tests: ["test/rows.test.ts"], apply: true, a: gh, log() {}, cache: {}, now: NOW, gen: causeGen(NOW) })).then(() => null, (e) => e);
    assert.match(err?.message ?? "", /workflow_dispatch' trigger/, "the single try's refusal");
    assert.equal(err.held, held);
    assert.equal(err.sent, 0);
  }
});

// Housesitter, 2026-12-26, replayed (#770): App run 51931306078 failed FeelTests.testEveryScreen after three merges, one of
// which moved Ouro UI for Apple in app/project.yml from 1.20.0 to 1.21.0. The reporter said no pull request touched what the
// test reaches, and GitHub refused both the re-run and the verify run, so nobody was told.
const HS_TEST = "app/UITests/FeelTests.swift";
const HS_LOG = [
  `2026-12-26T10:41:02.0000000Z /Users/runner/work/housesitter/housesitter/app/${HS_TEST}:175: error: -[HousesitterUITests.FeelTests testEveryScreen] : XCTAssertTrue failed - no Studio`,
  "2026-12-26T10:41:03.0000000Z ##[error]Process completed with exit code 65.",
];
const HS_RANGE = [
  { sha: sha("b"), parent: sha("d"), subject: "Update to Ouro UI for Apple v1.21.0 (#1633)", pr: 1633, files: ["app/project.yml"] },
  { sha: sha("d"), parent: sha("c"), subject: "Update to Ouro UI v1.3.1389 (#1630)", pr: 1630, files: ["upstream-sources.lock.json"] },
  { sha: sha("c"), parent: sha("g"), subject: "Every change to the iPhone app reaches TestFlight by itself (#1627)", pr: 1627, files: [".github/workflows/testflight.yml"] },
];
const hsSrc = (commits = HS_RANGE) => src({
  files: async () => new Set([HS_TEST, "app/project.yml", "package.json", "upstream-sources.lock.json", ".github/workflows/testflight.yml"]),
  read: async () => null,
  commits: async (base) => (base === sha("g") ? commits : []),
  order: async () => new Map([sha("g"), sha("c"), sha("d"), sha("b")].map((s, i) => [s, i])),
});
async function hsTick({ minutes = 90, attempt = 1, first = null, refuse = /rerun-failed-jobs|dispatches|git\/refs/, commits, conclusion = "failure", cfg = {}, alsoFailed = null, filed = null } = {}) {
  const g = run({ conclusion: "success", head_sha: sha("g"), created_at: at(minutes + 60), updated_at: at(minutes + 50) });
  const b = run({ head_sha: sha("b"), conclusion, run_attempt: attempt, created_at: at(minutes + 20), updated_at: at(minutes) });
  const jobs = (r, conclusion) => ["npm test (ubuntu-latest, 3/14)", alsoFailed].map((name, i) => ({ id: r.id * 10 + i, name, status: "completed", conclusion, runner_id: 1, steps: [{ name: "npm test", conclusion }] }));
  const gh = fakeGitHub([b, g], { [b.id]: HS_LOG, [`job:${b.id * 10 + 1}`]: ["2026-12-26T10:41:03.0000000Z ##[error]Process completed with exit code 1."] }, {
    jobsOf: alsoFailed ? { [b.id]: jobs(b, "failure"), [g.id]: jobs(g, "success") } : {}, issues: filed ? [filed(b)] : [],
  });
  const post = gh.post;
  gh.post = async (p, body) => {
    if (refuse.test(p)) throw new Error(`POST ${p}: gh: Resource not accessible by integration (HTTP 403)`);
    return post(p, body);
  };
  const get = gh.get;
  gh.get = async (p) => (first && /\/attempts\/1\/jobs/.test(p) ? { jobs: first } : get(p.replace(/\/attempts\/\d+/, "")));
  const lines = [];
  await check("o/r", { minRedMinutes: 60, ...cfg }, { a: gh, now: NOW, apply: true, log: (l) => lines.push(l), source: async () => hsSrc(commits) });
  return { posts: gh.calls.filter((c) => c[0] === "post").map((c) => c[1]), issue: gh.calls.find((c) => c[0] === "post" && c[1] === "/repos/o/r/issues")?.[2], lines: lines.join("\n") };
}

test("a dependency bump in the failing test's project is blamed when nothing closer is (#770)", async () => {
  const { lines } = await hsTick();
  assert.match(lines, /#1633 changed app\/project\.yml, which pins what the failing test's project builds with|culprit #1633/, lines);
  const only = await hsTick({ commits: HS_RANGE.slice(1) });
  assert.doesNotMatch(only.lines, /culprit #/, "a lockfile for something else, and another workflow, blame no one");
});

test("a red GitHub refuses to run again is reported after its hour, and says it's unproven (#770)", async () => {
  const { issue, lines } = await hsTick();
  assert.ok(issue, lines);
  assert.deepEqual(issue.labels, ["fixes-main"]);
  assert.match(issue.body, /#1633 is the likeliest cause/);
  assert.match(issue.body, /failed once, and GitHub refused to run it again, so it could be a flake/);
  assert.doesNotMatch(issue.body, /broke it/);
  assert.equal((await hsTick({ minutes: 44 })).issue, undefined, "not before its hour");
  assert.equal((await hsTick({ refuse: /dispatches|git\/refs/ })).issue, undefined, "a re-run GitHub took decides first");
  assert.equal((await hsTick({ refuse: /rerun-failed-jobs/ })).issue, undefined, "so does a verify run");
});

test("an issue filed by hand for one job doesn't keep an unproven failure of another from being reported", async () => {
  const filed = (said) => (b) => ({ number: 66, title: "Main is red", body: `${said} in https://github.com/o/r/actions/runs/${b.id}`, labels: [{ name: "fixes-main" }], state: "open" });
  const other = await hsTick({ alsoFailed: "Lint the docs", filed: filed("The job `Lint the docs` failed") });
  assert.match(other.issue?.body ?? other.lines, /#1633 is the likeliest cause/);
  const both = await hsTick({ alsoFailed: "Lint the docs", filed: filed("Everything failed") });
  assert.equal(both.issue, undefined, both.lines);
  assert.match(both.lines, /not blaming #1633, unproven/);
});

test("a red whose re-run failed too is reported when its workflow can't be started by hand (#772)", async () => {
  const { issue, lines } = await hsTick({ attempt: 2, refuse: /dispatches|git\/refs/ });
  assert.ok(issue, lines);
  assert.match(issue.body, /failed again when its jobs were re-run/);
  const cut = await hsTick({ attempt: 2, conclusion: "cancelled", refuse: /dispatches|git\/refs/ });
  assert.match(cut.issue?.body ?? cut.lines, /failed once, its re-run was cancelled and GitHub refused another/, "still reported, and it failed nothing again");
  const once = await hsTick({ attempt: 2, first: SKIPPED });
  assert.match(once.issue?.body ?? once.lines, /failed once, and GitHub refused to run it again/, "a skipped first attempt failed nothing");
});

test("a repository that starts no runs has a red re-run once, reported after its hour when it stays, and no run started (#997)", async () => {
  const cfg = { startsRuns: false };
  const refuse = /^nothing$/;
  const started = (posts) => posts.filter((p) => /dispatches|git\/refs/.test(p));
  assert.ok(started((await hsTick({ attempt: 2, refuse })).posts).length, "without it, a run is started");
  const first = await hsTick({ refuse, cfg });
  assert.equal(first.posts.filter((p) => /rerun-failed-jobs$/.test(p)).length, 1, first.lines);
  assert.equal(first.issue, undefined, "the re-run decides first");
  const again = await hsTick({ attempt: 2, refuse, cfg });
  assert.match(again.issue?.body ?? again.lines, /failed again when its jobs were re-run/);
  assert.equal((await hsTick({ attempt: 2, minutes: 44, refuse, cfg })).issue, undefined, "not before its hour");
  assert.deepEqual(started([...first.posts, ...again.posts]), []);
});

test("pinned: only a pin of the test's own language and nearest project counts", () => {
  const files = new Set(["package.json", "web/package.json", "web/a.test.ts", "b.test.ts", "app/T.swift", "app/X.xcodeproj/project.xcworkspace/xcshareddata/swiftpm/Package.resolved"]);
  const by = (file, root) => pinned([{ pr: 1, sha: "s", files: [file] }], [root], files)?.pr ?? null;
  assert.equal(by("web/package.json", "web/a.test.ts"), 1);
  assert.equal(by("package.json", "web/a.test.ts"), null, "web has its own");
  assert.equal(by("package-lock.json", "web/a.test.ts"), 1, "but shares the root's lockfile");
  assert.equal(by("package.json", "app/T.swift"), null, "another language");
  assert.equal(by("app/X.xcodeproj/project.xcworkspace/xcshareddata/swiftpm/Package.resolved", "app/T.swift"), 1);
  assert.equal(by("web/package.json", "b.test.ts"), null, "another project");
});

// #1027: a job that runs only on a push to main is skipped in the verify run, which then passes without having tried it.
const PUSHED = (r, k, name, conclusion) => ({ id: r.id * 10 + k, name, status: "completed", conclusion, runner_id: 1, steps: conclusion === "skipped" ? [] : [{ name, conclusion }] });
async function pushOnly({ minutes = 90, attempt = 2, verify = "success", publish = "skipped", build = "success", rerun = "failure", failed: ended = rerun === "success" ? "success" : "failure", refuse = /^nothing$/, cfg = {}, also = () => [], again = null, newer = null, bare = false, redBuild = false, after = null, ran = 20, before = {}, tests = null, log = null, open = [], said = [], cache = null } = {}) {
  const g = run({ conclusion: "success", head_sha: sha("g"), created_at: at(minutes + 60), updated_at: at(minutes + 50) });
  const b = run({ head_sha: sha("b"), conclusion: rerun, run_attempt: attempt, created_at: at(minutes + 20), run_started_at: at(minutes + ran), updated_at: at(minutes) });
  const v = run({ event: "workflow_dispatch", head_branch: `auto-revert/verify-${"b".repeat(12)}`, head_sha: sha("b"), status: verify ? "completed" : "in_progress", conclusion: verify, created_at: at(minutes - 1), updated_at: at(minutes - 10) });
  const failed = [PUSHED(b, 1, "build", redBuild ? "failure" : "success"), PUSHED(b, 2, "publish", ended)];
  // `again`: how publish ended when it alone ran again, its run cancelled as before. `also`: more jobs of the red run.
  const first = [...failed, ...also(b)].map((j) => ({ ...j, started_at: at(minutes + 15) }));
  const latest = first.map((j) => ({ ...j, ...(again && j.name === "publish" ? { conclusion: again, started_at: at(minutes + 2), steps: [{ name: "publish", conclusion: again }] } : {}) }));
  if (after) latest.push({ ...PUSHED(b, 4, "deploy", after), started_at: at(minutes + 1) });
  // `newer`: how each newer push's run ended, oldest first.
  const ns = [newer ?? []].flat().map((o, i) => [run({ head_sha: sha("nopqr"[i]), created_at: at(minutes - 2 - 2 * i), run_started_at: at(minutes - 2 - 2 * i), updated_at: at(minutes - 3 - 2 * i), ...o }), o.publish ?? "cancelled"]).reverse();
  const jobsOf = { ...Object.fromEntries(ns.map(([n, ended]) => [n.id, [PUSHED(n, 1, "build", "cancelled"), PUSHED(n, 2, "publish", ended)]])), [g.id]: [PUSHED(g, 1, "build", "success"), PUSHED(g, 2, "publish", "success")], [b.id]: latest, [`${b.id}/1`]: first.map((j) => (before[j.name] ? { ...j, ...PUSHED(b, j.id % 10, j.name, before[j.name]) } : j)), [v.id]: [PUSHED(v, 1, "build", build), { ...PUSHED(v, 2, "publish", publish), ...(bare ? { steps: [], runner_id: 0 } : {}) }] };
  const logs = Object.fromEntries([b.id * 10 + 1, b.id * 10 + 2, v.id * 10 + 1, v.id * 10 + 2].map((id) => [`job:${id}`, ["##[error]Process completed with exit code 1."]]));
  // `tests`: publish's log in the first attempt (null: it can't be read), and in the second.
  if (tests) {
    logs[`job:${b.id * 10 + 2}`] = tests[1];
    logs[`job:${b.id * 10 + 7}`] = tests[0];
    jobsOf[`${b.id}/1`] = jobsOf[`${b.id}/1`].map((j) => (j.name === "publish" ? { ...j, id: b.id * 10 + 7 } : j));
  }
  // `log`: publish's in the verify run (an Error: it can't be read). `open`: open issues; `said`: comments on #11 and them.
  if (Array.isArray(log)) logs[`job:${v.id * 10 + 2}`] = log;
  const gh = fakeGitHub([...ns.map(([n]) => n), b, g], logs, { jobsOf, dispatched: verify === false ? [] : [v], issues: open, comments: said });
  const read = gh.lines;
  if (log instanceof Error) gh.lines = (p) => (p.includes(`/jobs/${v.id * 10 + 2}/`) ? (async function* () { throw log; })() : read(p));
  if (tests && !tests[0]) gh.lines = (p) => (p.includes(`/jobs/${b.id * 10 + 7}/`) ? (async function* () { throw new Error("HTTP 503"); })() : read(p));
  const post = gh.post;
  gh.post = async (p, body) => {
    if (refuse.test(p)) throw new Error(`POST ${p}: gh: Resource not accessible by integration (HTTP 403)`);
    return post(p, body);
  };
  const lines = [];
  await check("o/r", { minRedMinutes: 60, ...cfg }, { a: gh, now: NOW, apply: true, cache, log: (l) => lines.push(l), source: async () => src() });
  const issues = gh.calls.filter((c) => c[0] === "post" && c[1] === "/repos/o/r/issues").map((c) => c[2]);
  const added = gh.calls.filter((c) => c[0] === "post" && /\/issues\/5\d\d\/comments$/.test(c[1])).map((c) => c[2].body);
  return { issues, added, calls: gh.calls, posts: gh.calls.filter((c) => c[0] === "post").map((c) => c[1]), lines: lines.join("\n") };
}

test("a push-only job that failed again is reported after its hour, though the verify run passed without it (#1027)", async () => {
  const { issues, posts, lines } = await pushOnly();
  assert.equal(issues.length, 1, lines);
  assert.match(issues[0].body, /#11 is the likeliest cause/);
  assert.match(issues[0].body, /job `publish`/);
  assert.match(issues[0].body, /failed again when its jobs were re-run, and no verify run at the same commit ran what failed/);
  assert.doesNotMatch(issues[0].body, /broke it/);
  assert.deepEqual(posts.filter((p) => /dispatches$/.test(p)), [], "the verify run it had is enough");
  assert.equal((await pushOnly({ minutes: 44 })).issues.length, 0, "not before its hour");
});

test("a verify run that ran the failed step decides, one still going holds, and a re-run that passes ends it (#1027)", async () => {
  const passed = await pushOnly({ publish: "success" });
  assert.equal(passed.issues.length, 0, passed.lines);
  assert.match(passed.lines, /passed at the same commit \(flake\)/);
  const failed = await pushOnly({ publish: "failure", verify: "failure" });
  assert.match(failed.lines, /to find the cause/, "confirmed, and nothing reaches it: a cause check, as before");
  assert.equal(failed.issues.length, 0, failed.lines);
  const going = await pushOnly({ verify: null });
  assert.equal(going.issues.length, 0, going.lines);
  const green = await pushOnly({ rerun: "success" });
  assert.equal(green.issues.length, 0, green.lines);
  const skipped = await pushOnly();
  assert.equal(skipped.issues.length, 1, `the one difference from the quiet cases: nothing ran publish\n${skipped.lines}`);
});

test("a push-only job whose first re-run can't come is reported as maybe a flake; one GitHub took decides first (#1027)", async () => {
  const first = await pushOnly({ attempt: 1 });
  assert.equal(first.issues.length, 0, first.lines);
  assert.ok(first.posts.some((p) => /rerun-failed-jobs$/.test(p)), first.lines);
  for (const given of [{ refuse: /rerun-failed-jobs/ }, { cfg: { rerun: false } }]) {
    const { issues, lines } = await pushOnly({ attempt: 1, ...given });
    assert.equal(issues.length, 1, lines);
    assert.match(issues[0].body, /failed once, and no verify run at the same commit ran what failed, so it could be a flake/);
  }
});

test("a verify run with every job skipped tried nothing, and isn't started again (#1027)", async () => {
  const { issues, posts, lines } = await pushOnly({ verify: "skipped", build: "skipped" });
  assert.equal(issues.length, 1, lines);
  assert.deepEqual(posts.filter((p) => /dispatches$/.test(p)), [], lines);
});

// Two red pushes (p, then d) whose failing test #21's change doesn't reach, where no run may be started.
const refusedTwice = async ({ minutes = 90, cfg = {}, refuse = /dispatches|git\/refs/, earlier = null, open = [], passed = false, older = false } = {}) => {
  // `older`: another test, red since before #21, fails beside its test.
  const f = older && run({ ...BURST, conclusion: "success", head_sha: sha("f"), created_at: at(minutes + 190), updated_at: at(minutes + 180) });
  const g = run({ ...BURST, conclusion: older ? "failure" : "success", head_sha: sha("g"), created_at: at(minutes + 60), updated_at: at(minutes + 50) });
  const p = run({ ...BURST, head_sha: sha("p"), created_at: at(minutes + 30), updated_at: at(minutes) });
  const d = run({ ...BURST, head_sha: sha("d"), created_at: at(minutes - 20), updated_at: at(minutes - 30) });
  // A run still going, after the two red ones, whose test job has passed.
  const since = passed && run({ ...BURST, head_sha: sha("z"), status: "in_progress", conclusion: null, created_at: at(minutes - 40), updated_at: at(minutes - 45) });
  const before = earlier && run({ ...BURST, head_sha: sha("g"), created_at: at(minutes + 70), updated_at: at(minutes + 65), run_number: 1 });
  const old = TAP("an older one", "test/older.test.ts");
  const fail = [...TAP(ROWS, "test/rows.test.ts"), ...(older ? old : [])];
  const jobsOf = since ? { [since.id]: [{ id: since.id * 10, name: "npm test (ubuntu-latest, 3/14)", status: "completed", conclusion: "success" }] } : {};
  const logs = { [p.id]: fail, [d.id]: fail, ...(older ? { [g.id]: [`ok 7 - ${ROWS}`, ...old] } : {}), ...(before ? { [before.id]: fail } : {}), ...(since ? { [since.id]: [`ok 7 - ${ROWS}`] } : {}) };
  const gh = fakeGitHub([since, d, p, g, f, before].filter(Boolean), logs, { jobsOf, open, head: sha("d") });
  const post = gh.post;
  gh.post = async (path, body) => {
    if (refuse.test(path)) throw new Error(`POST ${path}: gh: Resource not accessible by integration (HTTP 403)`);
    return post(path, body);
  };
  const lines = await tick(gh, { ...CAUSE_CFG, minRedMinutes: 60, ...cfg }, ["release/promote.ts"], { order: async () => new Map([sha("f"), sha("g"), sha("p"), sha("d"), sha("z")].map((s, i) => [s, i])) });
  const issues = gh.calls.filter((c) => c[0] === "post" && c[1] === "/repos/o/r/issues").map((c) => c[2]);
  return { gh, issues, report: issues.find((i) => i.body.includes(REPORT_MARKER)), lines: lines.join("\n") };
};

test("two red pushes the change doesn't reach are reported after the hour where no run may be started, the cause unproven (#1027)", async () => {
  // A repository that says it starts no runs, and the central job, whose token may make a branch but not start a run.
  for (const how of [{ cfg: { startsRuns: false }, refuse: /^nothing$/ }, { refuse: /dispatches/ }, {}]) {
    const { gh, report, lines } = await refusedTwice(how);
    assert.ok(report, lines);
    assert.match(report.body, /#21 is the likeliest cause/);
    assert.match(report.body, /nothing #21 changed reaches it and no run could be started to check, so its cause isn't proven/);
    assert.doesNotMatch(report.body, /broke it/);
    assert.ok(!gh.calls.some((c) => c[0] === "post" && /dispatches$/.test(c[1])), "no run started");
  }
  assert.equal((await refusedTwice({ minutes: 44 })).report, undefined, "not before its hour");
  const beside = await refusedTwice({ minutes: 44, older: true });
  assert.match(beside.lines, /red 94m/);
  assert.equal(beside.report, undefined, `an older failure's hour isn't its own\n${beside.lines}`);
});

test("where no run may be started, a failure main already had or passed since, and one with an open fix, still go unreported (#1027)", async () => {
  assert.ok((await refusedTwice()).report, "reported with none of those");
  const had = await refusedTwice({ earlier: true });
  assert.equal(had.report, undefined, had.lines);
  const passed = await refusedTwice({ passed: true });
  assert.equal(passed.report, undefined, passed.lines);
  assert.match(passed.lines, /main passed the failure since/);
  const held = await refusedTwice({ open: [{ number: 71, title: "Fix the rows", body: "test/rows.test.ts", head: { ref: "lane/rows" }, labels: [{ name: "fixes-main" }] }] });
  assert.equal(held.report, undefined, held.lines);
  assert.match(held.lines, /a fix PR is already open|fix is open|#71/);
  // Where runs may be started, the cause check still decides.
  const started = await refusedTwice({ refuse: /^nothing$/ });
  assert.equal(started.report, undefined, started.lines);
  assert.match(started.lines, /to find the cause/);
});

// A first attempt cancelled after its publish job had failed.
const cut = (o = {}) => pushOnly({ attempt: 1, rerun: "cancelled", verify: false, refuse: /dispatches|git\/refs/, ...o });
const reruns = (posts) => posts.filter((p) => /rerun(-failed-jobs)?$/.test(p));

test("where no run may be started, a first attempt cancelled after a job failed has that job run again once (#1027)", async () => {
  const deploy = (b) => [PUSHED(b, 3, "deploy", "cancelled")];
  for (const how of [{}, { also: deploy }, { cfg: { startsRuns: false }, refuse: /^nothing$/ }, { verify: "success", refuse: /^nothing$/ }]) {
    const { issues, posts, lines } = await cut(how);
    // Never "rerun-failed-jobs", which runs a cancelled run's cancelled jobs too: a deploy somebody stopped (run 52510300876).
    assert.equal(reruns(posts).length, 1, lines);
    assert.match(reruns(posts)[0], /\/actions\/jobs\/\d+2\/rerun$/, "publish, the one that failed");
    assert.equal(issues.length, 0, lines);
  }
  const none = await cut({ failed: "cancelled" });
  assert.equal(none.issues.length + reruns(none.posts).length, 0, none.lines);
});

test("a cancelled first attempt that can't be run again is reported after its hour as unproven (#1027)", async () => {
  const lint = (b) => [PUSHED(b, 3, "lint", "failure")];
  for (const how of [{ refuse: /rerun$|dispatches|git\/refs/ }, { cfg: { rerun: false }, refuse: /dispatches|git\/refs/ }, { cfg: { rerun: false, minRedMinutes: 0 } }, { verify: "success", refuse: /rerun$/ }, { also: lint }]) {
    const { issues, posts, lines } = await cut(how);
    assert.equal(issues.length, 1, lines);
    assert.match(issues[0].body, /#11 is the likeliest cause/);
    assert.match(issues[0].body, /failed once, .*so it could be a flake/);
    assert.doesNotMatch(issues[0].body, /broke it/);
    if (how.cfg || how.also) assert.equal(reruns(posts).length, 0, "it re-runs its own or never, or more than one job failed");
    assert.equal((await cut({ ...how, minutes: 44 })).issues.length, 0, "not before its hour");
  }
  const none = await cut({ failed: "cancelled", refuse: /rerun$|dispatches|git\/refs/ });
  assert.equal(none.issues.length, 0, none.lines);
});

test("one job run again in a cancelled run leaves the run cancelled: what that job did decides (#1027)", async () => {
  const passed = await cut({ attempt: 2, again: "success" });
  assert.equal(passed.issues.length, 0, passed.lines);
  assert.doesNotMatch(passed.lines, /ci red at/);
  const failed = await cut({ attempt: 2, again: "failure" });
  assert.equal(failed.issues.length, 1, failed.lines);
  assert.match(failed.issues[0].body, /failed again when its jobs were re-run/);
  // A job that needs publish, which only the new attempt has.
  const next = await cut({ attempt: 2, again: "success", after: "failure" });
  assert.match(next.lines, /ci red at .*1 failure:\n  job "deploy"/);
  const lost = await cut({ attempt: 2 });
  assert.match(lost.issues[0]?.body ?? lost.lines, /failed once, its re-run was cancelled/);
});

test("a cancelled run whose newer pushes were all cancelled too is reported after its hour, and never run again (#1027)", async () => {
  for (const how of [{}, { verify: "success" }]) {
    const { issues, posts, lines } = await cut({ ...how, newer: { conclusion: "cancelled" } });
    assert.equal(issues.length, 1, lines);
    assert.match(issues[0].body, /failed once, .*so it could be a flake/);
    assert.equal(reruns(posts).length, 0, "an older commit's job could publish over a newer one");
    assert.equal((await cut({ ...how, minutes: 44, newer: { conclusion: "cancelled" } })).issues.length, 0, "not before its hour");
    assert.equal((await cut({ ...how, newer: { conclusion: "cancelled", publish: "success" } })).issues.length, 0, "a newer run passed it");
    assert.equal((await cut({ ...how, newer: { status: "in_progress", conclusion: null } })).issues.length, 0, "a newer run still going decides");
  }
});

test("a failed run whose newer pushes were all cancelled is reported after its hour, unless one passed it (#1027)", async () => {
  const cancelled = { conclusion: "cancelled" };
  for (const [how, said] of [[{ attempt: 2, verify: false }, /failed again when its jobs were re-run, and no newer run judged it/], [{ attempt: 1, verify: false }, /failed once, and no newer run judged it, so it could be a flake/], [{ attempt: 1 }, /failed once, and no verify run/], [{ attempt: 2 }, /failed again when/]]) {
    const { issues, lines } = await pushOnly({ ...how, newer: cancelled });
    assert.equal(issues.length, 1, lines);
    assert.match(issues[0].body, said);
    for (const newer of [{ ...cancelled, publish: "success" }, { status: "in_progress", conclusion: null, publish: "success" }]) {
      const passed = await pushOnly({ ...how, newer });
      assert.equal(passed.issues.length, 0, passed.lines);
    }
  }
});

test("a run of cancelled newer pushes hides neither a later pass nor a failure that waits for one (#1027)", async () => {
  const cancelled = { conclusion: "cancelled" };
  const passed = await pushOnly({ attempt: 2, verify: false, newer: [{ ...cancelled, publish: "success" }, cancelled, cancelled, cancelled] });
  assert.equal(passed.issues.length, 0, passed.lines);
  const busy = await pushOnly({ attempt: 2, verify: false, newer: [cancelled, { status: "in_progress", conclusion: null }] });
  assert.equal(busy.issues.length, 1, `a busy main always has a run going\n${busy.lines}`);
  for (const newer of [cancelled, [cancelled, { status: "in_progress", conclusion: null }]]) {
    const quick = await cut({ ran: 2, newer });
    assert.equal(quick.issues.length, 1, quick.lines);
  }
});

test("a newer push whose run was skipped whole decides nothing: a failure is re-run once, and waits for a run that will judge it (#997)", async () => {
  // ourostack/desk's Main tests, run 52528722128 (2026-12-29): attempt 1 of every push is skipped, attempt 2 tests it when its
  // turn comes. Its failure was never re-run, as run 52538331477, skipped and never started again, was newer.
  const skipped = { conclusion: "skipped", publish: "skipped" };
  const queued = { status: "queued", conclusion: null, run_attempt: 2 };
  const desk = (o) => pushOnly({ attempt: 2, before: { build: "skipped", publish: "skipped" }, verify: false, refuse: /dispatches|git\/refs/, ...o });
  for (const [why, how, again, reported] of [
    ["skipped only, just failed", { minutes: 5, newer: skipped }, 1, 0],
    ["several skipped, over an hour", { minutes: 65, newer: [skipped, skipped] }, 1, 0],
    ["skipped, and one queued for its turn", { minutes: 65, newer: [skipped, queued] }, 0, 0],
    ["queued for its turn, and a later one skipped", { minutes: 65, newer: [queued, skipped] }, 0, 0],
    ["cancelled after it started", { minutes: 65, newer: { conclusion: "cancelled" } }, 0, 1],
    ["running", { minutes: 65, newer: { status: "in_progress", conclusion: null } }, 0, 0],
    ["its re-run failed too", { minutes: 65, attempt: 3, before: {}, newer: skipped }, 0, 1],
  ]) {
    const { issues, posts, lines } = await desk(how);
    assert.equal(posts.filter((p) => /rerun/.test(p)).length, again, `${why}: re-runs\n${lines}`);
    assert.equal(issues.length, reported, `${why}: reports\n${lines}`);
  }
});

test("skipped newer pushes hide neither a later pass nor a failure in a run cancelled early (#997)", async () => {
  const skipped = { conclusion: "skipped", publish: "skipped" };
  const fill = (n) => Array.from({ length: n }, (_, i) => run({ conclusion: "skipped", head_sha: String(i + 1).repeat(40), created_at: at(4), updated_at: at(4) }));
  const publish = { job: "publish", step: "publish", key: "job publish :: publish" };
  for (const n of [0, 2, 3, 4, 30]) for (const [ended, found] of [["success", true], ["failure", false]]) {
    const red = run({ head_sha: sha("b") });
    const going = run({ head_sha: sha("n"), status: "in_progress", conclusion: null });
    const more = fill(n);
    const gh = fakeGitHub([...more, going, red], {}, { jobsOf: { [going.id]: [PUSHED(going, 2, "publish", ended)], ...Object.fromEntries(more.map((r) => [r.id, []])) } });
    const pass = await laterPass("o/r", [...more, going, red], red, publish, { a: gh });
    assert.equal(pass?.id, found ? going.id : undefined, `${n} skipped, ${ended}`);
  }
  // Runs that really ran still fill the places read.
  const red = run({ head_sha: sha("b") });
  const real = [..."nopq"].map((c, i) => run({ head_sha: sha(c), conclusion: i ? "failure" : "success" }));
  const jobsOf = Object.fromEntries(real.map((r) => [r.id, [PUSHED(r, 2, "publish", r.conclusion)]]));
  assert.equal(await laterPass("o/r", [...real, red], red, publish, { a: fakeGitHub([...real, red], {}, { jobsOf }) }), null);

  // `ran: 2`: cancelled two minutes after it started, its publish job failed by then.
  for (const newer of [[], [skipped], [skipped, skipped]]) {
    const soon = await cut({ ran: 2, minutes: 5, newer });
    assert.equal(reruns(soon.posts).length, 1, `${newer.length} skipped: re-run\n${soon.lines}`);
    const late = await cut({ ran: 2, minutes: 90, newer, refuse: /rerun$|dispatches|git\/refs/ });
    assert.equal(late.issues.length, 1, `${newer.length} skipped: reported\n${late.lines}`);
  }
  const passed = await cut({ ran: 2, minutes: 5, newer: [{ conclusion: "success", publish: "success" }, skipped] });
  assert.equal(reruns(passed.posts).length + passed.issues.length, 0, passed.lines);
});

test("a failure seen once whose re-run was cancelled waits an hour, whatever minRedMinutes says (#1027)", async () => {
  const none = { minRedMinutes: 0 };
  for (const how of [{ refuse: /dispatches|git\/refs/ }, { verify: "success" }, { newer: { conclusion: "cancelled" } }]) {
    const { issues, lines } = await cut({ ...how, attempt: 2, cfg: none });
    assert.equal(issues.length, 1, lines);
    assert.match(issues[0].body, /failed once, its re-run was cancelled/);
    assert.equal((await cut({ ...how, attempt: 2, cfg: none, minutes: 5 })).issues.length, 0, "not before an hour");
  }
});

test("a job that first failed when another was re-run was seen once, and waits an hour (#1027)", async () => {
  // Attempt 1 failed build, so publish was skipped; attempt 2 passed build, and publish failed.
  const next = (o) => pushOnly({ attempt: 2, before: { build: "failure", publish: "skipped" }, cfg: { minRedMinutes: 0 }, ...o });
  for (const how of [{}, { verify: false, newer: { conclusion: "cancelled" } }, { verify: false, refuse: /dispatches|git\/refs/ }]) {
    const { issues, lines } = await next(how);
    assert.equal(issues.length, 1, lines);
    assert.match(issues[0].body, /failed once, when other jobs were re-run/);
    assert.equal((await next({ ...how, minutes: 5 })).issues.length, 0, "not before an hour");
  }
});

test("a job that fails another test when it is re-run has failed each once (#1027)", async () => {
  const [z, x] = ["z", "x"].map((n) => TAP(`${n} works`, `${n}.test.ts`));
  for (const [first, said] of [[z, /failed once, when other jobs were re-run/], [x, /failed again when its jobs were re-run/], [null, /failed again when its jobs were re-run/]]) {
    const at5 = await pushOnly({ attempt: 2, tests: [first, x], verify: false, refuse: /dispatches|git\/refs/, minutes: 5, cfg: { minRedMinutes: 0 } });
    assert.equal(at5.issues.length, first === z ? 0 : 1, at5.lines);
    const late = await pushOnly({ attempt: 2, tests: [first, x], verify: false, refuse: /dispatches|git\/refs/, cfg: { minRedMinutes: 0 } });
    assert.equal(late.issues.length, 1, late.lines);
    assert.match(late.issues[0].body, said);
  }
});

test("a quickly cancelled run doesn't take the place of an older red (#1027)", async () => {
  const green = run({ conclusion: "success", head_sha: sha("g"), created_at: at(300), updated_at: at(290) });
  const older = run({ head_sha: sha("b"), created_at: at(180), updated_at: at(170) });
  const quick = run({ head_sha: sha("n"), conclusion: "cancelled", created_at: at(90), run_started_at: at(90), updated_at: at(88) });
  const jobs = async () => ({ jobs: [{ name: "lint", conclusion: "failure" }] });
  await markPartial("o/r", [quick, older, green], jobs);
  assert.deepEqual(verdicts([quick, older, green])[0].reds.map((r) => r.id), [older.id]);
  await markPartial("o/r", [quick, green], jobs);
  assert.deepEqual(verdicts([quick, green])[0].reds.map((r) => r.id), [quick.id], "with no older red, it is read");
});

test("a flake beside a failure no run can try again is judged as a flake (#1027)", async () => {
  const g = run({ conclusion: "success", head_sha: sha("g") });
  const n = run({ head_sha: sha("n") });
  const v = run({ event: "workflow_dispatch", head_branch: `auto-revert/verify-${"n".repeat(12)}`, head_sha: sha("n"), conclusion: "success", created_at: at(5) });
  const jobsOf = { [g.id]: [PUSHED(g, 1, "unit", "success"), PUSHED(g, 2, "publish", "success")], [n.id]: [PUSHED(n, 1, "unit", "failure"), PUSHED(n, 2, "publish", "failure")], [v.id]: [PUSHED(v, 1, "unit", "success"), PUSHED(v, 2, "publish", "skipped")] };
  const logs = { [`job:${n.id * 10 + 1}`]: TAP("x works", "test/x.test.ts"), [`job:${n.id * 10 + 2}`]: ["##[error]Process completed with exit code 1."], [`job:${v.id * 10 + 1}`]: ["ok 7 - x works"], [`job:${g.id * 10 + 1}`]: ["ok 7 - x works"] };
  const gh = fakeGitHub([n, g], logs, { jobsOf, dispatched: [v] });
  const post = gh.post;
  gh.post = async (p, body) => {
    if (/dispatches|git\/refs/.test(p)) throw new Error(`POST ${p}: gh: Resource not accessible by integration (HTTP 403)`);
    return post(p, body);
  };
  const lines = [];
  await check("o/r", { minRedMinutes: 0, rerun: false, verifyInput: { ci: { input: "jobs" } } }, { a: gh, now: NOW, apply: true, log: (l) => lines.push(l), source: async () => src() });
  assert.doesNotMatch(lines.join("\n"), /could not be judged/);
  assert.match(lines.join("\n"), /culprit #11 .*not reporting/);
});

test("a verify run whose job failed before its first step tried nothing (#1027)", async () => {
  const lost = await pushOnly({ verify: "failure", publish: "failure", bare: true });
  assert.equal(lost.issues.length, 1, lost.lines);
  assert.match(lost.issues[0].body, /no verify run at the same commit ran what failed/);
});

// A job that runs only on a push, red on two pushes in a row: the cause check's runs skip it too.
test("a push-only job red on two pushes is reported once a cause check's runs have skipped it (#1027)", async () => {
  const twice = async ({ runs: ended = "success", passed = false, tried = "skipped", flaked = false, redBuild = false, all = false, deploy = null } = {}) => {
    const g = run({ conclusion: "success", head_sha: sha("g"), created_at: at(200), updated_at: at(190) });
    const b = run({ head_sha: sha("b"), created_at: at(150), updated_at: at(140) });
    const d = run({ head_sha: sha("d"), created_at: at(120), updated_at: at(110) });
    const z = passed && run({ head_sha: sha("z"), status: "in_progress", conclusion: null, created_at: at(50), updated_at: at(40) });
    const probe = (at_, side) => run({ event: "workflow_dispatch", head_branch: causeBranch(sha(side), 11, 1, "ci"), head_sha: sha(side), conclusion: ended, created_at: at(at_), updated_at: at(at_ - 5) });
    const probes = [probe(80, "g"), probe(79, "b")];
    // `flaked`: build failed in the parent's run. `redBuild`: build is red on both pushes too. `all`: every run of the check's.
    if (flaked) probes[0].conclusion = "failure";
    if (all) for (let k = 2; k <= 5; k++) for (const side of ["g", "b"]) probes.push(another(probe(80 - k * 4, side), { head_branch: causeBranch(sha(side), 11, k, "ci") }));
    const build = (x, publish) => (ended === "skipped" && publish === "skipped" ? "skipped" : (flaked && x === probes[0]) || (redBuild && (x === b || x === d)) ? "failure" : "success");
    const of = (x, publish) => [PUSHED(x, 1, "build", build(x, publish)), PUSHED(x, 2, "publish", publish)];
    // `deploy`: a second push-only job, red with publish; how the newer run ended it (publish cancelled there).
    const jobsOf = Object.fromEntries([[g, "success"], [b, "failure"], [d, "failure"], ...(z ? [[z, deploy ? "cancelled" : "success"]] : []), ...probes.map((x) => [x, tried])].map(([x, how]) => [x.id, [...of(x, how), ...(deploy ? [PUSHED(x, 3, "deploy", x === z ? deploy : how)] : [])]]));
    const logs = Object.fromEntries([b, d, ...probes].flatMap((x) => [1, 2, 3].map((k) => [`job:${x.id * 10 + k}`, ["##[error]Process completed with exit code 1."]])));
    const gh = fakeGitHub([z, d, b, g].filter(Boolean), logs, { jobsOf, dispatched: probes });
    const lines = [];
    await check("o/r", { minRedMinutes: 60 }, { a: gh, now: NOW, apply: true, log: (l) => lines.push(l), source: async () => src() });
    return { issues: gh.calls.filter((c) => c[0] === "post" && c[1] === "/repos/o/r/issues").map((c) => c[2]).filter((i) => i.body.includes(REPORT_MARKER)), sent: gh.calls.filter((c) => c[0] === "post" && /dispatches$/.test(c[1])).length, lines: lines.join("\n") };
  };
  for (const how of [{}, { runs: "skipped" }]) {
    const { issues, sent, lines } = await twice(how);
    assert.equal(issues.length, 1, lines);
    assert.match(issues[0].body, /#11 is the likeliest cause/);
    assert.match(issues[0].body, /failed in 2 main runs, but nothing #11 changed reaches it and no run started to check ran what failed, so its cause isn't proven/);
    assert.equal(sent, 0, "no more runs that would skip it too");
  }
  const tried = await twice({ tried: "success" });
  assert.equal(tried.issues.length, 0, `one that ran it: the cause check goes on\n${tried.lines}`);
  assert.equal(tried.sent, 2);
  const passed = await twice({ passed: true });
  assert.equal(passed.issues.length, 0, passed.lines);
  const one = await twice({ passed: true, deploy: "success" });
  assert.equal(one.issues.length, 1, `deploy passed since, publish didn't\n${one.lines}`);
  assert.match(one.issues[0].body, /job `publish`/);
  assert.doesNotMatch(one.issues[0].body, /job `deploy`/);
  // A run in which something else failed may have skipped publish for that: the next pair says.
  const flaked = await twice({ flaked: true });
  assert.equal(flaked.issues.length, 0, flaked.lines);
  assert.equal(flaked.sent, 2, flaked.lines);
  // Once the check has had every run it gets, what none of them tried is reported, beside what they cleared.
  for (const how of [{ flaked: true, all: true }, { redBuild: true, all: true }]) {
    const { issues, sent, lines } = await twice(how);
    assert.equal(issues.length, 1, lines);
    assert.match(issues[0].body, /job `publish`/);
    assert.doesNotMatch(issues[0].body, /job `build`/);
    assert.equal(sent, 0, lines);
  }
});

test("a failure seen once waits its own hour beside an older or a confirmed one (#1027)", async () => {
  // build, red for longer, is confirmed by the verify run; publish failed once, a few minutes ago.
  const beside = (minutes) => pushOnly({ minutes, attempt: 1, verify: "failure", build: "failure", redBuild: true, refuse: /dispatches|git\/refs/, cfg: { rerun: false, minRedMinutes: 0 } });
  const early = await beside(12);
  assert.ok(early.issues.some((i) => /job `build`/.test(i.body)), early.lines);
  assert.ok(!early.issues.some((i) => /job `publish`/.test(i.body)), early.lines);
  assert.match(early.lines, /failed once so far: .*publish/);
  const late = await beside(90);
  assert.ok(late.issues.some((i) => /job `publish`/.test(i.body)), late.lines);
});

test("a failed first attempt its repository re-runs itself, and hasn't, is reported after an hour where no verify run may start (#1027)", async () => {
  const own = { attempt: 1, verify: false, refuse: /dispatches|git\/refs/, cfg: { ownRerun: ["ci"], minRedMinutes: 0 } };
  const { issues, posts, lines } = await pushOnly(own);
  assert.equal(issues.length, 1, lines);
  assert.match(issues[0].body, /failed once and was not run again, so it could be a flake/);
  assert.equal(reruns(posts).length, 0);
  assert.equal((await pushOnly({ ...own, minutes: 44 })).issues.length, 0, "not before an hour");
});

test("a test its verify run passed without showing it ran is reported as unproven (#1040)", async () => {
  const x = TAP("x works", "x.test.ts");
  const tick = (o) => pushOnly({ tests: [x, x], publish: "success", ...o });
  for (const log of [["ok 4 - x works # SKIP"], ["ok 5 - next"]]) {
    const { issues, lines } = await tick({ log });
    assert.equal(issues.length, 1, lines);
    assert.match(issues[0].body, /#11 is the likeliest cause/);
    assert.match(issues[0].body, /failed again when its jobs were re-run, and a verify run at the same commit passed without showing that this test ran/);
    assert.equal((await tick({ log, minutes: 44 })).issues.length, 0, "not before its hour");
  }
  const passed = await tick({ log: ["ok 4 - x works"] });
  assert.equal(passed.issues.length, 0, passed.lines);
  assert.match(passed.lines, /passed at the same commit \(flake\)/);
  const unread = await tick({ log: new Error("HTTP 503") });
  assert.equal(unread.issues.length, 0, `its log may show it passing\n${unread.lines}`);
  const newer = await tick({ log: ["ok 5 - next"], newer: { conclusion: "success", publish: "success" } });
  assert.equal(newer.issues.length, 0, newer.lines);
  const whole = TAP("x.test.ts", "x.test.ts");
  const file = await tick({ tests: [whole, whole], log: ["ok 1 - x works"] });
  assert.equal(file.issues.length, 0, `a file that loads has no row of its own\n${file.lines}`);
});

test("a failure that becomes due after its pull request's issue was opened is added to it once (#1041)", async () => {
  const beside = (minutes, o = {}) => pushOnly({ minutes, attempt: 1, verify: "failure", build: "failure", redBuild: true, refuse: /dispatches|git\/refs/, cfg: { rerun: false, minRedMinutes: 0 }, ...o });
  const [issue] = (await beside(12)).issues;
  assert.match(issue.body, /job `build`/);
  const open = [{ number: 500, html_url: "https://x/issues/500", ...issue }];
  const said = [{ body: `Tracked in https://x/issues/500.\n\n${REPORT_MARKER}.` }];
  const early = await beside(12, { open, said });
  assert.deepEqual(early.added, [], "nothing new yet");
  const cache = {};
  const late = await beside(90, { open, said, cache });
  assert.equal(late.issues.length, 0, late.lines);
  assert.equal(late.added.length, 1, late.lines);
  assert.match(late.added[0], /job `publish`/);
  assert.match(late.added[0], /#11 is the likeliest cause/);
  assert.doesNotMatch(late.added[0], /job `build`/);
  assert.deepEqual((await beside(90, { open, said: [...said, { body: late.added[0] }] })).added, [], "a later tick reads it there");
  const kept = await beside(90, { open, said, cache });
  assert.deepEqual(kept.added, [], "and a kept cache doesn't ask");
  assert.ok(!kept.calls.some((c) => c[0] === "get" && /\/issues\/500\/comments/.test(c[1])));
  const refused = {};
  const locked = await beside(90, { open, said, cache: refused, refuse: /dispatches|git\/refs|issues\/500/ });
  assert.match(locked.lines, /could not add to #500/);
  assert.deepEqual((await beside(90, { open, said, cache: refused })).added, [], "refused, it isn't sent each tick");
});

test("an open report is added to only for a failure it doesn't cover (#1041)", async () => {
  const at = { first: { id: 1, head_sha: sha("f"), html_url: "https://x/run/1" }, base: { id: 0, head_sha: sha("e"), html_url: "https://x/run/0" }, prs: 1, runs: 2, confirmed: true, blame: { how: "changed a.ts" } };
  const t = (n, job = "publish") => ({ ...at, failure: { key: `t${n}`, test: `t${n}`, file: "a.test.ts", job } });
  const j = (over = {}) => ({ ...at, failure: { key: "job publish :: run", test: null, job: "publish", step: "run", ...over } });
  const unread = j({ unread: true });
  // Reports `opened` in `ci`, then `later` in `name` with that issue open; the comments the second tick put on the issue.
  const added = async (opened, later, { name = "ci", edit = (b) => b, cache = {} } = {}) => {
    const posts = [];
    const a = (issues) => ({ get: async (p) => (/\/pulls\/7$/.test(p) ? { labels: [] } : /\/issues\?/.test(p) ? issues : []), post: async (p, b) => (posts.push([p, b]), { number: 500, html_url: "https://x/issues/500" }) });
    const go = (failures, name, issues) => report("o/r", { pr: 7, sha: sha("7"), failures }, { run: { id: 5, name, head_sha: sha("n"), html_url: "https://x/run/5" }, minutes: 90, apply: true, a: a(issues), cache, log: () => {} });
    await go(opened, "ci", []);
    const { title, body } = posts[0][1];
    posts.length = 0;
    await go(later, name, [{ number: 500, html_url: "https://x/issues/500", title, body: edit(body) }]);
    return posts.filter(([p]) => p.endsWith("/500/comments")).map(([, b]) => b.body);
  };
  assert.deepEqual(await added([t(1)], [unread]), [], "its log unreadable now, it goes by its job");
  assert.deepEqual(await added([unread], [t(1)]), [], "its log unreadable then");
  assert.equal((await added([j()], [t(1)])).length, 1, "a job listed for itself says nothing of a test");
  assert.equal((await added([t(1, "build")], [unread])).length, 1, "another job");
  assert.equal((await added([j()], [j({ key: "job publish :: check", step: "check", unread: true })])).length, 1, "another step of a listed job");
  const release = await added([j()], [j()], { name: "release" });
  assert.equal(release.length, 1, "the same job and step in another workflow");
  assert.match(release[0], /Main's `release` is red[^]*job `publish`, step "run"/);
  assert.deepEqual(await added([t(1)], [t(1)], { name: "release" }), [], "the same test there is the same failure");
  const many = Array.from({ length: 23 }, (_, n) => t(n));
  assert.deepEqual(await added(many, many), [], "those it left out");
  const more = await added(many, [...many, t(30)]);
  assert.equal(more.length, 1);
  assert.match(more[0], /`t30`/);
  assert.doesNotMatch(more[0], /`t22`/);
  assert.deepEqual(await added(many, many, { edit: (b) => b.replace(/^<!-- left out.*$/m, "") }), [], "a report from before it kept them");
});

test("a release whose newest run on main failed is re-run once, only if its repository names it (#1009)", async () => {
  // factory's pages, run 50095333454: GitHub answered the deployment with HTTP 500, and nothing ran it again.
  const release = (over = {}) => run({ name: "pages", path: ".github/workflows/pages.yml", event: "workflow_run", workflow_id: 7, ...over });
  const names = { rerunReleases: ["pages"] };
  const tick = async (runs, { cfg = names, args = ["--apply"], refuse, then = null, status = "queued", lost = false } = {}) => {
    const sent = [], lines = [];
    const gh = fakeGitHub([run({ conclusion: "success" })], {});
    const get = gh.get;
    gh.get = async (p) => {
      if (p.includes("/workflows/pages.yml/runs")) {
        if (sent.length && lost) throw new Error("HTTP 502: Bad Gateway");
        const now = sent.length && then ? [then, ...runs] : runs;
        return { total_count: now.length, workflow_runs: now };
      }
      const id = p.match(/\/runs\/(\d+)/)?.[1];
      if (id && p.endsWith(`/runs/${id}`)) return { id: Number(id), status };
      return get(p);
    };
    gh.post = async (p) => { if (refuse) throw new Error("HTTP 403: Resource not accessible by integration"); sent.push(p); };
    const orig = console.log;
    console.log = (l) => lines.push(l);
    CONFIG.repos["o/r"] = cfg;
    try {
      await main(["--self", "o/r", ...args], NOW, gh, { source: async () => src() });
    } finally {
      console.log = orig;
      delete CONFIG.repos["o/r"];
    }
    return { sent, said: lines.join("\n") };
  };
  const failed = release();
  const again = [`/repos/o/r/actions/runs/${failed.id}/rerun-failed-jobs`];
  const newer = (conclusion, over = {}) => release({ conclusion, ...over });
  assert.deepEqual((await tick([failed, newer("success", { id: 1 })])).sent, again);
  assert.deepEqual((await tick([failed], { cfg: { enabled: true, ...names } })).sent, again, "while the central job still reports, too");
  const byHour = release({ event: "schedule" });
  assert.deepEqual((await tick([byHour])).sent, [`/repos/o/r/actions/runs/${byHour.id}/rerun-failed-jobs`], "started by its schedule");
  for (const [why, n] of [["a skipped run", newer("skipped")], ["a pull request's run", newer("success", { event: "pull_request" })]])
    assert.deepEqual((await tick([n, failed])).sent, again, why);
  for (const [why, n] of [
    ["a newer one passed, whether it released or found the failed one's change taken back", newer("success")],
    ["a newer one was started by hand", newer("success", { event: "workflow_dispatch" })],
    ["a newer one is going", newer(null, { status: "in_progress" })],
    ["a newer one is waiting", newer(null, { status: "pending" })],
    ["a newer one was cancelled", newer("cancelled")],
    ["a newer one failed twice", newer("failure", { run_attempt: 2 })],
  ]) assert.deepEqual((await tick([n, failed])).sent, [], why);
  for (const [why, r] of [["it failed again", release({ run_attempt: 2 })], ["it was cancelled", release({ conclusion: "cancelled" })], ["it failed yesterday", release({ updated_at: at(24 * 60) })]])
    assert.deepEqual((await tick([r])).sent, [], why);

  // One that starts between the read and the re-run.
  const late = release({ status: "in_progress", conclusion: null });
  assert.deepEqual((await tick([failed], { then: late, status: "pending" })).sent, [...again, `/repos/o/r/actions/runs/${failed.id}/cancel`], "the older one would go after it");
  assert.deepEqual((await tick([failed], { then: late, status: "in_progress" })).sent, again, "the older one is ahead of it");

  const blind = await tick([failed], { lost: true });
  assert.deepEqual(blind.sent, again);
  assert.match(blind.said, /could not check that nothing newer started/);

  assert.deepEqual((await tick([failed], { cfg: {} })).sent, [], "not named");
  assert.deepEqual((await tick([failed], { cfg: { rerun: false, ...names } })).sent, [], "a repository that re-runs nothing");
  const dry = await tick([failed], { args: [] });
  assert.deepEqual(dry.sent, []);
  assert.match(dry.said, /would re-run its failed jobs once/);
  assert.match((await tick([failed], { refuse: true })).said, /could not re-run run/);
});

// A red whose range holds two pull requests, neither reaching the failing test, so none is named (#1086). `tries`: how each
// attempt of the red run ended, oldest first (null: going). `later`: a newer commit's run, and how the test job in it ended.
const NOBODY = [
  { sha: sha("n"), parent: sha("u"), subject: "Newest (#13)", pr: 13, files: ["README.md"] },
  { sha: sha("u"), parent: sha("g"), subject: "Unrelated (#12)", pr: 12, files: ["src/z.ts"] },
];
const nobodyCase = ({ tries = ["failure", "failure"], minutes = 1, later = null, ranAgain = true, extra = [], ...lists } = {}) => {
  const link = (r) => Object.assign(r, { html_url: `https://github.com/o/r/actions/runs/${r.id}` });
  const job = (r, i, conclusion, started) => ({ id: r.id * 100 + i, name: "tests", status: conclusion ? "completed" : "in_progress", conclusion, runner_id: 1, started_at: at(started), steps: [{ name: "npm test", conclusion }] });
  const g = link(run({ conclusion: "success", head_sha: sha("g"), created_at: at(300), updated_at: at(290) }));
  const last = tries.at(-1);
  const red = link(run({ head_sha: sha("n"), status: last ? "completed" : "in_progress", conclusion: last, run_attempt: tries.length, created_at: at(minutes + 120), run_started_at: at(minutes + 50), updated_at: at(minutes) }));
  const fail = [...TAP("x works", "test/x.test.ts"), ...extra];
  const jobsOf = { [g.id]: [job(g, 0, "success", 299)] };
  const logs = { [red.id]: fail, [`job:${g.id * 100}`]: ["ok 1 - x works", "ok 2 - z works"] };
  tries.forEach((c, i) => {
    const jobs = [job(red, i + 1, c, ranAgain ? minutes + 110 - i * 50 : minutes + 110)];
    jobsOf[`${red.id}/${i + 1}`] = jobs;
    if (i === tries.length - 1) jobsOf[red.id] = jobs;
    logs[`job:${red.id * 100 + i + 1}`] = c === "failure" ? fail : ["ok 1 - x works", "ok 2 - z works"];
  });
  const runs = [red, g];
  if (later) {
    const l = link(run({ conclusion: "success", head_sha: sha("w"), created_at: at(0.5), updated_at: at(0.1) }));
    jobsOf[l.id] = [job(l, 0, later, 0.4)];
    logs[`job:${l.id * 100}`] = ["ok 1 - x works", "ok 2 - z works"];
    runs.unshift(l);
  }
  const gh = fakeGitHub(runs, logs, { jobsOf, head: later ? sha("w") : sha("n"), ...lists });
  return { gh, red, g, later: runs[0] };
};
const nobodyTick = async (c, { cfg = {}, cache = {}, over = {} } = {}) => {
  const before = c.gh.calls.length;
  const lines = [];
  await check("o/r", { minRedMinutes: 60, workflows: ["ci"], ...cfg }, { a: c.gh, now: NOW, apply: true, cache, log: (l) => lines.push(l), source: async () => src({ commits: async () => NOBODY, order: async () => new Map([sha("g"), sha("u"), sha("n"), sha("w")].map((s, i) => [s, i])), ...over }) });
  const calls = c.gh.calls.slice(before);
  const opened = calls.filter((x) => x[0] === "post" && x[1] === "/repos/o/r/issues").map((x) => x[2]);
  const said = calls.filter((x) => x[0] === "post" && /\/issues\/\d+\/comments$/.test(x[1]));
  return { opened, said, closed: calls.filter((x) => x[0] === "patch"), lines: lines.join("\n") };
};
const filedIssue = (body, over = {}) => ({ number: 501, html_url: "https://github.com/o/r/issues/501", state: "open", labels: [{ name: "fixes-main" }], created_at: at(1), ...body, ...over });

test("a red that failed again with no culprit opens one fixes-main issue at once, and again adds nothing (#1086)", async () => {
  const c = nobodyCase();
  const { opened, lines } = await nobodyTick(c);
  assert.equal(opened.length, 1, lines);
  assert.equal(opened[0].title, unknownTitle("ci"));
  assert.deepEqual(opened[0].labels, ["fixes-main"]);
  assert.match(opened[0].body, /nobody knows why yet/);
  assert.match(opened[0].body, /test\/x\.test\.ts.*failed again when its jobs were re-run.*No pull request is named because/);
  assert.ok(opened[0].body.includes(c.red.html_url));
  // The next run of this tool, with no cache kept.
  const again = await nobodyTick(nobodyCase({ issues: [filedIssue(opened[0])] }));
  assert.deepEqual([again.opened, again.said], [[], []], again.lines);
  // Its third try going, the case it was found in: the two before it decide.
  const third = await nobodyTick(nobodyCase({ tries: ["failure", "failure", null] }));
  assert.equal(third.opened.length, 1, third.lines);
});

test("a red of unknown cause that hasn't failed again opens no issue (#1086)", async () => {
  for (const [why, how] of Object.entries({
    "failed once": { tries: ["failure"], minutes: 90 },
    "its re-run going": { tries: ["failure", null] },
    "its re-run passed": { tries: ["failure", "success"] },
    "its job didn't run again": { ranAgain: false },
  })) {
    const { opened, lines } = await nobodyTick(nobodyCase(how), { cfg: { rerun: false } });
    assert.deepEqual(opened, [], `${why}\n${lines}`);
  }
});

test("a new failure of unknown cause is added to the workflow's open issue (#1086)", async () => {
  const first = await nobodyTick(nobodyCase());
  const { opened, said, lines } = await nobodyTick(nobodyCase({ extra: TAP("z works", "test/z.test.ts"), issues: [filedIssue(first.opened[0])] }));
  assert.deepEqual(opened, [], lines);
  assert.equal(said.length, 1, lines);
  assert.match(said[0][1], /\/issues\/501\/comments$/);
  assert.match(said[0][2].body, /z works/);
  assert.doesNotMatch(said[0][2].body, /`x works`/);
});

test("a red of unknown cause somebody has opens no second issue (#1086)", async () => {
  const by = (c, over = {}) => ({ number: 77, title: "Main is red", body: `See ${c.red.html_url}`, labels: [{ name: "fixes-main" }], created_at: at(1), ...over });
  const held = {
    "a person's open issue": (c) => ({ issues: [by(c)] }),
    "an issue closed since": (c) => ({ closedIssues: [by(c, { state: "closed", closed_at: at(0.2) })] }),
    "an open fix": (c) => ({ open: [{ number: 71, title: "Fix x", body: `Fixes ${c.red.html_url}`, head: { ref: "lane/x", sha: sha("f") }, labels: [{ name: "fixes-main" }] }] }),
  };
  for (const [why, given] of Object.entries(held)) {
    const c = nobodyCase();
    const lists = given(c);
    const get = c.gh.get;
    c.gh.get = async (p) => (/\/issues\?state=open/.test(p) && lists.issues) || (/\/issues\?state=closed/.test(p) && lists.closedIssues) || (p.includes("/pulls?state=open") && lists.open) || get(p);
    const { opened, lines } = await nobodyTick(c);
    assert.deepEqual(opened, [], `${why}\n${lines}`);
  }
  // Without the label it's anybody's mention, not a claim to be fixing main.
  const c = nobodyCase();
  const get = c.gh.get;
  c.gh.get = async (p) => (/\/issues\?state=open/.test(p) ? [by(c, { labels: [] })] : get(p));
  assert.equal((await nobodyTick(c)).opened.length, 1);
});

test("an issue of unknown cause closes when a newer commit's run ran and passed what it lists, not before (#1086)", async () => {
  const judged = async (how, tries = ["failure", "failure"]) => {
    const c = nobodyCase({ tries, later: how });
    // The issue as this red run's own second try opened it.
    const { opened } = await nobodyTick({ gh: { ...c.gh, get: async (p) => {
      const x = await c.gh.get(p);
      if (x?.workflow_runs) return { workflow_runs: x.workflow_runs.filter((r) => r !== c.later || !how).map((r) => (r === c.red ? { ...r, status: "completed", conclusion: "failure", run_attempt: 2 } : r)) };
      if (new RegExp(`/runs/${c.red.id}/jobs`).test(p)) return c.gh.get(`/repos/o/r/actions/runs/${c.red.id}/attempts/2/jobs`);
      return x;
    } } });
    assert.equal(opened.length, 1);
    const get = c.gh.get;
    c.gh.get = async (p) => (/\/issues\?state=open/.test(p) ? [filedIssue(opened[0])] : get(p));
    return nobodyTick(c);
  };
  const passed = await judged("success");
  assert.equal(passed.closed.length, 1, passed.lines);
  assert.deepEqual(passed.closed[0].slice(1), ["/repos/o/r/issues/501", { state: "closed", state_reason: "completed" }]);
  const skipped = await judged("skipped");
  assert.deepEqual(skipped.closed, [], skipped.lines);
  assert.match(skipped.lines, /stays open: no newer run has passed/);
  // The same commit passed on a third try: it comes and goes, and only its fix ends that.
  for (const later of [null, "success"]) {
    const flaky = await judged(later, ["failure", "failure", "success"]);
    assert.deepEqual(flaky.closed, [], flaky.lines);
    assert.match(flaky.lines, /stays open/);
  }
});

// ouroboros's rust-v2 and rust-v2-sim skip their closing job when everything passed (ourostack/ouroboros#5627).
const OUROBOROS_GATE = ">-\n      always() && !(needs.changes.result == 'success' && (needs.changes.outputs.engine == 'false' ||\n      (needs.changes.outputs.engine == 'true' && needs.rust.result == 'success' &&\n      needs.install.result == 'success' && needs.audit.result == 'success')))";
test("a closing job is one its own `if:` skips whenever what it needs passed", () => {
  const says = (cond) => skipsOncePassed(["jobs:", "  changes:", "    steps:", "      - run: ./changes", "  tests:", "    needs: [changes]", ...(cond ? [`    if: ${cond}`] : []), "    steps:", "      - run: ./verdict"].join("\n"), "tests");
  for (const cond of [
    OUROBOROS_GATE,
    "always() && needs.changes.result != 'success'",
    "always() &&\n      needs.changes.result != 'success'",
    "${{ failure() }}",
    "failure() || cancelled() # tell somebody",
    "\"always() && contains(join(needs.*.result, ','), 'failure')\"",
    "always() && (contains(needs.*.result, 'failure') || contains(needs.*.result, 'cancelled'))",
    "failure() && github.event_name == 'push'",
  ]) assert.equal(says(cond), true, cond);
  for (const cond of [
    null,
    "always()",
    "false",
    "needs.changes.outputs.app == 'true'",
    "needs.changes.outputs.app != 'false'",
    "needs.changes.outputs.app",
    "always() && needs.changes.outputs.app == 'true' || needs.changes.result == 'failure'",
    ">-\n      always() && needs.changes.outputs.app == 'true' &&\n      needs.changes.result != 'failure'",
    "always() && github.run_attempt > 1",
    "always() && startsWith(github.ref, 'refs/heads/')",
    // It runs when what it needs was skipped, which is no failure.
    "always() && needs.changes.result == 'skipped'",
    // Without always(), GitHub never starts it after a failure.
    "needs.changes.result != 'success'",
    "always() && ((",
    // Something else can start each of these when all it needs passed.
    "failure() || inputs.mode == 'force'",
    "failure() || (inputs.mode || 'auto') == 'force'",
    "failure() || format('{0}', inputs.m) == 'force'",
    "failure() || github.run_attempt == 2",
    "failure() || (inputs.mode != 'true' && inputs.mode != 'false')",
    "failure() || (needs.changes.outputs.mode != 'a' && needs.changes.outputs.mode != 'b')",
    "failure() || !needs.changes.outputs.app",
    "failure() || (needs.changes.outputs.app != 'true' && needs.changes.outputs.app)",
    // Each of these can be true when all it needs passed.
    "failure() || join(needs.*.result, ',') == 'success,success'",
    "failure() || (join(needs.*.result, ',')) == 'success,success'",
    "failure() || contains(join(needs.*.result, ','), 'success,success')",
    "failure() || contains(join(needs.*.result, ','), 'succ')",
    "failure() || contains(toJSON(needs.*.result), '\"success\"')",
    "failure() || inputs.expect == needs.changes.result",
    "failure() || (inputs.a == '1' && inputs.b == '2' && inputs.c == '3' && inputs.d == '4' && inputs.e == '5')",
  ]) assert.equal(says(cond), false, String(cond));
});

test("a closing job's failure is over once a green run skips it, and an ordinary job's isn't", async () => {
  const yml = (cond, says) => ["jobs:", "  changes:", "    steps:", "      - run: ./changes", "  tests:", "    needs: [changes]", `    if: ${cond}`, "    steps:", "      - name: npm test", "        env:", `          RESULT: ${says}`, "        run: ./verdict"].join("\n");
  const judged = async (cond, { says = "${{ needs.changes.result }}", said = "##[error]Process completed with exit code 1.", steps, change = () => {} } = {}) => {
    const over = { read: async (_, p) => (p === ".github/workflows/ci.yml" ? yml(cond, says) : null) };
    const world = (how) => {
      const c = nobodyCase({ tries: ["failure", "failure"], minutes: 90, later: how, ...(steps ? { steps } : {}) });
      const log = [said];
      return withLogs(c, { [c.red.id * 100 + 1]: log, [c.red.id * 100 + 2]: log });
    };
    const first = world(null);
    const { opened, lines } = await nobodyTick(first, { over });
    assert.equal(opened.length, 1, lines);
    const c = world("skipped");
    // The same red run in both worlds.
    const text = JSON.parse(JSON.stringify(opened[0]).replaceAll(String(first.red.id), String(c.red.id)));
    change(c);
    return nobodyTick(openNow(c, filedIssue(text)), { over });
  };
  const lost = "##[error]connect ECONNRESET 10.0.0.1:443";
  const setUp = [{ name: "Set up job", conclusion: "failure" }];
  // Wherever it stopped: in its own step, with its machine lost, while its machine was set up, or before any step.
  for (const how of [{}, { said: lost }, { steps: setUp }, { steps: setUp, said: lost }, { steps: [], said: lost }]) {
    const over = await judged(OUROBOROS_GATE, how);
    assert.equal(over.closed.length, 1, `${JSON.stringify(how)}\n${over.lines}`);
    // A job a changed path starts proves nothing when it's skipped, though its step reads a result.
    const ordinary = await judged("needs.changes.outputs.app == 'true'", how);
    assert.deepEqual(ordinary.closed, [], `${JSON.stringify(how)}\n${ordinary.lines}`);
    assert.deepEqual((await judged("failure() || github.run_attempt == 2", how)).closed, [], "a second try can start it");
  }
  assert.deepEqual((await judged(OUROBOROS_GATE, { change: (c) => { c.later.status = "in_progress"; c.later.conclusion = null; } })).closed, [], "the run that skipped it isn't done");
});

test("a culprit found later comments on its pull request and uses the issue of unknown cause, not a second one (#1086)", async () => {
  const c = nobodyCase();
  const issue = filedIssue((await nobodyTick(c)).opened[0]);
  const found = async (test) => {
    const { gh, red, g } = nobodyCase({ issues: [issue] });
    const failure = { key: `test/x.test.ts :: ${test}`, test, file: "test/x.test.ts", job: "tests", jobs: ["tests"] };
    await report("o/r", { pr: 12, sha: sha("u"), subject: "Unrelated (#12)", confirmed: true, failures: [{ failure, first: red, base: g, prs: 2, confirmed: true }] }, { run: red, minutes: 90, apply: true, a: gh, cache: {}, log() {}, src: src() });
    return writes(gh).filter((x) => x[0] === "post");
  };
  const posts = await found("x works");
  assert.deepEqual(posts.map((p) => p[1]), ["/repos/o/r/issues/12/comments"]);
  assert.match(posts[0][2].body, /Fixes #501/);
  // One it doesn't list still gets a report of its own.
  assert.ok((await found("another")).some((p) => p[1] === "/repos/o/r/issues"));
});

// ourostack/anyhoo#1768: an unproven pull request got a second issue for a failure #1766, filed by hand 36 minutes before, had.
test("a pull request that is only the likeliest cause isn't reported for a failure an issue filed by hand has", async () => {
  const red = { id: 9, name: "App", head_sha: sha("n"), html_url: "https://github.com/o/r/actions/runs/9", created_at: at(90) };
  const x = (job, over = {}) => ({ failure: { key: `job ${job} :: tests`, test: null, file: null, job, jobs: [job], step: "tests" }, first: red, failedIn: [9], prs: 5, runs: 1, unproven: "failed once", ...over });
  const mine = (over = {}) => ({ number: 66, title: "Main is red: going Home and back moves the page", body: `It turned main red in [this run](${red.html_url}).`, labels: [{ name: "fixes-main" }], state: "open", ...over });
  let reads = 0;
  const told = async ({ open = [], closed = [], failures = [x("Duo shard")], later = [], cache = null }) => {
    const posts = [];
    const a = {
      get: async (p) => (p.includes("state=closed") && reads++, /\/pulls\/7$/.test(p) ? { user: { login: "agents" }, labels: [] } : p.includes("state=open") ? open : p.includes("state=closed") ? closed : []),
      post: async (p, body) => (posts.push([p, body]), { number: 68, html_url: "https://github.com/o/r/issues/68" }),
    };
    await report("o/r", { pr: 7, sha: sha("7"), failures }, { run: red, minutes: 62, apply: true, a, cache, log() {}, src: { message: async () => "", later: async () => later } });
    return posts;
  };
  assert.equal((await told({})).length, 2, "nobody has it: an issue and a comment");
  assert.deepEqual(await told({ open: [mine()] }), []);
  assert.equal((await told({ open: [mine({ labels: [] })] })).length, 2, "not labelled as a red main's");
  assert.equal((await told({ open: [mine({ body: "https://github.com/o/r/actions/runs/8" })] })).length, 2, "another run's");
  assert.equal((await told({ open: [mine()], failures: [x("Duo shard", { unproven: undefined, confirmed: true })] })).length, 2, "a proven cause is news to that issue");
  // Closed by the fix, while the red run is still main's newest finished one; or by the merge that run judged.
  assert.deepEqual(await told({ closed: [mine({ state: "closed", closed_at: at(10) })] }), []);
  assert.equal((await told({ closed: [mine({ state: "closed", closed_at: at(89) })] })).length, 2, "the red run judged the fix");
  assert.deepEqual(await told({ closed: [mine({ state: "closed", closed_at: at(89) })], later: [{ subject: "Put the page back", body: "Fixes #66" }] }), [], "its fix landed after the red run's commit");
  const cache = {};
  await told({ closed: [mine({ state: "closed", closed_at: at(10) })], cache });
  reads = 0;
  assert.deepEqual(await told({ cache }), []);
  assert.equal(reads, 0, "nor read again the next tick");
  // Beside an issue of its own: a report of #7's other failure, or the workflow's issue of unknown cause.
  const report7 = { number: 60, title: "Main red: #7 broke main's ci", body: "- job `lint`: failed twice.\n\nReported by tools/red-main/auto-revert.mjs in ourostack/.github.", labels: [{ name: "fixes-main" }], state: "open" };
  assert.equal((await told({ open: [report7] })).length, 2, "added to it, and said on #7");
  assert.deepEqual(await told({ open: [report7, mine()] }), []);
  const unknown = { number: 61, title: "Main red: main's App keeps failing, cause unknown", body: `- job \`Duo shard\`: failed twice.\n\n${UNKNOWN_MARKER}`, labels: [{ name: "fixes-main" }], state: "open" };
  assert.deepEqual(await told({ open: [unknown, mine()] }), []);
  // One that names a job has that job's failure only.
  const two = await told({ open: [mine({ body: `The job "Duo shard" failed in ${red.html_url}.` })], failures: [x("Duo shard"), x("iPad shard")] });
  assert.equal(two.length, 2);
  assert.match(two[0][1].body, /iPad shard/);
  assert.doesNotMatch(two[0][1].body, /Duo shard/);
});

// Jobs' logs by id over a case's own.
const withLogs = (c, by) => {
  const { lines } = c.gh;
  c.gh.lines = (p) => {
    const id = Number(/jobs\/(\d+)\//.exec(p)[1]);
    return id in by ? (async function* () { yield* by[id]; })() : lines(p);
  };
  return c;
};
const withGet = (c, answer) => {
  const { get } = c.gh;
  c.gh.get = async (p) => answer(p, get) ?? get(p);
  return c;
};
const openNow = (c, ...issues) => withGet(c, (p) => (/\/issues\?state=open/.test(p) ? issues : null));
const verifyRun = (over = {}) => run({ event: "workflow_dispatch", head_branch: verifyBranch(sha("n")), head_sha: sha("n"), conclusion: "success", created_at: at(0.8), run_started_at: at(0.8), updated_at: at(0.7), ...over });

test("a red that failed again on something else, or on infrastructure, opens one issue (#1086)", async () => {
  const c = nobodyCase({ minutes: 90 });
  const other = await nobodyTick(withLogs(c, { [c.red.id * 100 + 1]: [...TAP("z works", "test/z.test.ts"), "ok 1 - x works"] }), { cfg: { startsRuns: false } });
  assert.equal(other.opened.length, 1, other.lines);
  assert.match(other.opened[0].body, /`x works`.*failed when its jobs were re-run, after something else failed/);
  const lost = ["##[error]connect ECONNRESET 10.0.0.1:443"];
  const infra = (tries, minutes) => {
    const i = nobodyCase({ tries, minutes });
    return nobodyTick(withLogs(i, { [i.red.id * 100 + 1]: lost, [i.red.id * 100 + 2]: lost }));
  };
  const twice = await infra(["failure", "failure"], 90);
  assert.equal(twice.opened.length, 1, twice.lines);
  assert.match(twice.opened[0].body, /- job `tests`, step "npm test": failed again when its jobs were re-run\. Nothing in it points at the code/);
  assert.deepEqual((await infra(["failure", "failure"], 5)).opened, []);
  assert.deepEqual((await infra(["failure"], 90)).opened, []);
});

test("a run that failed twice and passed its third try before a tick saw it opens one issue (#1086)", async () => {
  const cache = {};
  const c = nobodyCase({ tries: ["failure", "failure", "success"] });
  const { opened, lines } = await nobodyTick(c, { cache });
  assert.equal(opened.length, 1, lines);
  assert.match(opened[0].body, /It passed when it ran once more at the same commit/);
  assert.deepEqual((await nobodyTick(c, { cache })).opened, []);
  assert.deepEqual((await nobodyTick(openNow(nobodyCase({ tries: ["failure", "failure", "success"] }), filedIssue(opened[0])))).opened, []);
  assert.deepEqual((await nobodyTick(nobodyCase({ tries: ["failure", "success", "success"] }))).opened, []);
});

test("an issue of unknown cause stays open once any commit since has both failed and passed what it lists (#1086)", async () => {
  const issue = filedIssue((await nobodyTick(nobodyCase())).opened[0]);
  const record = (c) => ({ ...issue, body: issue.body.replace(/"id":\d+/, `"id":${c.red.id}`) });
  const plain = nobodyCase({ later: "success" });
  const closed = await nobodyTick(openNow(plain, record(plain)));
  assert.equal(closed.closed.length, 1, closed.lines);
  assert.match(closed.said[0][2].body, /has since run and passed: .*\/actions\/runs\//);

  // A verify run at the red commit passed it, or a cause check's did.
  for (const head_branch of [verifyBranch(sha("n")), causeBranch(sha("n"), 12, 1, "ci")]) {
    const v = verifyRun({ head_branch });
    const verified = nobodyCase({ later: "success", dispatched: [v] });
    const green = { id: v.id * 100, name: "tests", status: "completed", conclusion: "success", runner_id: 1, started_at: at(0.8), steps: [{ name: "npm test", conclusion: "success" }] };
    withLogs(withGet(verified, (p) => (p.includes(`/runs/${v.id}/`) ? { jobs: [green] } : null)), { [green.id]: ["ok 1 - x works"] });
    const one = await nobodyTick(openNow(verified, record(verified)));
    assert.deepEqual(one.closed, [], one.lines);
    assert.match(one.lines, /at a commit that also failed it/);
    assert.match(one.said[0][2].body, /both failed and passed at/);
    // Said once: the next green reads it there, though the runs that showed it are gone.
    const next = nobodyCase({ later: "success", comments: [{ body: one.said[0][2].body }] });
    const two = await nobodyTick(openNow(next, record(next)));
    assert.deepEqual([two.closed, two.said], [[], []], two.lines);
  }
});

test("a newer commit's first try holds the issue open only for the failure it lists, however many runs pass after it (#1086)", async () => {
  const tick = async (step, { job = true, clean = 0 } = {}) => {
    const c = nobodyCase({ later: "success" });
    c.later.run_attempt = 2;
    const id = c.later.id * 100 + 9;
    const first = { id, name: "tests", status: "completed", conclusion: "failure", runner_id: 1, started_at: at(0.45), steps: [{ name: step, conclusion: "failure" }] };
    const more = Array.from({ length: clean }, (_, k) => run({ conclusion: "success", head_sha: sha("w"), created_at: at(0.4 - k / 100), updated_at: at(0.05) }));
    withGet(c, async (p, get) => {
      if (p.includes(`/runs/${c.later.id}/attempts/1/jobs`)) return { jobs: [first] };
      const its = more.find((m) => p.includes(`/runs/${m.id}/`));
      if (its) return { jobs: [{ id: its.id * 100, name: "tests", status: "completed", conclusion: "success", runner_id: 1, started_at: at(0.1), steps: [{ name: "npm test", conclusion: "success" }] }] };
      const x = await get(p);
      return x?.workflow_runs && !p.includes("workflow_dispatch") ? { workflow_runs: [...more].reverse().concat(x.workflow_runs) } : x;
    });
    const logs = Object.fromEntries(more.map((m) => [m.id * 100, ["ok 1 - x works"]]));
    withLogs(c, { ...logs, [id]: job ? ["##[error]Process completed with exit code 1."] : TAP("x works", "test/x.test.ts") });
    const failure = job ? { key: "job tests :: npm test", test: null, file: null, job: "tests", jobs: ["tests"], step: "npm test" } : { key: "test/x.test.ts :: x works", test: "x works", file: "test/x.test.ts", job: "tests", jobs: ["tests"] };
    const made = fakeGitHub([], {});
    await unknownIssue("o/r", [{ failure, first: c.red, twice: "same", unnamed: "nobody" }], { run: c.red, apply: true, a: made, cache: {}, log() {} });
    const issue = filedIssue(writes(made)[0][2]);
    return nobodyTick(withGet(c, (p) => (/\/issues\?state=open/.test(p) ? [issue] : null)));
  };
  const other = await tick("Upload coverage");
  assert.equal(other.closed.length, 1, other.lines);
  assert.deepEqual((await tick("npm test")).closed, []);
  const long = await tick("npm test", { job: false, clean: 25 });
  assert.deepEqual(long.closed, [], long.lines);
  assert.match(long.lines, /at a commit that also failed it/);
});

test("a run that passed its third try opens nothing for what was reported, fixed or failed once (#1086)", async () => {
  const tries = ["failure", "failure", "success"];
  const told = async (title, bodyOf, labels, state) => {
    const c = nobodyCase({ tries });
    const issue = { number: 600, title, state, closed_at: state === "closed" ? at(0.1) : null, created_at: at(1), labels, body: bodyOf(c.red) };
    return nobodyTick(withGet(c, (p) => (!p.includes(`/issues?state=${state}`) ? null : /labels=/.test(p) && !labels.length ? [] : [issue])));
  };
  const reportOf = (red) => `Main's \`ci\` is red.\n\n- \`x works\` in \`test/x.test.ts\`, job \`tests\`: failed again. ${red.html_url}\n\n${REPORT_MARKER}`;
  const suspectOf = (red) => `Main's \`ci\` is red (${red.html_url}).\n\n- \`x works\` (test/x.test.ts): first failed in ${red.html_url}\n\n${SUSPECT_MARKER}`;
  const broke = "Main red: #12 broke main's ci";
  const suspect = "Main red: #12 is one suspect of several for main's ci";
  for (const [title, body, labels, state] of [[broke, reportOf, [{ name: "fixes-main" }], "closed"], [broke, reportOf, [], "closed"], [suspect, suspectOf, [], "closed"], [suspect, suspectOf, [], "open"]]) {
    const { opened, lines } = await told(title, body, labels, state);
    assert.deepEqual(opened, [], `${title} ${state}\n${lines}`);
  }
  assert.equal((await told(suspect, (red) => suspectOf(red).replaceAll("x works", "z works"), [], "closed")).opened.length, 1);

  const fixed = nobodyCase({ tries });
  const landed = await nobodyTick(fixed, { over: { later: async () => [{ sha: sha("w"), subject: "Fix x (#13)", body: `Fixes the red in ${fixed.red.html_url}` }] } });
  assert.deepEqual(landed.opened, [], landed.lines);
  const half = nobodyCase({ tries, extra: TAP("z works", "test/z.test.ts") });
  const rest = await nobodyTick(half, { over: { later: async () => [{ sha: sha("w"), subject: "Fix z works (#14)", body: half.red.html_url }] } });
  assert.equal(rest.opened.length, 1, rest.lines);
  assert.match(rest.opened[0].body, /- `x works`/);
  assert.doesNotMatch(rest.opened[0].body, /- `z works`/);

  const lost = ["##[error]connect ECONNRESET 10.0.0.1:443"];
  const beside = (t) => {
    const c = nobodyCase({ tries: t });
    return nobodyTick(withLogs(c, { [c.red.id * 100 + 1]: lost }));
  };
  assert.deepEqual((await beside(tries)).opened, []);
  assert.equal((await beside(["failure", "failure"])).opened.length, 1);
});

test("an issue this tool closed for an older commit's pass doesn't hold back a newer commit's red (#1086)", async () => {
  const issue = filedIssue((await nobodyTick(nobodyCase())).opened[0], { state: "closed", closed_at: at(0.2) });
  const passed = (at) => [{ body: `Everything listed here has since run and passed.\n\n<!-- red-main passed: ${JSON.stringify({ id: 1, head_sha: sha(at), run_number: 1, created_at: NOW })} -->` }];
  const tick = (comments) => nobodyTick(nobodyCase({ closedIssues: [issue], comments }));
  const newer = await tick(passed("u"));
  assert.equal(newer.opened.length, 1, newer.lines);
  assert.deepEqual((await tick(passed("w"))).opened, []);
  assert.deepEqual((await tick([])).opened, []);
});

test("only what names a red of unknown cause holds its issue back (#1086)", async () => {
  const failed = ["##[error]Process completed with exit code 1.", "something failed"];
  const fix = async (body) => {
    const c = nobodyCase({ open: [{ number: 71, title: "Fix the deploy", body, head: { ref: "lane/d", sha: sha("f") }, labels: [{ name: "fixes-main" }] }] });
    return nobodyTick(withLogs(c, { [c.red.id * 100 + 1]: failed, [c.red.id * 100 + 2]: failed }));
  };
  assert.equal((await fix("Repairs the deploy. All unit tests pass.")).opened.length, 1);
  assert.deepEqual((await fix("Repairs the `tests` job.")).opened, []);

  const beside = async (title, body) => {
    const c = nobodyCase({ extra: TAP("z works", "test/z.test.ts") });
    return nobodyTick(openNow(c, { number: 77, title, body: `${body} ${c.red.html_url}`, labels: [{ name: "fixes-main" }], created_at: at(1) }));
  };
  const { opened, lines } = await beside("`z works` is flaky", "Job tests,");
  assert.equal(opened.length, 1, lines);
  assert.match(opened[0].body, /- `x works`/);
  assert.doesNotMatch(opened[0].body, /- `z works`/);
  assert.deepEqual((await beside("The tests job is red", "See")).opened, []);
  const longer = nobodyCase({ extra: TAP("x works offline", "test/x.test.ts") });
  const its = await nobodyTick(openNow(longer, { number: 77, title: "`x works offline` is flaky", body: longer.red.html_url, labels: [{ name: "fixes-main" }], created_at: at(1) }));
  assert.equal(its.opened.length, 1, its.lines);
  assert.match(its.opened[0].body, /- `x works` in/);
  assert.doesNotMatch(its.opened[0].body, /- `x works offline`/);
  // The longer name isn't one of this run's failures.
  const only = async (title) => {
    const c = nobodyCase();
    return (await nobodyTick(openNow(c, { number: 77, title, body: c.red.html_url, labels: [{ name: "fixes-main" }], created_at: at(1) }))).opened.length;
  };
  assert.equal(await only("`x works offline` is flaky"), 1);
  assert.equal(await only("`suite > x works` is flaky"), 0);
});

test("a culprit found for part of an issue of unknown cause adds the rest to it (#1086)", async () => {
  const issue = filedIssue((await nobodyTick(nobodyCase())).opened[0]);
  const { gh, red, g } = nobodyCase({ issues: [issue] });
  const failures = ["x", "z"].map((n) => ({ failure: { key: `test/${n}.test.ts :: ${n} works`, test: `${n} works`, file: `test/${n}.test.ts`, job: "tests", jobs: ["tests"] }, first: red, base: g, prs: 2, confirmed: true }));
  await report("o/r", { pr: 12, sha: sha("u"), subject: "Unrelated (#12)", confirmed: true, failures }, { run: red, minutes: 90, apply: true, a: gh, cache: {}, log() {}, src: src() });
  const posts = writes(gh).filter((x) => x[0] === "post");
  assert.deepEqual(posts.map((p) => p[1]), ["/repos/o/r/issues/501/comments", "/repos/o/r/issues/12/comments"]);
  assert.match(posts[0][2].body, /`z works`/);
  assert.doesNotMatch(posts[0][2].body, /`x works`/);
  // Recorded, so its issue isn't closed while only `x works` passes.
  assert.match(posts[0][2].body, /red-main failures: .*z works/);
});

test("a failed-again red whose culprit's cause check can never start opens one issue (#1086)", async () => {
  const g = run({ conclusion: "success", head_sha: sha("g"), created_at: at(900), updated_at: at(890) });
  const b = run({ head_sha: sha("b"), created_at: at(800), updated_at: at(790) });
  const n = run({ head_sha: sha("n"), run_attempt: 2, created_at: at(700), updated_at: at(600) });
  const red = TAP("x works", "test/x.test.ts");
  const gh = fakeGitHub([n, b, g], { [b.id]: red, [n.id]: red }, { dispatched: [verifyRun({ created_at: at(500), updated_at: at(490) })], head: sha("n") });
  const cache = {};
  const tick = () => nobodyTick({ gh }, { cfg: { startsRuns: false }, cache, over: { commits: src().commits } });
  const { opened, lines } = await tick();
  assert.equal(opened.length, 1, lines);
  assert.equal(opened[0].title, unknownTitle("ci"));
  assert.match(opened[0].body, /only the likeliest cause, and no run could be started to check it/);
  assert.deepEqual((await tick()).opened, []);
});

test("a flake left out of a culprit's report that failed again goes to the issue of unknown cause (#1086)", async () => {
  const c = nobodyCase({ minutes: 90, extra: TAP("w works", "test/x.test.ts") });
  const both = ["ok 1 - x works", "ok 7 - w works"];
  const x = [...TAP("x works", "test/x.test.ts"), "ok 7 - w works"];
  const went = { created_at: at(80), run_started_at: at(80), updated_at: at(70) };
  // Its verify run, then its cause check: the parent passes both tests, #12 fails one.
  const ran = [[verifyRun({ ...went, conclusion: "failure" }), x], ...[["g", "success", both], ["u", "failure", x]].map(([at, conclusion, log]) => [verifyRun({ ...went, conclusion, head_sha: sha(at), head_branch: causeBranch(sha(at), 12, 1, "ci") }), log])];
  const jobOf = (r) => ({ id: r.id * 100, name: "tests", status: "completed", conclusion: r.conclusion, runner_id: 1, started_at: at(79), steps: [{ name: "npm test", conclusion: r.conclusion }] });
  withGet(c, (p) => {
    if (p.includes("event=workflow_dispatch")) return { total_count: ran.length, workflow_runs: ran.map(([r]) => r) };
    const its = ran.find(([r]) => p.includes(`/runs/${r.id}/`));
    return its && { jobs: [jobOf(its[0])] };
  });
  withLogs(c, { [c.g.id * 100]: both, ...Object.fromEntries(ran.map(([r, log]) => [r.id * 100, log])) });
  const { opened, lines } = await nobodyTick(c, { cfg: { causeRuns: 1 }, over: { commits: async () => [{ ...NOBODY[1], files: ["src/y.ts"] }, NOBODY[0]] } });
  const mine = opened.find((o) => o.title === unknownTitle("ci"));
  const its = opened.find((o) => o !== mine);
  assert.equal(opened.length, 2, lines);
  assert.match(its.body, /x works/);
  assert.doesNotMatch(its.body, /w works/);
  assert.match(mine.body, /- `w works`/);
  assert.doesNotMatch(mine.body, /- `x works`/);
});

test("a red of unknown cause that only two commits' runs confirm waits its hour, and a listed flake opens nothing (#1086)", async () => {
  const two = (minutes, cfg = {}) => {
    const g = run({ conclusion: "success", head_sha: sha("g"), created_at: at(300), updated_at: at(290) });
    const b = run({ head_sha: sha("u"), created_at: at(minutes + 10), updated_at: at(minutes) });
    const n = run({ head_sha: sha("n"), created_at: at(4), updated_at: at(1) });
    const red = TAP("x works", "test/x.test.ts");
    const gh = fakeGitHub([n, b, g], { [b.id]: red, [n.id]: red }, { head: sha("n") });
    const read = async (_, p) => (p === "docs/flakes.md" ? "## Open known flakes\n- `test/x.test.ts`: the runner stalls (#40)\n" : SRC[p] ?? null);
    return nobodyTick({ gh }, { cfg: { rerun: false, ...cfg }, over: { read } });
  };
  const old = await two(90);
  assert.equal(old.opened.filter((o) => o.title === unknownTitle("ci")).length, 1, old.lines);
  assert.deepEqual((await two(30)).opened, []);
  assert.deepEqual((await two(90, { knownFlakes: "docs/flakes.md" })).opened, []);
});

test("an issue closed before this red's run began doesn't hold it back (#1086)", async () => {
  const issue = filedIssue((await nobodyTick(nobodyCase())).opened[0], { state: "closed", closed_at: at(200) });
  const { opened, lines } = await nobodyTick(nobodyCase({ closedIssues: [issue] }));
  assert.equal(opened.length, 1, lines);
});

test("two filings in one tick use one issue, though GitHub's list doesn't have it yet (#1086)", async () => {
  const { gh, red } = nobodyCase();
  gh.post = async (p, b) => (gh.calls.push(["post", p, b]), { number: 501 });
  const lists = new Map();
  for (const n of ["x", "z"]) await unknownIssue("o/r", [{ failure: { key: n, test: `${n} works`, file: `test/${n}.test.ts`, job: "tests" }, first: red, twice: "same", unnamed: "nobody" }], { run: red, apply: true, a: gh, lists, cache: {}, log() {} });
  assert.deepEqual(writes(gh).map((w) => w[1]), ["/repos/o/r/issues", "/repos/o/r/issues/501/comments"]);
});

test("a later commit that changed only other tests in the file settles nothing (#1086)", async () => {
  const swift = (own, others = "", helper = "") => `final class AppUITests: XCTestCase {
    private func see(_ s: String) { ${helper} }

    /// The first.
    func testFirst() {
        launch()
    }
${others}
    /// Asks and is answered.
    func testAnswers() async throws {
        launch(
            [
        "-looked"
            ])
        ${own}
    }
}
`;
  const added = `
    /// Another.
    func testAnother() {
        launch(adding: true)
    }
`;
  const js = (own, others = "", helper = "") => `import test from "node:test";
const h = () => { ${helper} };
test("x works", async () => {
  ${own}
});
${others}`;
  const py = (own, others = "") => `class T(TestCase):
    def test_one(
        self,
    ):
        ${others}
        return 1

    def test_x(self):
        ${own}
`;
  const more = 'test("x works offline", () => {\n  h();\n});\ntest("z", () => 1);\n';
  const named = { file: "t", roots: ["t"], test: "x works" };
  // The line of `ok()`, the one that failed.
  const line = (text) => text.split("\n").findIndex((l) => l.includes("ok()")) + 1;
  const spot = { file: null, test: null, roots: ["t"], spots: [`t:${line(swift("ok()"))}`] };
  for (const [what, f, before, after, settles] of [
    ["another Swift test added", spot, swift("ok()"), swift("ok()", added), false],
    ["the failing Swift test", spot, swift("ok()"), swift("fixed()"), true],
    ["a helper in the Swift file", spot, swift("ok()"), swift("ok()", added, "wait()"), true],
    ["a failure at a helper's line", { ...spot, spots: ["t:2"] }, swift("ok()"), swift("ok()", added), true],
    ["a one-line test's neighbour", { ...named, test: "z" }, js("ok()", more), js("ok()", `${more}test("w", () => 2);\n`), false],
    ["another test added", named, js("ok()"), js("ok()", more), false],
    ["another test with its attributes on lines of their own", spot, swift("ok()"), swift("ok()", `    @MainActor
    @Test("another")
    func another() {
        launch()
    }
`), false],
    ["a helper named like a test", spot, swift("ok()", "    func testApp() -> App { one }", "testApp()"), swift("ok()", "    func testApp() -> App { two }", "testApp()"), true],
    ["a JS helper named like a test", named, js("ok()", "function testServer() {\n  return 1;\n}"), js("ok()", "function testServer() {\n  return 2;\n}"), true],
    ["a test whose name a placeholder fills", { ...named, test: "x works twice" }, js("ok()", "test(`x works ${n}`, () => 1);"), js("ok()", "test(`x works ${n}`, () => 2);"), true],
    ["a file that failed whole", { ...named, test: "/w/test/x works" }, js("ok()"), js("ok()", more), true],
    ["what looks like a comment in the failing test", named, js("ok(`\n# one\n`)"), js("ok(`\n# two\n`)"), true],
    ["what looks like a test in the failing test", named, js('ok(`\n    test("in", () => 1)`)'), js('ok(`\n    test("in", () => 2)`)'), true],
    ["the failing test", named, js("ok()"), js("fixed()", more), true],
    ["a helper", named, js("ok()"), js("ok()", more, "wait()"), true],
    ["a test the file doesn't declare", { ...named, test: "made by a loop" }, js("ok()"), js("ok()", more), true],
    ["another Python test", { ...named, test: "test_x" }, py("ok()"), py("ok()", "wait()"), false],
    ["the failing Python test", { ...named, test: "test_x" }, py("ok()"), py("fixed()"), true],
  ]) {
    const changedLater = [{ sha: sha("w"), parent: sha("n"), pr: 14, files: ["t"] }];
    const spared = await otherTestsOnly({ read: async (at) => (at === sha("w") ? after : before) }, f, changedLater, sha("n"));
    assert.equal(Boolean(settledBy(f, { changedLater, spared })), settles, what);
  }
});

test("a later commit that added tests in a new group or a table settles nothing (#1119)", async () => {
  const js = (own, rest = "", before = "") => `import { describe, test } from "node:test";
describe("shared", () => {
  beforeEach(() => {
    ${before}
  });
  test("x works", () => {
    ${own}
  });
});
${rest}`;
  const group = 'describe("offline", () => {\n  beforeEach(() => {\n    cut();\n  });\n  test("y works", () => {\n    ok();\n  });\n});\n';
  const table = (row = "[1, 2]") => `test.each([\n  ${row},\n  [3, 4],\n])("adds %i to %i", (a, b) => {\n  ok();\n});\n`;
  const tagged = 'test.each`\n  a | b\n  ${1} | ${2}\n`("adds $a to $b", ({ a, b }) => {\n  ok();\n});\n';
  const py = (own, rest = "", setup = "pass") => `class Base(TestCase):
    def setUp(self):
        ${setup}

class T(Base):
    def test_x(self):
        ${own}
${rest}`;
  const pyGroup = () => `
@skipIf(windows, "no")
class Others(TestCase):
    def setUp(self):
        self.a = 1

    def test_y(self):
        one()
`;
  const swift = (own, rest = "") => `struct Shared {
    @Test func x() {
        ${own}
    }
}
${rest}`;
  const suite = "\n@Suite(\"Others\")\nstruct Others {\n    let a = 1\n\n    @Test(arguments: [\n        1,\n        2,\n    ])\n    func y(n: Int) {\n        look()\n    }\n}\n";
  const inherits = (n) => `\nclass Disk(T):\n    def setUp(self):\n        self.v = ${n}\n\n    def test_y(self):\n        ok()\n`;
  const named = (own, rest) => swift(own, rest).replace("@Test func x", '@Test("Looks right")\n    func x');
  const oneLine = (n) => `struct Feel {\n    @Test func x() { check(size()) }\n    func size() -> Int {\n        ${n}\n    }\n}\n`;
  const actor = (n) => `@MainActor func size() -> Int {\n    ${n}\n}\n@Test func y() {\n    ok()\n}\n`;
  const x = { file: "t", roots: ["t"], test: "x works" };
  const px = { ...x, test: "test_x" };
  const sx = { file: null, test: null, roots: ["t"], spots: ["t:3"] };
  for (const [what, f, before, after, settles] of [
    ["a new describe block", x, js("ok()"), js("ok()", group), false],
    ["a describe block gone, whose setup may have broken the failing test", x, js("ok()", group), js("ok()"), true],
    ["the setup of a describe block that was there", x, js("ok()", group), js("ok()", group.replace("cut()", "mend()")), true],
    ["only a test in a describe block that was there", x, js("ok()", group), js("ok()", group.replace("ok()", "fine()")), false],
    ["the failing test, beside a new describe block", x, js("ok()"), js("fixed()", group), true],
    ["the failing test's own group's setup", x, js("ok()"), js("ok()", group, "wait()"), true],
    ["a new table", x, js("ok()"), js("ok()", table()), false],
    ["a new tagged table", x, js("ok()"), js("ok()", tagged), false],
    ["the failing test, beside a new table", x, js("ok()"), js("fixed()", table()), true],
    ["the table the failing test is a row of", { ...x, test: "adds 1 to 2" }, js("ok()", table()), js("ok()", table("[1, 3]")), true],
    ["a test beside the table the failing test is a row of", { ...x, test: "adds 1 to 2" }, js("ok()", table()), js("ok()", table() + group), false],
    ["a table whose title could be the failing test's", x, js("ok()", table().replace("adds %i to %i", "%s works")), js("ok()", table("[5, 6]").replace("adds %i to %i", "%s works")), true],
    ["a table whose title numbers its rows, beside another that fits the name", { ...x, test: "case 0 works" }, js("ok()", table().replace("adds %i to %i", "case %# works") + table().replace("adds %i to %i", "%s works")), js("ok()", table("[1, 3]").replace("adds %i to %i", "case %# works") + table().replace("adds %i to %i", "%s works")), true],
    ["a table whose title has a percent sign, beside another that fits the name", { ...x, test: "50% full" }, js("ok()", table().replace("adds %i to %i", "%i%% full") + table().replace("adds %i to %i", "%s full")), js("ok()", table("[1, 3]").replace("adds %i to %i", "%i%% full") + table().replace("adds %i to %i", "%s full")), true],
    ["a table of nothing but placeholders, when a test elsewhere has the failing name too", x, js("ok()", table().replace("adds %i to %i", "%s") + group), js("ok()", table("[5, 6]").replace("adds %i to %i", "%s") + group), true],
    ["the failing test, when its name comes with its group's and a table's title fits that", { ...x, test: "disk > y works" }, js("ok()", table().replace("adds %i to %i", "%s works") + group), js("ok()", table().replace("adds %i to %i", "%s works") + group.replace("ok()", "fine()")), true],
    ["a new table of nothing but placeholders", x, js("ok()"), js("ok()", table().replace("adds %i to %i", "%s")), false],
    ["the failing table, when its name comes with its group's and a looser title fits that", { ...x, test: "math > adds 1 to 2" }, js("ok()", table() + table().replace("adds %i to %i", "%s to %s")), js("ok()", table("[1, 3]") + table().replace("adds %i to %i", "%s to %s")), true],
    ["another test, when only a table of nothing but placeholders fits the name", { ...x, test: "disk > y works" }, js("ok()", table().replace("adds %i to %i", "%s") + group), js("ok()", table().replace("adds %i to %i", "%s") + group.replace("ok()", "fine()")), true],
    ["any test, when the whole file failed", { ...x, test: "t" }, js("ok()"), js("ok()", group), true],
    ["a new Python class", px, py("ok()"), py("ok()", pyGroup()), false],
    ["the failing Python test, beside a new class", px, py("ok()"), py("fixed()", pyGroup()), true],
    ["the class the failing one extends", px, py("ok()"), py("ok()", pyGroup(), "wait()"), true],
    ["a class with tests that the file uses elsewhere", px, py("ok()", `${pyGroup()}\nHELP = Others\n`), py("ok()", `${pyGroup().replace("self.a = 1", "self.a = 2")}\nHELP = Others\n`), true],
    ["the setup of a class that inherits the failing test", px, py("ok()", inherits(2)), py("ok()", inherits(1)), true],
    ["a new class with a test named as one that was there", px, py("ok()", "\n    def test_y(self):\n        ok()\n"), py("ok()", `\n    def test_y(self):\n        ok()\n${pyGroup()}`), false],
    ["a class with no tests", px, py("ok()"), py("ok()", "\nclass Fake:\n    def get(self):\n        return 1\n"), true],
    ["a new Swift suite with a table", sx, swift("ok()"), swift("ok()", suite), false],
    ["a new Swift suite on one line with its attribute", sx, swift("ok()"), swift("ok()", suite.replace('("Others")\nstruct', "(.serialized, .tags(.a)) enum")), false],
    ["a new Swift suite, when the failure is at the failing test's attribute", { ...sx, spots: ["t:2"] }, named("ok()"), named("ok()", suite), false],
    ["the helper below the failing Swift test", sx, swift("ok()\n    }\n    func size() -> Int {\n        2"), swift("ok()\n    }\n    func size() -> Int {\n        1"), true],
    ["the helper below a failing Swift test on one line", { ...sx, spots: ["t:2"] }, oneLine(2), oneLine(1), true],
    ["a helper with an attribute above another Swift test", sx, swift("size()", actor(2)), swift("size()", actor(1)), true],
    ["the failing Swift test, beside a new suite", sx, swift("ok()"), swift("fixed()", suite), true],
  ]) {
    const changedLater = [{ sha: sha("w"), parent: sha("n"), pr: 14, files: ["t"] }];
    const spared = await otherTestsOnly({ read: async (at) => (at === sha("w") ? after : before) }, f, changedLater, sha("n"));
    assert.equal(Boolean(settledBy(f, { changedLater, spared })), settles, what);
  }
});

test("a Python traceback and Swift Testing's bare file name say where a test failed (#1119)", async () => {
  const PY = "tests/test_a.py", SW = "app/Tests/FeelTests.swift";
  const files = new Set([PY, SW, "tests/help.py", ".github/workflows/app.yml"]);
  const YML = "name: App\non: [push]\njobs:\n  app:\n    runs-on: macos-latest\n    steps:\n      - name: Test\n        run: python3 tests/test_a.py\n";
  const failed = async (log, path = null) => {
    const r = run({ path: ".github/workflows/app.yml" });
    const j = { id: 9, name: "app", status: "completed", conclusion: "failure", runner_id: 1, steps: [{ name: "Test", conclusion: "failure" }] };
    const lines = [...log, "##[error]Process completed with exit code 1."].map((l) => `2026-12-30T01:00:00.0000000Z ${l}`);
    const gh = fakeGitHub([r], { [r.id]: lines, "job:9": lines });
    const get = gh.get;
    if (path) gh.get = async (p) => (/\/annotations/.test(p) ? [{ annotation_level: "failure", path, message: "Expectation failed" }] : get(p));
    return (await runFailures("o/r", { ...r, jobs: [j] }, { a: gh, files, read: async (p) => (p === ".github/workflows/app.yml" ? YML : null) })).failures[0];
  };
  const frame = (file, line, fn) => `  File "/home/runner/work/r/r/${file}", line ${line}, in ${fn}`;
  const block = (test, frames, head = "FAIL") => ["=".repeat(70), `${head}: ${test} (tests.test_a.T.${test})`, "-".repeat(70), ...(frames.length ? ["Traceback (most recent call last):", ...frames, "    ok()", "ValueError: no", ""] : [])];
  const end = ["-".repeat(70), "Ran 3 tests in 0.1s", "", "FAILED (failures=1)"];
  const text = `import unittest

class T(unittest.TestCase):
    def check(self):
        ok()

    def test_x(self):
        self.check()

    def test_y(self):
        ok()
`;
  const settles = async (f, file, before, after) => {
    const changedLater = [{ sha: sha("w"), parent: sha("n"), pr: 14, files: [file] }];
    return Boolean(settledBy(f, { changedLater, spared: await otherTestsOnly({ read: async (at, p) => (p !== file ? null : at === sha("w") ? after : before) }, f, changedLater, sha("n")) }));
  };
  const later = `${text}\n    def test_z(self):\n        ok()\n`;
  const x = await failed([...block("test_x", [frame(PY, 8, "test_x"), frame(PY, 5, "check")]), ...end]);
  assert.deepEqual(x.spots, [`${PY}:8`], JSON.stringify(x));
  assert.equal(await settles(x, PY, text, later), false, "only another test");
  assert.equal(await settles(x, PY, text, text.replace("self.check()", "fixed()")), true, "the failing test");
  assert.equal(await settles(x, PY, text, text.replace("ok()", "wait()")), true, "the helper it calls");
  const handled = await failed(["Traceback (most recent call last):", frame(PY, 11, "test_y"), "ValueError: handled", "Something else failed"]);
  assert.equal(await settles(handled, PY, text, later), true, "a traceback under no failed test may be one the code handled");
  const setUp = await failed([...block("test_x", [frame(PY, 5, "setUp")], "ERROR"), ...end]);
  assert.equal(await settles(setUp, PY, text, later), true, "a failure outside its test");
  const unplaced = await failed([...block("test_x", [frame(PY, 8, "test_x")]), ...block("test_y", [], "UNEXPECTED SUCCESS"), ...end]);
  assert.equal(await settles(unplaced, PY, text, text.replace(/ok\(\)\n$/, "fixed()\n")), true, "a listed test with no line of its own");

  const inherited = await failed([...block("test_x", [frame("tests/help.py", 3, "test_x")]), ...end]);
  assert.equal(await settles(inherited, PY, text, text.replace("self.check()", "fixed()")), true, "the file the step runs, when the test it inherits is in another");
  const allowed = await failed(["##[group]Run python3 tests/test_a.py", ...block("test_x", [frame(PY, 8, "test_x")]), ...end, "##[error]Process completed with exit code 1.", "##[group]Run python3 tests/test_a.py --all", "Budget exceeded: failed"]);
  assert.equal(await settles(allowed, PY, text, later), true, "a failed test in a step before the one that failed");

  const swift = "struct Feel {\n    @Test func looks() {\n        ok()\n    }\n}\n";
  const s = await failed(["✘ Test looks() recorded an issue at FeelTests.swift:3:9: Expectation failed: (text withheld)"], SW);
  assert.deepEqual(s.spots, [`${SW}:3`], JSON.stringify(s));
  assert.ok(s.roots.includes(SW), JSON.stringify(s));
  assert.equal(await settles(s, SW, swift, swift.replace(/}\n$/, "\n    @Test func moves() {\n        ok()\n    }\n}\n")), false, "only another Swift test");
  assert.equal(await settles(s, SW, swift, swift.replace("ok()", "fixed()")), true, "the failing Swift test");
  const known = "✘ Test looks() recorded a known issue at FeelTests.swift:3:9: Expectation failed: 1 == 2";
  assert.equal((await failed([known, "error: Exited with unexpected signal code 5"], SW)).spots, undefined, "a known issue isn't the failure");
  assert.equal((await failed([known.replace("a known", "an"), "FeelTests/FeelTests.swift:9: Fatal error: Unexpectedly found nil"], SW)).spots, undefined, "a crash whose file isn't found may be the failure");
});

test("a red is reported when a later commit only added tests beside the one that failed (#1086)", async () => {
  const text = 'test("x works", () => {\n  ok();\n});\n';
  const w = { sha: sha("w"), parent: sha("n"), subject: "Add a test (#14)", pr: 14, files: ["test/x.test.ts"] };
  const tick = (after) => {
    const broke = NOBODY.map((c) => (c.pr === 13 ? { ...c, files: ["test/x.test.ts"] } : c));
    return nobodyTick(nobodyCase({ minutes: 90 }), { over: {
      commits: async (base) => (base === sha("n") ? [w] : broke),
      later: async () => [{ ...w, body: "" }],
      read: async (at, p) => (p !== "test/x.test.ts" ? SRC[p] ?? null : at === w.sha ? after : text),
    } });
  };
  const only = await tick(`${text}test("y works", () => {\n  ok();\n});\n`);
  assert.match(only.lines, /culprit #13 .*: report pending: not yet reproduced/);
  const fixed = await tick(text.replace("ok()", "fixed()"));
  assert.deepEqual(fixed.opened, [], fixed.lines);
  assert.match(fixed.lines, /#14 \(.*changed test\/x\.test\.ts on main since/);
});

test("a failure that says where it failed isn't settled by a change to what its step runs (#1086)", async () => {
  const YML = "name: App\non: [push]\njobs:\n  app:\n    runs-on: macos-latest\n    steps:\n      - name: Test the app\n        run: python3 scripts/page.py & xcodebuild test\n";
  const files = new Set([HS_TEST, "scripts/page.py", ".github/workflows/app.yml"]);
  const failed = async (log) => {
    const r = run({ path: ".github/workflows/app.yml" });
    const j = { id: 9, name: "app", status: "completed", conclusion: "failure", runner_id: 1, steps: [{ name: "Test the app", conclusion: "failure" }] };
    return (await runFailures("o/r", { ...r, jobs: [j] }, { a: fakeGitHub([r], { [r.id]: log, "job:9": log }), files, read: async (p) => (p === ".github/workflows/app.yml" ? YML : null) })).failures[0];
  };
  const text = `${"\n".repeat(170)}    func testEveryScreen() {\n${"        look()\n".repeat(9)}    }\n`;
  const settles = async (f, file, blamed = [], red = text) => {
    const changedLater = [{ sha: sha("w"), parent: sha("n"), pr: 14, files: [file] }];
    const read = async (at, p) => (p !== HS_TEST ? `${at}` : at === sha("w") ? red.replace("look()", "wait()") : red);
    return Boolean(settledBy(f, { changedLater, spared: await otherTestsOnly({ read }, f, changedLater, sha("n"), blamed) }));
  };
  const said = await failed(HS_LOG);
  assert.deepEqual(said.spots, [`${HS_TEST}:175`], JSON.stringify(said));
  assert.ok(said.roots.includes("scripts/page.py"), JSON.stringify(said));
  assert.deepEqual([await settles(said, "scripts/page.py"), await settles(said, HS_TEST)], [false, true]);
  assert.equal(await settles(said, "scripts/page.py", ["scripts/page.py"]), true, "the culprit broke that script");
  assert.equal(await settles(said, "scripts/page.py", [], "banned word\n".repeat(200)), true, "the line is in no test, as when a script checks a file");
  assert.equal(await settles(await failed(HS_LOG.slice(1)), "scripts/page.py"), true, "nothing says where it failed");
});
