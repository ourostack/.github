import assert from "node:assert/strict";
import { test } from "node:test";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { OWNERS, main, commitVerdicts, episodes, fetchMainRuns, fmtMin, infraFailures, makeGet, markInfra, QuotaFloor, measure, median, redNow, route, table } from "./red-main.mjs";

const T = (min) => new Date(Date.UTC(2026, 10, 17, 0, 0) + min * 60000).toISOString();
const at = (min) => Date.UTC(2026, 10, 17, 0, 0) + min * 60000;
const run = (sha, name, conclusion, startMin, endMin, over = {}) => ({
  head_sha: sha,
  name,
  event: "push",
  status: conclusion ? "completed" : "in_progress",
  conclusion,
  run_started_at: T(startMin),
  created_at: T(startMin),
  updated_at: T(endMin),
  html_url: `https://github.com/o/r/actions/runs/${sha}-${name}`,
  ...over,
});

test("a commit is red on any failure, ignoring skipped runs and runs cancelled by a newer push", () => {
  const v = commitVerdicts([run("a", "ci", "success", 0, 5), run("a", "win", "failure", 0, 8), run("b", "ci", "cancelled", 10, 11), run("b", "x", "skipped", 10, 11), run("b", "ci2", "success", 10, 14), run("c", "ci", "success", 20, 22)]);
  assert.deepEqual(v.map((c) => [c.sha, c.state, c.at]), [["a", "red", at(8)], ["b", "green", at(14)], ["c", "green", at(22)]]);
  assert.equal(v[0].url, "https://github.com/o/r/actions/runs/a-win");
});

test("a commit still running is pending and closes nothing", () => {
  const v = commitVerdicts([run("a", "ci", "failure", 0, 5), run("b", "ci", null, 10, 12)]);
  assert.equal(v[1].state, "pending");
  assert.equal(episodes(v)[0].to, null);
});

test("red runs from the first failure to the next all-green head, across several red commits", () => {
  const runs = [run("a", "ci", "success", 0, 5), run("b", "ci", "failure", 10, 15), run("c", "ci", "failure", 20, 25), run("d", "ci", "success", 30, 40)];
  const m = measure(runs, { since: at(0), now: at(100) });
  assert.equal(m.redMinutes, 15);
  assert.equal(m.waitMinutes, 10);
  assert.equal(m.episodes, 1);
  assert.equal(m.medianToGreen, 15);
  assert.equal(m.open, null);
});

test("an open red counts up to now and is reported with its run link", () => {
  const m = measure([run("a", "ci", "success", 0, 5), run("b", "brand", "failure", 10, 15)], { since: at(0), now: at(75) });
  assert.equal(m.redMinutes, 60);
  assert.equal(m.open.minutes, 60);
  assert.equal(m.open.name, "brand");
  assert.equal(m.medianToGreen, null);
});

test("an episode is clipped to the window and median spans closed episodes", () => {
  const runs = [run("a", "ci", "failure", 0, 10), run("b", "ci", "success", 20, 30), run("c", "ci", "failure", 50, 60), run("d", "ci", "success", 70, 90), run("e", "ci", "failure", 100, 101), run("f", "ci", "success", 102, 104)];
  const m = measure(runs, { since: at(20), now: at(200) });
  assert.equal(m.redMinutes, 0 + 10 + 1);
  assert.deepEqual([m.episodes, m.medianToGreen], [3, 10]);
  assert.equal(median([1, 3]), 2);
});

test("fetchMainRuns pages until a short page", async () => {
  const pages = [Array.from({ length: 100 }, (_, i) => run("a", "ci", "success", 0, 1, { id: i })), [run("b", "ci", "success", 0, 1, { id: 100 })]];
  const seen = [];
  const runs = await fetchMainRuns("o/r", at(0), async (p) => (seen.push(p), { workflow_runs: pages.shift() }), at(60));
  assert.equal(runs.length, 101);
  assert.match(decodeURIComponent(seen[0]), /branch=main&event=push&created=2026-11-17T00:00:00Z\.\.2026-11-17T01:00:00Z/);
});

test("fetchMainRuns splits a window that reports more than 1000 runs, so the whole window is read", async () => {
  const day = (h) => Date.UTC(2026, 10, 17, h);
  const ranges = [];
  const get = async (p) => {
    const [from, to] = decodeURIComponent(p.match(/created=([^&]+)/)[1]).split("..").map((t) => Date.parse(t));
    ranges.push([from, to]);
    const hours = (to - from) / 3600000;
    const mine = [0, 1, 2, 3].filter((h) => day(h) >= from && day(h) <= to);
    const page = Number(p.match(/&page=(\d+)/)[1]);
    return { total_count: hours > 2 ? 1200 : mine.length, workflow_runs: page === 1 ? mine.map((h) => ({ id: h, head_sha: String(h) })) : [] };
  };
  const runs = await fetchMainRuns("o/r", day(0), get, day(3) + 1000);
  assert.deepEqual(runs.map((r) => r.id).sort(), [0, 1, 2, 3]);
  assert.ok(ranges.length > 1);
});

const failedJob = (n = 1) => ({ jobs: [{ id: n, conclusion: "failure" }] });
const infraGet = (notes, log = "exit 1") => async (p) => {
  if (p.includes("/jobs?")) return failedJob();
  if (p.includes("/annotations")) return notes;
  if (p.endsWith("/logs")) return log;
  throw new Error(p);
};

