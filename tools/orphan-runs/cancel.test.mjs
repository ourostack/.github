import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { orphanRuns, run, runOrSkip } from "./cancel.mjs";

const q = (...oids) => JSON.stringify({ data: { repository: { mergeQueue: { entries: { nodes: oids.map((oid) => ({ headCommit: { oid } })) } } } } });
const mk = (id, sha, branch = "gh-readonly-queue/main/pr-1-x") => ({ id, name: "App", head_sha: sha, head_branch: branch });

test("the reusable cleanup does not replace pending jobs in a concurrency group", () => {
  const workflow = readFileSync(new URL("../../.github/workflows/orphan-runs-reusable.yml", import.meta.url), "utf8");
  assert.doesNotMatch(workflow, /^\s*concurrency:/m);
});

test("orphanRuns keeps live groups and non-queue runs, and leaves all alone when the queue is empty", () => {
  const runs = [mk(1, "live"), mk(2, "gone"), mk(3, "gone", "main")];
  assert.deepEqual(orphanRuns(runs, ["live"]).map((r) => r.id), [2]);
  assert.deepEqual(orphanRuns(runs, []), []);
});

test("run cancels only the orphans, and a dry run cancels nothing", () => {
  const posts = [];
  const call = (args) => {
    if (args[1] === "graphql") return q("live");
    if (args.includes("POST")) return posts.push(args.at(-1)), "{}";
    return JSON.stringify({ workflow_runs: args[1].includes("status=queued") ? [mk(1, "live"), mk(2, "gone")] : [mk(3, "gone2")] });
  };
  const logs = [];
  assert.deepEqual(run({ repo: "o/r", call, log: (m) => logs.push(m), dryRun: true }), { cancelled: 0, failed: 0 });
  assert.equal(posts.length, 0);
  assert.deepEqual(run({ repo: "o/r", call, log() {} }), { cancelled: 2, failed: 0 });
  assert.deepEqual(posts, ["repos/o/r/actions/runs/2/force-cancel", "repos/o/r/actions/runs/3/force-cancel"]);
});

test("a dropped group's run is found however many newer runs are waiting", () => {
  const waiting = [...Array.from({ length: 199 }, (_, i) => mk(1000 - i, "live")), mk(8, "gone"), mk(7, "gone")];
  const posts = [];
  const call = (args) => {
    if (args[1] === "graphql") return q("live");
    if (args.includes("POST")) return posts.push(args.at(-1)), "{}";
    const asked = new URL(args[1], "https://api.github.com/").searchParams;
    // A new run joins between two pages, so each page starts with the last run of the one before.
    const from = (Number(asked.get("page") ?? 1) - 1) * 99;
    const all = asked.get("status") === "queued" ? waiting : [];
    return JSON.stringify({ total_count: all.length, workflow_runs: all.slice(from, from + 100) });
  };
  run({ repo: "o/r", call, log() {} });
  assert.deepEqual(posts, ["repos/o/r/actions/runs/8/force-cancel", "repos/o/r/actions/runs/7/force-cancel"]);
});

test("a run GitHub won't force is cancelled the ordinary way", () => {
  const posts = [];
  const call = (args) => {
    if (args[1] === "graphql") return q("live");
    if (!args.includes("POST")) return JSON.stringify({ workflow_runs: args[1].includes("status=queued") ? [mk(2, "gone")] : [] });
    posts.push(args.at(-1));
    if (args.at(-1).endsWith("/force-cancel")) throw Object.assign(new Error("x"), { stderr: "gh: Conflict (HTTP 409)" });
    return "{}";
  };
  assert.deepEqual(run({ repo: "o/r", call, log() {} }), { cancelled: 1, failed: 0 });
  assert.deepEqual(posts, ["repos/o/r/actions/runs/2/force-cancel", "repos/o/r/actions/runs/2/cancel"]);
});

