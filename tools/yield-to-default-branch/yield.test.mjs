import { test } from "node:test";
import { readFileSync } from "node:fs";
import assert from "node:assert/strict";
import { RELEASES, rateLeft, releaseWaiting, repoList, run, runnerFamily, waitingOn } from "./yield.mjs";

const NOW = Date.parse("2026-11-22T20:00:00Z");
const old = "2026-11-22T19:50:00Z";
const fake = (tree) => (path) => {
  if (!(path in tree)) throw new Error(`HTTP 404 ${path}`);
  return tree[path];
};
const base = (repo, runs = [], jobs = {}) => ({
  [`repos/${repo}`]: { default_branch: "main" },
  ...Object.fromEntries(
    ["queued", "in_progress"].flatMap((status) =>
      [["merge_group", "event=merge_group"], ["release", "event=release"], ["push", "event=push&branch=main"]].map(([event, filter]) => [
        `repos/${repo}/actions/runs?status=${status}&${filter}&per_page=100`,
        { workflow_runs: runs.filter((r) => (status === "queued") === (r.status === "queued") && r.event === event && (event !== "push" || r.head_branch === "main")) },
      ]),
    ),
  ),
  ...Object.fromEntries(Object.entries(jobs).map(([id, j]) => [`repos/${repo}/actions/runs/${id}/jobs?filter=latest&per_page=100&page=1`, { jobs: j }])),
});
const mainRun = [{ id: 1, status: "in_progress", event: "push", head_branch: "main" }];
const queuedJob = { 1: [{ name: "build", status: "queued", created_at: old }] };

test("repoList puts the PR's own repository first and dedupes", () => {
  assert.deepEqual(repoList("o/a", "o", ["b", "o/a", "x/c"]), ["o/a", "o/b", "x/c"]);
});

test("a main push with a job queued without a runner makes the pull request wait", () => {
  const w = waitingOn({ repos: ["o/b"], call: fake(base("o/b", mainRun, queuedJob)), now: NOW });
  assert.equal(w.length, 1);
  assert.equal(w[0].job, "build");
});

test("no queued default-branch job, a pull request run, a branch push and a fresh job all let it go", () => {
  const runs = [
    ...mainRun,
    { id: 2, status: "queued", event: "pull_request", head_branch: "feat" },
    { id: 3, status: "queued", event: "push", head_branch: "feat" },
  ];
  // a pull request run or a branch push is never read: the fake tree has no jobs for them
  const jobs = {
    1: [{ name: "a", status: "in_progress", created_at: old }, { name: "fresh", status: "queued", created_at: "2026-11-22T19:59:50Z" }],
    2: [{ name: "b", status: "queued", created_at: old }],
    3: [{ name: "c", status: "queued", created_at: old }],
  };
  assert.deepEqual(waitingOn({ repos: ["o/b"], call: fake(base("o/b", runs, jobs)), now: NOW }), []);
});

test("merge_group and release runs count", () => {
  const runs = [
    { id: 1, status: "queued", event: "merge_group", head_branch: "gh-readonly-queue/main/pr-1" },
    { id: 2, status: "in_progress", event: "release", head_branch: "v1" },
  ];
  const jobs = { 1: [{ name: "q", status: "queued", created_at: old }], 2: [{ name: "r", status: "queued", created_at: old }] };
  assert.equal(waitingOn({ repos: ["o/b"], call: fake(base("o/b", runs, { 1: jobs[1] })), now: NOW }).length, 1);
  assert.equal(waitingOn({ repos: ["o/b"], call: fake(base("o/b", runs.slice(1), { 2: jobs[2] })), now: NOW }).length, 1);
});

test("run waits, then goes when the queue clears", async () => {
  let t = NOW;
  let jobCalls = 0;
  const tree = fake(base("o/own", mainRun, queuedJob));
  const call = (p) => {
    if (p.includes("/jobs")) return { jobs: [{ name: "build", status: ++jobCalls <= 2 ? "queued" : "in_progress", created_at: old }] };
    return tree(p);
  };
  const logs = [];
  const r = await run({ repo: "o/own", repos: [], call, sleep: async (ms) => (t += ms), clock: () => t, log: (m) => logs.push(m) });
  assert.equal(r.outcome, "clear");
  assert.equal(r.polls, 2);
  assert.match(logs[0], /own run 1 "build"/);
});

