import { test } from "node:test";
import assert from "node:assert/strict";
import { scan } from "./slow-steps-scan.mjs";

test("reads earlier attempts across events and returns the recovered step", async () => {
  const now = Date.parse("2026-12-28T12:00:00Z");
  const run = { id: 21, run_attempt: 2, status: "completed", conclusion: "success",
    path: "ci.yml", created_at: "2026-12-28T11:00:00Z", html_url: "https://github.com/example/project/actions/runs/21" };
  const get = async (path) => path.includes("?created=")
    ? { total_count: 1, workflow_runs: [run] }
    : { total_count: 1, jobs: [{ name: "test", status: "completed", conclusion: path.includes("/attempts/1/") ? "failure" : "success",
      completed_at: "2026-12-28T11:05:00Z", steps: [{ name: "Install", conclusion: path.includes("/attempts/1/") ? "failure" : "success",
        started_at: "2026-12-28T11:01:00Z", completed_at: "2026-12-28T11:02:00Z" }] }] };
  const found = await scan("example/project", now, get);
  assert.equal(found.length, 1);
  assert.equal(found[0].step, "Install");
  assert.deepEqual(found[0].kinds, ["recovered"]);
});

test("rejects malformed repository names before making requests", async () => {
  await assert.rejects(scan("../project", Date.now(), () => { throw new Error("unexpected request"); }), /owner\/repository/);
});
