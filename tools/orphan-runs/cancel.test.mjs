import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { orphanRuns, run, runOrSkip } from "./cancel.mjs";

const branch = (sha, queue = "main") => ({ ref: `refs/heads/gh-readonly-queue/${queue}/pr-1-x`, object: { sha } });
const q = (...shas) => JSON.stringify(shas.map((sha) => branch(sha)));
const asksGroups = (args) => args[1].endsWith("/git/matching-refs/heads/gh-readonly-queue/");
const inOrder = () => 0;
const mk = (id, sha, branch = "gh-readonly-queue/main/pr-1-x") => ({ id, name: "App", head_sha: sha, head_branch: branch });

test("the reusable cleanup does not replace pending jobs in a concurrency group", () => {
  const workflow = readFileSync(new URL("../../.github/workflows/orphan-runs-reusable.yml", import.meta.url), "utf8");
  assert.doesNotMatch(workflow, /^\s*concurrency:/m);
});

test("orphanRuns keeps live groups in every branch's queue, and runs that aren't a queue's", () => {
  const release = "gh-readonly-queue/release/1/pr-1-x";
  const runs = [mk(1, "live"), mk(2, "gone"), mk(3, "gone", "main"), mk(4, "other", release), mk(5, "gone", release)];
  assert.deepEqual(orphanRuns(runs, [branch("live"), branch("other", "release/1")]).map((r) => r.id), [2, 5]);
  assert.deepEqual(orphanRuns(runs, []).map((r) => r.id), [1, 2, 4, 5], "empty queues hold no groups");
});

test("run cancels only the orphans, and a dry run cancels nothing", () => {
  const posts = [];
  const call = (args) => {
    if (asksGroups(args)) return q("live");
    if (args.includes("POST")) return posts.push(args.at(-1)), "{}";
    return JSON.stringify({ workflow_runs: args[1].includes("status=queued") ? [mk(1, "live"), mk(2, "gone")] : args[1].includes("in_progress") ? [mk(3, "gone2"), mk(2, "gone")] : [mk(4, "gone3")] });
  };
  const logs = [];
  assert.deepEqual(run({ repo: "o/r", call, log: (m) => logs.push(m), dryRun: true }), { cancelled: 0, failed: 0 });
  assert.equal(posts.length, 0);
  assert.deepEqual(run({ repo: "o/r", call, log() {}, random: inOrder }), { cancelled: 3, failed: 0 });
  assert.deepEqual(posts, [2, 3, 4].map((id) => `repos/o/r/actions/runs/${id}/force-cancel`));
});

test("a dropped group's run is found however many newer runs are waiting", () => {
  const waiting = [...Array.from({ length: 199 }, (_, i) => mk(1000 - i, "live")), mk(8, "gone"), mk(7, "gone")];
  const posts = [];
  const call = (args) => {
    if (asksGroups(args)) return q("live");
    if (args.includes("POST")) return posts.push(args.at(-1)), "{}";
    const asked = new URL(args[1], "https://api.github.com/").searchParams;
    // A new run joins between two pages, so each page starts with the last run of the one before.
    const from = (Number(asked.get("page") ?? 1) - 1) * 99;
    const all = asked.get("status") === "queued" ? waiting : [];
    return JSON.stringify({ total_count: all.length, workflow_runs: all.slice(from, from + 100) });
  };
  run({ repo: "o/r", call, log() {}, random: inOrder });
  assert.deepEqual(posts, ["repos/o/r/actions/runs/8/force-cancel", "repos/o/r/actions/runs/7/force-cancel"]);
});

test("a run GitHub won't force is cancelled the ordinary way", () => {
  const posts = [];
  const call = (args) => {
    if (asksGroups(args)) return q("live");
    if (!args.includes("POST")) return JSON.stringify({ workflow_runs: args[1].includes("status=queued") ? [mk(2, "gone")] : [] });
    posts.push(args.at(-1));
    if (args.at(-1).endsWith("/force-cancel")) throw Object.assign(new Error("x"), { stderr: "gh: Conflict (HTTP 409)" });
    return "{}";
  };
  assert.deepEqual(run({ repo: "o/r", call, log() {}, random: inOrder }), { cancelled: 1, failed: 0 });
  assert.deepEqual(posts, ["repos/o/r/actions/runs/2/force-cancel", "repos/o/r/actions/runs/2/cancel"]);
});

