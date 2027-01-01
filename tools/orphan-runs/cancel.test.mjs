import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { orphanRuns, run } from "./cancel.mjs";

const HOUR = 3600_000;
const START = Date.parse("2026-12-30T12:00:00Z");
const PATH = ".github/workflows/orphan-runs.yml";
const at = (ms) => new Date(ms).toISOString();
const refuse = (stderr) => { throw Object.assign(new Error("Command failed"), { stderr }); };
const quiet = () => {};

const ref = (pr, sha, queue = "main") => `gh-readonly-queue/${queue}/pr-${pr}-${sha}`;
// A merge group's run. Each group here has its pull request's number in its commit.
const mk = (id, pr, over = {}) => ({ id, name: "App", status: "queued", path: ".github/workflows/app.yml", head_sha: `sha${pr}`, head_branch: ref(pr, "base", over.queue), created_at: at(START - HOUR), ...over });
const group = (pr, queue = "main") => ({ pr, queue, sha: `sha${pr}` });
const many = (n, from, pr) => Array.from({ length: n }, (_, i) => mk(from + i, typeof pr === "function" ? pr(i) : pr));

// Lets several cleanups run side by side on a clock that jumps to whatever happens next.
function clock() {
  const due = [];
  let time = START;
  let turn = 0;
  return {
    now: () => time,
    sleep: (ms) => new Promise((go) => due.push({ when: time + ms, turn: turn++, go })),
    async finish(work) {
      let done = false;
      const all = Promise.all(work).finally(() => { done = true; });
      all.catch(quiet);
      while (!done) {
        await new Promise(setImmediate);
        if (done) break;
        due.sort((a, b) => a.when - b.when || a.turn - b.turn);
        const next = due.shift();
        if (!next) throw new Error("nothing left to wait for");
        time = Math.max(time, next.when);
        next.go();
      }
      return all;
    },
  };
}

// A repository as GitHub shows it. groups: what the queues hold. branches: the groups with a branch, the same ones unless GitHub
// kept one too long. trouble(what, id, world): called for each request, to refuse it or to change the world first.
function repository({ runs = [], groups = [group(1)], branches, trouble = quiet, allowance = 1000, slow = 1 } = {}) {
  const time = clock();
  const world = { ...time, runs: [...runs], groups, branches, calls: 0, spent: 0, posts: [], logs: [], limit: allowance };
  const took = { rate: 300, list: 1100, branches: 500, entries: 700, stop: 460 };
  const ends = new Map();
  const shown = (r) => !ends.has(r.id) || ends.get(r.id) > time.now();
  world.left = () => world.runs.filter((r) => !ends.has(r.id)).map((r) => r.id);
  world.call = async (args) => {
    const url = args.find((a) => a.startsWith("repos/")) ?? args[1];
    const what = url === "rate_limit" ? "rate" : args[1] === "graphql" ? "entries" : args.includes("POST") ? "stop" : url.includes("matching-refs") ? "branches" : "list";
    await time.sleep(took[what] * slow);
    if (what === "rate") {
      trouble(what, 0, world);
      return JSON.stringify({ resources: { core: { limit: allowance, remaining: Math.max(0, world.limit - world.spent) } } });
    }
    world.calls++;
    if (what !== "entries" && ++world.spent > world.limit) refuse("gh: API rate limit exceeded for installation. (HTTP 403)");
    const id = what === "stop" ? Number(url.split("/").at(-2)) : 0;
    if (id) world.posts.push(url.split("/").slice(-2).join("/"));
    const said = trouble(what, id || url, world, args);
    if (said) return said;
    if (what === "branches") return JSON.stringify((world.branches ?? world.groups.filter((g) => !g.state)).map((g) => ({ ref: `refs/heads/${ref(g.pr, "base", g.queue)}`, object: { sha: g.sha } })));
    if (what === "entries") {
      const numbers = [...args.at(-1).matchAll(/p(\d+): pullRequest\(number: \1\)/g)].map((m) => Number(m[1]));
      const place = (g) => g && { state: g.state ?? "AWAITING_CHECKS", headCommit: g.unmade || g.state ? null : { oid: g.sha } };
      return JSON.stringify({ data: { repository: Object.fromEntries(numbers.map((n) => [`p${n}`, { mergeQueueEntry: place(world.groups.find((g) => g.pr === n)) ?? null }])) } });
    }
    if (what === "stop") {
      if (ends.has(id)) refuse("gh: Cannot cancel a workflow run that is completed. (HTTP 409)");
      // GitHub goes on listing a run it has just stopped for a few seconds.
      ends.set(id, time.now() + 5000);
      return "{}";
    }
    const asked = new URL(url, "https://api.github.com/").searchParams;
    const all = world.runs.filter((r) => shown(r) && r.status === asked.get("status"));
    const from = (Number(asked.get("page")) - 1) * 100;
    return JSON.stringify({ total_count: all.length, workflow_runs: all.slice(from, from + 100) });
  };
  world.clean = (over = {}) => run({ repo: "o/r", path: PATH, call: world.call, now: time.now, sleep: time.sleep, log: (m) => world.logs.push(m), ...over });
  world.once = async (over) => (await time.finish([world.clean(over)]))[0];
  return world;
}

