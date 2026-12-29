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
  assert.ok(sampled.some((r) => r.id === 5));
  assert.ok(sampled.some((r) => r.id === 95));
  assert.ok(sampled.some((r) => r.id === 200));
  assert.ok(sampled.some((r) => r.id === 201));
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
  assert.equal(calls.length - firstCount, 12);
  assert.equal(calls.filter((path) => path.includes("/attempts/")).length, 2);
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
      : { total_count: 102, workflow_runs: [run(101)] }), /changed/);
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
  assert.deepEqual(cache, {});
});

test("never caches unfinished jobs", async () => {
  const cache = {};
  await assert.rejects(readRecords("example/project", now, async (path) => path.includes("?created=")
    ? { total_count: 1, workflow_runs: [run(1)] } : { total_count: 1, jobs: [{ status: "in_progress" }] }, cache), /unfinished/);
  assert.deepEqual(cache, {});
});

test("never caches a duplicated job page", async () => {
  const cache = {};
  const jobs = Array.from({ length: 100 }, (_, id) => ({ id, status: "completed" }));
  await assert.rejects(readRecords("example/project", now, async (path) => {
    if (path.includes("?created=")) return { total_count: 1, workflow_runs: [run(1)] };
    return { total_count: 101, jobs: path.endsWith("page=1") ? jobs : [jobs[99]] };
  }, cache), /changed/);
  assert.deepEqual(cache, {});
});