test("a failed job annotated title=infra is infra: counted apart, not red", async () => {
  const runs = [run("a", "ci", "success", 0, 5), run("b", "ci", "failure", 10, 15, { id: 7 }), run("c", "ci", "success", 20, 25)];
  await markInfra("o/r", runs, infraGet([{ title: "infra", message: "runner pool exhausted" }]));
  assert.equal(runs[1].infra, "runner pool exhausted");
  const m = measure(runs, { since: at(0), now: at(100) });
  assert.deepEqual([m.redMinutes, m.episodes, m.infra], [0, 0, 1]);
  assert.equal(m.infraRuns[0].reason, "runner pool exhausted");
  assert.equal(route(m.open ? { "o/r": m.open } : {}, { now: at(100) }).length, 0);
});

test("an infra annotation does not hide a code failure in the same commit", async () => {
  const runs = [run("b", "ci", "failure", 10, 15, { id: 7, infra: "x" }), run("b", "win", "failure", 10, 16, { id: 8 })];
  assert.equal(measure(runs, { since: at(0), now: at(100) }).redMinutes, 84);
  assert.equal(infraFailures(runs, { since: at(0), now: at(100) }).length, 0);
});

test("a run whose only failure is a GitHub 5xx, ETIMEDOUT or an artifact-service timeout is infra; a plain test failure is red", async () => {
  for (const log of ["gh: POST /graphql: 504", "HTTP 502 Bad Gateway", "connect ETIMEDOUT 140.82.1.1:443", "Attempt 1 of 5 failed with error: Request timeout: /twirp/github.actions.results.api.v1.ArtifactService/CreateArtifact.", "##[error]request to https://productionresultssa15.blob.core.windows.net/actions-results/1681a7f0/artifacts/1a46.zip failed, reason: socket hang up"]) {
    const runs = [run("b", "ci", "failure", 10, 15, { id: 7 })];
    await markInfra("o/r", runs, infraGet([], log));
    assert.ok(runs[0].infra, log);
  }
  const runs = [run("b", "ci", "failure", 10, 15, { id: 7 })];
  await markInfra("o/r", runs, infraGet([{ title: "Test failed" }], "expected 504 items"));
  assert.equal(runs[0].infra, undefined);
});

const red = (minutes, name = "check") => ({ since: at(0), url: "https://x/run/1", name, minutes });

test("a product red wakes its owner with the run link and not the tooling coordinator", () => {
  const w = route({ "ourostack/ouro-ui": red(), "teams-microsoft/tandem": red(), "gim-home/CIT-pages": red(), "ourostack/ouroboros": red() }, { now: at(10) });
  const repos = ["ourostack/ouro-ui", "teams-microsoft/tandem", "gim-home/CIT-pages", "ourostack/ouroboros"];
  assert.deepEqual(w.filter((x) => x.reason === "owner").map((x) => [x.repo, x.session]), repos.map((repo) => [repo, OWNERS.repos[repo].session]));
  assert.ok(w.every((x) => x.reason !== "escalation"));
  assert.match(w[0].message, /https:\/\/x\/run\/1/);
});

test("repos the tooling coordinator owns wake it once; unknown repos fall back to it", () => {
  const w = route({ "ourostack/desk": red(), "ourostack/hackamore": red(), "ourostack/new-thing": red() }, { now: at(5) });
  assert.deepEqual(w.map((x) => x.session), ["watchdog", "watchdog", "watchdog"]);
  assert.ok(w.every((x) => x.reason === "owner"));
});

test("every row names a role the watchdog can fill, or the first eight characters of a session id", () => {
  const rows = Object.values(OWNERS.repos).flatMap((row) => [row, ...(row.fixers ?? [])]);
  for (const row of rows) assert.match(row.session, /^(?:watchdog|drain|[0-9a-f]{8})$/, row.name);
  // These two belong to no repository, so no drain can be looked up for them.
  for (const row of [OWNERS.tooling, OWNERS.fallback]) assert.match(row.session, /^(?:watchdog|[0-9a-f]{8})$/, row.name);
});

test("a red past the threshold escalates to the tooling coordinator, once, and only before it", () => {
  assert.equal(route({ "ourostack/ouroboros": red() }, { now: at(59) }).length, 1);
  const w = route({ "ourostack/ouroboros": red() }, { now: at(60) });
  assert.deepEqual(w.map((x) => [x.session, x.reason]), [["drain", "owner"], ["watchdog", "escalation"]]);
  assert.equal(route({ "ourostack/desk": red() }, { now: at(600) }).length, 1);
});

test("a repository's fixer, its drain, hears a red main first, told to clear it before other work, and its owner still hears", () => {
  const w = route({ "ourostack/ouro-ui": red() }, { now: at(5) });
  assert.deepEqual(w.map((x) => [x.session, x.reason]), [["drain", "fixer"], ["4471fd53", "owner"]]);
  assert.match(w[0].message, /before other work/);
  const none = route({ "o/r": red() }, { now: at(5), owners: { tooling: { session: "t", name: "t" }, fallback: { session: "f", name: "f" }, repos: { "o/r": { session: "o", name: "o" } } } });
  assert.deepEqual(none.map((x) => x.reason), ["owner"]);
});

test("every watched repo is mapped", () => {
  assert.equal(Object.keys(OWNERS.repos).length, 18);
});

test("the table marks unreadable repos instead of showing green", () => {
  const out = table([{ repo: "gim-home/CIT", error: "404 Not Found" }, { repo: "o/r", m: measure([run("a", "ci", "success", 0, 5)], { since: at(0), now: at(100) }) }]);
  assert.match(out, /gim-home\/CIT \| unreadable/);
  assert.match(out, /o\/r \| 0m \| 0.0% \| 0m \| 0.0% \| 0 \| - \| -/);
  assert.equal(fmtMin(125), "2h 05m");
});