test("the reusable cleanup does not replace pending jobs in a concurrency group", () => {
  const workflow = readFileSync(new URL("../../.github/workflows/orphan-runs-reusable.yml", import.meta.url), "utf8");
  assert.doesNotMatch(workflow, /^\s*concurrency:/m);
});

test("orphanRuns keeps live groups in every branch's queue, and runs that aren't a queue's", () => {
  const branches = [group(1), group(4, "release/1")].map((g) => ({ ref: `refs/heads/${ref(g.pr, "base", g.queue)}`, object: { sha: g.sha } }));
  const runs = [mk(1, 1), mk(2, 2), mk(3, 3, { head_branch: "main" }), mk(4, 4, { queue: "release/1" }), mk(5, 5, { queue: "release/1" })];
  assert.deepEqual(orphanRuns(runs, branches).map((r) => r.id), [2, 5]);
  assert.deepEqual(orphanRuns(runs, []).map((r) => r.id), [1, 2, 4, 5], "empty queues hold no groups");
});

test("run cancels only the orphans in each state, and a dry run cancels nothing", async () => {
  const runs = [mk(1, 1), mk(2, 2), mk(3, 3, { status: "in_progress" }), mk(4, 4, { status: "pending" })];
  const world = repository({ runs });
  assert.deepEqual(await world.once({ dryRun: true }), { cancelled: 0, failed: 0 });
  assert.deepEqual(world.posts, []);
  assert.deepEqual(world.logs.filter((l) => l.startsWith("would")).length, 3);
  assert.deepEqual(await world.once(), { cancelled: 3, failed: 0 });
  assert.deepEqual(world.posts.sort(), ["2/force-cancel", "3/force-cancel", "4/force-cancel"]);
});

test("a landed group's run goes on where its push uses what it builds, and a dropped one's doesn't", async () => {
  const release = { path: ".github/workflows/release.yml", workflow_id: 7 };
  const runs = [mk(1, 1, release), mk(2, 2, release), mk(3, 3, release), mk(4, 2), mk(5, 5, release)];
  const pushed = (what, url) => {
    if (what !== "list") return undefined;
    if (url.includes("event=push")) return JSON.stringify({ workflow_runs: url.includes("workflows/7/") && url.includes("head_sha=sha2&") ? [{ id: 9 }] : [] });
    return url === "repos/o/r/git/ref/heads/main" ? JSON.stringify({ object: { sha: "sha5" } }) : undefined;
  };
  const world = repository({ runs, trouble: pushed });
  assert.deepEqual(await world.once({ keep: ["release.yml"] }), { cancelled: 2, failed: 0 });
  assert.deepEqual(world.left(), [1, 2, 5], "2 landed, 5 did a moment ago, 3 was dropped, and 4 is another workflow's");
  const troubled = repository({ runs, trouble: (what, url) => url.includes?.("event=push") ? refuse("gh: HTTP 502") : undefined });
  assert.deepEqual(await troubled.once({ keep: ["release.yml"] }), { cancelled: 1, failed: 0 }, "the other workflow's run still goes");
  assert.deepEqual(troubled.left(), [1, 2, 3, 5]);
  const everywhere = repository({ runs, trouble: pushed });
  await everywhere.once();
  assert.deepEqual(everywhere.left(), [1], "a repository that names none keeps none");
});

test("a dropped group's run is found however many newer runs are waiting, and when it moves to a page already read", async () => {
  let ended = false;
  const world = repository({ runs: [...many(199, 100, 1), mk(8, 8), mk(7, 7)], trouble: (what, url, w) => {
    if (what === "list" && url.endsWith("status=queued&per_page=100&page=3") && !ended) ended = true, w.runs.splice(0, 5);
  } });
  await world.once();
  assert.deepEqual(world.left().filter((id) => id < 100), []);
  assert.equal(world.posts.length, 2);
});

