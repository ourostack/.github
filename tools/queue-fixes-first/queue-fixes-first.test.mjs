import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { test } from "node:test";
import { FRESH_MS, main, moveToFront } from "./queue-fixes-first.mjs";

const NOW = Date.parse("2026-12-28T03:34:00Z");
const ago = (ms) => new Date(NOW - ms).toISOString();

const HOUR = 60 * 60 * 1000;
const added = (createdAt) => ({ __typename: "AddedToMergeQueueEvent", createdAt });
const removedBy = (login, createdAt) => ({ __typename: "RemovedFromMergeQueueEvent", createdAt, actor: { login } });
const note = (head, createdAt, login = "ouro-merge-keeper") => ({ body: `Moving.\n<!-- queue-fixes-first: ${head} -->`, createdAt, author: { login } });
const fix = (number, position, extra = {}) => ({
  id: `pr${number}`, number, headRefOid: `head${number}`, baseRefName: "main", isInMergeQueue: true,
  repository: { owner: { login: "ourostack" }, name: "app" },
  mergeQueueEntry: { position, jump: false }, mergeable: "MERGEABLE",
  comments: { totalCount: 0, nodes: [] }, timelineItems: { nodes: [added(ago(HOUR))] },
  commits: { nodes: [{ commit: { statusCheckRollup: { state: "SUCCESS" } } }] },
  changedFiles: 1, files: [{ filename: "src/app.js" }],
  ...extra,
});
const build = (position, startedAgo) => ({ position, headCommit: { checkSuites: { nodes: startedAgo === null ? [] : [{ createdAt: ago(startedAgo) }] } } });

// An open issue about a red main and the pull requests that close it.
const redMain = (numbers, extra = {}) => ({ title: "main is red: CI", labels: { nodes: [] }, repository: { nameWithOwner: "ourostack/app" },
  closedByPullRequestsReferences: { nodes: numbers.map((n) => ({ id: `pr${n}`, repository: { nameWithOwner: "ourostack/app" } })) }, ...extra });

// A queued pull request that closes an issue with this text.
const closes = (number, body, issueRepo = "ourostack/app") => ({ id: `pr${number}`, repository: { nameWithOwner: "ourostack/app" },
  closingIssuesReferences: { nodes: [{ body, repository: { nameWithOwner: issueRepo } }] } });
const RUN = "https://github.com/ourostack/app/actions/runs/";

