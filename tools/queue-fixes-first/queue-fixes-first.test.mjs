import { titleFor } from "../red-main/slow-checks.mjs";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { test } from "node:test";
import { baseConflictChecker } from "../rearm-merges/base-conflicts.mjs";
import { FRESH_MS, LEAD_MS, PATIENCE_MS, RESTART_MS, YOUNG_MS, findClashes, main, moveToFront, namesTest, relatesTo } from "./queue-fixes-first.mjs";

const NOW = Date.parse("2026-12-28T03:34:00Z");
const ago = (ms) => new Date(NOW - ms).toISOString();

const HOUR = 60 * 60 * 1000;
// Too old for a restart's, and young enough that a move that is due doesn't wait for a better moment.
const YOUNG = YOUNG_MS / 2;
const added = (createdAt, login = "someone") => ({ __typename: "AddedToMergeQueueEvent", createdAt, actor: { login } });
const removedBy = (login, createdAt, reason = "manual") => ({ __typename: "RemovedFromMergeQueueEvent", createdAt, reason, actor: { login } });
const note = (head, createdAt, login = "ouro-merge-keeper") => ({ body: `Moving.\n<!-- queue-fixes-first: ${head} -->`, createdAt, author: { login } });
const fix = (number, position, extra = {}) => ({
  id: `pr${number}`, number, headRefOid: `head${number}`, baseRefName: "main", isInMergeQueue: true,
  repository: { owner: { login: "ourostack" }, name: "app" }, labels: { nodes: [] },
  mergeQueueEntry: { position, jump: false }, mergeable: "MERGEABLE",
  comments: { totalCount: 0, nodes: [] }, timelineItems: { nodes: [added(ago(HOUR))] },
  commits: { nodes: [{ commit: { statusCheckRollup: { state: "SUCCESS" } } }] },
  changedFiles: 1, files: [{ filename: "src/app.js" }],
  ...extra,
});
const build = (position, startedAgo, number = 1000 + position) => ({ position, pullRequest: { number }, headCommit: { checkSuites: { nodes: startedAgo === null ? [] : [{ createdAt: ago(startedAgo) }] } } });

// An open issue about a red main and the pull requests that close it.
const redMain = (numbers, extra = {}) => ({ title: "main is red: CI", labels: { nodes: [] }, repository: { nameWithOwner: "ourostack/app" },
  closedByPullRequestsReferences: { nodes: numbers.map((n) => ({ id: `pr${n}`, repository: { nameWithOwner: "ourostack/app" } })) }, ...extra });

// A queued pull request that closes an issue with this text.
const closes = (number, body, issueRepo = "ourostack/app", extra = {}) => ({ id: `pr${number}`, repository: { nameWithOwner: "ourostack/app" },
  closingIssuesReferences: { nodes: [{ id: `I_${number}`, number: 50, title: "", body, updatedAt: ago(HOUR), repository: { nameWithOwner: issueRepo }, ...extra }] } });