test("a dropped group whose branch GitHub never deletes loses its runs, in any queue and in an empty one", async () => {
  const kept = [group(1), group(2), group(3, "release/1")];
  const runs = [mk(1, 1), mk(2, 2), mk(3, 3, { queue: "release/1" })];
  const world = repository({ runs, branches: kept });
  await world.once();
  assert.deepEqual(world.left(), [1]);
  const empty = repository({ runs, groups: [], branches: kept });
  await empty.once();
  assert.deepEqual(empty.left(), []);
});

test("a group in the queue throughout keeps its runs, however long the queue is and whatever leaves it meanwhile", async () => {
  const groups = Array.from({ length: 230 }, (_, i) => group(i + 1));
  const runs = [mk(1, 230), mk(2, 101), mk(3, 60), mk(4, 999)];
  for (const leaving of [0, 1, 3, 50]) {
    const world = repository({ runs, groups, branches: [...groups, group(999)], trouble: (what, _, w) => { if (what === "entries") w.groups = groups.slice(leaving).reverse(); } });
    await world.once();
    assert.deepEqual(world.left(), [1, 2, 3]);
  }
});

test("a pull request back in the queue: its old group's runs go, and its new group's stay", async () => {
  for (const state of ["QUEUED", "UNMERGEABLE"]) {
    const world = repository({ runs: [mk(2, 2)], groups: [group(1), { ...group(2), state }], branches: [group(1), group(2)] });
    await world.once();
    assert.deepEqual(world.left(), [], state);
  }
  const old = mk(2, 2, { head_sha: "old", head_branch: ref(2, "older") });
  for (const unmade of [true, false]) for (const minutes of [1, 20]) {
    const now = mk(3, 2, { created_at: at(START - minutes * 60_000) });
    const world = repository({ runs: [now, old], groups: [{ ...group(2), unmade }], trouble: (what) => what === "branches" && JSON.stringify([now, old].map((r) => ({ ref: `refs/heads/${r.head_branch}`, object: { sha: r.head_sha } }))) });
    await world.once();
    assert.deepEqual(world.left(), [3], `${unmade} ${minutes}`);
  }
  const alone = repository({ runs: [mk(1, 1)], groups: [{ ...group(1), unmade: true }] });
  await alone.once();
  assert.deepEqual(alone.left(), [1]);
});

test("a run whose branch exists is left alone while it is new, or when its place in the queue can't be read", async () => {
  const branches = [group(1), group(2)];
  const cases = {
    new: { runs: [mk(2, 2, { created_at: at(START - 60_000) })] },
    "no answer": { trouble: (what) => what === "entries" && JSON.stringify({ data: { repository: { p2: null } } }) },
    "refused": { trouble: (what) => { if (what === "entries") refuse("gh: Resource not accessible by integration (HTTP 403)"); } },
    "out of allowance": { trouble: (what) => { if (what === "entries") refuse("gh: API rate limit already exceeded for installation. (HTTP 403)"); } },
    "GitHub's trouble": { trouble: (what) => { if (what === "entries") refuse("gh: Bad Gateway (HTTP 502)"); } },
  };
  for (const [name, over] of Object.entries(cases)) {
    const world = repository({ runs: [mk(2, 2), mk(5, 5)].slice(over.runs ? 2 : 0), branches, ...over });
    assert.equal((await world.once()).failed, 0, name);
    assert.deepEqual(world.left(), [2], name);
  }
});

test("a group that joins between the reads keeps its run", async () => {
  const world = repository({ runs: [mk(1, 1)], trouble: (what, _, w) => {
    if (what === "branches" && w.groups.length === 1) w.groups = [group(1), group(2)], w.runs.push(mk(2, 2));
  } });
  await world.once();
  assert.deepEqual(world.left(), [1, 2]);
});

test("a cleanup never stops itself, wherever it is among the orphans", async () => {
  for (const place of [0, 1, 2]) {
    const runs = [mk(2, 2), mk(3, 3)];
    runs.splice(place, 0, mk(9, 9, { status: "in_progress", path: PATH }));
    const world = repository({ runs });
    await world.once({ self: "9" });
    assert.deepEqual(world.left(), [9]);
  }
});

