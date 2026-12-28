import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { test } from "node:test";
import { LABEL, FRESH_MS, main } from "./queue-fixes-first.mjs";

const NOW = Date.parse("2026-12-28T03:34:00Z");
const ago = (ms) => new Date(NOW - ms).toISOString();

const HOUR = 60 * 60 * 1000;
const added = (createdAt) => ({ __typename: "AddedToMergeQueueEvent", createdAt });
const removedBy = (login, createdAt) => ({ __typename: "RemovedFromMergeQueueEvent", createdAt, actor: { login } });
const note = (head, createdAt, login = "ouro-merge-keeper") => ({ body: `Moving.\n<!-- queue-fixes-first: ${head} -->`, createdAt, author: { login } });
const fix = (number, position, extra = {}) => ({
  id: `pr${number}`, number, headRefOid: `head${number}`, baseRefName: "main", isInMergeQueue: true,
  repository: { owner: { login: "ourostack" }, name: "app" },
  labels: { nodes: [{ id: "other", name: "bug" }, { id: "L", name: LABEL }] },
  mergeQueueEntry: { position, jump: false }, mergeable: "MERGEABLE",
  comments: { totalCount: 0, nodes: [] }, timelineItems: { nodes: [added(ago(HOUR))] },
  commits: { nodes: [{ commit: { statusCheckRollup: { state: "SUCCESS" } } }] },
  ...extra,
});
const build = (position, startedAgo) => ({ position, headCommit: { checkSuites: { nodes: startedAgo === null ? [] : [{ createdAt: ago(startedAgo) }] } } });

// A GitHub that keeps the state of these pull requests. `answer` can fail a call, before or after it takes effect.
function github({ fixes, builds, answer = () => null, staleSearch = false }) {
  const calls = [];
  const logs = [];
  const seen = { looks: 0 };
  let clock = NOW;
  const at = () => new Date(clock).toISOString();
  const inQueue = () => { throw new Error("Pull request is already in the queue"); };
  const put = (pr, jump) => {
    if (pr.isInMergeQueue) inQueue();
    Object.assign(pr, { isInMergeQueue: true, mergeQueueEntry: { position: jump ? 2 : 99, jump }, timelineItems: { nodes: [pr.timelineItems.nodes.at(-1), added(at())] } });
  };
  const act = {
    front: (pr) => put(pr, true),
    back: (pr) => put(pr, false),
    out: (pr) => Object.assign(pr, { isInMergeQueue: false, mergeQueueEntry: null, timelineItems: { nodes: [pr.timelineItems.nodes.at(-1), removedBy("ouro-merge-keeper", at())] } }),
    note: (pr, body) => pr.comments.nodes.push({ body, createdAt: at(), author: { login: "ouro-merge-keeper" } }),
    unlabel: (pr) => { pr.labels.nodes = pr.labels.nodes.filter((l) => l.name !== LABEL); },
  };
  return {
    calls, logs, seen,
    deps: {
      now: () => clock,
      sleep: async (ms) => { clock += ms; },
      log: (line) => logs.push(line),
      gql: async (query, vars) => {
        const kind = query.startsWith("query($q") ? "search" : query.startsWith("query($owner") ? "builds"
          : query.includes("jump:true") ? "front" : query.includes("dequeue") ? "out" : query.includes("removeLabels") ? "unlabel" : query.includes("addComment") ? "note" : "back";
        if (act[kind] && kind !== "note") calls.push(`${kind} ${vars.id}`);
        const no = answer(kind, calls.filter((c) => c.startsWith(kind)).length);
        if (no && !no.worked) throw new Error(no);
        if (act[kind]) act[kind](fixes.find((pr) => pr?.id === vars.id), vars.body);
        if (no) throw new Error(no.worked);
        if (kind === "search") {
          seen.looks++;
          if (staleSearch) return structuredClone({ search: { nodes: fixes } });
          return structuredClone({ search: { nodes: fixes.filter((pr) => !pr || pr.labels.nodes.some((l) => l.name === LABEL)) } });
        }
        if (kind === "builds") return { repository: { mergeQueue: { entries: { nodes: typeof builds === "function" ? builds(seen.looks) : builds } } } };
        return {};
      },
    },
  };
}
const nine = ["--minutes", "9"];