// A repository's runs as cleanups change them: a forced run ends at once, and a list's pages are read one call at a time.
function repository(runs, { live = ["live"], during = () => {} } = {}) {
  const world = { runs: [...runs], calls: 0, posts: [] };
  world.call = (args) => {
    world.calls++;
    during(world, args);
    if (asksGroups(args)) return q(...live);
    if (args.includes("POST")) {
      const id = Number(args.at(-1).split("/").at(-2));
      if (!world.runs.some((r) => r.id === id)) throw Object.assign(new Error("x"), { stderr: "gh: Cannot cancel a workflow run that is completed. (HTTP 409)" });
      world.runs = world.runs.filter((r) => r.id !== id);
      world.posts.push(id);
      return "{}";
    }
    const asked = new URL(args[1], "https://api.github.com/").searchParams;
    const all = world.runs.filter((r) => (r.status ?? "queued") === asked.get("status"));
    const from = (Number(asked.get("page")) - 1) * 100;
    return JSON.stringify({ total_count: all.length, workflow_runs: all.slice(from, from + 100) });
  };
  return world;
}

test("a run that moves to a page already read is found on the next look", () => {
  const live = Array.from({ length: 100 }, (_, i) => mk(1000 - i, "live"));
  const world = repository([...live, mk(8, "gone"), mk(7, "gone")], {
    during: (w, args) => { if (args[1].endsWith("status=queued&per_page=100&page=2") && w.runs.length === 102) w.runs.shift(); },
  });
  run({ repo: "o/r", call: world.call, log() {}, random: inOrder });
  assert.deepEqual(world.posts, [7, 8]);
});

test("a dozen cleanups at once stop every dropped run without spending the repository's allowance", () => {
  const orphans = Array.from({ length: 100 }, (_, i) => mk(i + 100, "gone"));
  const world = repository([mk(1, "live"), ...orphans]);
  let seed = 7;
  const random = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  // Each starts when the one before it is about to stop its first run, so all twelve have listed every dropped run.
  const cleanup = (more) => {
    let started = false;
    const call = (args) => {
      if (args.includes("POST") && !started) {
        started = true;
        if (more) cleanup(more - 1);
      }
      return world.call(args);
    };
    run({ repo: "o/r", call, log() {}, random });
  };
  cleanup(11);
  assert.deepEqual(world.runs.map((r) => r.id), [1]);
  assert.ok(world.calls < 500, `${world.calls} calls`);
});

test("a cleanup never stops itself, wherever it is among the orphans", () => {
  for (const at of [0, 1, 2]) {
    const runs = [mk(2, "gone"), mk(3, "gone")];
    runs.splice(at, 0, { ...mk(9, "gone"), status: "in_progress" });
    const world = repository(runs);
    run({ repo: "o/r", call: world.call, log() {}, self: "9" });
    assert.deepEqual(world.runs.map((r) => r.id), [9]);
  }
});

test("GitHub's own trouble is a warning, and the other orphans are still tried", () => {
  for (const trouble of ["gh: Bad Gateway (HTTP 502)", "error connecting to api.github.com\ncheck your internet connection or https://githubstatus.com", "gh: Something went wrong while executing your query.", "stream error: stream ID 1; INTERNAL_ERROR; received from peer", "Post \"https://api.github.com\": net/http: TLS handshake timeout"]) {
    const fail = () => { throw Object.assign(new Error("x"), { stderr: trouble }); };
    const posts = [];
    const logs = [];
    const during = (step) => (args) => {
      if (asksGroups(args)) return step === "queue" ? fail() : q("live");
      if (!args.includes("POST")) return step === "list" ? fail() : JSON.stringify({ workflow_runs: args[1].includes("status=queued") ? [mk(2, "gone"), mk(3, "gone")] : [] });
      posts.push(args.at(-1));
      return args.at(-1).includes("/2/") ? fail() : "{}";
    };
    for (const step of ["list", "queue"]) assert.deepEqual(runOrSkip({ repo: "o/r", call: during(step), log: (m) => logs.push(m), random: inOrder }), { cancelled: 0, failed: 0 });
    assert.deepEqual(runOrSkip({ repo: "o/r", call: during("cancel"), log: (m) => logs.push(m), random: inOrder }), { cancelled: 1, failed: 0 });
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
    if (asksGroups(args)) return now ? q("ahead", "new") : q("ahead");
    if (args.includes("POST")) return posts.push(args.at(-1)), "{}";
    return JSON.stringify({ workflow_runs: now ? [mk(1, "new")] : [] });
  };
  run({ repo: "o/r", call, log() {}, random: inOrder });
  assert.deepEqual(posts, []);
});

