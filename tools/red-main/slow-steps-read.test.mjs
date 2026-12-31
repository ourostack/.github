import { test } from "node:test";
import assert from "node:assert/strict";
import { readRecords, runsInRange, sampleRuns } from "./slow-steps-read.mjs";

const now = Date.parse("2026-12-28T12:00:00Z");
function run(id, changes = {}) {
  return { id, status: "completed", conclusion: "success", run_attempt: 1, path: "ci.yml",
    created_at: new Date(now - 3600000 + id * 1000).toISOString(), ...changes };
}

test("samples across the day but keeps every failed and rerun attempt", () => {
  const runs = Array.from({ length: 100 }, (_, i) => run(i));
  runs.push(run(200, { conclusion: "failure" }), run(201, { run_attempt: 2 }));
  const sampled = sampleRuns(runs, 10);
  assert.equal(sampled.length, 12);
  const picked = sampled.map((r) => r.id).filter((id) => id < 100);
  assert.ok(Math.min(...picked) < 25 && Math.max(...picked) >= 75);
  // Twenty more runs later in the day replace few of the ones already read.
  const later = sampleRuns([...runs, ...Array.from({ length: 20 }, (_, i) => run(100 + i))], 10).map((r) => r.id);
  assert.ok(picked.filter((id) => later.includes(id)).length >= 7);
  assert.ok(sampled.some((r) => r.id === 200));
  assert.ok(sampled.some((r) => r.id === 201));
});

test("leaves out a scratch branch's runs, so a half-made push there isn't reported as a stall", () => {
  const branches = ["probe/refused-reads", "diag/queue", "jank-hunt/scroll", "fix/probe/x", "main", undefined];
  const sampled = sampleRuns(branches.map((head_branch, i) => run(i, { conclusion: "cancelled", run_attempt: 2, head_branch })));
  assert.deepEqual(sampled.map((r) => r.head_branch), ["fix/probe/x", "main", undefined]);
});

test("reads earlier attempts and caches completed jobs", async () => {
  const calls = [];
  const get = async (path) => {
    calls.push(path);
    if (path.includes("?created=")) return { total_count: 1, workflow_runs: [run(1, { run_attempt: 2 })] };
    return { total_count: 1, jobs: [{ id: 1, name: "test", status: "completed", conclusion: path.includes("/attempts/1/") ? "failure" : "success" }] };
  };
  const cache = {};
  const records = await readRecords("example/project", now, get, cache);
  assert.deepEqual(records.map((r) => r.attempt), [1, 2]);
  assert.equal(calls.filter((path) => path.includes("/attempts/")).length, 2);
  const firstCount = calls.length;
  await readRecords("example/project", now, get, cache);
  assert.equal(calls.length - firstCount, 2); // yesterday and today; earlier days are settled
  assert.equal(calls.filter((path) => path.includes("/attempts/")).length, 2);
});

test("refreshes old sampled day lists when short timeouts become eligible", async () => {
  const old = run(1, { created_at: new Date(now - 3 * 86400000).toISOString(), conclusion: "cancelled",
    run_started_at: new Date(now - 3 * 86400000).toISOString(), updated_at: new Date(now - 3 * 86400000 + 60000).toISOString() });
  const cache = { lists: { "example/project": { [old.created_at.slice(0, 10)]: [] } } };
  const records = await readRecords("example/project", now, async (path) => {
    if (path.includes("?created=")) {
      const runs = path.includes(old.created_at.slice(0, 10)) ? [old] : [];
      return { total_count: runs.length, workflow_runs: runs };
    }
    return { total_count: 1, jobs: [{ id: 1, name: "test", status: "completed", conclusion: "cancelled", steps: [] }] };
  }, cache);
  assert.equal(records.length, 1);
  assert.equal(cache.lists.version, 2);
});

test("refuses an incomplete run listing", async () => {
  await assert.rejects(runsInRange("example/project", now - 10000, now, async () => ({
    total_count: 2, workflow_runs: [run(1)],
  })), /incomplete|changed/);
});