// A queued pull request with this description, as GitHub shows it: `#n` becomes a link to an issue, and `!n` one to a pull request.
const shown = (path, text) => `<a class="issue-link js-issue-link" data-id="1" data-url="https://github.com/ourostack/${path}" href="https://github.com/ourostack/${path}">${text}</a>`;
const says = (number, html) => ({ id: `pr${number}`, repository: { nameWithOwner: "ourostack/app" },
  bodyHTML: html.replace(/other#(\d+)/g, (_, n) => shown(`other/issues/${n}`, `ourostack/other&#35;${n}`)).replace(/(?<!&)#(\d+)/g, (all, n) => shown(`app/issues/${n}`, all)).replace(/!(\d+)/g, (_, n) => shown(`app/pull/${n}`, `#${n}`)) });
const issue = (body, extra = {}) => ({ id: "I_1", number: 1, state: "OPEN", title: "", body, updatedAt: ago(HOUR), repository: { nameWithOwner: "ourostack/app" }, ...extra });
const RUN = "https://github.com/ourostack/app/actions/runs/";

const CI = ".github/workflows/ci.yml";
const same = { main: { [CI]: "v1" }, start: { [CI]: "v1" }, head7: { [CI]: "mine" }, head8: {}, head9: { [CI]: "mine" } };
const changed = { ...same, main: { [CI]: "v2" } };
const isNew = (pr, repo) => pr.files?.some((f) => f.filename === CI) && repo.main[CI] !== repo.start[CI];

// A GitHub that keeps the state of these pull requests, all labelled unless `labelled`, `issues` or `queued` say otherwise.
// `answer` can fail a call, before or after it takes effect. `repo` maps a branch or commit to its files, for the
// pull requests that edit a workflow, and GitHub refuses those whose merge makes a new version of one.
function github({ fixes, builds, repo = same, answer = () => null, labelled = fixes, issues = [], reportedIssues = issues, hit = [], queued = [], relating = [[]], open = {}, ran = {}, merged = {}, history = [[]], clashes = () => new Map(), comments = {}, jobLogs = {} }) {
  const calls = [];
  const logs = [];
  const seen = { looks: 0, comments: 0, logs: [] };
  let clock = NOW;
  const at = () => new Date(clock).toISOString();
  const put = (pr, jump) => {
    const no = [pr.isInMergeQueue && "Pull request is already in the queue",
      isNew(pr, repo) && "Pull request refusing to allow a GitHub App to create or update workflow `.github/workflows/ci.yml` without `workflows` permission"].filter(Boolean);
    if (no.length) throw new Error(no.join(" and "));
    Object.assign(pr, { isInMergeQueue: true, mergeQueueEntry: { position: jump ? 2 : 99, jump }, timelineItems: { nodes: [...pr.timelineItems.nodes, added(at(), "ouro-merge-keeper")].slice(-20) } });
  };
  const act = {
    front: (pr) => put(pr, true),
    back: (pr) => put(pr, false),
    out: (pr) => Object.assign(pr, { isInMergeQueue: false, mergeQueueEntry: null, timelineItems: { nodes: [...pr.timelineItems.nodes, removedBy("ouro-merge-keeper", at())].slice(-20) } }),
    note: (pr, body) => pr.comments.nodes.push({ body, createdAt: at(), author: { login: "ouro-merge-keeper" } }),
  };
  return {
    calls, logs, seen,
    deps: {
      now: () => clock,
      sleep: async (ms) => { clock += ms; },
      log: (line) => logs.push(line),
      readFiles: async (pr) => fixes.find((p) => p.id === pr.id).files,
      readLog: (url) => {
        seen.logs.push(url);
        const said = [jobLogs[url]].flat();
        const now = said[Math.min(seen.logs.filter((one) => one === url).length, said.length) - 1] ?? "";
        if (now instanceof Error) throw now;
        return now;
      },
      readClashes: (queue) => clashes(queue),
      readCompare: async (pr) => ({ base_commit: { sha: "main" }, merge_base_commit: { sha: "start" }, total_commits: 1, commits: [{ parents: [{}] }], ...repo.compare }),
      gql: async (query, vars) => {
        const kind = query.includes("labelled:search") ? "search" : query.includes("relating:search") ? "relating" : query.startsWith("query{i0:") ? "issues" : query.startsWith("query{r0:") ? "runs" : query.startsWith("query{p0:") ? "merges" : query.startsWith("query{comments:") ? "comments" : query.startsWith("query{repository") ? "blobs" : query.startsWith("query{nodes") ? "read" : query.includes("pullRequests(baseRefName") ? "history" : query.startsWith("query($owner") ? "builds"
          : query.includes("jump:true") ? "front" : query.includes("dequeue") ? "out"  : query.includes("addComment") ? "note" : "back";
        if (act[kind] && kind !== "note") calls.push(`${kind} ${vars.id}`);
        const no = answer(kind, calls.filter((c) => c.startsWith(kind)).length);
        if (no && !no.worked) throw new Error(no);
        if (act[kind]) act[kind](fixes.find((pr) => pr?.id === vars.id), vars.body);
        if (no) throw new Error(no.worked);
        if (kind === "search") {
          seen.looks++;
          return { labelled: { nodes: labelled.map((pr) => ({ id: pr.id })) }, titled: { nodes: issues }, reported: { nodes: reportedIssues }, filed: { nodes: issues }, hit: { nodes: hit }, queued: { nodes: queued } };
        }
        if (kind === "relating") {
          const page = Number(vars.after ?? 0);
          return { relating: { pageInfo: { hasNextPage: page + 1 < relating.length, endCursor: `${page + 1}` }, nodes: relating[page] } };
        }
        if (kind === "history") {
          const page = Number(vars.after ?? 0);
          return { repository: { pullRequests: { pageInfo: { hasNextPage: page + 1 < history.length, endCursor: `${page + 1}` }, nodes: history[page] } } };
        }
        if (kind === "issues") return Object.fromEntries([...query.matchAll(/(i\d+):resource\(url:"[^"]+\/issues\/(\d+)"/g)].map(([, as, n]) => [as, open[n] ?? null]));
        if (kind === "runs") return Object.fromEntries([...query.matchAll(/(r\d+):resource\(url:"([^"]+)"/g)].map(([, as, url]) => [as, ran[url] ?? null]));
        if (kind === "comments") {
          seen.comments++;
          return { comments: Object.entries(comments).filter(([id]) => query.includes(`"${id}"`)).map(([id, bodies]) => ({ id, comments: { nodes: bodies.map((body) => ({ body, bodyHTML: says(0, body).bodyHTML })) } })) };
        }
        if (kind === "merges") return Object.fromEntries([...query.matchAll(/(p\d+):resource\(url:"https:\/\/github\.com\/ourostack\/app\/pull\/(\d+)"/g)].map(([, as, n]) => [as, n in merged ? { mergedAt: merged[n] } : null]));
        if (kind === "blobs") return { repository: Object.fromEntries([...query.matchAll(/(\w+):object\(expression:"([^":]+):?([^"]*)"/g)].map(([, as, commit, path]) =>
          [as, !repo[commit] ? null : !path ? { oid: commit } : repo[commit][path] ? { oid: repo[commit][path] } : null])) };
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

const workflow = { files: [{ filename: CI }] };

test("a fix that edits a workflow the base hasn't changed since goes to the front", async () => {
  const OLD = ".github/workflows/old.yml";
  for (const [file, repo] of [
    [{ filename: CI }, same],
    [{ filename: CI, status: "added" }, { ...same, main: {}, start: {} }],
    [{ filename: CI, status: "removed" }, { ...same, head7: {} }],
    [{ filename: "archived/ci.yml", previous_filename: CI, status: "renamed" }, { ...same, head7: {} }],
    [{ filename: CI }, { ...same, main: { [CI]: "v1", [OLD]: "v2" }, start: { [CI]: "v1", [OLD]: "v1" } }],
  ]) {
    const g = github({ fixes: [fix(7, 56, { files: [file] })], repo, builds: [build(1, 0)] });
    await main(nine, g.deps);
    assert.deepEqual(g.calls, ["out pr7", "front pr7"], JSON.stringify(file));
  }
});

test("one GitHub might not let this job put back keeps its place, is told once why, and holds up neither the job nor other fixes", async () => {
  for (const [file, repo] of [
    [{ filename: CI }, changed],
    [{ filename: "archived/ci.yml", previous_filename: CI, status: "renamed" }, { ...changed, head7: {} }],
    [{ filename: CI, previous_filename: "old/ci.yml", status: "renamed" }, { ...same, main: { "old/ci.yml": "v2" }, start: { "old/ci.yml": "v1" } }],
    [{ filename: CI }, { ...same, compare: { total_commits: 2, commits: [{ parents: [{}] }, { parents: [{}, {}] }] } }],
  ]) {
    const pr = fix(7, 56, { files: [file], ...forQueue });
    const g = github({ fixes: [pr, fix(8, 61)], repo, builds: [build(1, 0)] });
    assert.equal(await main(nine, g.deps), false);
    assert.deepEqual(g.calls, ["out pr8", "front pr8"]);
    assert.equal(pr.mergeQueueEntry.position, 56);
    assert.equal(pr.comments.nodes.length, 1);
    assert.match(pr.comments.nodes[0].body, /rebase its branch on `main`.*pull\/7`/);
    const next = github({ fixes: [pr], repo, builds: [build(1, 0)] });
    await main(nine, next.deps);
    assert.equal(pr.comments.nodes.length, 1);
    pr.headRefOid = "head9";
    await main(nine, github({ fixes: [pr], repo: same, builds: [build(1, 0)] }).deps);
    assert.equal(pr.mergeQueueEntry.jump, true, "rebased");
  }
});

test("when the comment about it can't be posted, the other fixes still move", async () => {
  const g = github({ fixes: [fix(7, 56, workflow), fix(8, 61, { files: [{ filename: "a.js" }] })], repo: changed, builds: [build(1, 0)] });
  await main(nine, { ...g.deps, gql: async (query, vars) => {
    if (query.includes("addComment") && vars.id === "pr7") throw new Error("Resource not accessible by integration");
    return g.deps.gql(query, vars);
  } });
  assert.deepEqual(g.calls, ["out pr8", "front pr8"]);
});

test("the workflow is compared again just before the removal, because the base may have changed it since", async () => {
  const pr = fix(7, 56, workflow);
  const repo = { ...same };
  const g = github({ fixes: [pr], repo, builds: () => { repo.main = changed.main; return [build(1, 0)]; } });
  await main(nine, g.deps);
  assert.deepEqual(g.calls, []);
  assert.equal(pr.mergeQueueEntry.position, 56);
});

test("when the base changes the workflow during the move itself, the pull request says it's out and what to do", async () => {
  const pr = fix(7, 56, workflow);
  const repo = { ...same };
  const g = github({ fixes: [pr], repo, builds: [build(1, 0)], answer: (kind) => { if (kind === "out") repo.main = changed.main; return null; } });
  await assert.rejects(main(nine, g.deps), /OUT of the queue/);
  assert.match(pr.comments.nodes.at(-1).body, /out of the queue.*rebase its branch on `main`/);
});

test("a workflow edit keeps its place when its commits can't be compared", async () => {
  for (const repo of [{ ...same, head7: undefined }, { ...same, compare: { total_commits: 300 } }]) {
    const g = github({ fixes: [fix(7, 56, workflow)], repo, builds: [build(1, 0)] });
    assert.equal(await main(nine, g.deps), false);
    assert.deepEqual(g.calls, []);
    assert.match(g.logs.join(), /what it changes could not be read/);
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

test("a failed changed-file read never removes a pull request", async () => {
  for (const message of ["Bad credentials", "HTTP 502"]) {
    const g = github({ fixes: [fix(7, 56)], builds: [build(1, 0)] });
    assert.equal(await main(nine, { ...g.deps, readFiles: async () => { throw new Error(message); } }), false);
    assert.deepEqual(g.calls, []);
    assert.equal(g.seen.looks, 1);
    assert.match(g.logs.join(), /what it changes could not be read/);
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

test("the real reads request every page of files and compare a workflow edit beyond the first", async () => {
  const dir = mkdtempSync(join(tmpdir(), "queue-fixes-first-"));
  const path = process.env.PATH;
  writeFileSync(join(dir, "gh"), `#!/bin/sh
case "$*" in
  "api repos/ourostack/app/pulls/7/files?per_page=100 --paginate --slurp") cat "${dir}/files.json" ;;
  "api repos/ourostack/app/compare/main...head7?per_page=100") cat "${dir}/compare.json" ;;
  *) exit 1 ;;
esac
`, { mode: 0o755 });
  process.env.PATH = `${dir}${delimiter}${path}`;
  try {
    writeFileSync(join(dir, "compare.json"), JSON.stringify({ base_commit: { sha: "main" }, merge_base_commit: { sha: "start" }, total_commits: 1, commits: [{ parents: [{}] }] }));
    for (const [filename, repo] of [[CI, same], [CI, changed], ["src/last.js", changed]]) {
      const first = Array.from({ length: 100 }, (_, i) => ({ filename: `src/file${i}.js` }));
      writeFileSync(join(dir, "files.json"), JSON.stringify([first, [{ filename }]]));
      const g = github({ fixes: [fix(7, 56, { changedFiles: 101 })], repo, builds: [build(1, 0)] });
      const { readFiles, readCompare, ...deps } = g.deps;
      await main(nine, deps);
      assert.deepEqual(g.calls, filename === CI && repo === changed ? [] : ["out pr7", "front pr7"]);
    }
  } finally {
    process.env.PATH = path;
    rmSync(dir, { recursive: true });
  }
});

test("a fix whose issue links a run that failed in the queue goes first without a label", async () => {
  const at = (minutes, message) => minutes.map((m) => ({ completedAt: new Date(NOW + m * 60_000).toISOString(), annotations: { nodes: [{ message: "Node.js 20 is deprecated." }, { message }] } }));
  const run = (event, conclusion, failed = [], stopped = [], hung = []) => ({ event, checkSuite: { conclusion, failed: { nodes: at(failed) },
    stopped: { nodes: [...at(stopped, "The run was canceled by @github-actions[bot]."), ...at(hung, "The job has exceeded the maximum execution time of 45m0s")] } } });
  const ran = { [`${RUN}1`]: run("merge_group", "FAILURE"), [`${RUN}2`]: run("merge_group", "SUCCESS"), [`${RUN}3`]: run("pull_request", "FAILURE"),
    [`${RUN}4`]: run("merge_group", "CANCELLED", [1], [3, 2]), [`${RUN}5`]: run("merge_group", "CANCELLED", [], [2]),
    [`${RUN}6`]: run("merge_group", "CANCELLED", [3], [2, 4]), [`${RUN}7`]: run("merge_group", "SUCCESS", [1]),
    [`${RUN}8`]: run("merge_group", "CANCELLED", [3], [4], [2]), [`${RUN}10`]: run("merge_group", "CANCELLED", [5], [3], [4]) };
  const cases = {
    "a failed queue run": [closes(7, `It failed ([job](${RUN}1/job/5)).`), ["out pr7", "front pr7"]],
    "a queue run GitHub stopped after a job failed": [closes(7, `${RUN}4/job/5`), ["out pr7", "front pr7"]],
    "a queue run stopped with nothing failed": [closes(7, `${RUN}5`), []],
    "a stopped queue run whose last job only failed because of that": [closes(7, `${RUN}6`), []],
    "a queue run with a job that hung until its time limit (ouroboros#4802)": [closes(7, `${RUN}8`), ["out pr7", "front pr7"]],
    "a queue run stopped before one of its jobs reached its time limit": [closes(7, `${RUN}10`), []],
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

test("a fix that only relates to an open issue about a failed queue run goes first without a label", async () => {
  const ran = { [`${RUN}1`]: { event: "merge_group", checkSuite: { conclusion: "FAILURE" } }, [`${RUN}2`]: { event: "pull_request", checkSuite: { conclusion: "FAILURE" } } };
  const open = { 1: issue(`${RUN}1`), 2: issue(`${RUN}2`), 3: issue(`${RUN}1`, { state: "CLOSED" }), 4: issue(`${RUN}1`, { repository: { nameWithOwner: "ourostack/moved" } }), 5: issue(`${RUN}1`, { id: "PR_5" }) };
  const moved = ["out pr7", "front pr7"];
  for (const [what, [body, calls]] of Object.entries({
    "an issue about a failed queue run": ["<p>Gives it time.</p>\n<p>Relates to #1. It stays open until it's tried.</p>", moved],
    "one of two issues": ["Relates to #2 and #1", moved],
    "an issue whose run wasn't the queue's": ["Relates to #2", []],
    "a closed issue": ["Relates to #3", []],
    "an issue that moved to another repository": ["Relates to #4", []],
    "a number nobody has": ["Relates to #9", []],
    "a pull request": ["Relates to !5", []],
    "a pull request linked as an issue": ["Relates to #5", []],
    "a pull request and an issue": ["Relates to !5 and #1", moved],
    "an issue named after the pull request it replaces": ["Replaces #8. Relates to #1.", moved],
    "a mention": ["The same machine as in #1.", []],
  })) {
    const g = github({ fixes: [fix(7, 56)], labelled: [], relating: [[], [says(7, body)]], open, ran, builds: [build(1, 0)] });
    await main(nine, g.deps);
    assert.deepEqual(g.calls, calls, what);
  }
});

const failedRun = (n, event = "merge_group") => ({ event, checkSuite: { conclusion: "FAILURE", failed: { nodes: [{ completedAt: ago(HOUR), detailsUrl: `${RUN}${n}/job/${n}` }] }, stopped: { nodes: [] } } });
const failedTest = (name) => `2026-12-30T02:11:09.1234567Z test ${name} ... FAILED\n`;

test("a failed queue run linked in a comment counts when the issue or that comment names a test that failed in it", async () => {
  const ran = { [`${RUN}1`]: failedRun(1), [`${RUN}2`]: failedRun(2), [`${RUN}3`]: failedRun(3, "pull_request"), [`${RUN}4`]: failedRun(4), [`${RUN}5`]: failedRun(5),
    [`${RUN}7`]: { event: "merge_group", checkSuite: { conclusion: "FAILURE", failed: { nodes: [{ completedAt: ago(HOUR), detailsUrl: "https://github.com/ourostack/app/runs/1" }, { completedAt: ago(HOUR), detailsUrl: `${RUN}7/job/7` }] }, stopped: { nodes: [] } } },
    [`${RUN}6`]: { event: "merge_group", checkSuite: { conclusion: "CANCELLED", failed: { nodes: [] }, stopped: { nodes: [{ completedAt: ago(HOUR), detailsUrl: `${RUN}6/job/6`, annotations: { nodes: [{ message: "The job has exceeded the maximum execution time of 45m0s" }] } }] } } } };
  const jobLogs = { [`${RUN}1/job/1`]: failedTest("stops::a_panic_ends_it"), [`${RUN}2/job/2`]: failedTest("socket::a_port_is_taken"),
    [`${RUN}3/job/3`]: failedTest("stops::a_panic_ends_it"), [`${RUN}4/job/4`]: new Error("HTTP 410: Gone"),
    [`${RUN}5/job/5`]: failedTest("socket::a_port_is_taken") + failedTest("stops::a_panic_ends_it"), [`${RUN}6/job/6`]: failedTest("stops::a_panic_ends_it"), [`${RUN}7/job/7`]: failedTest("stops::a_panic_ends_it") };
  const moved = ["out pr7", "front pr7"];
  for (const [what, [issue, comments, calls]] of Object.entries({
    "the description names it": [{ body: "`a_panic_ends_it` can fail." }, [`Again: ${RUN}1`], moved],
    "the title names it": [{ title: "Flaky: a_panic_ends_it" }, [`Again: ${RUN}1`], moved],
    "the comment names it": [{ body: "Some tests are too strict." }, ["Mine.", `\`stops::a_panic_ends_it\` stopped the queue: ${RUN}1/job/1`], moved],
    "the comment names another test that failed for the same reason (ouroboros#4821)": [{ body: "`a_panic_ends_it` can fail." }, [`The same cause failed a_port_is_taken in the build of !8: ${RUN}2`], moved],
    "the comment says it's another issue's test": [{ body: "`a_panic_ends_it` can fail." }, [`Not this one: a_port_is_taken failed, see #21. ${RUN}2`], []],
    "the comment says it's an issue's in another repository": [{ body: "`a_panic_ends_it` can fail." }, [`Not this one: a_port_is_taken failed, see other#21. ${RUN}2`], []],
    "the comment mentions another issue in passing": [{ body: "Some tests are too strict." }, [`stops::a_panic_ends_it again: ${RUN}1. This holds up #30.`], []],
    "that mention is in a comment of its own": [{ body: "Some tests are too strict." }, [`stops::a_panic_ends_it again: ${RUN}1.`, "This holds up #30."], moved],
    "a check with no log failed beside the test": [{ body: "`a_panic_ends_it` can fail." }, [`Again: ${RUN}7`], moved],
    "the comment links its own issue": [{ body: "Some tests are too strict." }, [`a_panic_ends_it, as #50 says: ${RUN}1`], moved],
    "the issue's test failed beside another issue's": [{ body: "`a_panic_ends_it` can fail." }, [`This and #21: ${RUN}5`], moved],
    "a test of the same name elsewhere failed": [{ body: "`stops::a_port_is_taken` can fail." }, [`Again: ${RUN}2`], []],
    "a job hung until its time limit": [{ body: "`a_panic_ends_it` can fail." }, [`Again: ${RUN}6`], moved],
    "the run failed on another test": [{ body: "`a_panic_ends_it` can fail." }, [`The queue failed on something else: ${RUN}2`], []],
    "nobody names a test": [{ body: "Some tests are too strict." }, [`Again: ${RUN}1`], []],
    "another comment names it": [{ body: "Some tests are too strict." }, ["a_panic_ends_it is slow.", `Unrelated: ${RUN}1`], []],
    "the run wasn't the queue's": [{ body: "`a_panic_ends_it` can fail." }, [`Again: ${RUN}3`], []],
    "its log is gone": [{ body: "`a_panic_ends_it` can fail." }, [`Again: ${RUN}4`], []],
    "another repository's issue": [{ body: "`a_panic_ends_it` can fail.", repository: { nameWithOwner: "ourostack/other" } }, [`Again: ${RUN}1`], []],
  })) {
    const pr = closes(7, "", "ourostack/app", issue);
    const g = github({ fixes: [fix(7, 56)], builds: [build(1, 0)], labelled: [], queued: [pr], ran, jobLogs, comments: { I_7: comments } });
    await main([], g.deps);
    assert.deepEqual(g.calls, calls, what);
  }
  const open = { 1: issue("`a_panic_ends_it` can fail.") };
  const g = github({ fixes: [fix(7, 56)], builds: [build(1, 0)], labelled: [], relating: [[says(7, "<p>Relates to #1</p>")]], open, ran, jobLogs, comments: { I_1: [`Again: ${RUN}1`] } });
  await main([], g.deps);
  assert.deepEqual(g.calls, moved, "a pull request that only relates to the issue");
});

test("comments and logs are read once while a fix waits, and comments again when the issue changes", async () => {
  const named = { title: "Flaky: a_panic_ends_it" };
  const pr = closes(7, "", "ourostack/app", named);
  const g = github({ fixes: [fix(7, 56)], builds: (looks) => {
    if (looks === 5) pr.closingIssuesReferences.nodes[0].updatedAt = ago(0);
    return [build(1, HOUR)];
  }, labelled: [], queued: [pr], ran: { [`${RUN}1`]: failedRun(1) }, jobLogs: { [`${RUN}1/job/1`]: failedTest("stops::a_panic_ends_it") }, comments: { I_7: [`Again: ${RUN}1`] } });
  await main(nine, g.deps);
  assert.ok(g.seen.looks > 5);
  assert.equal(g.seen.comments, 2);
  assert.deepEqual(g.seen.logs, [`${RUN}1/job/1`]);
});

test("a long comment is searched for a test's name in no time", () => {
  const vitest = "src/card.test.ts > card > renders nothing";
  for (const [text, name, named] of [
    [`${" ".repeat(65000)}x renders nothing`, vitest, true],
    [`${"\t".repeat(65000)}x renders nothing`, vitest, true],
    [`z::a_b ${"filler ".repeat(8)}`.repeat(1000), "stops::a_b", false],
    [`z > renders nothing ${"filler ".repeat(6)}`.repeat(1000), vitest, false],
    [`${"a".repeat(64900)} > card > renders nothing`, vitest, false],
  ]) {
    // The fastest of three, because a busy machine can slow any one of them.
    const ms = Math.min(...[1, 2, 3].map(() => {
      const began = process.cpuUsage().user;
      assert.equal(namesTest(text, name), named, text.trim().slice(0, 30));
      return (process.cpuUsage().user - began) / 1000;
    }));
    assert.ok(ms < 500, `${text.trim().slice(0, 30)}: ${ms} ms`);
  }
});

test("a log GitHub couldn't give just now is read again, and one that's gone isn't", async () => {
  const pr = closes(7, "", "ourostack/app", { title: "Flaky: a_panic_ends_it" });
  for (const [error, reads, calls, waits] of [
    ["gh: HTTP 503", 2, ["out pr7", "front pr7"], false],
    ["read: connection reset by peer", 2, ["out pr7", "front pr7"], false],
    ["gh: You have exceeded a secondary rate limit. (HTTP 403)", 2, ["out pr7", "front pr7"], false],
    ["gh: Resource not accessible by integration (HTTP 403)", 1, [], false],
    ["gh: Gone (HTTP 410)", 1, [], false],
  ]) {
    const g = github({ fixes: [fix(7, 56)], builds: [build(1, 0)], labelled: [], queued: [pr], ran: { [`${RUN}1`]: failedRun(1) },
      jobLogs: { [`${RUN}1/job/1`]: [new Error(error), failedTest("stops::a_panic_ends_it")] }, comments: { I_7: [`Again: ${RUN}1`] } });
    assert.equal(await main(nine, g.deps), waits, error);
    assert.deepEqual(g.calls, calls, error);
    assert.equal(g.seen.logs.length, reads, error);
  }
  const g = github({ fixes: [fix(7, 56)], builds: [build(1, 0)], labelled: [], queued: [pr], ran: { [`${RUN}1`]: failedRun(1) },
    jobLogs: { [`${RUN}1/job/1`]: new Error("gh: HTTP 503") }, comments: { I_7: [`Again: ${RUN}1`] } });
  const asked = [];
  assert.equal(await main([], { ...g.deps, gql: (query, vars) => { asked.push(query); return g.deps.gql(query, vars); } }), true, "a fix may still wait");
  assert.match(asked.find((query) => query.includes("resource(url:")), /conclusions:\[CANCELLED\]\}\)\{nodes\{completedAt detailsUrl/, "a job that hung has a log to read too");
});

test("a test is named by its whole name by its last part unless that is a single plain word, and never with another path in front", () => {
  for (const [text, name, expected] of [
    ["`a_panic_ends_it` failed", "stops::a_panic_ends_it", true],
    ["It is a_panic_ends_it.", "stops::a_panic_ends_it", true],
    ["a_panic_ends_it_twice failed", "stops::a_panic_ends_it", false],
    ["It works now", "stops::works", false],
    ["stops::works failed", "stops::works", true],
    ["'shows the (new) card' failed", "src/card.test.ts > card > shows the (new) card", true],
    ["stops::tests::it_works", "socket::tests::it_works", false],
    ["stops::tests::it_works", "tests::it_works", false],
    ["tests::it_works", "stops::tests::it_works", true],
    ["a.test.ts > card > renders nothing", "b.test.ts > list > renders nothing", false],
    ["card > renders nothing", "src/a.test.ts > card > renders nothing", true],
    ["Again:\n> stops::it_works failed", "stops::it_works", true],
    ["Again:\r\n> > it_works failed", "stops::it_works", true],
    ["Again:\n> socket::it_works failed", "stops::it_works", false],
    ["Again:\n> > renders nothing", "a.test.ts > card > renders nothing", true],
    ["Again:\n> list > renders nothing", "a.test.ts > card > renders nothing", false],
    ["some text", "src/a.test.ts > parses std::", false],
    ["src/a.test.ts > parses std::", "src/a.test.ts > parses std::", true],
    ["some text", "stops::", false],
    ["`card.test.ts > card > renders nothing`", "src/card.test.ts > card > renders nothing", true],
    ["src/card.test.ts > card > renders nothing", "|unit| src/card.test.ts > card > renders nothing", true],
    ["list.test.ts > card > renders nothing", "src/card.test.ts > card > renders nothing", false],
    ["mycard.test.ts > card > renders nothing", "src/card.test.ts > card > renders nothing", false],
    ["other::it_works and it_works", "stops::it_works", true],
    ["the card", "src/card.test.ts > card > shows the (new) card", false],
  ]) assert.equal(namesTest(text, name), expected, `${text} / ${name}`);
});

test("only a sentence that starts with `Relates to` says what a pull request is for", () => {
  const numbers = (html) => relatesTo(says(7, html)).map((url) => url.replace("https://github.com/ourostack/app/issues/", ""));
  for (const [html, expected] of [
    ["<p dir=\"auto\">relates to: #1</p>", ["1"]],
    ["<ul>\n<li>Relates to #1, #2, and #3.</li>\n</ul>", ["1", "2", "3"]],
    ["<p>Relates to #1. Replaces #2 and #3.</p>", ["1"]],
    ["<p>Replaces #2 (see <a href=\"https://example.test\">why</a>). Relates to #1.</p>", ["1"]],
    ["<p>Relates to #1<br>\nRelates to #2<br>\nRelates to #1</p>", ["1", "2"]],
    ["<h2>What</h2>\n<p><strong>Relates to</strong> #1</p>", ["1"]],
    ["<p>Relates to !3 and #1</p>\n<p>Relates to #2, other#3, and #4</p>", ["1", "2", "4"]],
    ["<p><code>make</code> is the command.</p>\n<p>Relates to #1</p>", ["1"]],
    ["<p>Relates to <a href=\"https://github.com/OuroStack/App/issues/1#issuecomment-2\">the flaky test</a></p>", ["1"]],
    ["<p>It said \"no\". Relates to #1</p>", ["1"]],
    ["<p>It said \"It failed.\" Relates to #1</p>", ["1"]],
    ["<p>It failed on a 13\" Mac. Relates to #1</p>", ["1"]],
    ["<p>It's the agents' queue. Relates to #1</p>", ["1"]],
    ["<p>It said 'Done. Relates to #1' before.</p>", []],
    ["<p>It said “Done. Relates to #1” before.</p>", []],
    ["<p>It has failed since the '90s. Relates to #1. The agents' queue waits.</p>", ["1"]],
    ["<p>It lets 'em finish. Relates to #1. It's the agents' queue.</p>", ["1"]],
    ["<p><code>make</code>'s output is cut. Relates to #1. The agents' queue waits.</p>", ["1"]],
    ["<p>!5's test is flaky. Relates to #1. The agents' queue waits.</p>", ["1"]],
    ["<p>The \"daemon\"'s wait is short. Relates to #1. The agents' queue waits.</p>", ["1"]],
    ["<p>It broke in Dec '26. Relates to #1. The agents' queue waits.</p>", ["1"]],
    ["<p>'Til then it waits. Relates to #1. The agents' queue.</p>", ["1"]],
    ["<p>It said 'Cause: a timeout. Relates to #1' before.</p>", []],
    ["<p>It said '2 tests failed. Relates to #1' before.</p>", []],
    ["<p>It said—\"Done. Relates to #1\"—and closed.</p>", []],
    ["<p>It said:\"Done. Relates to #1\" there.</p>", []],
    ["<p>The \"Done. Relates to #1\"-style line is only an example.</p>", []],
    ["<p><del>Relates to #1</del></p>", []],
    ["<p>Relates to <del>#2</del>, #1, <del>#3</del>, and #4</p>", ["1", "4"]],
    ["<p>Relates to <del>#2</del> #1</p>", ["1"]],
    ["<p>Relates to <del>#2, #3</del> and #1 <del>#5</del>, #4</p>", ["1", "4"]],
    ["<p><del>#2</del> Relates to #1</p>", ["1"]],
    ["<p>Relates to: <del>#2</del>, #1</p>", ["1"]],
    ["<p><strong>Relates to:</strong> <del>#2</del>, and #1</p>", ["1"]],
    ["<p>Relates to: <del>#1</del></p>", []],
    ["<pre class=\"notranslate\"><code>Relates to #1\n</code></pre>\n<p>Relates to #2</p>", ["2"]],
    ["<blockquote>\n<p>a</p>\n<blockquote>\n<p>b</p>\n</blockquote>\n<p>Relates to #1</p>\n</blockquote>", []],
    ["<p><code>Done. Relates to #1</code></p>", []],
    ["<p>!5 said \"Replaces #2. Relates to #1\" and was closed.</p>", []],
    ["<p>This no longer relates to #1</p>", []],
    ["<p>This no longer<br>\nrelates to #1</p>", []],
    ["<p>Refs #1</p>", []],
    ["<p>Relates to how #1 was found</p>", []],
    ["<p>Relates to other#1</p>", []],
    ["<p>Relates to !1</p>", []],
    ["", []],
  ]) assert.deepEqual(numbers(html), expected, html);
});

test("a linked run that has ended is read once, and one still running is read again", async () => {
  const ran = { [`${RUN}1`]: { event: "merge_group", checkSuite: { conclusion: "FAILURE" } }, [`${RUN}2`]: { event: "merge_group", checkSuite: { conclusion: null } } };
  const read = [];
  const g = github({ fixes: [fix(7, 56)], labelled: [], queued: [closes(7, `${RUN}1 ${RUN}2`)], ran, builds: (looks) => [build(1, looks < 3 ? 30 * 60_000 : 0)] });
  await main(nine, { ...g.deps, gql: (query, vars) => {
    if (query.startsWith("query{r0:")) read.push([...query.matchAll(/runs\/(\d+)/g)].map((m) => m[1]).join());
    return g.deps.gql(query, vars);
  } });
  assert.deepEqual(g.calls, ["out pr7", "front pr7"]);
  assert.deepEqual([read[0], ...new Set(read.slice(1))], ["1,2", "2"]);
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

const queuedFor = (ms) => ({ timelineItems: { nodes: [added(ago(ms))] } });

test("a fix queued for two hours goes to the front without a restart, and the other ready fixes go with it", async () => {
  const old = [build(1, 30 * 60_000), build(2, 10 * 60_000)];
  const early = github({ fixes: [fix(7, 56, queuedFor(RESTART_MS - 1000)), fix(8, 61)], builds: old });
  await main([], early.deps);
  assert.deepEqual(early.calls, []);
  assert.match(early.logs.join(), /#7, #8 waits until the queue restarts, or until it has been queued for 2 hours/);
  const fixes = [fix(7, 56, queuedFor(RESTART_MS)), fix(8, 61, queuedFor(60_000)), fix(9, 70)];
  const g = github({ fixes, labelled: fixes.slice(0, 2), builds: old });
  await main([], g.deps);
  assert.deepEqual(g.calls, ["out pr7", "front pr7", "out pr8", "front pr8"]);
  assert.match(fixes[0].comments.nodes[0].body, /^A fix has been queued for 2 hours and the queue hasn't restarted by itself, so/);
});

test("a fix that is ready just after such a move has its own two hours, so the queue isn't restarted again soon", async () => {
  const fixes = [fix(7, 56, queuedFor(RESTART_MS))];
  const builds = [build(1, YOUNG)];
  await main([], github({ fixes, builds }).deps);
  fixes.push(fix(8, 170, queuedFor(0)));
  const next = github({ fixes, builds });
  assert.equal(await main(nine, next.deps), true);
  assert.deepEqual(next.calls, []);
});

// A pull request this job moved, wherever it is now.
const wasMoved = (ms, extra = {}) => ({ updatedAt: ago(ms), comments: { nodes: [note("gone", ago(ms))] }, timelineItems: { nodes: [removedBy("ouro-merge-keeper", ago(ms - 2000))] }, ...extra });

test("a fix that gets its label after hours in the queue waits until two hours after the last move there, then all that are ready go", async () => {
  const fixes = [fix(7, 56, queuedFor(20 * HOUR)), fix(8, 61, queuedFor(60_000))];
  const builds = [build(1, YOUNG)];
  const g = github({ fixes, builds, history: [[wasMoved(RESTART_MS - 60_000)]] });
  assert.equal(await main([], g.deps), true, "a fix still waits");
  assert.deepEqual(g.calls, []);
  assert.match(g.logs.join(), /#7, #8 waits until the queue restarts by itself, or until 03:35 UTC, 2 hours after the last move there/);
  await main(nine, g.deps);
  assert.deepEqual(g.calls, ["out pr7", "front pr7", "out pr8", "front pr8"], "a minute later");
});

test("a move that is due waits up to an hour for a moment when the builds it would restart are young", async () => {
  const old = [build(1, 70 * 60_000), build(2, 30 * 60_000)];
  const last = (ms) => ({ history: [[wasMoved(ms)]] });
  const moves = ["out pr7", "front pr7"];
  for (const [what, queued, builds, extra, calls] of [
    ["they are old", RESTART_MS, old, {}, []],
    ["one old build among young ones", RESTART_MS, [build(1, 50 * 60_000), ...[2, 3, 4, 5].map((n) => build(n, 5 * 60_000))], {}, moves],
    ["the only old one jumped, so it keeps its build", RESTART_MS, [{ ...build(1, 70 * 60_000), jump: true }, build(2, YOUNG)], {}, moves],
    ["the hour is nearly over", RESTART_MS + PATIENCE_MS - 1000, old, {}, []],
    ["the hour is over", RESTART_MS + PATIENCE_MS, old, {}, moves],
    ["the hour after the last move's two isn't over", 9 * HOUR, old, last(RESTART_MS + PATIENCE_MS - 1000), []],
    ["the hour after the last move's two is over", 9 * HOUR, old, last(RESTART_MS + PATIENCE_MS), moves],
  ]) {
    const g = github({ fixes: [fix(7, 56, queuedFor(queued))], builds, ...extra });
    assert.equal(await main([], g.deps), !calls.length, `${what}: whether it still waits`);
    assert.deepEqual(g.calls, calls, what);
  }
  const g = github({ fixes: [fix(7, 56, queuedFor(RESTART_MS))], builds: (looks) => looks < 4 ? old : [build(2, YOUNG)] });
  await main(nine, g.deps);
  assert.match(g.logs.join(), /#7 waits until the builds it would restart are younger, or until 04:34 UTC/);
  assert.deepEqual(g.calls, moves, "once the old one has left");
});

test("the hour ends with the fix that has been due longest, unless that one is already being built", async () => {
  const old = build(1, 70 * 60_000);
  for (const [longest, builds, calls] of [
    [RESTART_MS + PATIENCE_MS, [old], ["out pr7", "front pr7", "out pr8", "front pr8"]],
    [9 * HOUR, [old, build(9, 70 * 60_000, 7)], []],
  ]) {
    const g = github({ fixes: [fix(7, 9, queuedFor(longest)), fix(8, 61, queuedFor(RESTART_MS))], builds });
    await main([], g.deps);
    assert.deepEqual(g.calls, calls);
  }
});

test("a fix for the queue goes at once when most of the queue's builds fail, and other fixes don't restart it for that (ouroboros#5981)", async () => {
  const said = (...states) => states.map((state, i) => { const b = build(i + 1, 30 * 60_000); b.headCommit.statusCheckRollup = { state }; return b; });
  const moves = async (builds, extra = {}, how = {}) => {
    const g = github({ fixes: [fix(7, 56, { ...queuedFor(60_000), ...forQueue, ...extra })], builds, ...how });
    await main([], g.deps);
    return g;
  };
  const g = await moves(said("PENDING", "FAILURE", "FAILURE", "FAILURE", "PENDING"));
  assert.deepEqual(g.calls, ["out pr7", "front pr7"]);
  assert.deepEqual((await moves(said("FAILURE", "FAILURE", "PENDING"))).calls, [], "two can be chance");
  assert.deepEqual((await moves(said("PENDING", "SUCCESS", "PENDING", "FAILURE", "FAILURE", "FAILURE"))).calls, [], "one broken change behind builds that may still land");
  assert.deepEqual((await moves(said("FAILURE", "FAILURE", "FAILURE"), { labels: { nodes: [] } })).calls, [], "a fix for something else");
  assert.deepEqual((await moves(said("FAILURE", "FAILURE", "FAILURE"), {}, { history: [[wasMoved(60 * 60_000)]] })).calls, [], "a fix moved an hour ago, and these may be its builds");
  const own = said("FAILURE", "FAILURE", "FAILURE", "PENDING");
  own[3].pullRequest.number = 7;
  assert.deepEqual((await moves(own)).calls, [], "its own build is running");
});

test("a fix for the queue that is due doesn't wait for younger builds, and takes the other ready fixes along", async () => {
  const fixes = [fix(7, 56, queuedFor(RESTART_MS)), fix(8, 61, { ...queuedFor(60_000), ...forQueue })];
  const g = github({ fixes, builds: [build(1, 70 * 60_000)] });
  await main([], g.deps);
  assert.deepEqual(g.calls, ["out pr8", "front pr8", "out pr7", "front pr7"]);
});

test("just after the queue restarts, a fix moves however recent the last move was", async () => {
  const g = github({ fixes: [fix(7, 56)], builds: [build(1, 60_000)], history: [[wasMoved(10 * 60_000)]] });
  await main([], g.deps);
  assert.deepEqual(g.calls, ["out pr7", "front pr7"]);
});

test("a fix that becomes ready just after this job's own move doesn't restart the queue again", async () => {
  for (const [started, movedAgo, calls] of [[20_000, 31_000, []], [150_000, 5 * 60_000, []], [150_000, 2 * FRESH_MS, ["out pr7", "front pr7"]]]) {
    const g = github({ fixes: [fix(7, 56)], builds: [build(1, started)], history: [[wasMoved(movedAgo)]] });
    assert.equal(await main([], g.deps), !calls.length, "it still waits");
    assert.deepEqual(g.calls, calls);
  }
  const labelled = [];
  const fixes = [fix(7, 56), fix(8, 61)];
  labelled.push(fixes[0]);
  const same = github({ fixes, labelled, builds: [build(1, 0)], answer: (kind) => { if (kind === "front" && labelled.length === 1) labelled.push(fixes[1]); } });
  await main(nine, same.deps);
  assert.deepEqual(same.calls, ["out pr7", "front pr7"], "nor within one run");
});

test("within one run, a fix that becomes due after a move waits as well", async () => {
  const fixes = [fix(7, 56, queuedFor(RESTART_MS)), fix(8, 61, queuedFor(9 * HOUR))];
  const labelled = [fixes[0]];
  const g = github({ fixes, labelled, builds: [build(1, YOUNG)], answer: (kind) => { if (kind === "front" && labelled.length === 1) labelled.push(fixes[1]); } });
  await main(nine, g.deps);
  assert.ok(g.logs.some((line) => /#8 waits until .* after the last move/.test(line)));
  assert.deepEqual(g.calls, ["out pr7", "front pr7"]);
});

test("the last move is found on a later page, and only this job's own moves count", async () => {
  const other = { updatedAt: ago(1000), comments: { nodes: [] }, timelineItems: { nodes: [] } };
  const [moves, stays] = [["out pr7", "front pr7"], []];
  for (const [what, history, calls] of [
    ["on the second page", [[other], [wasMoved(HOUR)]], stays],
    ["two hours ago", [[wasMoved(RESTART_MS)]], moves],
    ["GitHub refused to take it out", [[wasMoved(HOUR, { timelineItems: { nodes: [] } })]], moves],
    ["somebody else took it out", [[wasMoved(HOUR, { timelineItems: { nodes: [removedBy("someone", ago(HOUR - 2000))] } })]], moves],
    ["the app's other job took it out later", [[wasMoved(HOUR, { timelineItems: { nodes: [removedBy("ouro-merge-keeper", ago(HOUR / 2))] } })]], moves],
    ["somebody else wrote the note", [[wasMoved(HOUR, { comments: { nodes: [note("gone", ago(HOUR), "someone")] } })]], moves],
    ["it was only told that it stays", [[wasMoved(HOUR, { comments: { nodes: [{ ...note("gone", ago(HOUR)), body: "<!-- queue-fixes-first-stays: gone -->" }] } })]], moves],
  ]) {
    const g = github({ fixes: [fix(7, 56, queuedFor(RESTART_MS))], builds: [build(1, YOUNG)], history });
    await main([], g.deps);
    assert.deepEqual(g.calls, calls, what);
  }
});

test("the last move is read once a run, no further back than it matters, and only when a fix would move because of its wait", async () => {
  const count = async (g) => {
    let reads = 0;
    await main(nine, { ...g.deps, gql: (query, vars) => { reads += query.includes("pullRequests(baseRefName"); return g.deps.gql(query, vars); } });
    return reads;
  };
  const old = { updatedAt: ago(RESTART_MS + PATIENCE_MS), comments: { nodes: [] }, timelineItems: { nodes: [] } };
  assert.equal(await count(github({ fixes: [fix(7, 56, queuedFor(RESTART_MS))], builds: [build(1, YOUNG)], history: [[wasMoved(HOUR), old], [old]] })), 1);
  assert.equal(await count(github({ fixes: [fix(7, 56, queuedFor(HOUR))], builds: [build(1, YOUNG)] })), 0);
});

test("a move that GitHub answers only with errors counts as one, so the next fix waits", async () => {
  const fixes = [fix(7, 56, queuedFor(RESTART_MS)), fix(8, 61, queuedFor(9 * HOUR))];
  const labelled = [fixes[0]];
  const g = github({ fixes, labelled, builds: [build(1, YOUNG)], answer: (kind, n) => {
    if (kind !== "front" || n > 4) return null;
    if (n === 4) labelled.push(fixes[1]);
    return n === 4 ? { worked: "HTTP 502: Bad Gateway" } : "HTTP 502: Bad Gateway";
  } });
  await assert.rejects(main(nine, g.deps));
  assert.ok(!g.calls.includes("out pr8"), g.calls.join());
});

test("when one queue's last move can't be read at all, the other queues still move and the run fails", async () => {
  const other = { ...fix(8, 61, queuedFor(RESTART_MS)), baseRefName: "next" };
  const g = github({ fixes: [fix(7, 56, queuedFor(RESTART_MS)), other], builds: [build(1, YOUNG)] });
  await assert.rejects(main([], { ...g.deps, gql: async (query, vars) => {
    if (query.includes("pullRequests(baseRefName") && vars.branch === "main") throw new Error("Resource limits for this query exceeded");
    return g.deps.gql(query, vars);
  } }), /Resource limits/);
  assert.deepEqual(g.calls, ["out pr8", "front pr8"]);
});

test("when the last move can't be read, nothing moves until a look that can", async () => {
  const g = github({ fixes: [fix(7, 56, queuedFor(RESTART_MS))], builds: [build(1, YOUNG)] });
  let reads = 0;
  await main(nine, { ...g.deps, gql: async (query, vars) => {
    if (query.includes("pullRequests(baseRefName") && ++reads < 3) throw new Error("HTTP 502: Bad Gateway");
    return g.deps.gql(query, vars);
  } });
  assert.equal(reads, 3);
  assert.deepEqual(g.calls, ["out pr7", "front pr7"]);
});

// Says which of these fixes conflict with what, as long as that is ahead and stays there.
const conflicting = (pairs) => ({ entries, goers }) => {
  const clashes = new Map();
  goers.forEach(({ number }, i) => {
    const staying = [...entries.filter((e) => e.jump).map((e) => e.pullRequest.number), ...goers.slice(0, i).map((pr) => pr.number)];
    const numbers = staying.filter((n) => pairs.some(([a, b]) => a === number && b === n));
    if (numbers.length) clashes.set(number, numbers);
  });
  return clashes;
};
const jumped = (number) => ({ ...build(1, YOUNG, number), jump: true });

test("a fix that conflicts with one staying ahead of it keeps its place and is told once, and the others move", async () => {
  for (const [started, waited] of [[0, HOUR], [YOUNG, RESTART_MS]]) {
    const fixes = [fix(7, 56, queuedFor(waited)), fix(8, 61, queuedFor(waited))];
    const g = github({ fixes, builds: [jumped(5), build(2, started)], clashes: conflicting([[7, 5]]) });
    assert.equal(await main(nine, g.deps), true, "it still waits");
    assert.deepEqual(g.calls, ["out pr8", "front pr8"]);
    assert.equal(fixes[0].comments.nodes.length, 1);
    assert.match(fixes[0].comments.nodes[0].body, /conflicts with #5, already at the front/);
    await main([], g.deps);
    assert.equal(fixes[0].comments.nodes.length, 1, "told once");
  }
});

test("a fix that conflicts doesn't restart the queue for others that aren't due, and goes once what it conflicts with has left", async () => {
  const fixes = [fix(7, 56, queuedFor(RESTART_MS)), fix(8, 61)];
  let builds = [jumped(5), build(2, YOUNG)];
  const g = github({ fixes, builds: () => builds, clashes: conflicting([[7, 5]]) });
  await main([], g.deps);
  assert.deepEqual(g.calls, []);
  builds = [build(2, YOUNG)];
  await main([], g.deps);
  assert.deepEqual(g.calls, ["out pr7", "front pr7", "out pr8", "front pr8"]);
});

test("of two fixes that conflict with each other, only the one in front moves", async () => {
  const fixes = [fix(8, 61), fix(7, 56), fix(9, 70)];
  const g = github({ fixes, builds: () => [...fixes.filter((pr) => pr.mergeQueueEntry?.jump).map((pr) => jumped(pr.number)), build(1, 0)], clashes: conflicting([[8, 7], [9, 8]]) });
  await main([], g.deps);
  assert.deepEqual(g.calls, ["out pr7", "front pr7", "out pr9", "front pr9"]);
});

test("the other fixes don't wait for a fix for the queue that conflicts", async () => {
  const g = github({ fixes: [fix(7, 56), fix(9, 140, forQueue)], builds: [jumped(5), build(2, 0)], clashes: conflicting([[9, 5]]) });
  await main([], g.deps);
  assert.deepEqual(g.calls, ["out pr7", "front pr7"]);
});

test("a fix that is due takes one for the queue that it conflicts with to the front, and stays behind it", async () => {
  const fixes = [fix(7, 56, queuedFor(4 * HOUR)), fix(9, 140, forQueue)];
  const g = github({ fixes, builds: [build(1, YOUNG)], clashes: conflicting([[7, 9]]) });
  await main([], g.deps);
  assert.deepEqual(g.calls, ["out pr9", "front pr9"]);
  assert.match(fixes[0].comments.nodes.at(-1).body, /conflicts with #9, already at the front/);
});

test("a fix that conflicts with the base stays, isn't told about another one, and is in nobody's way", async () => {
  const fixes = [fix(7, 56), fix(8, 61)];
  const g = github({ fixes, builds: [build(1, 0)], clashes: ({ goers }) => new Map(goers.filter((pr) => pr.number === 7).map((pr) => [pr.number, []])) });
  await main([], g.deps);
  assert.deepEqual(g.calls, ["out pr8", "front pr8"]);
  assert.equal(fixes[0].comments.nodes.length, 0);
});

test("when a fix for the queue reached the front although GitHub said otherwise, the others go behind it", async () => {
  const answer = (kind, n) => (kind === "front" && n === 1 ? { worked: "HTTP 502: Bad Gateway" } : null);
  const g = github({ fixes: [fix(7, 56), fix(9, 140, forQueue)], builds: [build(1, 0)], answer });
  await main([], g.deps);
  assert.deepEqual(g.calls.filter((call) => call.startsWith("out")), ["out pr9", "out pr7"]);
});

test("a fix isn't held back by one it conflicts with that doesn't move", async () => {
  const fixes = [fix(7, 56), fix(8, 61), fix(9, 70)];
  const g = github({ fixes, builds: [build(1, 0)], clashes: (queue) => { Object.assign(fixes[0], { isInMergeQueue: false, mergeQueueEntry: null }); return conflicting([[8, 7], [9, 8]])(queue); } });
  await main([], g.deps);
  assert.deepEqual(g.calls, ["out pr8", "front pr8"], "and 9 conflicts with 8");
});

test("the time conflicts take to find doesn't use up the restart, and a read that fails there stops only its own queue", async () => {
  let late = 0;
  const g = github({ fixes: [fix(7, 56), fix(8, 61), { ...fix(9, 61), baseRefName: "next" }], builds: [jumped(5), build(1, FRESH_MS - 30_000)], clashes: (queue) => { late = 40_000; return conflicting([[7, 5]])(queue); } });
  let reads = 0;
  const run = main([], { ...g.deps, now: () => g.deps.now() + late, gql: async (query, vars) => {
    if (query.startsWith("query{nodes") && !query.includes('"pr9"')) reads++;
    return g.deps.gql(query, vars);
  } });
  await run;
  assert.ok(g.calls.includes("front pr8") && reads > 0);
  const h = github({ fixes: [fix(7, 56), { ...fix(9, 61), baseRefName: "next" }], builds: [build(1, 0)] });
  await assert.rejects(main([], { ...h.deps, gql: async (query, vars) => {
    if (query.startsWith("query{nodes") && query.includes('"pr7"') && !query.includes('"pr9"')) throw new Error("Resource limits for this query exceeded");
    return h.deps.gql(query, vars);
  } }), /Resource limits/);
  assert.deepEqual(h.calls, ["out pr9", "front pr9"]);
});

test("a fix is told only about conflicts that are new", async () => {
  const pr = fix(7, 56);
  await main([], github({ fixes: [pr], builds: [jumped(5), build(2, 0)], clashes: conflicting([[7, 5]]) }).deps);
  await main([], github({ fixes: [pr], builds: [jumped(5), jumped(6), build(2, 0)], clashes: conflicting([[7, 5], [7, 6]]) }).deps);
  assert.equal(pr.comments.nodes.length, 2);
  assert.match(pr.comments.nodes[1].body, /conflicts with #6, already/);
});

test("a fix somebody pushes to, takes out or puts on hold while conflicts are looked for isn't moved", async () => {
  for (const change of [(pr) => Object.assign(pr, { isInMergeQueue: false, mergeQueueEntry: null }), (pr) => Object.assign(pr, { headRefOid: "newer" }),
    (pr) => pr.comments.nodes.push({ body: "Waiting on a test, because it is new.", createdAt: ago(0), authorAssociation: "OWNER", author: { login: "owner" } })]) {
    const pr = fix(7, 56);
    const g = github({ fixes: [pr], builds: [build(1, 0)], clashes: () => { change(pr); return new Map(); } });
    await main([], g.deps);
    assert.deepEqual(g.calls, []);
  }
});

test("with real branches, it finds a conflict with one at the front, with one that goes before it and with the base", () => {
  const dir = mkdtempSync(join(tmpdir(), "clash-"));
  try {
    const git = (...args) => execFileSync("git", ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { encoding: "utf8" }).trim();
    const commit = (from, files) => {
      git("checkout", "-q", "--detach", from);
      for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, name), text);
      git("add", ".");
      git("commit", "-q", "-m", "change");
      return git("rev-parse", "HEAD");
    };
    git("init", "-q", "-b", "start");
    git("commit", "-q", "--allow-empty", "-m", "first");
    const start = commit("HEAD", { a: "1", b: "1", c: "1" });
    const base = commit(start, { c: "main" });
    git("branch", "main", base);
    const heads = { 5: commit(start, { a: "five" }), 7: commit(start, { a: "seven" }), 8: commit(start, { b: "eight" }), 9: commit(start, { b: "nine" }), 10: commit(start, { c: "ten" }), 11: commit(base, { d: "eleven" }) };
    for (const [n, oid] of Object.entries(heads)) git("update-ref", `refs/pull/${n}/head`, oid);
    const runGit = (cwd, args) => spawnSync("git", ["-C", cwd, ...args.map((arg) => (arg === "https://github.com/ourostack/app.git" ? dir : arg))], { stdio: "ignore", env: { ...process.env, GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com" } }).status;
    const clashes = findClashes({ repo: "ourostack/app", base: "main", baseOid: base, queueMethod: "SQUASH",
      entries: [{ jump: true, state: "QUEUED", pullRequest: { number: 5, headRefOid: heads[5] } }],
      goers: [7, 8, 9, 10, 11].map((n) => ({ number: n, headRefOid: heads[n] })) }, { log: () => {}, makeChecker: (list) => baseConflictChecker(list, { runGit }) });
    assert.deepEqual([...clashes], [[7, [5]], [9, [8]], [10, []]]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a fix the merge keeper already told about the conflict isn't told again", async () => {
  const said = { body: "Told.\n<!-- ourostack:rearm-merges:clash:4,5 -->", createdAt: ago(HOUR), author: { login: "ouro-merge-keeper" } };
  const pr = fix(7, 56, { comments: { totalCount: 1, nodes: [said] } });
  await main([], github({ fixes: [pr], builds: [jumped(5), build(2, 0)], clashes: conflicting([[7, 5]]) }).deps);
  assert.equal(pr.comments.nodes.length, 1);
});

test("conflicts are only looked for when something would move, once a run, and a failure there stops nothing", async () => {
  let asked = 0;
  const count = (then) => () => { asked++; return then(); };
  await main(nine, github({ fixes: [fix(7, 56)], builds: [build(1, YOUNG)], clashes: count(() => new Map()) }).deps);
  assert.equal(asked, 0);
  await main(nine, github({ fixes: [fix(7, 56, queuedFor(RESTART_MS))], builds: [jumped(5), build(2, YOUNG)], clashes: count(() => new Map([[7, [5]]])) }).deps);
  assert.equal(asked, 1);
  const g = github({ fixes: [fix(7, 56)], builds: [build(1, 0)], clashes: () => { throw new Error("no space left"); } });
  await main([], g.deps);
  assert.deepEqual(g.calls, ["out pr7", "front pr7"]);
});

test("each fix is tested against what jumped earlier and those that go before it, but not one that stays behind", () => {
  const entry = (number, jump, state = "QUEUED") => ({ jump, state, pullRequest: { number, headRefOid: `head${number}` } });
  const lists = [];
  const logs = [];
  let closed = 0;
  const pairs = { 7: [5], 8: [7], 9: [8] };
  const makeChecker = (list) => ({
    check: () => "clean",
    ahead: (e) => {
      const before = list.slice(0, list.indexOf(e)).filter((x) => x.state !== "UNMERGEABLE").map((x) => x.pullRequest.number);
      lists.push(before);
      return { numbers: before.filter((n) => pairs[e.pullRequest.number].includes(n)), unread: e.pullRequest.number === 8 ? 1 : 0 };
    },
    close: () => closed++,
  });
  const clashes = findClashes({ repo: "ourostack/app", base: "main", baseOid: "base", queueMethod: "REBASE",
    entries: [entry(4, true, "UNMERGEABLE"), entry(5, true), entry(6, false), entry(7, false)], goers: [fix(7, 56), fix(8, 61), fix(9, 70)] }, { log: (line) => logs.push(line), makeChecker });
  assert.deepEqual(lists, [[5], [5, 7], [5, 7, 8]]);
  assert.deepEqual([...clashes], [[7, [5]], [8, [7]], [9, [8]]]);
  assert.match(logs.join(), /#8: 1 of those/);
  assert.equal(closed, 1);
});

test("a fix already being built keeps its place without a restart, because a jump would throw its build away", async () => {
  const g = github({ fixes: [fix(7, 9, queuedFor(9 * HOUR))], builds: [build(1, YOUNG), build(9, YOUNG, 7), { position: 10, headCommit: null, pullRequest: { number: 8 } }] });
  assert.equal(await main([], g.deps), true);
  assert.deepEqual(g.calls, []);
  const both = github({ fixes: [fix(7, 9, queuedFor(HOUR)), fix(8, 10, queuedFor(RESTART_MS))], builds: [build(1, YOUNG), build(9, YOUNG, 7), { position: 10, headCommit: null, pullRequest: { number: 8 } }] });
  await main([], both.deps);
  assert.deepEqual(both.calls, ["out pr7", "front pr7", "out pr8", "front pr8"], "its build restarts anyway");
});

test("a fix that conflicts, or that GitHub twice wouldn't let out, doesn't restart the queue", async () => {
  const tried = (...agos) => ({ comments: { totalCount: agos.length, nodes: agos.map((ms) => note("head7", ago(ms))) } });
  const moves = ["out pr7", "front pr7"];
  for (const [extra, calls] of [[{ mergeable: "CONFLICTING" }, []], [{ mergeable: "UNKNOWN" }, moves], [tried(HOUR), moves], [tried(HOUR, HOUR / 2), []], [tried(3 * HOUR, HOUR), moves]]) {
    const g = github({ fixes: [fix(7, 56, { ...queuedFor(4 * HOUR), ...extra })], builds: [build(1, YOUNG)] });
    await main([], g.deps);
    assert.deepEqual(g.calls, calls, JSON.stringify(extra));
  }
});

test("the build of a fix that jumped earlier doesn't count, because the next jump goes behind it", async () => {
  for (const [builds, calls] of [
    [[{ ...build(1, HOUR), jump: true }, build(2, 0)], ["out pr7", "front pr7"]],
    [[{ ...build(1, HOUR), jump: true }], ["out pr7", "front pr7"]],
    [[{ ...build(1, 0), jump: true }, build(2, HOUR)], []],
    [[], []],
  ]) {
    const g = github({ fixes: [fix(7, 56)], builds });
    const asked = [];
    await main([], { ...g.deps, gql: (query, vars) => { asked.push(query); return g.deps.gql(query, vars); } });
    assert.deepEqual(g.calls, calls);
    assert.match(asked.find((query) => query.startsWith("query($owner")), /entries\(first:50\)\{nodes\{position jump state pullRequest\{number headRefOid\}/);
  }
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
    fix(2, 9, { isInMergeQueue: false, mergeQueueEntry: null, commits: { nodes: [{ commit: { statusCheckRollup: { state: "FAILURE" } } }] } }),
    fix(4, 1),
    fix(5, 9, { comments: { totalCount: 100, nodes: [] } }),
    fix(6, 9, { comments: { totalCount: 1, nodes: [{ body: "Waiting on a test, because it is new.", authorAssociation: "OWNER", author: { login: "owner" } }] } }),
  ];
  const g = github({ fixes, builds: [build(1, 0)] });
  await main(nine, g.deps);
  assert.deepEqual(g.calls, []);
  assert.equal(g.seen.looks, 1);
});

test("a queued fix goes first with an optional check that failed, because GitHub lands it all the same (ouroboros#5928)", async () => {
  const g = github({ fixes: [fix(7, 56, { commits: { nodes: [{ commit: { statusCheckRollup: { state: "FAILURE" } } }] } })], builds: [build(1, 60_000)] });
  await main([], g.deps);
  assert.deepEqual(g.calls, ["out pr7", "front pr7"]);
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

// Moved four hours ago, then what `then` lists: who took it out and put it back since, an hour apart.
const KEEPER = "ouro-merge-keeper";
const movedBefore = (...then) => {
  const events = [removedBy(KEEPER, ago(4 * HOUR)), added(ago(4 * HOUR), KEEPER), ...then.flatMap(([login, reason, back = "someone"], i) => [removedBy(login, ago((then.length - i) * HOUR), reason), added(ago((then.length - i) * HOUR), back)])];
  return { mergeQueueEntry: { position: 140, jump: false }, comments: { totalCount: 1, nodes: [note("head7", ago(4 * HOUR))] }, timelineItems: { nodes: [added(ago(5 * HOUR)), ...events].slice(-20) } };
};
const buildFailed = ["github-merge-queue", "failed_checks"];

test("a moved fix whose build fails in the queue goes first once more when it's queued again, then waits for new commits", async () => {
  const pr = fix(7, 0, movedBefore(buildFailed));
  const run = async (startedAgo) => {
    const g = github({ fixes: [pr], builds: [build(1, startedAgo)] });
    return { waiting: await main(nine, g.deps), calls: g.calls };
  };
  assert.deepEqual(await run(HOUR), { waiting: true, calls: [] }, "it waits for a restart");
  assert.deepEqual(await run(0), { waiting: false, calls: ["out pr7", "front pr7"] }, "a second go");
  const later = new Date(NOW + HOUR).toISOString();
  pr.timelineItems.nodes = [...pr.timelineItems.nodes, removedBy("github-merge-queue", later, "failed_checks"), added(later)].slice(-20);
  pr.mergeQueueEntry = { position: 140, jump: false };
  assert.deepEqual(await run(0), { waiting: false, calls: [] }, "no third go");
  pr.headRefOid = "newer";
  assert.deepEqual(await run(0), { waiting: false, calls: ["out pr7", "front pr7"] }, "new commits start again");
});

test("only a build that failed in the queue right after the move earns a second go", async () => {
  const refused = movedBefore(buildFailed);
  refused.timelineItems.nodes[2] = added(ago(4 * HOUR), "someone");
  const byHand = movedBefore(buildFailed);
  byHand.timelineItems.nodes[1] = removedBy("someone", ago(4 * HOUR));
  const moves = ["out pr7", "front pr7"];
  const cases = {
    "its build failed": [movedBefore(buildFailed), moves],
    "its build timed out": [movedBefore(["github-merge-queue", "checks_timed_out"]), moves],
    "it conflicted": [movedBefore(["github-merge-queue", "merge_conflict"]), []],
    "a person took it out": [movedBefore(["someone", "manual"]), []],
    "the app's other job took it out": [movedBefore([KEEPER, "manual"]), []],
    "a person took it out, then its build failed": [movedBefore(["someone", "manual"], buildFailed), []],
    "the app's other job took it out and put it back, then its build failed": [movedBefore([KEEPER, "manual", KEEPER], buildFailed), []],
    "its build failed twice since": [movedBefore([...buildFailed, KEEPER], buildFailed), []],
    "GitHub refused the front, and it hasn't failed since": [movedBefore(), []],
    "this job couldn't take it out, and a person did": [byHand, []],
    "GitHub refused to take it back at all, so a person queued it (#994)": [refused, []],
  };
  for (const [name, [extra, calls]] of Object.entries(cases)) {
    const g = github({ fixes: [fix(7, 0, extra)], builds: [build(1, 0)] });
    await main(nine, g.deps);
    assert.deepEqual(g.calls, calls, name);
  }
});

test("a moved fix the merge keeper took out because its build failed goes first once more, then waits for new commits", async () => {
  const said = (createdAt, login = KEEPER) => ({ body: "Taken out of the merge queue.\n<!-- ourostack:rearm-merges:own-tests -->", createdAt, author: { login } });
  const after = (comment, ...then) => {
    const extra = movedBefore([KEEPER, "manual"], ...then);
    extra.comments.nodes.push(comment);
    return { ...extra, comments: { ...extra.comments, totalCount: 2 } };
  };
  const moves = ["out pr7", "front pr7"];
  const cases = {
    "it said so just before": [after(said(ago(HOUR + 1000))), moves],
    "it said so about an earlier removal": [after(said(ago(3 * HOUR))), []],
    "it said so only afterwards": [after(said(ago(HOUR - 1000))), []],
    "it said so in the same second": [after(said(ago(HOUR))), moves],
    "a person took it out just after it said so": [(() => {
      const extra = movedBefore(["someone", "manual"]);
      extra.comments = { totalCount: 2, nodes: [...extra.comments.nodes, said(ago(HOUR + 1000))] };
      return extra;
    })(), []],
    "it was queued again between the comment and the removal": [(() => {
      const extra = after(said(ago(HOUR + 3000)));
      extra.timelineItems.nodes[2] = added(ago(HOUR + 2000), KEEPER);
      return extra;
    })(), []],
    "this commit already had its second go": [(() => {
      const extra = after(said(ago(HOUR + 1000)));
      extra.comments = { totalCount: 3, nodes: [note("head7", ago(6 * HOUR)), ...extra.comments.nodes] };
      return extra;
    })(), []],
    "somebody else said so": [after(said(ago(HOUR + 1000), "someone")), []],
    "its build failed again since": [after(said(ago(2 * HOUR + 1000)), buildFailed), []],
  };
  for (const [name, [extra, calls]] of Object.entries(cases)) {
    const g = github({ fixes: [fix(7, 0, extra)], builds: [build(1, 0)] });
    await main(nine, g.deps);
    assert.deepEqual(g.calls, calls, name);
  }
});

test("a moved fix that stepped aside for a pull request that then merged goes first once more", async () => {
  const LATER = ago(90 * 60_000); // It left the queue two hours ago and was queued again an hour ago.
  const says = (body, createdAt = ago(2 * HOUR - 3000), authorAssociation = "MEMBER", id = 55) => ({ body, createdAt, authorAssociation, author: { login: "someone" }, url: `https://github.com/ourostack/app/pull/7#issuecomment-${id}` });
  const ended = says("No longer waiting: it merged\n\n<!-- ouro-hold-ended: 55 -->", ago(HOUR + 20_000), "MEMBER", 56);
  const edited = says(`No longer waiting: #10 merged\n\n<!-- ouro-hold-ended: 55 -->\n\nThis wait ended at 2026-12-28T02:00Z. It was:\n\n> Waiting on the test correction, because its build failed\n> \n> What ends the wait:\n> - #9 merging`);
  const aside = (hold, { who = "someone", why = "manual", before = [], after = [ended], then = [] } = {}) => {
    const extra = movedBefore([who, why], ...then);
    if (!then.length) extra.timelineItems.nodes = [...extra.timelineItems.nodes.slice(0, 3), removedBy(who, ago(2 * HOUR), why), added(ago(HOUR))];
    const nodes = [...before, ...extra.comments.nodes, ...(typeof hold === "string" ? [says(hold)] : [hold]), ...after];
    return { ...extra, comments: { totalCount: nodes.length, nodes } };
  };
  const moves = ["out pr7", "front pr7"];
  const WAIT = "Waiting on the test correction #9 to merge, because queue run 1 failed.\n\nLook again by: 2026-12-28T03:00Z";
  const cases = {
    "the one it waited for merged": [aside(WAIT), { 9: LATER }, moves],
    "its wait ended in its own comment": [aside(edited, { after: [] }), { 9: LATER }, moves],
    "its wait ended in its own comment, and only the one that came of it merged": [aside(edited, { after: [] }), { 9: null, 10: LATER }, []],
    "it named it in full": [aside("**Waiting on** ourostack/app#9, because its build failed"), { 9: LATER }, moves],
    "it named it by its link": [aside("Waiting on https://github.com/ourostack/app/pull/9 to merge"), { 9: LATER }, moves],
    "it named it only as what ends the wait": [aside("Waiting on a test correction, because its build failed\n\nWhat ends the wait: #9 merging"), { 9: LATER }, moves],
    "it named it as what ends the wait on the same line": [aside("Waiting on the test correction, because its build failed. What ends the wait: #9 merging.\n\nLook again by: 2026-12-28T03:00Z"), { 9: LATER }, moves],
    "it named it as what ends the wait in a list": [aside("Waiting on the test correction, because its build failed\n\nLook again by: 2026-12-28T03:00Z\n- **What ends the wait:** #9 merging"), { 9: LATER }, moves],
    "it named it on the line below": [aside("Waiting on the test correction, because its build failed\n\nWhat ends the wait:\n- #9 merging"), { 9: LATER }, moves],
    "what ends the wait names it only as a reason, on the same line": [aside("Waiting on a try on a real phone. What ends the wait: the try, because #9 changed the screen"), { 9: LATER }, []],
    "what ends the wait names it only as a reason, in a list": [aside("Waiting on a try on a real phone\n\n- What ends the wait: the try, because #9 changed the screen"), { 9: LATER }, []],
    "what ended the wait closed without merging": [aside("Waiting on the test correction, because its build failed. What ends the wait: #9 merging."), { 9: null }, []],
    "it named it as what ends the wait, without a colon": [aside("Waiting on the test correction, because its build failed\n\nWhat ends the wait: the test correction, because its build failed\n\nWhat ends the wait is #9 merging"), { 9: LATER }, moves],
    "without a colon it named it only as a reason": [aside("Waiting on a try on a real phone\n\nWhat ends the wait is the try passing, because #9 changed the screen"), { 9: LATER }, []],
    "it named who looks after it": [aside("Waiting on the test correction. What ends the wait: #9 merging. Who looks: the #10 worker."), { 9: LATER }, moves],
    "only the one that names who looks merged": [aside("Waiting on the test correction. What ends the wait: #9 merging. Who looks: the #10 worker."), { 9: null, 10: LATER }, []],
    "it named it only to say who looks": [aside("Waiting on a try on a real phone, because CI has none. What ends the wait: the try passing. Who looks: the #9 worker."), { 9: LATER }, []],
    "it named it only to say who looks, on a later line": [aside("Waiting on a try on a real phone, because CI has none\n\nWhat ends the wait: the try passing, who looks: the #9 worker"), { 9: LATER }, []],
    "it named it after a semicolon": [aside("Waiting on a review of the new test; #9 to merge, because its build failed"), { 9: LATER }, moves],
    "it named it after an i.e.": [aside("Waiting on a correction of the flaky test (i.e. #9) to merge, because its build failed"), { 9: LATER }, moves],
    "it named it after a semicolon in what ends the wait": [aside("Waiting on the new test, because its build failed\n\nWhat ends the wait: the new test is reviewed; #9 merges"), { 9: LATER }, moves],
    "it named it only to say who looks, after a semicolon": [aside("Waiting on a try on a real phone, because CI has none\n\nWhat ends the wait: the try passing; who looks: the #9 worker"), { 9: LATER }, []],
    "it named it only in a later sentence": [aside("Waiting on a try on a real phone. It was #9 that changed the screen."), { 9: LATER }, []],
    "it named it only to say who runs it": [aside("Waiting on a try on a real phone, because CI has none\n\nWhat ends the wait: the try passing, who runs it: the #9 worker"), { 9: LATER }, []],
    "it named it, then who runs it": [aside("Waiting on the test correction, because its build failed\n\nWhat ends the wait: #9 merging, who runs it: the #10 worker"), { 9: LATER }, moves],
    "only the one that names who runs it merged": [aside("Waiting on the test correction, because its build failed\n\nWhat ends the wait: #9 merging, who runs it: the #10 worker"), { 9: null, 10: LATER }, []],
    "it named it only in another sentence": [aside("Waiting on a try on a real phone. It was #9 that changed the screen."), { 9: LATER }, []],
    "it named it beside an issue": [aside("Waiting on #8's correction #9"), { 9: LATER }, moves],
    "the hold came just before it left": [aside(says(WAIT, ago(2 * HOUR + 3000))), { 9: LATER }, moves],
    "the one it waited for closed without merging": [aside(WAIT), { 9: null }, []],
    "the one it waited for had merged before it left": [aside(WAIT), { 9: ago(3 * HOUR) }, []],
    "it waited for something else": [aside("Waiting on a try on a real phone, because CI has none"), { 9: LATER }, []],
    "it named the merged one only as a reason": [aside("Waiting on a try on a real phone, because #9 changed the screen"), { 9: LATER }, []],
    "it waited for another repository's": [aside("Waiting on ourostack/other#9 to merge"), { 9: LATER }, []],
    "the hold still stands": [aside(WAIT, { after: [] }), { 9: LATER }, []],
    "the hold was written after it was queued again": [aside(says(WAIT, ago(HOUR - 3000)), { after: [says(ended.body, ago(HOUR / 2), "MEMBER", 56)] }), { 9: LATER }, []],
    "somebody without write access wrote it": [aside(says(WAIT, undefined, "NONE")), { 9: LATER }, []],
    "it left because of a conflict": [aside(WAIT, { who: "github-merge-queue", why: "merge_conflict" }), { 9: LATER }, []],
    "the app's other job took it out": [aside(WAIT, { who: KEEPER }), { 9: LATER }, []],
    "this commit already had its second go": [aside(WAIT, { before: [note("head7", ago(6 * HOUR))] }), { 9: LATER }, []],
  };
  for (const [name, [extra, merged, calls]] of Object.entries(cases)) {
    const g = github({ fixes: [fix(7, 0, extra)], builds: [build(1, 0)], merged });
    await main(nine, g.deps);
    assert.deepEqual(g.calls, calls, name);
  }
});

test("after a second go for stepping aside, the same commit gets no third, whatever takes it out then", async () => {
  const hold = (id, createdAt) => ({ body: "Waiting on #9 to merge", createdAt, authorAssociation: "MEMBER", author: { login: "someone" }, url: `https://github.com/ourostack/app/pull/7#issuecomment-${id}` });
  const end = (id, createdAt) => ({ ...hold(0, createdAt), body: `No longer waiting: merged\n<!-- ouro-hold-ended: ${id} -->` });
  const pr = fix(7, 0, movedBefore(["someone", "manual"]));
  pr.comments.nodes.push(hold(55, ago(HOUR)), end(55, ago(HOUR)));
  const run = async () => {
    const g = github({ fixes: [pr], builds: [build(1, 0)], merged: { 9: ago(HOUR - 1000) } });
    await main(nine, g.deps);
    return g.calls;
  };
  assert.deepEqual(await run(), ["out pr7", "front pr7"]);
  const later = new Date(NOW + HOUR).toISOString();
  const moved = structuredClone(pr);
  for (const why of [["someone", "manual"], ["github-merge-queue", "failed_checks"]]) {
    Object.assign(pr, structuredClone(moved), { mergeQueueEntry: { position: 140, jump: false } });
    pr.timelineItems.nodes = [...pr.timelineItems.nodes, removedBy(why[0], later, why[1]), added(later)].slice(-20);
    pr.comments.nodes.push(hold(56, later), end(56, later));
    assert.deepEqual(await run(), [], why[1]);
  }
});

test("a moved fix that stepped aside and also left for a failed build or another such wait still has its one second go", async () => {
  const by = { login: "someone" };
  const said = (body, hours, id = hours) => ({ body, createdAt: ago(hours * HOUR), authorAssociation: "MEMBER", author: by, url: `https://github.com/ourostack/app/pull/7#issuecomment-${id}` });
  const wait = (number) => (hours) => [said(`Waiting on #${number} to merge, because its test fails`, hours), said(`No longer waiting: merged\n<!-- ouro-hold-ended: ${hours} -->`, hours, hours + 100)];
  const nothing = () => [];
  const person = ["someone", "manual"];
  // Each step is who took it out and why, and what they said then; the last was an hour ago.
  const left = (...steps) => {
    const extra = movedBefore();
    const start = ago((steps.length + 1) * HOUR);
    const exits = steps.flatMap(([[login, reason]], i) => [removedBy(login, ago((steps.length - i) * HOUR), reason), added(ago((steps.length - i) * HOUR))]);
    extra.timelineItems.nodes = [removedBy(KEEPER, start), added(start, KEEPER), ...exits].slice(-20);
    const nodes = [note("head7", start), ...steps.flatMap(([, say], i) => say(steps.length - i))];
    return { ...extra, comments: { totalCount: nodes.length, nodes } };
  };
  const failed = [buildFailed, nothing];
  const nine9 = [person, wait(9)], ten = [person, wait(10)];
  const soon = (hours) => ago(hours * HOUR - 1000);
  const moves = ["out pr7", "front pr7"];
  const long = Array.from({ length: 9 }, () => failed);
  const cases = {
    "failed, then waited": [[failed, nine9], { 9: soon(1) }, moves],
    "waited twice": [[nine9, ten], { 9: soon(2), 10: soon(1) }, moves],
    "waited, then failed": [[nine9, failed], { 9: soon(2) }, moves],
    "waited twice, and the second closed without merging": [[nine9, ten], { 9: soon(2), 10: null }, []],
    "waited, then conflicted": [[nine9, [["github-merge-queue", "merge_conflict"], nothing]], { 9: soon(2) }, []],
    "waited, then a person took it out without a word": [[nine9, [person, nothing]], { 9: soon(2) }, []],
    "failed twice": [[failed, failed], {}, []],
    "one read can't hold all its exits": [[...long, nine9], { 9: soon(1) }, []],
  };
  for (const [name, [steps, merged, calls]] of Object.entries(cases)) {
    const pr = fix(7, 0, left(...steps));
    const go = async () => {
      const g = github({ fixes: [pr], builds: [build(1, 0)], merged });
      await main(nine, g.deps);
      return g.calls;
    };
    assert.deepEqual(await go(), calls, name);
    if (!calls.length) continue;
    const later = new Date(NOW + HOUR).toISOString();
    pr.timelineItems.nodes.push(removedBy("github-merge-queue", later, "failed_checks"), added(later));
    pr.mergeQueueEntry = { position: 140, jump: false };
    assert.deepEqual(await go(), [], `${name}: no third go`);
  }
});

test("when what it waited for can't be read yet, the job looks again, and says the fix still waits if its time runs out", async () => {
  const at = (body, url) => ({ body, createdAt: ago(HOUR), authorAssociation: "MEMBER", author: { login: "someone" }, url });
  for (const [lasts, error, calls, waits] of [[false, "HTTP 502", ["out pr7", "front pr7"], false], [true, "HTTP 502", [], true], [true, "Could not resolve", [], false]]) {
    const pr = fix(7, 0, movedBefore(["someone", "manual"]));
    pr.comments.nodes.push(at("Waiting on #9", "x-55"), at("No longer waiting: merged", "x-56"));
    let reads = 0;
    const g = github({ fixes: [pr], builds: [build(1, 0)], merged: { 9: ago(HOUR - 1000) }, answer: (kind) => (kind === "merges" && (reads++ === 0 || lasts) ? error : null) });
    assert.equal(await main(nine, g.deps), waits, error);
    assert.deepEqual(g.calls, calls, error);
  }
});

test("when what it waited for can't be read, the fix keeps its place and the others still move", async () => {
  const pr = fix(7, 0, movedBefore(["someone", "manual"]));
  pr.comments.nodes.push({ body: "Waiting on #9", createdAt: ago(HOUR), authorAssociation: "MEMBER", author: { login: "someone" }, url: "x-55" }, { body: "No longer waiting: merged", createdAt: ago(HOUR), authorAssociation: "MEMBER", author: { login: "someone" }, url: "x-56" });
  const g = github({ fixes: [pr, fix(8, 61)], builds: [build(1, 0)], answer: (kind) => (kind === "merges" ? "HTTP 502" : null) });
  await main(nine, g.deps);
  assert.deepEqual(g.calls, ["out pr8", "front pr8"]);
});

test("a fix the merge keeper took out because its build failed stays out until somebody queues it again", async () => {
  // The move and the way back in can share a second, and then the move looks unfinished.
  const at = ago(2 * HOUR);
  const g = github({ fixes: [fix(7, 0, { isInMergeQueue: false, mergeQueueEntry: null,
    comments: { totalCount: 2, nodes: [note("head7", at), { body: "<!-- ourostack:rearm-merges:own-tests -->", createdAt: ago(HOUR + 1000), author: { login: KEEPER } }] },
    timelineItems: { nodes: [removedBy(KEEPER, at), added(at, KEEPER), removedBy(KEEPER, ago(HOUR))] } })], builds: [build(1, HOUR)] });
  await main([], g.deps);
  assert.deepEqual(g.calls, []);
});

test("a move that failed halfway is finished, even with a comment left from a removal that never happened", async () => {
  const g = github({ fixes: [fix(7, 0, { isInMergeQueue: false, mergeQueueEntry: null,
    comments: { totalCount: 2, nodes: [{ body: "<!-- ourostack:rearm-merges:own-tests -->", createdAt: ago(HOUR + 150000), author: { login: KEEPER } }, note("head7", ago(HOUR + 1000))] },
    timelineItems: { nodes: [added(ago(3 * HOUR)), removedBy(KEEPER, ago(HOUR))] } })], builds: [build(1, HOUR)] });
  await main([], g.deps);
  assert.deepEqual(g.calls, ["back pr7"]);
});

const forQueue = { labels: { nodes: [{ name: "fixes-the-queue" }] } };
// A fix for the queue that isn't queued yet, with auto-merge on.
const onItsWay = (extra = {}) => fix(9, 0, { ...forQueue, isInMergeQueue: false, mergeQueueEntry: null, autoMergeRequest: { enabledAt: ago(HOUR) },
  commits: { nodes: [{ commit: { statusCheckRollup: { state: "PENDING" } } }] }, ...extra });

test("a fix labelled for the queue goes in front of the other fixes, wherever it was queued", async () => {
  const g = github({ fixes: [fix(8, 61), fix(7, 56), fix(9, 140, forQueue)], builds: [build(1, 0)] });
  await main(nine, g.deps);
  assert.deepEqual(g.calls, ["out pr9", "front pr9", "out pr7", "front pr7", "out pr8", "front pr8"]);
});

test("when GitHub fails the move of a fix labelled for the queue, no other fix gets in front of it", async () => {
  for (const kind of ["note", "out"]) {
    const fixes = [fix(7, 56), fix(9, 140, forQueue)];
    let failures = 1;
    const answer = (k) => (k === kind && failures-- > 0 ? "HTTP 502" : null);
    await main(nine, github({ fixes, builds: [build(1, 0)], answer }).deps);
    assert.equal(fixes[0].mergeQueueEntry.jump, false, kind);
    const next = github({ fixes, builds: [build(1, 0)] });
    await main(nine, next.deps);
    assert.deepEqual(next.calls, ["out pr9", "front pr9", "out pr7", "front pr7"], kind);
  }
});

test("a fix labelled for the queue that has waited in it for too long still goes in front, in the same look", async () => {
  const g = github({ fixes: [fix(7, 56), fix(9, 140, { ...forQueue, timelineItems: { nodes: [added(ago(LEAD_MS))] } })], builds: [build(1, 0)] });
  await main([], g.deps);
  assert.deepEqual(g.calls, ["out pr9", "front pr9", "out pr7", "front pr7"]);
});

test("of two fixes labelled for the queue, the one that is ready doesn't wait for the other", async () => {
  const g = github({ fixes: [fix(7, 56), fix(8, 61, forQueue), onItsWay()], builds: [build(1, 0)] });
  await main([], g.deps);
  assert.deepEqual(g.calls, ["out pr8", "front pr8"]);
});

test("a fix whose issue links a failed queue run waits for a labelled one too", async () => {
  const ran = { [`${RUN}1`]: { event: "merge_group", checkSuite: { conclusion: "FAILURE" } } };
  const lead = onItsWay();
  const g = github({ fixes: [fix(7, 56), lead], labelled: [lead], queued: [closes(7, `${RUN}1`)], ran, builds: [build(1, 0)] });
  await main([], g.deps);
  assert.deepEqual(g.calls, []);
  assert.match(g.logs.join(), /app#7 waits for ourostack\/app#9/);
});

test("the other fixes wait for a fix for the queue that is on its way, then go behind it", async () => {
  const lead = onItsWay();
  const g = github({ fixes: [fix(7, 56, movedBefore(["github-merge-queue", "failed_checks"])), lead], builds: [build(1, 0)] });
  assert.equal(await main([], g.deps), true, "a run that ends meanwhile is followed by another");
  assert.deepEqual(g.calls, []);
  assert.match(g.logs.join("\n"), /app#7 waits for ourostack\/app#9, which fixes the queue/);
  Object.assign(lead, { isInMergeQueue: true, mergeQueueEntry: { position: 141, jump: false }, autoMergeRequest: null, commits: fix(9, 0).commits });
  await main([], g.deps);
  assert.deepEqual(g.calls, ["out pr9", "front pr9", "out pr7", "front pr7"]);
});

test("a fix for the queue goes first without a restart too, and the others go with it in one go", async () => {
  const fixes = [fix(7, 56), fix(9, 140, { ...forQueue, ...queuedFor(RESTART_MS) })];
  const g = github({ fixes, builds: (looks) => { assert.equal(looks, 1, "one look"); return [build(1, YOUNG)]; } });
  await main([], g.deps);
  assert.deepEqual(g.calls, ["out pr9", "front pr9", "out pr7", "front pr7"]);
});

test("no fix waits more than three hours for the fixes for the queue on their way, with or without a restart", async () => {
  for (const started of [0, HOUR]) {
    for (const [queued, calls] of [[LEAD_MS - 1000, []], [LEAD_MS, ["out pr7", "front pr7"]]]) {
      const g = github({ fixes: [fix(7, 56, queuedFor(queued)), onItsWay()], builds: [build(1, started)] });
      await main([], g.deps);
      assert.deepEqual(g.calls, calls);
    }
  }
});

test("once one fix has waited three hours, all that are ready go in one restart", async () => {
  const g = github({ fixes: [fix(7, 56, queuedFor(LEAD_MS)), fix(8, 61, queuedFor(LEAD_MS - 60_000)), onItsWay()], builds: [build(1, YOUNG)] });
  await main([], g.deps);
  assert.deepEqual(g.calls, ["out pr7", "front pr7", "out pr8", "front pr8"]);
});

test("nothing jumps over a fix that is first in the queue, unless the queue has just restarted or that one jumped", async () => {
  const at = (jump, extra) => fix(8, 0, { ...queuedFor(3 * HOUR), mergeQueueEntry: { position: 1, jump }, ...extra });
  const go = ["out pr7", "front pr7"];
  for (const [mine, first, started, calls] of [[forQueue, at(false, forQueue), HOUR, []], [{}, at(false), HOUR, []], [{}, at(false), 0, go], [{}, at(true), HOUR, go]]) {
    const g = github({ fixes: [fix(7, 56, { ...queuedFor(LEAD_MS), ...mine }), first], builds: [build(1, started, 8), build(2, started)] });
    await main([], g.deps);
    assert.deepEqual(g.calls, calls);
  }
});

test("an old fix that can't go by itself doesn't end the others' wait for a fix for the queue", async () => {
  const triedTwice = { comments: { totalCount: 2, nodes: [note("head7", ago(HOUR)), note("head7", ago(HOUR / 2))] } };
  for (const [why, extra, number] of [["it conflicts", { mergeable: "CONFLICTING" }], ["it is being built", {}, 7], ["it was tried twice", triedTwice]]) {
    for (const started of [0, HOUR]) {
      const g = github({ fixes: [fix(7, 56, { ...queuedFor(4 * HOUR), ...extra }), fix(8, 61, queuedFor(RESTART_MS)), onItsWay()], builds: [build(1, started, number)] });
      await main([], g.deps);
      assert.deepEqual(g.calls, [], why);
    }
  }
});

test("a fix queued for two hours takes a newer fix for the queue in front of it, but not while another is on its way or first", async () => {
  const newer = fix(8, 140, { ...forQueue, ...queuedFor(60_000) });
  const first = fix(9, 1, { ...forQueue, ...queuedFor(9 * HOUR) });
  for (const [others, queued, calls] of [[[newer], RESTART_MS, ["out pr8", "front pr8", "out pr7", "front pr7"]], [[newer, onItsWay()], RESTART_MS, []], [[first], RESTART_MS, []], [[first], 9 * HOUR, []]]) {
    const g = github({ fixes: [fix(7, 56, queuedFor(queued)), ...others], builds: [build(1, YOUNG)] });
    assert.equal(await main([], { ...g.deps, sleep: async (ms) => { if (ms === 20_000) throw new Error("one look"); } }).catch((err) => err.message), calls.length ? "one look" : true);
    assert.deepEqual(g.calls, calls);
  }
});

test("a fix for the queue that is stuck, can't join or is for another queue doesn't keep the others waiting", async () => {
  const state = (s) => ({ commits: { nodes: [{ commit: { statusCheckRollup: { state: s } } }] } });
  const queued = (addedAgo) => ({ isInMergeQueue: true, mergeQueueEntry: { position: 141, jump: false }, autoMergeRequest: null, timelineItems: { nodes: [added(ago(addedAgo))] } });
  const hold = { body: "Waiting on a test, because it is new.", authorAssociation: "OWNER", author: { login: "owner" } };
  const refused = { comments: { totalCount: 1, nodes: [note("head9", ago(HOUR))] }, timelineItems: { nodes: [removedBy(KEEPER, ago(HOUR)), added(ago(HOUR), "someone"), removedBy("someone", ago(HOUR))] } };
  const dropped = (addedAgo, reason = "failed_checks") => ({ ...state("SUCCESS"), autoMergeRequest: null, timelineItems: { nodes: [added(ago(9 * HOUR)), removedBy("github-merge-queue", ago(addedAgo), reason)] } });
  const [moves, stays] = [["out pr7", "front pr7"], []];
  const cases = {
    "its checks run": [onItsWay(), stays],
    "its checks passed and GitHub hasn't queued it yet": [onItsWay(state("SUCCESS")), stays],
    "it is queued and an optional check runs": [onItsWay(queued(HOUR)), stays],
    "it is queued and an optional check has run for too long": [onItsWay(queued(LEAD_MS)), moves],
    "its checks have run for too long": [onItsWay({ autoMergeRequest: { enabledAt: ago(LEAD_MS) } }), moves],
    "its checks failed": [onItsWay(state("FAILURE")), moves],
    "it conflicts": [onItsWay({ mergeable: "CONFLICTING" }), moves],
    "it is on hold": [onItsWay({ comments: { totalCount: 1, nodes: [hold] } }), moves],
    "nobody turned auto-merge on": [onItsWay({ autoMergeRequest: null }), moves],
    "it has no go left": [onItsWay(refused), moves],
    "it is first in the queue, however long that took": [onItsWay({ ...queued(9 * HOUR), ...state("SUCCESS"), mergeQueueEntry: { position: 1, jump: false } }), stays],
    "its build in the queue just failed": [onItsWay(dropped(HOUR)), stays],
    "the merge keeper took it out because its build failed": [onItsWay({ ...dropped(HOUR), timelineItems: { nodes: [added(ago(9 * HOUR)), removedBy(KEEPER, ago(HOUR))] },
      comments: { totalCount: 1, nodes: [{ body: "<!-- ourostack:rearm-merges:own-tests -->", createdAt: ago(HOUR + 1000), author: { login: KEEPER } }] } }), stays],
    "its dropped build edits a workflow": [onItsWay({ ...dropped(HOUR), files: [{ filename: ".github/workflows/ci.yml" }] }), stays],
    "its dropped build has an incomplete file list": [onItsWay({ ...dropped(HOUR), files: [] }), moves],
    "its build in the queue failed long ago": [onItsWay(dropped(LEAD_MS)), moves],
    "its build in the queue failed a second time after a move": [onItsWay({ ...dropped(HOUR), comments: { totalCount: 2, nodes: [note("head9", ago(4 * HOUR)), note("head9", ago(2 * HOUR))] } }), moves],
    "somebody took it out": [onItsWay(dropped(HOUR, "manual")), moves],
    "this job moved it, and it is first now": [onItsWay({ ...queued(HOUR), ...state("SUCCESS"), mergeQueueEntry: { position: 1, jump: true } }), moves],
    "it is behind only fixes this job moved": [onItsWay({ ...queued(HOUR), mergeQueueEntry: { position: 2, jump: true } }), moves],
    "it is for another branch": [onItsWay({ baseRefName: "next" }), moves],
    "it is for another repository": [onItsWay({ repository: { owner: { login: "ourostack" }, name: "other" } }), moves],
    "it isn't for the queue": [onItsWay({ labels: { nodes: [{ name: "priority" }] } }), moves],
  };
  for (const [name, [lead, calls]] of Object.entries(cases)) {
    const g = github({ fixes: [fix(7, 56), lead], builds: [build(1, 0)] });
    await main([], g.deps);
    assert.deepEqual(g.calls, calls, name);
  }
});

test("a second go that GitHub refuses halfway is settled like the first", async () => {
  // Out, and refused both the front and the end: the next run puts it back.
  let pr = fix(7, 0, movedBefore(buildFailed));
  let g = github({ fixes: [pr], builds: [build(1, 0)], answer: (kind) => (kind === "front" || kind === "back" ? "HTTP 502" : null) });
  await assert.rejects(main(nine, g.deps), /app#7 is OUT of the queue/);
  g = github({ fixes: [pr], builds: [build(1, 0)] });
  await main(nine, g.deps);
  assert.deepEqual(g.calls, ["back pr7"]);
  // It never left its place: the next run tries again.
  pr = fix(7, 0, movedBefore(buildFailed));
  g = github({ fixes: [pr], builds: [build(1, 0)], answer: (kind) => (kind === "out" ? "HTTP 502" : null) });
  await main(nine, g.deps);
  assert.equal(pr.mergeQueueEntry.jump, false);
  g = github({ fixes: [pr], builds: [build(1, 0)] });
  await main(nine, g.deps);
  assert.equal(pr.mergeQueueEntry.jump, true);
});

test("the read asks who moved each entry, and why it left", async () => {
  const g = github({ fixes: [fix(7, 56)], builds: [build(1, HOUR)] });
  const asked = [];
  await main([], { ...g.deps, gql: (query, vars) => { asked.push(query); return g.deps.gql(query, vars); } });
  const read = asked.find((q) => q.startsWith("query{nodes"));
  assert.match(read, /timelineItems\(last:20,/);
  assert.match(read, /labels\(first:20\)\{nodes\{name\}\}/);
  assert.match(read, /on AddedToMergeQueueEvent\{createdAt actor\{login\}\}/);
  assert.match(read, /on RemovedFromMergeQueueEvent\{createdAt reason actor\{login\}\}/);
});

test("a pull request that closes an open issue about its repository's red main goes first without a label", async () => {
  const elsewhere = { closedByPullRequestsReferences: { nodes: [{ id: "pr9", repository: { nameWithOwner: "ourostack/other" } }] } };
  const issues = [redMain([7]), redMain([], elsewhere), redMain([6], { title: "Say when the main is redrawn" })];
  const reportedIssues = [redMain([8], { title: "Main red: #5 broke CI" })];
  const g = github({ fixes: [fix(6, 50), fix(7, 56), fix(8, 61), fix(9, 70)], labelled: [], issues, reportedIssues, builds: [build(1, 0)] });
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

test("a faster check keeps its place in the queue, though the slow-check finder labelled its issue `priority`", async () => {
  const title = titleFor(".github/workflows/ci.yml");
  const closes = github({ fixes: [fix(6, 50), fix(7, 56)], labelled: [], hit: [redMain([7], { title })], builds: [build(1, 0)] });
  await main(nine, closes.deps);
  assert.deepEqual(closes.calls, []);
  const open = { 1: issue("| Check | Usually |", { title, labels: { nodes: [{ id: "L1", name: "priority" }] } }) };
  const relates = github({ fixes: [fix(7, 56)], labelled: [], relating: [[says(7, "Relates to #1.")]], open, builds: [build(1, 0)] });
  await main(nine, relates.deps);
  assert.deepEqual(relates.calls, []);
});

test("a fix that only relates to an open issue a person is hitting goes first without a label", async () => {
  const hit = (extra = {}) => issue("They hear nothing.", { labels: { nodes: [{ id: "L0", name: "bug" }, { id: "L1", name: "priority" }] }, ...extra });
  const open = { 1: hit(), 2: issue("Nicer words", { labels: { nodes: [{ name: "bug" }] } }), 3: hit({ state: "CLOSED" }), 4: hit({ repository: { nameWithOwner: "ourostack/moved" } }), 5: hit({ id: "PR_5" }) };
  const moved = ["out pr7", "front pr7"];
  for (const [what, [body, calls]] of Object.entries({
    "an issue labelled `priority`": ["Relates to #1. It stays open until it's tried.", moved],
    "one of two issues": ["Relates to #2 and #1", moved],
    "an issue nobody is hitting": ["Relates to #2", []],
    "a closed issue": ["Relates to #3", []],
    "an issue that moved to another repository": ["Relates to #4", []],
    "a pull request": ["Relates to #5", []],
    "a mention": ["Found beside #1.", []],
  })) {
    const g = github({ fixes: [fix(7, 56)], labelled: [], relating: [[says(7, body)]], open, builds: [build(1, 0)] });
    const asked = [];
    const labelled = [];
    await main(nine, { ...g.deps, gql: async (query, vars) => {
      asked.push(query);
      if (query.includes("addLabelsToLabelable")) return void labelled.push(`${vars.label} ${vars.id}`, g.calls.length);
      return g.deps.gql(query, vars);
    } });
    assert.deepEqual(g.calls, calls, what);
    assert.deepEqual(labelled, calls.length ? ["L1 pr7", 0] : [], `${what}: it gets the label once, before it leaves the queue`);
    assert.ok(asked.filter((query) => query.startsWith("query{i0:")).every((query) => query.includes("labels(first:20){nodes{id name}}")), "it asks for the labels");
  }
});

test("the search for labelled pull requests and issues asks for `priority`", async () => {
  const g = github({ fixes: [], builds: [] });
  const asked = [];
  await main([], { ...g.deps, gql: (query, vars) => { asked.push(query); return g.deps.gql(query, vars); } });
  assert.match(asked[0], /labelled:search\(query:"[^"]* is:pr label:[^"\s]*\bpriority\b/);
  assert.match(asked[0], /reported:search\(query:"[^"]* is:issue in:title \\"main red\\""/);
  assert.match(asked[0], /hit:search\(query:"[^"]* is:issue label:priority linked:pr"/);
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
  writeFileSync(join(dir, "answer.json"), JSON.stringify({ data: { labelled: { nodes: [out] }, titled: { nodes: [] }, reported: { nodes: [] }, filed: { nodes: [] }, hit: { nodes: [] }, queued: { nodes: [] }, relating: { nodes: [], pageInfo: {} }, nodes: [out] } }));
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