test("the PR's own repository's main counts even when it is not in the list", async () => {
  const tree = fake(base("o/own", mainRun, queuedJob));
  const call = (p) => (p.includes("elsewhere") ? (p.endsWith("elsewhere") ? { default_branch: "main" } : { workflow_runs: [] }) : tree(p));
  const r = await run({ repo: "o/own", repos: ["elsewhere"], call, capMs: 30_000, sleep: async () => {}, clock: () => NOW, log() {} });
  assert.equal(r.outcome, "cap");
});

test("the cap proceeds", async () => {
  let t = NOW;
  const r = await run({ repo: "o/own", repos: [], call: fake(base("o/own", mainRun, queuedJob)), capMs: 5 * 60_000, sleep: async (ms) => (t += ms), clock: () => t, log() {} });
  assert.equal(r.outcome, "cap");
  assert.ok(r.waitedMs >= 4 * 60_000 && r.waitedMs <= 5 * 60_000);
});

test("any API error, 403 or 429 proceeds at once", async () => {
  for (const msg of ["HTTP 403", "HTTP 429", "HTTP 500"]) {
    let slept = 0;
    const r = await run({ repo: "o/own", repos: [], call: () => { throw new Error(msg); }, sleep: async () => slept++, log() {} });
    assert.equal(r.outcome, "api-error");
    assert.equal(slept, 0);
  }
});

test("a queued macOS or Windows main job does not make an ubuntu caller wait, and its own pool does", () => {
  const jobs = (labels) => ({ 1: [{ name: "build", status: "queued", created_at: old, labels }] });
  const w = (labels, runner) => waitingOn({ repos: ["o/b"], call: fake(base("o/b", mainRun, jobs(labels))), now: NOW, runner });
  assert.deepEqual(w(["macos-14"]), []);
  assert.deepEqual(w(["windows-latest"]), []);
  assert.equal(w(["ubuntu-24.04"]).length, 1);
  assert.equal(w(["macos-14"], "macos-latest").length, 1);
  assert.equal(runnerFamily("ubuntu-latest"), "linux");
});

test("a merge group's queued jobs on page 3 of 260 still make the pull request wait", () => {
  const page = (n) => Array.from({ length: n === 3 ? 60 : 100 }, (_, i) => ({ name: `job ${n}-${i}`, status: n === 3 ? "queued" : "completed", created_at: old }));
  const tree = {
    ...base("o/b", [{ id: 9, status: "in_progress", event: "merge_group", head_branch: "gh-readonly-queue/main/pr-1" }]),
    ...Object.fromEntries([1, 2, 3].map((n) => [`repos/o/b/actions/runs/9/jobs?filter=latest&per_page=100&page=${n}`, { total_count: 260, jobs: page(n) }])),
  };
  const seen = [];
  const call = (p) => (seen.push(p), fake(tree)(p));
  assert.equal(waitingOn({ repos: ["o/b"], call, now: NOW }).length, 1);
  assert.ok(seen.length < 10, `${seen.length} requests for one poll`);
  assert.ok(!seen.some((p) => p.includes("event=release") || p.includes("event=push")), "a merge group that says wait spares the other listings");
});

test("many pull request runs cannot hide a merge group: runs are read per event", () => {
  const seen = [];
  waitingOn({ repos: ["o/b"], call: (p) => (seen.push(p), p.endsWith("/o/b") || p === "repos/o/b" ? { default_branch: "main" } : { workflow_runs: [] }), now: NOW });
  assert.ok(seen.some((p) => p.includes("status=queued&event=merge_group")));
  assert.ok(!seen.some((p) => p.includes("event=pull_request")));
});