test("refuses shifted pages and changes in the reported count", async () => {
  const first = Array.from({ length: 100 }, (_, i) => run(i));
  await assert.rejects(runsInRange("example/project", now - 10000, now, async (path) =>
    path.endsWith("page=1") ? { total_count: 101, workflow_runs: first }
      : { total_count: 101, workflow_runs: [first[99]] }), /changed/);
  await assert.rejects(runsInRange("example/project", now - 10000, now, async (path) =>
    path.endsWith("page=1") ? { total_count: 101, workflow_runs: first }
      : { total_count: 100, workflow_runs: [run(101)] }), /changed/);
});

test("reads on when runs finish while the pages are read", async () => {
  const first = Array.from({ length: 100 }, (_, i) => run(i));
  const runs = await runsInRange("example/project", now - 3600000, now, async (path) =>
    path.endsWith("page=1") ? { total_count: 101, workflow_runs: first }
      : { total_count: 103, workflow_runs: [first[98], first[99], run(100)] });
  assert.equal(runs.length, 101);
});

test("does not read a skipped run unless it was rerun", () => {
  const sampled = sampleRuns([run(1, { conclusion: "skipped" }), run(2, { conclusion: "skipped", run_attempt: 2 }), run(3, { conclusion: "cancelled" })]);
  assert.deepEqual(sampled.map((r) => r.id), [2, 3]);
});

// The shape GitHub gave for a checkout that hung to its job's 10-minute limit: cancelled, never timed_out.
test("counts a cancelled job as out of time only when its annotation says so", async () => {
  const step = { name: "Checkout", status: "completed", conclusion: "cancelled", number: 2 };
  const job = (id) => ({ id, name: `job ${id}`, status: "completed", conclusion: "cancelled", steps: [step], runner_name: "x" });
  const asked = [];
  const records = await readRecords("example/project", now, async (path) => {
    if (path.includes("?created=")) return { total_count: 1, workflow_runs: [run(1, { conclusion: "cancelled", repository: {} })] };
    if (path.includes("/jobs?")) return { total_count: 3, jobs: [job(7), job(8), { ...job(9), steps: [] }] };
    asked.push(path);
    return [{ message: path.includes("/7/") ? "The job has exceeded the maximum execution time of 10m0s" : "The operation was canceled." }];
  });
  assert.deepEqual(records.map((r) => r.job.conclusion), ["timed_out", "cancelled", "cancelled"]);
  assert.equal(records[0].job.timeoutLimit, 600);
  assert.deepEqual(asked, [7, 8].map((id) => `/repos/example/project/check-runs/${id}/annotations?per_page=100`));
  assert.deepEqual(Object.keys(records[0].run), ["id", "path", "created_at", "html_url"]);
});

test("reads timeout limits from annotations and refreshes old cached timeouts", async () => {
  const cache = { "example/project/1/1": [{ job: { conclusion: "timed_out" } }] };
  const step = { name: "Run tests", status: "completed", conclusion: "cancelled" };
  const records = await readRecords("example/project", now, async (path) => {
    if (path.includes("?created=")) return { total_count: 1, workflow_runs: [run(1, { conclusion: "cancelled" })] };
    if (path.includes("/jobs?")) return { total_count: 5, jobs: [1, 2, 3, 4, 5].map((id) => ({ id, name: `job ${id}`, status: "completed", conclusion: "cancelled", steps: [step] })) };
    const messages = ["The job has exceeded the maximum execution time of 30m0s", "The job has exceeded the maximum execution time of 2h0m0s", "The job has exceeded the maximum execution time", "The job has exceeded the maximum execution time of 1 hour 30 minutes", "The job has exceeded the maximum execution time of 30 minutes"];
    return [{ message: messages[Number(path.match(/check-runs\/(\d+)/)[1]) - 1] }];
  }, cache);
  assert.deepEqual(records.map((r) => r.job.timeoutLimit), [1800, 7200, null, 5400, 1800]);
  assert.deepEqual(cache["example/project/1/1"].map((r) => r.job.timeoutLimit), [1800, 7200, null, 5400, 1800]);
});