// Cleanups that start `apart` seconds after each other. The first `dead` of them are listed as running and do nothing.
async function together({ cleanups, dropped, apart, dead = 0, used = 0, ...over }) {
  const helpers = Array.from({ length: cleanups }, (_, i) => mk(9000 + i, 1, { path: PATH, status: "in_progress", created_at: at(START) }));
  const world = repository({ runs: [...helpers, ...many(dropped, 100, (i) => 100 + i)], ...over });
  world.spent = used;
  const totals = await world.finish(helpers.slice(dead).map(async (h, i) => {
    await world.sleep(i * apart * 1000);
    return world.clean({ self: String(h.id) });
  }));
  return { world, left: world.left().filter((id) => id < 9000).length, totals };
}

test("a restarted queue's cleanups stop every dropped run and leave most of the API allowance", async () => {
  for (const cleanups of [12, 21]) for (const dropped of [100, 200]) for (const apart of [0, 3, 12]) {
    const { world, left, totals } = await together({ cleanups, dropped, apart });
    const name = `${cleanups} cleanups, ${dropped} runs, ${apart} s apart: ${world.calls} calls`;
    assert.equal(left, 0, name);
    assert.ok(world.calls < 700, name);
    assert.equal(totals.reduce((n, t) => n + t.cancelled, 0), dropped, name);
  }
});

test("the runs of cleanups that died are stopped by the others", async () => {
  for (const [cleanups, dead] of [[12, 1], [12, 6], [12, 11], [21, 20]]) {
    const { world, left } = await together({ cleanups, dead, dropped: 100, apart: 3 });
    assert.equal(left, 0, `${dead} of ${cleanups} dead`);
    assert.ok(world.calls < 700, `${dead} of ${cleanups} dead: ${world.calls} calls`);
  }
});

test("one cleanup ends in time whatever it finds, says what it left, and the next one goes on", async () => {
  for (const slow of [1, 3]) for (const dropped of [200, 350, 1000]) {
    const world = repository({ runs: many(dropped, 100, (i) => 100 + i), allowance: 5000, slow });
    for (let turn = 0; world.left().length > 0; turn++) {
      const [before, from] = [world.left().length, world.now()];
      const { failed } = await world.once();
      assert.equal(failed, 0);
      assert.ok(world.now() - from < 180_000, `${dropped} runs, ${slow} times slower: ${world.now() - from} ms`);
      assert.ok(world.left().length < before && turn < 40);
      if (world.left().length > 0) assert.match(world.logs.at(-2), /^::warning title=stopped early/);
    }
  }
});

test("a fifth of the API allowance is left however many cleanups there are, and the next one stops the rest", async () => {
  const rows = [[12, 200, 0, 700], [12, 200, 3, 700], [21, 200, 0, 700], [21, 200, 3, 700], [21, 200, 0, 750], [21, 1000, 0, 0], [21, 1000, 12, 0], [21, 400, 0, 0], [1, 200, 0, 0, 100], [1, 10, 0, 700], [40, 300, 1, 300], [21, 200, 0, 790], [21, 200, 0, 850]];
  for (const [cleanups, dropped, apart, used, allowance = 1000] of rows) {
    const { world, left, totals } = await together({ cleanups, dropped, apart, used, allowance });
    const name = `${cleanups} cleanups, ${dropped} runs, ${apart} s apart, ${used} used: ${world.spent} spent, ${left} left`;
    if (used <= allowance * 0.8) assert.ok(world.spent <= allowance * 0.8, name);
    else assert.deepEqual([world.spent, left], [used, dropped], name);
    assert.equal(totals.reduce((n, t) => n + t.failed, 0), 0, name);
    if (dropped === 400 || dropped === 10) assert.equal(left, 0, name);
    if (left > 0) assert.ok(world.logs.some((l) => /^::warning.*allowance/.test(l)), name);
    for (let hour = 0; world.left().some((id) => id < 9000); hour++) {
      world.spent = 0;
      await world.once({ self: "9000" });
      assert.ok(hour < 20, name);
    }
  }
});

test("an API allowance that can't be read doesn't stop the cleanup", async () => {
  const world = repository({ runs: [mk(2, 2)], trouble: (what) => { if (what === "rate") refuse("gh: Bad Gateway (HTTP 502)"); } });
  assert.deepEqual(await world.once(), { cancelled: 1, failed: 0 });
});