test("just after a restart, each fix goes to the front once, in the order they had", async () => {
  const g = github({ fixes: [fix(8, 61), fix(7, 56)], builds: [build(1, 60_000), build(2, null), { position: 3, headCommit: null }] });
  await main(nine, g.deps);
  assert.deepEqual(g.calls, ["out pr7", "front pr7", "out pr8", "front pr8", "unlabel pr8", "unlabel pr7"]);
});

test("while any build is older than a restart's, nothing moves", async () => {
  const g = github({ fixes: [fix(7, 56)], builds: [build(1, FRESH_MS + 1000), build(2, 1000)] });
  await main([], g.deps);
  assert.deepEqual(g.calls, []);
});

test("it keeps looking while a fix waits, and moves it when the queue restarts", async () => {
  const g = github({ fixes: [fix(7, 56)], builds: (looks) => [build(1, looks < 4 ? 30 * 60_000 : 0)] });
  await main(nine, g.deps);
  assert.deepEqual(g.calls, ["out pr7", "front pr7", "unlabel pr7"]);
});

test("a run says a fix still waits when it is queued or about to be, and not once it has moved or can't join", async () => {
  const coming = (state, extra = {}) => fix(7, 0, { isInMergeQueue: false, mergeQueueEntry: null, autoMergeRequest: { enabledAt: ago(HOUR) },
    commits: { nodes: [{ commit: { statusCheckRollup: state && { state } } }] }, ...extra });
  const hold = { body: "Waiting on a test, because it is new.", authorAssociation: "OWNER", author: { login: "owner" } };
  const cases = {
    "it is queued": [fix(7, 56), HOUR, true],
    "it moved": [fix(7, 56), 0, false],
    "its checks run": [coming("PENDING"), HOUR, true],
    "its checks haven't started": [coming(null), HOUR, true],
    "it is queued and an optional check runs": [coming("PENDING", { isInMergeQueue: true, mergeQueueEntry: { position: 56, jump: false } }), 0, true],
    "its checks failed": [coming("FAILURE"), HOUR, false],
    "it conflicts": [coming("PENDING", { mergeable: "CONFLICTING" }), HOUR, false],
    "nobody turned auto-merge on": [coming("PENDING", { autoMergeRequest: null }), HOUR, false],
    "it is on hold": [coming("PENDING", { comments: { totalCount: 1, nodes: [hold] } }), HOUR, false],
  };
  for (const [name, [pr, started, waiting]] of Object.entries(cases)) {
    const gh = github({ fixes: [pr], builds: [build(1, started)] });
    assert.equal(await main(nine, gh.deps), waiting, name);
    assert.equal(gh.calls.length > 0, name === "it moved", name);
  }
});

test("a fix that isn't queued, isn't green, is on hold or is first stays where it is, and nothing waits for it", async () => {
  const fixes = [
    fix(1, 9, { isInMergeQueue: false, mergeQueueEntry: null }),
    fix(2, 9, { commits: { nodes: [{ commit: { statusCheckRollup: { state: "FAILURE" } } }] } }),
    fix(4, 1),
    fix(5, 9, { comments: { totalCount: 100, nodes: [] } }),
    fix(6, 9, { comments: { totalCount: 1, nodes: [{ body: "Waiting on a test, because it is new.", authorAssociation: "OWNER", author: { login: "owner" } }] } }),
    null,
  ];
  const g = github({ fixes, builds: [build(1, 0)] });
  await main(nine, g.deps);
  assert.deepEqual(g.calls, []);
  assert.equal(g.seen.looks, 1);
});

