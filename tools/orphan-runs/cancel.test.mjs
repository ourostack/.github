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
  assert.deepEqual(orphanRuns(runs, { main: ["live"] }).map((r) => r.id), [2]);
  assert.deepEqual(orphanRuns(runs, { main: [] }), []);
  assert.deepEqual(orphanRuns(runs, { release: ["live"] }), [], "another branch's queue says nothing about this one");
});

test("run cancels only the orphans, and a dry run cancels nothing", () => {
  const posts = [];
  const call = (args) => {
    if (args[1] === "graphql") return q("live");
    if (args.includes("POST")) return posts.push(args.at(-1)), "{}";
    return JSON.stringify({ workflow_runs: args[1].includes("status=queued") ? [mk(1, "live"), mk(2, "gone")] : args[1].includes("in_progress") ? [mk(3, "gone2"), mk(2, "gone")] : [mk(4, "gone3")] });
  };
  const logs = [];
  assert.deepEqual(run({ repo: "o/r", call, log: (m) => logs.push(m), dryRun: true }), { cancelled: 0, failed: 0 });
  assert.equal(posts.length, 0);
  assert.deepEqual(run({ repo: "o/r", call, log() {} }), { cancelled: 3, failed: 0 });
  assert.deepEqual(posts, [2, 3, 4].map((id) => `repos/o/r/actions/runs/${id}/force-cancel`));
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

test("a live group is safe wherever it stands in the queue, and in every branch's queue", () => {
  const queues = { main: [["first"], ["far down"]], "release/1": [["other"]] };
  const posts = [];
  const call = (args) => {
    if (args.includes("POST")) return posts.push(args.at(-1)), "{}";
    if (args[1] !== "graphql") {
      return JSON.stringify({ workflow_runs: args[1].includes("status=queued") ? [mk(1, "far down"), mk(2, "gone"), mk(3, "other", "gh-readonly-queue/release/1/pr-2-x"), mk(4, "gone", "gh-readonly-queue/no-queue/pr-3-x")] : [] });
    }
    const given = (key) => args.find((a) => a.startsWith(`${key}=`))?.slice(key.length + 1);
    const pages = queues[given("b")];
    if (!pages) return JSON.stringify({ data: { repository: { mergeQueue: null } } });
    const page = Number(given("after") ?? 0);
    return JSON.stringify({ data: { repository: { mergeQueue: { entries: { pageInfo: { hasNextPage: page + 1 < pages.length, endCursor: String(page + 1) }, nodes: pages[page].map((oid) => ({ headCommit: { oid } })) } } } } });
  };
  run({ repo: "o/r", call, log() {} });
  assert.deepEqual(posts, ["repos/o/r/actions/runs/2/force-cancel"]);
});

test("of the cleanups a restarted queue starts, only the last group's does the work, and none stops itself", () => {
  const posts = [];
  let lists = 0;
  const call = (args) => {
    if (args[1] === "graphql") return q("g1", "g2", "g3", undefined);
    if (args.includes("POST")) return posts.push(args.at(-1)), "{}";
    lists++;
    return JSON.stringify({ workflow_runs: args[1].includes("in_progress") ? [mk(9, "g0"), mk(2, "gone")] : [] });
  };
  const cleanup = (sha, event = "merge_group") => run({ repo: "o/r", call, log() {}, self: { id: "9", event, sha, branch: "gh-readonly-queue/main/pr-9-x" } });
  for (const sha of ["g0", "g1", "g2"]) assert.deepEqual(cleanup(sha), { cancelled: 0, failed: 0 });
  assert.equal(lists, 0);
  assert.equal(cleanup("g3").cancelled, 1);
  assert.equal(cleanup("main's commit", "schedule").cancelled, 1);
  assert.deepEqual(posts, Array(2).fill("repos/o/r/actions/runs/2/force-cancel"));
});

test("GitHub's own trouble is a warning, and the other orphans are still tried", () => {
  for (const trouble of ["gh: Bad Gateway (HTTP 502)", "Post \"https://api.github.com\": net/http: TLS handshake timeout"]) {
    const fail = () => { throw Object.assign(new Error("x"), { stderr: trouble }); };
    const posts = [];
    const logs = [];
    const during = (step) => (args) => {
      if (args[1] === "graphql") return step === "queue" ? fail() : q("live");
      if (!args.includes("POST")) return step === "list" ? fail() : JSON.stringify({ workflow_runs: args[1].includes("status=queued") ? [mk(2, "gone"), mk(3, "gone")] : [] });
      posts.push(args.at(-1));
      return args.at(-1).includes("/2/") ? fail() : "{}";
    };
    for (const step of ["list", "queue"]) assert.deepEqual(runOrSkip({ repo: "o/r", call: during(step), log: (m) => logs.push(m) }), { cancelled: 0, failed: 0 });
    assert.deepEqual(runOrSkip({ repo: "o/r", call: during("cancel"), log: (m) => logs.push(m) }), { cancelled: 1, failed: 0 });
    assert.deepEqual(posts, [2, 3].map((id) => `repos/o/r/actions/runs/${id}/force-cancel`));
    assert.equal(logs.filter((l) => l.startsWith("::warning")).length, 3);
  }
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
  assert.equal(run({ repo: "o/r", call, log: (m) => logs.push(m) }).failed, 1);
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