test("an entry that joins the queue between the two reads keeps its run", () => {
  let joined = false;
  const posts = [];
  const call = (args) => {
    const now = joined;
    joined = true;
    if (args[1] === "graphql") return now ? q("ahead", "new") : q("ahead");
    if (args.includes("POST")) return posts.push(args.at(-1)), "{}";
    return JSON.stringify({ workflow_runs: now ? [mk(1, "new")] : [] });
  };
  run({ repo: "o/r", call, log() {} });
  assert.deepEqual(posts, []);
});

test("a failed cancel is counted and reported as an error", () => {
  const logs = [];
  const call = (args) => {
    if (args[1] === "graphql") return q("live");
    if (args.includes("POST")) throw Object.assign(new Error("x"), { stderr: "HTTP 403" });
    return JSON.stringify({ workflow_runs: [mk(2, "gone")] });
  };
  assert.equal(run({ repo: "o/r", call, log: (m) => logs.push(m) }).failed, 2);
  assert.match(logs[0], /^::error/);
});

test("a run that finished first or is already being cancelled is no failure, and any other refusal is", () => {
  const refuse = (stderr) => (args) => {
    if (args[1] === "graphql") return q("live");
    if (args.includes("POST")) throw Object.assign(new Error("x"), { stderr });
    return JSON.stringify({ workflow_runs: args[1].includes("status=queued") ? [mk(2, "gone")] : [] });
  };
  assert.equal(run({ repo: "o/r", call: refuse("gh: Cannot cancel a workflow run that is completed. (HTTP 409)"), log() {} }).failed, 0);
  // GitHub's answer when two cancels for one run overlap.
  assert.equal(run({ repo: "o/r", call: refuse("gh: Cannot cancel a workflow run that is not in progress. (HTTP 409)"), log() {} }).failed, 0);
  assert.equal(run({ repo: "o/r", call: refuse("gh: Cannot cancel a workflow re-run that has not yet queued. (HTTP 409)"), log() {} }).failed, 1);
});

test("overlapping cleanups can cancel the same orphan without failing or touching a live run", () => {
  const posts = [];
  let other;
  const call = (args) => {
    if (args[1] === "graphql") return q("live");
    if (!args.includes("POST")) {
      return JSON.stringify({ workflow_runs: args[1].includes("status=queued") ? [mk(1, "live"), mk(2, "gone")] : [] });
    }
    posts.push(args.at(-1));
    if (posts.length === 1) {
      other = run({ repo: "o/r", call, log() {} });
      throw Object.assign(new Error("x"), { stderr: "gh: Cannot cancel a workflow run that is completed. (HTTP 409)" });
    }
    return "{}";
  };
  assert.deepEqual(run({ repo: "o/r", call, log() {} }), { cancelled: 0, failed: 0 });
  assert.deepEqual(other, { cancelled: 1, failed: 0 });
  assert.deepEqual(posts, ["repos/o/r/actions/runs/2/force-cancel", "repos/o/r/actions/runs/2/force-cancel"]);
});

test("a spent API allowance skips the run with a warning, whichever call it refuses, and any other refusal to list still fails it", () => {
  const refuse = (stderr) => () => {
    throw Object.assign(new Error("x"), { stderr });
  };
  const logs = [];
  const spent = refuse("gh: API rate limit exceeded for installation. (HTTP 403)");
  assert.deepEqual(runOrSkip({ repo: "o/r", call: spent, log: (m) => logs.push(m) }), { cancelled: 0, failed: 0 });
  assert.match(logs[0], /^::warning.*rate limit/);
  const spentOnCancel = (args) => {
    if (args.includes("POST")) return spent();
    return args[1] === "graphql" ? q("live") : JSON.stringify({ workflow_runs: [mk(2, "gone")] });
  };
  assert.equal(runOrSkip({ repo: "o/r", call: spentOnCancel, log() {} }).failed, 0);
  assert.throws(() => runOrSkip({ repo: "o/r", call: refuse("gh: Resource not accessible by integration (HTTP 403)"), log() {} }));
});