test("a fix GitHub won't put first is tried again; if it still won't, it goes to the end once and the run fails", async () => {
  let g = github({ fixes: [fix(7, 56)], builds: [build(1, 0)], answer: (kind, n) => (kind === "front" && n < 3 ? "HTTP 502" : null) });
  await main(nine, g.deps);
  assert.deepEqual(g.calls, ["out pr7", "front pr7", "front pr7", "front pr7", "unlabel pr7"]);

  const fixes = [fix(7, 56)];
  g = github({ fixes, builds: [build(1, 0)], answer: (kind) => (kind === "front" ? "API rate limit exceeded" : null) });
  await assert.rejects(main(nine, g.deps), /app#7 is at the end of the queue.*rate limit/);
  assert.deepEqual(g.calls.slice(-2), ["back pr7", "unlabel pr7"]);
  assert.equal(fixes[0].isInMergeQueue, true);
});

test("a fix this job left out of the queue goes back in at the next run", async () => {
  const fixes = [fix(7, 56)];
  const g = github({ fixes, builds: [build(1, 0)], answer: (kind) => (kind === "front" || kind === "back" ? "HTTP 502" : null) });
  await assert.rejects(main(nine, g.deps), /app#7 is OUT of the queue/);
  assert.equal(fixes[0].isInMergeQueue, false);
  const next = github({ fixes, builds: [build(1, 30 * 60_000)] });
  await main([], next.deps);
  assert.deepEqual(next.calls, ["back pr7"]);
});

test("a pull request taken out by a person, by the app's other job, or with new commits or a hold since stays out", async () => {
  const [before, moved, later] = [ago(3 * HOUR), ago(2 * HOUR), ago(HOUR)];
  const out = (events, comments, extra = {}) => ({ isInMergeQueue: false, mergeQueueEntry: null, timelineItems: { nodes: events }, comments: { totalCount: comments.length, nodes: comments }, ...extra });
  const keeper = removedBy("ouro-merge-keeper", later);
  const hold = { body: "Waiting on a test, because it is new.", createdAt: later, authorAssociation: "OWNER", author: { login: "owner" }, url: "https://x/1" };
  const cases = {
    "it was moved and left out": [out([added(before), keeper], [note("head1", moved)]), ["back pr1"]],
    "a person took it out": [out([added(before), removedBy("someone", later)], [note("head1", moved)]), []],
    "the other job took it out": [out([added(before), keeper], []), []],
    "it was moved, then the other job took it out": [out([added(later), keeper], [note("head1", moved)]), []],
    "it has new commits": [out([added(before), keeper], [note("older", moved)]), []],
    "somebody else wrote the note": [out([added(before), keeper], [note("head1", moved, "someone")]), []],
    "it conflicts": [out([added(before), keeper], [note("head1", moved)], { mergeable: "CONFLICTING" }), []],
    "somebody put it on hold": [out([added(before), keeper], [note("head1", moved), hold]), []],
  };
  for (const [name, [extra, calls]] of Object.entries(cases)) {
    const g = github({ fixes: [fix(1, 0, extra)], builds: [build(1, HOUR)] });
    await main([], g.deps);
    assert.deepEqual(g.calls, calls, name);
  }
});

test("a pull request GitHub refuses doesn't stop the others, and the run says so at the end", async () => {
  const fixes = [
    fix(1, 0, { isInMergeQueue: false, mergeQueueEntry: null, comments: { totalCount: 1, nodes: [note("head1", ago(2 * HOUR))] },
      timelineItems: { nodes: [added(ago(3 * HOUR)), removedBy("ouro-merge-keeper", ago(HOUR))] } }),
    fix(7, 56),
  ];
  const g = github({ fixes, builds: (looks) => [build(1, looks < 6 ? HOUR : 0)], answer: (kind) => (kind === "back" ? "Pull request is in draft" : null) });
  await assert.rejects(main(nine, g.deps), /in draft/);
  assert.deepEqual(g.calls, ["back pr1", "out pr7", "front pr7", "unlabel pr7"]);
});

test("a call that failed but worked anyway, or an entry someone else put back, is settled by the next look", async () => {
  for (const kind of ["out", "front", "unlabel"]) {
    const fixes = [fix(7, 56)];
    const g = github({ fixes, builds: [build(1, 0)], answer: (k, n) => (k === kind && n === 1 ? { worked: "HTTP 502" } : null) });
    await main(nine, g.deps);
    assert.equal(fixes[0].mergeQueueEntry.jump, true, kind);
    assert.equal(fixes[0].labels.nodes.length, 1, kind);
  }
  // Neither the removal nor the first jump took effect: it is still in its old place, so its label stays for the next run.
  const fixes = [fix(7, 56)];
  const g = github({ fixes, builds: [build(1, null)], answer: (k, n) => ((k === "out" || k === "front") && n === 1 ? "HTTP 502" : null) });
  await main(nine, g.deps);
  assert.deepEqual(g.calls, ["out pr7", "front pr7", "front pr7"]);
  assert.equal(fixes[0].comments.nodes.length, 1);
  await main(nine, g.deps);
  assert.equal(fixes[0].mergeQueueEntry.jump, true);
});

test("a label that wouldn't come off after the jump doesn't cause another", async () => {
  const fixes = [fix(7, 56)];
  const g = github({ fixes, builds: [build(1, 0)], answer: (k, n) => (k === "unlabel" && n < 3 ? "HTTP 502" : null) });
  for (let run = 0; run < 3; run++) await main(nine, g.deps);
  assert.deepEqual(g.calls, ["out pr7", "front pr7", "unlabel pr7", "unlabel pr7", "unlabel pr7"]);
});

test("a read GitHub can't answer is tried at the next look; any other failure ends the run", async () => {
  const g = github({ fixes: [fix(7, 56)], builds: [build(1, 0)], answer: (kind, n) => (kind === "search" && g.seen.looks === 0 && !g.failed++ ? "API rate limit already exceeded" : null) });
  g.failed = 0;
  await main(nine, g.deps);
  assert.deepEqual(g.calls, ["out pr7", "front pr7", "unlabel pr7"]);
  const bad = github({ fixes: [], builds: [], answer: () => "Bad credentials" });
  await assert.rejects(main(nine, bad.deps), /Bad credentials/);
});

test("a dry run changes nothing", async () => {
  const g = github({ fixes: [fix(7, 56)], builds: [build(1, 0)] });
  await main(["--dry-run"], g.deps);
  assert.deepEqual(g.calls, []);
  assert.match(g.logs.join(), /would do: .*#7: moves to the front/);
});

test("a search that still finds a pull request without the label changes nothing", async () => {
  const g = github({ fixes: [fix(7, 56)], builds: [build(1, 0)], staleSearch: true });
  await main(nine, g.deps);
  assert.deepEqual(g.calls, ["out pr7", "front pr7", "unlabel pr7"]);
});

// Every other test hands main() a stand-in for the call to GitHub, which hid that the real one broke the run (28 December 2026).
test("a change made through the real gh command doesn't end the run", async () => {
  const dir = mkdtempSync(join(tmpdir(), "queue-fixes-first-"));
  const path = process.env.PATH;
  const moved = fix(7, 1, { mergeQueueEntry: { position: 1, jump: true } });
  writeFileSync(join(dir, "answer.json"), JSON.stringify({ data: { search: { nodes: [moved] } } }));
  writeFileSync(join(dir, "gh"), `#!/bin/sh\ncat "${dir}/answer.json"\n`, { mode: 0o755 });
  process.env.PATH = `${dir}${delimiter}${path}`;
  const logs = [];
  let clock = NOW;
  try {
    await main(nine, { now: () => clock, sleep: async (ms) => { clock += ms; }, log: (line) => logs.push(line) });
  } finally {
    process.env.PATH = path;
    rmSync(dir, { recursive: true });
  }
  assert.match(logs.join(), /#7: it has been to the front, so its label comes off/);
});