test("past the cap a merge-group job queued over 10 minutes keeps holding, up to the hard cap", async () => {
  let t = NOW;
  const runs = [{ id: 1, status: "in_progress", event: "merge_group", head_branch: "gh-readonly-queue/main/pr-1" }];
  const call = fake(base("o/own", runs, { 1: [{ name: "q", status: "queued", created_at: old }] }));
  const r = await run({ repo: "o/own", repos: [], call, capMs: 5 * 60_000, hardCapMs: 12 * 60_000, sleep: async (ms) => (t += ms), clock: () => t, log() {} });
  assert.equal(r.outcome, "cap");
  assert.ok(r.waitedMs > 5 * 60_000 && r.waitedMs <= 12 * 60_000);
});

// #513: a starved merge queue stretched the wait to 90 minutes in a job GitHub cancels after 25, and everything behind it.
test("without a hard cap a starved merge queue doesn't stretch the wait", async () => {
  let t = NOW;
  const runs = [{ id: 1, status: "in_progress", event: "merge_group", head_branch: "gh-readonly-queue/main/pr-1" }];
  const call = fake(base("o/own", runs, { 1: [{ name: "q", status: "queued", created_at: old }] }));
  const r = await run({ repo: "o/own", repos: [], call, sleep: async (ms) => (t += ms), clock: () => t, log() {} });
  assert.equal(r.outcome, "cap");
  assert.ok(r.waitedMs <= 20 * 60_000, `waited ${r.waitedMs / 60_000} minutes`);
});

test("the shared workflow's job outlasts its hard cap", () => {
  const yml = readFileSync(new URL("../../.github/workflows/yield-to-default-branch.yml", import.meta.url), "utf8");
  const [, timeout] = /timeout-minutes: (\d+)/.exec(yml);
  const [, hard] = /YIELD_HARD_CAP_MINUTES: (\d+)/.exec(yml);
  assert.ok(Number(timeout) >= Number(hard) + 5, `the job ends at ${timeout} minutes and the wait at ${hard}`);
});

test("past the cap a main push's queued job does not hold the pull request", async () => {
  let t = NOW;
  const r = await run({ repo: "o/own", repos: [], call: fake(base("o/own", mainRun, queuedJob)), capMs: 5 * 60_000, hardCapMs: 12 * 60_000, sleep: async (ms) => (t += ms), clock: () => t, log() {} });
  assert.ok(r.waitedMs <= 5 * 60_000);
});

test("the API calls left are the lower of GitHub's two counts, or the one it could read", () => {
  const shown = (remaining) => () => JSON.stringify({ resources: { core: { remaining } } });
  assert.equal(rateLeft(700, shown(900)), 700);
  assert.equal(rateLeft(900, shown(700)), 700);
  assert.equal(rateLeft(undefined, shown(700)), 700);
  assert.equal(rateLeft(700, () => "no"), 700);
  assert.equal(rateLeft(undefined, () => "no"), "");
});

test("past the first cap it polls every two minutes, and logs the API calls left", async () => {
  let t = NOW;
  const sleeps = [];
  const logs = [];
  const runs = [{ id: 1, status: "in_progress", event: "merge_group", head_branch: "gh-readonly-queue/main/pr-1" }];
  const call = fake(base("o/own", runs, { 1: [{ name: "q", status: "queued", created_at: old }] }));
  await run({ repo: "o/own", repos: [], call, capMs: 3 * 60_000, hardCapMs: 9 * 60_000, rate: () => 812, sleep: async (ms) => (sleeps.push(ms), (t += ms)), clock: () => t, log: (m) => logs.push(m) });
  assert.deepEqual(sleeps.slice(0, 3), [60_000, 60_000, 60_000]);
  assert.ok(sleeps.slice(3).every((ms) => ms === 120_000));
  assert.match(logs[0], /API calls left: 812/);
});