test("a failed cancel is counted and reported as an error", () => {
  const logs = [];
  const call = (args) => {
    if (asksGroups(args)) return q("live");
    if (args.includes("POST")) throw Object.assign(new Error("x"), { stderr: "HTTP 403" });
    return JSON.stringify({ workflow_runs: [mk(2, "gone")] });
  };
  assert.equal(run({ repo: "o/r", call, log: (m) => logs.push(m), random: inOrder }).failed, 1);
  assert.match(logs[0], /^::error/);
});

test("a run that finished first or is already being cancelled is no failure, and any other refusal is", () => {
  const refuse = (stderr) => (args) => {
    if (asksGroups(args)) return q("live");
    if (args.includes("POST")) throw Object.assign(new Error("x"), { stderr });
    return JSON.stringify({ workflow_runs: args[1].includes("status=queued") ? [mk(2, "gone")] : [] });
  };
  assert.equal(run({ repo: "o/r", call: refuse("gh: Cannot cancel a workflow run that is completed. (HTTP 409)"), log() {}, random: inOrder }).failed, 0);
  // GitHub's answer when two cancels for one run overlap.
  assert.equal(run({ repo: "o/r", call: refuse("gh: Cannot cancel a workflow run that is not in progress. (HTTP 409)"), log() {}, random: inOrder }).failed, 0);
  assert.equal(run({ repo: "o/r", call: refuse("gh: Cannot cancel a workflow re-run that has not yet queued. (HTTP 409)"), log() {}, random: inOrder }).failed, 1);
});

test("overlapping cleanups can cancel the same orphan without failing or touching a live run", () => {
  const posts = [];
  let other;
  const call = (args) => {
    if (asksGroups(args)) return q("live");
    if (!args.includes("POST")) {
      return JSON.stringify({ workflow_runs: args[1].includes("status=queued") ? [mk(1, "live"), mk(2, "gone")] : [] });
    }
    posts.push(args.at(-1));
    if (posts.length === 1) {
      other = run({ repo: "o/r", call, log() {}, random: inOrder });
      throw Object.assign(new Error("x"), { stderr: "gh: Cannot cancel a workflow run that is completed. (HTTP 409)" });
    }
    return "{}";
  };
  assert.deepEqual(run({ repo: "o/r", call, log() {}, random: inOrder }), { cancelled: 0, failed: 0 });
  assert.deepEqual(other, { cancelled: 1, failed: 0 });
  assert.deepEqual(posts, ["repos/o/r/actions/runs/2/force-cancel", "repos/o/r/actions/runs/2/force-cancel"]);
});

test("a spent API allowance skips the run with a warning, whichever call it refuses, and any other refusal to list still fails it", () => {
  const refuse = (stderr) => () => {
    throw Object.assign(new Error("x"), { stderr });
  };
  const logs = [];
  const spent = refuse("gh: API rate limit exceeded for installation. (HTTP 403)");
  assert.deepEqual(runOrSkip({ repo: "o/r", call: spent, log: (m) => logs.push(m), random: inOrder }), { cancelled: 0, failed: 0 });
  assert.match(logs[0], /^::warning.*rate limit/);
  const spentOnCancel = (args) => {
    if (args.includes("POST")) return spent();
    return asksGroups(args) ? q("live") : JSON.stringify({ workflow_runs: [mk(2, "gone")] });
  };
  assert.equal(runOrSkip({ repo: "o/r", call: spentOnCancel, log() {}, random: inOrder }).failed, 0);
  assert.throws(() => runOrSkip({ repo: "o/r", call: refuse("gh: Resource not accessible by integration (HTTP 403)"), log() {}, random: inOrder }));
});