test("overlaps split ranges so boundary runs cannot fall through", async () => {
  const paths = [];
  const get = async (path) => {
    const range = decodeURIComponent(path.match(/created=([^&]+)/)[1]);
    paths.push(range);
    if (paths.length === 1) return { total_count: 1001, workflow_runs: [] };
    return { total_count: 1, workflow_runs: [run(1, { created_at: new Date(now - 5000).toISOString() })] };
  };
  assert.equal((await runsInRange("example/project", now - 10000, now, get)).length, 1);
  assert.equal(paths[1].split("..")[1], paths[2].split("..")[0]);
});

test("reads completed runs on fixed UTC-day intervals across all event types", async () => {
  let request;
  await runsInRange("example/project", now - 10000, now, async (path) => {
    request = path;
    return { total_count: 0, workflow_runs: [] };
  });
  assert.ok(request.includes("status=completed"));
  assert.ok(decodeURIComponent(request).includes("created=2026-12-28T00:00:00Z..2026-12-28T23:59:59Z"));
  assert.ok(!request.includes("event="));
});

test("does not cache incomplete jobs", async () => {
  const cache = {};
  await assert.rejects(readRecords("example/project", now, async (path) => path.includes("?created=")
    ? { total_count: 1, workflow_runs: [run(1)] } : { total_count: 2, jobs: [{ id: 1, name: "test", status: "completed" }] }, cache), /incomplete/);
  assert.deepEqual(Object.keys(cache), ["lists"]);
});

test("one unfinished job in a finished run doesn't stop the repository, and isn't cached while it's recent", async () => {
  const cache = {};
  const listing = (runs) => ({ total_count: runs.length, workflow_runs: runs });
  const old = run(2, { created_at: new Date(now - 3 * 86400000).toISOString() });
  const records = await readRecords("example/project", now, async (path) => path.includes("?created=")
    ? listing([run(1), old].filter((r) => path.includes(r.created_at.slice(0, 10))))
    : { total_count: 2, jobs: [{ id: 1, name: "stuck", status: "queued" }, { id: 2, name: "test", status: "completed", conclusion: "success" }] }, cache);
  assert.deepEqual(records.map((r) => r.job.name), ["test", "test"]);
  assert.deepEqual(Object.keys(cache).filter((k) => k !== "lists"), ["example/project/2/1"]);
});

test("keeps a failed or cancelled run long enough for a one-minute job limit", () => {
  const lasting = (seconds) => ({ run_started_at: new Date(now).toISOString(), updated_at: new Date(now + seconds * 1000).toISOString() });
  const sampled = sampleRuns([
    run(1, { conclusion: "cancelled", ...lasting(59) }), run(2, { conclusion: "failure", ...lasting(60) }),
    run(3, { conclusion: "failure", run_attempt: 2, ...lasting(20) }), run(4, lasting(20)),
    run(5, { conclusion: "cancelled", ...lasting(60) }),
  ]);
  assert.deepEqual(sampled.map((r) => r.id).sort(), [2, 3, 4, 5]);
});

test("lists the runs again when a rerun shortens the list mid-read", async () => {
  const first = Array.from({ length: 100 }, (_, i) => run(i));
  let listings = 0;
  const runs = await runsInRange("example/project", now - 3600000, now, async (path) => {
    if (path.endsWith("page=1")) listings++;
    return path.endsWith("page=1") ? { total_count: listings === 1 ? 102 : 101, workflow_runs: first } : { total_count: 101, workflow_runs: [run(100)] };
  });
  assert.equal(listings, 2);
  assert.equal(runs.length, 101);
});

test("never caches a duplicated job page", async () => {
  const cache = {};
  const jobs = Array.from({ length: 100 }, (_, id) => ({ id, status: "completed" }));
  await assert.rejects(readRecords("example/project", now, async (path) => {
    if (path.includes("?created=")) return { total_count: 1, workflow_runs: [run(1)] };
    return { total_count: 101, jobs: path.endsWith("page=1") ? jobs : [jobs[99]] };
  }, cache), /changed/);
  assert.deepEqual(Object.keys(cache), ["lists"]);
});
