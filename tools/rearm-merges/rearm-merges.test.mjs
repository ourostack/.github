import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mock, test } from "node:test";
import { baseConflictChecker, checkBaseConflict } from "./base-conflicts.mjs";
import { failsItsOwnTests as judgeQueue, removals, removeOwnFailures, whatFailed, whyItLeft } from "./own-tests.mjs";
import {
  RULESET,
  CLOUD_LINE,
  cleanBody,
  messageFor,
  needsRearm,
  needsUpdate,
  needsChecksRestart,
  NO_CHECKS_GRACE_MS,
  RESTART_MARKER,
  readyWithoutAutoMerge,
  owedAutoMerge,
  offerDropped,
  sayClashes,
  rearm,
  settledAfterFailure,
  MERGE_LABEL,
  openPrs,
  isUnmergeable,
  withRetry,
  readableData,
  processPrs,
  setTransport,
  ghArgs,
  main,
} from "./rearm-merges.mjs";

// The keeper runs these tests in each of its jobs, where GitHub would show a made-up pull request's "::error" as a real one.
mock.method(console, "log", () => {});

const green = { commits: { nodes: [{ commit: { statusCheckRollup: { state: "SUCCESS" } } }] } };

test("cleanBody drops AI and bot credit lines and keeps the rest", () => {
  const body = [
    "Fixes the thing.",
    "",
    "Co-authored-by: Copilot <223556219+Copilot@users.noreply.github.com>",
    "Co-authored-by: copilot-swe-agent[bot] <198982749+Copilot@users.noreply.github.com>",
    "Assisted-by: Claude",
    "Co-authored-by: Ari Mendelow <16390116+arimendelow@users.noreply.github.com>",
    "Desk-Task: a/b",
  ].join("\r\n");
  const out = cleanBody(body);
  assert.equal(out, "Fixes the thing.\n\nCo-authored-by: Ari Mendelow <16390116+arimendelow@users.noreply.github.com>\nDesk-Task: a/b");
  assert.ok(!RULESET.test(out));
});

test("cleanBody tolerates an empty body and collapses the gap a removed line leaves", () => {
  assert.equal(cleanBody(null), "");
  assert.equal(cleanBody("a\n\nCo-authored-by: Copilot <x>\n\nb"), "a\n\nb");
});

test("messageFor names the PR number in the headline", () => {
  assert.deepEqual(messageFor({ title: "Do it", number: 21, body: "x" }), { headline: "Do it (#21)", body: "x" });
});

test("needsRearm is true only for auto-merge on the default message", () => {
  assert.equal(needsRearm({ autoMergeRequest: null }), false);
  assert.equal(needsRearm({ autoMergeRequest: { commitHeadline: null } }), true);
  assert.equal(needsRearm({ autoMergeRequest: { commitHeadline: "Do it (#1)" } }), false);
});

test("readyWithoutAutoMerge needs green checks, no auto-merge, no review hold", () => {
  assert.equal(readyWithoutAutoMerge({ ...green, mergeStateStatus: "BLOCKED" }), true);
  assert.equal(readyWithoutAutoMerge({ ...green, mergeStateStatus: "CLEAN" }), true);
  assert.equal(readyWithoutAutoMerge({ ...green, mergeStateStatus: "DIRTY" }), false);
  assert.equal(readyWithoutAutoMerge({ ...green, mergeStateStatus: "BLOCKED", reviewDecision: "REVIEW_REQUIRED" }), false);
  assert.equal(readyWithoutAutoMerge({ ...green, mergeStateStatus: "BLOCKED", autoMergeRequest: {} }), false);
  assert.equal(readyWithoutAutoMerge({ ...green, mergeStateStatus: "BLOCKED", isDraft: true }), false);
  assert.equal(readyWithoutAutoMerge({ commits: { nodes: [{ commit: { statusCheckRollup: { state: "FAILURE" } } }] }, mergeStateStatus: "BLOCKED" }), false);
});

// GitHub's two answers about a branch that edits ci.yml: how it compares with its base, and the versions of the file.
const CI = ".github/workflows/ci.yml";
const aboutWorkflow = ({ baseChanged = false, commits = [{ parents: [{}] }], files = [{ filename: CI }], missing } = {}) => (query) => {
  if (query.startsWith("GET ")) return { base_commit: { sha: "b" }, merge_base_commit: { sha: "s" }, total_commits: commits.length, commits, files };
  if (!/start0:object/.test(query)) return undefined;
  const at = (oid) => ({ oid });
  return { repository: { base: at("b"), start: missing ? null : at("s"), head: at("h"), base0: at(baseChanged ? "2" : "1"), start0: at("1"), head0: at("3") } };
};