test("startup_failure and a system cancel are infra; a concurrency cancel by a newer push is not a failure", async () => {
  const runs = [run("a", "ci", "startup_failure", 0, 1, { id: 1 }), run("b", "ci", "cancelled", 10, 11, { id: 2 }), run("c", "ci", "success", 20, 25, { id: 3 })];
  await markInfra("o/r", runs, async (path) => { if (path.includes("/runs/2/jobs?")) return { jobs: [] }; throw new Error(`no reads needed: ${path}`); });
  assert.equal(runs[0].infra, "startup_failure");
  const m = measure(runs, { since: at(0), now: at(100) });
  assert.deepEqual([m.redMinutes, m.episodes, m.infra], [0, 0, 1]);
  // the same cancel with no later push of that workflow is infra; with one, concurrency cancelled it
  assert.equal(commitVerdicts([run("b", "ci", "cancelled", 10, 11), run("c", "ci", "success", 20, 25)]).filter((c) => c.sha === "b").length, 0);
  assert.equal(commitVerdicts([run("b", "ci", "cancelled", 10, 11)])[0].state, "infra");
});

test("a failed job that never started, or whose log or annotation shows a lost runner, is infra", async () => {
  const job = (o) => async (p) => {
    if (p.includes("/jobs?")) return { jobs: [{ id: 1, conclusion: "failure", ...o.job }] };
    if (p.includes("/annotations")) return o.notes ?? [];
    if (p.endsWith("/logs")) return o.log ?? "exit 1";
    throw new Error(p);
  };
  const cases = [
    { job: { steps: [] } },
    { job: { runner_id: 0 } },
    { job: { runner_id: null } },
    { job: { conclusion: "cancelled", steps: [] } },
    { log: "The runner has received a shutdown signal." },
    { log: "lost communication with the server" },
    { log: "The job was not acquired by Runner of type hosted" },
    { log: "The operation was canceled." },
    { notes: [{ title: "", message: "The runner has received a shutdown signal. This can happen" }] },
  ];
  for (const c of cases) {
    const runs = [run("b", "ci", "failure", 10, 15, { id: 7 })];
    await markInfra("o/r", runs, job(c));
    assert.ok(runs[0].infra, JSON.stringify(c));
  }
  for (const conclusion of ["failure", "cancelled"]) {
    const runs = [run("b", "ci", "failure", 10, 15, { id: 7 })];
    await markInfra("o/r", runs, job({ job: { conclusion, runner_id: 5, steps: [{ name: "t", conclusion }] } }));
    assert.equal(runs[0].infra, undefined, conclusion);
  }
  // A failure past the first 100 jobs can't be ruled out.
  const long = [run("b", "ci", "failure", 10, 15, { id: 7 })];
  await markInfra("o/r", long, async () => ({ total_count: 219, jobs: [{ id: 1, conclusion: "cancelled", steps: [] }] }));
  assert.equal(long[0].infra, undefined);
});

test("a fix commit that waits an hour for runners ends the red at its push; the queue is wait, not red", () => {
  const runs = [run("a", "ci", "failure", 0, 10), run("b", "ci", "success", 20, 80)];
  const m = measure(runs, { since: at(0), now: at(200) });
  assert.deepEqual([m.redMinutes, m.waitMinutes, m.medianToGreen, m.open], [20 - 10, 60, 10, null]);
});

test("a fix commit whose runs fail keeps the stretch red until a later commit passes", () => {
  const runs = [run("a", "ci", "failure", 0, 10), run("b", "ci", "failure", 20, 80), run("c", "ci", "success", 100, 110)];
  const m = measure(runs, { since: at(0), now: at(200) });
  assert.deepEqual([m.redMinutes, m.waitMinutes, m.episodes], [90, 10, 1]);
});

test("a red doesn't end on a commit where the workflow that failed didn't run, was skipped or was cancelled (#812)", () => {
  const next = {
    "didn't run": [run("b", "docs", "success", 20, 25)],
    "was skipped": [run("b", "ci", "skipped", 20, 21), run("b", "docs", "success", 20, 25)],
    "was all that was skipped": [run("b", "ci", "skipped", 20, 21)],
    "was cancelled by a newer push": [run("b", "ci", "cancelled", 20, 21), run("b", "docs", "success", 20, 25), run("c", "ci", null, 30, 31)],
  };
  for (const [why, runs] of Object.entries(next)) {
    const m = measure([run("a", "ci", "failure", 0, 10), ...runs], { since: at(0), now: at(100) });
    assert.deepEqual([m.redMinutes, m.open?.name], [90, "ci"], why);
  }
  const m = measure([run("a", "ci", "failure", 0, 10), run("b", "docs", "success", 20, 25), run("c", "ci", "success", 40, 45)], { since: at(0), now: at(100) });
  assert.deepEqual([m.redMinutes, m.episodes, m.open], [30, 1, null]);
});

test("a red ends once each workflow that failed has passed on some later commit, and until then names one that hasn't", () => {
  const runs = [run("a", "ci", "failure", 0, 10), run("b", "ci", "success", 20, 25), run("b", "docs", "failure", 20, 26)];
  const { open } = measure(runs, { since: at(0), now: at(100) });
  assert.deepEqual([open.since, open.name, open.url], [at(10), "docs", "https://github.com/o/r/actions/runs/b-docs"]);
  const m = measure([...runs, run("c", "docs", "success", 40, 45)], { since: at(0), now: at(100) });
  assert.deepEqual([m.redMinutes, m.episodes, m.open], [30, 1, null]);
});

