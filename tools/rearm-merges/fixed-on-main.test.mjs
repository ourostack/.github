import assert from "node:assert/strict";
import { test } from "node:test";
import { AT_ONCE, run } from "./fixed-on-main.mjs";
import { isLanding, setTransport } from "./rearm-merges.mjs";

const NOW = Date.parse("2026-12-31T12:00:00Z");
const ago = (minutes) => new Date(NOW - minutes * 60_000).toISOString();
const AUTHOR = "a".repeat(40);
const MERGE = "b".repeat(40);
const suites = (runs) => ({ checkSuites: { nodes: runs.map(([conclusion, at]) => ({ createdAt: at, checkRuns: { nodes: [{ conclusion, startedAt: at }] } })) }, status: null });
const landed = (at, runs, headRuns = []) => ({ committedDate: at, ...suites(runs), associatedPullRequests: { nodes: [{ mergedAt: at, commits: { nodes: [{ commit: suites(headRuns) }] } }] } });
const note = (tries, at, { outcome = "updated", commit = AUTHOR, login = "ouro-merge-keeper" } = {}) => ({
  id: "note", author: { login }, body: `It was updated.\n\n<!-- ourostack:fixed-on-main:${outcome}:${commit}:${tries}:${at} -->`,
});

// A pull request that failed "Tests" three hours ago; main was fixed an hour ago and passes it.
function world({ prs = [{}], main = [landed(ago(60), [["SUCCESS", ago(55)]]), landed(ago(200), [["FAILURE", ago(195)]])], running = 0, onUpdate = () => ({}) } = {}) {
  const calls = [];
  const lines = [];
  const open = prs.map(({ checks = [["Tests", "FAILURE", ago(180), ago(170)]], comments = [], commits = [[AUTHOR, "Somebody", 1]], ...rest }, i) => ({
    id: `PR${i + 1}`, number: i + 1, state: "OPEN", createdAt: ago(1000 - i), isDraft: false, isInMergeQueue: false, isCrossRepository: false, mergeable: "MERGEABLE",
    baseRefName: "main", headRefOid: commits.at(-1)[0], repository: { nameWithOwner: "ourostack/example" }, mergeQueue: null, autoMergeRequest: { enabledBy: { login: "arimendelow" } },
    labels: { nodes: [] }, closingIssuesReferences: { nodes: [] }, files: { totalCount: 1, nodes: [{ path: "a.js", changeType: "MODIFIED" }] },
    comments: { totalCount: comments.length, nodes: comments },
    branch: { nodes: commits.map(([oid, name, parents]) => ({ commit: { oid, author: { name }, parents: { totalCount: parents } } })) },
    checks, state_: "FAILURE", ...rest,
  }));
  const listed = (pr) => ({ ...pr, commits: { nodes: [{ commit: { author: { name: "Somebody" }, parents: { totalCount: 1 }, statusCheckRollup: { state: "FAILURE" } } }] } });
  const going = Array.from({ length: running }, (_, i) => ({
    id: `R${i}`, number: 900 + i, repository: { nameWithOwner: "ourostack/example" }, autoMergeRequest: {}, mergeable: "MERGEABLE",
    commits: { nodes: [{ commit: { author: { name: "ouro-merge-keeper[bot]" }, parents: { totalCount: 2 }, statusCheckRollup: { state: "PENDING" } } }] },
  }));
  setTransport((query, vars) => {
    if (query.startsWith("mutation")) {
      const name = /\{(\w+)\(/.exec(query)[1];
      calls.push([name, vars]);
      return name === "updatePullRequestBranch" ? onUpdate(vars) : {};
    }
    if (query.includes("search(")) return { search: { pageInfo: { hasNextPage: false }, nodes: [...open.map(listed), ...going] } };
    if (query.includes("history(")) return { repository: { ref: { target: { history: { pageInfo: { hasNextPage: false }, nodes: main } } } } };
    const pr = open.find(({ id }) => id === vars.id);
    if (query.includes("isRequired")) {
      return { node: { commits: { nodes: [{ commit: { statusCheckRollup: { state: "FAILURE", contexts: { pageInfo: { hasNextPage: false }, nodes: pr.checks.map(([name, conclusion, started, ended, required = true]) => (
        { __typename: "CheckRun", name, conclusion, startedAt: started, completedAt: ended, checkSuite: { createdAt: started }, isRequired: required })) } } } }] } } };
    }
    return { node: { ...pr, commits: { nodes: [{ commit: { oid: pr.headRefOid, committedDate: ago(180), statusCheckRollup: { state: "FAILURE" } } }] } } };
  });
  const result = run({ dryRun: false, now: NOW, log: (line) => lines.push(line) });
  return { calls, log: lines.join("\n"), names: calls.map(([name]) => name), ...result };
}

test("main is merged in once every failed required check has passed on a newer main, and the pull request says so", () => {
  const { calls, names } = world();
  assert.deepEqual(names, ["updatePullRequestBranch", "addComment"]);
  assert.equal(calls[0][1].head, AUTHOR);
  assert.match(calls[1][1].b, /`Tests`, which now passes on `main`/);
  assert.match(calls[1][1].b, new RegExp(`fixed-on-main:updated:${AUTHOR}:1:`));
});

test("nothing is updated while main hasn't been fixed since the failed run", () => {
  assert.deepEqual(world({ main: [landed(ago(60), [["FAILURE", ago(55)]]), landed(ago(70), [["SUCCESS", ago(65)]])] }).names, [], "main's last word is a failure");
  assert.deepEqual(world({ main: [landed(ago(190), [["SUCCESS", ago(185)]])] }).names, [], "it was tested on a main that already passed");
  assert.deepEqual(world({ main: [landed(ago(60), [["SKIPPED", ago(55)]])] }).names, [], "a skipped check says nothing");
  const two = [["Tests", "FAILURE", ago(180), ago(170)], ["Other", "FAILURE", ago(30), ago(29)]];
  assert.deepEqual(world({ prs: [{ checks: two }] }).names, [], "one of two failed on the fixed main too");
});

test("running a failed job again doesn't make its old main newer", () => {
  assert.deepEqual(world({ prs: [{ checks: [["Tests", "FAILURE", ago(180), ago(40)]] }] }).names, ["updatePullRequestBranch", "addComment"]);
});

test("a check main never runs is judged by the pull requests merged since", () => {
  assert.deepEqual(world({ main: [landed(ago(60), [], [["SUCCESS", ago(90)]]), landed(ago(70), [], [["FAILURE", ago(80)]])] }).names, ["updatePullRequestBranch", "addComment"]);
  assert.deepEqual(world({ main: [landed(ago(60), [], [["SUCCESS", ago(200)]])] }).names, [], "it passed there on an older main than this one failed on");
  assert.deepEqual(world({ main: [landed(ago(60), [])] }).names, []);
});

test("one that's held, just failed, or failed only an optional check is left alone", () => {
  const left = (pr) => assert.deepEqual(world({ prs: [pr] }).names, []);
  left({ labels: { nodes: [{ name: "waiting" }] } });
  left({ autoMergeRequest: null });
  left({ isInMergeQueue: true });
  left({ mergeable: "CONFLICTING" });
  left({ checks: [["Tests", "FAILURE", ago(100), ago(10)]] });
  left({ checks: [["Tests", "FAILURE", ago(180), ago(170), false]] });
});

test("one that keeps failing waits 3 hours for its second run and 12 for its third, and a push starts the count again", () => {
  const kept = [[AUTHOR, "Somebody", 1], [MERGE, "ouro-merge-keeper[bot]", 2]];
  const tried = (tries, minutes, commits = kept) => world({ prs: [{ commits, comments: [note(tries, ago(minutes))] }] });
  assert.deepEqual(tried(1, 175).names, []);
  const second = tried(1, 185);
  assert.deepEqual(second.names, ["updatePullRequestBranch", "updateIssueComment"]);
  assert.match(second.calls[1][1].b, new RegExp(`:${AUTHOR}:2:`));
  assert.deepEqual(tried(2, 700).names, []);
  assert.deepEqual(tried(2, 725).names, ["updatePullRequestBranch", "updateIssueComment"]);
  const pushed = tried(2, 175, [...kept, ["c".repeat(40), "Somebody", 1]]);
  assert.match(pushed.calls[1][1].b, new RegExp(`:${"c".repeat(40)}:1:`));
  assert.deepEqual(world({ prs: [{ commits: kept, comments: [note(1, ago(10), { login: "somebody" })] }] }).names, ["updatePullRequestBranch", "addComment"], "anybody can write the marker");
});

test("a workflow file GitHub won't let the app merge is left to its owner, who is told once", () => {
  const refuse = () => { throw new Error("refusing to allow a GitHub App to create or update workflow `.github/workflows/a.yml` without `workflows` permission"); };
  const told = world({ onUpdate: refuse });
  assert.deepEqual(told.names, ["updatePullRequestBranch", "addComment"]);
  assert.match(told.calls[1][1].b, /Merge `main` into it/);
  assert.deepEqual(world({ prs: [{ comments: [note(1, ago(5000), { outcome: "refused" })] }] }).names, []);
  // The app turned its auto-merge on, and couldn't queue it again with a merge commit in it.
  const queued = { mergeQueue: { configuration: { mergeMethod: "REBASE" } }, files: { totalCount: 1, nodes: [{ path: ".github/workflows/a.yml", changeType: "MODIFIED" }] } };
  assert.deepEqual(world({ prs: [{ ...queued, autoMergeRequest: { enabledBy: { login: "ouro-merge-keeper" } } }] }).names, ["addComment"]);
  assert.deepEqual(world({ prs: [queued] }).names, ["updatePullRequestBranch", "addComment"]);
});

test("a repository gets a few such runs at once, for those with the fewest so far first", () => {
  const prs = [{ comments: [note(1, ago(600))] }, {}, {}, {}];
  const { calls } = world({ prs });
  assert.deepEqual(calls.filter(([name]) => name === "updatePullRequestBranch").map(([, { id }]) => id), ["PR2", "PR3", "PR4"]);
  assert.deepEqual(world({ running: AT_ONCE }).names, []);
});

test("one that can't be updated doesn't stop the others, and the run fails", () => {
  const before = process.exitCode;
  const { calls, failed } = world({ prs: [{}, {}], onUpdate: ({ id }) => { if (id === "PR1") throw new Error("not allowed"); return {}; } });
  process.exitCode = before;
  assert.equal(failed, 1);
  assert.deepEqual(calls.filter(([name]) => name === "addComment").map(([, { id }]) => id), ["PR2"]);
});

test("nobody's turn waits for such a run (#1261)", () => {
  const pr = (comments) => ({
    repository: { nameWithOwner: "ourostack/example" }, baseRefName: "main", mergeable: "MERGEABLE", mergeStateStatus: "BLOCKED", autoMergeRequest: {}, labels: { nodes: [] },
    comments: { nodes: comments }, commits: { nodes: [{ commit: { committedDate: ago(20), statusCheckRollup: { state: "PENDING" } } }] },
  });
  assert.equal(isLanding(pr([]), NOW), true);
  assert.equal(isLanding(pr([note(1, ago(20))]), NOW), false);
  assert.equal(isLanding(pr([note(1, ago(300))]), NOW), true);
});