// #740: a finished TestFlight build waited 47 minutes for a Mac behind pull request checks and trial runs.
const mac = [{ name: "Publish", status: "queued", created_at: old, labels: ["xcode-27"] }];
const release = (runs, jobs = {}) => fake({
  "repos/o/app/actions/workflows/testflight.yml/runs?per_page=20": { workflow_runs: runs },
  "repos/o/other/actions/workflows/release.yml/runs?per_page=20": { workflow_runs: [] },
  ...Object.fromEntries(Object.entries(jobs).map(([id, j]) => [`repos/o/app/actions/runs/${id}/jobs?filter=latest&per_page=100&page=1`, { jobs: j }])),
});
const look = (call, more = {}) => releaseWaiting({ releases: ["other/release.yml", "app/testflight.yml"], owner: "o", call, now: NOW, runner: "macos-26", ...more });
const flight = { id: 7, status: "in_progress", event: "workflow_run", head_branch: "main" };

test("a TestFlight run that another run started, with no Mac yet, holds a job on any Mac", () => {
  const w = look(release([flight], { 7: mac }));
  assert.equal(w[0].job, "Publish");
  assert.equal(w[0].release, "app/testflight.yml");
  assert.deepEqual(look(release([flight], { 7: mac }), { runner: "ubuntu-latest" }), []);
});

test("a release that has its Mac, a finished one, a pull request's and a rehearsal hold nothing", () => {
  assert.deepEqual(look(release([flight], { 7: [{ ...mac[0], status: "in_progress" }] })), []);
  // Their jobs are never read: the fake has none.
  for (const over of [{ status: "completed" }, { event: "pull_request" }, { head_branch: "rehearse/v2" }, { head_branch: "probe/x" }]) {
    assert.deepEqual(look(release([{ ...flight, ...over }])), [], JSON.stringify(over));
  }
});

test("a release workflow that is gone doesn't hide the others, and a refusal lets everything go", () => {
  assert.equal(look(release([flight], { 7: mac }), { releases: ["gone/release.yml", "app/testflight.yml"] }).length, 1);
  assert.throws(() => look(() => { throw new Error("HTTP 403"); }));
});

test("waiting for a release reads the one that waited first, and goes once it has its Mac", async () => {
  let t = NOW;
  const seen = [];
  let looks = 0;
  const tree = release([flight]);
  const call = (p) => (seen.push(p), p.includes("/jobs") ? { jobs: [{ ...mac[0], status: ++looks <= 2 ? "queued" : "in_progress" }] } : tree(p));
  const r = await run({ repo: "o/own", releases: ["other/release.yml", "app/testflight.yml"], runner: "xcode-27", call, sleep: async (ms) => (t += ms), clock: () => t, log() {} });
  assert.equal(r.outcome, "clear");
  assert.equal(r.polls, 2);
  assert.match(seen[3], /app\/actions\/workflows\/testflight/, "the second look starts with it");
  assert.equal(seen.length, 3 + 2 + 3);
});

test("the releases it knows are written as repository/workflow file", () => {
  for (const r of RELEASES) assert.match(r, /^[\w.-]+\/[\w-]+\.yml$/);
});

test("the shared workflow holds no release, main run or merge queue for a release, and never skips its job", () => {
  const yml = readFileSync(new URL("../../.github/workflows/yield-to-default-branch.yml", import.meta.url), "utf8");
  const job = yml.slice(yml.indexOf("\njobs:"));
  assert.doesNotMatch(job, /^    if:/m);
  const waits = (event_name, ref_type, ref_name) => {
    const [, expr] = /^ {8}if: \$\{\{ (inputs\.to .*) \}\}$/m.exec(job);
    return Function("inputs", "github", `return ${expr}`)({ to: "releases" }, { event_name, ref_type, ref_name, event: { repository: { default_branch: "main" } } });
  };
  assert.equal(waits("pull_request", "branch", "12/merge"), true);
  assert.equal(waits("push", "branch", "probe/x"), true);
  assert.equal(waits("workflow_dispatch", "branch", "a-trial"), true);
  assert.equal(waits("push", "branch", "main"), false);
  assert.equal(waits("push", "tag", "v1"), false);
  assert.equal(waits("merge_group", "branch", "gh-readonly-queue/main/pr-1"), false);
});
