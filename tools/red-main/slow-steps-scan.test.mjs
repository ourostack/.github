import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { saveCache, scan } from "./slow-steps-scan.mjs";

test("reads earlier attempts across events and returns the recovered step", async () => {
  const now = Date.parse("2026-12-28T12:00:00Z");
  const run = { id: 21, run_attempt: 2, status: "completed", conclusion: "success",
    path: "ci.yml", created_at: "2026-12-28T11:00:00Z", html_url: "https://github.com/example/project/actions/runs/21" };
  const get = async (path) => path.includes("?created=")
    ? { total_count: 1, workflow_runs: [run] }
    : { total_count: 1, jobs: [{ id: 1, name: "test", status: "completed", conclusion: path.includes("/attempts/1/") ? "failure" : "success",
      completed_at: "2026-12-28T11:05:00Z", steps: [{ name: "Install", conclusion: path.includes("/attempts/1/") ? "failure" : "success",
        started_at: "2026-12-28T11:01:00Z", completed_at: "2026-12-28T11:02:00Z" }] }] };
  const found = await scan("example/project", now, get);
  assert.equal(found.length, 1);
  assert.equal(found[0].step, "Install");
  assert.deepEqual(found[0].kinds, ["recovered"]);
});

// Twelve usual runs and one ten times as long, the shape that opened #1134.
function slowRuns(path) {
  const now = Date.parse("2026-12-30T12:00:00Z");
  const runs = Array.from({ length: 13 }, (_, i) => ({ id: i + 1, run_attempt: 1, status: "completed", conclusion: "success", event: "dynamic",
    path, created_at: new Date(now - (40 - 3 * i) * 3600000).toISOString(), html_url: `https://github.com/example/project/actions/runs/${i + 1}` }));
  const calls = [];
  const get = async (url) => {
    calls.push(url);
    if (url.includes("?created=")) {
      const day = decodeURIComponent(url).match(/created=(\d{4}-\d\d-\d\d)/)[1];
      const listed = runs.filter((run) => run.created_at.startsWith(day));
      return { total_count: listed.length, workflow_runs: listed };
    }
    const run = runs[Number(url.match(/runs\/(\d+)\//)[1]) - 1];
    const started = Date.parse(run.created_at);
    const ended = new Date(started + (run.id === 13 ? 3000 : 300) * 1000).toISOString();
    return { total_count: 1, jobs: [{ id: run.id, name: "job", status: "completed", conclusion: "success", completed_at: ended,
      steps: [{ name: "Work", status: "completed", conclusion: "success", started_at: run.created_at, completed_at: ended }] }] };
  };
  return { now, runs, calls, get };
}

test("reports a slow step in ordinary CI, GitHub's own Pages and Dependabot runs included", async () => {
  for (const path of [".github/workflows/ci.yml", "dynamic/pages/pages-build-deployment", "dynamic/dependabot/dependabot-updates"]) {
    const { now, get } = slowRuns(path);
    assert.deepEqual((await scan("example/project", now, get)).map((e) => [e.run, e.step, e.kinds]), [[13, "Work", ["stall"]]]);
  }
});

test("scan reports a job outgrowing its time limit from recorded-shaped runs", async () => {
  const now = Date.parse("2026-12-31T03:00:00Z");
  // Durations and cleanup after cancellation are from recorded jobs; identifiers and extra runs are fictional.
  const runs = Array.from({ length: 13 }, (_, i) => {
    const start = now - (20 - i) * 3600000;
    return { id: i + 1, run_attempt: 1, status: "completed", conclusion: i < 10 ? "success" : "cancelled",
      path: "ci.yml", created_at: new Date(start).toISOString(), html_url: `https://github.com/example/project/actions/runs/${i + 1}` };
  });
  const get = async (url) => {
    if (url.includes("?created=")) {
      const day = decodeURIComponent(url).match(/created=(\d{4}-\d\d-\d\d)/)[1];
      const listed = runs.filter((run) => run.created_at.startsWith(day));
      return { total_count: listed.length, workflow_runs: listed };
    }
    if (url.includes("/annotations?")) {
      return [{ message: url.includes("/13/") ? "The operation was canceled." : "The job has exceeded the maximum execution time of 30m0s" }];
    }
    const run = runs[Number(url.match(/runs\/(\d+)\//)[1]) - 1];
    const start = Date.parse(run.created_at);
    const stopped = run.id > 10;
    const seconds = stopped ? 1805 : (run.id % 2 ? 1758 : 1707);
    const at = (seconds) => new Date(start + seconds * 1000).toISOString();
    return { total_count: 1, jobs: [{ id: run.id, name: "build (platform, component)", status: "completed",
      conclusion: run.conclusion, completed_at: at(seconds), steps: [
        { name: "Set up job", status: "completed", conclusion: "success", started_at: at(0), completed_at: at(1) },
        { name: "Test", status: "completed", conclusion: stopped ? "cancelled" : "success", started_at: at(60), completed_at: at(stopped ? 1800 : seconds - 3) },
        { name: "Complete job", status: "completed", conclusion: "success", started_at: at(seconds - 1), completed_at: at(seconds - 1) },
      ] }] };
  };
  const found = (await scan("example/project", now, get)).filter((e) => e.kinds.includes("near-limit"));
  assert.deepEqual(found.map((e) => e.run), [11, 12]);
  assert.ok(found.every((e) => e.limit === 1800 && e.jobMedian === 1732.5 && e.timeoutRuns === 2));
});

for (const agent of ["dynamic/copilot-swe-agent/copilot", "dynamic/agents/copilot-pull-request-reviewer"]) {
  test(`leaves out Copilot agent runs from ${agent}, also when an earlier scan cached them`, async () => {
    const { now, runs, calls, get } = slowRuns(agent);
    assert.deepEqual(await scan("example/project", now, get), []);
    assert.ok(calls.every((url) => url.includes("?created=")), "none of their jobs are read");

    const cache = { lists: { version: 2, "example/project": {} } };
    for (const run of runs) {
      const { id, path, created_at, html_url, run_attempt } = run;
      (cache.lists["example/project"][created_at.slice(0, 10)] ??= []).push({ id, path, created_at, html_url, run_attempt });
      const { jobs } = await get(`/repos/example/project/actions/runs/${id}/attempts/1/jobs`);
      cache[`example/project/${id}/1`] = [{ run: { id, path, created_at, html_url }, job: jobs[0], attempt: 1 }];
    }
    assert.deepEqual(await scan("example/project", now, get, cache), []);
    assert.deepEqual(Object.keys(cache), ["lists"]);
  });
}

test("rejects malformed repository names before making requests", async () => {
  await assert.rejects(scan("../project", Date.now(), () => { throw new Error("unexpected request"); }), /owner\/repository/);
});

test("saves private cache data without following a cache-file symlink", () => {
  const dir = mkdtempSync(join(tmpdir(), "slow-steps-test-"));
  try {
    const target = join(dir, "target");
    const file = join(dir, "cache");
    writeFileSync(target, "untouched");
    symlinkSync(target, file);
    saveCache(file, { sample: true });
    assert.equal(readFileSync(target, "utf8"), "untouched");
    assert.equal(readFileSync(file, "utf8"), '{"sample":true}');
    assert.equal(statSync(file).mode & 0o777, 0o600);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