test("a run GitHub won't force is cancelled the ordinary way", async () => {
  const world = repository({ runs: [mk(2, 2)], trouble: (what, _, w) => { if (what === "stop" && w.posts.length === 1) refuse("gh: Conflict (HTTP 409)"); } });
  assert.deepEqual(await world.once(), { cancelled: 1, failed: 0 });
  assert.deepEqual(world.posts, ["2/force-cancel", "2/cancel"]);
});

test("GitHub's own trouble is a warning, and the other orphans are still tried", async () => {
  for (const words of ["gh: Bad Gateway (HTTP 502)", "error connecting to api.github.com\ncheck your internet connection or https://githubstatus.com", "gh: Something went wrong while executing your query.", "stream error: stream ID 1; INTERNAL_ERROR; received from peer", "Post \"https://api.github.com\": net/http: TLS handshake timeout"]) {
    for (const step of ["list", "branches"]) {
      const world = repository({ runs: [mk(2, 2)], trouble: (what) => { if (what === step) refuse(words); } });
      assert.deepEqual(await world.once(), { cancelled: 0, failed: 0 });
      assert.match(world.logs[0], /^::warning/);
    }
    const world = repository({ runs: [mk(2, 2), mk(3, 3)], trouble: (what, id) => { if (id === 2) refuse(words); } });
    assert.deepEqual(await world.once(), { cancelled: 1, failed: 0 });
    assert.equal(world.logs.filter((l) => l.startsWith("::warning")).length, 1);
  }
});

test("a call that took too long is GitHub's trouble, though it says nothing on stderr", async () => {
  const world = repository({ runs: [mk(2, 2)], trouble: (what) => { if (what === "stop") throw Object.assign(new Error("spawnSync gh ETIMEDOUT"), { stderr: "" }); } });
  assert.deepEqual(await world.once(), { cancelled: 0, failed: 0 });
  assert.ok(world.logs.some((l) => /^::warning.*ETIMEDOUT/.test(l)));
});

test("a refusal fails the check, whatever goes wrong after it", async () => {
  const denied = "gh: Resource not accessible by integration (HTTP 403)";
  for (const next of [denied, "gh: Bad Gateway (HTTP 502)", "gh: API rate limit exceeded for installation. (HTTP 403)"]) {
    const world = repository({ runs: [mk(2, 2)], trouble: (what, _, w) => { if (what === "stop") refuse(w.posts.length === 1 ? denied : next); } });
    assert.equal((await world.once()).failed, 1, next);
    assert.ok(world.logs.some((l) => l.startsWith("::error") && l.includes(denied)), next);
  }
  // One run was stopped and one refused before the allowance ran out.
  const world = repository({ runs: many(5, 2, (i) => i + 2), trouble: (what, id, w) => {
    if (what !== "stop") return;
    const tried = new Set(w.posts.map((p) => p.split("/")[0])).size;
    if (tried === 2) refuse(denied);
    if (tried > 2) refuse("gh: API rate limit exceeded for installation. (HTTP 403)");
  } });
  assert.deepEqual(await world.once(), { cancelled: 1, failed: 1 });
  assert.equal(world.logs.at(-1), "1 orphaned merge-group run cancelled.");
});

test("a run that finished first or is already being cancelled is no failure, and any other refusal is", async () => {
  const failed = async (words) => (await repository({ runs: [mk(2, 2)], trouble: (what) => { if (what === "stop") refuse(words); } }).once()).failed;
  assert.equal(await failed("gh: Cannot cancel a workflow run that is completed. (HTTP 409)"), 0);
  // GitHub's answer when two cancels for one run overlap.
  assert.equal(await failed("gh: Cannot cancel a workflow run that is not in progress. (HTTP 409)"), 0);
  assert.equal(await failed("gh: Cannot cancel a workflow re-run that has not yet queued. (HTTP 409)"), 1);
});

test("a spent API allowance only warns, whichever call it refuses, and any other refusal to list still fails it", async () => {
  for (const step of ["list", "branches", "stop"]) {
    const world = repository({ runs: [mk(2, 2)], trouble: (what) => { if (what === step) refuse("gh: API rate limit exceeded for installation. (HTTP 403)"); } });
    assert.deepEqual(await world.once(), { cancelled: 0, failed: 0 });
    assert.match(world.logs.at(-2), /^::warning.*rate limit/);
  }
  const world = repository({ runs: [mk(2, 2)], trouble: (what) => { if (what === "list") refuse("gh: Resource not accessible by integration (HTTP 403)"); } });
  await assert.rejects(world.once());
});