test("a PR whose workflow edit GitHub would refuse, or that can't be read, keeps the auto-merge it has (#536, #1118)", (t) => {
  const pr = (over) => ({ id: "P", number: 4830, title: "T", body: "", url: "https://github.com/ourostack/ouro-ui/pull/4830", baseRefName: "main", mergeQueue: null, repository: { nameWithOwner: "ourostack/ouro-ui" },
    autoMergeRequest: { mergeMethod: "SQUASH" }, commits: { nodes: [{ commit: { oid: "h" } }] }, files: { totalCount: 1, nodes: [{ path: CI }] }, ...over });
  const run = (answer, over) => {
    const writes = recordMutations(t, answer);
    const said = [];
    rearm(pr(over), { log: (line) => said.push(line) });
    return [writes.map(([op]) => op), said[0]];
  };
  const armed = ["disablePullRequestAutoMerge", "enablePullRequestAutoMerge"];
  const merged = [{ parents: [{}, {}] }];
  const queue = { mergeQueue: { configuration: { mergeMethod: "REBASE" } } };
  const renamed = { files: { totalCount: 1, nodes: [{ path: "docs/ci.yml", changeType: "RENAMED" }] } };
  const from = [{ filename: "docs/ci.yml", previous_filename: CI }];
  assert.deepEqual(run(aboutWorkflow())[0], armed, "the base still has the file as it was");
  assert.deepEqual(run(aboutWorkflow({ commits: merged }))[0], armed, "without a queue, a merged-in base is fine");
  assert.deepEqual(run(aboutWorkflow({ files: [{ filename: "a.ts", previous_filename: "b.ts" }] }), renamed)[0], armed, "an ordinary rename");
  for (const [why, answer, over] of [
    ["the base changed it too", aboutWorkflow({ baseChanged: true })],
    ["a file moved away that the base changed", aboutWorkflow({ baseChanged: true, files: from }), renamed],
    ["one beyond the files that were read", aboutWorkflow({ baseChanged: true }), { files: { totalCount: 101, nodes: [{ path: "a.ts" }] } }],
    ["a queue replays the merge commit", aboutWorkflow({ commits: merged }), queue],
    ["a commit is missing", aboutWorkflow({ missing: true })],
    ["GitHub doesn't answer", () => { throw new Error("HTTP 502"); }],
  ]) {
    const [ops, said] = run(answer, over);
    assert.deepEqual(ops, [], why);
    assert.match(said, /left ourostack\/ouro-ui#4830 as it is.*gh ouro-pr merge https/, why);
  }
});

test("the owner hears when the base changes the workflow between the check and the re-arm (#1118)", (t) => {
  const about = aboutWorkflow();
  const said = [];
  setTransport((query, vars) => {
    if (/enablePullRequestAutoMerge/.test(query)) throw new Error("refusing to allow a GitHub App to create or update workflow without `workflows` permission");
    if (/addComment/.test(query)) said.push(vars.b);
    return about(query) ?? {};
  });
  t.after(() => setTransport(null));
  rearm(takenOut({ mergeQueue: null, autoMergeRequest: { mergeMethod: "SQUASH" }, files: { totalCount: 1, nodes: [{ path: CI }] } }), { log: () => {} });
  assert.equal(said.length, 1);
  assert.match(said[0], /Auto-merge is off here.*gh ouro-pr merge /);
});

test("the owner hears once each time GitHub turns auto-merge off over a workflow file (#1118)", (t) => {
  const writes = recordMutations(t, () => assert.fail("unexpected read"));
  const off = (over = {}, at = "2026-12-29T02:00:00Z", reasonCode = "workflow_policy_update_error") => takenOut({ mergeQueue: null, mergeStateStatus: "CLEAN", lastMove: { nodes: [{ __typename: "AutoMergeDisabledEvent", createdAt: at, reasonCode }] }, ...over });
  const run = (pr, opts = {}) => {
    writes.length = 0;
    processPrs([pr], new Set(), { log: () => {}, ...opts });
    return writes.map(([op, v]) => (op === "addComment" ? v.b : op));
  };
  const [text, ...rest] = run(off());
  assert.match(text, /GitHub turned auto-merge off.*gh ouro-pr merge /);
  assert.deepEqual(rest, []);
  const comments = { totalCount: 1, nodes: [keeperSaid(text, "2026-12-29T02:05:00Z")] };
  assert.deepEqual(run(off({ comments })), []);
  assert.equal(run(off({ comments }, "2026-12-29T04:00:00Z")).length, 1, "it happened again");
  assert.deepEqual(run(off({}, undefined, null)), [], "somebody turned it off");
  assert.deepEqual(run(off({ isDraft: true })), []);
  assert.deepEqual(run(off(), { dryRun: true }), []);
});

test("restarting a PR's checks tells the owner when that loses auto-merge for good (#1118)", (t) => {
  const pr = { ...takenOut({ mergeQueue: null, autoMergeRequest: { mergeMethod: "SQUASH", commitHeadline: "T (#8)" }, lastMove: { nodes: [] }, files: { totalCount: 1, nodes: [{ path: CI }] } }), url: "u",
    commits: { nodes: [{ commit: { oid: "h", committedDate: "2026-12-29T03:00:00Z", statusCheckRollup: null } }] } };
  const run = (about) => {
    const writes = recordMutations(t, (query) => about(query) ?? { node: { comments: { nodes: [] } } });
    assert.equal(processPrs([{ ...pr }], new Set(), { log: () => {} }).failed, 0);
    return writes;
  };
  const back = "enablePullRequestAutoMerge";
  assert.equal(run(aboutWorkflow()).at(-1)[0], back);
  assert.equal(run(aboutWorkflow({ missing: true })).at(-1)[0], back, "it still tries when it can't tell");
  for (const said of ["HTTP 502", "API rate limit exceeded for installation ID 1. (HTTP 403)"]) {
    assert.deepEqual(run((query) => { if (query.startsWith("GET ")) throw new Error(said); }), [], "left for the next look");
  }
  const [op, { b }] = run(aboutWorkflow({ baseChanged: true })).at(-1);
  assert.equal(op, "addComment");
  assert.match(b, /turned auto-merge off.*gh ouro-pr merge u/);
});

test("a restart that stops halfway turns the run red, whatever stopped it (#1118)", (t) => {
  const pr = { ...takenOut({ mergeQueue: null, autoMergeRequest: { mergeMethod: "SQUASH", commitHeadline: "T (#8)" }, lastMove: { nodes: [] }, files: { totalCount: 1, nodes: [{ path: "a" }] } }), url: "u",
    commits: { nodes: [{ commit: { oid: "h", committedDate: "2026-12-29T03:00:00Z", statusCheckRollup: null } }] } };
  t.after(() => setTransport(null));
  const quota = "API rate limit exceeded for installation ID 1. (HTTP 403)";
  const failedAt = (step, said = quota) => {
    let refused = false;
    setTransport((query) => {
      if (query.includes(step) || (refused && query.includes("addComment"))) {
        refused = true;
        throw new Error(query.includes("addComment") ? quota : said);
      }
      return { node: { comments: { nodes: [] } } };
    });
    return processPrs([{ ...pr }], new Set(), { log: () => {} }).failed;
  };
  assert.equal(failedAt("closePullRequest"), 0, "nothing changed yet");
  for (const step of ["reopenPullRequest", "addComment", "enablePullRequestAutoMerge"]) assert.equal(failedAt(step), 1, step);
  assert.equal(failedAt("enablePullRequestAutoMerge", "error connecting to api.github.com"), 1, "an error it doesn't know");
  assert.equal(failedAt("enablePullRequestAutoMerge", "refusing to allow a GitHub App to create or update workflow without `workflows` permission"), 1, "the owner couldn't be told");
});

test("a green PR somebody is still waiting on isn't merged until the wait ends (#731)", () => {
  const said = (...bodies) => ({ ...green, mergeStateStatus: "CLEAN", comments: { nodes: bodies.map((body) => ({ body, authorAssociation: "MEMBER" })) } });
  assert.equal(readyWithoutAutoMerge(said("Waiting on ten runs, because it failed once", "Pushed a fix")), false);
  assert.equal(readyWithoutAutoMerge(said("Waiting on ten runs, because it failed once", "No longer waiting: ten of ten passed")), true);
  assert.equal(readyWithoutAutoMerge(said("Waiting on ten runs, because it failed once", "Waiting on an answer, because we asked", "No longer waiting: answered")), false);
  const long = said("Pushed a fix");
  long.comments.totalCount = 101;
  assert.equal(readyWithoutAutoMerge(long), false, "an unread comment may hold it");
});

// Commits with the line Copilot's cloud requires, and a description without it (#749).
const commitsSaying = (...messages) => ({ nodes: messages.map((message) => ({ commit: { message } })) });
const cloudy = { ...green, title: "T", number: 7, body: "Why.", messages: commitsSaying("Plain", `Fix it\n\n${CLOUD_LINE}`, `More\n\n${CLOUD_LINE}`) };

test("a squash message carries the cloud's line exactly once when a commit has it (#749)", () => {
  const bodyOf = (pr) => messageFor({ ...cloudy, ...pr }).body;
  assert.equal(bodyOf({}), `Why.\n\n${CLOUD_LINE}`);
  assert.equal(bodyOf({ body: `Why.\r\n\r\n${CLOUD_LINE}` }), `Why.\n\n${CLOUD_LINE}`);
  assert.equal(bodyOf({ body: "" }), CLOUD_LINE);
  assert.equal(bodyOf({ body: "Pages of notes", author: { login: "dependabot" } }), CLOUD_LINE);
  assert.equal(bodyOf({ body: "Why.\n\nDesk-Task: a/b" }), `Why.\n\nDesk-Task: a/b\n${CLOUD_LINE}`);
  assert.equal(bodyOf({ messages: commitsSaying(`Fix\r\n\r\n${CLOUD_LINE}\r\nSession: 1\r`) }), `Why.\n\n${CLOUD_LINE}`);
  assert.ok(!RULESET.test(bodyOf({})));
  // Other credit, a line that only holds it, or a description nobody's commit backs, adds nothing.
  assert.equal(bodyOf({ messages: commitsSaying("Fix\n\nCo-authored-by: Copilot <c@example.com>", `See \`${CLOUD_LINE}\`:\n\n    ${CLOUD_LINE}`), body: `Why.\n\n${CLOUD_LINE}` }), "Why.");
  // A merge or a rebase keeps the commits, and their line with them.
  assert.equal(bodyOf({ autoMergeRequest: { mergeMethod: "REBASE" } }), "Why.");
});

test("a PR with the cloud's line merges like any other, and is armed again when its message lacks the line (#749)", () => {
  assert.equal(readyWithoutAutoMerge({ ...cloudy, mergeStateStatus: "CLEAN" }), true);
  const armed = (autoMergeRequest) => needsRearm({ ...cloudy, autoMergeRequest: { mergeMethod: "SQUASH", ...autoMergeRequest } });
  assert.equal(armed({ commitHeadline: null }), true);
  assert.equal(armed({ commitHeadline: "T (#7)", commitBody: "Why." }), true);
  assert.equal(armed({ commitHeadline: "T (#7)", commitBody: `Why.\n\n${CLOUD_LINE}` }), false);
  assert.equal(armed({ commitHeadline: "T (#7)", commitBody: "Why.", mergeMethod: "MERGE" }), false);
  // A commit the token can't read says nothing, and doesn't stop the sweep.
  assert.equal(needsRearm({ messages: { nodes: [null, { commit: null }] }, autoMergeRequest: { mergeMethod: "SQUASH", commitHeadline: "T" } }), false);
});

test("re-arming a PR with the cloud's line sends GitHub the line, and a failure isn't settled without it (#749)", () => {
  const pr = { ...cloudy, id: "P", mergeStateStatus: "BLOCKED", repository: { nameWithOwner: "ourostack/x" }, autoMergeRequest: { mergeMethod: "SQUASH", commitHeadline: "My own title", commitBody: "My own words." } };
  const sent = [];
  let commitBody = "My own words.";
  setTransport((query, vars) => {
    if (/query/.test(query)) assert.match(query, /autoMergeRequest\{mergeMethod commitHeadline commitBody\}/);
    if (/enablePullRequestAutoMerge/.test(query)) sent.push([vars.h, vars.b]);
    return { node: { state: "OPEN", autoMergeRequest: { mergeMethod: "SQUASH", commitHeadline: "T (#7)", commitBody } } };
  });
  try {
    const said = [];
    rearm({ ...pr, url: "u", baseRefName: "main", files: { nodes: [{ path: CI }] } }, { log: (line) => said.push(line) }); // Its versions can't be read here.
    assert.match(said[0], /lacks the credit line.*gh ouro-pr merge u/);
    rearm(pr, { log: () => {} });
    assert.deepEqual(sent, [["My own title", `My own words.\n\n${CLOUD_LINE}`]]);
    assert.equal(settledAfterFailure(pr), false);
    commitBody = sent[0][1];
    assert.equal(settledAfterFailure(pr), true);
  } finally {
    setTransport(null);
  }
});

test("every commit GitHub lists is read, since any one may bring the cloud's line (#749)", () => {
  const asked = [];
  setTransport((query) => (asked.push(query), /search\(/.test(query)
    ? { search: { pageInfo: {}, nodes: [{ ...cloudy, id: "P", messages: { pageInfo: { hasNextPage: true, endCursor: "c" }, nodes: [{ commit: { message: "Plain" } }] } }] } }
    : { node: { messages: { pageInfo: { hasNextPage: false }, ...commitsSaying(`Late\n\n${CLOUD_LINE}`) } } }));
  try {
    assert.match(messageFor(openPrs()[0]).body, /copilot-swe-agent/);
    assert.match(asked[0], /autoMergeRequest\{mergeMethod commitHeadline commitBody\}/);
    for (const query of asked) assert.match(query, /messages:commits\(first:100[^)]*\)\{pageInfo\{hasNextPage endCursor\}/);
    setTransport((query) => (/search\(/.test(query) ? { search: { pageInfo: {}, nodes: [{ ...cloudy, id: "P", messages: { pageInfo: { hasNextPage: true, endCursor: "c" }, nodes: [null] } }] } } : { node: null }));
    assert.equal(openPrs().length, 1, "a page that can't be read doesn't stop the sweep");
  } finally {
    setTransport(null);
  }
});

test("Ari's own credit stays, whatever his address says", () => {
  assert.equal(cleanBody("a\n\nCo-authored-by: Ari Mendelow <ari.claude9@mendelow.me>\nCo-authored-by: Ari Mendelow <claude@example.com>"), "a\n\nCo-authored-by: Ari Mendelow <ari.claude9@mendelow.me>");
});

test("RULESET is the live rule's own pattern", () => {
  const rule = JSON.parse(readFileSync(new URL("../no-ai-trailer/ruleset-cloud-line.json", import.meta.url), "utf8"));
  assert.equal(`(?i)${RULESET.source}`, rule.rules[0].parameters.pattern);
});

test("isUnmergeable detects conflicting or unmergeable state", () => {
  assert.equal(isUnmergeable({ mergeable: "CONFLICTING", mergeStateStatus: "CLEAN" }), true);
  assert.equal(isUnmergeable({ mergeable: "MERGEABLE", mergeStateStatus: "CONFLICTING" }), true);
  assert.equal(isUnmergeable({ mergeable: "MERGEABLE", mergeStateStatus: "CLEAN" }), false);
  assert.equal(isUnmergeable({ mergeable: "UNKNOWN", mergeStateStatus: "CLEAN" }), false);
});

test("needsUpdate is true only for an armed PR that is behind its base", () => {
  assert.equal(needsUpdate({ autoMergeRequest: { mergeMethod: "SQUASH" }, mergeStateStatus: "BEHIND" }), true);
  assert.equal(needsUpdate({ autoMergeRequest: null, mergeStateStatus: "BEHIND" }), false);
  assert.equal(needsUpdate({ autoMergeRequest: { mergeMethod: "SQUASH" }, mergeStateStatus: "BLOCKED" }), false);
});

test("withRetry retries a GitHub 5xx with backoff and then succeeds", () => {
  const waits = [];
  let calls = 0;
  const out = withRetry(() => { if (++calls < 3) throw Object.assign(new Error("failed"), { stderr: "gh: HTTP 502" }); return "ok"; }, { delays: [1, 2, 3], sleep: (ms) => waits.push(ms), log: () => {} });
  assert.equal(out, "ok");
  assert.deepEqual(waits, [1, 2]);
});

test("withRetry gives up after the last delay and never retries a non-5xx error", () => {
  let calls = 0;
  assert.throws(() => withRetry(() => { calls++; throw Object.assign(new Error("x"), { stderr: "gh: HTTP 503" }); }, { delays: [1, 1], sleep: () => {}, log: () => {} }), /x/);
  assert.equal(calls, 3);
  calls = 0;
  assert.throws(() => withRetry(() => { calls++; throw Object.assign(new Error("x"), { stderr: "gh: HTTP 403" }); }, { delays: [1, 1], sleep: () => {}, log: () => {} }));
  assert.equal(calls, 1);
});

const racing = {
  id: "PR_1", number: 103, title: "T", body: "", mergeStateStatus: "CLEAN",
  repository: { nameWithOwner: "o/r" },
  autoMergeRequest: { mergeMethod: "SQUASH", commitHeadline: null },
};

function withTransport(reread) {
  setTransport((query) => {
    if (query.includes("disablePullRequestAutoMerge")) {
      throw Object.assign(new Error("x"), { stderr: "Can't disable auto-merge for this pull request." });
    }
    return reread;
  });
}

test("merges a green Dependabot PR only when its repository labels it, and nobody else's", () => {
  const merged = [];
  setTransport((query, vars) => {
    if (query.includes("mergePullRequest")) {
      if (vars.id === "moved") throw new Error("Head branch was modified. Review and try the merge again.");
      merged.push([vars.id, vars.o, vars.b]);
    }
    return {};
  });
  const pr = (id, login, labels, state = "SUCCESS") => ({
    id, number: 1, title: "Bump x", body: "Release notes", mergeStateStatus: "CLEAN", repository: { nameWithOwner: "o/r" },
    author: { login }, labels: { nodes: labels.map((name) => ({ name })) },
    commits: { nodes: [{ commit: { oid: `sha-${id}`, statusCheckRollup: { state } } }] },
  });
  try {
    const { failed } = processPrs([
      pr("labelled", "dependabot", [MERGE_LABEL]),
      pr("moved", "dependabot", [MERGE_LABEL]),
      pr("red", "dependabot", [MERGE_LABEL], "FAILURE"),
      pr("running", "dependabot", [MERGE_LABEL], "PENDING"),
      pr("unlabelled", "dependabot", ["dependencies"]),
      pr("person", "someone", [MERGE_LABEL]),
    ], new Set());
    assert.deepEqual(merged, [["labelled", "sha-labelled", ""]]);
    assert.equal(failed, 0);
  } finally {
    setTransport(null);
  }
});

test("queues a green Dependabot PR where the branch has a merge queue that doesn't squash, and gives up after two rejections", () => {
  const calls = [];
  setTransport((query, vars) => (calls.push([/\{(\w+)\(input/.exec(query)?.[1], vars]), {}));
  const pr = (id, more, removed = []) => ({
    id, number: 1, title: "Bump x", body: "Release notes", mergeStateStatus: "CLEAN", repository: { nameWithOwner: "o/r" }, mergeQueue: { configuration: { mergeMethod: "REBASE" } },
    author: { login: "dependabot" }, labels: { nodes: [{ name: MERGE_LABEL }] }, ...more,
    timelineItems: { nodes: removed.map((createdAt) => ({ createdAt })) },
    commits: { nodes: [{ commit: { oid: `sha-${id}`, committedDate: "2026-12-24T02:00:00Z", statusCheckRollup: { state: "SUCCESS" } } }] },
  });
  const before = "2026-12-24T01:00:00Z";
  const after = "2026-12-24T03:00:00Z";
  try {
    processPrs([
      pr("green"), pr("queued", { isInMergeQueue: true }),
      pr("squashed", { mergeQueue: { configuration: { mergeMethod: "SQUASH" } } }),
      pr("once", {}, [before, after]), pr("twice", {}, [after, after]),
    ], new Set());
    const armed = (id) => ["enablePullRequestAutoMerge", { id, m: "SQUASH", h: "Bump x (#1)", b: "" }];
    assert.deepEqual(calls, [armed("green"), armed("once")]);
  } finally {
    setTransport(null);
  }
});

test("reads what the merge-queue rules need", () => {
  let asked;
  setTransport((query) => ((asked = query), { search: { nodes: [], pageInfo: { hasNextPage: false } } }));
  try {
    openPrs();
    for (const field of ["mergeMethod}} mergeable", "isInMergeQueue", "REMOVED_FROM_MERGE_QUEUE_EVENT", "committedDate"]) assert.ok(asked.includes(field), field);
  } finally {
    setTransport(null);
  }
});

test("a write that lost a race with a merge counts as done", () => {
  withTransport({ node: { state: "MERGED", autoMergeRequest: null } });
  try {
    assert.equal(processPrs([racing], new Set()).failed, 0);
  } finally {
    setTransport(null);
  }
});

test("a disable that fails because auto-merge was already taken off counts as done", () => {
  withTransport({ node: { state: "OPEN", autoMergeRequest: null } });
  try {
    assert.equal(processPrs([racing], new Set()).failed, 0);
  } finally {
    setTransport(null);
  }
});

test("a write that fails and persists on re-read fails the job", () => {
  withTransport({ node: { state: "OPEN", autoMergeRequest: { commitHeadline: null } } });
  try {
    assert.equal(processPrs([racing], new Set()).failed, 1);
  } finally {
    setTransport(null);
  }
});

test("withRetry treats a GraphQL 'Something went wrong' and a secondary rate limit as transient", () => {
  for (const stderr of ["Something went wrong while executing your query. E840:1:2", "You have exceeded a secondary rate limit"]) {
    let calls = 0;
    assert.equal(withRetry(() => { if (++calls < 2) throw Object.assign(new Error("failed"), { stderr }); return "ok"; }, { delays: [1], sleep: () => {}, log: () => {} }), "ok");
  }
});

import { stuckReason, failedChecks, processQueue, queueEntries } from "./rearm-merges.mjs";

const failing = { commits: { nodes: [{ commit: { statusCheckRollup: { state: "FAILURE" } } }] } };
const T0 = Date.parse("2026-11-19T15:00:00Z");
const entry = (over = {}, pr = {}) => ({ id: "E1", repo: "o/r", base: "main", queueMethod: "MERGE", state: "QUEUED", enqueuedAt: "2026-11-19T15:00:00Z", pullRequest: { id: "P1", number: 7, title: "T", mergeable: "MERGEABLE", ...pr }, ...over });

function recordMutations(t, read) {
  const writes = [];
  setTransport((query, vars) => {
    if (!/^\s*mutation\b/.test(query)) return read(query, vars);
    writes.push([query.match(/\{\s*(\w+)\s*\(input/)?.[1] ?? query, vars]);
    return {};
  });
  t.after(() => setTransport(null));
  return writes;
}

test("behind PRs: never merge the base or toggle auto-merge on a REBASE or unreadable queue", (t) => {
  const behind = { ...racing, mergeStateStatus: "BEHIND", isInMergeQueue: false };
  const queue = (mergeMethod) => ({ configuration: { mergeMethod } });
  const prs = [
    { ...behind, number: 1, id: "linear", mergeQueue: queue("REBASE") },
    { ...behind, number: 2, id: "unknown", mergeQueue: { configuration: null } },
    { ...behind, number: 3, id: "new-method", mergeQueue: queue("OTHER") },
    { ...behind, number: 4, id: "missing" },
    { ...behind, number: 5, id: "queued", isInMergeQueue: true, mergeQueue: null },
    ...[null, queue("MERGE"), queue("SQUASH")].map((mergeQueue, i) => ({
      ...behind, number: 6 + i, id: `ok${i}`, mergeQueue, autoMergeRequest: { mergeMethod: "REBASE", commitHeadline: "T" },
    })),
  ];
  const writes = recordMutations(t, () => assert.fail("unexpected read"));
  const logs = [];
  const log = (m) => logs.push(m);
  const preview = processPrs(prs, new Set(), { dryRun: true, log });
  assert.deepEqual(writes, []);
  const result = processPrs(prs, new Set(), { log: () => {} });
  assert.deepEqual(writes, ["ok0", "ok1", "ok2"].map((id) => ["updatePullRequestBranch", { id }]));
  assert.equal(result.failed, 0);
  assert.equal(result.acted, 3);
  assert.equal(preview.acted, result.acted);
  assert.ok(logs.some((m) => /#1\b.*REBASE/.test(m)));
  assert.ok(logs.some((m) => /#2\b.*unknown/i.test(m)));
  assert.ok(logs.some((m) => /would update.*#6/.test(m)));
  assert.ok(!logs.some((m) => /would (update|re-arm).*#[1-5]\b/.test(m)));
});

test("where PRs must be up to date and there is no queue, only the PR that lands next is updated", (t) => {
  const now = Date.parse("2026-12-29T18:00:00Z");
  const at = (hour) => `2026-12-29T${hour}:00:00Z`;
  const pr = (number, over = {}, state = "SUCCESS", committed = at("12")) => ({
    ...racing, number, id: `P${number}`, isInMergeQueue: false, mergeQueue: null, baseRefName: "main", mergeable: "MERGEABLE",
    mergeStateStatus: "BEHIND", createdAt: at(String(number).padStart(2, "0")), reviewThreads: { nodes: [] },
    autoMergeRequest: { mergeMethod: "SQUASH", commitHeadline: "T", commitBody: "" },
    commits: { nodes: [{ commit: { statusCheckRollup: state && { state }, committedDate: committed } }] }, ...over,
  });
  const running = (number, over) => pr(number, { mergeStateStatus: "BLOCKED", ...over }, "PENDING", at("17"));
  const urgent = { labels: { nodes: [{ name: "priority" }] } };
  const redMain = { closingIssuesReferences: { nodes: [{ title: "main is red: Swift tests", labels: { nodes: [] } }] } };
  let refused;
  const writes = [];
  const comments = [];
  const checks = {};
  setTransport((query, { id, b }) => {
    if (query.includes("addComment")) comments.push({ id, body: b });
    if (query.includes("updatePullRequestBranch")) {
      if (id === refused) throw Object.assign(new Error("x"), { stderr: "refusing to allow a GitHub App to create or update workflow without `workflows` permission" });
      writes.push(id);
    }
    if (query.includes("isRequired")) return { node: { commits: { nodes: [{ commit: { statusCheckRollup: checks[id] } }] } } };
    return { node: { comments: { nodes: comments.filter((c) => c.id === id) } } };
  });
  t.after(() => setTransport(null));
  const updated = (...prs) => {
    writes.length = 0;
    assert.equal(processPrs(prs, new Set(), { now, log: () => {} }).failed, 0);
    return [...writes];
  };

  assert.deepEqual(updated(pr(3), pr(1), pr(2)), ["P1"], "the oldest goes first");
  assert.deepEqual(updated(pr(1), running(2)), [], "one is already landing");
  assert.deepEqual(updated(pr(1), pr(2, { mergeStateStatus: "BLOCKED" }, null, at("17"))), [], "its checks haven't started yet");
  assert.deepEqual(updated(pr(1), pr(2), pr(3, redMain)), ["P3"], "a fix for a red main goes first");
  assert.deepEqual(updated(pr(1), pr(3, urgent), running(2)), ["P3"], "an urgent fix doesn't wait for an ordinary one");
  assert.deepEqual(updated(pr(1, urgent), running(2, urgent)), [], "it waits for another urgent one");
  assert.deepEqual(updated(pr(1, {}, "FAILURE"), pr(2)), ["P2"], "one whose checks failed goes last");
  assert.deepEqual(updated(pr(1, {}, "FAILURE")), ["P1"], "but isn't left out");
  assert.deepEqual(updated(pr(1, { baseRefName: "release" }), pr(2)), ["P1", "P2"], "each base branch has its own turn");
  assert.deepEqual(updated(pr(1, { repository: { nameWithOwner: "o/other" } }), pr(2)), ["P1", "P2"], "so does each repository");
  for (const [why, over, state, committed] of [
    ["it waits for a review", { reviewDecision: "REVIEW_REQUIRED" }, "PENDING", at("17")],
    ["it has an open conversation", { reviewThreads: { nodes: [{ isResolved: false }] } }, "PENDING", at("17")],
    ["a check failed", {}, "FAILURE", at("17")],
    ["it is green and still not merged", {}, "SUCCESS", at("17")],
    ["its checks have run too long", {}, "PENDING", at("14")],
    ["it is a conflict", { mergeable: "CONFLICTING" }, "PENDING", at("17")],
    ["auto-merge is off", { autoMergeRequest: null }, "PENDING", at("17")],
  ]) assert.deepEqual(updated(pr(1), pr(2, { mergeStateStatus: "BLOCKED", ...over }, state, committed)), ["P1"], why);

  // Each merge puts the one that had its turn behind again, still with the checks that never ended.
  assert.deepEqual(updated(pr(1, {}, "PENDING", at("14")), pr(2)), ["P2"], "one whose checks never end goes last from then on");
  assert.deepEqual(updated(pr(1), pr(3, redMain, "FAILURE")), ["P1"], "an urgent fix whose checks failed goes last too");
  assert.deepEqual(updated(pr(3, urgent, "FAILURE"), running(2)), [], "and doesn't interrupt one that is landing");
  assert.deepEqual(updated(pr(2), pr(1, { closingIssuesReferences: { nodes: [null] } })), ["P1"], "an issue the app may not read stops nothing");

  const only = (state, required, optional) => ({ state, contexts: { nodes: [
    { name: "Swift tests", isRequired: true, conclusion: required }, { name: "Pictures", isRequired: false, conclusion: optional },
  ] } });
  checks.P3 = only("FAILURE", "SUCCESS", "FAILURE");
  assert.deepEqual(updated(pr(1), pr(3, redMain, "FAILURE")), ["P3"], "a failed optional check costs a fix for a red main nothing");
  checks.P3 = only("FAILURE", null, "FAILURE");
  assert.deepEqual(updated(pr(1), pr(3, { mergeStateStatus: "BLOCKED" }, "FAILURE", at("17"))), [], "nor one whose required checks still run");
  assert.deepEqual(updated(pr(1, {}, "FAILURE"), pr(3, {}, "FAILURE", at("14"))), ["P1"], "until they have run too long");
  checks.P3 = only("FAILURE", "SUCCESS", "FAILURE");
  checks.P3.contexts.nodes.push(null);
  assert.deepEqual(updated(pr(1), pr(3, { mergeStateStatus: "BLOCKED" }, "FAILURE", at("17"))), ["P1"], "nor does one that waits for a check that never started");
  checks.P3 = only("PENDING", "SUCCESS", null);
  assert.deepEqual(updated(pr(3, {}, "PENDING"), pr(4)), ["P3"], "an optional check that never ends costs nothing either");
  checks.P3 = only("FAILURE", "FAILURE", "SUCCESS");
  assert.deepEqual(updated(pr(1), pr(3, redMain, "FAILURE")), ["P1"], "a failed required one does");

  const workflow = pr(1, { files: { nodes: [{ path: ".github/workflows/ci.yml" }] } });
  assert.deepEqual(updated(workflow, running(2)), [], "one that changes a workflow file waits like the others");
  assert.deepEqual(updated(workflow, pr(2)), ["P1"], "and has a turn like the others");
  refused = "P1";
  comments.length = 0;
  assert.deepEqual(updated(workflow, pr(2), pr(3)), ["P2"], "one GitHub won't let this update doesn't use up the turn");
  assert.match(comments[0].body, /changes a workflow file/, "and its owner hears so");
});

test("a workflow branch needing another manual update gets a new notice and a protected turn", (t) => {
  let now = Date.parse("2026-12-29T18:00:00Z");
  const comments = [];
  const updates = [];
  // How many of the base's commits each head has.
  const has = { a: 1, a2: 1, b: 2, b2: 2, c: 3, d: 4, e: 5 };
  const workflow = (sha, state = "BEHIND") => ({
    ...racing, id: "P1", number: 1, url: "https://example.test/1", createdAt: "2026-12-29T01:00:00Z",
    baseRefName: "main", mergeQueue: null, isInMergeQueue: false, mergeable: "MERGEABLE", mergeStateStatus: state,
    files: { nodes: [{ path: ".github/workflows/ci.yml" }] },
    autoMergeRequest: { mergeMethod: "SQUASH", commitHeadline: "T (#1)", commitBody: "" },
    commits: { nodes: [{ commit: { oid: sha, committedDate: new Date(now).toISOString(), statusCheckRollup: { state: "PENDING" } } }] },
    comments: { nodes: comments.filter((c) => c.id === "P1") },
  });
  const other = (number, state = "BEHIND") => ({
    ...workflow(`other${number}`), id: `P${number}`, number, createdAt: `2026-12-29T0${number}:00:00Z`,
    mergeStateStatus: state, files: { nodes: [] }, comments: { nodes: [] },
  });
  setTransport((q, { id, b, head }) => {
    if (q.includes("behindBy")) return { node: { baseRef: { target: { history: { totalCount: 9 } }, compare: { behindBy: 9 - has[head] } } } };
    if (q.includes("updatePullRequestBranch")) {
      if (id === "P1") throw Object.assign(new Error("refused"), { stderr: "without `workflows` permission" });
      updates.push(id);
    }
    if (q.includes("addComment")) comments.push({ id, body: b, createdAt: new Date(now).toISOString(), author: { login: "ouro-merge-keeper" } });
    return { node: { comments: { nodes: comments.filter((c) => c.id === id) } } };
  });
  t.after(() => setTransport(null));
  const tick = (...prs) => processPrs(prs, new Set(), { now, log: () => {} });

  tick(workflow("a"), other(2), other(3));
  assert.deepEqual(updates, ["P2"], "an inactive owner does not stop another PR");
  tick(workflow("a"), other(2, "BLOCKED"));
  assert.equal(comments.length, 1, "the same refusal is not repeated");
  tick(workflow("a"), other(7));
  assert.deepEqual(updates, ["P2", "P7"], "an owner who does nothing continues to hold nobody up");
  assert.equal(comments.length, 1);
  now += 60_000;
  tick(workflow("a2"), other(8));
  assert.equal(comments.length, 1, "a push that doesn't update the branch is no new reason to tell its owner");
  assert.deepEqual(updates.splice(2), ["P8"], "and holds nobody up");
  assert.doesNotMatch(comments[0].body, /keeps its turn/);
  tick(workflow("b"), other(3));
  assert.equal(comments.length, 2, "a branch that was updated and fell behind again needs another notice");
  assert.match(comments[1].body, /keeps its turn for 30 minutes/);
  assert.deepEqual(updates, ["P2", "P7"], "the owner gets a chance to update without another PR taking the turn");
  tick(workflow("b"), other(3));
  assert.equal(comments.length, 2, "the second notice is also sent only once");
  tick(workflow("b"), { ...other(4), labels: { nodes: [{ name: "priority" }] } });
  assert.deepEqual(updates, ["P2", "P7", "P4"], "an urgent fix still goes first");
  now += 25 * 60_000;
  tick(workflow("b2"), other(3));
  assert.equal(comments.length, 2);
  assert.deepEqual(updates, ["P2", "P7", "P4"], "another push keeps the turn it has");
  tick(workflow("c", "BLOCKED"), other(3));
  assert.deepEqual(updates, ["P2", "P7", "P4"], "the manually updated PR runs its checks first");
  tick(other(3));
  assert.deepEqual(updates, ["P2", "P7", "P4", "P3"], "the next PR advances after it lands");
  tick(workflow("d"), other(5));
  assert.deepEqual(updates, ["P2", "P7", "P4", "P3"], "another owner update earns a follow-up turn");
  assert.match(comments.at(-1).body, /keeps its turn for 1 hour/, "twice as long as the one before");
  now += 59 * 60_000;
  tick(workflow("d"), other(5));
  assert.deepEqual(updates, ["P2", "P7", "P4", "P3"]);
  now += 60_000;
  tick(workflow("d"), other(5));
  assert.deepEqual(updates, ["P2", "P7", "P4", "P3", "P5"], "an abandoned follow-up turn expires");
  assert.equal(comments.length, 3, "expiry does not repeat the notice");
  const stopped = () => ({ ...workflow("e"), reviewDecision: "CHANGES_REQUESTED" });
  tick(stopped());
  assert.doesNotMatch(comments.at(-1).body, /keeps its turn/, "a stopped PR is not promised a turn");
  tick(stopped(), other(6));
  assert.deepEqual(updates, ["P2", "P7", "P4", "P3", "P5", "P6"], "a PR waiting on review does not hold a turn");
});

test("a workflow PR lands after a few others however long its owner takes, up to three hours, and one whose owner does nothing holds nobody (#1130)", (t) => {
  t.after(() => setTransport(null));
  // One busy lane: another PR is always waiting, its checks take 10 minutes, and the keeper looks every 5.
  const othersBefore = (answerMinutes, hours = 48) => {
    const comments = [];
    let base = 1;
    let branch = { has: 0, at: 0 };
    let landing = null;
    let others = 0;
    let updated = null;
    setTransport((q, { id, b }) => {
      if (q.includes("behindBy")) return { node: { baseRef: { target: { history: { totalCount: base } }, compare: { behindBy: base - branch.has } } } };
      if (q.includes("updatePullRequestBranch")) {
        if (id === "P1") throw Object.assign(new Error("refused"), { stderr: "without `workflows` permission" });
        updated = id;
      }
      if (q.includes("addComment")) comments.push({ body: b, at: minute, createdAt: iso(minute), author: { login: "ouro-merge-keeper" } });
      return { node: { comments: { nodes: comments } } };
    });
    const iso = (m) => new Date(T0 + m * 60_000).toISOString();
    let minute = 0;
    for (; minute < hours * 60; minute += 5) {
      if (branch.has === base && minute - branch.at >= 10) return { others, comments: comments.length };
      if (landing !== null && minute - landing >= 10) {
        landing = null;
        others++;
        base++;
      }
      if (branch.has < base && comments.length && minute - comments.at(-1).at >= answerMinutes && comments.at(-1).at >= branch.at) branch = { has: base, at: minute };
      const pr = (id, current, at) => ({
        ...racing, id, number: Number(id.slice(1)), baseRefName: "main", createdAt: iso(Number(id.slice(1)) - 9), mergeQueue: null, isInMergeQueue: false,
        mergeable: "MERGEABLE", mergeStateStatus: current ? "BLOCKED" : "BEHIND", autoMergeRequest: { mergeMethod: "SQUASH", commitHeadline: "T", commitBody: "" },
        files: { nodes: id === "P1" ? [{ path: ".github/workflows/ci.yml" }] : [] }, comments: { nodes: id === "P1" ? comments : [] },
        commits: { nodes: [{ commit: { oid: `${id}-${at}`, committedDate: iso(at), statusCheckRollup: { state: "PENDING" } } }] },
      });
      updated = null;
      processPrs([pr("P1", branch.has === base, branch.at), pr("P2", landing !== null, landing ?? minute)], new Set(), { now: T0 + minute * 60_000, log: () => {} });
      if (updated) landing = minute;
    }
    return { others, comments: comments.length, landed: false };
  };
  for (const minutes of [5, 25, 40, 90, 175]) {
    const { others, comments, landed } = othersBefore(minutes);
    assert.notEqual(landed, false, `an owner who takes ${minutes} minutes lands`);
    assert.ok(comments <= 5, `after ${comments} notices`);
    assert.ok(others <= 5 * Math.ceil(minutes / 10) + 5, `and ${others} others, at ${minutes} minutes`);
  }
  const idle = othersBefore(Infinity, 24);
  assert.equal(idle.comments, 1);
  assert.ok(idle.others >= 140, `${idle.others} of the 144 the lane has room for`);
});

test("a workflow PR whose message only its owner can fix is told once, and takes no turn (#1130)", (t) => {
  const comments = [];
  const updates = [];
  const armings = [];
  const now = Date.parse("2026-12-29T18:00:00Z");
  let baseChanged = true;
  let unread = null;
  const pr = (id, over = {}) => ({
    ...racing, id, number: Number(id.slice(1)), url: `https://example.test/${id}`, baseRefName: "main",
    createdAt: `2026-12-29T0${id.slice(1)}:00:00Z`, mergeQueue: null, isInMergeQueue: false,
    mergeable: "MERGEABLE", mergeStateStatus: "BEHIND",
    autoMergeRequest: { mergeMethod: "SQUASH", commitHeadline: "T (#1)", commitBody: "" },
    commits: { nodes: [{ commit: { oid: id, committedDate: "2026-12-29T17:00:00Z", statusCheckRollup: { state: "PENDING" } } }] },
    comments: { nodes: comments.filter((c) => c.id === id) }, ...over,
  });
  setTransport((q, { id, b }) => {
    if (unread && q.startsWith("GET ")) throw Object.assign(new Error("unread"), { stderr: unread });
    const versions = aboutWorkflow({ baseChanged })(q);
    if (versions) return versions;
    if (q.includes("behindBy")) return { node: { baseRef: { target: { history: { totalCount: 9 } }, compare: { behindBy: 1 } } } };
    if (q.includes("enablePullRequestAutoMerge")) armings.push(id);
    if (q.includes("updatePullRequestBranch")) {
      if (id === "P1") throw Object.assign(new Error("refused"), { stderr: "without `workflows` permission" });
      updates.push(id);
    }
    if (q.includes("addComment")) comments.push({ id, body: b, createdAt: new Date(now).toISOString(), author: { login: "ouro-merge-keeper" } });
    return { node: { comments: { nodes: comments.filter((c) => c.id === id) } } };
  });
  t.after(() => setTransport(null));
  const messages = (message) => ({ nodes: [{ commit: { message } }] });
  const bad = (over = {}) => pr("P1", {
    mergeStateStatus: "BLOCKED", files: { nodes: [{ path: CI }] }, autoMergeRequest: { mergeMethod: "SQUASH", commitHeadline: null },
    messages: messages("fix\n\nCo-authored-by: example[bot] <bot@example.test>"), ...over,
  });
  const tick = (...prs) => processPrs(prs, new Set(), { now, log: () => {} });
  tick(bad(), pr("P2"));
  assert.deepEqual(updates, ["P2"], "its running checks don't hold the lane");
  assert.equal(comments.length, 1);
  assert.match(comments[0].body, /gh ouro-pr merge/);
  tick(bad(), pr("P3"));
  assert.deepEqual(updates, ["P2", "P3"]);
  assert.equal(comments.length, 1, "the same message gets one notice");
  tick(bad({ lastArmed: { nodes: [{ createdAt: "2026-12-29T18:01:00Z" }] } }));
  assert.equal(comments.length, 2, "the same bad message needs a new notice if auto-merge was enabled again");
  tick(bad({ autoMergeRequest: { mergeMethod: "SQUASH", commitHeadline: "T (#1)", commitBody: "Co-authored-by: example[bot] <bot@example.test>" }, lastArmed: { nodes: [{ createdAt: "2026-12-29T18:02:00Z" }] } }));
  assert.equal(comments.length, 3, "an explicitly rejected message also needs a notice");
  assert.deepEqual(processPrs([bad({ mergeable: "CONFLICTING" })], new Set(), { now, log: () => {} }).unmergeable, ["o/r#1"], "one that also conflicts is still listed");

  tick(bad({ messages: messages("fix") }), pr("P4"));
  assert.equal(comments.length, 3, "GitHub's own message is fine when nothing in it breaks the rule");
  assert.deepEqual(updates, ["P2", "P3"], "so that one lands first");

  comments.length = 0;
  tick(bad({ mergeStateStatus: "BEHIND" }));
  assert.equal(comments.length, 1);
  assert.match(comments[0].body, /Merge the base branch/, "one that is behind too hears only that");
  assert.deepEqual(armings, []);
  baseChanged = false;
  tick(bad());
  assert.deepEqual(armings, ["P1"], "because this app may write the message once the branch is updated");
  assert.equal(comments.length, 1);

  unread = "HTTP 502: Bad Gateway";
  tick(bad());
  assert.equal(comments.length, 1, "nobody is told while GitHub is briefly down");
  unread = "HTTP 404: Not Found";
  tick(bad());
  assert.equal(comments.length, 2, "one GitHub won't say anything about needs its owner");
});

// A repository without a queue, where GitHub refuses the keeper an update of the PRs named in `refused`.
function ownerLane(t, { versions = aboutWorkflow({ baseChanged: true }), refused = ["P1"] } = {}) {
  const seen = { comments: [], updates: [], armings: [], reopened: [], reads: 0, versions, behindBy: 1, down: null, now: Date.parse("2026-12-29T18:00:00Z") };
  setTransport((q, vars) => {
    const { id, b } = vars;
    if (seen.down?.(q)) {
      seen.reads++;
      throw Object.assign(new Error("down"), { stderr: "HTTP 502: Bad Gateway" });
    }
    const answer = seen.versions(q);
    if (answer) return answer;
    if (q.includes("behindBy")) return { node: { baseRef: { target: { history: { totalCount: 9 } }, compare: seen.behindBy === null ? null : { behindBy: seen.behindBy } } } };
    if (q.includes("deleteIssueComment")) seen.comments = seen.comments.filter((c) => c.id !== id);
    if (q.includes("enablePullRequestAutoMerge")) seen.armings.push(vars);
    if (q.includes("reopenPullRequest")) seen.reopened.push(id);
    if (q.includes("updatePullRequestBranch")) {
      if (refused.includes(id)) throw Object.assign(new Error("refused"), { stderr: "without `workflows` permission" });
      seen.updates.push(id);
    }
    if (q.includes("addComment")) seen.comments.push({ id: `C${seen.comments.length}-${seen.now}`, pr: id, body: b, createdAt: new Date(seen.now).toISOString(), author: { login: "ouro-merge-keeper" } });
    return { node: { comments: { nodes: seen.comments.filter((c) => c.pr === id) } } };
  });
  t.after(() => setTransport(null));
  seen.pr = (number, over = {}) => ({
    ...racing, id: `P${number}`, number, url: `https://example.test/${number}`, baseRefName: "main", createdAt: `2026-12-29T0${number}:00:00Z`,
    mergeQueue: null, isInMergeQueue: false, mergeable: "MERGEABLE", mergeStateStatus: "BEHIND",
    files: { nodes: refused.includes(`P${number}`) ? [{ path: CI }] : [] },
    autoMergeRequest: { mergeMethod: "SQUASH", commitHeadline: "T", commitBody: "" },
    commits: { nodes: [{ commit: { oid: `head${number}`, committedDate: "2026-12-29T17:00:00Z", statusCheckRollup: { state: "PENDING" } } }] },
    comments: { nodes: seen.comments.filter((c) => c.pr === `P${number}`) }, ...over,
  });
  seen.tick = (...prs) => processPrs(prs, new Set(), { now: seen.now, log: () => {} });
  return seen;
}
const CREDIT = "Co-authored-by: example[bot] <bot@example.test>";

test("updating the branch is all an owner has to do when the keeper can then write the message (#1130)", (t) => {
  const lane = ownerLane(t);
  const armed = (body, headline = "Words") => ({ autoMergeRequest: { mergeMethod: "SQUASH", commitHeadline: headline, commitBody: body } });
  lane.tick(lane.pr(1, armed(`Why\n\n${CREDIT}`)));
  assert.match(lane.comments[0].body, /Merge the base branch/);
  lane.versions = aboutWorkflow();
  lane.tick(lane.pr(1, { mergeStateStatus: "BLOCKED", ...armed(`Why\n\n${CREDIT}`) }), lane.pr(2));
  assert.deepEqual(lane.armings.map(({ h, b }) => [h, b]), [["Words", "Why"]], "a message somebody wrote keeps its words and loses the credit");
  assert.deepEqual(lane.updates, [], "and the PR has its turn");
  lane.tick(lane.pr(1, { mergeStateStatus: "BLOCKED", ...armed("Why") }));
  assert.equal(lane.armings.length, 1, "a clean one is left alone");
  assert.equal(lane.comments.length, 1);
  lane.tick(lane.pr(1, { mergeStateStatus: "BLOCKED", title: CREDIT, ...armed("Why", CREDIT) }), lane.pr(2));
  assert.equal(lane.armings.length, 1);
  assert.match(lane.comments[1].body, /Take the credit out of its title, then run/, "the keeper won't rewrite a title");
  assert.deepEqual(lane.updates, ["P2"]);
});

test("only what would land counts as a bad message, and checks that never started are still started (#1130)", (t) => {
  const lane = ownerLane(t);
  const body = `Why\n\n${CREDIT}`;
  const messages = (message) => ({ nodes: [{ commit: { message } }] });
  const rebase = (message) => lane.pr(1, { mergeStateStatus: "BLOCKED", body, messages: messages(message), autoMergeRequest: { mergeMethod: "REBASE", commitHeadline: "T" } });
  lane.tick(rebase("fix"), lane.pr(2));
  assert.deepEqual([lane.comments.length, lane.updates], [0, []], "a rebase doesn't land the description");
  lane.tick(rebase(CREDIT));
  assert.equal(lane.comments.length, 1);

  lane.comments = [];
  lane.versions = (q) => { if (q.startsWith("GET ")) throw Object.assign(new Error("x"), { stderr: "HTTP 404: Not Found" }); };
  const renamed = (state) => lane.pr(1, { mergeStateStatus: "BLOCKED", body, files: { nodes: [{ path: "a.md", changeType: "RENAMED" }] }, autoMergeRequest: { mergeMethod: "SQUASH", commitHeadline: null },
    commits: { nodes: [{ commit: { oid: "head1", committedDate: "2026-12-29T17:00:00Z", statusCheckRollup: state } }] } });
  lane.tick(renamed({ state: "PENDING", contexts: { totalCount: 1 } }));
  assert.match(lane.comments[0].body, /because GitHub didn't say whether it changes a workflow file/, "it doesn't claim more than it knows");
  lane.comments = [];
  lane.tick(renamed(null));
  assert.deepEqual(lane.reopened, ["P1"]);
  assert.equal(lane.comments.length, 1, "only the restart is told");
  assert.deepEqual(lane.armings.map((v) => v.b), ["Why"], "because turning auto-merge on again gives it a clean message");
});

test("a message problem that comes back is told again, and an unrelated edit isn't a new one (#1130)", (t) => {
  const lane = ownerLane(t);
  const tick = (body) => lane.tick(lane.pr(1, { mergeStateStatus: "BLOCKED", body, autoMergeRequest: { mergeMethod: "SQUASH", commitHeadline: null } }));
  tick(`Why\n\n${CREDIT}`);
  const [first] = lane.comments;
  tick(`Why, in more words\n\n${CREDIT}`);
  assert.deepEqual(lane.comments, [first]);
  tick("Why");
  assert.deepEqual(lane.comments, [], "the notice goes once the message is fixed");
  lane.now += 60_000;
  tick(`Why\n\n${CREDIT}`);
  assert.equal(lane.comments.length, 1);
  tick("Why\n\nCo-authored-by: other[bot] <other@example.test>");
  assert.equal(lane.comments.length, 2, "another credit is another thing to fix");
  const old = { comments: { totalCount: 101, nodes: [] }, mergeStateStatus: "BLOCKED", autoMergeRequest: { mergeMethod: "SQUASH", commitHeadline: null } };
  lane.tick(lane.pr(1, { ...old, body: "Why" }));
  assert.deepEqual(lane.comments, [], "however many comments came after it");
});

test("a message notice says where the credit is when the command wouldn't remove it (#1130)", (t) => {
  const lane = ownerLane(t);
  lane.versions = aboutWorkflow();
  const told = (over, mergeMethod = "SQUASH") => {
    lane.comments = [];
    lane.tick(lane.pr(1, { mergeStateStatus: "BLOCKED", autoMergeRequest: { mergeMethod, commitHeadline: null }, ...over }), lane.pr(2));
    return lane.comments[0]?.body;
  };
  assert.match(told({ body: `- ${CREDIT}` }), /Take the credit out of its description, then run/);
  assert.match(told({ title: CREDIT, body: `- ${CREDIT}` }), /Take the credit out of its title and description, then run/);
  lane.versions = aboutWorkflow({ baseChanged: true });
  assert.match(told({ body: `- ${CREDIT}`, author: { login: "dependabot" } }), /out of its description, then run/, "the command keeps Dependabot's description too");
  lane.versions = aboutWorkflow();
  assert.equal(told({ body: CREDIT }), undefined, "the keeper removes a line of its own itself");
  assert.match(told({ messages: { nodes: [{ commit: { message: CREDIT } }] } }, "REBASE"), /because a rebase lands its commits' own messages\. Run `gh ouro-pr merge/);
});

test("not knowing where a branch is never counts as its owner updating it (#1130)", (t) => {
  const lane = ownerLane(t);
  for (const [behindBy, other] of [[1, 2], [null, 3], [1, 4]]) {
    lane.behindBy = behindBy;
    lane.tick(lane.pr(1), lane.pr(other));
  }
  assert.equal(lane.comments.length, 1);
  assert.deepEqual(lane.updates, ["P2", "P3", "P4"]);
  lane.behindBy = 0;
  lane.tick(lane.pr(1), lane.pr(5));
  assert.equal(lane.comments.length, 2, "a real update that fell behind again is told");
  assert.deepEqual(lane.updates.splice(0), ["P2", "P3", "P4"], "and keeps the turn");

  lane.comments = [];
  lane.behindBy = null;
  lane.tick(lane.pr(1));
  lane.behindBy = 1;
  lane.tick(lane.pr(1), lane.pr(2));
  assert.equal(lane.comments.length, 1, "a first notice sent without knowing isn't repeated either");
  assert.deepEqual(lane.updates, ["P2"]);
});

test("an urgent fix never waits for the owner of another PR, urgent or not (#1130)", (t) => {
  const lane = ownerLane(t, { refused: ["P1", "P5"] });
  const priority = { labels: { nodes: [{ name: "priority" }] } };
  for (const number of [1, 5]) {
    lane.comments = [];
    lane.behindBy = 2;
    lane.tick(lane.pr(number, priority));
    lane.behindBy = 1;
    lane.tick(lane.pr(number, priority), lane.pr(2));
    assert.deepEqual(lane.updates.splice(0), [], "the turn is kept");
    lane.tick(lane.pr(number, priority), lane.pr(2), lane.pr(3, priority), lane.pr(4, priority));
    assert.deepEqual(lane.updates.splice(0), ["P3"], `the oldest urgent fix it can update goes ahead of #${number}`);
  }
});

test("when GitHub can't answer about owners, other PRs still get their turn and the notice follows later (#1130)", (t) => {
  const lane = ownerLane(t, { refused: ["P1", "P2", "P3"] });
  const all = () => [lane.pr(1), lane.pr(2), lane.pr(3), lane.pr(4)];
  lane.down = (q) => q.includes("behindBy") || q.includes("comments(");
  assert.equal(lane.tick(...all()).failed, 0, "an outage isn't the PRs' failure");
  assert.equal(lane.reads, 1, "and is waited out once, not for each PR");
  assert.deepEqual(lane.updates, ["P4"]);
  lane.down = null;
  lane.tick(...all());
  lane.tick(...all());
  assert.equal(lane.comments.length, 3);
});

const squash = (commitBody) => ({ autoMergeRequest: { mergeMethod: "SQUASH", commitHeadline: "T", commitBody } });

test("a message only its owner can fix costs nobody a turn, even where the keeper may update the branch (#1130)", (t) => {
  for (const [body, updates, told] of [[`- ${CREDIT}`, ["P2", "P2", "P2", "P2"], 1], [CREDIT, ["P1", "P1", "P1", "P1"], 0]]) {
    const lane = ownerLane(t, { refused: [] });
    const files = { nodes: [{ path: CI }] };
    for (let round = 0; round < 4; round++) {
      lane.now += 60_000;
      lane.tick(lane.pr(1, { files, body, autoMergeRequest: { mergeMethod: "SQUASH", commitHeadline: null } }), lane.pr(2));
    }
    assert.deepEqual([lane.updates, lane.comments.length], [updates, told], body);
  }
});

test("no turn is kept or promised for an owner whose message can't merge (#1130)", (t) => {
  for (const [body, updates] of [[`- ${CREDIT}`, ["P2"]], ["", []]]) {
    const lane = ownerLane(t);
    lane.behindBy = 2;
    lane.tick(lane.pr(1));
    lane.behindBy = 1;
    lane.tick(lane.pr(1, { ...squash(body), body }), lane.pr(2));
    assert.deepEqual(lane.updates, updates);
    assert.equal(/keeps its turn/.test(lane.comments.at(-1).body), !body);
  }
});

test("an owner isn't asked to fix a message the keeper fixes once the branch is up to date (#1130)", (t) => {
  for (const over of [{ mergeStateStatus: "UNKNOWN", mergeable: "UNKNOWN" }, { mergeStateStatus: "DIRTY", mergeable: "CONFLICTING" }]) {
    const lane = ownerLane(t);
    lane.tick(lane.pr(1, { ...squash(CREDIT), ...over }));
    assert.deepEqual(lane.comments, []);
    lane.tick(lane.pr(1, squash(CREDIT)));
    lane.versions = aboutWorkflow();
    lane.tick(lane.pr(1, { ...squash(CREDIT), mergeStateStatus: "BLOCKED" }));
    assert.equal(lane.comments.length, 1);
    assert.match(lane.comments[0].body, /Merge the base branch/);
    assert.equal(lane.armings.length, 1);
  }
});

test("more commits with the same credit aren't a new message problem (#1130)", (t) => {
  const lane = ownerLane(t);
  const tick = (...messages) => lane.tick(lane.pr(1, { mergeStateStatus: "BLOCKED", messages: { nodes: messages.map((message) => ({ commit: { message } })) }, autoMergeRequest: { mergeMethod: "SQUASH", commitHeadline: null } }));
  for (let commits = 1; commits <= 4; commits++) tick(...Array(commits).fill(`fix\n\n${CREDIT}`));
  assert.equal(lane.comments.length, 1);
  tick(`fix\n\n${CREDIT}`, "Co-authored-by: other[bot] <other@example.test>");
  assert.equal(lane.comments.length, 2);
});

test("a merge commit lands its commits' messages too, and the notice says how to change them (#1130)", (t) => {
  const lane = ownerLane(t);
  const pr = (message, squashMergeAllowed) => lane.pr(1, {
    mergeStateStatus: "BLOCKED", messages: { nodes: [{ commit: { message } }] }, repository: { ...racing.repository, squashMergeAllowed },
    autoMergeRequest: { mergeMethod: "MERGE", commitHeadline: "T", commitBody: "" },
  });
  lane.tick(pr("fix", false), lane.pr(2));
  assert.deepEqual([lane.comments.length, lane.updates], [0, []], "clean commits have their turn");
  lane.tick(pr(CREDIT, false), lane.pr(2));
  assert.match(lane.comments[0].body, /a merge commit brings its commits along.*Take the credit out of its commits' messages, then run/);
  assert.deepEqual(lane.updates, ["P2"]);
  lane.comments = [];
  lane.tick(pr(CREDIT, true));
  assert.match(lane.comments[0].body, /own messages\. Run `gh ouro-pr merge/, "the command squashes them away where it may");
});

test("a promised turn outlasts an unclear answer, but not its own time (#1130)", (t) => {
  const done = { commits: { nodes: [{ commit: { oid: "head1", committedDate: "2026-12-29T17:00:00Z", statusCheckRollup: { state: "SUCCESS" } } }] } };
  const outages = {
    "a state GitHub is still working out": [{ mergeStateStatus: "UNKNOWN", mergeable: "UNKNOWN" }],
    "an unread position": [{}, (lane) => { lane.behindBy = null; }],
    "a failed read": [{}, (lane) => { lane.down = (q) => q.includes("behindBy"); }],
  };
  for (const [name, [over, outage]] of Object.entries(outages)) {
    const lane = ownerLane(t);
    const look = (...others) => lane.tick(lane.pr(1, { ...done, ...over }), ...others);
    outage?.(lane);
    look(lane.pr(2));
    assert.deepEqual(lane.updates.splice(0), ["P2"], `${name} makes no turn`);
    lane.down = null;
    lane.comments = [];
    lane.behindBy = 2;
    lane.tick(lane.pr(1, done));
    lane.behindBy = 1;
    lane.tick(lane.pr(1, done));
    assert.match(lane.comments.at(-1).body, /keeps its turn for 30 minutes/);
    outage?.(lane);
    look(lane.pr(2), lane.pr(3, { baseRefName: "other" }));
    assert.deepEqual(lane.updates.splice(0), ["P3"], `${name} keeps the turn, in its own lane only`);
    look(lane.pr(2), lane.pr(4, { labels: { nodes: [{ name: "priority" }] } }));
    assert.deepEqual(lane.updates.splice(0), ["P4"], `an urgent fix doesn't wait through ${name}`);
    lane.now += 31 * 60_000;
    look(lane.pr(2));
    assert.deepEqual(lane.updates, ["P2"], `${name} doesn't lengthen it`);
  }
});

test("owner notices look through older comment pages and ignore comments from others", (t) => {
  const comments = [];
  const pages = [];
  const pr = {
    ...racing, id: "P1", number: 1, url: "https://example.test/1", mergeQueue: null,
    files: { nodes: [{ path: ".github/workflows/ci.yml" }] },
    autoMergeRequest: { mergeMethod: "SQUASH", commitHeadline: "T", commitBody: "Co-authored-by: example[bot] <bot@example.test>" },
  };
  setTransport((q, { b, before }) => {
    const versions = aboutWorkflow({ baseChanged: true })(q);
    if (versions) return versions;
    if (q.includes("addComment")) comments.push({ body: b, author: { login: "ouro-merge-keeper" } });
    if (q.includes("comments(")) {
      pages.push(before);
      return { node: { comments: before
        ? { nodes: comments, pageInfo: { hasPreviousPage: false } }
        : { nodes: comments.map((c) => ({ ...c, author: { login: "someone-else" } })), pageInfo: { hasPreviousPage: true, startCursor: "older" } } } };
    }
    return {};
  });
  t.after(() => setTransport(null));
  processPrs([pr], new Set(), { log: () => {} });
  processPrs([pr], new Set(), { log: () => {} });
  assert.equal(comments.length, 1);
  assert.deepEqual(pages, [undefined, "older", undefined, "older"]);
});

test("a failed owner-notice read does not stop another PR", (t) => {
  const updates = [];
  const logs = [];
  const base = {
    ...racing, mergeQueue: null, isInMergeQueue: false, baseRefName: "main", mergeStateStatus: "BEHIND",
    autoMergeRequest: { mergeMethod: "SQUASH", commitHeadline: "T (#1)" },
    commits: { nodes: [{ commit: { oid: "head", statusCheckRollup: { state: "SUCCESS" } } }] },
  };
  const blocked = { ...base, id: "P1", number: 1, createdAt: "2026-12-29T01:00:00Z",
    files: { nodes: [{ path: ".github/workflows/ci.yml" }] }, comments: { totalCount: 101, nodes: [] } };
  const other = { ...base, id: "P2", number: 2, createdAt: "2026-12-29T02:00:00Z" };
  setTransport((q, { id }) => {
    if (q.includes("comments(")) throw new Error("comments unavailable");
    if (q.includes("updatePullRequestBranch")) {
      if (id === "P1") throw Object.assign(new Error("refused"), { stderr: "without `workflows` permission" });
      updates.push(id);
    }
    return {};
  });
  t.after(() => setTransport(null));
  const result = processPrs([blocked, other], new Set(), { log: (line) => logs.push(line) });
  assert.equal(result.failed, 1);
  assert.deepEqual(updates, ["P2"]);
  assert.ok(logs.some((line) => line.includes("couldn't tell")));
});

test("a forbidden queue field is not evidence that the PR has no queue", (t) => {
  const nodes = ["denied", "ordinary"].map((id) => ({ ...racing, id, mergeStateStatus: "BEHIND", mergeQueue: null, isInMergeQueue: false }));
  const errors = [{ type: "FORBIDDEN", path: ["search", "nodes", 0, "mergeQueue"] }];
  const writes = recordMutations(t, () => readableData(JSON.stringify({ data: { search: { nodes, pageInfo: {} } }, errors }), () => {}));
  processPrs(openPrs(), new Set(), { log: () => {} });
  assert.deepEqual(writes.map(([op, v]) => [op, v.id]), [
    ["updatePullRequestBranch", "ordinary"], ["disablePullRequestAutoMerge", "ordinary"], ["enablePullRequestAutoMerge", "ordinary"],
  ]);
});

test("stale REBASE entries stay queued while other queue methods repair and re-arm", (t) => {
  const nodes = ["REBASE", undefined, "MERGE", "SQUASH"].map((mergeMethod, i) => ({
    nameWithOwner: `o/r${i}`, defaultBranchRef: { name: "trunk" },
    mergeQueue: {
      configuration: mergeMethod && { mergeMethod },
      entries: { nodes: [{ state: "UNMERGEABLE", pullRequest: { ...racing, id: `p${i}`, mergeable: "MERGEABLE" } }] },
    },
  }));
  let asked;
  const writes = recordMutations(t, (q) => {
    if (q.includes("organization(")) {
      asked = q;
      return { organization: { repositories: { nodes, pageInfo: {} } } };
    }
    if (q.includes("commits(last:1)")) return { node: green };
    assert.fail(q);
  });
  const entries = queueEntries();
  const logs = [];
  const log = (m) => logs.push(m);
  processQueue(entries, { dryRun: true, log });
  assert.deepEqual(writes, []);
  const result = processQueue(entries, { now: 0, log: () => {}, checkAttempts: 1 });
  processPrs([{ ...racing, id: "p0", isInMergeQueue: true, mergeQueue: { configuration: { mergeMethod: "REBASE" } } }], new Set(), { log: () => {} });
  assert.deepEqual(writes.map(([op, v]) => [op, v.id]), ["p2", "p3"].flatMap((id) => [
    ["dequeuePullRequest", id], ["updatePullRequestBranch", id], ["enablePullRequestAutoMerge", id],
  ]));
  assert.match(asked, /mergeQueue\s*\{\s*configuration\s*\{\s*mergeMethod/);
  assert.equal(result.dequeued, 2);
  assert.equal(result.failed, 0);
  assert.ok(!logs.some((m) => /would dequeue o\/r0|would dequeue o\/r1/.test(m)));
  assert.ok(logs.some((m) => /o\/r0#.*REBASE/.test(m)));
  assert.ok(logs.some((m) => /o\/r1#.*unknown/i.test(m)));
});

test("only confirmed base conflicts leave a REBASE queue, without suggesting a merge", (t) => {
  const writes = recordMutations(t, (q) => q.includes("isInMergeQueue") ? { node: { state: "OPEN", isInMergeQueue: true, headRefOid: "head", baseRefName: "trunk", baseRef: { target: { oid: "base" } } } } : { node: { comments: { nodes: [] } } });
  const queue = { queueMethod: "REBASE", state: "UNMERGEABLE", base: "trunk", baseOid: "base" };
  const checker = { check: () => "conflict", close: () => {} };
  processQueue([entry(queue, { mergeable: "CONFLICTING", headRefOid: "head" }), entry(queue, { id: "P2", ...failing })], { checker, log: () => {} });
  assert.deepEqual(writes.map(([op, v]) => [op, v.id]), [
    ["dequeuePullRequest", "P1"], ["addComment", "P1"], ["dequeuePullRequest", "P2"], ["addComment", "P2"],
  ]);
  assert.match(writes[1][1].b, /rebase onto `trunk`/i);
  assert.doesNotMatch(writes[1][1].b, /or merge|merge `trunk`/i);
  assert.match(writes[3][1].b, /required checks failed/);
});

test("required check failures still dequeue and explain the failed checks", (t) => {
  const writes = recordMutations(t, () => ({ node: { comments: { nodes: [] } } }));
  const queued = entry({ state: "QUEUED", queueMethod: "REBASE", enqueuedAt: "2026-11-19T14:00:00Z" }, { ...failing, mergeable: "UNKNOWN" });
  const result = processQueue([queued], {
    now: T0,
    checker: { check: () => assert.fail("failed checks do not need a conflict test"), close: () => {} },
    log: () => {},
  });
  assert.equal(result.dequeued, 1);
  assert.deepEqual(writes.map(([op]) => op), ["dequeuePullRequest", "addComment"]);
  assert.match(writes[1][1].b, /required checks failed/);
});

// A PR the keeper took out over a conflict at 02:00, whose conflict was settled at 03:00.
const takenOut = (over = {}) => ({
  ...racing, id: "out", number: 8, body: "Why.", mergeable: "MERGEABLE", mergeStateStatus: "BLOCKED", autoMergeRequest: null, isInMergeQueue: false,
  mergeQueue: { configuration: { mergeMethod: "MERGE" } }, files: { totalCount: 1, nodes: [{ path: "src/a.ts" }] },
  comments: { totalCount: 1, nodes: [keeperSaid("Taken out of the merge queue.\n\n<!-- ourostack:rearm-merges:dequeued -->", "2026-12-29T02:00:01Z")] },
  timelineItems: { nodes: ["2026-12-28T19:00:00Z", "2026-12-29T02:00:00Z"].map((createdAt) => ({ createdAt })) },
  lastMove: { nodes: [{ __typename: "RemovedFromMergeQueueEvent", createdAt: "2026-12-29T02:00:00Z", actor: { login: "ouro-merge-keeper" } }] },
  commits: { nodes: [{ commit: { oid: "new", committedDate: "2026-12-29T03:00:00Z", statusCheckRollup: { state: "PENDING", contexts: { totalCount: 3 } } } }] },
  ...over,
});
function keeperSaid(body, createdAt) {
  return { body, createdAt, authorAssociation: "NONE", author: { login: "ouro-merge-keeper" } };
}

test("a PR the keeper took out gets its auto-merge back once its conflict is settled, however often it has left (ouro-ui#7606)", (t) => {
  const writes = recordMutations(t, () => assert.fail("unexpected read"));
  processPrs([takenOut()], new Set(), { dryRun: true, log: () => {} });
  assert.deepEqual(writes, []);
  const { acted, failed } = processPrs([takenOut()], new Set(), { log: () => {} });
  assert.deepEqual(writes, [["enablePullRequestAutoMerge", { id: "out", m: "SQUASH", h: "T (#8)", b: "Why." }]]);
  assert.deepEqual([acted, failed], [1, 0]);
});

test("auto-merge stays off when the conflict stands, somebody else decided, or the keeper may not arm it (ouro-ui#7606)", (t) => {
  const move = (__typename, login = "ouro-merge-keeper") => ({ lastMove: { nodes: [{ __typename, createdAt: "2026-12-29T02:00:00Z", actor: { login } }] } });
  const said = (...more) => ({ comments: { totalCount: 1 + more.length, nodes: [...takenOut().comments.nodes, ...more] } });
  const files = (...paths) => ({ files: { totalCount: paths.length, nodes: paths.map((path) => ({ path })) } });
  assert.equal(owedAutoMerge(takenOut()), true);
  assert.equal(owedAutoMerge(takenOut({ comments: { totalCount: 0, nodes: [] } })), true, "GitHub failed before the comment was posted");
  assert.equal(owedAutoMerge(takenOut(said(keeperSaid("<!-- ourostack:rearm-merges:own-tests -->", "2026-12-28T19:00:00Z")))), true, "its own tests were an earlier removal");
  assert.equal(owedAutoMerge(takenOut(said({ body: "Waiting on a look, because it's new", authorAssociation: "MEMBER" }, { body: "No longer waiting: seen", authorAssociation: "MEMBER" }))), true);
  for (const [why, over] of Object.entries({
    "still conflicts": { mergeable: "CONFLICTING" },
    "GitHub doesn't know yet": { mergeable: "UNKNOWN" },
    "back in the queue": { isInMergeQueue: true },
    "already armed": { autoMergeRequest: { commitHeadline: "T (#8)" } },
    "a draft": { isDraft: true },
    "somebody turned auto-merge off since": move("AutoMergeDisabledEvent"),
    "somebody else took it out": move("RemovedFromMergeQueueEvent", "arimendelow"),
    "never in a queue": { lastMove: { nodes: [] } },
    "a fork": { isCrossRepository: true },
    "comments that weren't read": { comments: { ...takenOut().comments, totalCount: 101 } },
    "on hold": said({ body: "Waiting on a look, because it's new", authorAssociation: "MEMBER" }),
    "told to queue itself again": said(keeperSaid("<!-- ourostack:rearm-merges:own-tests -->", "2026-12-29T01:59:58Z")),
    "the same head left twice": { commits: { nodes: [{ commit: { oid: "old", committedDate: "2026-12-28T01:00:00Z" } }] } },
    "more files than were read": { files: { totalCount: 101, nodes: [{ path: "src/a.ts" }] } },
    "a queue that squashes": { mergeQueue: { configuration: { mergeMethod: "SQUASH" } } },
    "an unreadable queue": { mergeQueue: null },
  })) assert.equal(owedAutoMerge(takenOut(over)), false, why);

  const workflow = (about) => {
    recordMutations(t, aboutWorkflow(about));
    return owedAutoMerge(takenOut(files("src/a.ts", CI)));
  };
  assert.equal(workflow(), true, "a workflow edit GitHub accepts");
  assert.equal(workflow({ baseChanged: true }), false, "the base changed that file too");
});

test("the comment promises auto-merge only where the keeper can turn it back on (ouro-ui#7606)", (t) => {
  const told = (path, queueMethod = "MERGE", baseChanged = false) => {
    const about = aboutWorkflow({ baseChanged });
    const writes = recordMutations(t, (query) => about(query) ?? { node: { comments: { nodes: [] } } });
    processQueue([entry({ queueMethod, enqueuedAt: "2026-11-19T14:00:00Z" }, { ...failing, url: "https://github.com/o/r/pull/7", files: { totalCount: 1, nodes: [{ path }] } })], { now: T0, log: () => {} });
    return writes.at(-1)[1].b;
  };
  assert.match(told("src/a.ts"), /the merge keeper then turns auto-merge back on/);
  assert.match(told(CI), /the merge keeper then turns auto-merge back on/);
  for (const text of [told(CI, "MERGE", true), told("src/a.ts", "SQUASH")]) {
    assert.match(text, /run `gh ouro-pr merge https:\/\/github\.com\/o\/r\/pull\/7`/);
    assert.doesNotMatch(text, /auto-merge/);
    assert.match(text, /rearm-merges:queue-it/);
  }
});

test("a PR the keeper can't put back is told how, once, even after an older promise (ouro-ui#7606)", (t) => {
  let about = aboutWorkflow({ baseChanged: true });
  const writes = recordMutations(t, (query) => about(query) ?? assert.fail("unexpected read"));
  const run = (over, opts = {}) => {
    writes.length = 0;
    assert.equal(processPrs([takenOut(over)], new Set(), { log: () => {}, ...opts }).failed, 0);
    return writes.map(([op, v]) => (op === "addComment" ? v.b : op));
  };
  const workflow = { files: { totalCount: 1, nodes: [{ path: CI }] } };
  const kinds = [workflow, { files: { totalCount: 101, nodes: [] } }, { isCrossRepository: true }, { mergeQueue: { configuration: { mergeMethod: "SQUASH" } } }, { comments: { ...takenOut().comments, totalCount: 101 } }];
  for (const over of [...kinds, { ...workflow, mergeable: "CONFLICTING" }]) {
    const [text, ...rest] = run(over);
    assert.match(text, /gh ouro-pr merge /);
    assert.deepEqual(rest, []);
    const comments = { totalCount: over.comments?.totalCount ?? 2, nodes: [...takenOut().comments.nodes, keeperSaid(text, "2026-12-29T03:10:00Z")] };
    assert.deepEqual(run({ ...over, comments }), [], "said once");
  }
  assert.deepEqual(run(workflow, { dryRun: true }), []);
  assert.deepEqual(run({ ...workflow, isDraft: true }), []);
  assert.deepEqual(run({ ...workflow, lastMove: { nodes: [] } }), []);
  assert.deepEqual(run({}), ["enablePullRequestAutoMerge"], "one it can put back gets no comment");
  for (const said of ["HTTP 502", "API rate limit exceeded for installation ID 1. (HTTP 403)"]) {
    about = () => { throw new Error(said); };
    assert.deepEqual(run(workflow), [], "nor does one GitHub can't answer for just now");
  }
});

test("a fix that queue-fixes-first is moving is left to it, and comes back if it was removed later (ouro-ui#7606)", (t) => {
  const writes = recordMutations(t, () => assert.fail("unexpected read"));
  const note = (sha, at) => ({ comments: { totalCount: 1, nodes: [keeperSaid(`Goes first.\n<!-- queue-fixes-first: ${sha} -->`, at)] } });
  const run = (over, now) => {
    writes.length = 0;
    processPrs([takenOut(over)], new Set(), { log: () => {}, now: Date.parse(now) });
    return writes.map(([op]) => op);
  };
  const moving = note("new", "2026-12-29T01:59:59Z");
  for (const over of [moving, { ...moving, files: { totalCount: 101, nodes: [] } }]) assert.deepEqual(run(over, "2026-12-29T02:00:30Z"), []);
  const back = ["enablePullRequestAutoMerge"];
  assert.deepEqual(run(moving, "2026-12-29T03:30:00Z"), back, "it never came back for it");
  assert.deepEqual(run(note("older", "2026-12-29T01:59:59Z"), "2026-12-29T02:00:30Z"), back, "a new commit");
  assert.deepEqual(run(note("new", "2026-12-29T01:30:00Z"), "2026-12-29T02:00:30Z"), back, "moved, and removed over a conflict since");
});

test("a comment that says a PR left goes once GitHub shows it never did (ouro-ui#7606)", (t) => {
  const writes = recordMutations(t, () => assert.fail("unexpected read"));
  const run = (joined, now, over = {}) => {
    writes.length = 0;
    const said = { ...keeperSaid("<!-- ourostack:rearm-merges:own-tests -->", "2026-12-29T02:00:00Z"), id: "C1" };
    processPrs([takenOut({ isInMergeQueue: true, comments: { totalCount: 1, nodes: [said] }, lastMove: { nodes: [{ __typename: "AddedToMergeQueueEvent", createdAt: joined }] }, ...over })], new Set(), { log: () => {}, now: Date.parse(now) });
    return writes.map(([op, v]) => [op, v.id]);
  };
  assert.deepEqual(run("2026-12-29T01:00:00Z", "2026-12-29T02:10:00Z"), [["deleteIssueComment", "C1"]]);
  assert.deepEqual(run("2026-12-29T01:00:00Z", "2026-12-29T02:01:00Z"), [], "the removal may not show yet");
  assert.deepEqual(run("2026-12-29T02:30:00Z", "2026-12-29T03:00:00Z"), [], "it did leave, and was queued again");
  assert.deepEqual(run("", "2026-12-29T02:10:00Z", { isInMergeQueue: false, lastMove: takenOut().lastMove }), [], "it's out");
});

test("reads what putting a PR back needs, on every page (ouro-ui#7606)", () => {
  const asked = [];
  setTransport((query) => {
    asked.push(query);
    if (query.includes("search(")) return { search: { nodes: [], pageInfo: { hasNextPage: false } } };
    const pageInfo = { hasNextPage: !query.includes("$after:String!"), endCursor: "x" };
    if (query.includes("organization(")) return { organization: { repositories: { pageInfo: { hasNextPage: false }, nodes: [{ nameWithOwner: "o/r", defaultBranchRef: { name: "main", target: { oid: "m" } }, mergeQueue: { configuration: { mergeMethod: "MERGE" }, entries: { nodes: [], pageInfo } } }] } } };
    return { repository: { mergeQueue: { entries: { nodes: [], pageInfo } } } };
  });
  try {
    openPrs();
    queueEntries();
  } finally {
    setTransport(null);
  }
  const [prs, ...queues] = asked;
  for (const field of ["lastMove:timelineItems(last:1", "ADDED_TO_MERGE_QUEUE_EVENT", "AUTO_MERGE_ENABLED_EVENT", "AUTO_MERGE_DISABLED_EVENT", "{createdAt actor{login}}", "nodes{id body", "author{login} url createdAt", "AddedToMergeQueueEvent{createdAt}", "isCrossRepository", "comments(last:100){totalCount", "files(first:100){totalCount", "assignees(first:1){totalCount}", "createdAt updatedAt}", "LabeledEvent{createdAt actor{login} label{name}}"]) assert.ok(prs.includes(field), field);
  assert.equal(queues.length, 2);
  for (const query of queues) for (const field of ["title url ", "isCrossRepository", "comments{totalCount}", "files(first:100){totalCount nodes{path changeType}}"]) assert.ok(query.includes(field), field);
});

// #1155: a PR the queue dropped over a conflict at 02:00, which nobody has touched since.
const dropped = (over = {}) => takenOut({
  mergeable: "CONFLICTING", headRefName: "lane/fix", body: "Relates to #5", labels: { nodes: [] }, repository: { nameWithOwner: "o/r" }, createdAt: "2026-12-28T12:00:00Z",
  mergeQueue: { configuration: { mergeMethod: "REBASE" } },
  commits: { nodes: [{ commit: { oid: "abc123", committedDate: "2026-12-28T12:00:00Z" } }] },
  ...over,
});
const writer = (body, createdAt) => ({ body, createdAt, authorAssociation: "MEMBER", author: { login: "somebody" } });
const and = (...more) => ({ comments: { totalCount: 1 + more.length, nodes: [...takenOut().comments.nodes, ...more] } });
// The label as the keeper put it on at that time, with its comment.
const offeredBy = (at, login = "ouro-merge-keeper") => ({
  labels: { nodes: [{ name: "dev-box" }] }, labelled: { nodes: [{ createdAt: at, actor: { login }, label: { name: "dev-box" } }, { createdAt: "2026-12-29T23:00:00Z", actor: { login: "somebody" }, label: { name: "other" } }] },
});
const boxClaim = (at) => writer("Claimed by devbox-r-8-r1: building this now.\n\n<!-- ouro-claim: devbox-r-8-r1 -->", at);
const offerNote = keeperSaid("<!-- ourostack:rearm-merges:offered -->", "2026-12-29T03:05:01Z");
// Commits in a claims ref, newest first as GitHub gives them, from texts and times oldest first. One can be named in the next as "it".
const inGit = (...list) => list.map(([text, date], i) => ({ sha: String(i).padStart(40, "0"), commit: { message: text.replace(/^(ouro-claim \w+) it/, `$1 ${"0".repeat(40)}`), committer: { date }, author: { name: "somebody" } } })).reverse();
// Answers a read of such a ref: refs[n] are its commits, or the error every read of it gives.
function readRef(query, refs) {
  const [, n, page] = /^GET \/repos\/o\/r\/commits\?sha=refs\/ouro-claims\/(\d+)&per_page=100&page=(\d+)$/.exec(query) ?? assert.fail(query);
  if (refs[n] instanceof Error) throw refs[n];
  if (!refs[n]) throw Object.assign(new Error("x"), { stderr: "gh: Not Found (HTTP 404)" });
  return refs[n].slice((page - 1) * 100, page * 100);
}
// What offerDropped wrote, as [operation, variables]. issue: what #5 has. refs: the claims kept as commits, by number. mentions: the PRs that mention this one.
function offers(t, prs, { now = "2026-12-29T03:05:00Z", issue = [], refs = {}, mentions = [], labelId = "L", ...opts } = {}) {
  const writes = recordMutations(t, (query, vars) => {
    if (query.startsWith("GET ")) return readRef(query, refs);
    if (query.includes("label(name")) return { repository: { label: labelId && { id: labelId } } };
    if (!query.includes("issue(number")) return { node: { timelineItems: { nodes: mentions.map((source) => ({ source: { number: 9, state: "OPEN", title: "T", repository: { nameWithOwner: "o/r" }, ...source } })) } } };
    assert.equal(vars.n, 5);
    if (issue instanceof Error) throw issue;
    return { repository: { issue: { comments: { nodes: issue } } } };
  });
  offerDropped([].concat(prs), { now: Date.parse(now), log: () => {}, repos: ["o/r"], ...opts });
  return writes;
}

test("a PR dropped over a conflict that nobody takes up is offered to a Dev Box after an hour, once (#1155)", (t) => {
  assert.deepEqual(offers(t, dropped(), { now: "2026-12-29T02:55:00Z" }), [], "its writer hears of it first");
  const writes = offers(t, dropped());
  assert.deepEqual(writes.map(([op]) => op), ["addLabelsToLabelable", "addComment"]);
  assert.deepEqual(writes[0][1], { id: "out", l: "L" });
  const { b: text } = writes[1][1];
  assert.doesNotMatch(text, /--force-with-lease/, "a worker who inherits a branch may not rewrite it (ouroboros#5169, #5294)");
  assert.match(text, /open one replacement, and don't push to this branch\..*`Replaces #8`.*close this one/);
  assert.match(text, /gh ouro-pr claim https:\/\/github\.com\/o\/r\/issues\/8/);
  assert.doesNotMatch(text, /^Waiting on|Look again by/im, "it must not read as a hold");
  const told = and(keeperSaid(text, "2026-12-29T03:05:01Z"));
  assert.deepEqual(offers(t, dropped(told), { now: "2026-12-29T09:00:00Z" }), [], "a worker who took the label off had a reason");
  const again = { ...told, lastMove: { nodes: [{ __typename: "RemovedFromMergeQueueEvent", createdAt: "2026-12-29T10:00:00Z", actor: { login: "ouro-merge-keeper" } }] } };
  assert.equal(offers(t, dropped(again), { now: "2026-12-29T11:05:00Z" }).length, 2, "dropped again, so offered again");
  assert.deepEqual(offers(t, dropped(), { dryRun: true }), []);
  assert.doesNotMatch(offers(t, dropped({ mergeQueue: { configuration: { mergeMethod: "MERGE" } } }))[1][1].b, /replacement/, "a merge settles it there");
  assert.match(offers(t, dropped({ mergeQueue: { configuration: { mergeMethod: "MERGE" } }, files: { totalCount: 1, nodes: [{ path: ".github/workflows/ci.yml" }] }, ...and(keeperSaid("<!-- ourostack:rearm-merges:queue-it -->", "2026-12-29T02:00:01Z")) }))[1][1].b, /run `gh ouro-pr merge /);
});

test("a dropped PR isn't offered while somebody is on it, it's on hold, or a box couldn't take it (#1155)", (t) => {
  const claim = (name) => `Claimed by ${name}: building this now.\n\n<!-- ouro-claim: ${name} -->`;
  const released = (name) => `Released by ${name}.\n\n<!-- ouro-claim-release: ${name} -->`;
  const labels = (name) => ({ labels: { nodes: [{ name }] } });
  for (const [why, over, opts] of [
    ["no conflict", { mergeable: "MERGEABLE" }],
    ["GitHub doesn't know yet", { mergeable: "UNKNOWN" }],
    ["pushed since", { commits: { nodes: [{ commit: { oid: "n", committedDate: "2026-12-29T02:30:00Z" } }] } }],
    ["somebody else took it out", { lastMove: { nodes: [{ __typename: "RemovedFromMergeQueueEvent", createdAt: "2026-12-29T02:00:00Z", actor: { login: "somebody" } }] } }],
    ["it failed its own tests", and(keeperSaid("<!-- ourostack:rearm-merges:own-tests -->", "2026-12-29T01:59:58Z"))],
    ["a draft", { isDraft: true }],
    ["a fork", { isCrossRepository: true }],
    ["comments that weren't read", { comments: { ...takenOut().comments, totalCount: 101 } }],
    ["offered already", labels("dev-box")],
    ["labelled waiting", labels("waiting")],
    ["labelled on hold", labels("hold: legal")],
    ["on hold", and(writer("Waiting on a look, because it's new", "2026-12-28T13:00:00Z"))],
    ["to be looked at later", and(writer("Kept.\nLook again by: 2026-12-29T09:00Z\nThe drain looks.", "2026-12-28T13:00:00Z"))],
    ["claimed, and never released: no box would take it", and(writer(claim("a"), "2026-12-28T12:00:00Z"))],
    ["assigned: no box would take it", { assignees: { totalCount: 1 } }],
    ["an earlier note's time is still to come", and(writer("Look again by: 2026-12-29T09:00Z", "2026-12-28T13:00:00Z"), writer("Look again by: 2026-12-29T01:00Z", "2026-12-28T14:00:00Z"))],
    ["claimed since", and(writer(claim("a"), "2026-12-29T02:10:00Z"))],
    ["its writer said something", and(writer("Settling this now on another branch.", "2026-12-29T02:10:00Z"))],
    ["a repository boxes don't take", {}, { repos: ["o/other"] }],
    ["a repository without the label", {}, { labelId: null }],
    ["its issue has a live claim that is kept as a commit", {}, { refs: { 5: inGit([claim("a"), "2026-12-29T01:30:00Z"]) } }],
    ["it has such a claim itself, and never released: no box would take it", {}, { refs: { 8: inGit([claim("a"), "2026-12-28T12:00:00Z"]) } }],
    ["such a claim, with 250 commits after it", {}, { refs: { 8: inGit([claim("a"), "2026-12-28T12:00:00Z"], ...Array(250).fill([`ouro-claim says it\n${claim("a")}`, "2026-12-28T12:30:00Z"])) } }],
    ["claimed since, in a commit", {}, { refs: { 8: inGit([claim("a"), "2026-12-29T02:10:00Z"]) } }],
    ["released in a commit, and claimed again in a comment", and(writer(claim("b"), "2026-12-28T13:00:00Z")), { refs: { 8: inGit([claim("a"), "2026-12-28T12:00:00Z"], [released("a"), "2026-12-28T12:30:00Z"]) } }],
    ["its own claims can't be read", {}, { refs: { 8: Object.assign(new Error("x"), { stderr: "gh: Resource not accessible by integration (HTTP 403)" }) } }],
    ["its issue's claims can't be read", {}, { refs: { 5: Object.assign(new Error("x"), { stderr: "gh: Resource not accessible by integration (HTTP 403)" }) } }],
    ["its issue has a live claim", {}, { issue: [writer(claim("a"), "2026-12-29T01:30:00Z")] }],
    ["its issue's claim was just handed on", {}, { issue: [{ ...writer(`Claimed by b: building this now.\n\nHanded on by a at 2026-12-29T02:40:00Z: one worker has both\n\n<!-- ouro-claim: b -->`, "2026-12-28T12:00:00Z"), updatedAt: "2026-12-29T02:40:00Z" }] }],
    ["an open PR replaces it", {}, { mentions: [{ body: "Replaces #8, on current main." }] }],
    ["one that replaces two", {}, { mentions: [{ body: "This is a replacement for pull requests #7 and #8." }] }],
    ["one that names the repository", {}, { mentions: [{ body: "Superseding o/r#8" }] }],
    ["a merged PR replaced it", {}, { mentions: [{ state: "MERGED", body: "It supersedes https://github.com/o/r/pull/8." }] }],
  ]) assert.deepEqual(offers(t, dropped(over), opts), [], why);
  for (const [why, over, opts] of [
    ["a script's note is nobody", and(writer("<!-- pr-route dropped abc -->\nWhoever owns this: fix it.", "2026-12-29T02:10:00Z"))],
    ["a drain's note is nobody", and(writer("Please reconcile.\n<!-- ouro-drain-status -->", "2026-12-29T02:10:00Z"))],
    ["what its writer said is old", and(writer("Settling this now.", "2026-12-29T02:10:00Z")), { now: "2026-12-29T04:30:00Z" }],
    ["a claim that was released", and(writer(claim("a"), "2026-12-28T12:00:00Z"), writer("Released by a.\n\n<!-- ouro-claim-release: a -->", "2026-12-28T12:30:00Z"))],
    ["a claim in a commit that was released", {}, { refs: { 8: inGit([claim("a"), "2026-12-28T12:00:00Z"], [released("a"), "2026-12-28T12:30:00Z"]) } }],
    ["a claim in a comment that was released in a commit", and(writer(claim("a"), "2026-12-28T12:00:00Z")), { refs: { 8: inGit([released("a"), "2026-12-28T12:30:00Z"]) } }],
    ["a claim that was withdrawn, 100 commits later", {}, { refs: { 8: inGit([claim("a"), "2026-12-28T12:00:00Z"], ...Array(100).fill([`ouro-claim says it\n${claim("a")}`, "2026-12-28T12:10:00Z"]), ["ouro-claim withdraws it", "2026-12-28T12:30:00Z"]) } }],
    ["a repository without commits", {}, { refs: { 8: Object.assign(new Error("x"), { stderr: "gh: Git Repository is empty. (HTTP 409)" }) } }],
    ["its issue doesn't exist", {}, { issue: Object.assign(new Error("x"), { stderr: "gh: Could not resolve to an Issue with the number of 5." }) }],
    ["an old claim on its issue", {}, { issue: [writer(claim("a"), "2026-12-28T12:00:00Z")] }],
    ["its issue was released", {}, { issue: [writer(claim("a"), "2026-12-29T01:30:00Z"), writer("Released by a.\n\n<!-- ouro-claim-release: a -->", "2026-12-29T01:40:00Z")] }],
    ["a time that has passed", and(writer("Look again by: 2026-12-29T01:00Z", "2026-12-28T13:00:00Z"))],
    ["a closed replacement", {}, { mentions: [{ state: "CLOSED", body: "Replaces #8" }] }],
    ["one in another repository", {}, { mentions: [{ body: "Replaces #8", repository: { nameWithOwner: "o/other" } }] }],
    ...["Replaces #80. Goes after #8. Replaced by #8 once.", "This replaces the lock that #8 adds", "Not a replacement for #8", "Replaces o/other#8"].map((body) => [body, {}, { mentions: [{ body }] }]),
  ]) assert.equal(offers(t, dropped(over), opts).length, 2, why);
});

test("no more are offered than boxes are taking, urgent ones first, then the newest drop (#1155)", (t) => {
  const at = (hour) => ({ lastMove: { nodes: [{ __typename: "RemovedFromMergeQueueEvent", createdAt: `2026-12-29T0${hour}:00:00Z`, actor: { login: "ouro-merge-keeper" } }] } });
  const prs = [3, 1, 2, 4, 5, 6].map((hour) => dropped({ id: `h${hour}`, ...at(hour) }));
  prs.push(dropped({ id: "urgent", ...at(0), labels: { nodes: [{ name: "priority" }] } }));
  const now = "2026-12-29T09:00:00Z";
  const given = (list, refs) => offers(t, list, { now, refs }).filter(([op]) => op === "addLabelsToLabelable").map(([, v]) => v.id);
  assert.deepEqual(given(prs), ["urgent", "h6", "h5", "h4", "h3"]);
  const out = (id, ...more) => dropped({ id, ...and(...more), ...offeredBy("2026-12-29T08:00:00Z") });
  const taken = boxClaim("2026-12-29T08:20:00Z");
  assert.deepEqual(given([...prs, out("w1"), out("w2"), out("w3", taken)]), ["urgent", "h6", "h5"], "two still wait for a box");
  const inRef = { ...out("w3"), number: 80 };
  assert.deepEqual(given([...prs, out("w1"), out("w2"), inRef], { 80: inGit([taken.body, taken.createdAt]) }), ["urgent", "h6", "h5"], "the third box's claim is a commit");
  assert.deepEqual(given([...prs, out("w1"), out("w2"), inRef], { 80: Object.assign(new Error("x"), { stderr: "HTTP 403" }) }), ["urgent", "h6"], "an offer whose claims can't be read counts as waiting");
});

test("a full set of ordinary offers doesn't hold up an urgent one, but five urgent ones do (#1156)", (t) => {
  const out = (id, more = {}) => dropped({ id, ...offeredBy("2026-12-29T02:55:00Z"), ...more });
  const urgent = { closingIssuesReferences: { nodes: [{ title: "T", labels: { nodes: [{ name: "priority" }] } }] } };
  const given = (list) => offers(t, list).filter(([op]) => op === "addLabelsToLabelable").map(([, v]) => v.id);
  const five = (more) => [1, 2, 3, 4, 5].map((n) => out(`w${n}`, more));
  const next = [dropped({ id: "ordinary" }), dropped({ id: "urgent", ...urgent })];
  assert.deepEqual(given([...five(), ...next]), ["urgent"]);
  assert.deepEqual(given([...five(urgent), ...next]), []);
});

test("a dropped PR that heard of its conflict while it was queued is offered at once, with the settled branch in mind (#1156)", (t) => {
  const told = and(clashNote("7", "2026-12-29T01:30:00Z"));
  assert.match(offers(t, dropped(told), { now: "2026-12-29T02:05:00Z" })[1][1].b, /named in a comment here as already settled/);
  assert.doesNotMatch(offers(t, dropped())[1][1].b, /already settled/);
});

test("dropped PRs and queued ones don't keep each other from a box (#1156)", (t) => {
  const queued = [1, 2, 3, 4, 5, 6].map((n) => behindOne({ id: `q${n}` })), out = [1, 2, 3, 4, 5, 6].map((n) => dropped({ id: `d${n}` }));
  const ids = queued.map((pr) => pr.id);
  const given = offers(t, [...queued, ...out], { clashes: new Map(ids.map((id) => [id, [7]])), told: new Set(ids) }).filter(([op]) => op === "addLabelsToLabelable").map(([, v]) => v.id);
  assert.deepEqual(given.toSorted(), ["d1", "d2", "d3", "d4", "d5", "q1", "q2", "q3", "q4", "q5"]);
});

// #1156: #8 joined the queue at 02:00, behind #7, which it conflicts with. The keeper says so at 03:05.
const behindOne = (over = {}) => dropped({
  mergeable: "UNKNOWN", isInMergeQueue: true, comments: { totalCount: 0, nodes: [] },
  lastMove: { nodes: [{ __typename: "AddedToMergeQueueEvent", createdAt: "2026-12-29T02:00:00Z" }] }, ...over,
});
const clash = (numbers = [7]) => ({ clashes: new Map([["out", numbers]]) });
const clashNote = (numbers = "7", at = "2026-12-29T03:05:01Z") => keeperSaid(`<!-- ourostack:rearm-merges:clash:${numbers} -->`, at);
const says = (...nodes) => ({ comments: { totalCount: nodes.length, nodes } });

test("a queued PR is told which one ahead it conflicts with, once for each (#1156)", (t) => {
  const tell = (pr, numbers = [7], opts = {}) => {
    const writes = recordMutations(t, () => assert.fail("no reads"));
    const { told, failed } = sayClashes([].concat(pr), new Map([["out", numbers]]), { log: () => {}, ...opts });
    assert.equal(failed, 0);
    return { told: [...told], writes };
  };
  const { told, writes } = tell(behindOne());
  assert.deepEqual([told, writes.map(([op, v]) => [op, v.id])], [["out"], [["addComment", "out"]]], "it isn't taken out or changed");
  const text = writes[0][1].b;
  assert.match(text, /conflicts with #7, ahead of it/);
  assert.match(text, /stays queued/);
  assert.match(text, /gh ouro-pr claim https:\/\/github\.com\/o\/r\/issues\/8/);
  assert.match(text, /don't push here/, "GitHub refuses a push to a queued branch");
  assert.doesNotMatch(text, /force|^Waiting on|Look again by/im);
  assert.match(tell(behindOne(), [5, 6, 7]).writes[0][1].b, /conflicts with #5, #6 and #7, ahead of it.*one of them merges/);
  assert.deepEqual(tell(behindOne(says(clashNote()))).writes, []);
  assert.deepEqual(tell(behindOne(says(clashNote("6,7")))).writes, []);
  assert.equal(tell(behindOne(says(clashNote("6")))).writes.length, 1, "another one jumped ahead");
  assert.equal(tell(behindOne(says(clashNote("7", "2026-12-29T01:00:00Z")))).writes.length, 1, "it left and joined again since");
  assert.deepEqual(tell(behindOne({ isInMergeQueue: false })).writes, [], "it left while this ran");
  assert.deepEqual(tell(behindOne(), [7], { dryRun: true }), { told: ["out"], writes: [] });
});

test("a queued PR that conflicts with one ahead is offered at once, urgent ones first, while nobody is on it (#1156)", (t) => {
  const now = { ...clash(), told: new Set(["out"]) };
  const writes = offers(t, behindOne(), now);
  assert.deepEqual(writes.map(([op]) => op), ["addLabelsToLabelable", "addComment"]);
  assert.match(writes[1][1].b, /<!-- ourostack:rearm-merges:offered -->/);
  assert.match(writes[1][1].b, /while this waits in the merge queue/);
  assert.doesNotMatch(writes[1][1].b, /queue dropped it/);
  assert.equal(offers(t, behindOne(says(clashNote("7", "2026-12-29T02:10:00Z"))), clash()).length, 2, "told by an earlier run, when somebody was on it");
  const issue = [writer("Claimed by a: building this now.\n\n<!-- ouro-claim: a -->", "2026-12-29T01:30:00Z")];
  assert.deepEqual(offers(t, behindOne(), { ...now, issue }), [], "its writer is still there");
  assert.deepEqual(offers(t, behindOne(says(writer("On it.", "2026-12-29T02:50:00Z"))), now), []);
  assert.deepEqual(offers(t, behindOne(), {}), [], "no conflict");
  assert.deepEqual(offers(t, behindOne(), { ...now, repos: [] }), []);
  const note = (at) => says(clashNote("7", "2026-12-29T02:10:00Z"), keeperSaid("<!-- ourostack:rearm-merges:offered -->", at));
  assert.deepEqual(offers(t, behindOne(note("2026-12-29T02:10:01Z")), clash()), [], "a worker who took the label off had a reason");
  assert.equal(offers(t, behindOne(note("2026-12-29T02:10:01Z")), now).length, 2, "it conflicts with another one now");

  const many = [1, 2, 3, 4, 5, 6].map((n) => behindOne({ id: `n${n}` }));
  many.push(behindOne({ id: "urgent", labels: { nodes: [{ name: "priority" }] } }));
  const ids = many.map((pr) => pr.id);
  const given = offers(t, many, { clashes: new Map(ids.map((id) => [id, [7]])), told: new Set(ids) }).filter(([op]) => op === "addLabelsToLabelable").map(([, v]) => v.id);
  assert.deepEqual([given[0], given.length], ["urgent", 5]);
});

test("the offer of a queued PR ends when GitHub builds it after all, or it joins again (#1156)", (t) => {
  const over = (opts, at = "2026-12-29T02:10:00Z") => offers(t, behindOne({ ...says(clashNote("7", at)), ...offeredBy("2026-12-29T02:10:01Z") }), opts).map(([op]) => op);
  assert.deepEqual(over(clash()), []);
  assert.deepEqual(over({}), [], "one look that couldn't test it, or found it waiting for a build, doesn't end it");
  assert.deepEqual(over({ building: new Set(["out"]) }), ["removeLabelsFromLabelable"]);
  assert.deepEqual(over({}, "2026-12-29T01:00:00Z"), ["removeLabelsFromLabelable"]);
});

test("offers nobody claims don't keep the next ones out for ever (#1155)", (t) => {
  const old = [1, 2, 3, 4, 5].map((n) => dropped({ id: `old${n}`, ...offeredBy("2026-12-29T03:05:00Z") }));
  assert.deepEqual(offers(t, [...old, dropped()], { now: "2026-12-29T05:00:00Z" }), []);
  assert.equal(offers(t, [...old, dropped()], { now: "2026-12-29T05:06:00Z" }).length, 2);
});

test("the offer ends once the conflict is settled, but not while a box may have more to do (#1155)", (t) => {
  const over = (more, by, ...said) => offers(t, dropped({ ...and(offerNote, ...said), ...offeredBy("2026-12-29T03:05:00Z", by), ...more }), { now: "2026-12-29T04:00:00Z", refs });
  let refs = {};
  const end = [["removeLabelsFromLabelable", { id: "out", l: "L" }]];
  const pushed = { commits: { nodes: [{ commit: { oid: "n", committedDate: "2026-12-29T03:20:00Z" } }] } };
  const claimed = boxClaim("2026-12-29T03:10:00Z");
  for (const more of [{ isInMergeQueue: true }, { mergeable: "MERGEABLE" }]) {
    assert.deepEqual(over({ ...pushed, ...more }), end);
    assert.deepEqual(over({ ...pushed, ...more }, "somebody"), [], "somebody put it back on, though the keeper once offered it");
  }
  assert.deepEqual(over({ isInMergeQueue: true }, undefined, claimed), end);
  assert.deepEqual(over({ mergeable: "MERGEABLE" }, undefined, claimed), [], "its checks may still need somebody");
  for (const [why, ref, wanted] of [
    ["a claim that is a commit", inGit([claimed.body, claimed.createdAt]), []],
    ["one from before the offer", inGit([claimed.body, "2026-12-29T01:00:00Z"]), end],
    ["one that was withdrawn", inGit([claimed.body, claimed.createdAt], ["ouro-claim withdraws it", "2026-12-29T03:11:00Z"]), end],
    ["claims that can't be read", Object.assign(new Error("x"), { stderr: "HTTP 403" }), []],
  ]) {
    refs = { 8: ref };
    assert.deepEqual(over({ mergeable: "MERGEABLE" }), wanted, why);
    assert.deepEqual(over({ isInMergeQueue: true }), end, `${why}, and it's queued again`);
  }
  refs = {};
  assert.deepEqual(over({}), []);
  assert.deepEqual(over(pushed), [], "a push that didn't settle it");
  assert.deepEqual(over({ mergeable: "UNKNOWN" }), [], "GitHub doesn't know yet");
  assert.deepEqual(offers(t, dropped({ isInMergeQueue: true, ...offeredBy("2026-12-29T03:05:00Z") }), { dryRun: true }), []);
});

test("a failed write is tried again, and stops neither the others nor the run (#1155)", (t) => {
  const run = (fails, stderr) => {
    const done = [];
    let said = "";
    setTransport((query, vars) => {
      if (query.includes("label(name")) return { repository: { label: { id: "L" } } };
      if (query.startsWith("GET ")) return readRef(query, {});
      const bad = vars.id === "bad" || vars.n === 6;
      if (bad && query.includes(fails)) throw Object.assign(new Error("x"), { stderr });
      if (query.includes("issue(number")) return { repository: { issue: null } };
      if (/^mutation/.test(query)) done.push(`${vars.id} ${query.match(/\{(\w+)\(input/)[1]}`);
      return { node: { timelineItems: { nodes: [] } } };
    });
    const { failed } = offerDropped([dropped({ id: "bad", body: "Relates to #6" }), dropped({ id: "good" })], { now: Date.parse("2026-12-29T03:05:00Z"), repos: ["o/r"], log: (line) => { said += line; } });
    return { done, failed, said };
  };
  t.after(() => setTransport(null));
  const good = ["good addLabelsToLabelable", "good addComment"];
  assert.deepEqual(run("CROSS_REFERENCED", "nope").done, good);
  assert.equal(run("CROSS_REFERENCED", "nope").failed, 1);
  assert.deepEqual(run("addLabels", "nope").done, good, "no comment that promises a label it hasn't got");
  assert.deepEqual(run("addComment", "HTTP 502").done, ["bad addLabelsToLabelable", "bad removeLabelsFromLabelable"], "so the next tick offers it again, and the job doesn't wait out more retries");
  assert.equal(run("addComment", "HTTP 502").failed, 0);
  assert.deepEqual([run("issue(number", "nope").done, run("issue(number", "nope").failed], [good, 1], "an issue that couldn't be read isn't one nobody has");
  const spent = run("CROSS_REFERENCED", "API rate limit exceeded");
  assert.deepEqual([spent.done, spent.failed], [[], 0]);
  assert.match(spent.said, /rate limit is exhausted/);
});

test("failedChecks reports a failing rollup", () => {
  assert.deepEqual(failedChecks(failing), ["required checks"]);
  assert.deepEqual(failedChecks(green), []);
});

const rollup = (state, ...contexts) => ({ commits: { nodes: [{ commit: { statusCheckRollup: { state, contexts: { nodes: contexts } } } }] } });
const run = (name, conclusion, isRequired) => ({ __typename: "CheckRun", name, conclusion, isRequired });

test("failedChecks counts only required checks (gatefold#491: a failed Shots kept a green PR out of the queue)", () => {
  assert.deepEqual(failedChecks(rollup("FAILURE", run("Shots (ipad)", "FAILURE", false), run("iPad (place)", "SUCCESS", true))), []);
  assert.deepEqual(failedChecks(rollup("FAILURE", run("iPad (place)", "TIMED_OUT", true), run("iPad (place)", "FAILURE", true))), ["iPad (place)"]);
  assert.deepEqual(failedChecks(rollup("FAILURE", { __typename: "StatusContext", context: "ci/status", state: "ERROR", isRequired: true })), ["ci/status"]);
  assert.deepEqual(failedChecks(rollup("PENDING", run("iPad (place)", null, true))), []);
});

const timed = (name, conclusion, startedAt) => ({ ...run(name, conclusion, true), startedAt });

test("failedChecks judges only the newest run of each required check (ourostack/.github#512)", () => {
  const cancelled = timed("release note", "CANCELLED", "2026-11-28T01:53:03Z");
  const passed = timed("release note", "SUCCESS", "2026-11-28T01:53:19Z");
  assert.deepEqual(failedChecks(rollup("FAILURE", cancelled, passed)), []);
  assert.deepEqual(failedChecks(rollup("FAILURE", passed, cancelled)), []);
  const failedLater = timed("release note", "FAILURE", "2026-11-28T02:10:00Z");
  assert.deepEqual(failedChecks(rollup("FAILURE", cancelled, passed, failedLater)), ["release note"]);
  const pendingLater = timed("release note", null, "2026-11-28T02:10:00Z");
  assert.deepEqual(failedChecks(rollup("FAILURE", timed("release note", "FAILURE", "2026-11-28T01:53:19Z"), pendingLater)), []);
  const status = (state, createdAt) => ({ __typename: "StatusContext", context: "ci/status", state, createdAt, isRequired: true });
  assert.deepEqual(failedChecks(rollup("FAILURE", status("ERROR", "2026-11-28T01:00:00Z"), status("SUCCESS", "2026-11-28T01:05:00Z"))), []);
  assert.deepEqual(failedChecks(rollup("FAILURE", status("SUCCESS", "2026-11-28T01:00:00Z"), status("ERROR", "2026-11-28T01:05:00Z"))), ["ci/status"]);
});

test("queueEntries reads every page of a red head's contexts", () => {
  const page = (nodes, next) => ({ node: { commits: { nodes: [{ commit: { statusCheckRollup: { state: "FAILURE", contexts: { pageInfo: { hasNextPage: !!next, endCursor: next ?? null }, nodes } } } }] } } });
  const pr = { id: "P1", number: 7, commits: { nodes: [{ commit: { statusCheckRollup: { state: "FAILURE" } } }] } };
  const seen = [];
  setTransport((q, v) => {
    if (/organization/.test(q)) return { organization: { repositories: { pageInfo: { hasNextPage: false }, nodes: [{ nameWithOwner: "o/r", defaultBranchRef: { name: "main" }, mergeQueue: { entries: { nodes: [{ id: "E1", pullRequest: pr }] } } }] } } };
    seen.push(v.after ?? null);
    return v.after ? page([timed("ci", "SUCCESS", "2026-11-28T02:00:00Z")]) : page([timed("ci", "CANCELLED", "2026-11-28T01:00:00Z")], "c1");
  });
  try {
    const [e] = queueEntries();
    assert.deepEqual(seen, [null, "c1"]);
    assert.deepEqual(failedChecks(e.pullRequest), []);
  } finally {
    setTransport(null);
  }
});

test("queueEntries reads entries beyond the first page in order", (t) => {
  const pr = (n) => ({ id: `P${n}`, number: n });
  const nodes = Array.from({ length: 50 }, (_, i) => ({ pullRequest: pr(i + 1) }));
  setTransport((q, v) => {
    if (/organization/.test(q)) return { organization: { repositories: {
      pageInfo: { hasNextPage: false }, nodes: [{ nameWithOwner: "o/r", defaultBranchRef: { name: "main" },
        mergeQueue: { configuration: { mergeMethod: "REBASE" }, entries: { nodes, pageInfo: { hasNextPage: true, endCursor: "next" } } } }],
    } } };
    assert.deepEqual(v, { owner: "o", name: "r", after: "next" });
    return { repository: { mergeQueue: { entries: { nodes: [{ pullRequest: pr(51) }], pageInfo: { hasNextPage: false } } } } };
  });
  t.after(() => setTransport(null));
  const entries = queueEntries();
  assert.deepEqual(entries.map((e) => e.pullRequest.number), Array.from({ length: 51 }, (_, i) => i + 1));
  assert.equal(entries[50].queueMethod, "REBASE");
});

test("stuckReason keeps an entry whose only failed check is optional", () => {
  assert.equal(stuckReason(entry({}, rollup("FAILURE", run("Shots (ipad)", "FAILURE", false))), T0 + 3600000), null);
  assert.equal(stuckReason(entry({}, rollup("FAILURE", run("Shots (ipad)", "FAILURE", true))), T0 + 3600000), "failed-checks");
});

for (const mergeable of ["UNKNOWN", "CONFLICTING"]) test(`processQueue still repairs a stale base when conflict checking cannot confirm a conflict (${mergeable})`, () => {
  const calls = [];
  setTransport((q, v) => {
    calls.push([q.match(/dequeuePullRequest|updatePullRequestBranch|closePullRequest|reopenPullRequest|enablePullRequestAutoMerge|addComment|comments\(|commits\(last:1\)/)?.[0], v.id]);
    if (/commits\(last:1\)/.test(q)) return { node: { commits: { nodes: [{ commit: { oid: "newsha", statusCheckRollup: { state: "PENDING", contexts: { totalCount: 0 } } } }] } } };
    return {};
  });
  const r = processQueue([
    entry({}, { mergeable: "CONFLICTING" }),
    entry({ state: "UNMERGEABLE" }, { id: "P2", number: 8, mergeable }),
  ], {
    now: T0,
    checker: { check: () => "fetch failed", close: () => {} },
    checkAttempts: 1,
    checkWaitMs: 0,
    log: () => {},
  });
  setTransport(null);
  assert.equal(r.dequeued, 1);
  assert.deepEqual(calls, [
    ["dequeuePullRequest", "P2"], ["updatePullRequestBranch", "P2"], ["commits(last:1)", "P2"], ["closePullRequest", "P2"],
    ["reopenPullRequest", "P2"], ["enablePullRequestAutoMerge", "P2"],
  ]);
});

test("processQueue dry run changes nothing", () => {
  setTransport(() => assert.fail("no writes in a dry run"));
  const r = processQueue([entry({ state: "UNMERGEABLE" })], { dryRun: true, log: () => {} });
  setTransport(null);
  assert.equal(r.dequeued, 0);
});

test("base conflict checks agree, disagree, or fail closed using real local commits", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "keeper-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const git = (...args) => execFileSync("git", ["-C", dir, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  git("init", "-q");
  git("config", "user.name", "Test");
  git("config", "user.email", "test@example.com");
  const commit = (text, message) => {
    writeFileSync(join(dir, "file"), text);
    git("add", "file");
    git("commit", "-qm", message);
    return git("rev-parse", "HEAD");
  };
  const initial = commit("initial\n", "initial");
  git("checkout", "-qb", "topic");
  const conflicting = commit("topic\n", "topic");
  const reverted = commit("initial\n", "revert");
  git("checkout", "-q", "--detach", initial);
  const base = commit("base\n", "base");
  assert.equal(checkBaseConflict(dir, base, conflicting), "conflict");
  assert.equal(checkBaseConflict(dir, initial, conflicting), "clean");
  assert.equal(checkBaseConflict(dir, base, initial), "clean");
  assert.equal(checkBaseConflict(dir, base, reverted), "clean");
  assert.match(checkBaseConflict(dir, base, "f".repeat(40)), /merge base unavailable/);
  git("checkout", "-q", initial);
  git("merge", "-q", "--no-ff", "-m", "merge", git("commit-tree", `${initial}^{tree}`, "-p", initial, "-m", "side"));
  const merged = commit("merged topic\n", "after the merge");
  assert.match(checkBaseConflict(dir, base, merged, { queueMethod: "REBASE" }), /disagreement/);
  assert.match(checkBaseConflict(dir, base, merged), /disagreement/);
  for (const queueMethod of ["MERGE", "SQUASH"]) assert.equal(checkBaseConflict(dir, base, merged, { queueMethod }), "conflict");
  assert.match(checkBaseConflict(dir, base, conflicting, { queueMethod: "MERGE", runGit: (_d, a) => a[0] === "merge-tree" ? 1 : 0 }), /disagreement/);
  assert.match(checkBaseConflict(dir, base, conflicting, { deadline: Date.now() - 1 }), /time budget/);
  assert.match(checkBaseConflict(dir, base, conflicting, { runGit: (_d, a) => a[0] === "merge-base" ? 0 : 1 }), /replay unavailable/);
});

test("the checker fetches a blobless local remote and detects a real conflict", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "keeper-origin-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const git = (...args) => execFileSync("git", ["-C", dir, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  git("init", "-q");
  git("config", "user.name", "Test");
  git("config", "user.email", "test@example.com");
  git("config", "uploadpack.allowFilter", "true");
  const commit = (text) => {
    writeFileSync(join(dir, "file"), text);
    git("add", "file");
    git("commit", "-qm", text);
    return git("rev-parse", "HEAD");
  };
  commit("initial");
  git("branch", "topic");
  const base = commit("base");
  git("update-ref", "refs/heads/main", base);
  git("checkout", "-q", "topic");
  const head = commit("topic");
  git("update-ref", "refs/pull/1/head", head);
  const e = entry({ baseOid: base }, { number: 1, mergeable: "UNKNOWN", headRefOid: head });
  let warmed;
  const checker = baseConflictChecker([e], { token: "", runGit: (cwd, args, timeout, env) => {
    const actual = args[0] === "remote" && args[1] === "add" ? [...args.slice(0, -1), `file://${dir}`] : args;
    const { status } = spawnSync("timeout", ["-k", "1s", `${timeout / 1000}s`, "git", "-C", cwd, ...actual], { env, stdio: "ignore" });
    if (args.at(-1) === "warm") {
      warmed = [base, head].map((c) => spawnSync("git", ["-C", cwd, "cat-file", "-e", `${c}:file`], { env: { ...env, GIT_NO_LAZY_FETCH: "1" } }).status);
    }
    return status;
  } });
  try {
    assert.equal(checker.check(e), "conflict");
    assert.deepEqual(warmed, [0, 0], "the files each merge needs are downloaded side by side, before the checks");
  } finally {
    checker.close();
  }
});

test("an entry GitHub can't build is tested against those ahead, and stays in the queue (#1156)", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "keeper-origin-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const git = (...args) => execFileSync("git", ["-C", dir, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  git("init", "-q");
  git("config", "user.name", "Test");
  git("config", "user.email", "test@example.com");
  git("config", "uploadpack.allowFilter", "true");
  const commit = (files) => {
    for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, name), text);
    git("add", ".");
    git("commit", "-qm", "c");
    return git("rev-parse", "HEAD");
  };
  const base = commit({ a: "0", b: "0", c: "0" });
  git("update-ref", "refs/heads/main", base);
  let number = 0;
  // One PR from main, as an entry of the queue.
  const pr = (files, state, mergeable = "UNKNOWN", over = {}) => {
    git("checkout", "-q", "--detach", base);
    const headRefOid = commit(files);
    git("update-ref", `refs/pull/${++number}/head`, headRefOid);
    return entry({ baseOid: base, queueMethod: "REBASE", state, ...over }, { id: `P${number}`, number, mergeable, headRefOid });
  };
  const entries = [
    pr({ a: "1" }, "AWAITING_CHECKS"),
    pr({ a: "2", b: "2" }, "UNMERGEABLE"),
    pr({ c: "3" }, "AWAITING_CHECKS"),
    pr({ b: "4" }, "UNMERGEABLE"), // conflicts only with one that isn't built either
    pr({ a: "5", c: "5" }, "UNMERGEABLE", "MERGEABLE"), // ourostack/ouroboros#5510
    pr({ a: "6" }, "UNMERGEABLE", "UNKNOWN", { queueMethod: "MERGE" }),
    pr({ a: "7" }, "QUEUED"),
    pr({ c: "8" }, "AWAITING_CHECKS"),
  ];
  const checker = baseConflictChecker(entries, { token: "", runGit: (cwd, args, timeout, env) =>
    spawnSync("timeout", ["-k", "1s", `${timeout / 1000}s`, "git", "-C", cwd, ...(args[0] === "remote" ? [...args.slice(0, -1), `file://${dir}`] : args)], { env, stdio: "ignore" }).status });
  const writes = recordMutations(t, (q) => assert.fail(q));
  const logs = [];
  const result = processQueue(entries, { checker, log: (m) => logs.push(m) });
  assert.deepEqual(writes, [], "none is taken out or updated");
  assert.deepEqual([...result.clashes], [["P2", [1]], ["P5", [1, 3]], ["P6", [1]]]);
  assert.deepEqual([...result.building], ["P1", "P3", "P8"]);
  assert.ok(logs.some((m) => /#5 .*conflicts with #1 and #3, ahead of it/.test(m)));
  assert.ok(logs.some((m) => /#4 .*no confirmed base conflict/.test(m)));
});

test("unknown queue entries require agreement and unchanged base, head and membership", (t) => {
  const base = "a".repeat(40), head = "b".repeat(40);
  const queue = { baseOid: base, queueMethod: "REBASE" };
  const entries = Array.from({ length: 56 }, (_, i) => entry(queue, { id: `P${i}`, number: i + 1, mergeable: "UNKNOWN", headRefOid: head }));
  const verdicts = new Map([[0, "fetch failed or timed out"], [1, "merge-tree=1, replay=0 (disagreement or check failed)"], [2, "conflict"], [54, "conflict"], [55, "conflict"]]);
  let closed = false;
  const checker = { check: (e) => verdicts.get(e.pullRequest.number - 1) ?? "clean", close: () => { closed = true; } };
  const writes = recordMutations(t, (q, v) => {
    if (q.includes("isInMergeQueue")) return { node: { state: "OPEN", isInMergeQueue: true, headRefOid: v.id === "P2" ? "changed" : head, baseRefName: "main", baseRef: { target: { oid: base } } } };
    return { node: { comments: { nodes: [] } } };
  });
  const logs = [];
  const result = processQueue(entries, { checker, log: (m) => logs.push(m) });
  assert.equal(result.dequeued, 2);
  assert.deepEqual(writes.filter(([op]) => op === "dequeuePullRequest").map(([, v]) => v.id), ["P54", "P55"]);
  assert.ok(logs.some((m) => /fetch failed/.test(m)));
  assert.ok(logs.some((m) => /disagreement/.test(m)));
  assert.ok(logs.some((m) => /changed/.test(m)));
  assert.ok(closed);
});

test("a slow repository cannot consume another repository's conflict-check budget", () => {
  const base = "a".repeat(40), head = "b".repeat(40);
  const entries = ["o/slow", "o/fast"].map((repo, i) => entry({ repo, baseOid: base }, { number: i + 1, mergeable: "UNKNOWN", headRefOid: head }));
  let time = Date.now();
  const calls = [];
  const checker = baseConflictChecker(entries, { now: () => time, token: "", runGit: (_dir, args, timeout) => {
    calls.push({ args, timeout });
    if (args[0] === "fetch" && args.some((a) => a.includes("/1/"))) {
      time += timeout;
      return 124;
    }
    return args[0] === "replay" && args[1] === "-h" ? 129 : 0;
  } });
  try {
    assert.match(checker.check(entries[0]), /timed out/);
    assert.equal(checker.check(entries[1]), "clean");
    const fetches = calls.filter((c) => c.args[0] === "fetch");
    assert.equal(fetches.length, 2);
    assert.ok(fetches.every((c) => c.timeout <= 45_000 && c.args.includes("--filter=blob:none")));
  } finally {
    checker.close();
  }
});

test("every confirmed conflict leaves in the run that finds it, front first", (t) => {
  const base = "a".repeat(40), head = "b".repeat(40);
  const entries = Array.from({ length: 5 }, (_, i) => entry({ baseOid: base }, { id: `P${i}`, number: i + 1, mergeable: "UNKNOWN", headRefOid: head }));
  const writes = recordMutations(t, (q) => q.includes("isInMergeQueue")
    ? { node: { state: "OPEN", isInMergeQueue: true, headRefOid: head, baseRefName: "main", baseRef: { target: { oid: base } } } }
    : { node: { comments: { nodes: [] } } });
  processQueue(entries, { checker: { check: () => "conflict", close: () => {} }, log: () => {} });
  assert.deepEqual(writes.filter(([op]) => op === "dequeuePullRequest").map(([, v]) => v.id), ["P0", "P1", "P2", "P3", "P4"]);
});

test("an entry GitHub is already building is never taken out for a conflict", (t) => {
  const base = "a".repeat(40), head = "b".repeat(40);
  const pr = (id) => ({ id, number: 1, mergeable: "UNKNOWN", headRefOid: head });
  const now = { state: "OPEN", isInMergeQueue: true, headRefOid: head, baseRefName: "main", baseRef: { target: { oid: base } } };
  const writes = recordMutations(t, (_q, v) => ({ node: { ...now, mergeQueueEntry: { state: v.id === "started" ? "AWAITING_CHECKS" : "UNMERGEABLE" }, comments: { nodes: [] } } }));
  const entries = [
    ...["AWAITING_CHECKS", "MERGEABLE", "LOCKED"].map((state) => entry({ state, baseOid: base }, pr(state))),
    entry({ baseOid: base }, pr("started")), // its build began after the queue was read
    entry({ baseOid: base, state: "UNMERGEABLE", queueMethod: "REBASE" }, pr("waiting")),
  ];
  processQueue(entries, { checker: { check: () => "conflict", close: () => {} }, log: () => {} });
  assert.deepEqual(writes.filter(([op]) => op === "dequeuePullRequest").map(([, v]) => v.id), ["waiting"]);
});

test("a changed base or queue membership prevents removal", (t) => {
  const base = "a".repeat(40), head = "b".repeat(40);
  const current = { state: "OPEN", isInMergeQueue: true, headRefOid: head, baseRefName: "main", baseRef: { target: { oid: base } } };
  const writes = recordMutations(t, (_q, v) => ({ node: v.id === "base" ? { ...current, baseRef: { target: { oid: "c".repeat(40) } } } : { ...current, isInMergeQueue: false } }));
  const entries = ["base", "queue"].map((id, i) => entry({ baseOid: base }, { id, number: i + 1, mergeable: "UNKNOWN", headRefOid: head }));
  const logs = [];
  processQueue(entries, { checker: { check: () => "conflict", close: () => {} }, log: (m) => logs.push(m) });
  assert.deepEqual(writes, []);
  assert.equal(logs.filter((m) => /changed/.test(m)).length, 2);
});

test("the first repository rotates between runs while each queue remains front first", (t) => {
  const base = "a".repeat(40), head = "b".repeat(40);
  const entries = ["o/a", "o/b"].flatMap((repo) => [1, 2, 3].map((n) => entry({ repo, baseOid: base }, { id: `${repo}-${n}`, number: n, mergeable: "UNKNOWN", headRefOid: head })));
  const writes = recordMutations(t, (q) => q.includes("isInMergeQueue")
    ? { node: { state: "OPEN", isInMergeQueue: true, headRefOid: head, baseRefName: "main", baseRef: { target: { oid: base } } } }
    : { node: { comments: { nodes: [] } } });
  const checker = () => ({ check: () => "conflict", close: () => {} });
  const a = ["o/a-1", "o/a-2", "o/a-3"], b = ["o/b-1", "o/b-2", "o/b-3"];
  processQueue(entries, { now: 0, checker: checker(), log: () => {} });
  processQueue(entries, { now: 600_000, checker: checker(), log: () => {} });
  assert.deepEqual(writes.filter(([op]) => op === "dequeuePullRequest").map(([, v]) => v.id), [...a, ...b, ...b, ...a]);
});

test("the PR pass leaves queued REBASE entries alone and repairs queued MERGE branches", (t) => {
  const writes = recordMutations(t, () => assert.fail("unexpected read"));
  const rebase = { ...behindWithoutQueue, isInMergeQueue: true, mergeQueue: { configuration: { mergeMethod: "REBASE" } } };
  const merge = { ...behindWithoutQueue, id: "merge", isInMergeQueue: true, mergeQueue: { configuration: { mergeMethod: "MERGE" } } };
  processPrs([rebase, merge], new Set(), { log: () => {} });
  assert.deepEqual(writes, [["updatePullRequestBranch", { id: "merge" }]]);
});

test("ghArgs sends a number as a typed -F value and a string as -f (an Int! PR number failed as a string and crashed every pass)", () => {
  const args = ghArgs("q", { n: 491, id: "PR_1", b: "@body" });
  assert.ok(args.join(" ").includes("-F n=491"));
  assert.ok(args.join(" ").includes("-f id=PR_1"));
  assert.ok(args.join(" ").includes("-f b=@body"));
});

import { QUOTA_OUT, TRANSIENT } from "./rearm-merges.mjs";

test("an exhausted quota is told apart from a transient failure", () => {
  assert.match("gh: API rate limit exceeded for user ID 1. (HTTP 403)", QUOTA_OUT);
  assert.doesNotMatch("You have exceeded a secondary rate limit", QUOTA_OUT);
  assert.match("You have exceeded a secondary rate limit", TRANSIENT);
  // gh printed a truncated GitHub response (run 46198412444, 2026-11-28): the same query on the next try answers.
  assert.match("unexpected end of JSON input", TRANSIENT);
});

const behindWithoutQueue = { ...racing, id: "P9", number: 9, mergeStateStatus: "BEHIND", mergeQueue: null, autoMergeRequest: { mergeMethod: "SQUASH", commitHeadline: "T (#9)" } };

test("a branch already up to date with its base is not a failure: the PR is still re-armed", () => {
  for (const path of ["queue", "prs"]) {
    const enabled = [];
    setTransport((q) => {
      if (/updatePullRequestBranch/.test(q)) throw Object.assign(new Error("x"), { stderr: "gh: There are no new commits on the base branch." });
      if (/enablePullRequestAutoMerge/.test(q)) { enabled.push(q); return {}; }
      if (/comments\(/.test(q)) return { node: { comments: { nodes: [] } } };
      return { node: { state: "OPEN", autoMergeRequest: { commitHeadline: null } } };
    });
    try {
      const r = path === "queue"
        ? processQueue([entry({ state: "UNMERGEABLE" })], { now: T0, log: () => {} })
        : processPrs([behindWithoutQueue], new Set(), { log: () => {} });
      assert.equal(r.failed, 0, path);
    } finally {
      setTransport(null);
    }
  }
});

test("a GitHub transient failure on one PR warns and is not counted as a failure: the next tick retries it", () => {
  for (const path of ["queue", "prs"]) {
    const lines = [];
    setTransport((q) => {
      if (/updatePullRequestBranch/.test(q)) throw Object.assign(new Error("x"), { stderr: "gh: Something went wrong while executing your query on 2026-11-25T16:20:05Z." });
      if (/comments\(/.test(q)) return { node: { comments: { nodes: [] } } };
      return { node: { state: "OPEN", autoMergeRequest: null } };
    });
    const log = console.log;
    console.log = (l) => lines.push(l);
    try {
      const r = path === "queue"
        ? processQueue([entry({ state: "UNMERGEABLE" })], { now: T0, log: (l) => lines.push(l) })
        : processPrs([behindWithoutQueue], new Set(), { log: (l) => lines.push(l) });
      assert.equal(r.failed, 0, path);
      assert.ok(lines.some((l) => l.startsWith("::warning title=infra::")), path);
    } finally {
      console.log = log;
      setTransport(null);
    }
  }
});

test("a workflow-scope refusal comments once, is skipped not failed, and a genuine error still fails", () => {
  const refusal = "gh: Pull request refusing to allow a Personal Access Token to create or update workflow .github/workflows/ci.yml without workflow scope";
  const app = "gh: refusing to allow a GitHub App to create or update workflow `.github/workflows/ci.yml` without `workflows` permission";
  for (const [msg, failed] of [[refusal, 0], [app, 0], ["boom", 1]]) {
    for (const path of ["queue", "prs"]) {
      const added = [];
      let prior = [];
      setTransport((q, v) => {
        if (/updatePullRequestBranch/.test(q)) throw Object.assign(new Error("x"), { stderr: msg });
        if (/comments\(/.test(q)) return { node: { comments: { nodes: prior } } };
        if (/addComment/.test(q)) { added.push(v.b); return {}; }
        return { node: { state: "OPEN", autoMergeRequest: { commitHeadline: null } } };
      });
      const run = () => path === "queue"
        ? processQueue([entry({ state: "UNMERGEABLE" })], { now: T0, log: () => {} })
        : processPrs([behindWithoutQueue], new Set(), { log: () => {} });
      try {
        const r = run();
        assert.equal(r.failed, failed, `${path} ${msg}`);
        assert.equal(r.skipped.length, failed ? 0 : 1, path);
        assert.equal(added.length, failed ? 0 : 1);
        if (!failed) {
          assert.match(added[0], /workflow/);
          prior = [{ body: added[0], author: { login: "ouro-merge-keeper" } }];
          run();
          assert.equal(added.length, 1);
        }
      } finally {
        setTransport(null);
      }
    }
  }
});

test("needsChecksRestart detects BLOCKED non-draft PRs with 0 check runs past the grace window (ouro-ui#5599)", () => {
  const now = Date.parse("2026-12-07T22:50:00Z");
  const old = "2026-12-07T20:10:55Z";
  const fresh = new Date(now - NO_CHECKS_GRACE_MS + 10_000).toISOString();
  const base = {
    isDraft: false,
    mergeable: "MERGEABLE",
    mergeStateStatus: "BLOCKED",
    reviewDecision: null,
    commits: { nodes: [{ commit: { oid: "2362085450", committedDate: old, statusCheckRollup: null } }] },
  };
  assert.equal(needsChecksRestart(base, now), true);
  assert.equal(
    needsChecksRestart({ ...base, commits: { nodes: [{ commit: { oid: "2362085450", committedDate: old, statusCheckRollup: { state: "PENDING", contexts: { totalCount: 0 } } } }] } }, now),
    true,
  );
  // Fresh commits, commits with checks, drafts, conflicts, review holds, or non-BLOCKED PRs are left alone.
  assert.equal(needsChecksRestart({ ...base, commits: { nodes: [{ commit: { oid: "2362085450", committedDate: fresh, statusCheckRollup: null } }] } }, now), false);
  assert.equal(
    needsChecksRestart({ ...base, commits: { nodes: [{ commit: { oid: "2362085450", committedDate: old, statusCheckRollup: { state: "PENDING", contexts: { totalCount: 1 } } } }] } }, now),
    false,
  );
  assert.equal(needsChecksRestart({ ...base, isDraft: true }, now), false);
  assert.equal(needsChecksRestart({ ...base, mergeable: "CONFLICTING" }, now), false);
  assert.equal(needsChecksRestart({ ...base, mergeStateStatus: "CLEAN" }, now), false);
  assert.equal(needsChecksRestart({ ...base, reviewDecision: "REVIEW_REQUIRED" }, now), false);
});

test("processPrs closes, reopens, comments once, and restores auto-merge on a BLOCKED PR with 0 check runs", () => {
  const now = Date.parse("2026-12-07T22:50:00Z");
  const pr = {
    id: "PR_5436",
    number: 5436,
    title: "ConversationList: lines",
    body: "Body\n\nCo-authored-by: Copilot <x>",
    isDraft: false,
    mergeable: "MERGEABLE",
    mergeStateStatus: "BLOCKED",
    reviewDecision: null,
    repository: { nameWithOwner: "ourostack/ouro-ui" },
    autoMergeRequest: { mergeMethod: "SQUASH", commitHeadline: "ConversationList: lines (#5436)" },
    commits: { nodes: [{ commit: { oid: "2362085450", committedDate: "2026-12-07T20:10:55Z", statusCheckRollup: null } }] },
  };
  const calls = [];
  let priorComments = [];
  setTransport((q, v) => {
    const op = q.match(/closePullRequest|reopenPullRequest|enablePullRequestAutoMerge|addComment|comments\(/)?.[0];
    calls.push([op, v]);
    if (op === "comments(") return { node: { comments: { nodes: priorComments } } };
    return {};
  });
  try {
    const first = processPrs([pr], new Set(), { now, log: () => {} });
    assert.equal(first.acted, 1);
    assert.equal(first.failed, 0);
    assert.deepEqual(
      calls.map((c) => c[0]),
      ["comments(", "closePullRequest", "reopenPullRequest", "addComment", "enablePullRequestAutoMerge"],
    );
    assert.ok(calls[3][1].b.includes(RESTART_MARKER("2362085450")));
    assert.equal(calls[4][1].h, "ConversationList: lines (#5436)");
    assert.equal(calls[4][1].b, "Body");

    // Second tick on the same head SHA sees the marker and does not close/reopen again.
    priorComments = [{ body: calls[3][1].b }];
    calls.length = 0;
    const second = processPrs([pr], new Set(), { now, log: () => {} });
    assert.equal(second.acted, 0);
    assert.deepEqual(calls.map((c) => c[0]), ["comments("]);

    // An evicted PR (autoMergeRequest: null) is reopened and commented without enabling auto-merge.
    priorComments = [];
    calls.length = 0;
    const evicted = processPrs([{ ...pr, autoMergeRequest: null }], new Set(), { now, log: () => {} });
    assert.equal(evicted.acted, 1);
    assert.deepEqual(calls.map((c) => c[0]), ["comments(", "closePullRequest", "reopenPullRequest", "addComment"]);
  } finally {
    setTransport(null);
  }
});

test("processQueue leaves an unmergeable REBASE entry alone", () => {
  const calls = [];
  setTransport((q, v) => {
    const op = q.match(/dequeuePullRequest|updatePullRequestBranch|closePullRequest|reopenPullRequest|enablePullRequestAutoMerge|commits\(last:1\)/)?.[0];
    calls.push([op, v.id]);
    if (op === "commits(last:1)") {
      return { node: { commits: { nodes: [{ commit: { oid: "newsha1234", statusCheckRollup: null } }] } } };
    }
    return {};
  });
  try {
    const r = processQueue([entry({ state: "UNMERGEABLE", queueMethod: "REBASE" }, { id: "P8", number: 8, commits: { nodes: [{ commit: { oid: "oldsha0000" } }] } })], {
      now: T0,
      checkAttempts: 2,
      checkWaitMs: 0,
      sleep: () => {},
      log: () => {},
    });
    assert.equal(r.dequeued, 0);
    assert.equal(r.failed, 0);
    assert.deepEqual(
      calls.map((c) => c[0]),
      [],
    );
  } finally {
    setTransport(null);
  }
});

test("readableData keeps what a token can read when the rest is FORBIDDEN, and nothing else", () => {
  const logs = [];
  const forbidden = { type: "FORBIDDEN", path: ["search", "nodes", 3, "commits"], message: "Resource not accessible by personal access token" };
  const data = { search: { nodes: [{ number: 1 }, null] } };
  assert.deepEqual(readableData(JSON.stringify({ data, errors: [forbidden] }), (m) => logs.push(m)), data);
  assert.match(logs[0], /search\.nodes\.3/);
  assert.equal(readableData(JSON.stringify({ data, errors: [forbidden, { type: "NOT_FOUND", path: ["x"] }] }), () => {}), null);
  assert.deepEqual(readableData(JSON.stringify({ data, errors: [{ message: forbidden.message, path: ["search"] }] }), () => {}), data);
  assert.equal(readableData(JSON.stringify({ data: null, errors: [forbidden] }), () => {}), null);
  assert.equal(readableData(JSON.stringify({ data }), () => {}), null);
  assert.equal(readableData("gh: Resource not accessible by personal access token", () => {}), null);
});

// What execFileSync throws: its message repeats the whole command, commit body included.
const ghFailed = (stderr) => Object.assign(new Error(`Command failed: gh api graphql -f b=Retry on 502 Bad Gateway and API rate limit exceeded\n${stderr}`), { stderr });

test("a refusal isn't retried because the commit body quotes a failure", () => {
  for (const [stderr, tries] of [["gh: Pull request is in clean status", 1], ["", 1], ["gh: HTTP 502", 3]]) {
    let calls = 0;
    assert.throws(() => withRetry(() => { calls++; throw ghFailed(stderr); }, { delays: [1, 1], sleep: () => {}, log: () => {} }));
    assert.equal(calls, tries, stderr);
  }
});

test("a dropped answer that never reached gh's own error text is still retried", () => {
  for (const err of [new SyntaxError("Unexpected end of JSON input"), Object.assign(new Error("spawnSync gh ETIMEDOUT"), { code: "ETIMEDOUT", stderr: "" })]) {
    let calls = 0;
    assert.equal(withRetry(() => { if (++calls < 2) throw err; return "ok"; }, { delays: [1], sleep: () => {}, log: () => {} }), "ok");
  }
});

test("the run fails on a real error whose command quotes a failure, and only warns about GitHub's own", () => {
  const lines = [];
  assert.throws(() => main(() => { throw ghFailed("gh: Bad credentials"); }, (l) => lines.push(l)));
  assert.deepEqual(lines, []);
  main(() => { throw ghFailed("gh: HTTP 502"); }, (l) => lines.push(l));
  main(() => { throw ghFailed("gh: API rate limit exceeded"); }, (l) => lines.push(l));
  assert.match(lines[0], /^::warning title=infra::.*gh: HTTP 502/);
  assert.match(lines[1], /rate limit is exhausted/);
});

// A queue, front first, as GitHub answers: one [number, {job: conclusion}] a group, each built on the one before it, the first on main.
const commit = (oid, jobs, startedAt = "2026-12-28T14:00:00Z") => ({ oid, statusCheckRollup: { contexts: { totalCount: Object.keys(jobs).length, nodes: Object.entries(jobs).map(([name, conclusion]) => ({
  name, conclusion, startedAt, detailsUrl: `https://example.test/${oid}`, checkSuite: { workflowRun: { workflow: { name: "rust" } } },
})) } } });
const queueOf = (main, ...groups) => ({
  defaultBranchRef: { target: commit("main", main) },
  mergeQueue: { entries: { nodes: groups.map(([number, jobs], i) => ({
    baseCommit: { oid: i ? `h${groups[i - 1][0]}` : "main" },
    headCommit: commit(`h${number}`, jobs),
    pullRequest: { id: `P${number}`, number, url: `https://github.com/ourostack/ouroboros/pull/${number}` },
  })) } },
});
const pass = { sim: "SUCCESS" }, fail = { sim: "FAILURE" }, going = { sim: null }, skipped = { sim: "SKIPPED" };
const sameTest = () => new Set(["a_test"]);
const failsItsOwnTests = (repository, counts, removed, what = sameTest) => judgeQueue(repository, counts, what, removed);
const culprit = (...groups) => failsItsOwnTests(queueOf(...groups), /^sim$/)?.pullRequest.number ?? null;

test("a queued PR fails its own tests when the job passed just before it and fails in two builds on top (#954)", () => {
  assert.equal(culprit(skipped, [1, pass], [2, fail], [3, fail], [4, fail]), 2);
  assert.equal(culprit(pass, [2, fail], [3, fail], [4, fail]), 2, "built straight on main, which passed");
  assert.equal(culprit(pass, [2, fail], [3, going], [4, fail], [5, fail]), 2, "a build on top still going doesn't clear it");
  assert.equal(culprit(pass, [2, fail], [3, skipped], [4, fail], [5, fail]), 2, "#4315 was green on top only because it ran no tests");
});

test("a failure that may not be the PR's own keeps it in the queue (#954)", () => {
  assert.equal(culprit(pass, [2, fail], [3, fail]), null, "one repeat can be chance");
  assert.equal(culprit(pass, [2, fail], [3, fail], [4, pass], [5, fail]), null, "it passed with the change in it");
  assert.equal(culprit(pass, [1, going], [2, fail], [3, fail], [4, fail]), null, "the build ahead hasn't said yet");
  assert.equal(culprit(pass, [1, { sim: "CANCELLED" }], [2, fail], [3, fail], [4, fail]), null, "the build ahead was cancelled");
  assert.equal(culprit(pass, [1, skipped], [2, fail], [3, fail], [4, fail]), null, "the build ahead skipped it, and may be what broke it");
  assert.equal(culprit(fail, [2, fail], [3, fail], [4, fail]), null, "main fails it too");
  assert.equal(culprit({}, [2, fail], [3, fail], [4, fail]), null, "main never ran it");
  assert.equal(culprit({ gate: "SUCCESS" }, ...[2, 3, 4].map((n) => [n, { gate: "FAILURE" }])), null, "a job that isn't listed");
});

test("builds on top that fail the same job on something else don't blame the PR (#954)", () => {
  // #4503 lost its place for a taken port: #4504 failed on another test, and #4518 on the compile error #4511 had brought.
  const judge = (...on) => {
    const said = new Map([2, 3, 4, 5].map((n, i) => [`https://example.test/h${n}`, new Set([on[i]].flat().filter(Boolean))]));
    return failsItsOwnTests(queueOf(pass, [2, fail], [3, fail], [4, fail], [5, fail]), /^sim$/, undefined, (job) => said.get(job.detailsUrl));
  };
  assert.equal(judge("port", "side", "compile", "compile"), null);
  assert.equal(judge("port", "port", "compile", "compile"), null, "one repeat can be chance");
  assert.equal(judge([], [], [], []), null, "logs that say nothing blame nobody");
  const found = judge("port", "side", ["port", "compile"], "port");
  assert.deepEqual([found.pullRequest.number, found.what, found.again], [2, "port", [4, 5]]);
});

test("a log says which tests failed and which files didn't compile (#954)", () => {
  const log = (...lines) => lines.map((l) => `2026-12-29T01:14:55.1234567Z ${l}`).join("\r\n");
  assert.deepEqual([...whatFailed(log(
    "bundle sync: git: error: Your local changes to the following files would be overwritten by merge:",
    "test error::tests::codes_follow_the_protocol ... ok",
    "test media_actuator::a_probe_says_so ... FAILED",
    "error: test failed, to rerun pass `-p sense-voice --test sense-voice`",
    "##[error]Process completed with exit code 101.",
  ))], ["media_actuator::a_probe_says_so"]);
  const compile = (slash) => [...whatFailed(log(
    "\u001b[1m\u001b[91merror[E0061]\u001b[0m\u001b[1m: this function takes 9 arguments but 8 arguments were supplied\u001b[0m",
    `   \u001b[1m\u001b[94m--> \u001b[0mcrates${slash}ouro-daemon${slash}src${slash}inner.rs:861:13`,
  ))];
  assert.deepEqual(compile("/"), ["error[E0061] in crates/ouro-daemon/src/inner.rs"]);
  assert.deepEqual(compile("\\"), compile("/"), "Windows writes the same path");
  assert.deepEqual([...whatFailed(log("\u001b[31m FAIL \u001b[39m src/__tests__/a.test.ts > daemon > uses the runner"))], ["src/__tests__/a.test.ts > daemon > uses the runner"]);
  assert.deepEqual([...whatFailed(log('    "failed": 2,', '    "failed_ids": [', '      "AC",', '      "AD"', "    ]", "  },", '  "passed": false'))], ["scenario AC", "scenario AD"]);
  assert.deepEqual([...whatFailed(log("src/a.ts(3,5): error TS2322: Type 'string' is not assignable to type 'number'."))], ["error TS2322 in src/a.ts"]);
  assert.deepEqual([...whatFailed(log("/w/src/a.ts", "  1:2  warning  Unused  no-unused", "  12:3  error  Unexpected any. Specify a type  @typescript-eslint/no-explicit-any", "", "\u2716 2 problems (1 error, 1 warning)"))], ["@typescript-eslint/no-explicit-any in /w/src/a.ts"]);
});

test("text from a log can't write Markdown into the comment (#954)", () => {
  const said = whyItLeft({ pullRequest: {}, again: [3, 4], what: "x` @someone ![i](https://example.test/a.png)\u0007" });
  assert.match(said, /on `x' @someone !\[i\]\(https:\/\/example\.test\/a\.png\) `\. The job/);
});

test("a job that starts failing for everybody takes out one PR, not one after another (#954)", () => {
  const mark = { body: whyItLeft({ pullRequest: {}, again: [], what: "" }), createdAt: "2026-12-28T14:10:00Z" };
  const pr = (updatedAt, ...nodes) => ({ updatedAt, timelineItems: { nodes } });
  // The removed PR is on the second page, behind busier ones.
  const pages = { first: [pr("2026-12-28T15:30:00Z")], second: [pr("2026-12-28T14:10:00Z", mark)], third: [pr("2026-12-28T13:00:00Z")] };
  const next = { first: "second", second: "third", third: "none" };
  const read = [];
  const gql = (query, vars) => {
    assert.ok(!("after" in vars) || vars.after, "gh sends a null cursor as text");
    const { after } = vars;
    read.push(after ?? "first");
    return { repository: { pullRequests: { nodes: pages[after ?? "first"], pageInfo: { hasNextPage: true, endCursor: next[after ?? "first"] } } } };
  };
  const judge = (passedAt) => failsItsOwnTests({ ...queueOf(pass, [3, fail], [4, fail], [5, fail]), defaultBranchRef: { target: commit("main", pass, passedAt) } }, /^sim$/, removals(gql, "o", "r"));
  assert.equal(judge("2026-12-28T14:00:00Z"), null);
  assert.equal(judge("2026-12-28T14:20:00Z")?.pullRequest.number, 3, "a pass since then shows the job works again");
  assert.deepEqual(read, ["first", "second", "third", "first", "second"], "it stops at PRs last updated before the pass");

  read.length = 0;
  const removed = removals(gql, "o", "r");
  assert.deepEqual(["14:05", "14:00", "14:08", "14:20"].map((at) => removed(`2026-12-28T${at}:00Z`)), [true, true, true, false]);
  assert.deepEqual(read, ["first", "second", "third"], "many failing jobs read the comments once");
});

test("main's push run doesn't hide what the queue build of the same commit said (#954)", () => {
  const judge = (conclusion) => {
    const repository = queueOf(pass, [2, fail], [3, fail], [4, fail]);
    const { nodes } = repository.defaultBranchRef.target.statusCheckRollup.contexts;
    nodes.push({ ...nodes[0], conclusion, startedAt: "2026-12-28T15:00:00Z" });
    return failsItsOwnTests(repository, /^sim$/)?.pullRequest.number ?? null;
  };
  assert.equal(judge(null), 2, "still going");
  assert.equal(judge("SKIPPED"), 2);
  assert.equal(judge("FAILURE"), null, "a newer failure on main counts");
});

test("a rerun counts over the run it replaces, even before it starts (#954)", () => {
  const repository = queueOf(pass, [2, fail], [3, fail], [4, fail]);
  const { nodes } = repository.mergeQueue.entries.nodes[0].headCommit.statusCheckRollup.contexts;
  nodes.unshift({ ...nodes[0], conclusion: null, startedAt: null });
  assert.equal(failsItsOwnTests(repository, /^sim$/), null);
});

test("it takes out one PR a queue and says why; a dry run only says so (#954)", () => {
  let left = true, late = false, answer = () => ({});
  // Main's pass is on its second page of checks.
  const main = commit("main", pass).statusCheckRollup.contexts;
  const writes = [];
  const gql = (query, vars) => {
    if (query.includes("{isInMergeQueue}")) return { node: { isInMergeQueue: !left } };
    if (query.includes("timelineItems")) return { repository: { pullRequests: { nodes: [], pageInfo: { hasNextPage: false } } } };
    if (query.includes("object(oid")) return { repository: { object: { statusCheckRollup: { contexts: { nodes: main.nodes, pageInfo: { hasNextPage: false } } } } } };
    if (!query.startsWith("mutation")) {
      const repository = queueOf({}, [2, fail], [3, fail], [4, fail]);
      repository.defaultBranchRef.target.statusCheckRollup.contexts.pageInfo = { hasNextPage: true, endCursor: "100" };
      return { repository };
    }
    writes.push([/\{(\w+)\(input/.exec(query)[1], vars]);
    return answer(query);
  };
  const logs = [];
  const queues = { "ourostack/ouroboros": /^sim$/ };
  const readLog = () => "test a_test ... FAILED";
  assert.equal(removeOwnFailures(gql, { log: (m) => logs.push(m), readLog: () => { throw new Error("HTTP 403"); }, queues }), 0, "a log it can't read blames nobody");
  assert.match(logs.splice(0).join("\n"), /::warning[^\n]*HTTP 403[^]*no queued PR/);
  assert.equal(removeOwnFailures(gql, { dryRun: true, log: (m) => logs.push(m), readLog, queues }), 0);
  assert.deepEqual(writes, []);
  assert.match(logs[0], /^would dequeue ourostack\/ouroboros#2: sim fails .* #3, #4$/);

  const run = () => removeOwnFailures(gql, { log: () => {}, readLog, queues, sleep: () => { if (late) left = true; } });
  assert.equal(run(), 1);
  assert.deepEqual(writes.map(([op, v]) => [op, v.id]), [["addComment", "P2"], ["dequeuePullRequest", "P2"]]);
  assert.match(writes[0][1].b, /\[`sim`\]\(https:\/\/example\.test\/h2\).*#3, #4[^]*gh ouro-pr merge https:\/\/github\.com\/ourostack\/ouroboros\/pull\/2/);

  answer = (query) => { if (query.includes("dequeue")) throw new Error("HTTP 502"); return {}; };
  assert.equal(run(), 1, "it left although GitHub answered with an error, so it still gets its comment");
  answer = (query) => { if (query.includes("addComment")) throw new Error("HTTP 502"); return {}; };
  writes.length = 0;
  assert.throws(run, /HTTP 502/);
  assert.deepEqual(writes.map(([op]) => op), ["addComment"], "it stays in the queue when nothing could say why it left (ouro-ui#7606)");
  left = false;
  answer = (query) => (query.includes("addComment") ? { addComment: { commentEdge: { node: { id: "C9" } } } } : {});
  writes.length = 0;
  assert.throws(run, /left ourostack\/ouroboros#2 in the queue/);
  assert.deepEqual(writes.map(([op, v]) => [op, v.id]), [["addComment", "P2"], ["dequeuePullRequest", "P2"], ["deleteIssueComment", "C9"]], "no comment says it left when it didn't");
  late = true;
  assert.equal(run(), 1, "GitHub may take a moment to show that it left");
});
