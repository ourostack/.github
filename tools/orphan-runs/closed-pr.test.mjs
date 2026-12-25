import { test } from "node:test";
import assert from "node:assert/strict";
import { closedRuns, run } from "./closed-pr.mjs";

const mk = (id, over = {}) => ({ id, name: "CI", event: "pull_request", status: "queued", head_branch: "fix", path: ".github/workflows/ci.yml",
  head_repository: { full_name: "o/r" }, created_at: "2026-12-25T15:00:00Z", ...over });
const closed = { repo: "o/r", ownRun: 9, closedAt: "2026-12-25T15:41:25Z" };
const ids = (runs, over) => closedRuns(runs, { ...closed, ...over }).map((r) => r.id);

test("only the closed pull request's own unfinished runs, made before it closed", () => {
  assert.deepEqual(ids([mk(1), mk(2, { status: "in_progress" }), mk(3, { status: "pending" })]), [1, 2, 3]);
  assert.deepEqual(ids([mk(4, { status: "completed" }), mk(9), mk(5, { head_repository: { full_name: "fork/r" } }), mk(6, { head_repository: null }),
    mk(7, { created_at: "2026-12-25T15:41:30Z" }), mk(8, { event: "push" }), mk(10, { created_at: closed.closedAt }),
    mk(11, { run_started_at: "2026-12-25T16:00:00Z" })]), []);
});

test("a run started by hand only when its workflow is named, so a release on the branch goes on", () => {
  const runs = [mk(1, { event: "workflow_dispatch" }), mk(2, { event: "workflow_dispatch", path: ".github/workflows/release.yml" }),
    mk(3, { event: "workflow_dispatch", path: ".github/workflows/ci.yml@refs/heads/fix" }), mk(4, { event: "schedule" })];
  assert.deepEqual(ids(runs), []);
  assert.deepEqual(ids(runs, { dispatched: ["ci.yml"] }), [1, 3]);
});

test("a kept workflow's run finishes", () => {
  const runs = [mk(1), mk(2, { path: ".github/workflows/two-phones.yml" }), mk(3, { event: "workflow_dispatch", path: ".github/workflows/two-phones.yml@refs/heads/fix" })];
  assert.deepEqual(ids(runs, { dispatched: ["two-phones.yml"] }), [1, 2, 3]);
  assert.deepEqual(ids(runs, { dispatched: ["two-phones.yml"], keep: ["two-phones.yml"] }), [1]);
  const cancelled = [];
  const call = (args) => (args.includes("POST") ? cancelled.push(args.at(-1)) : args.at(-1).includes("/pulls?") ? "[]" : JSON.stringify({ workflow_runs: runs.slice(0, 2) }));
  run({ ...closed, branch: "fix", number: 7, keep: ["two-phones.yml"], call, log: () => {} });
  assert.deepEqual(cancelled, ["repos/o/r/actions/runs/1/cancel"]);
});

test("it asks for the branch's runs, cancels them, and takes one that just finished as done", () => {
  const calls = [];
  const call = (args) => {
    calls.push(args.at(-1));
    if (args.includes("POST")) {
      if (args.at(-1).includes("/2/")) throw Object.assign(new Error("x"), { stderr: "gh: Cannot cancel a workflow run that is completed. (HTTP 409)" });
      if (args.at(-1).includes("/3/")) throw Object.assign(new Error("x"), { stderr: "gh: Forbidden (HTTP 403)" });
      return "{}";
    }
    if (args.at(-1).includes("/pulls?")) return JSON.stringify([{ number: 7 }]);
    return JSON.stringify({ workflow_runs: args.at(-1).includes("event=pull_request") ? [mk(1), mk(2), mk(3)] : [mk(4, { event: "workflow_dispatch" })] });
  };
  const logs = [];
  const options = { ...closed, branch: "a/b&c", number: 7, dispatched: ["ci.yml"], call, log: (m) => logs.push(m) };
  assert.deepEqual(run({ ...options, dryRun: true }), { cancelled: 0, failed: 0 });
  assert.equal(calls.shift(), "repos/o/r/pulls?state=open&head=o:a%2Fb%26c");
  assert.deepEqual(calls.splice(0), ["pull_request", "workflow_dispatch"].map((e) => `repos/o/r/actions/runs?event=${e}&branch=a%2Fb%26c&per_page=100`));
  assert.deepEqual(run(options), { cancelled: 2, failed: 1 });
  assert.deepEqual(calls.slice(3), [1, 2, 3, 4].map((id) => `repos/o/r/actions/runs/${id}/cancel`));
  assert.ok(logs.some((m) => m.includes("run 2") && m.endsWith("had already finished")));
  calls.length = 0;
  run({ ...options, dispatched: [] });
  assert.ok(!calls.some((c) => c.includes("event=workflow_dispatch")));
  assert.ok(logs.some((m) => m.startsWith("::error") && m.includes("run 3")));
});

test("nothing is cancelled while another pull request is open from the same branch", () => {
  const call = (args) => {
    assert.match(args.at(-1), /\/pulls\?/);
    return JSON.stringify([{ number: 12 }]);
  };
  const logs = [];
  assert.deepEqual(run({ ...closed, branch: "fix", number: 7, call, log: (m) => logs.push(m) }), { cancelled: 0, failed: 0 });
  assert.match(logs[0], /#12 is open from the same branch/);
});