// A GitHub that keeps the state of these pull requests, all labelled unless `labelled`, `issues` or `queued` say otherwise.
// `answer` can fail a call, before or after it takes effect.
function github({ fixes, builds, answer = () => null, labelled = fixes, issues = [], hit = [], queued = [], ran = {} }) {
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
  };
  return {
    calls, logs, seen,
    deps: {
      now: () => clock,
      sleep: async (ms) => { clock += ms; },
      log: (line) => logs.push(line),
      readFiles: async (pr) => fixes.find((p) => p.id === pr.id).files,
      gql: async (query, vars) => {
        const kind = query.includes("labelled:search") ? "search" : query.startsWith("query{r0:") ? "runs" : query.startsWith("query{nodes") ? "read" : query.startsWith("query($owner") ? "builds"
          : query.includes("jump:true") ? "front" : query.includes("dequeue") ? "out"  : query.includes("addComment") ? "note" : "back";
        if (act[kind] && kind !== "note") calls.push(`${kind} ${vars.id}`);
        const no = answer(kind, calls.filter((c) => c.startsWith(kind)).length);
        if (no && !no.worked) throw new Error(no);
        if (act[kind]) act[kind](fixes.find((pr) => pr?.id === vars.id), vars.body);
        if (no) throw new Error(no.worked);
        if (kind === "search") {
          seen.looks++;
          return { labelled: { nodes: labelled.map((pr) => ({ id: pr.id })) }, titled: { nodes: issues }, filed: { nodes: issues }, hit: { nodes: hit }, queued: { nodes: queued } };
        }
        if (kind === "runs") return Object.fromEntries([...query.matchAll(/(r\d+):resource\(url:"([^"]+)"/g)].map(([, as, url]) => [as, ran[url] ?? null]));
        if (kind === "read") return structuredClone({ nodes: fixes.filter((pr) => query.includes(`"${pr.id}"`)) });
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
  assert.deepEqual(g.calls, ["out pr7", "front pr7", "out pr8", "front pr8"]);
});

test("workflow edits stay queued and don't keep the job waiting, even while checks run", async () => {
  for (const state of ["SUCCESS", "PENDING"]) {
    for (const file of [
      { filename: ".github/workflows/ci.yml" },
      { filename: ".github/workflows/check.yaml", status: "removed" },
      { filename: "archived/ci.yml", previous_filename: ".github/workflows/ci.yml", status: "renamed" },
    ]) {
      const pr = fix(7, 56, { files: [file], commits: { nodes: [{ commit: { statusCheckRollup: { state } } }] } });
      const g = github({ fixes: [pr], builds: [build(1, 0)] });
      assert.equal(await main(nine, g.deps), false);
      assert.deepEqual(g.calls, []);
      assert.equal(pr.isInMergeQueue, true);
      assert.equal(pr.mergeQueueEntry.position, 56);
      assert.deepEqual(pr.comments.nodes, []);
      assert.equal(g.seen.looks, 1);
      await moveToFront(pr, g.deps);
      assert.deepEqual(g.calls, []);
      assert.deepEqual(pr.comments.nodes, []);
    }
  }
});

test("unknown or incomplete changed files never authorize a move", async () => {
  for (const files of [undefined, null, [], [{ filename: "src/app.js" }], [{}]]) {
    const pr = fix(7, 56, { changedFiles: 2, files });
    const g = github({ fixes: [pr], builds: [build(1, 0)] });
    assert.equal(await main(nine, g.deps), false);
    assert.deepEqual(g.calls, []);
    await moveToFront(pr, g.deps);
    assert.deepEqual(g.calls, []);
    assert.deepEqual(pr.comments.nodes, []);
  }
});

test("a workflow fix doesn't prevent an ordinary fix from moving", async () => {
  const g = github({ fixes: [
    fix(7, 56, { files: [{ filename: ".github/workflows/ci.yml" }] }),
    fix(8, 61, { files: [{ filename: ".github/actions/build/action.yml" }] }),
  ], builds: [build(1, 0)] });
  await main(nine, g.deps);
  assert.deepEqual(g.calls, ["out pr8", "front pr8"]);
});

test("a failed changed-file read never removes a pull request", async () => {
  for (const message of ["Bad credentials", "HTTP 502"]) {
    const g = github({ fixes: [fix(7, 56)], builds: [build(1, 0)] });
    assert.equal(await main(nine, { ...g.deps, readFiles: async () => { throw new Error(message); } }), false);
    assert.deepEqual(g.calls, []);
    assert.equal(g.seen.looks, 1);
    assert.match(g.logs.join(), /changed files could not be read/);
  }
});

test("a failed file read doesn't block another fix or recovery", async () => {
  const g = github({ fixes: [
    fix(7, 56),
    fix(8, 61),
    fix(9, 0, { isInMergeQueue: false, mergeQueueEntry: null,
      comments: { totalCount: 1, nodes: [note("head9", ago(2 * HOUR))] },
      timelineItems: { nodes: [added(ago(3 * HOUR)), removedBy("ouro-merge-keeper", ago(HOUR))] } }),
  ], builds: [build(1, 0)] });
  await main(nine, { ...g.deps, readFiles: async (pr) => {
    if (pr.number !== 8) throw new Error("HTTP 502");
    return g.deps.readFiles(pr);
  } });
  assert.deepEqual(g.calls, ["back pr9", "out pr8", "front pr8"]);
});

test("an unqueued workflow fix with auto-merge on doesn't keep the job waiting", async () => {
  const g = github({ fixes: [fix(7, 0, { isInMergeQueue: false, mergeQueueEntry: null, autoMergeRequest: { enabledAt: ago(HOUR) },
    files: [{ filename: ".github/workflows/ci.yml" }] })], builds: [] });
  assert.equal(await main(nine, g.deps), false);
  assert.deepEqual(g.calls, []);
  assert.equal(g.seen.looks, 1);
});

test("the real file read requests every page and checks workflow edits beyond the first", async () => {
  const dir = mkdtempSync(join(tmpdir(), "queue-fixes-first-"));
  const path = process.env.PATH;
  writeFileSync(join(dir, "gh"), `#!/bin/sh
case "$*" in
  "api repos/ourostack/app/pulls/7/files?per_page=100 --paginate --slurp") cat "${dir}/files.json" ;;
  *) exit 1 ;;
esac
`, { mode: 0o755 });
  process.env.PATH = `${dir}${delimiter}${path}`;
  try {
    for (const filename of [".github/workflows/ci.yml", "src/last.js"]) {
      const first = Array.from({ length: 100 }, (_, i) => ({ filename: `src/file${i}.js` }));
      writeFileSync(join(dir, "files.json"), JSON.stringify([first, [{ filename }]]));
      const g = github({ fixes: [fix(7, 56, { changedFiles: 101 })], builds: [build(1, 0)] });
      const { readFiles, ...deps } = g.deps;
      await main(nine, deps);
      assert.deepEqual(g.calls, filename.startsWith(".github/workflows/") ? [] : ["out pr7", "front pr7"]);
    }
  } finally {
    process.env.PATH = path;
    rmSync(dir, { recursive: true });
  }
});

test("a fix whose issue links a run that failed in the queue goes first without a label", async () => {
  const at = (minutes) => ({ nodes: minutes.map((m) => ({ completedAt: new Date(NOW + m * 60_000).toISOString() })) });
  const run = (event, conclusion, failed = [], stopped = []) => ({ event, checkSuite: { conclusion, failed: at(failed), stopped: at(stopped) } });
  const ran = { [`${RUN}1`]: run("merge_group", "FAILURE"), [`${RUN}2`]: run("merge_group", "SUCCESS"), [`${RUN}3`]: run("pull_request", "FAILURE"),
    [`${RUN}4`]: run("merge_group", "CANCELLED", [1], [3, 2]), [`${RUN}5`]: run("merge_group", "CANCELLED", [], [2]),
    [`${RUN}6`]: run("merge_group", "CANCELLED", [3], [2, 4]), [`${RUN}7`]: run("merge_group", "SUCCESS", [1]) };
  const cases = {
    "a failed queue run": [closes(7, `It failed ([job](${RUN}1/job/5)).`), ["out pr7", "front pr7"]],
    "a queue run GitHub stopped after a job failed": [closes(7, `${RUN}4/job/5`), ["out pr7", "front pr7"]],
    "a queue run stopped with nothing failed": [closes(7, `${RUN}5`), []],
    "a stopped queue run whose last job only failed because of that": [closes(7, `${RUN}6`), []],
    "a queue run that passed with an optional job failed": [closes(7, `${RUN}7`), []],
    "one among others": [closes(7, `${RUN}3 and ${RUN}1`), ["out pr7", "front pr7"]],
    "a queue run that passed": [closes(7, `${RUN}2`), []],
    "a pull request's own failed run": [closes(7, `${RUN}3`), []],
    "a run that is gone": [closes(7, `${RUN}9`), []],
    "another repository's issue": [closes(7, `${RUN}1`, "ourostack/other"), []],
    "no run": [closes(7, "It is slow."), []],
  };
  for (const [name, [pr, moved]] of Object.entries(cases)) {
    const g = github({ fixes: [fix(7, 56)], builds: [build(1, 0)], labelled: [], queued: [pr], ran });
    await main([], g.deps);
    assert.deepEqual(g.calls, moved, name);
  }
});

test("while any build is older than a restart's, nothing moves", async () => {
  const g = github({ fixes: [fix(7, 56)], builds: [build(1, FRESH_MS + 1000), build(2, 1000)] });
  await main([], g.deps);
  assert.deepEqual(g.calls, []);
});

test("it keeps looking while a fix waits, and moves it when the queue restarts", async () => {
  const g = github({ fixes: [fix(7, 56)], builds: (looks) => [build(1, looks < 4 ? 30 * 60_000 : 0)] });
  await main(nine, g.deps);
  assert.deepEqual(g.calls, ["out pr7", "front pr7"]);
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
  ];
  const g = github({ fixes, builds: [build(1, 0)] });
  await main(nine, g.deps);
  assert.deepEqual(g.calls, []);
  assert.equal(g.seen.looks, 1);
});

test("a fix GitHub won't put first is tried again; if it still won't, it goes to the end once and the run fails", async () => {
  let g = github({ fixes: [fix(7, 56)], builds: [build(1, 0)], answer: (kind, n) => (kind === "front" && n < 3 ? "HTTP 502" : null) });
  await main(nine, g.deps);
  assert.deepEqual(g.calls, ["out pr7", "front pr7", "front pr7", "front pr7"]);

  const fixes = [fix(7, 56)];
  g = github({ fixes, builds: [build(1, 0)], answer: (kind) => (kind === "front" ? "API rate limit exceeded" : null) });
  await assert.rejects(main(nine, g.deps), /app#7 is at the end of the queue.*rate limit/);
  assert.equal(g.calls.at(-1), "back pr7");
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

test("the recovery path still attempts to restore a workflow fix already left out", async () => {
  const g = github({ fixes: [fix(7, 0, { isInMergeQueue: false, mergeQueueEntry: null,
    files: [{ filename: ".github/workflows/ci.yml" }],
    comments: { totalCount: 1, nodes: [note("head7", ago(2 * HOUR))] },
    timelineItems: { nodes: [added(ago(3 * HOUR)), removedBy("ouro-merge-keeper", ago(HOUR))] } })], builds: [] });
  await main([], g.deps);
  assert.deepEqual(g.calls, ["back pr7"]);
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
  assert.deepEqual(g.calls, ["back pr1", "out pr7", "front pr7"]);
});

test("a call that failed but worked anyway, or an entry someone else put back, is settled by the next look", async () => {
  for (const kind of ["out", "front"]) {
    const fixes = [fix(7, 56)];
    const g = github({ fixes, builds: [build(1, 0)], answer: (k, n) => (k === kind && n === 1 ? { worked: "HTTP 502" } : null) });
    await main(nine, g.deps);
    assert.equal(fixes[0].mergeQueueEntry.jump, true, kind);
  }
  // Neither the removal nor the first jump took effect: it is still in its old place, so the next run tries again.
  const fixes = [fix(7, 56)];
  const g = github({ fixes, builds: [build(1, null)], answer: (k, n) => ((k === "out" || k === "front") && n === 1 ? "HTTP 502" : null) });
  await main(nine, g.deps);
  assert.deepEqual(g.calls, ["out pr7", "front pr7", "front pr7"]);
  assert.equal(fixes[0].comments.nodes.length, 1);
  await main(nine, g.deps);
  assert.equal(fixes[0].mergeQueueEntry.jump, true);
});

test("a fix that was moved, failed at the front and was queued again waits its turn, until it has new commits", async () => {
  const again = { comments: { totalCount: 1, nodes: [note("head7", ago(2 * HOUR))] }, timelineItems: { nodes: [removedBy("github-merge-queue", ago(HOUR)), added(ago(HOUR / 2))] } };
  const g = github({ fixes: [fix(7, 56, again)], builds: [build(1, 0)] });
  assert.equal(await main(nine, g.deps), false);
  assert.deepEqual(g.calls, []);
  const pushed = github({ fixes: [fix(7, 56, { ...again, headRefOid: "newer" })], builds: [build(1, 0)] });
  await main(nine, pushed.deps);
  assert.deepEqual(pushed.calls, ["out pr7", "front pr7"]);
});

test("a pull request that closes an open issue about its repository's red main goes first without a label", async () => {
  const elsewhere = { closedByPullRequestsReferences: { nodes: [{ id: "pr9", repository: { nameWithOwner: "ourostack/other" } }] } };
  const issues = [redMain([7]), redMain([8], { title: "Main red: #5 broke CI", labels: { nodes: [{ name: "fixes-main" }] } }), redMain([], elsewhere), redMain([6], { title: "Say when the main is redrawn" })];
  const g = github({ fixes: [fix(6, 50), fix(7, 56), fix(8, 61), fix(9, 70)], labelled: [], issues, builds: [build(1, 0)] });
  await main(nine, g.deps);
  assert.deepEqual(g.calls, ["out pr7", "front pr7", "out pr8", "front pr8"]);
});

test("a fix for something a person is hitting goes first at a restart, and an ordinary pull request beside it stays", async () => {
  const elsewhere = { closedByPullRequestsReferences: { nodes: [{ id: "pr9", repository: { nameWithOwner: "ourostack/other" } }] } };
  const hit = [redMain([7], { title: "A chat goes quiet" }), redMain([], { title: "Another", ...elsewhere })];
  const fixes = [fix(6, 50), fix(7, 56), fix(9, 70)];
  const g = github({ fixes, labelled: [], hit, builds: (looks) => [build(1, looks < 3 ? HOUR : 0)] });
  await main(nine, g.deps);
  assert.match(g.logs[0], /#7 waits until the queue restarts/);
  assert.deepEqual(g.calls, ["out pr7", "front pr7"]);
});

test("the search for labelled pull requests and issues asks for `priority`", async () => {
  const g = github({ fixes: [], builds: [] });
  const asked = [];
  await main([], { ...g.deps, gql: (query, vars) => { asked.push(query); return g.deps.gql(query, vars); } });
  assert.match(asked[0], /labelled:search\(query:"[^"]* is:pr label:[^"\s]*\bpriority\b/);
  assert.match(asked[0], /hit:search\(query:"[^"]* is:issue label:priority"/);
});

test("a read GitHub can't answer is tried at the next look; any other failure ends the run", async () => {
  const g = github({ fixes: [fix(7, 56)], builds: [build(1, 0)], answer: (kind, n) => (kind === "search" && g.seen.looks === 0 && !g.failed++ ? "API rate limit already exceeded" : null) });
  g.failed = 0;
  await main(nine, g.deps);
  assert.deepEqual(g.calls, ["out pr7", "front pr7"]);
  const bad = github({ fixes: [], builds: [], answer: () => "Bad credentials" });
  await assert.rejects(main(nine, bad.deps), /Bad credentials/);
});

test("a dry run changes nothing", async () => {
  const g = github({ fixes: [fix(7, 56)], builds: [build(1, 0)] });
  await main(["--dry-run"], g.deps);
  assert.deepEqual(g.calls, []);
  assert.match(g.logs.join(), /would do: .*#7: moves to the front/);
});

// Every other test hands main() a stand-in for the call to GitHub, which hid that the real one broke the run (28 December 2026).
test("a change made through the real gh command doesn't end the run", async () => {
  const dir = mkdtempSync(join(tmpdir(), "queue-fixes-first-"));
  const path = process.env.PATH;
  const out = fix(7, 0, { isInMergeQueue: false, mergeQueueEntry: null, comments: { totalCount: 1, nodes: [note("head7", ago(HOUR))] },
    timelineItems: { nodes: [removedBy("ouro-merge-keeper", ago(HOUR))] } });
  writeFileSync(join(dir, "answer.json"), JSON.stringify({ data: { labelled: { nodes: [out] }, titled: { nodes: [] }, filed: { nodes: [] }, hit: { nodes: [] }, queued: { nodes: [] }, nodes: [out] } }));
  writeFileSync(join(dir, "gh"), `#!/bin/sh
case "$2" in
  graphql) cat "${dir}/answer.json" ;;
  *) printf '%s\\n' '${JSON.stringify([out.files])}' ;;
esac
`, { mode: 0o755 });
  process.env.PATH = `${dir}${delimiter}${path}`;
  const logs = [];
  let clock = NOW;
  try {
    await main(nine, { now: () => clock, sleep: async (ms) => { clock += ms; }, log: (line) => logs.push(line) });
  } finally {
    process.env.PATH = path;
    rmSync(dir, { recursive: true });
  }
  assert.match(logs.join(), /#7: it was left out of the queue, so it goes back in/);
});