test("workflows are matched by file, so runs named after their commit still end a red", () => {
  const path = ".github/workflows/release.yml";
  const m = measure([run("a", "Release a", "failure", 0, 10, { path }), run("b", "Release b", "success", 20, 25, { path })], { since: at(0), now: at(100) });
  assert.deepEqual([m.redMinutes, m.open], [10, null]);
});

test("a re-run doesn't move its commit: a pass on an older commit ends nothing (#812)", () => {
  const runs = [run("a", "ci", "success", 50, 55, { created_at: T(0) }), run("b", "ci", "failure", 10, 15)];
  assert.equal(measure(runs, { since: at(0), now: at(100) }).open.minutes, 85);
});

test("a red whose workflow was disabled or removed ends at the next green head", async () => {
  const file = (name) => ({ path: `.github/workflows/${name}.yml` });
  const runs = [run("a", "ci", "failure", 0, 10, file("ci")), run("b", "ci2", "success", 20, 25, file("ci2"))];
  assert.equal(measure(runs, { since: at(0), now: at(100) }).open.minutes, 90);
  const saved = { token: process.env.GH_TOKEN, fetch: globalThis.fetch, error: console.error, log: console.log };
  const reply = (body) => ({ status: 200, ok: true, headers: { get: () => null }, text: async () => JSON.stringify(body) });
  const read = async (files, state = "active") => {
    let out;
    globalThis.fetch = async (url) => {
      if (url.includes("/actions/runs?")) return reply({ total_count: 2, workflow_runs: runs.map((r, i) => ({ ...r, id: i + 1 })) });
      if (url.endsWith("/contents/.github/workflows")) return Array.isArray(files) ? reply(files) : { ...reply({}), status: files, ok: false, statusText: "" };
      if (url.endsWith("/actions/workflows/ci.yml")) return reply({ state });
      return reply(url.includes("/jobs?") ? failedJob() : []);
    };
    console.log = (m) => { out = m; };
    await main(["--days", "1", "--no-cache", "--json"], at(100));
    return JSON.parse(out)[0].m;
  };
  process.env.GH_TOKEN = "t";
  console.error = () => {};
  try {
    for (const m of [await read([file("ci2")]), await read([file("ci"), file("ci2")], "disabled_manually")]) assert.deepEqual([m.redMinutes, m.open], [10, null]);
    assert.equal((await read([file("ci"), file("ci2")])).open.name, "ci");
    assert.equal((await read(404)).open, null, "no workflow folder: nothing there can run");
    assert.equal((await read(502)).open.name, "ci", "a read that fails never hides a red");
  } finally {
    if (saved.token === undefined) delete process.env.GH_TOKEN; else process.env.GH_TOKEN = saved.token;
    Object.assign(globalThis, { fetch: saved.fetch });
    Object.assign(console, { error: saved.error, log: saved.log });
  }
});

test("a fix commit still queued leaves the stretch open", () => {
  const m = measure([run("a", "ci", "failure", 0, 10), run("b", "ci", null, 20, 30)], { since: at(0), now: at(100) });
  assert.deepEqual([m.redMinutes, m.waitMinutes, m.open.minutes], [90, 0, 90]);
});

test("overlapping pushes: a green commit pushed before the failure lands closes at the failure, and waits never overlap red", () => {
  const runs = [run("a", "ci", "failure", 5, 30), run("b", "ci", "success", 10, 70), run("c", "ci", "failure", 40, 50), run("d", "ci", "success", 60, 65)];
  const m = measure(runs, { since: at(0), now: at(200) });
  assert.deepEqual([m.redMinutes, m.waitMinutes, m.episodes], [10, 20 + 5, 2]);
});

test("fetchMainRuns with a cache reads finished days once and only today again", async () => {
  const NOW2 = Date.UTC(2026, 10, 17, 12, 0);
  const calls = [];
  const get = async (p) => {
    calls.push(decodeURIComponent(/created=([^&]+)/.exec(p)[1]).slice(0, 10));
    const day = calls.at(-1);
    return { total_count: 1, workflow_runs: [{ id: Number(day.replaceAll("-", "")), name: "CI", event: "push", head_sha: day, status: "completed", conclusion: "success", created_at: `${day}T01:00:00Z`, updated_at: `${day}T01:05:00Z` }] };
  };
  const cache = {};
  const first = await fetchMainRuns("o/r", NOW2 - 3 * 86400000, get, NOW2, cache);
  assert.equal(first.length, 4);
  assert.deepEqual(calls, ["2026-11-14", "2026-11-15", "2026-11-16", "2026-11-17"]);
  calls.length = 0;
  const later = await fetchMainRuns("o/r", NOW2 - 3 * 86400000, get, NOW2 + 3600000, cache);
  assert.equal(later.length, 4);
  assert.deepEqual(calls, ["2026-11-17"]);
  calls.length = 0;
  await fetchMainRuns("o/r", NOW2 - 86400000, get, NOW2 + 86400000, cache);
  assert.deepEqual(calls, ["2026-11-17", "2026-11-18"]);
  assert.deepEqual(Object.keys(cache.days["o/r"]), ["2026-11-16", "2026-11-17"]);
});

test("markInfra reads only the first failing commit of a red stretch, and again after a green head", async () => {
  const runs = [
    run("a", "ci", "failure", 0, 5, { id: 1 }),
    run("b", "ci", "failure", 10, 15, { id: 2 }),
    run("c", "ci", "failure", 20, 25, { id: 3 }),
    run("d", "ci", "success", 30, 35, { id: 4 }),
    run("e", "ci", "failure", 40, 45, { id: 5 }),
  ];
  const paths = [];
  const get = infraGet([{ title: "Test failed" }], "expected 504 items");
  await markInfra("o/r", runs, async (p) => (paths.push(p), get(p)));
  assert.deepEqual(paths.filter((p) => p.includes("/jobs?")).map((p) => /runs\/(\d+)\//.exec(p)[1]), ["1", "5"]);
  assert.equal(measure(runs, { since: at(0), now: at(100) }).episodes, 2);
});

test("markInfra follows the same rule: a red outlasts a commit its workflow didn't run on, and another workflow's failure is still read", async () => {
  const runs = [
    run("a", "ci", "failure", 0, 5, { id: 1 }),
    run("b", "docs", "success", 10, 15, { id: 2 }),
    run("c", "ci", "failure", 20, 25, { id: 3 }),
    run("d", "ci", "success", 30, 35, { id: 4 }),
    run("d", "docs", "failure", 30, 36, { id: 5 }),
    run("e", "ci", "success", 40, 45, { id: 6 }),
  ];
  const read = [];
  await markInfra("o/r", runs, async (p) => {
    const id = /runs\/(\d+)\/attempts\/1\/jobs/.exec(p)?.[1];
    if (id) return read.push(id), failedJob(Number(id));
    if (p.includes("/annotations")) return p.includes("/5/") ? [{ title: "infra", message: "no runner" }] : [];
    return "exit 1";
  });
  assert.deepEqual(read, ["1", "5"]);
  const m = measure(runs, { since: at(0), now: at(100) });
  assert.deepEqual([m.redMinutes, m.episodes, m.open], [35, 1, null], "an infra failure during a red doesn't hold it open");
});

test("a cache kept before runs had their workflow's file is read again, and what was learned about failures stays", async () => {
  const saved = { token: process.env.GH_TOKEN, fetch: globalThis.fetch, error: console.error, log: console.log };
  const file = join(mkdtempSync(join(tmpdir(), "red-main-")), "cache.json");
  const repo = Object.keys(OWNERS.repos)[0];
  const old = [run("a", "ci", "success", 0, 5, { id: 1 })];
  writeFileSync(file, JSON.stringify({ infra: { [repo]: { 7: "x" } }, days: { [repo]: { "2026-11-16": old } }, etags: { "/old": { etag: "x", body: { workflow_runs: old } } } }));
  process.env.GH_TOKEN = "t";
  const fresh = run("a", "ci", "success", 0, 5, { id: 1, path: ".github/workflows/ci.yml" });
  globalThis.fetch = async () => ({ status: 200, ok: true, headers: { get: () => null }, text: async () => JSON.stringify({ total_count: 1, workflow_runs: [fresh] }) });
  console.error = console.log = () => {};
  try {
    await main(["--days", "1", "--cache", file], Date.UTC(2026, 10, 17, 12));
    const cache = JSON.parse(readFileSync(file, "utf8"));
    assert.equal(cache.days[repo]["2026-11-16"][0].path, ".github/workflows/ci.yml");
    assert.deepEqual([cache.etags["/old"], cache.infra[repo][7]], [undefined, "x"]);
  } finally {
    if (saved.token === undefined) delete process.env.GH_TOKEN; else process.env.GH_TOKEN = saved.token;
    Object.assign(globalThis, { fetch: saved.fetch });
    Object.assign(console, { error: saved.error, log: saved.log });
  }
});

test("a run stops at the shared floor, read from X-RateLimit-Remaining, and says when the budget resets", async () => {
  const real = globalThis.fetch;
  const reset = Math.floor(Date.UTC(2026, 10, 18, 20, 5) / 1000);
  let left = 501;
  globalThis.fetch = async () => ({ status: 200, ok: true, headers: new Headers({ "x-ratelimit-remaining": String(left--), "x-ratelimit-reset": String(reset) }), text: async () => "{}" });
  process.env.GH_TOKEN = "x";
  try {
    const get = makeGet(null);
    await get("/a");
    await get("/b");
    await get("/c");
    await assert.rejects(get("/d"), (e) => e instanceof QuotaFloor && /499 REST calls left, under the shared floor of 500.*20:05Z/.test(e.message));
    assert.equal(get.calls.total, 3);
  } finally {
    globalThis.fetch = real;
  }
});

test("a run stops at the shared floor when either of GitHub's two counts is under it, though the last answer showed the other", async () => {
  const real = globalThis.fetch;
  const soon = Math.floor(Date.now() / 1000) + 600;
  const answers = [[499, soon], [9000, soon + 1800]];
  globalThis.fetch = async () => {
    const [left, reset] = answers.shift();
    return { status: 200, ok: true, headers: new Headers({ "x-ratelimit-remaining": String(left), "x-ratelimit-reset": String(reset) }), text: async () => "{}" };
  };
  process.env.GH_TOKEN = "x";
  try {
    answers.unshift([9001, soon + 1800]);
    const get = makeGet(null);
    await get("/a");
    await get("/b");
    await assert.rejects(get("/c"), (e) => e instanceof QuotaFloor && e.reset === soon);
  } finally {
    globalThis.fetch = real;
  }
});

test("today's run-list URL is the same on every run, so its ETag answers 304 and costs nothing", async () => {
  const NOW3 = Date.UTC(2026, 10, 17, 12, 0);
  const real = globalThis.fetch;
  const seen = [];
  globalThis.fetch = async (url, { headers }) => {
    seen.push(url);
    if (headers["if-none-match"] === '"t"') return { status: 304, ok: false, headers: new Headers() };
    return { status: 200, ok: true, headers: new Headers({ etag: '"t"' }), text: async () => JSON.stringify({ total_count: 0, workflow_runs: [] }) };
  };
  process.env.GH_TOKEN = "x";
  try {
    const cache = {};
    await fetchMainRuns("o/r", NOW3 - 86400000, makeGet(cache), NOW3, cache);
    const later = makeGet(cache);
    await fetchMainRuns("o/r", NOW3 - 86400000, later, NOW3 + 600000, cache);
    assert.equal(later.calls.notModified, 1);
    assert.equal(seen.at(-1), seen.at(-2));
  } finally {
    globalThis.fetch = real;
  }
});

test("without GH_TOKEN every call goes through `gh api -i` (so the gh shim counts it), and never reads or uses a raw token", async () => {
  const { mkdtempSync, writeFileSync, chmodSync, readFileSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const dir = mkdtempSync(join(tmpdir(), "red-main-gh-"));
  const log = join(dir, "log");
  writeFileSync(join(dir, "gh"), `#!/bin/sh
echo "$*" >> "${log}"
[ "$1 $2" = "auth token" ] && { echo secret; exit 0; }
case "$*" in
  *"If-None-Match: \\"t\\""*) printf 'HTTP/2.0 304 Not Modified\\r\\nX-Ratelimit-Remaining: 900\\r\\n\\r\\n' ;;
  *) printf 'HTTP/2.0 200 OK\\r\\nEtag: "t"\\r\\nX-Ratelimit-Remaining: 901\\r\\nX-Ratelimit-Reset: 4102444800\\r\\n\\r\\n{"total_count":0,"workflow_runs":[]}' ;;
esac
`);
  chmodSync(join(dir, "gh"), 0o755);
  const saved = { PATH: process.env.PATH, token: process.env.GH_TOKEN, fetch: globalThis.fetch };
  delete process.env.GH_TOKEN;
  process.env.PATH = `${dir}:${saved.PATH}`;
  globalThis.fetch = async () => { throw new Error("fetch must not be used without GH_TOKEN"); };
  try {
    const cache = { etags: {} };
    const path = "/repos/o/r/actions/runs?branch=main&event=push&per_page=100";
    const first = await makeGet(cache)(path);
    assert.deepEqual(first, { total_count: 0, workflow_runs: [] });
    const again = makeGet(cache);
    assert.deepEqual(await again(path), { total_count: 0, workflow_runs: [] });
    assert.equal(again.calls.notModified, 1);
    assert.equal(again.calls.remaining, 900);
    const calls = readFileSync(log, "utf8");
    assert.match(calls, /^api -i repos\/o\/r\/actions\/runs\?branch=main/m);
    assert.doesNotMatch(calls, /auth token/);
  } finally {
    process.env.PATH = saved.PATH;
    if (saved.token === undefined) delete process.env.GH_TOKEN; else process.env.GH_TOKEN = saved.token;
    globalThis.fetch = saved.fetch;
  }
});

test("the default run says what it has read and keeps its cache as each repo finishes, so a stopped run is not lost", async () => {
  const saved = { token: process.env.GH_TOKEN, fetch: globalThis.fetch, error: console.error, log: console.log };
  const dir = mkdtempSync(join(tmpdir(), "red-main-"));
  const file = join(dir, "cache.json");
  const said = [];
  let cacheAtFirstProgress = null;
  process.env.GH_TOKEN = "t";
  globalThis.fetch = async () => ({ status: 200, ok: true, headers: { get: () => null }, text: async () => JSON.stringify({ total_count: 0, workflow_runs: [] }) });
  console.error = (m) => { said.push(String(m)); if (cacheAtFirstProgress === null) cacheAtFirstProgress = existsSync(file); };
  console.log = () => {};
  try {
    await main(["--days", "1", "--cache", file], Date.UTC(2026, 10, 17, 12));
    assert.equal(cacheAtFirstProgress, true);
    const read = said.map((l) => /^red-main: \d+\/(\d+) (\S+) read/.exec(l)).filter(Boolean);
    assert.equal(read.length, Number(read[0][1]));
    // A repository only auto-revert.json, a caller or LEFT_OUT names is counted too.
    for (const repo of [...Object.keys(OWNERS.repos), "ourostack/poopalz", "ourostack/friends-relay"]) assert.ok(read.some((m) => m[2] === repo), repo);
  } finally {
    if (saved.token === undefined) delete process.env.GH_TOKEN; else process.env.GH_TOKEN = saved.token;
    globalThis.fetch = saved.fetch;
    console.error = saved.error;
    console.log = saved.log;
  }
});

test("main is red now for each workflow that failed on a push and hasn't passed on one since, however far back", async () => {
  const push = (sha, id, conclusion, min) => run(sha, `w${id}`, conclusion, min, min + 5, { id: `${sha}${id}`, workflow_id: id, path: `.github/workflows/w${id}.yml` });
  // Anyhoo, 2026-12-28: App (w1) failed at b, and 38 newer commits had only a merge queue's or a pull request's runs on them.
  const failures = [push("e", 4, "failure", 60), push("c", 1, "failure", 40), push("b", 1, "failure", 20), push("b", 2, "failure", 20), push("a", 1, "failure", 0), push("a", 3, "failure", 0)];
  const passes = { 1: push("a2", 1, "success", 10), 2: push("d", 2, "success", 50) };
  // housesitter, 2026-12-28: a failed run (w5) that somebody ran again is still red until it passes.
  const again = { ...push("a", 5, null, 0), status: "queued", run_attempt: 3 };
  const asked = [];
  const get = async (path) => {
    asked.push(path);
    if (path.includes("/jobs?")) return { jobs: path.includes("/e4/") ? [{ id: 9, conclusion: "failure", runner_id: 0 }] : [{ id: 1, conclusion: "failure", runner_id: 5 }] };
    if (path.includes("/annotations")) return [];
    if (path.endsWith("/logs")) return "1 test failed";
    if (path.includes("/contents/")) return [1, 2, 4, 5].map((id) => ({ path: `.github/workflows/w${id}.yml` })); // w3's file is gone
    if (path.includes("status=failure")) return { workflow_runs: failures };
    if (path.includes("/actions/runs?")) return { workflow_runs: [again, passes[2]] };
    if (path.endsWith("/runs/a5/attempts/2")) return { ...again, run_attempt: 2, conclusion: "cancelled" };
    if (path.endsWith("/runs/a5/attempts/1")) return { ...push("a", 5, "failure", 0), run_attempt: 1 };
    const id = /workflows\/(\d)\/runs/.exec(path)?.[1];
    return id ? { workflow_runs: passes[id] ? [passes[id]] : [] } : { state: "active" };
  };
  assert.deepEqual((await redNow("o/r", "main", get)).map((f) => [f.name, f.sha, f.at]), [["w5", "a", at(5)], ["w1", "b", at(25)]]);
  assert.ok(!asked.some((p) => p.includes("workflows/2/runs")), "a pass among main's newest runs isn't asked for again");
  assert.ok(asked.filter((p) => p.includes("/runs?")).every((p) => p.includes("branch=main&event=push")));
});

// ourostack/ouro-ui-apple's CI on 2a2a3f51f (run 52676112259, 2026-12-30): `swift test` failed at 04:48, every job after it stopped
// or wasn't judged, and the run was cancelled at 07:25, hours after newer pushes.
const STOP = "Stop here if this main run has already failed (#779)";
const appleJobs = [
  ["Build and test with Xcode 27 (main only)", "failure", "04:48:29", "swift test"],
  ["Build with Xcode 27.0's SDKs (main only)", "failure", "06:00:29", STOP],
  ["Build with Xcode 27.1's SDKs (main only)", "failure", "05:07:06", STOP],
  ["What this change touches", "success", "04:24:53"],
  ["lockfiles / public", "success", "04:24:56"],
  ["Siri AI parts (Xcode 27.3 beta, compile only)", "failure", "06:04:36", STOP],
  ["Gallery Release build, and its hitch probe (main, probe report only)", "failure", "06:41:00", STOP],
  ["Gallery build for testing (free macos-26, Xcode 26)", "failure", "07:17:22", STOP],
  ["Build, test, DocC and gallery (free macos-26, Xcode 26)", "failure", "06:40:47", STOP],
  ["X-ray the fixture app (iOS 27.2 simulator, Xcode 27.2)", "failure", "06:11:48", STOP],
  ["X-ray the fixture app (iOS 27.1 simulator, Xcode 27.1)", "failure", "06:11:38", STOP],
  ["The README's first screen, as a new app (free macos-26)", "cancelled", "07:25:55"],
  ["Public API against the last release (free macos-26)", "cancelled", "07:25:55"],
  ["Ouro Feel fixture build for testing (free macos-26, Xcode 26)", "failure", "07:16:23", STOP],
  ["X-ray the fixture app (macOS, Xcode to match the host)", "failure", "06:27:25", STOP],
  ["two-phones / Fixture on two phones", "failure", "05:41:20", "Stop here if this main run has already failed"],
  ["gallery-duo / Gallery on an iPhone Duo, folded (xcode-27, Xcode 27.1)", "failure", "05:20:57", "Stop here if this main run has already failed"],
  ["two-phones-ios-27 / Fixture, iOS 27 on two phones", "success", "05:07:20"],
  ["feel-phones", "skipped", "04:24:53"],
  ["Core provenance", "success", "04:29:21"],
  ["Ouro Feel catches every genre's bug (free macos-26, Xcode 26)", "failure", "07:16:35", "Every shard passed"],
  ["Gallery UI tests, the component claims (free macos-26, Xcode 26)", "failure", "07:17:50", "Every shard passed"],
  ["Remember which Mac suites passed", "success", "07:18:25"],
].map(([name, conclusion, time, step], i) => ({ id: i + 1, name, conclusion, completed_at: `2026-12-30T${time}Z`, runner_id: conclusion === "cancelled" ? 0 : 5, steps: step ? [{ name: step, conclusion: "failure" }] : [] }));
const appleRun = (id, sha, conclusion, created, updated) => ({ id, head_sha: sha, name: "CI", workflow_id: 1, path: ".github/workflows/ci.yml", event: "push", status: "completed", conclusion, run_attempt: 1, created_at: created, updated_at: updated, html_url: `https://github.com/o/r/actions/runs/${id}` });
const appleCi = `jobs:
  gallery-ui:
    name: Gallery UI tests, the component claims (free macos-26, Xcode 26)
    needs: [paths, gallery-shard]
    if: always()
    steps:
      - name: Every shard passed
        env:
          SHARDS: \${{ needs.gallery-shard.result }}
        run: test "$SHARDS" = success
  probe:
    name: A probe
    continue-on-error: true
    steps:
      - name: Look
        run: ./probe
`;
// A main whose runs are `runs` (newest first), each run's jobs in `jobs`.
const appleGet = (runs, jobs, asked = []) => async (path) => {
  asked.push(path);
  const of = /actions\/runs\/(\d+)\/jobs/.exec(path)?.[1];
  if (of) return { total_count: jobs[of].length, jobs: jobs[of] };
  const note = /check-runs\/(\d+)\/annotations/.exec(path)?.[1];
  if (note) {
    const step = Object.values(jobs).flat().find((j) => j.id === Number(note)).steps[0]?.name ?? "";
    const infra = step.startsWith("Stop here") ? "Not run: this main run had already failed (Build and test with Xcode 27 (main only)), so it can't be released." : null;
    return [{ title: "", message: "Process completed with exit code 1." }, ...(infra ? [{ title: "infra", message: infra }] : [])];
  }
  if (path.endsWith("/logs")) return "ReferenceCaseTests.everyCasePasses failed";
  if (path.includes("/contents/.github/workflows/ci.yml")) return { content: Buffer.from(appleCi).toString("base64") };
  if (path.includes("/contents/")) return [{ path: ".github/workflows/ci.yml" }];
  const status = /status=(\w+)/.exec(path)?.[1];
  if (path.includes("/runs?")) return { workflow_runs: runs.filter((r) => !status || r.conclusion === status) };
  return { state: "active" };
};

test("a run cancelled after one of its jobs had failed keeps main red, from when that job failed (#1142)", async () => {
  const runs = [appleRun(3, "c", "cancelled", "2026-12-30T07:07:24Z", "2026-12-30T07:09:00Z"), appleRun(2, "b", "cancelled", "2026-12-30T04:05:25Z", "2026-12-30T07:25:55Z"), appleRun(1, "a", "success", "2026-12-29T20:17:00Z", "2026-12-29T21:00:00Z")];
  const get = appleGet(runs, { 2: appleJobs, 3: appleJobs.map((j) => ({ ...j, conclusion: "cancelled" })) });
  const red = await redNow("o/r", "main", get);
  assert.deepEqual(red.map((f) => [f.workflow, f.sha, f.runId, new Date(f.at).toISOString()]), [[".github/workflows/ci.yml", "b", 2, "2026-12-30T04:48:29.000Z"]]);

  const memo = {};
  const m = measure(await markInfra("o/r", runs.map((r) => ({ ...r })), get, memo), { since: Date.parse("2026-12-30T00:00:00Z"), now: Date.parse("2026-12-30T07:48:29Z") });
  assert.deepEqual([m.redMinutes, m.open?.url], [180, "https://github.com/o/r/actions/runs/2"]);
  // What it found is remembered, for the days whose runs are kept.
  const again = await markInfra("o/r", runs.map((r) => ({ ...r })), async (path) => { throw new Error(`read again: ${path}`); }, memo);
  assert.equal(measure(again, { since: Date.parse("2026-12-30T00:00:00Z"), now: Date.parse("2026-12-30T07:48:29Z") }).redMinutes, 180);

  const passed = [appleRun(4, "d", "success", "2026-12-30T08:00:00Z", "2026-12-30T09:00:00Z"), ...runs];
  const asked = [];
  assert.deepEqual(await redNow("o/r", "main", appleGet(passed, {}, asked)), []);
  assert.ok(!asked.some((p) => p.includes("/jobs")), "a cancelled run from before the last pass isn't read");
});

test("a cancelled run is no failure when nothing in it failed on the code (#1142)", async () => {
  const job = (name, conclusion, step, over = {}) => ({ id: 1, name, conclusion, completed_at: "2026-12-30T05:00:00Z", runner_id: 5, steps: step ? [{ name: step, conclusion: "failure" }] : [], ...over });
  const red = async (jobs) => (await redNow("o/r", "main", appleGet([appleRun(3, "c", "cancelled", "2026-12-30T06:00:00Z", "2026-12-30T06:01:00Z"), appleRun(2, "b", "cancelled", "2026-12-30T04:00:00Z", "2026-12-30T06:00:00Z")], { 2: jobs, 3: [] }))).length;
  const failed = job("Test", "failure", "swift test");
  assert.equal(await red([failed]), 1);
  const says = {
    "only cancelled jobs": [job("Test", "cancelled")],
    "jobs that stopped because the run had failed": appleJobs.filter((j) => j.steps[0]?.name.startsWith("Stop here") || j.conclusion === "cancelled"),
    "a gate over jobs that were cancelled": [job("Test", "cancelled"), job("Gallery UI tests, the component claims (free macos-26, Xcode 26)", "failure", "Every shard passed")],
    "a report-only job": [job("A probe", "failure", "Look")],
    "a job that never got a machine": [{ ...failed, runner_id: 0 }],
    "a failed job that passed when it was run again": [failed, job("Test", "success", null, { run_attempt: 2 })],
  };
  for (const [why, jobs] of Object.entries(says)) assert.equal(await red(jobs), 0, why);
  assert.equal(await red([failed, job("Test", "cancelled", null, { run_attempt: 2 })]), 1, "run again, then cancelled");
});

test("a cancelled run whose jobs can't be read is never taken for a pass (#1142)", async () => {
  const runs = [appleRun(2, "b", "cancelled", "2026-12-30T04:00:00Z", "2026-12-30T06:00:00Z")];
  const get = appleGet(runs, {});
  await assert.rejects(redNow("o/r", "main", async (path) => { if (path.includes("/jobs")) throw new Error("HTTP 503"); return get(path); }), /503/);
});
