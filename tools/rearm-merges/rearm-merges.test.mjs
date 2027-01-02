import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mock, test } from "node:test";
import { recordText } from "../queue-flakes/queue-flakes.mjs";
import { baseConflictChecker, checkBaseConflict, replayConflict } from "./base-conflicts.mjs";
import { queueClashes } from "./queue-clashes.mjs";
import { addsTest, blamedByAMac, failsItsOwnTests as judgeQueue, jobLogPath, removals, removeOwnFailures, saysChance, whatFailed, whyItLeft } from "./own-tests.mjs";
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
  bothLooks,
  dueNow,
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
  RETRY_DELAYS_MS,
} from "./rearm-merges.mjs";

// GitHub would show a made-up pull request's "::error" as a real one.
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

test("a labelled Dependabot PR taken out for its own code waits for a new commit (#1237)", () => {
  const at = (committedDate) => ({ ...green, mergeStateStatus: "CLEAN", commits: { nodes: [{ commit: { ...green.commits.nodes[0].commit, committedDate } }] }, comments: { nodes: [keeperSaid("<!-- ourostack:rearm-merges:own-tests -->", "2026-12-31T03:00:00Z")] } });
  assert.equal(readyWithoutAutoMerge(at("2026-12-30T03:00:00Z")), false);
  assert.equal(readyWithoutAutoMerge(at("2026-12-31T04:00:00Z")), true);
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

const actions = (oid, ...statuses) => ({ node: { commits: { nodes: [{ commit: { oid, checkSuites: { nodes: statuses.map((status) => ({ status })) } } }] } } });

test("merges a passed Ouro Current update that never got auto-merge, and none that is red, running, held or turned off", () => {
  const merged = [];
  setTransport((query, vars) => {
    if (query.includes("appId:15368")) return actions(vars.id === "another push" ? "newer" : `sha-${vars.id}`, "COMPLETED", vars.id === "next job" ? "IN_PROGRESS" : "COMPLETED");
    if (query.includes("mergePullRequest")) merged.push([vars.id, vars.o]);
    return {};
  });
  const says = "Your checks decide: Ouro Current merges this pull request when they pass, including the ones this repository doesn't require.";
  const before = "Your checks decide: this pull request merges itself when they pass.";
  const pr = (id, { state = "SUCCESS", body = says, login = "ouro-current", move, committedDate } = {}) => ({
    id, number: 1, title: "Update to Ouro UI", body, mergeStateStatus: "CLEAN", repository: { nameWithOwner: "o/r" }, author: { login },
    lastMove: { nodes: move ? [{ __typename: move }] : [] }, commits: { nodes: [{ commit: { oid: `sha-${id}`, committedDate, statusCheckRollup: { state } } }] },
  });
  try {
    processPrs([
      pr("passed"), pr("older", { body: before }), pr("next job"), pr("another push"), pr("just pushed", { committedDate: new Date().toISOString() }), pr("red", { state: "FAILURE" }), pr("running", { state: "PENDING" }), pr("no checks", { state: undefined }), pr("person", { login: "someone" }),
      pr("held", { body: "Somebody turned auto-merge off, so this pull request waits until somebody turns it back on or merges it." }),
      pr("turned off", { move: "AutoMergeDisabledEvent" }),
    ].map((one) => one.id === "no checks" ? { ...one, commits: { nodes: [{ commit: { oid: "x", statusCheckRollup: null } }] } } : one), new Set());
    assert.deepEqual(merged, [["passed", "sha-passed"], ["older", "sha-older"]]);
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

test("a page too heavy for GitHub is asked for in halves, and no pull request is lost or read twice", (t) => {
  t.after(() => setTransport(null));
  const all = Array.from({ length: 60 }, (_, i) => ({ number: i + 1 }));
  const asked = [];
  const answersUpTo = (most, why = "gh: HTTP 502") => (_query, { first, after = "0" }, delays) => {
    asked.push([Number(after), first, delays.length]);
    if (first > most(Number(after))) throw new Error(why);
    const end = Number(after) + first;
    return { search: { pageInfo: { hasNextPage: end < all.length, endCursor: String(end) }, nodes: all.slice(Number(after), end) } };
  };
  setTransport(answersUpTo((from) => (from === 0 ? 50 : 12)));
  assert.deepEqual(openPrs().map((pr) => pr.number), all.map((pr) => pr.number));
  assert.deepEqual(asked, [[0, 50, 1], [50, 50, 1], [50, 25, 1], [50, 12, RETRY_DELAYS_MS.length]], "one more try before a smaller page, all of them at the smallest");
  setTransport(answersUpTo(() => 0));
  assert.throws(() => openPrs(), /HTTP 502/, "GitHub is down, whatever the size");
  for (const [why, tries] of [["Field 'x' doesn't exist", [1]], ["You have exceeded a secondary rate limit", [1, RETRY_DELAYS_MS.length]]]) {
    asked.length = 0;
    setTransport(answersUpTo(() => 0, why));
    assert.throws(() => openPrs(), new RegExp(why));
    assert.deepEqual(asked, tries.map((delays) => [0, 50, delays]), `a smaller page doesn't help: ${why}`);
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

import { isOnItsWayOut, stuckReason, failedChecks, processQueue, queueEntries } from "./rearm-merges.mjs";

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
  const reportedRedMain = { closingIssuesReferences: { nodes: [{ title: "Main red: one suspect of several", labels: { nodes: [] } }] } };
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
  assert.deepEqual(updated(pr(1), pr(2), pr(3, reportedRedMain)), ["P3"], "a fix for an unlabelled Main red issue goes first");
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
    const has = { "P1-0": 0 };
    setTransport((q, { id, b, head }) => {
      if (q.includes("behindBy")) return { node: { baseRef: { target: { history: { totalCount: base } }, compare: { behindBy: base - has[head] } } } };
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
      if (branch.has < base && comments.length && minute - comments.at(-1).at >= answerMinutes && comments.at(-1).at >= branch.at) {
        branch = { has: base, at: minute };
        has[`P1-${minute}`] = base;
      }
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
  const seen = { comments: [], updates: [], armings: [], reopened: [], reads: 0, waited: 0, versions, heads: {}, moved: 0, behindBy: 1, down: null, now: Date.parse("2026-12-29T18:00:00Z") };
  setTransport((q, vars, delays) => {
    const { id, b } = vars;
    const wait = () => (seen.waited += delays.reduce((sum, ms) => sum + ms, 0));
    if (seen.down?.(q, id)) {
      seen.reads++;
      wait();
      throw Object.assign(new Error("down"), { stderr: seen.refusal ?? "HTTP 502: Bad Gateway" });
    }
    const answer = seen.versions(q);
    if (answer) return answer;
    if (seen.gone && [seen.gone].flat().includes(vars.head)) {
      wait();
      throw new Error("gh: Something went wrong while executing your query. Please include `ABCD` when reporting this issue.");
    }
    if (q.includes("behindBy")) {
      const behind = seen.behindBy === null ? null : seen.heads[vars.head] + seen.moved;
      return { node: { baseRef: { target: { history: { totalCount: 9 + seen.moved } }, compare: Number.isFinite(behind) ? { behindBy: behind } : null } } };
    }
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
  // Its owner updates a branch by changing behindBy, which gives it a new head.
  let updated;
  const headed = (pr) => {
    const { commit } = pr.commits.nodes[0];
    updated = seen.behindBy ?? updated ?? 1;
    const oid = commit.oid === `head${pr.number}` ? `${commit.oid}-${updated}` : commit.oid;
    if (!(oid in seen.heads)) seen.heads[oid] = updated;
    return { ...pr, commits: { nodes: [{ commit: { ...commit, oid } }] } };
  };
  seen.pr = (number, over = {}) => headed({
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
  lane.behindBy = 1;
  const unplaced = lane.pr(1);
  lane.behindBy = null;
  lane.tick(unplaced);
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
  lane.down = (q) => /behindBy|comments\(|viewer/.test(q);
  assert.equal(lane.tick(...all()).failed, 0, "an outage isn't the PRs' failure");
  assert.equal(lane.reads, 2, "and is checked and waited out once, not for each PR");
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
    "a failed update": [{}, (lane) => { lane.down = (q, id) => q.includes("updatePullRequestBranch") && id === "P1"; }],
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

// P1's owner has updated it once and it fell behind again, so it has 30 minutes.
function promised(t, options) {
  const lane = ownerLane(t, options);
  lane.behindBy = 2;
  lane.tick(lane.pr(1));
  lane.behindBy = 1;
  lane.tick(lane.pr(1));
  assert.match(lane.comments.at(-1).body, /keeps its turn for 30 minutes/);
  return lane;
}
const withCredit = (body = `Why\n\n${CREDIT}`) => ({ autoMergeRequest: { mergeMethod: "SQUASH", commitHeadline: "T", commitBody: body } });
const failedCheck = { commits: { nodes: [{ commit: { oid: "head1", committedDate: "2026-12-29T17:00:00Z", statusCheckRollup: { state: "FAILURE", contexts: { totalCount: 1 } } } }] } };

test("one too big for GitHub to list gets no turn while its message is bad, and is told once (#1130)", (t) => {
  for (const refused of [["P1"], []]) {
    const lane = ownerLane(t, { refused });
    const files = { totalCount: 300, nodes: [{ path: "a" }] };
    for (const mergeStateStatus of ["BEHIND", "BLOCKED", "UNKNOWN", "BEHIND"]) {
      lane.tick(lane.pr(1, { mergeStateStatus, files, ...withCredit() }), lane.pr(2));
      lane.now += 10 * 60_000;
    }
    assert.deepEqual(lane.updates, ["P2", "P2", "P2", "P2"]);
    assert.equal(lane.comments.length, 1);
    assert.match(lane.comments[0].body, /at most 300 of its files.*gh ouro-pr merge/);
    lane.updates.length = 0;
    lane.tick(lane.pr(1, { files }), lane.pr(2));
    assert.deepEqual(lane.updates, refused.length ? ["P2"] : ["P1"], "with a clean message it takes its turn like any other");
  }
});

test("a promised turn outlasts not knowing which checks are required, and a required failure ends it (#1130)", (t) => {
  const lane = promised(t);
  const required = (isRequired) => (q) => q.includes("isRequired") ? { node: { commits: { nodes: [{ commit: { statusCheckRollup: { state: "FAILURE", contexts: { pageInfo: {}, nodes: [{ __typename: "CheckRun", name: "c", status: "COMPLETED", conclusion: "FAILURE", isRequired }] } } } }] } } } : undefined;
  lane.down = (q) => q.includes("isRequired");
  lane.tick(lane.pr(1, failedCheck), lane.pr(2));
  assert.deepEqual(lane.updates.splice(0), [], "unread, so it may be an optional one");
  lane.tick(lane.pr(1, { ...failedCheck, reviewDecision: "CHANGES_REQUESTED" }), lane.pr(2));
  assert.deepEqual(lane.updates.splice(0), ["P2"], "a review ends it all the same");
  lane.down = null;
  lane.versions = required(false);
  lane.tick(lane.pr(1, failedCheck), lane.pr(2));
  assert.deepEqual(lane.updates.splice(0), [], "read, and optional");
  lane.versions = required(true);
  lane.tick(lane.pr(1, failedCheck), lane.pr(2));
  assert.deepEqual(lane.updates.splice(0), ["P2"], "read, and required");
  lane.down = (q) => q.includes("isRequired");
  lane.now += 31 * 60_000;
  lane.tick(lane.pr(1, failedCheck), lane.pr(2));
  assert.deepEqual(lane.updates.splice(0), ["P2"], "it ends when it said it would");
  lane.comments = [];
  lane.tick(lane.pr(1, failedCheck), lane.pr(2));
  lane.tick(lane.pr(1, failedCheck), lane.pr(2));
  assert.deepEqual(lane.updates, ["P2", "P2"], "one that was promised nothing holds nobody up");
});

test("the keeper turning auto-merge on again is no reason to repeat a notice (#1130)", (t) => {
  const lane = ownerLane(t);
  const armed = (...logins) => ({ mergeStateStatus: "BLOCKED", ...withCredit(`Why ${CREDIT}`), lastArmed: { nodes: logins.map((login, i) => ({ createdAt: `2026-12-29T17:0${i}:00Z`, actor: { login } })) } });
  lane.versions = aboutWorkflow({ baseChanged: true });
  lane.tick(lane.pr(1, armed("someone")));
  lane.tick(lane.pr(1, armed("someone", "ouro-merge-keeper")));
  lane.tick(lane.pr(1, armed("someone", "ouro-merge-keeper", "ouro-merge-keeper")));
  assert.equal(lane.comments.length, 1);
  lane.tick(lane.pr(1, armed("someone", "ouro-merge-keeper", "someone")));
  assert.equal(lane.comments.length, 2, "somebody turning it on with the same message hears again");
});

test("the rule about credit is only for the default branch (#1130)", (t) => {
  const lane = ownerLane(t);
  const pr = (name) => lane.pr(1, { mergeStateStatus: "BLOCKED", ...withCredit(), repository: { ...racing.repository, defaultBranchRef: { name } } });
  lane.tick(pr("trunk"));
  assert.equal(lane.comments.length, 0);
  lane.tick(pr("main"));
  assert.equal(lane.comments.length, 1);
  lane.tick(pr("trunk"));
  assert.equal(lane.comments.length, 0, "moved to another base, its notice is wrong");
});

test("a description counts only where GitHub's own message carries it (#1130)", (t) => {
  const pr = (lane, mergeMethod, setting, over) => lane.pr(1, {
    mergeStateStatus: "BLOCKED", title: "T", body: CREDIT, autoMergeRequest: { mergeMethod, commitHeadline: null },
    repository: { ...racing.repository, [mergeMethod === "MERGE" ? "mergeCommitMessage" : "squashMergeCommitMessage"]: setting }, ...over,
  });
  for (const [method, setting, notices] of [["MERGE", "PR_TITLE", 0], ["MERGE", "PR_BODY", 1], ["SQUASH", "COMMIT_MESSAGES", 0], ["SQUASH", "BLANK", 0], ["SQUASH", "PR_BODY", 1], ["SQUASH", undefined, 1]]) {
    const lane = ownerLane(t);
    lane.tick(pr(lane, method, setting));
    assert.equal(lane.comments.length, notices, `${method} ${setting}`);
  }
  // What this app then writes must not bring in what GitHub's message left out.
  const lane = ownerLane(t);
  lane.tick(pr(lane, "MERGE", "PR_TITLE", { body: "See Co-authored-by: example[bot]\nCo-authored-by: example[bot] <bot@example.test> twice", files: { nodes: [] } }));
  assert.equal(lane.armings.length, 1);
  assert.doesNotMatch(lane.armings[0].b, /Co-authored-by/);
});

const PENDING = (oid) => ({ commits: { nodes: [{ commit: { oid, committedDate: "2026-12-29T17:00:00Z", statusCheckRollup: { state: "PENDING" } } }] } });

test("an update counts even if the first notice was written while GitHub couldn't place the branch (#1130)", (t) => {
  const first = () => {
    const lane = ownerLane(t);
    lane.behindBy = null;
    lane.tick(lane.pr(1, PENDING("one")));
    assert.match(lane.comments[0].body, /workflow-update:one -->/);
    return lane;
  };
  const lane = first();
  lane.heads.one = 3;
  lane.behindBy = 3;
  lane.tick(lane.pr(1, PENDING("pushed")));
  assert.equal(lane.comments.length, 1, "a push that updates nothing isn't told again");
  lane.behindBy = 1;
  lane.tick(lane.pr(1, PENDING("two")), lane.pr(2));
  assert.match(lane.comments.at(-1).body, /keeps its turn for 30 minutes/);
  assert.deepEqual(lane.updates, []);

  // What GitHub says about a commit that's gone.
  const gone = first();
  gone.gone = "one";
  gone.behindBy = 1;
  gone.tick(gone.pr(1, PENDING("two")), gone.pr(2));
  assert.equal(gone.comments.length, 2);
  assert.doesNotMatch(gone.comments.at(-1).body, /keeps its turn/, "a head GitHub can't place is no sign of an update");
  assert.deepEqual(gone.updates, ["P2"]);
});

test("one PR GitHub can't answer about doesn't silence other owners (#1130)", (t) => {
  const lane = ownerLane(t, { refused: ["P1", "P2", "P3"] });
  lane.gone = "bad";
  const elsewhere = { repository: { ...racing.repository, nameWithOwner: "o/other" } };
  for (let look = 0; look < 3; look++) lane.tick(lane.pr(1, PENDING("bad")), lane.pr(2), lane.pr(3, elsewhere));
  assert.deepEqual(lane.comments.map((c) => c.pr), ["P2", "P3"]);
});

test("however many branches or old notices GitHub can't place, the other owners hear and the run doesn't wait for them (#1130)", (t) => {
  const ids = [1, 2, 3, 4, 5, 6];
  const lane = ownerLane(t, { refused: [...ids, 7].map((n) => `P${n}`) });
  lane.gone = ids.map((n) => `bad${n}`);
  const elsewhere = { repository: { ...racing.repository, nameWithOwner: "o/other" } };
  for (let look = 0; look < 3; look++) lane.tick(...ids.map((n) => lane.pr(n, PENDING(`bad${n}`))), lane.pr(7, elsewhere));
  assert.deepEqual(lane.comments.map((c) => c.pr), ["P7"]);
  assert.equal(lane.waited, 0);

  const old = ownerLane(t);
  for (const head of ["a", "b", "c", "d"]) {
    old.behindBy = null;
    old.tick(old.pr(1, PENDING(head)));
    old.comments.at(-1).id = head;
    old.comments.at(-1).body = `x <!-- ourostack:rearm-merges:workflow-update:${head} -->`;
  }
  old.gone = ["a", "b", "c", "d"];
  old.behindBy = 1;
  old.tick(old.pr(1, PENDING("now")), old.pr(2));
  assert.equal(old.waited, 0);
  assert.deepEqual(old.updates, ["P2"]);
});

test("no turn is kept for an owner who can't be told about it, and it starts in full once they can (#1130)", (t) => {
  for (const refusal of ["HTTP 502: Bad Gateway", "HTTP 403: Resource not accessible by integration"]) {
    const lane = ownerLane(t);
    const settling = () => {
      const pr = lane.pr(1, { mergeStateStatus: "UNKNOWN", mergeable: "UNKNOWN" });
      pr.commits.nodes[0].commit.statusCheckRollup.state = "SUCCESS";
      return pr;
    };
    lane.behindBy = 3;
    lane.tick(lane.pr(1));
    lane.behindBy = 1;
    lane.down = (q) => q.includes("addComment");
    lane.refusal = refusal;
    lane.tick(settling(), lane.pr(2));
    assert.deepEqual(lane.updates.splice(0), ["P2"], refusal);
    lane.down = null;
    lane.tick(settling(), lane.pr(2));
    assert.match(lane.comments.at(-1).body, /keeps its turn for 30 minutes/);
    lane.now += 29 * 60_000;
    lane.down = (q) => q.includes("comments(");
    lane.tick(settling(), lane.pr(2));
    assert.deepEqual(lane.updates, [], "a turn already announced outlasts an outage");
    assert.equal(lane.comments.length, 2);
  }
});

test("an update that keeps failing holds nobody until its owner has been told (#1130)", (t) => {
  const lane = ownerLane(t);
  lane.behindBy = 3;
  lane.tick(lane.pr(1));
  lane.behindBy = 1;
  lane.down = (q, id) => q.includes("updatePullRequestBranch") && id === "P1";
  lane.tick(lane.pr(1), lane.pr(2));
  assert.deepEqual(lane.updates.splice(0), ["P2"]);
  lane.down = null;
  lane.tick(lane.pr(1), lane.pr(2));
  assert.match(lane.comments.at(-1).body, /keeps its turn for 30 minutes/);
  lane.now += 29 * 60_000;
  lane.down = (q, id) => q.includes("updatePullRequestBranch") && id === "P1";
  lane.tick(lane.pr(1), lane.pr(2));
  assert.deepEqual(lane.updates, [], "a turn already announced survives it");
  lane.now += 2 * 60_000;
  lane.tick(lane.pr(1), lane.pr(2));
  assert.deepEqual(lane.updates, ["P2"], "until its time is up");
  assert.equal(lane.comments.length, 2);
});

test("a promised turn lasts its time even when an older notice's commit can't be placed (#1130)", (t) => {
  const lane = ownerLane(t);
  lane.behindBy = null;
  lane.tick(lane.pr(1, PENDING("one")));
  lane.heads.one = 3;
  lane.behindBy = 1;
  lane.tick(lane.pr(1, PENDING("two")), lane.pr(2));
  assert.match(lane.comments.at(-1).body, /keeps its turn for 30 minutes/);
  lane.gone = "one";
  lane.now += 29 * 60_000;
  lane.tick(lane.pr(1, PENDING("two")), lane.pr(2));
  assert.deepEqual(lane.updates, []);
  lane.now += 2 * 60_000;
  lane.tick(lane.pr(1, PENDING("two")), lane.pr(2));
  assert.deepEqual(lane.updates, ["P2"]);
  assert.equal(lane.comments.length, 2);
});

test("an owner who updated keeps the turn even if GitHub hasn't settled the branch at each look after a merge (#1130)", (t) => {
  const unsettled = { mergeStateStatus: "UNKNOWN", mergeable: "UNKNOWN", ...squash("Why") };
  const lane = ownerLane(t);
  // Its checks have passed, so only the turn holds the lane for it.
  const settling = () => {
    const pr = lane.pr(1, unsettled);
    pr.commits.nodes[0].commit.statusCheckRollup.state = "SUCCESS";
    return pr;
  };
  lane.behindBy = 3;
  lane.tick(lane.pr(1));
  lane.tick(settling(), lane.pr(2));
  assert.deepEqual(lane.updates.splice(0), ["P2"], "not updated, so nobody waits");
  lane.behindBy = 1;
  lane.tick(settling(), lane.pr(2));
  assert.deepEqual(lane.updates, []);
  assert.match(lane.comments.at(-1).body, /keeps its turn for 30 minutes/);
  lane.now += 31 * 60_000;
  lane.tick(settling(), lane.pr(2));
  assert.deepEqual(lane.updates.splice(0), ["P2"], "and it still ends");
  lane.behindBy = 0;
  lane.tick(settling(), lane.pr(2));
  assert.deepEqual(lane.updates, ["P2"], "one that is up to date needs no turn");
  assert.equal(lane.comments.length, 2);
});

test("commits the branch already had don't make an update when they land (#1130)", (t) => {
  const lane = ownerLane(t);
  lane.behindBy = 3;
  lane.tick(lane.pr(1, PENDING("one")));
  lane.moved = 3; // The base grew by three commits, and this branch already had two of them.
  lane.heads.one = 1;
  lane.tick(lane.pr(1, PENDING("one")), lane.pr(2));
  assert.equal(lane.comments.length, 1);
  assert.deepEqual(lane.updates.splice(0), ["P2"]);
  lane.heads.pushed = 1;
  lane.tick(lane.pr(1, PENDING("pushed")), lane.pr(2));
  assert.equal(lane.comments.length, 1, "nor does a push after that");
  assert.deepEqual(lane.updates.splice(0), ["P2"]);
  lane.heads.updated = -2;
  lane.tick(lane.pr(1, PENDING("updated")), lane.pr(2));
  assert.match(lane.comments.at(-1).body, /keeps its turn for 30 minutes/);
  assert.deepEqual(lane.updates, []);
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
  processQueue([entry(queue, { number: 1, mergeable: "CONFLICTING", headRefOid: "head", headRefName: "fix" }), entry(queue, { id: "P2", ...failing })], { checker, log: () => {} });
  assert.deepEqual(writes.map(([op, v]) => [op, v.id]), [
    ["dequeuePullRequest", "P1"], ["addComment", "P1"], ["dequeuePullRequest", "P2"], ["addComment", "P2"],
  ]);
  assert.match(writes[1][1].b, /rebase onto `trunk`/i);
  assert.doesNotMatch(writes[1][1].b, /or merge|merge `trunk`/i);
  assert.match(writes[1][1].b, /If you pushed this branch's last commit yourself, keep this pull request: .*--force-with-lease=fix:<the commit you last pushed> origin fix`\. If you only fetched that commit, claim this pull request first \(`gh ouro-pr claim https:\/\/github\.com\/[^`]+\/issues\/1`\), and right after that read which commit the branch is at \(`git ls-remote origin fix`\)\. Start from that commit, do the same, and name it in the lease\. If that push is refused as stale .* Open a replacement that says `Replaces #1` in its description only if GitHub won't let you push to this branch at all\./, "its writer keeps the number (ouroboros#4394)");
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

test("an Ouro Current update gets its auto-merge back only once every check has passed (ouro-ui#7772)", (t) => {
  const update = (state) => takenOut({ author: { login: "ouro-current" }, body: "Somebody turned auto-merge off, so this pull request waits.", commits: { nodes: [{ commit: { oid: "new", committedDate: "2026-12-29T03:00:00Z", statusCheckRollup: { state } } }] } });
  let status = "COMPLETED";
  recordMutations(t, () => actions("new", status));
  assert.deepEqual(["PENDING", "FAILURE", "SUCCESS"].map((state) => owedAutoMerge(update(state))), [false, false, true]);
  status = "QUEUED";
  assert.equal(owedAutoMerge(update("SUCCESS")), false);

  const writes = recordMutations(t, () => ({ node: green }));
  processQueue([entry({ state: "UNMERGEABLE", queueMethod: "MERGE" }, { mergeable: "MERGEABLE", author: { login: "ouro-current" } })], { now: 0, log: () => {}, checkAttempts: 1 });
  assert.deepEqual(writes.map(([op]) => op), ["dequeuePullRequest", "updatePullRequestBranch"]);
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
  for (const field of ["joined:timelineItems(last:1,itemTypes:[ADDED_TO_MERGE_QUEUE_EVENT])", "lastMove:timelineItems(last:1", "ADDED_TO_MERGE_QUEUE_EVENT", "AUTO_MERGE_ENABLED_EVENT", "AUTO_MERGE_DISABLED_EVENT", "{createdAt actor{login}}", "{createdAt reason actor{login} beforeCommit{oid}}", "nodes{id body", "author{login} url createdAt", "AddedToMergeQueueEvent{createdAt}", "isCrossRepository", "comments(last:100){totalCount", "files(first:100){totalCount", "assignees(first:1){totalCount}", "createdAt updatedAt}", "LabeledEvent{createdAt actor{login} label{name}}", "HeadRefForcePushedEvent{createdAt}", "UnlabeledEvent{createdAt actor{login} label{name}}", "checkSuites(first:1){nodes{createdAt}}"]) assert.ok(prs.includes(field), field);
  assert.equal(queues.length, 2);
  for (const query of queues) for (const field of ["title url ", "isCrossRepository", "comments{totalCount}", "files(first:100){totalCount nodes{path changeType}}"]) assert.ok(query.includes(field), field);
});

// #1155: a PR the queue dropped over a conflict at 02:00, which nobody has touched since.
const dropped = (over = {}) => takenOut({
  mergeable: "CONFLICTING", headRefName: "lane/fix", body: "Relates to #5", labels: { nodes: [] }, repository: { nameWithOwner: "o/r" }, createdAt: "2026-12-28T12:00:00Z",
  mergeQueue: { configuration: { mergeMethod: "REBASE" } }, joined: { nodes: [{ createdAt: "2026-12-29T01:00:00Z" }] },
  commits: { nodes: [{ commit: { oid: "abc123", committedDate: "2026-12-28T12:00:00Z" } }] },
  ...over,
});
const writer = (body, createdAt) => ({ body, createdAt, authorAssociation: "MEMBER", author: { login: "somebody" } });
const and = (...more) => ({ comments: { totalCount: 1 + more.length, nodes: [...takenOut().comments.nodes, ...more] } });
// The label as the keeper put it on at that time, with its comment.
const offeredBy = (at, login = "ouro-merge-keeper") => ({
  labels: { nodes: [{ name: "dev-box" }] }, labelled: { nodes: [{ createdAt: at, actor: { login }, label: { name: "dev-box" } }, { createdAt: "2026-12-29T23:00:00Z", actor: { login: "somebody" }, label: { name: "other" } }] },
  unlabelled: { nodes: [] },
});
const boxClaim = (at) => writer("Claimed by devbox-r-8-r1: building this now.\n\n<!-- ouro-claim: devbox-r-8-r1 -->", at);
const offerNote = keeperSaid("<!-- ourostack:rearm-merges:offered -->", "2026-12-29T03:05:01Z");
// Commits in a claims ref, newest first as GitHub gives them, from texts and times oldest first. One can be named in the next as "it".
const inGit = (...list) => list.map(([text, date], i) => ({ sha: String(i).padStart(40, "0"), commit: { message: text.replace(/^(ouro-claim \w+) it/, `$1 ${"0".repeat(40)}`), committer: { date }, author: { name: "somebody" } } })).reverse();
// Answers a read of such a ref: refs[n] are its commits, or the error every read of it gives.
function readRef(query, refs) {
  const [, n, page] = /^GET \/repos\/o\/r\/commits\?sha=refs\/ouro-claims\/(\d+)&per_page=100&page=(\d+)$/.exec(query) ?? assert.fail(query);
  if (refs[n] instanceof Error) throw refs[n];
  if (!refs[n]?.length) throw Object.assign(new Error("x"), { stderr: "gh: Not Found (HTTP 404)" });
  return refs[n].slice((page - 1) * 100, page * 100);
}
// What offerDropped wrote, as [operation, variables]. issue: what #5 has. prs: the PRs that mention #5. refs: the claims kept as commits, by number. mentions: the PRs that mention this one.
function offers(t, prs, { now = "2026-12-29T03:05:00Z", issue = [], refs = {}, mentions = [], prs: forIssue = [], dependencies = {}, things = {}, reads = [], results = [], labelId = "L", ...opts } = {}) {
  const writes = recordMutations(t, (query, vars) => {
    reads.push([query, vars]);
    const thing = /^GET \/repos\/(.+\/(?:issues|actions\/runs)\/\d+)$/.exec(query)?.[1];
    if (thing) { if (things[thing] instanceof Error) throw things[thing]; return things[thing] ?? assert.fail(query); }
    if (query.startsWith("GET ")) return readRef(query, refs);
    if (query.includes("label(name")) return { repository: { label: labelId && { id: labelId } } };
    if (query.includes("issueOrPullRequest(number")) {
      if (dependencies[vars.n] instanceof Error) throw dependencies[vars.n];
      return { repository: { issueOrPullRequest: { state: dependencies[vars.n] ?? "CLOSED" } } };
    }
    if (query.includes("issue(number") && query.includes("{state}")) throw Object.assign(new Error("NOT_FOUND"), { stderr: `Could not resolve to an Issue with the number of ${vars.n}.` });
    if (!query.includes("issue(number")) return { node: { timelineItems: { nodes: mentions.map((source) => ({ source: { number: 9, state: "OPEN", title: "T", repository: { nameWithOwner: "o/r" }, ...source } })) } } };
    assert.equal(vars.n, 5);
    if (query.includes("CROSS_REFERENCED")) return { repository: { issue: { timelineItems: { nodes: forIssue.map((source) => ({ source: { number: 9, state: "OPEN", body: "Fixes #5", updatedAt: "2026-12-29T02:00:00Z", repository: { nameWithOwner: "o/r" }, ...source } })) } } } };
    if (issue instanceof Error) throw issue;
    return { repository: { issue: { comments: { nodes: issue } } } };
  });
  results.push(offerDropped([].concat(prs), { now: Date.parse(now), log: () => {}, repos: ["o/r"], ...opts }));
  return writes;
}

test("a PR dropped over a conflict that nobody takes up is offered to a Dev Box at once, and only once (#1155)", (t) => {
  const writes = offers(t, dropped(), { now: "2026-12-29T02:00:30Z" });
  assert.deepEqual(writes.map(([op]) => op), ["addLabelsToLabelable", "addComment"]);
  assert.deepEqual(writes[0][1], { id: "out", l: "L" });
  const { b: text } = writes[1][1];
  assert.match(text, /keep this pull request\. Nobody is on it, so whoever holds its claim may rebase its branch\. Claim it first, read which commit.*finish the rebase.*`git push --force-with-lease=<branch>:<the commit it was at right after you claimed it> origin <branch>`\. Never name another unless all of its change is in what you push: it isn't yours, even under our shared account's name/, "whoever takes the offer keeps the number (ouroboros#4394)");
  assert.match(text, /Open one replacement only if\*\* GitHub won't let you push to this branch at all.*`Replaces #8`.*close this one without a comment/);
  assert.doesNotMatch(text, /origin HEAD/, "in a stopped rebase that would empty the pull request");
  assert.match(text, /gh ouro-pr claim https:\/\/github\.com\/o\/r\/issues\/8/);
  assert.doesNotMatch(text, /^Waiting on|Look again by/im, "it must not read as a hold");
  const told = and(keeperSaid(text, "2026-12-29T03:05:01Z"));
  assert.deepEqual(offers(t, dropped(told), { now: "2026-12-29T09:00:00Z" }), [], "a worker who took the label off had a reason");
  const again = { ...told, lastMove: { nodes: [{ __typename: "RemovedFromMergeQueueEvent", createdAt: "2026-12-29T10:00:00Z", actor: { login: "ouro-merge-keeper" } }] } };
  assert.equal(offers(t, dropped(again), { now: "2026-12-29T11:05:00Z" }).length, 2, "dropped again, so offered again");
  assert.equal(offers(t, dropped(again), { now: "2026-12-29T10:01:00Z" }).length, 2, "at once that time too");
  assert.deepEqual(offers(t, dropped(), { dryRun: true }), []);
  assert.doesNotMatch(offers(t, dropped({ mergeQueue: { configuration: { mergeMethod: "MERGE" } } }))[1][1].b, /replacement/, "a merge settles it there");
  assert.match(offers(t, dropped({ mergeQueue: { configuration: { mergeMethod: "MERGE" } }, files: { totalCount: 1, nodes: [{ path: ".github/workflows/ci.yml" }] }, ...and(keeperSaid("<!-- ourostack:rearm-merges:queue-it -->", "2026-12-29T02:00:01Z")) }))[1][1].b, /run `gh ouro-pr merge /);
});

// As GitHub's own queue drops one (ouroboros#5886 and #5887).
const byGitHub = (reason, login = "github-merge-queue") => ({ lastMove: { nodes: [{ __typename: "RemovedFromMergeQueueEvent", createdAt: "2026-12-29T02:00:00Z", reason, actor: { login } }] } });

test("one that GitHub's own queue dropped over a conflict is put back once it's clean, and offered while it isn't (#1346)", (t) => {
  const clean = (over = {}) => takenOut({ commits: { nodes: [{ commit: { oid: "new", committedDate: "2026-12-28T20:00:00Z", statusCheckRollup: { state: "PENDING", contexts: { totalCount: 3 } } } }] }, ...byGitHub("merge_conflict"), ...over });
  assert.equal(owedAutoMerge(clean()), true);
  assert.equal(owedAutoMerge(clean(byGitHub("invalid_merge_commit"))), true);
  const drainNote = writer("Please post the replay result before this goes back in.\n\n<!-- ouro-drain-status: ourostack-tooling-drain -->", "2026-12-29T02:30:00Z");
  assert.equal(owedAutoMerge(clean(and(drainNote))), true, "a drain's note is no hold, and the queue tests it again");
  for (const reason of ["failed_checks", "checks_timed_out"]) {
    const commit = (over) => ({ commits: { nodes: [{ commit: { oid: "n", committedDate: "2026-12-28T20:00:00Z", statusCheckRollup: { state: "PENDING", contexts: { totalCount: 3 } }, ...over } }] } });
    const pushes = {
      "a push": commit({ committedDate: "2026-12-29T02:30:00Z" }),
      "a push of an old commit": commit({ checkSuites: { nodes: [{ createdAt: "2026-12-29T02:30:00Z" }] } }),
      "a force push": { forcePushed: { nodes: [{ createdAt: "2026-12-29T02:30:00Z" }] } },
    };
    for (const [why, over] of Object.entries(pushes)) {
      for (const mergeMethod of ["MERGE", "REBASE"]) assert.equal(owedAutoMerge(clean({ ...byGitHub(reason), ...over, mergeQueue: { configuration: { mergeMethod } } })), true, `${reason}, ${mergeMethod}: ${why}, as an offer promises`);
    }
    const again = clean({ ...byGitHub(reason), ...pushes["a push"] });
    again.lastMove.nodes[0].createdAt = "2026-12-29T04:00:00Z";
    assert.equal(owedAutoMerge(again), false, "dropped again with no new push");
    const told = (over) => {
      const writes = recordMutations(t, () => assert.fail("no reads"));
      processPrs([clean({ ...byGitHub(reason), ...over, files: { totalCount: 101, nodes: [] } })], new Set(), { log: () => {} });
      return writes.map(([, { b }]) => /run `gh ouro-pr merge/.test(b));
    };
    assert.deepEqual(told(pushes["a push"]), [true], "one the keeper can't queue is told so");
    assert.deepEqual(told({}), [], "but not before somebody has pushed");
  }
  const writes = recordMutations(t, () => assert.fail("no reads"));
  processPrs([clean()], new Set(), { log: () => {} });
  assert.deepEqual(writes.map(([op]) => op), ["enablePullRequestAutoMerge"]);
  const pushed = clean().commits.nodes[0].commit.committedDate;
  const after = (ms) => ({ createdAt: new Date(Date.parse(pushed) + ms).toISOString() });
  for (const [why, over] of [
    ["its checks failed in the queue, so its writer looks first", byGitHub("failed_checks")],
    ["a person took it out", byGitHub("manual", "somebody")],
    ["GitHub took it out because it was closed", byGitHub("manual")],
    ["it merged, and the list is a moment old", byGitHub("merged")],
    ["the queue dropped this commit twice", { timelineItems: { nodes: [after(1000), after(2000)] } }],
    ["a person holds it", and(writer("Waiting on a look, because it's new", "2026-12-28T13:00:00Z"))],
    ["somebody turned auto-merge off since", { lastMove: { nodes: [{ __typename: "AutoMergeDisabledEvent", createdAt: "2026-12-29T02:10:00Z" }] } }],
    ["a draft", { isDraft: true }],
    ["it conflicts", { mergeable: "CONFLICTING" }],
  ]) assert.equal(owedAutoMerge(clean(over)), false, why);
  for (const reason of ["merge_conflict", "invalid_merge_commit", "failed_checks", "checks_timed_out"]) assert.equal(offers(t, dropped(byGitHub(reason))).length, 2, reason);
  for (const [why, over] of [
    ["a person took it out", byGitHub("manual", "somebody")],
    ["it was closed", byGitHub("manual")],
    ["a person holds it", { ...byGitHub("merge_conflict"), ...and(writer("Waiting on a look, because it's new", "2026-12-28T13:00:00Z")) }],
    ["labelled on hold", { ...byGitHub("merge_conflict"), labels: { nodes: [{ name: "hold: legal" }] } }],
    ["it failed its own tests", { ...byGitHub("merge_conflict"), ...and(keeperSaid("<!-- ourostack:rearm-merges:own-tests -->", "2026-12-29T01:59:58Z")) }],
  ]) assert.deepEqual(offers(t, dropped(over)), [], why);
});

// As ourostack/ouro-ui#7991 left the queue: one browser job ran out of time while its tests were passing, and two jobs repeated that.
test("one that the queue dropped only because a job ran out of time is put back once (#1438)", (t) => {
  const job = (name, conclusion, ...messages) => ({ id: name, name, conclusion, detailsUrl: name, annotations: { nodes: messages.map((message) => ({ message })) } });
  const slow = job("browser (6/18)", "FAILURE", "The action 'Browser tests' has timed out after 15 minutes.");
  const ci = job("ci", "FAILURE", "Process completed with exit code 1.", "The browser jobs did not pass (failure): see them above this run's ci check.");
  const budget = job("ci-budget", "CANCELLED", "The operation was canceled.");
  const passing = "2026-12-29T01:20:00.1Z  \u001b[32m✓\u001b[39m src/a.test.ts (3 tests) 40ms\n##[error]The action 'Browser tests' has timed out after 15 minutes.";
  const dropped = (over = {}) => {
    const { lastMove } = byGitHub("failed_checks");
    lastMove.nodes[0].beforeCommit = { oid: "build" };
    return takenOut({ commits: { nodes: [{ commit: { oid: "new", committedDate: "2026-12-28T20:00:00Z", statusCheckRollup: { state: "SUCCESS", contexts: { totalCount: 3 } } } }] }, lastMove, ...over });
  };
  const owed = ({ jobs = [slow, ci, budget], repo = "ourostack/ouro-ui", logs = {}, over, at = "2026-12-29T02:10:00Z" } = {}) => {
    const pageInfo = { hasNextPage: false };
    recordMutations(t, (query, { oid, ids }) => {
      if (ids) return { nodes: jobs.filter(({ id }) => ids.includes(id)) };
      assert.equal(oid, "build");
      const asked = /conclusions:\[([\w,]+)\]/.exec(query)[1].split(",");
      return { repository: { object: { checkSuites: { pageInfo, nodes: jobs.filter((j) => asked.includes(j.conclusion)).map((j) => ({ checkRuns: { pageInfo, nodes: [j] } })) } } } };
    });
    return owedAutoMerge(dropped({ repository: { nameWithOwner: repo }, ...over }), Date.parse(at), (url) => {
      if (logs[url] === null) throw new Error("gone");
      return logs[url] ?? passing;
    });
  };
  assert.equal(owed(), true);
  const atJobLimit = (name) => job(name, "CANCELLED", "The job has exceeded the maximum execution time of 18m0s");
  assert.equal(owed({ jobs: [atJobLimit("browser (7/18)"), ci] }), true, "GitHub calls a job that reached its own limit cancelled");
  const failing = (line) => ({ logs: { [slow.name]: `${passing}\n2026-12-29T01:21:00.1Z ${line}` } });
  for (const [why, over] of Object.entries({
    "a test failed before the time was up": failing("   \u001b[31m×\u001b[39m adds a row 12ms"),
    "a file had a failed test": failing(" \u001b[31m❯\u001b[39m src/b.test.ts (4 tests | 1 failed) 90ms"),
    "a test failed in a file that hadn't ended": failing("[ouro-ui] Vitest: src/b.test.ts > adds a row failed after 40 ms: AssertionError"),
    "a file didn't load": failing(" \u001b[31m❯\u001b[39m src/b.test.ts (0 test) 50ms"),
    "a file's set-up failed": failing(" \u001b[31m❯\u001b[39m src/b.test.ts (2 tests | 2 skipped) 50ms"),
    "only a checkout ran out of time": { jobs: [job("browser (6/18)", "FAILURE", "The action 'Checkout' has timed out after 1 minutes.", "Process completed with exit code 1."), ci] },
    "nothing ran out of time": { jobs: [ci] },
    "another browser job failed": { jobs: [slow, job("browser (7/18)", "FAILURE", "Process completed with exit code 1."), ci] },
    "a browser job was stopped for another reason": { jobs: [slow, job("browser (7/18)", "CANCELLED", "The operation was canceled."), ci] },
    "a job of another kind failed": { jobs: [slow, job("checks", "FAILURE"), ci] },
    "a job of another kind ran out of time too": { jobs: [slow, atJobLimit("checks"), ci] },
    "a queue whose jobs it doesn't know": { repo: "ourostack/ouro-md" },
    "a log can't be read": { logs: { [slow.name]: null } },
    "it was hours ago": { at: "2026-12-29T05:01:00Z" },
    "the queue dropped this commit twice": { over: { timelineItems: { nodes: [{ createdAt: "2026-12-28T23:00:00Z" }, { createdAt: "2026-12-29T02:00:00Z" }] } } },
    "a person holds it": { over: and(writer("Waiting on a look, because it's new", "2026-12-29T02:05:00Z")) },
  })) assert.equal(owed(over), false, why);
});

test("a dropped PR isn't offered while somebody is on it, it's on hold, or a box couldn't take it (#1155)", (t) => {
  const claim = (name) => `Claimed by ${name}: building this now.\n\n<!-- ouro-claim: ${name} -->`;
  const released = (name) => `Released by ${name}.\n\n<!-- ouro-claim-release: ${name} -->`;
  const inLine = (name, more = "") => `Claimed by ${name}: being handed to a worker, which has yet to say it has started.\n\n${more}<!-- ouro-claim: ${name} -->`;
  const labels = (name) => ({ labels: { nodes: [{ name }] } });
  for (const [why, over, opts] of [
    ["no conflict", { mergeable: "MERGEABLE" }],
    ["GitHub doesn't know yet", { mergeable: "UNKNOWN" }],
    ["pushed since", { commits: { nodes: [{ commit: { oid: "n", committedDate: "2026-12-29T02:30:00Z" } }] } }],
    ["pushed less than an hour ago, before the drop", { commits: { nodes: [{ commit: { oid: "n", committedDate: "2026-12-29T01:30:00Z" } }] } }, { now: "2026-12-29T02:05:00Z" }],
    ["an old commit, pushed less than an hour ago", { commits: { nodes: [{ commit: { oid: "n", committedDate: "2026-12-28T12:00:00Z", checkSuites: { nodes: [{ createdAt: "2026-12-29T02:30:00Z" }] } } }] } }],
    ["Dependabot may still settle its own", { author: { login: "dependabot" } }, { now: "2026-12-29T02:59:00Z" }],
    ["Ouro Current may still settle its own", { author: { login: "ouro-current" } }, { now: "2026-12-29T02:59:00Z" }],
    ["an old commit, force-pushed less than an hour ago", { forcePushed: { nodes: [{ createdAt: "2026-12-29T02:30:00Z" }] } }],
    ["its writer said something less than an hour ago, before the drop", and(writer("Nearly there.", "2026-12-29T01:30:00Z")), { now: "2026-12-29T02:05:00Z" }],
    ["somebody else took it out", { lastMove: { nodes: [{ __typename: "RemovedFromMergeQueueEvent", createdAt: "2026-12-29T02:00:00Z", actor: { login: "somebody" } }] } }],
    ["it failed its own tests, and its writer may still be there", and(keeperSaid("<!-- ourostack:rearm-merges:own-tests -->", "2026-12-29T01:59:58Z")), { now: "2026-12-29T03:55:00Z" }],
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
    ["its issue was handed out minutes ago", {}, { issue: [writer(inLine("a"), "2026-12-29T02:50:00Z")] }],
    ["the worker its issue was handed to has started", {}, { issue: [writer(inLine("a"), "2026-12-29T01:20:00Z"), writer(claim("a"), "2026-12-29T01:30:00Z")] }],
    ["its issue's claim waits for something", {}, { issue: [writer(inLine("a", "Waiting for a decision.\nLook again by: 2026-12-30T01:00Z\n\n"), "2026-12-29T01:30:00Z")] }],
    ["the worker its issue was handed to never claimed, but has a pull request", {}, { issue: [writer(inLine("a"), "2026-12-29T01:30:00Z")], prs: [{}] }],
    ["its issue's claim was just handed on", {}, { issue: [{ ...writer(`Claimed by b: building this now.\n\nHanded on by a at 2026-12-29T02:40:00Z: one worker has both\n\n<!-- ouro-claim: b -->`, "2026-12-28T12:00:00Z"), updatedAt: "2026-12-29T02:40:00Z" }] }],
    ["an open PR replaces it", {}, { mentions: [{ body: "Replaces #8, on current main." }] }],
    ["one that replaces two", {}, { mentions: [{ body: "This is a replacement for pull requests #7 and #8." }] }],
    ["one that names the repository", {}, { mentions: [{ body: "Superseding o/r#8" }] }],
    ["an open one says another had replaced it", {}, { mentions: [{ body: "#7 before it (which replaced #6, #8 and #3) left the queue. This one has the same change." }] }],
    ["one that conflicted", {}, { mentions: [{ body: "Replaces conflicted #8." }] }],
    ["one that says so on the next line", {}, { mentions: [{ body: "This change replaces\n#8." }] }],
    ["one in the past tense", {}, { mentions: [{ body: "It superseded #8." }] }],
    ["one that names itself first", {}, { mentions: [{ body: "The replacement #9 for #8 is ready." }] }],
    ["a merged PR replaced it", {}, { mentions: [{ state: "MERGED", body: "It supersedes https://github.com/o/r/pull/8." }] }],
  ]) assert.deepEqual(offers(t, dropped(over), opts), [], why);
  for (const [why, over, opts] of [
    ["pushed an hour ago, after the drop, and it conflicts", { commits: { nodes: [{ commit: { oid: "n", committedDate: "2026-12-29T02:04:00Z" } }] } }],
    ["force-pushed an hour ago", { forcePushed: { nodes: [{ createdAt: "2026-12-29T02:04:00Z" }] } }],
    ["Ouro Current hasn't settled it in an hour", { author: { login: "ouro-current" } }],
    ["a script's note is nobody", and(writer("<!-- pr-route dropped abc -->\nWhoever owns this: fix it.", "2026-12-29T02:10:00Z"))],
    ["a drain's note is nobody, however new, though it's posted by the account we all share", and(writer("[The issue records the conflict](https://github.com/o/r/issues/5); please reply there.\n\n<!-- ouro-drain-status: ourostack-tooling-drain -->", "2026-12-29T03:03:00Z"))],
    ["its issue's claim lapsed, whatever a drain asked its holder since", {}, { issue: [writer(claim("a"), "2026-12-28T08:38:00Z"), writer("In hand: I'm following #8.\n\n<!-- ouro-drain-status -->", "2026-12-29T00:30:00Z"), writer("For a: #8 conflicts now. Please settle it.\n\n<!-- ouro-drain-status: ourostack-tooling-drain -->", "2026-12-29T03:00:00Z")] }],
    ["a drain's older note is nobody", and(writer("Please reconcile.\n<!-- ouro-drain-status -->", "2026-12-29T02:10:00Z"))],
    ["what its writer said is an hour old", and(writer("Settling this now.", "2026-12-29T02:10:00Z")), { now: "2026-12-29T03:11:00Z" }],
    ["it failed its own tests two hours ago, and conflicts since", and(keeperSaid("<!-- ourostack:rearm-merges:own-tests -->", "2026-12-29T01:59:58Z")), { now: "2026-12-29T04:05:00Z" }],
    ["a claim that was released", and(writer(claim("a"), "2026-12-28T12:00:00Z"), writer("Released by a.\n\n<!-- ouro-claim-release: a -->", "2026-12-28T12:30:00Z"))],
    ["a claim in a commit that was released", {}, { refs: { 8: inGit([claim("a"), "2026-12-28T12:00:00Z"], [released("a"), "2026-12-28T12:30:00Z"]) } }],
    ["a claim in a comment that was released in a commit", and(writer(claim("a"), "2026-12-28T12:00:00Z")), { refs: { 8: inGit([released("a"), "2026-12-28T12:30:00Z"]) } }],
    ["a claim that was withdrawn, 100 commits later", {}, { refs: { 8: inGit([claim("a"), "2026-12-28T12:00:00Z"], ...Array(100).fill([`ouro-claim says it\n${claim("a")}`, "2026-12-28T12:10:00Z"]), ["ouro-claim withdraws it", "2026-12-28T12:30:00Z"]) } }],
    ["a repository without commits", {}, { refs: { 8: Object.assign(new Error("x"), { stderr: "gh: Git Repository is empty. (HTTP 409)" }) } }],
    ["its issue doesn't exist", {}, { issue: Object.assign(new Error("x"), { stderr: "gh: Could not resolve to an Issue with the number of 5." }) }],
    ["an old claim on its issue", {}, { issue: [writer(claim("a"), "2026-12-28T12:00:00Z")] }],
    ["its issue's worker still waits in line, however often its claim is renewed", {}, { issue: [writer(inLine("a"), "2026-12-29T01:30:00Z"), writer(inLine("a"), "2026-12-29T02:45:00Z")] }],
    ["its issue's worker still waits in line, and no other pull request moved since", {}, { issue: [writer(inLine("a"), "2026-12-29T01:30:00Z")], prs: [{ number: 8 }, { state: "CLOSED" }, { body: "See #5" }, { updatedAt: "2026-12-29T01:00:00Z" }] }],
    ["its issue's worker still waits in line since the hand-on", {}, { issue: [{ ...writer(inLine("b", "Handed on by a at 2026-12-29T02:00:00Z: yours\n\n"), "2026-12-29T01:30:00Z"), updatedAt: "2026-12-29T02:00:00Z" }] }],
    ["its issue was released", {}, { issue: [writer(claim("a"), "2026-12-29T01:30:00Z"), writer("Released by a.\n\n<!-- ouro-claim-release: a -->", "2026-12-29T01:40:00Z")] }],
    ["a time that has passed", and(writer("Look again by: 2026-12-29T01:00Z", "2026-12-28T13:00:00Z"))],
    ["a closed replacement", {}, { mentions: [{ state: "CLOSED", body: "Replaces #8" }] }],
    ["one in another repository", {}, { mentions: [{ body: "Replaces #8", repository: { nameWithOwner: "o/other" } }] }],
    ...["Replaces #80. Goes after #8. Replaced by #8 once.", "This replaces the lock that #8 adds", "Not a replacement for #8", "The current history replacement #8 is next.", "Waits for the replacement pull request #8.", "Was replaced by #8.", "#7 (superseded by #8) is closed.", "Superseded: #8 replaces this.", "It never replaced #8.", "It hasn't replaced #8.", "Replaced #8's lock with a queue.", "It hasn't yet replaced #8.", "Superseded\n\n#8 has the fix.", "Replaces o/other#8"].map((body) => [body, {}, { mentions: [{ body }] }]),
  ]) assert.equal(offers(t, dropped(over), opts).length, 2, why);
});

test("a claim on its issue keeps it for as long as what it waits for, and no longer", (t) => {
  // From 3 January 2027, 18:00 UTC, a wait ends at its time, or when the one thing it names ends.
  const now = "2027-01-05T12:00:00Z";
  const waits = (first, on, until, at) => writer(`Claimed by a: ${first}.\n\n${on}\nLook again by: ${until}Z\n\n<!-- ouro-claim: a -->`, at);
  const working = "building this now", inLine = "being handed to a worker, which has yet to say it has started";
  const old = "2027-01-05T06:00:00Z", recent = "2027-01-05T11:00:00Z", later = "2027-01-05T18:00", past = "2027-01-05T11:45";
  const failed = (code) => Object.assign(new Error("x"), { stderr: `gh: no (HTTP ${code})` });
  const open = { state: "open" }, closed = { state: "closed", closed_at: "2027-01-05T08:00:00Z" };
  for (const [why, held, claim, things, at = now] of [
    ["claimed six hours ago, and its wait still runs", true, waits(working, "Waiting for #7", later, old), { "o/r/issues/7": open }],
    ["the same for a worker still to start", true, waits(inLine, "Waiting for #7", later, old), { "o/r/issues/7": open }],
    ["a date, which nothing can end early", true, waits(working, "Waiting for a date: the release", later, old)],
    ["what it names can't be seen", true, waits(working, "Waiting for o/secret#7", later, old), { "o/secret/issues/7": failed(404) }],
    ["the keeper isn't let in", true, waits(working, "Waiting for o/secret#7", later, old), { "o/secret/issues/7": failed(403) }],
    ["the same for one handed out an hour ago that nobody started", true, waits(inLine, "Waiting for o/secret#7", later, recent), { "o/secret/issues/7": failed(404) }],
    ["a repository named in capitals", true, waits(working, "Waiting for O/R#7", later, old), { "o/r/issues/7": open }],
    ["a wait from before these rules, an hour past its time", true, waits(working, "Waiting for #7", "2027-01-03T11:00", "2027-01-03T08:00:00Z"), {}, "2027-01-03T12:30:00Z"],
    ["what it names can't be read now", true, waits(working, "Waiting for #7", later, old), { "o/r/issues/7": failed(500) }],
    ["a run that still goes", true, waits(working, "Waiting for https://github.com/o/r/actions/runs/7", later, old), { "o/r/actions/runs/7": { status: "in_progress", updated_at: now } }],
    ["a wait that ended, but its worker claimed an hour ago", true, waits(working, "Waiting for #7", past, recent)],
    ["what it names is closed", false, waits(working, "Waiting for #7", later, old), { "o/r/issues/7": closed }],
    ["the run is over", false, waits(working, "Waiting for https://github.com/o/r/actions/runs/7", later, old), { "o/r/actions/runs/7": { status: "completed", updated_at: "2027-01-05T08:00:00Z" } }],
    ["its time has passed", false, waits(working, "Waiting for #7", past, old), { "o/r/issues/7": open }],
    ["the same, but what it names can't be read, so it may have ended just before", true, waits(working, "Waiting for #7", past, old), { "o/r/issues/7": failed(500) }],
    ["the same for a worker who never started", true, waits(inLine, "Waiting for #7", "2027-01-03T11:00", "2027-01-03T08:00:00Z"), {}, "2027-01-03T12:30:00Z"],
    ["but not when that time had passed before the claim", false, waits(inLine, "Waiting for #7", "2027-01-03T11:00", "2027-01-03T11:30:00Z"), {}, "2027-01-03T12:30:00Z"],
    ["an old wait that is over hides no newer one, for a worker still to start", true,
      [waits(inLine, "Waiting for #7", "2027-01-03T12:00", "2027-01-03T11:00:00Z"), waits(inLine, "Waiting for #7\nChecked: still open", "2027-01-03T13:00", "2027-01-03T12:10:00Z")], { "o/r/issues/7": open }, "2027-01-03T12:30:00Z"],
    ["it waits for the dropped pull request itself", false, waits(working, "Waiting for #8", later, old)],
    ["it waits for its own issue", false, waits(working, "Waiting for #5", later, old)],
    ["handed out an hour ago, nobody started, and its wait ended", false, waits(inLine, "Waiting for #7", past, recent), { "o/r/issues/7": open }],
    ["the same, as what it names closed since", true, waits(inLine, "Waiting for #7", later, recent), { "o/r/issues/7": { state: "closed", closed_at: "2027-01-05T11:10:00Z" } }],
    ["the same, as it had closed before that", false, waits(inLine, "Waiting for #7", later, recent), { "o/r/issues/7": { state: "closed", closed_at: "2027-01-05T10:50:00Z" } }],
  ]) {
    const logs = [], results = [];
    assert.equal(offers(t, dropped(), { now: at, issue: [].concat(claim), things, results, log: (m) => logs.push(m) }).length, held ? 0 : 2, why);
    assert.equal(logs.some((m) => /didn't offer .*#5 has a live claim/.test(m)), held, `${why}: ${logs}`);
    assert.ok(!logs.some((m) => /failed on|::warning/.test(m)), `${why}: ${logs}`);
  }
  // A claim's text and its edits, oldest first: a wait for the dropped pull request still counts for what a later time needs.
  const edits = (...list) => inGit(...list.map(([on, until, at, checked], i) => [`${i ? "ouro-claim says it\n" : ""}Claimed by a: ${working}.\n\nWaiting for ${on}\nLook again by: ${until}Z\n${checked ? `Checked: ${checked}\n` : ""}\n<!-- ouro-claim: a -->`, at]));
  for (const [why, held, commits] of [
    ["a time the dropped pull request's wait had already earned", true, edits(["#7", "2027-01-05T10:00", "2027-01-05T05:00:00Z"], ["#8", later, "2027-01-05T05:30:00Z", "CI is green"], ["#7", later, old, "CI is green"])],
    ["a later time with nothing checked, after a wait for the dropped pull request", false, edits(["#8", "2027-01-05T10:00", "2027-01-05T05:00:00Z"], ["#7", later, old])],
  ]) assert.equal(offers(t, dropped(), { now, refs: { 5: commits }, things: { "o/r/issues/7": open } }).length, held ? 0 : 2, why);
  // Two dropped pull requests whose issue waits for the same thing ask about it once.
  const reads = [];
  offers(t, [dropped(), dropped({ id: "two", number: 18 })], { now, issue: [waits(working, "Waiting for #7", later, old)], things: { "o/r/issues/7": open }, reads });
  assert.equal(reads.filter(([query]) => query === "GET /repos/o/r/issues/7").length, 1);
  // A rate limit says nothing about the claim, so nothing is offered and the next pass tries again.
  const slowed = [];
  const secondary = { "o/r/issues/7": Object.assign(new Error("x"), { stderr: "gh: You have exceeded a secondary rate limit (HTTP 403)" }) };
  assert.deepEqual(offers(t, dropped(), { now, issue: [waits(working, "Waiting for #7", later, old)], things: secondary, log: (m) => slowed.push(m) }), []);
  assert.match(slowed.join("\n"), /secondary rate limit.*the next tick tries again/);
  const logs = [];
  const limited = { "o/r/issues/7": Object.assign(new Error("x"), { stderr: "gh: API rate limit exceeded (HTTP 403)" }) };
  assert.deepEqual(offers(t, dropped(), { now, issue: [waits(working, "Waiting for #7", later, old)], things: limited, log: (m) => logs.push(m) }), []);
  assert.match(logs.join("\n"), /rate limit is exhausted/);
});

test("an existing offer pauses for a live issue claim or an open dependency and returns when they clear", (t) => {
  const claim = writer("Claimed by issue-worker: building this now.\n\n<!-- ouro-claim: issue-worker -->", "2026-12-29T03:10:00Z");
  const release = writer("Released by issue-worker.\n\n<!-- ouro-claim-release: issue-worker -->", "2026-12-29T03:20:00Z");
  const offered = (...more) => dropped({ ...and(offerNote, ...more), ...offeredBy("2026-12-29T03:05:00Z") });
  const run = (pr, options) => offers(t, pr, { now: "2026-12-29T03:20:00Z", ...options }).map(([op]) => op);
  assert.deepEqual(run(offered(), { issue: [claim] }), ["addComment", "removeLabelsFromLabelable"], "a live linked-issue claim withdraws an existing offer");
  assert.deepEqual(run(offered(), { issue: Object.assign(new Error("unreadable"), { stderr: "HTTP 403" }) }), ["addComment", "removeLabelsFromLabelable"], "an unreadable blocker state pauses an existing offer");
  const ended = (...more) => dropped({
    ...and(offerNote, keeperSaid("Offer paused.\n\n<!-- ourostack:rearm-merges:paused -->", "2026-12-29T03:05:30Z"), ...more),
    labels: { nodes: [] },
    unlabelled: { nodes: [{ createdAt: "2026-12-29T03:06:00Z", actor: { login: "ouro-merge-keeper" }, label: { name: "dev-box" } }] },
  });
  assert.deepEqual(run(ended(), { issue: [claim, release] }), ["addLabelsToLabelable", "addComment"], "a released claim lets the still-needed PR return");
  assert.deepEqual(run(ended(), { issue: [writer(claim.body, "2026-12-29T00:00:00Z")] }), ["addLabelsToLabelable", "addComment"], "a lapsed claim lets the still-needed PR return");
  assert.deepEqual(run(dropped({
    ...and(offerNote),
    labels: { nodes: [] },
    unlabelled: { nodes: [{ createdAt: "2026-12-29T03:06:00Z", actor: { login: "somebody" }, label: { name: "dev-box" } }] },
  }), { issue: [claim, release] }), [], "a manual label removal is not a keeper pause");

  const dependency = writer("Released by devbox-r-8-r1: Unfinished: implementation remains (#7).\n\nLook again by: 2026-12-29T10:00Z\n\n<!-- ouro-claim-release: devbox-r-8-r1 -->", "2026-12-29T03:10:00Z");
  assert.deepEqual(run(offered(dependency), { dependencies: { 7: "OPEN" } }), ["addComment", "removeLabelsFromLabelable"], "an open prerequisite withdraws an existing offer");
  assert.deepEqual(run(ended(dependency), { dependencies: { 7: "CLOSED" } }), ["addLabelsToLabelable", "addComment"], "a closed prerequisite lets the still-needed PR return");
  assert.deepEqual(run(ended(dependency), { dependencies: { 7: "MERGED" } }), ["addLabelsToLabelable", "addComment"], "a merged pull-request prerequisite lets the PR return");
  assert.deepEqual(run(ended(dependency), { dependencies: { 7: "OPEN" } }), [], "a paused offer stays paused while its prerequisite is open");

  assert.deepEqual(run(offered(boxClaim("2026-12-29T03:06:00Z")), {}), [], "a worker who stopped halfway leaves the offer for the next box");
});

test("standing blockers are checked once in six ticks; new offers are checked every tick", (t) => {
  const start = Date.parse("2026-12-29T04:00:00Z");
  const dependency = writer("Released by devbox-r-8-r1: Unfinished: work remains (#7).\n\n<!-- ouro-claim-release: devbox-r-8-r1 -->", "2026-12-29T03:10:00Z");
  const prs = Array.from({ length: 12 }, (_, n) => dropped({ id: `p${n}`, number: 60 + n, body: `Fixes #${100 + n}`, ...and(offerNote, dependency), ...offeredBy("2026-12-29T03:05:00Z") }));
  const freshDependency = writer(dependency.body.replace("#7", "#17"), dependency.createdAt);
  const fresh = dropped({ id: "fresh", number: 999, body: "Fixes #501", ...and(freshDependency) });
  let reads = [];
  const writes = recordMutations(t, (query, vars) => {
    reads.push([query, vars]);
    if (query.startsWith("GET ")) throw Object.assign(new Error("not found"), { stderr: "Not Found (HTTP 404)" });
    if (query.includes("label(name")) return { repository: { label: { id: "L" } } };
    if (query.includes("issueOrPullRequest")) return { repository: { issueOrPullRequest: { state: "CLOSED" } } };
    if (query.includes("issue(number")) return { repository: { issue: { comments: { nodes: [] } } } };
    return { node: { timelineItems: { nodes: [] } } };
  });
  const seen = new Map(prs.map((pr) => [pr.number + 40, 0]));
  for (let tick = 0; tick < 6; tick++) {
    reads = [];
    writes.length = 0;
    offerDropped([...prs, fresh], { now: start + tick * 600000, repos: ["o/r"], log: () => {} });
    const issues = reads.filter(([q]) => q.includes("issue(number") && q.includes("comments(last:100")).map(([, v]) => v.n);
    for (const n of issues.filter((n) => seen.has(n))) seen.set(n, seen.get(n) + 1);
    assert.equal(issues.filter((n) => seen.has(n)).length, 2, `two standing issues in tick ${tick}`);
    assert.ok(issues.includes(501), `new offer's issue is checked in tick ${tick}`);
    assert.ok(reads.some(([q]) => q.startsWith("GET ") && q.includes("/999&")), `new offer's claim is checked in tick ${tick}`);
    assert.ok(reads.some(([q, vars]) => q.includes("issueOrPullRequest") && vars.n === 17), `new offer's prerequisite is checked in tick ${tick}`);
    assert.ok(reads.some(([q, vars]) => q.includes("CROSS_REFERENCED") && vars.id === "fresh"), `new offer's replacements are checked in tick ${tick}`);
    assert.ok(writes.some(([op, vars]) => op === "addLabelsToLabelable" && vars.id === "fresh"));
  }
  assert.deepEqual([...seen.values()], Array(12).fill(1));
});

test("pull-request dependency reads do not fail the keeper, and shared blockers are read once per tick", (t) => {
  const dependency = writer("Released by devbox-r-8-r1: Unfinished: work remains (#7).\n\n<!-- ouro-claim-release: devbox-r-8-r1 -->", "2026-12-29T03:10:00Z");
  const prs = Array.from({ length: 70 }, (_, n) => dropped({ id: `p${n}`, number: 84 + 6 * n, ...and(offerNote, dependency), ...offeredBy("2026-12-29T03:05:00Z") }));
  const reads = [];
  const results = [];
  const writes = offers(t, prs, { reads, results, dependencies: { 7: "OPEN" } });
  assert.equal(results[0].failed, 0, "pull-request dependencies do not fail the keeper");
  assert.equal(writes.filter(([op]) => op === "removeLabelsFromLabelable").length, 70);
  assert.equal(writes.filter(([op, vars]) => op === "addComment" && vars.b.includes("<!-- ourostack:rearm-merges:paused -->")).length, 70, "blocker withdrawals record their reason");
  assert.equal(reads.filter(([q]) => q.includes("issueOrPullRequest")).length, 1);
  assert.equal(reads.filter(([q]) => q.includes("comments(last:100")).length, 1);
  assert.equal(reads.filter(([q]) => q.startsWith("GET ")).length, 1);
  assert.equal(reads.filter(([q]) => q.includes("CROSS_REFERENCED")).length, 0, "standing offers only need claim and dependency checks");
  const second = [];
  offers(t, prs.slice(0, 1), { reads: second, dependencies: { 7: "MERGED" } });
  assert.equal(second.filter(([q]) => q.includes("issueOrPullRequest")).length, 1, "a new tick reads fresh state");
  const unreadable = [];
  offers(t, prs, { reads: unreadable, issue: Object.assign(new Error("unreadable"), { stderr: "HTTP 403" }) });
  assert.equal(unreadable.filter(([q]) => q.includes("comments(last:100")).length, 1, "failed shared reads are cached too");
});

// One the queue dropped at that time.
const droppedOn = (at, over = {}) => dropped({
  timelineItems: { nodes: [{ createdAt: at }] }, lastMove: { nodes: [{ __typename: "RemovedFromMergeQueueEvent", createdAt: at, actor: { login: "ouro-merge-keeper" } }] }, ...over,
});

test("a release by whoever pushed ends the quiet hour, unless somebody else may be there (#1494)", (t) => {
  const claim = (name, more = "building this now.") => `Claimed by ${name}: ${more}\n\n<!-- ouro-claim: ${name} -->`;
  const released = (name, more = "") => `Released by ${name}: settled.${more}\n\n<!-- ouro-claim-release: ${name} -->`;
  const pushed = { commits: { nodes: [{ commit: { oid: "n", committedDate: "2026-12-29T02:30:00Z" } }] } };
  const gone = [[claim("a"), "2026-12-29T02:10:00Z"], [released("a"), "2026-12-29T02:35:00Z"]];
  const look = (over = {}, refs = gone, opts = {}) => offers(t, dropped({ ...pushed, ...over }), { refs: { 8: inGit(...refs) }, ...opts }).length;
  const armed = (createdAt) => ({ lastArmed: { nodes: [{ createdAt, actor: { login: "somebody" } }] } });
  assert.equal(look(), 2);
  assert.equal(look(armed("2026-12-29T02:31:00Z")), 2);
  assert.equal(look(and(writer("Settled, and set to merge itself.", "2026-12-29T02:32:00Z"))), 2, "its worker's own last word");
  assert.equal(look(and(...gone.map(([body, at]) => writer(body, at))), []), 2, "in comments");
  const log = [];
  for (const [why, ...args] of [
    ["released before the push", {}, [gone[0], [released("a"), "2026-12-29T02:29:00Z"]]],
    ["auto-merge was turned on after the release", armed("2026-12-29T02:40:00Z")],
    ["somebody else has it", {}, [...gone, [claim("b"), "2026-12-29T02:40:00Z"]]],
    ["released by one that didn't have it", {}, [gone[0], [released("b"), "2026-12-29T02:35:00Z"]]],
    ["somebody wrote after the release", and(writer("I'll take this one.", "2026-12-29T02:40:00Z"))],
    ["another account wrote before it", and({ ...writer("I'm on this.", "2026-12-29T02:32:00Z"), author: { login: "another" } })],
    ["it's to be looked at later", {}, [gone[0], [released("a", "\nLook again by: 2026-12-29T09:00Z"), "2026-12-29T02:35:00Z"]]],
    ["only the script released it", {}, [[claim("conflict-script"), "2026-12-29T02:32:00Z"], [released("conflict-script"), "2026-12-29T02:35:00Z"]]],
    ["a search for a worker found none", {}, [[claim("a", "being handed to a worker, which has yet to say it has started."), "2026-12-29T02:32:00Z"], [released("a"), "2026-12-29T02:35:00Z"]]],
  ]) assert.equal(look(...args, ...(args.length > 1 ? [] : [gone]), { log: (line) => log.push(`${why}: ${line}`) }), 0, why);
  const unread = Object.assign(new Error("x"), { stderr: "gh: Bad Gateway (HTTP 502)" });
  const results = [];
  const others = [6, 7].map((number) => dropped({ ...pushed, id: `p${number}`, number }));
  assert.equal(offers(t, [...others, dropped()], { refs: { 6: unread, 7: unread }, results }).length, 2, "two that can't be read don't keep another from its offer");
  assert.deepEqual(results, [{ offered: 1, failed: 0 }]);
  assert.match(log.join("\n"), /wrote after the release: didn't look at .*somebody wrote on it/);
  assert.match(log.join("\n"), /before the push: didn't look at .*touched in the last hour/);
});

test("one that failed its own tests and then conflicts is offered with both said, once, and the log says why another is passed over (#1411)", (t) => {
  const failed = and(keeperSaid("<!-- ourostack:rearm-merges:own-tests -->", "2026-12-29T01:59:58Z"));
  const now = "2026-12-29T04:05:00Z";
  for (const mergeMethod of ["MERGE", "REBASE"]) {
    const [, [, { b }]] = offers(t, dropped({ ...failed, mergeQueue: { configuration: { mergeMethod } } }), { now });
    assert.match(b, /^\*\*This is out of the merge queue because its own tests failed there.*also makes sure that what failed there passes now, and then runs `gh ouro-pr merge https:\/\/github\.com\/o\/r\/pull\/8`/);
    assert.doesNotMatch(b, /turns auto-merge back on/, mergeMethod);
  }
  const given = (over) => offers(t, dropped({ ...failed, ...offeredBy("2026-12-29T04:05:00Z"), mergeable: "MERGEABLE", ...over }), { now: "2026-12-29T09:00:00Z" });
  assert.deepEqual(given(), [], "its conflict is gone, its failure isn't");
  assert.equal(given(offeredBy("2026-12-29T01:30:00Z")).length, 1, "offered in the queue, for a conflict that is gone");
  const answered = { comments: { totalCount: 3, nodes: [...failed.comments.nodes, writer("Fixing that test now.", "2026-12-29T02:50:00Z")] } };
  assert.deepEqual(offers(t, dropped(answered), { now }), [], "its writer answered less than two hours ago");
  assert.equal(given({ commits: { nodes: [{ commit: { oid: "n", committedDate: "2026-12-29T05:00:00Z" } }] } }).length, 1, "somebody pushed, so the offer ends");
  const why = (over, at = now) => { const logs = []; offers(t, dropped(over), { now: at, log: (line) => logs.push(line) }); return logs.join("\n"); };
  assert.match(why({ labels: { nodes: [{ name: "hold" }] } }), /didn't look at o\/r#8: it's labelled as on hold/);
  assert.match(why({ assignees: { totalCount: 1 } }), /o\/r#8: it's assigned/);
  assert.match(why(failed, "2026-12-29T03:30:00Z"), /o\/r#8: it failed its own tests, and its writer may still be there/);
  assert.match(why(and(writer("Look again by: 2026-12-29T09:00Z", "2026-12-28T13:00:00Z"))), /o\/r#8: it's to be looked at later/);
});

test("every one that nobody has is offered, urgent ones first, then the longest wait, ten in a run (#1346)", (t) => {
  const now = "2026-12-29T20:00:00Z";
  const given = (list) => offers(t, list, { now }).filter(([op]) => op === "addLabelsToLabelable").map(([, v]) => v.id);
  const at = (n) => droppedOn(`2026-12-29T${String(n).padStart(2, "0")}:00:00Z`, { id: `h${n}`, joined: { nodes: [] } });
  const urgent = { ...at(18), id: "urgent", labels: { nodes: [{ name: "priority" }] } };
  assert.deepEqual(given([at(9), at(3), at(15), urgent, at(6)]), ["urgent", "h3", "h6", "h9", "h15"], "the middle one waits for neither end");
  const many = [12, 11, 10, 9, 8, 7, 6, 5, 4, 3, 2].map(at);
  assert.deepEqual(given([...many, urgent]), ["urgent", "h2", "h3", "h4", "h5", "h6", "h7", "h8", "h9", "h10"]);
  const out = many.map((pr) => ({ ...pr, id: `out-${pr.id}`, ...offeredBy("2026-12-29T19:50:00Z") }));
  assert.deepEqual(given([...out, at(13)]), ["h13"], "however many offers wait for a box already");
  const claim = writer("Claimed by a: building this now.\n\n<!-- ouro-claim: a -->", "2026-12-28T12:00:00Z");
  assert.deepEqual(given([...many.map((pr) => ({ ...pr, ...and(claim) })), at(13)]), ["h13"], "taken ones use up none of the ten");
});

test("one that GitHub can't answer for doesn't keep those behind it from an offer, but two end the pass (#1346)", (t) => {
  const bad = Object.assign(new Error("x"), { stderr: "gh: HTTP 502" });
  const at = (n) => droppedOn(`2026-12-29T02:0${n}:00Z`, { id: `h${n}`, number: 80 + n, body: "" });
  const given = (refs) => offers(t, [1, 2, 3, 4].map(at), { now: "2026-12-29T09:00:00Z", refs }).filter(([op]) => op === "addLabelsToLabelable").map(([, v]) => v.id);
  assert.deepEqual(given({ 81: bad }), ["h2", "h3", "h4"]);
  assert.deepEqual(given({ 81: bad, 83: bad }), ["h2"]);
});

test("turning auto-merge on doesn't send a dropped PR to the back (#1346)", (t) => {
  const armed = (at) => ({ autoMergeRequest: { mergeMethod: "REBASE" }, lastMove: { nodes: [{ __typename: "AutoMergeEnabledEvent", createdAt: at }] }, lastArmed: { nodes: [{ createdAt: at, actor: { login: "somebody" } }] } });
  const given = (list) => offers(t, list, { now: "2026-12-29T09:00:00Z" }).filter(([op]) => op === "addLabelsToLabelable").map(([, v]) => v.id);
  const first = (over) => droppedOn("2026-12-29T02:00:00Z", { id: "first", ...armed("2026-12-29T06:00:00Z"), ...over });
  const second = droppedOn("2026-12-29T04:00:00Z", { id: "second" });
  assert.deepEqual(given([second, first()]), ["first", "second"]);
  assert.deepEqual(given([second, first({ joined: { nodes: [{ createdAt: "2026-12-29T05:00:00Z" }] } })]), ["second", "first"], "it has been back in the queue since that drop");
});

test("a dropped PR that heard of its conflict while it was queued is offered at once, with the settled branch in mind (#1156)", (t) => {
  const told = and(clashNote("7", "2026-12-29T01:30:00Z"));
  const soon = { now: "2026-12-29T02:05:00Z" };
  assert.match(offers(t, dropped(told), soon)[1][1].b, /already settled, and it was made from this pull request's newest commit/);
  assert.doesNotMatch(offers(t, dropped())[1][1].b, /already settled/);
  assert.match(offers(t, dropped({ ...told, mergeQueue: { configuration: { mergeMethod: "MERGE" } } }), soon)[1][1].b, /already settled, its last commit shows how/);
  const busy = (at) => dropped(and(clashNote("7", "2026-12-29T01:30:00Z"), writer("Settling this now.", at)));
  assert.deepEqual(offers(t, busy("2026-12-29T01:50:00Z"), soon), [], "the writer answered while it was still queued");
  assert.equal(offers(t, busy("2026-12-29T01:04:00Z"), soon).length, 2, "said more than an hour ago");
});

// Dropped at 02:00, then settled and armed again by its writer at 02:20, and main moved after that (ouroboros#5776).
const armedAgain = (over = {}) => dropped({
  autoMergeRequest: { mergeMethod: "REBASE" }, commits: { nodes: [{ commit: { oid: "n", committedDate: "2026-12-29T02:15:00Z" } }] },
  lastMove: { nodes: [{ __typename: "AutoMergeEnabledEvent", createdAt: "2026-12-29T02:20:00Z" }] }, lastArmed: { nodes: [{ createdAt: "2026-12-29T02:20:00Z", actor: { login: "somebody" } }] }, ...over,
});

test("one that conflicts out of the queue with auto-merge on is offered once nobody has touched it for an hour", (t) => {
  const late = { now: "2026-12-29T03:21:00Z" };
  assert.deepEqual(offers(t, armedAgain(), { now: "2026-12-29T03:19:00Z" }), [], "its writer was here less than an hour ago");
  const writes = offers(t, armedAgain(), late);
  assert.deepEqual(writes.map(([op]) => op), ["addLabelsToLabelable", "addComment"]);
  assert.match(writes[1][1].b, /can't get into the merge queue, even with auto-merge on/);
  assert.doesNotMatch(writes[1][1].b, /queue dropped/, "the queue may never have had it");
  assert.match(offers(t, armedAgain({ mergeQueue: { configuration: { mergeMethod: "MERGE" } } }), late)[1][1].b, /Auto-merge is on already/);
  assert.equal(offers(t, armedAgain(and(keeperSaid("<!-- ourostack:rearm-merges:offered -->", "2026-12-29T01:00:00Z"))), late).length, 2, "offered before the last push, which is news");
  assert.equal(offers(t, armedAgain({ lastArmed: { nodes: [{ createdAt: "2026-12-29T02:20:00Z", actor: { login: "ouro-merge-keeper" } }] } }), { now: "2026-12-29T03:16:00Z" }).length, 2, "the keeper turned it on, which is nobody at work");
  assert.equal(offers(t, armedAgain(and(writer("[The issue records the conflict](https://github.com/o/r/issues/5).\n\n<!-- ouro-drain-status: ourostack-tooling-drain -->", "2026-12-29T03:18:00Z"))), late).length, 2, "a drain's note minutes ago (ouroboros#5776)");
  const old = and(keeperSaid("<!-- ourostack:rearm-merges:offered -->", "2026-12-29T02:30:00Z"));
  const ended = (login) => ({ unlabelled: { nodes: [{ createdAt: "2026-12-29T02:50:00Z", actor: { login }, label: { name: "dev-box" } }] } });
  assert.equal(offers(t, armedAgain({ ...old, ...ended("ouro-merge-keeper") }), late).length, 2, "the conflict went away, and a new one came");
  assert.deepEqual(offers(t, armedAgain({ ...old, ...ended("somebody") }), late), [], "a worker who took the label off had a reason");
  assert.equal(offers(t, armedAgain({ ...old, commits: { nodes: [{ commit: { oid: "n", committedDate: "2026-12-29T02:40:00Z" } }] } }), { now: "2026-12-29T03:41:00Z" }).length, 2, "a push is news, even with no move since");
  const armedTwice = { lastArmed: { nodes: ["2026-12-29T01:00:00Z", "2026-12-29T02:50:00Z"].map((createdAt) => ({ createdAt, actor: { login: "somebody" } })) } };
  assert.deepEqual(offers(t, armedAgain(armedTwice), late), [], "the last time it was turned on counts");
  for (const [why, over, opts] of [
    ["offered since", and(keeperSaid("<!-- ourostack:rearm-merges:offered -->", "2026-12-29T02:30:00Z"))],
    ["somebody said something", and(writer("Settling this again.", "2026-12-29T02:50:00Z"))],
    ["claimed", and(writer("Claimed by a: building this now.\n\n<!-- ouro-claim: a -->", "2026-12-29T02:10:00Z"))],
    ["on hold", and(writer("Waiting on a look, because it's new", "2026-12-28T13:00:00Z"))],
    ["its issue has a live claim", {}, { issue: [writer("Claimed by a: building this now.\n\n<!-- ouro-claim: a -->", "2026-12-29T01:30:00Z")] }],
    ["no conflict", { mergeable: "MERGEABLE" }],
    ["a draft", { isDraft: true }],
    ["a repository without a queue", { mergeQueue: null }],
    ["still queued, which has rules of its own", { isInMergeQueue: true }],
    ["Dependabot settles its own", { author: { login: "dependabot" } }],
    ["Ouro Current settles its own", { author: { login: "ouro-current" } }],
  ]) assert.deepEqual(offers(t, armedAgain(over), { ...late, ...opts }), [], why);
});

// #1156: #8 joined the queue at 02:00, behind #7, which it conflicts with. The keeper says so at 03:05.
const behindOne = (over = {}) => dropped({
  mergeable: "UNKNOWN", isInMergeQueue: true, comments: { totalCount: 0, nodes: [] },
  lastMove: { nodes: [{ __typename: "AddedToMergeQueueEvent", createdAt: "2026-12-29T02:00:00Z" }] }, joined: { nodes: [{ createdAt: "2026-12-29T02:00:00Z" }] }, ...over,
});
const clash = (numbers = [7]) => ({ clashes: new Map([["out", numbers]]), due: new Map([["out", numbers]]) });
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
  assert.doesNotMatch(text, /^Waiting on|Look again by/im);
  const [queued, merged] = text.split("**Once #7 has merged:**");
  assert.doesNotMatch(queued, /force/, "nobody pushes to it while it's queued");
  assert.match(merged, /Finish the cherry-pick, check that `git diff origin\/main\.\.\.<new branch>` shows this one's whole change and nothing else/, "an unfinished one would leave the pull request empty");
  assert.match(merged, /If you pushed this pull request's last commit yourself, or hold its claim, keep it\.\*\* Never name any other commit in the lease unless all of its change is in what you push: a commit you only fetched isn't yours, even under our shared account's name\. Wait until it's out of the queue.*`git push --force-with-lease=<this one's branch>:<the commit you last pushed there, or the one it was at right after you claimed it> origin <new branch>:<this one's branch>`[^]*If it's neither, claim it first,\*\* and right after that read which commit its branch is at.*If the new branch wasn't made from that commit, settle it again from there[^]*If the push is refused:\*\* If that push is refused as stale.*Open a replacement only if GitHub won't let you push to this one's branch at all.*`Replaces #8`.*close this one without a comment/, "keeping it comes before replacing it");
  assert.match(tell(behindOne(), [5, 6, 7]).writes[0][1].b, /conflicts with #5, #6 and #7, ahead of it.*one of them merges/);
  assert.deepEqual(tell(behindOne(says(clashNote()))).writes, []);
  assert.deepEqual(tell(behindOne(says(clashNote("6,7")))).writes, []);
  assert.equal(tell(behindOne(says(clashNote("6")))).writes.length, 1, "another one jumped ahead");
  assert.equal(tell(behindOne(says(clashNote("7", "2026-12-29T01:00:00Z")))).writes.length, 1, "it left and joined again since");
  assert.deepEqual(tell(behindOne({ isInMergeQueue: false })).writes, [], "it left while this ran");
  assert.deepEqual(tell(behindOne(), [7], { dryRun: true }), { told: ["out"], writes: [] });

  const many = Array.from({ length: 25 }, (_, i) => behindOne({ id: `n${i}` }));
  many.push(behindOne({ id: "urgent", labels: { nodes: [{ name: "priority" }] } }));
  const writesAll = recordMutations(t, () => assert.fail("no reads"));
  sayClashes(many, new Map(many.map((pr) => [pr.id, [7]])), { log: () => {} });
  assert.deepEqual([writesAll.length, writesAll[0][1].id], [20, "urgent"], "the next run tells the others");
});

test("only a conflict that is worth settling now is offered (#1156)", () => {
  const urgent = { labels: { nodes: [{ name: "priority" }] } };
  const at = (id, number, state, over = {}, more = {}) => ({ repo: "o/r", state, pullRequest: { id, number, ...more }, ...over });
  const queue = [at("moved", 1, "QUEUED", { jump: true }), at("built", 2, "AWAITING_CHECKS"), at("plain", 3, "QUEUED"), at("fix", 4, "QUEUED", {}, urgent),
    at("a", 5, "QUEUED", {}, urgent), at("other", 7, "AWAITING_CHECKS", { repo: "o/other" }), at("b", 6, "UNMERGEABLE"),
    at("q", 8, "QUEUED", {}, { labels: { nodes: [{ name: "fixes-the-queue" }] } })];
  const due = (id, numbers) => dueNow(queue.map((e) => e.pullRequest), queue, new Map([[id, numbers]])).get(id);
  assert.deepEqual([[1], [2], [4], [3, 4]].map((numbers) => due("a", numbers)), [[1], [2], [4], [4]], "without the ordinary one it goes past");
  assert.deepEqual([due("q", [4]), due("q", [2, 4])], [undefined, [2]], "a fix for the queue goes past other urgent ones");
  assert.equal(due("a", [3]), undefined, "it goes past an ordinary one, which is redone instead");
  assert.equal(due("a", [7]), undefined, "another repository's");
  assert.deepEqual(due("plain", [1, 2, 4]), [2], "only the one being built is about to merge");
  assert.equal(due("plain", [1, 4]), undefined, "neither is being built, so it may come to nothing");
  assert.equal(due("plain", [7]), undefined, "that one is built in another repository");
  assert.deepEqual([[3], [2, 3]].map((numbers) => due("b", numbers)), [[3], [2]], "GitHub couldn't build it");
});

test("a conflict that isn't due isn't offered, and an offer ends once nothing ahead conflicts (#1156)", (t) => {
  const far = { clashes: new Map([["out", [7]]]), told: new Set(["out"]) };
  assert.deepEqual(offers(t, behindOne(), far), []);
  assert.equal(offers(t, behindOne(says(clashNote("7", "2026-12-29T02:10:00Z"))), clash()).length, 2, "told earlier, due now");
  const offered = behindOne({ ...says(clashNote("7", "2026-12-29T02:10:00Z")), ...offeredBy("2026-12-29T02:10:01Z") });
  assert.deepEqual(offers(t, offered, { clear: new Set(["out"]) }).map(([op]) => op), ["removeLabelsFromLabelable"]);
});

test("a conflict that only one of the two looks found still counts (#1156)", () => {
  const queue = [[1], [2], [3], [4], [5, "a"], [6, "b"]].map(([number, id]) => ({ repo: "o/r", pullRequest: { number, id } }));
  const both = bothLooks({ clashes: new Map([["a", [1, 2]]]), clear: new Set(["b", "c"]) }, new Map([["a", [2, 3]], ["b", [4]]]), queue);
  assert.deepEqual([[...both.clashes], [...both.clear]], [[["a", [1, 2, 3]], ["b", [4]]], ["c"]]);
});

test("every queued PR is tested against all of those ahead, before GitHub has looked at it (#1156)", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "keeper-origin-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const git = (...args) => execFileSync("git", ["-C", dir, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  git("init", "-q");
  git("config", "user.name", "Test");
  git("config", "user.email", "test@example.com");
  git("config", "uploadpack.allowFilter", "true");
  git("config", "uploadpack.allowAnySHA1InWant", "true");
  const commit = (files) => {
    for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, name), text);
    git("add", ".");
    git("commit", "-qm", "c");
    return git("rev-parse", "HEAD");
  };
  const old = commit({ a: "0", b: "0", c: "0", "d é": "0", e: "0" });
  const base = commit({ e: "main" });
  git("update-ref", "refs/heads/main", base);
  let number = 0;
  const pr = (files, state = "QUEUED", from = base) => {
    git("checkout", "-q", "--detach", from);
    const headRefOid = commit(files);
    git("update-ref", `refs/pull/${++number}/head`, headRefOid);
    return entry({ baseOid: base, queueMethod: "REBASE", state }, { id: `P${number}`, number, mergeable: "UNKNOWN", headRefOid });
  };
  const queue = [
    pr({ a: "1" }, "AWAITING_CHECKS"),
    pr({ a: "2" }, "AWAITING_CHECKS"), // GitHub is building it, so it's left alone whatever this finds
    pr({ b: "3" }),
    pr({ a: "4", b: "4", c: "4" }), // conflicts with #1 to #3, so GitHub will build without it
    pr({ c: "5" }), // conflicts only with #4
    pr({ "d é": "6" }),
    pr({ "d é": "7", c: "7" }), // conflicts with #4, #5 and #6
    pr({ e: "8" }, "QUEUED", old), // conflicts with main
    pr({ f: "9" }),
  ];
  const run = (entries, opts) => {
    const logs = [];
    const { clashes, clear, onBase, fits } = queueClashes(entries, { token: "", remote: () => `file://${dir}`, log: (m) => logs.push(m), ...opts });
    return { clashes: [...clashes], clear: [...clear], onBase: [...onBase].sort(), fits: [...fits], logs };
  };
  const { clashes, clear, onBase, logs } = run(queue);
  assert.deepEqual(clashes, [["P4", [1, 2, 3]], ["P7", [5, 6]]]);
  assert.deepEqual(clear, ["P3", "P6", "P9"]);
  assert.deepEqual(onBase, ["P3", "P4", "P5", "P6", "P7", "P9"]);
  assert.match(logs[0], /9 queued, \d+ pairs tested/);
  const [, ...rest] = queue;
  const moved = [rest[0], queue[8], queue[6], ...rest.filter((e) => ![queue[6], rest[0], queue[8]].includes(e))];
  assert.ok(run(moved).clashes.some(([id, by]) => id === "P5" && by.includes(7)), "one that was moved ahead later is caught too");
  const none = run(queue, { budget: 0 });
  assert.deepEqual([none.clashes, none.clear, none.onBase], [[], [], []], "out of time says nothing about any of them");
  assert.match(none.logs[0], /couldn't test/);

  // GitHub marked eleven of ouroboros's 19 at once on 1 January 2027, and the keeper said of each that it conflicts with nothing ahead. 25 minutes later four of those merged and five were dropped.
  const marked = (...ns) => ns.map((n) => ({ ...queue[n - 1], state: "UNMERGEABLE" }));
  assert.deepEqual(run(marked(3, 4, 5)).clashes, [["P4", [3]]], "nothing but the mark is in #3's way, so it may still merge; #4 can't be built on it, so #5 isn't told of #4");
  assert.deepEqual(run([...marked(3), queue[3], queue[4]]).clashes, [["P4", [3]]], "nor while GitHub hasn't looked at #4 yet");
  const late = pr({ e: "late" });
  assert.deepEqual(run([...marked(8), late]).clashes, [], "one that conflicts with main is in nobody's way");
  assert.deepEqual(run(marked(3, 4)).fits, ["P3"]);
  const leaving = run([...marked(3), queue[3], queue[4]], { leaves: (e) => e.pullRequest.number === 3 });
  assert.deepEqual([leaving.clashes, leaving.fits], [[["P5", [4]]], ["P4"]], "this run takes #3 out, so #4 isn't told of it, and #5 is told of #4");

  // One with nothing in it, and one whose history has nothing in common with the others, don't hide what is behind them.
  git("checkout", "-q", "--detach", base);
  git("commit", "-q", "--allow-empty", "-m", "empty");
  git("update-ref", `refs/pull/${++number}/head`, "HEAD");
  const empty = entry({ baseOid: base, queueMethod: "REBASE", state: "QUEUED" }, { id: "empty", number, mergeable: "UNKNOWN", headRefOid: git("rev-parse", "HEAD") });
  git("checkout", "-q", "--orphan", "alone");
  const alone = commit({ a: "alone" });
  git("update-ref", `refs/pull/${++number}/head`, alone);
  const strange = entry({ baseOid: base, queueMethod: "REBASE", state: "QUEUED" }, { id: "alone", number, mergeable: "UNKNOWN", headRefOid: alone });
  const odd = run([queue[0], empty, strange, queue[2], queue[3]]);
  assert.deepEqual(odd.clashes, [["P4", [1, 3]]]);
  assert.ok(odd.clear.includes("empty"));
  assert.deepEqual(run([queue[0], { ...strange, state: "UNMERGEABLE" }]).fits, ["P1"], "GitHub's mark stands when nothing here could test it");

  // A base with two roots, and a PR from each: Git stops at that pair, and what comes after it is still tested.
  git("checkout", "-q", "--detach", base);
  git("merge", "-q", "--no-edit", "--allow-unrelated-histories", "-X", "ours", alone);
  const twoRoots = git("rev-parse", "HEAD");
  git("update-ref", "refs/heads/main", twoRoots);
  const stops = [pr({ z: "1" }), pr({ z: "2" }, "QUEUED", alone), pr({ a: "v" }, "QUEUED", twoRoots), pr({ a: "w" }, "QUEUED", twoRoots)].map((e) => ({ ...e, baseOid: twoRoots }));
  const after = run(stops);
  assert.deepEqual(after.clashes, [[stops[3].pullRequest.id, [stops[2].pullRequest.number]]]);
  assert.match(after.logs[0], /couldn't test 1 of/);

  const writes = recordMutations(t, (q) => assert.fail(q));
  const checker = { check: (e) => (assert.equal(e.pullRequest.number, 8), "clean"), close: () => {} };
  processQueue(queue, { checker, onBase: new Set(onBase), log: () => {} });
  assert.deepEqual(writes, [], "none is taken out, and only what this didn't find clean is tested again");
});

test("a queued PR that conflicts with one ahead is offered at once, urgent ones first, while nobody is on it (#1156)", (t) => {
  const now = { ...clash(), told: new Set(["out"]) };
  const writes = offers(t, behindOne(), now);
  assert.deepEqual(writes.map(([op]) => op), ["addLabelsToLabelable", "addComment"]);
  assert.match(writes[1][1].b, /<!-- ourostack:rearm-merges:offered -->/);
  assert.match(writes[1][1].b, /while this waits in the merge queue/);
  assert.match(writes[1][1].b, /due now, whatever that comment says about when.*bring in only #7\. If it has left the queue without merging, bring in the others named above that are being built now, and stop if none is\./);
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
  const given = offers(t, many, { clashes: new Map(ids.map((id) => [id, [7]])), told: new Set(ids), due: new Map(ids.map((id) => [id, [7]])) }).filter(([op]) => op === "addLabelsToLabelable").map(([, v]) => v.id);
  assert.deepEqual([given[0], given.length], ["urgent", 7]);
});

test("the offer of a queued PR ends when GitHub builds it after all, or it joins again (#1156)", (t) => {
  const over = (opts, at = "2026-12-29T02:10:00Z") => offers(t, behindOne({ ...says(clashNote("7", at)), ...offeredBy("2026-12-29T02:10:01Z") }), opts).map(([op]) => op);
  assert.deepEqual(over(clash()), []);
  assert.deepEqual(over({}), [], "one look that couldn't test it, or found it waiting for a build, doesn't end it");
  assert.deepEqual(over({ building: new Set(["out"]) }), ["removeLabelsFromLabelable"]);
  assert.deepEqual(over({}, "2026-12-29T01:00:00Z"), ["removeLabelsFromLabelable"]);
  const ended = behindOne({
    ...says(clashNote("7", "2026-12-29T02:10:00Z"), keeperSaid("<!-- ourostack:rearm-merges:offered -->", "2026-12-29T02:10:02Z")),
    labels: { nodes: [] },
    unlabelled: { nodes: [{ createdAt: "2026-12-29T02:20:00Z", actor: { login: "ouro-merge-keeper" }, label: { name: "dev-box" } }] },
  });
  assert.deepEqual(offers(t, ended, { ...clash(), building: new Set(["out"]) }), [], "a settled offer must not be offered again");
  assert.deepEqual(offers(t, ended, clash()), [], "a keeper removal without a blocker marker is not a pause");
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

test("one the keeper takes out in this run is in nobody's way (#1156)", () => {
  const red = rollup("FAILURE", run("ci", "FAILURE", true));
  const out = (over, pr) => isOnItsWayOut(entry({ state: "UNMERGEABLE", queueMethod: "REBASE", ...over }, pr), T0);
  assert.equal(out({}), false, "a REBASE queue keeps it");
  assert.equal(out({}, red), true);
  assert.equal(out({ queueMethod: "MERGE" }), true, "its branch is updated");
  assert.equal(out({ queueMethod: "MERGE", state: "QUEUED" }), false);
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

test("a branch that merges cleanly but has a commit the REBASE queue can't replay is a conflict, and the commit is named (#1433)", (t) => {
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
  const initial = commit({ "a file": "0", other: "0" });
  const base = commit({ "a file": "main" });
  git("update-ref", "refs/heads/main", base);
  let number = 0;
  const queued = (head, over = {}) => {
    git("update-ref", `refs/pull/${++number}/head`, head);
    return entry({ baseOid: base, queueMethod: "REBASE", state: "UNMERGEABLE", ...over }, { id: `P${number}`, number, headRefOid: head });
  };
  git("checkout", "-q", "--detach", initial);
  commit({ other: "1" });
  const culprit = commit({ "a file": "topic" });
  const undone = commit({ "a file": "0" }); // as a whole it only changes `other`
  git("checkout", "-q", "--detach", initial);
  const single = commit({ other: "1" });
  const several = commit({ other: "2" });
  git("checkout", "-q", "--detach", undone);
  git("merge", "-q", "--no-ff", "-m", "merge", git("commit-tree", `${initial}^{tree}`, "-p", initial, "-m", "side"));
  const merged = git("rev-parse", "HEAD");

  const entries = [queued(undone), queued(undone, { queueMethod: "MERGE" }), queued(single), queued(several), queued(merged), queued(undone, { state: null, dropped: true })];
  const local = (args) => args[0] === "remote" && args[1] === "add" ? [...args.slice(0, -1), `file://${dir}`] : args;
  const checker = baseConflictChecker(entries, { token: "", runGit: (cwd, args, timeout, env) =>
    spawnSync("timeout", ["-k", "1s", `${timeout / 1000}s`, "git", "-C", cwd, ...local(args)], { env, stdio: "ignore" }).status });
  try {
    assert.deepEqual(entries.map((e) => checker.check(e)), ["conflict", "clean", "clean", "clean", "clean", "conflict"]);
    const found = { commit: culprit, files: ["a file"] };
    assert.deepEqual(entries.map((e) => checker.culprit(e)), [found, undefined, undefined, undefined, undefined, found]);
  } finally {
    checker.close();
  }
  assert.equal(replayConflict(dir, base, undone, { deadline: Date.now() - 1 }), undefined, "no time left is no conflict");
});

const CULPRIT = { commit: "2".repeat(40), files: ["Cargo.toml"] };
const unreplayable = (over = {}) => takenOut({
  ...byGitHub("merge_conflict"), mergeQueue: { configuration: { mergeMethod: "REBASE" } }, headRefName: "lane/fix", url: "https://github.com/o/r/pull/8",
  messages: { nodes: ["one", "two"].map((message) => ({ commit: { message, author: { name: "A", email: "a@example.com" } } })) },
  commits: { nodes: [{ commit: { oid: "new", committedDate: "2026-12-28T20:00:00Z", statusCheckRollup: { state: "SUCCESS", contexts: { totalCount: 3 } } } }] }, ...over,
});
function look(t, pr, { culprit = CULPRIT, prior = [], ...opts } = {}) {
  const asked = [];
  const writes = recordMutations(t, (query) => /mergeQueueEntry/.test(query)
    ? { node: { state: "OPEN", isInMergeQueue: false, headRefOid: "new", baseRefName: "main", baseRef: { target: { oid: "base" } } } }
    : { node: { comments: { nodes: prior.map((body) => ({ body })) } } });
  const replayChecker = (entries) => ({ check: (e) => (asked.push(e), culprit ? "conflict" : "clean"), culprit: () => culprit, close: () => {} });
  processPrs([pr], new Set(), { log: () => {}, replayChecker, ...opts });
  return { writes, asked };
}

test("one dropped because the queue can't replay a commit is told which, once, and isn't queued again (#1433)", (t) => {
  const { writes, asked } = look(t, unreplayable());
  assert.deepEqual(writes.map(([op]) => op), ["addComment"]);
  const { b: text } = writes[0][1];
  assert.match(text, new RegExp(`${CULPRIT.commit} conflicts there in \`Cargo\\.toml\``));
  assert.match(text, /make it one commit on the latest `main` \(`git fetch origin && git reset --soft "\$\(git merge-base HEAD origin\/main\)" && git commit && git rebase origin\/main`\)/);
  assert.match(text, /`git push --force-with-lease=lane\/fix:<the commit you last pushed> origin lane\/fix`.*After a push here, the merge keeper then turns auto-merge back on/);
  assert.deepEqual([asked[0].repo, asked[0].base, asked[0].baseOid, asked[0].dropped, asked[0].pullRequest.headRefOid], ["o/r", "main", "base", true, "new"]);
  assert.deepEqual(look(t, unreplayable(), { prior: [text] }).writes, [], "told once for this head");
  assert.equal(look(t, unreplayable(), { prior: [text.replace("replay:new", "replay:old")] }).writes.length, 1, "told again after a push that didn't settle it");
  const twice = { timelineItems: { nodes: ["2026-12-28T21:00:00Z", "2026-12-29T02:00:00Z"].map((createdAt) => ({ createdAt })) } };
  assert.equal(look(t, unreplayable(twice)).writes.length, 1, "one dropped twice hears why too");
  assert.deepEqual(look(t, unreplayable(), { dryRun: true }).writes, []);
  const unwritable = look(t, unreplayable({ files: { totalCount: 101, nodes: [] } })).writes;
  assert.equal(unwritable.length, 1, "one comment, not a second that says to queue it as it is");
  assert.match(unwritable[0][1].b, /After a push here, the merge keeper can't queue it again.*Once it's ready and its checks pass, run `gh ouro-pr merge/);
});

test("one the queue can replay, or that needs no such test, goes back as before (#1433)", (t) => {
  const back = ({ writes, asked }) => [writes.map(([op]) => op), asked.length];
  assert.deepEqual(back(look(t, unreplayable(), { culprit: null })), [["enablePullRequestAutoMerge"], 1], "every commit applies");
  const broken = () => ({ check: () => { throw new Error("no space left"); }, culprit: () => undefined, close: () => {} });
  assert.deepEqual(back(look(t, unreplayable(), { replayChecker: broken })), [["enablePullRequestAutoMerge"], 0], "a test that fails doesn't end the pass");
  const one = { messages: { nodes: [{ commit: { message: "one", author: { name: "A", email: "a@example.com" } } }] } };
  assert.deepEqual(back(look(t, unreplayable(one))), [["enablePullRequestAutoMerge"], 0], "one commit");
  assert.deepEqual(back(look(t, unreplayable({ mergeQueue: { configuration: { mergeMethod: "MERGE" } } }))), [["enablePullRequestAutoMerge"], 0], "a MERGE queue");
  assert.deepEqual(back(look(t, unreplayable({ isInMergeQueue: true }))), [[], 0], "still queued: the queue pass looks at it");
});

test("a queued one that GitHub can't build because of one commit leaves the queue and is told which (#1433)", (t) => {
  const e = entry({ state: "UNMERGEABLE", queueMethod: "REBASE", baseOid: "base" }, { headRefOid: "new", headRefName: "lane/fix", url: "https://github.com/o/r/pull/7" });
  const writes = recordMutations(t, (query) => /mergeQueueEntry/.test(query)
    ? { node: { state: "OPEN", isInMergeQueue: true, headRefOid: "new", baseRefName: "main", baseRef: { target: { oid: "base" } } } }
    : { node: { comments: { nodes: [{ body: "<!-- ourostack:rearm-merges:dequeued -->" }] } } });
  processQueue([e], { checker: { check: () => "conflict", culprit: () => CULPRIT, close: () => {} }, log: () => {} });
  assert.deepEqual(writes.map(([op]) => op), ["dequeuePullRequest", "addComment"], "also when it was told of another conflict before");
  assert.match(writes[1][1].b, /conflicts there in `Cargo\.toml`/);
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
  const look = (queued, opts) => baseConflictChecker(queued, { token: "", ...opts, runGit: (cwd, args, timeout, env) =>
    spawnSync("timeout", ["-k", "1s", `${timeout / 1000}s`, "git", "-C", cwd, ...(args[0] === "remote" ? [...args.slice(0, -1), `file://${dir}`] : args)], { env, stdio: "ignore" }).status });
  const checker = look(entries);
  const writes = recordMutations(t, (q) => assert.fail(q));
  const logs = [];
  const result = processQueue(entries, { checker, log: (m) => logs.push(m) });
  assert.deepEqual(writes, [], "none is taken out or updated");
  assert.deepEqual([...result.clashes], [["P2", [1]], ["P5", [1, 3]], ["P6", [1]]]);
  assert.deepEqual([...result.building], ["P1", "P3", "P8"]);
  assert.ok(logs.some((m) => /#5 .*conflicts with #1 and #3, ahead of it/.test(m)));
  assert.ok(logs.some((m) => /#4 .*no confirmed base conflict/.test(m)));

  // With #1 gone, nothing but GitHub's mark is in #2's way, as the whole queue's look finds.
  const rest = entries.slice(1);
  const jammed = [];
  const known = processQueue(rest, { checker: look(rest, { fits: new Set(["P2"]) }), log: (m) => jammed.push(m) });
  assert.deepEqual([...known.clashes], [["P4", [2]], ["P5", [2, 3]], ["P6", [2]]]);
  assert.ok(jammed.some((m) => /#4 .*conflicts with #2, ahead of it/.test(m)));
  assert.deepEqual(writes, []);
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
  assert.deepEqual(ghArgs("q", { ids: ["a", "b"] }).slice(-4), ["-f", "ids[]=a", "-f", "ids[]=b"], "a list stays a list");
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

test("a test the PR adds is its own, even when the build ahead stopped before saying (ouroboros#5854)", () => {
  const stopped = { sim: "CANCELLED" }, by = (number) => (pr, failed) => pr.number === number && failed === "a_test";
  const judge = (adds, groups, { main = {}, removed = () => false } = {}) => judgeQueue(queueOf(main, ...groups), /^sim$/, sameTest, removed, () => false, adds)?.pullRequest.number ?? null;
  const queue = [[1, pass], [2, stopped], [3, fail], [4, stopped], [5, fail], [6, fail]];
  assert.equal(judge(by(3), queue), 3);
  assert.equal(judge(by(3), queue.slice(1), { main: pass }), 3, "main's own pass counts");
  assert.equal(judge(by(3), queue.slice(1)), null, "the job passed nowhere ahead, so it may fail for everybody");
  assert.equal(judge(by(3), queue, { removed: () => true }), null, "one was taken out since that pass");
  assert.equal(judge(by(9), queue), null, "nobody ahead can be ruled out for a test that was there before");
  assert.equal(judge(by(3), [...queue.slice(0, 5)]), null, "one repeat can be chance");
  assert.equal(judge(by(3), [...queue, [7, pass]]), null, "it passed with the change in it");
  assert.match(whyItLeft({ pullRequest: {}, again: [5, 6], what: "a_test", own: true }), /This change adds that test, and it failed again in 2 builds on top of this one \(#5, #6\)/);
});

test("a diff says whether it adds a test, moves it or may only rename one (ouroboros#5854)", () => {
  const file = (path, ...lines) => `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n${lines.join("\n")}\n`;
  const added = "+    pub(crate) fn a_new_one() {";
  assert.equal(addsTest(file("crates/c/src/update.rs", added), "update::tests::a_new_one"), true);
  assert.equal(addsTest(file("crates/c/src/update/tests.rs", added), "update::tests::a_new_one"), true);
  assert.equal(addsTest(file("crates/c/src/lib.rs", added), "tests::a_new_one"), true);
  assert.equal(addsTest(file("crates/c/src/other.rs", added), "update::tests::a_new_one"), false, "another test of that name");
  assert.equal(addsTest(file("crates/c/src/update.rs", "     fn a_new_one() {"), "update::tests::a_new_one"), false, "it was there before");
  assert.equal(addsTest(file("crates/c/src/old.rs", "-fn a_new_one() {") + file("crates/c/src/update.rs", added), "update::a_new_one"), false, "it was moved");
  assert.equal(addsTest(file("crates/c/src/update.rs", "-    fn its_old_name() {", added), "update::tests::a_new_one"), false, "it may have been renamed");
  assert.deepEqual(["scenario AC", "src/a.test.ts > a_new_one", "a_new_one"].map((t) => addsTest(file("crates/c/src/update.rs", added), t)), [false, false, false]);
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

// Three queues of ouroboros from 1 January 2027, with what each job's log named.
const shows = (said) => (job) => new Set([said[`${/h(\d+)$/.exec(job.detailsUrl)?.[1]} ${job.name}`] ?? []].flat());
const ubuntu = "rust (ubuntu-latest, slice 1)", windows1 = "rust (windows-latest, slice 1)", windows2 = "rust (windows-latest, slice 2)", windows5 = "rust (windows-latest, slice 5)";

test("two that don't compile, one behind the other, go one after the other, whatever job shows it (#1395)", () => {
  const recall = "error[E0599] in crates/ouro-arc/tests/fts.rs", bytes = "error[E0063] in crates/ouro-hands/tests/discovery.rs";
  const both = { [ubuntu]: "SUCCESS", [windows1]: "SUCCESS", [windows2]: "SUCCESS" };
  const failed = (job) => ({ [ubuntu]: "CANCELLED", [windows1]: "CANCELLED", [windows2]: "CANCELLED", [job]: "FAILURE" });
  const said = { [`6158 ${windows2}`]: recall, [`6181 ${ubuntu}`]: recall, [`6124 ${ubuntu}`]: bytes, [`6180 ${windows1}`]: bytes, [`6134 ${ubuntu}`]: bytes };
  const judge = (...groups) => judgeQueue(queueOf(both, ...groups), /^rust/, shows(said))?.pullRequest.number ?? null;
  const behind = [[6124, failed(ubuntu)], [6180, failed(windows1)], [6134, failed(ubuntu)]];
  const first = [[6158, failed(windows2)], [6181, failed(ubuntu)], ...behind];
  assert.equal(judge([6065, {}], ...first), null, "#6065 may still be what breaks it");
  assert.equal(judge([6065, { [windows1]: "SUCCESS" }], ...first), null, "a job that never showed the error clears nobody");
  assert.equal(judge([6065, both], ...first), 6158);
  assert.equal(judge([6065, both], [6181, both], ...behind), 6124, "the builds without #6158");
});

test("a test counts by its name, whatever job ran it (#1395)", () => {
  const guest = "guest_reads::a_turn_is_told_its_limits", other = "other::a_test";
  const on = { [ubuntu]: "FAILURE" }, win = { [windows5]: "FAILURE" }, green = { [ubuntu]: "SUCCESS", [windows5]: "SUCCESS" };
  const said = { [`6228 ${ubuntu}`]: guest, [`6232 ${windows5}`]: guest, [`6240 ${windows5}`]: guest };
  const judge = (groups, more = {}) => judgeQueue(queueOf(green, ...groups), /^rust/, shows({ ...said, ...more }))?.pullRequest.number ?? null;
  const queue = [[6228, on], [6232, win], [6240, win]];
  assert.equal(judge(queue), 6228);
  assert.equal(judge(queue.slice(0, 2)), null, "a test can fail twice by chance");
  assert.equal(judge(queue, { [`6240 ${windows5}`]: other }), null);
  assert.equal(judge([...queue, [6241, { [windows5]: "SUCCESS" }]]), null, "it passed with the change in it, in the other job");
  assert.equal(judge([[6200, { ...green, ...win }], [6228, on], [6232, on], [6240, on]], { [`6200 ${windows5}`]: guest, [`6232 ${ubuntu}`]: guest, [`6240 ${ubuntu}`]: guest }), null, "the first one's own build passed the job that fails behind it");
  // #5814 lost its place to a test that had failed further ahead too, and passed in between.
  assert.equal(judge([[6200, win], [6201, green], ...queue], { [`6200 ${windows5}`]: guest }), null, "it failed ahead too");
});

test("a job whose log names nothing known still counts as itself (ouroboros#6197)", () => {
  const lint = "2027-01-01T06:28:34.86Z src/installation.rs:82: find_in: how does whoever reads this learn that something is missing?\n";
  const red = (job) => ({ "static-checks": "SUCCESS", prepass: "SUCCESS", [job]: "FAILURE" });
  const judge = (logs, jobs = ["static-checks", "static-checks", "static-checks"]) => {
    const said = [];
    removeOwnFailures((query) => {
      if (query.includes("timelineItems")) return { repository: { pullRequests: { nodes: [], pageInfo: { hasNextPage: false } } } };
      if (query.includes("states:OPEN")) return { repository: { issues: { nodes: [], pageInfo: { hasNextPage: false } } } };
      return { repository: queueOf({ "static-checks": "SUCCESS", prepass: "SUCCESS" }, ...[2, 3, 4].map((n, i) => [n, red(jobs[i])])) };
    }, { dryRun: true, log: (m) => said.push(m), readLog: (url) => logs[url.at(-1) - 2], queues: { "o/r": /^(static-checks|prepass)$/ } });
    return said.join("\n");
  };
  const failed = `${lint}2027-01-01T06:28:34.88Z ##[error]Process completed with exit code 1.\r\n`;
  const lost = `${lint}2027-01-01T06:28:34.88Z ##[error]The runner has received a shutdown signal.\n`;
  assert.match(judge([failed, failed, failed]), /would dequeue o\/r#2: static-checks fails with its change on something its log doesn't name, and again in the builds of #3, #4/);
  assert.match(judge([failed, failed, lost]), /no queued PR/, "a lost machine says nothing about the change");
  assert.match(judge([failed, failed, `2027-01-01T06:28:34.88Z test a::b ... FAILED\n${failed}`]), /no queued PR/, "that one failed on something else");
  assert.match(judge([failed, failed, failed], ["static-checks", "prepass", "prepass"]), /no queued PR/, "two jobs that name nothing may have failed on two things");
  assert.match(whyItLeft({ pullRequest: {}, job: "static-checks", again: [3, 4], what: "the whole job static-checks" }), /fails with this change\. Its log says why/);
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
  assert.deepEqual([...whatFailed(log("test vault::a_bad_key_panics - should panic ... FAILED"))], ["vault::a_bad_key_panics"]);
  const compile = (slash) => [...whatFailed(log(
    "\u001b[1m\u001b[91merror[E0061]\u001b[0m\u001b[1m: this function takes 9 arguments but 8 arguments were supplied\u001b[0m",
    `   \u001b[1m\u001b[94m--> \u001b[0mcrates${slash}ouro-daemon${slash}src${slash}inner.rs:861:13`,
  ))];
  assert.deepEqual(compile("/"), ["error[E0061] in crates/ouro-daemon/src/inner.rs"]);
  assert.deepEqual(compile("\\"), compile("/"), "Windows writes the same path");
  assert.deepEqual([...whatFailed(log("\u001b[31m FAIL \u001b[39m src/__tests__/a.test.ts > daemon > uses the runner"))], ["src/__tests__/a.test.ts > daemon > uses the runner"]);
  assert.deepEqual([...whatFailed(log('    "failed": 2,', '    "failed_ids": [', '      "AC",', '      "AD"', "    ]", "  },", '  "passed": false'))], ["scenario AC", "scenario AD"]);
  assert.deepEqual([...whatFailed(log("src/a.ts(3,5): error TS2322: Type 'string' is not assignable to type 'number'."))], ["error TS2322 in src/a.ts"]);
  // As GitHub writes it in the log of a job that knows TypeScript's errors (ouroboros#5364).
  assert.deepEqual([...whatFailed(log("##[error]src/a.ts(3,5): error TS2304: Cannot find name 'b'."))], ["error TS2304 in src/a.ts"]);
  assert.deepEqual([...whatFailed(log("/w/src/a.ts", "  1:2  warning  Unused  no-unused", "  12:3  error  Unexpected any. Specify a type  @typescript-eslint/no-explicit-any", "", "\u2716 2 problems (1 error, 1 warning)"))], ["@typescript-eslint/no-explicit-any in /w/src/a.ts"]);
});

test("text from a log can't write Markdown into the comment (#954)", () => {
  const said = whyItLeft({ pullRequest: {}, again: [3, 4], what: "x` @someone ![i](https://example.test/a.png)\u0007" });
  assert.match(said, /on `x' @someone !\[i\]\(https:\/\/example\.test\/a\.png\) `\. The build/);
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

test("a test an open issue shows failing by chance blames nobody, and the next failure is still judged (#954)", () => {
  // #5150 and #5337 lost their places to a flaky Mac test that #5420 had already reported.
  const flaky = "hands::messages::tests::an_update_cut_short", own = "one_me::a_line_stays_told";
  const by = (__typename, body) => ({ author: { __typename }, body });
  const issue = (body, { bot, title = "Something else", comments = [] } = {}) => ({ number: 5420, title, ...by(bot ? "Bot" : "User", body), comments: { nodes: comments } });
  const record = (kind, test = flaky) => recordText("o/r", { id: 1, head_branch: `gh-readonly-queue/main/pr-9-${"a".repeat(40)}` }, { id: 7, name: "sim", html_url: "https://example.test/j" }, test, 1, { kind, url: "https://example.test/ok", pullRequest: 8, changed: ["a.rs"] });
  const run = "https://github.com/o/r/actions/runs/1";
  const judge = (issues, log = [flaky]) => {
    const said = [];
    removeOwnFailures((query) => {
      if (query.includes("timelineItems")) return { repository: { pullRequests: { nodes: [], pageInfo: { hasNextPage: false } } } };
      if (!query.includes("states:OPEN")) return { repository: queueOf(pass, [2, fail], [3, fail], [4, fail]) };
      if (!issues) throw new Error("HTTP 403");
      return { repository: { issues: { nodes: issues, pageInfo: { hasNextPage: false } } } };
    }, { dryRun: true, log: (m) => said.push(m), readLog: () => log.map((t) => (t.startsWith("error") ? t : `test ${t} ... FAILED`)).join("\n"), queues: { "o/r": /^sim$/ } });
    return said.join("\n");
  };
  const stays = /no queued PR/, goes = /would dequeue o\/r#2/;
  assert.match(judge([issue("", { comments: [by("Bot", record("chance"))] })]), /open issue #5420 shows it fails by chance[^]*no queued PR/);
  assert.match(judge([issue(`\`${flaky}\` failed once: ${run}`)]), stays, "a person reported it");
  assert.match(judge([issue("", { comments: [by("Bot", record("chance"))] })], [flaky, own]), /would dequeue o\/r#2: .*one_me::a_line_stays_told/);
  assert.match(judge(null), /::warning[^\n]*HTTP 403[^]*no queued PR/, "it can't tell, so it takes out nobody");

  assert.match(judge([]), goes);
  assert.match(judge([issue(record("not known"), { bot: true, title: `Failed in the merge queue and passed later: ${flaky}` })]), goes, "the culprit's own break leaves this record too");
  // #5579: the recorder's issue was already open, so nobody would file another.
  const recorded = (...said) => [issue(record("not known"), { bot: true, title: `Failed in the merge queue and passed later: ${flaky}`, comments: said.map((body) => by("User", body)) })];
  assert.match(judge(recorded(`**So it's by chance, not repaired:** 3 of 6 failed, such as ${run}`)), stays, "a person says so on the recorder's issue");
  assert.match(judge(recorded(`This is not by chance, #2 broke it: ${run}`)), goes);
  assert.match(judge(recorded("It fails by chance.")), goes, "with no failed run to show it");
  for (const said of ["This is not a flaky test: #2 broke it.", "This isn't a flaky test. #2 broke it.", "This isn’t flaky, #2 broke it", "It never fails by chance. #2 broke it.", "Is this flaky?", "Is it flaky, or did #2 break it?"]) assert.match(judge(recorded(`${said} ${run}`)), goes, said);
  for (const said of ["The cause is not known but it fails by chance", "This isn't #2's fault and the test fails by chance", "It does not fail every time so it is flaky"]) assert.match(judge(recorded(`${said}: ${run}`)), stays, said);
  assert.match(judge(recorded(`> say "fails by chance" and link ${run}\n\n#2 broke this test every time.`)), goes, "only quoted");
  // The recorder also writes on issues people opened, which may give a short name or no run (#4710).
  const theirs = (body, comments) => [issue(body, { comments })];
  const notKnown = by("Bot", record("not known")), chance = (which = "") => by("User", `Fails by chance ${which}: ${run}`);
  for (const body of [`\`${flaky}\` fails on Windows`, "an_update_cut_short fails on Windows"]) {
    assert.match(judge(theirs(body, [notKnown])), goes, body);
    assert.match(judge(theirs(body, [notKnown, chance()])), stays, body);
    assert.match(judge(theirs(body, [notKnown, chance()]), [own]), goes, "another test");
  }
  const both = [notKnown, by("Bot", record("not known", own))];
  assert.match(judge(theirs("Two tests", [...both, chance(`(\`${flaky}\`)`)])), stays);
  assert.match(judge(theirs("Two tests", [...both, chance(`(\`${flaky}\`)`)]), [own]), goes, "the comment is about the other one");
  const odd = (name, other) => {
    const asked = { number: 1, title: "", ...by("Bot", record("not known", name)), comments: { nodes: [chance()] } };
    assert.deepEqual([saysChance(asked, name), saysChance(asked, other)], [true, false], name);
  };
  odd("a.test.ts > shows `x` when off", "a.test.ts > shows 'x' when off");
  odd("a.test.ts > off — then on", "a.test.ts > off   then on");
  odd(`a.test.ts > ${"long ".repeat(60)}one`, `a.test.ts > ${"long ".repeat(60)}two`);
  assert.match(judge(recorded(`Fails by chance: ${run}`), [own]), goes, "another test");
  assert.match(judge([issue(`\`error::tests::codes\` failed: ${run}`)], ["error::tests::codes"]), stays, "a module called error");
  assert.match(judge([issue("", { comments: [by("User", record("chance"))] })]), goes, "only the recorder's own words count");
  assert.match(judge([issue("", { comments: [by("Bot", record("chance", own))] })]), goes, "another test's record");
  assert.match(judge([issue(`Failing tests first: \`${flaky}\``)]), goes, "an issue that only plans the test");
  assert.match(judge([issue(`\`${flaky}_twice\` and \`other::${flaky}\` failed: ${run}`)]), goes, "other tests with longer names");
  const compile = "error[E0061]: this function takes 9 arguments\n   --> crates/a/src/b.rs:1:2";
  assert.match(judge([issue(`error[E0061] in crates/a/src/b.rs ${run}`)], [compile]), goes, "a compile error is never chance");
});

test("an issue about a lived-in scenario excuses that one, however it's written (#954)", () => {
  const says = (body) => saysChance({ number: 1, title: "", body: `${body}: https://github.com/o/r/actions/runs/1`, author: { __typename: "User" }, comments: { nodes: [] } }, "scenario J");
  assert.equal(says("Scenario J fails now and then"), true);
  assert.equal(says("scenario J failed"), true);
  assert.equal(says("Scenario JK failed, and J is fine"), false);
});

test("no pull request merges with a failing test of a scheduled job, and a failing test never stops one (#1251, #1263)", () => {
  const dir = new URL("../../.github/workflows/", import.meta.url);
  const workflow = (name) => readFileSync(new URL(name, dir), "utf8").replace(/^\s*#.*\n/gm, "");
  // A workflow, and those in this repository that it calls.
  const whole = (name) => [workflow(name), ...[...workflow(name).matchAll(/uses: (?:\.|ourostack\/\.github)\/\.github\/workflows\/([\w-]+\.yml)/g)].map(([, called]) => workflow(called))].join("\n");
  // red-main-tests is a required check, so it has to start on every pull request, run every step and fail when one does.
  const audit = workflow("brand-audit.yml");
  const required = audit.split(/\n(?= {2}[\w-]+:\n)/).find((text) => text.startsWith("  red-main-tests:\n"));
  assert.doesNotMatch(required, /^ {4}(if|continue-on-error):/m);
  assert.match(audit, /^ {2}pull_request:\n(?! {4})/m);
  const testing = required.split(/\n(?= {6}- )/).filter((step) => /--test |\/test\/run\.sh/.test(step));
  // GitHub takes the last command of a pipe at its word, unless the step asks for bash by name or sets pipefail.
  const pipes = (step) => /[^|]\|[^|]/.test(step.replace(/run: \|/, "")) && !/shell: bash$|pipefail/m.test(step);
  assert.deepEqual(testing.filter((step) => /^ +(- )?(if|continue-on-error):|\|\|/m.test(step) || pipes(step)), [], "a failing test here doesn't fail the check");

  // brand-audit.yml is scheduled too, but its tests are jobs of their own that nothing waits for.
  assert.doesNotMatch(audit, /^ {4}needs:/m);
  const scheduled = readdirSync(dir).filter((name) => /\.ya?ml$/.test(name) && name !== "brand-audit.yml" && /^ {2}schedule:/m.test(workflow(name)));
  assert.ok(scheduled.length >= 15, scheduled.join(", "));
  const TESTS = /--test\b|\/test\/|\.test\.|_test\.|\b(npm|pnpm|yarn|bun|go|cargo|swift) (run )?(test|t)\b|\b(pytest|unittest|vitest|jest)\b/;
  assert.deepEqual(scheduled.filter((name) => TESTS.test(whole(name))), [], "these run tests before their work");

  // The folders of the tools they start, and of all the code those import.
  const list = (at) => (existsSync(new URL(at, import.meta.url)) ? readdirSync(new URL(at, import.meta.url)) : []);
  const tools = new Set(scheduled.flatMap((name) => [...whole(name).matchAll(/(?<![\w-])tools\/([\w-]+)\/[\w./-]+\.\w+/g)].map(([, tool]) => tool)));
  for (const tool of tools) {
    for (const file of list(`../${tool}/`).filter((name) => /\.m?js$/.test(name) && !name.includes(".test."))) {
      for (const [, other] of readFileSync(new URL(`../${tool}/${file}`, import.meta.url), "utf8").matchAll(/(?:from |import\()"\.\.\/([\w-]+)\//g)) tools.add(other);
    }
  }
  assert.ok(tools.size >= 15, [...tools].join(", "));
  const suitesOf = (tool) => {
    const node = ["", "test/"].flatMap((sub) => list(`../${tool}/${sub}`).filter((name) => name.endsWith(".test.mjs")).map((name) => `tools/${tool}/${sub}${name}`));
    // Where there are none of these, the shell script has the tests.
    return node.length ? node : list(`../${tool}/test/`).filter((name) => name === "run.sh").map((name) => `tools/${tool}/test/${name}`);
  };
  assert.deepEqual([...tools].filter((tool) => !suitesOf(tool).length), [], "a scheduled job runs these tools, and they have no tests");
  const commands = testing.join("\n").split(/\s+/);
  const runs = (suite) => commands.includes(suite) || commands.includes(suite.replace(/[^/]+$/, "*.test.mjs"));
  assert.deepEqual([...tools].flatMap(suitesOf).filter((suite) => !runs(suite)), [], "no required check runs these");
});

test("it takes out one PR a queue and says why; a dry run only says so (#954)", () => {
  let left = true, late = false, answer = () => ({});
  // Main's pass is on its second page of checks.
  const main = commit("main", pass).statusCheckRollup.contexts;
  const writes = [];
  const gql = (query, vars) => {
    if (query.includes("{isInMergeQueue}")) return { node: { isInMergeQueue: !left } };
    if (query.includes("timelineItems")) return { repository: { pullRequests: { nodes: [], pageInfo: { hasNextPage: false } } } };
    if (query.includes("states:OPEN")) return { repository: { issues: { nodes: [], pageInfo: { hasNextPage: false } } } };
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

// The checks as GitHub gave them on 31 December 2026 in a trial of ouroboros's Mac tests (ourostack/ouroboros#5604).
test("own tests: a build a Mac has blamed is taken out, and one it only failed isn't", () => {
  const build = (number, ...checks) => ({ baseCommit: { oid: `b${number}` }, headCommit: { oid: `h${number}`, statusCheckRollup: { contexts: { nodes: checks } } }, pullRequest: { id: `P${number}`, number, url: `https://github.com/o/r/pull/${number}` } });
  const mac = (conclusion, summary = "- `a::broken`") => ({ name: "rust-v2 on macOS", conclusion, title: "Failed, cause not known yet", summary, detailsUrl: "https://example.test/mac" });
  const whole = (conclusion, title) => ({ name: "rust-v2", conclusion, title, summary: "", detailsUrl: "https://example.test/whole" });
  const queue = (...nodes) => ({ mergeQueue: { entries: { nodes } } });
  assert.equal(blamedByAMac(queue(build(1), build(2, mac("NEUTRAL")), build(3, whole("SUCCESS", "Linux and Windows passed"), mac("SUCCESS", "Passed")), build(4, whole("FAILURE", "Linux or Windows didn't pass")))), null);
  const found = blamedByAMac(queue(build(1, mac("NEUTRAL")), build(2, mac("NEUTRAL"), whole("FAILURE", "The Mac tests fail with this change"))));
  assert.deepEqual([found.pullRequest.number, found.what, found.url], [2, "a::broken", "https://example.test/mac"]);
  assert.match(whyItLeft(found), /rust-v2 on macOS.*`a::broken`\. The tests passed without it, and failed twice with it\.[^]*gh ouro-pr merge https:\/\/github\.com\/o\/r\/pull\/2/);
  const piece = (n, conclusion, summary) => ({ ...mac(conclusion, summary), name: "rust-v2 on macOS, in pieces", detailsUrl: `https://example.test/${n}` });
  const shared = blamedByAMac(queue(build(1, piece(1, "SUCCESS", "Piece 1/8 passed"), piece(2, "NEUTRAL"), piece(3, "SUCCESS", "Piece 3/8 passed"), whole("FAILURE", "The Mac tests fail with this change"))));
  assert.deepEqual([shared.what, shared.url], ["a::broken", "https://example.test/2"], "of the Macs that shared a build, the one that failed");
  assert.equal(blamedByAMac({}), null);
});

test("a job's log is read from either form of its page, and anything else says what it got", () => {
  assert.equal(jobLogPath("https://github.com/o/r/actions/runs/53028426620/job/164211205568"), "repos/o/r/actions/jobs/164211205568/logs");
  // A check for a job that never started links here (ourostack/ouroboros, 2026-12-31); it threw "object null is not iterable".
  assert.equal(jobLogPath("https://github.com/o/r/runs/164215784744"), "repos/o/r/actions/jobs/164215784744/logs");
  assert.throws(() => jobLogPath("https://github.com/o/r/pull/7"), /not a job's page: https:\/\/github.com\/o\/r\/pull\/7/);
  assert.throws(() => jobLogPath(undefined), /not a job's page/);
});

import { asWordedNow, rewordNotes } from "./rearm-merges.mjs";

// What the keeper posts today, and the same notes as they were worded before, each beside what was true only for that one.
const OLD_RULE = "If you only fetched that commit, open a replacement that says `Replaces #8` in its description.";
const REFUSED_RULE = "If that push is refused as stale and this hasn't merged, somebody else has pushed, and their work stays. Fetch it, and look whether they're still working on it (`gh ouro-pr status` here and on its issue): they are if their claim is live, or if they pushed in the last hour and haven't released their claim since; a bot or Desk itself never is. If they are, leave it to them, even with a conflict: save your work on another branch and say here where it is. If not, settle it again with what they pushed, check that all of their change is in the result, and push with the lease naming the exact commit you settled with. Write that commit down when you fetch, and don't look it up again: a newer one could be there by then. After a second refusal, stop, save your work the same way and leave it.";
const CLAIM_RULE = `If you only fetched that commit, claim this pull request first (\`gh ouro-pr claim https://github.com/o/r/issues/8\`), and right after that read which commit the branch is at (\`git ls-remote origin lane/fix\`). Start from that commit, do the same, and name it in the lease. ${REFUSED_RULE} Open a replacement that says \`Replaces #8\` in its description only if GitHub won't let you push to this branch at all.`;
const takenOutNote = (rule) => `Taken out of the merge queue: it conflicts with \`main\`. If you pushed this branch's last commit yourself, keep this pull request: rebase onto \`main\`, resolve the conflict and run \`git push --force-with-lease=lane/fix:<the commit you last pushed> origin lane/fix\`. ${rule} After a push here, the merge keeper then turns auto-merge back on, which queues it once green.\n\n<!-- ourostack:rearm-merges:dequeued -->`;
const withNotes = (notes, over = {}) => dropped({ comments: { totalCount: notes.length, nodes: notes.map(([body, createdAt], i) => ({ ...keeperSaid(body, createdAt), id: `note${i}` })) }, ...over });
function reword(t, prs, { refs = {}, ...opts } = {}) {
  const writes = recordMutations(t, (query) => readRef(query, refs));
  const result = rewordNotes([].concat(prs), { now: Date.parse("2026-12-29T09:00:00Z"), log: () => {}, ...opts });
  return { writes, ...result };
}
const posted = (t) => ({
  offer: offers(t, dropped())[1][1].b,
  armedOffer: offers(t, dropped({ autoMergeRequest: { mergeMethod: "REBASE" } }))[1]?.[1].b,
  clashOffer: offers(t, behindOne(says(clashNote())), { ...clash(), told: new Set(["out"]) })[1][1].b,
  clash: (() => { const w = recordMutations(t, () => assert.fail("no reads")); sayClashes([behindOne()], new Map([["out", [5, 7]]]), { log: () => {} }); return w[0][1].b; })(),
  takenOut: takenOutNote(CLAIM_RULE),
});

test("a note the keeper posts today is left as it is, whatever kind it is (ouroboros#4394)", (t) => {
  for (const [kind, body] of Object.entries(posted(t))) {
    if (kind === "armedOffer" && !body) continue;
    assert.equal(asWordedNow(dropped(), body), body, kind);
  }
});

test("every note says what to do when somebody else pushed meanwhile, and none asks for a new number over it (ouroboros#4394)", (t) => {
  for (const kind of ["offer", "clash", "takenOut"]) {
    const body = posted(t)[kind];
    assert.ok(body.includes(REFUSED_RULE), kind);
    assert.doesNotMatch(body, /only if[^.]*(?:pushed since|refused as stale and|can't wait)/, kind);
  }
});

test("when the wording changes, notes posted before get it by themselves, and keep what was true only for them (ouroboros#4394)", (t) => {
  for (const [kind, body] of Object.entries(posted(t))) {
    if (kind === "armedOffer" && !body) continue;
    // Any other wording of the steps, such as the one a later change leaves behind.
    const old = kind === "takenOut" ? takenOutNote(OLD_RULE) : body.replace(/replacement|Look first for a branch/g, "REWORDED");
    assert.notEqual(old, body, kind);
    const { writes, reworded } = reword(t, withNotes([[old, "2026-12-29T03:05:01Z"]]));
    assert.deepEqual([reworded, writes], [1, [["updateIssueComment", { id: "note0", b: body }]]], `${kind}: edited in place, nothing posted`);
  }
  // ouroboros#5766: no offer, only the note of its drop. A claim is enough, whether it was worded before the rule or while it asked for an offer.
  for (const rule of [OLD_RULE, `${OLD_RULE.slice(0, -1)}, unless you took this one from an offer here: then follow the offer.`]) {
    assert.deepEqual(reword(t, withNotes([[takenOutNote(rule), "2026-12-29T02:00:01Z"]])).writes, [["updateIssueComment", { id: "note0", b: takenOutNote(CLAIM_RULE) }]]);
  }
  // Worded before there was a rule at all, with another way back into the queue.
  const first = "Taken out of the merge queue: it conflicts with `main`. Rebase onto `main` and resolve the conflict; auto-merge re-queues it once green.\n\n<!-- ourostack:rearm-merges:dequeued -->";
  assert.match(asWordedNow(dropped(), first), /keep this pull request: .* After a push here, auto-merge re-queues it once green\.\n\n<!-- ourostack:rearm-merges:dequeued -->$/);
  const why = "**Nobody has taken this up since the merge queue dropped it over a conflict, so it's offered to a Dev Box.**";
  const reason = asWordedNow(dropped(), `${why}\n\n**How to settle it:** open one replacement.\n\n<!-- ourostack:rearm-merges:offered -->`);
  assert.ok(reason.startsWith(`${why}\n\n**If you're on it,**`) && reason.includes("keep this pull request"));
});

test("only the keeper's own notes about a conflict are reworded, and only where the queue rebases (ouroboros#4394)", (t) => {
  const old = takenOutNote(OLD_RULE), at = "2026-12-29T02:00:01Z";
  const by = (login) => dropped({ comments: { totalCount: 1, nodes: [{ ...keeperSaid(old, at), author: { login } }] } });
  assert.deepEqual(reword(t, by("somebody")).writes, []);
  assert.deepEqual(reword(t, withNotes([[old, at]], { mergeQueue: { configuration: { mergeMethod: "MERGE" } } })).writes, []);
  for (const other of ["Taken out of the merge queue: required checks failed (see the PR's Checks tab). Fix them and push.", "Taken out of the merge queue: `main` no longer compiles with this change on top of it."]) assert.equal(asWordedNow(dropped(), other), other);
});

test("a note stays as it is while somebody is on the pull request, and a limit leaves the rest for later runs (ouroboros#4394)", (t) => {
  const old = takenOutNote(OLD_RULE), at = "2026-12-29T02:00:01Z";
  const claimed = (when) => { const pr = withNotes([[old, at]]); pr.comments.nodes.push(boxClaim(when)); return pr; };
  assert.deepEqual(reword(t, claimed("2026-12-29T08:30:00Z")).writes, [], "its worker has read the old words");
  assert.equal(reword(t, claimed("2026-12-29T06:30:00Z")).writes.length, 1, "nobody has shown up for longer than a claim counts");
  assert.deepEqual(reword(t, withNotes([[old, at]]), { refs: { 8: inGit(["ouro-claim claims\n\nClaimed by devbox-r-8-r1: building this now.\n\n<!-- ouro-claim: devbox-r-8-r1 -->", "2026-12-29T08:30:00Z"]) } }).writes, [], "a claim kept in git counts too");
  assert.deepEqual(reword(t, withNotes([[old, at]]), { dryRun: true }).writes, []);
  const many = Array.from({ length: 25 }, (_, i) => withNotes([[old, at]], { id: `p${i}`, number: 8 }));
  const offered = withNotes([[old, at], [old, "2026-12-29T03:00:00Z"]], { id: "offered", labels: { nodes: [{ name: "dev-box" }] } });
  const { writes } = reword(t, [...many, offered]);
  assert.equal(writes.length, 20);
  assert.deepEqual(writes.slice(0, 2).map(([, v]) => v.id), ["note1", "note0"], "what a box may read next comes first, its newest note before the older one");
});

test("a reworded note is no new offer, and how long a pull request has waited stays the same (ouroboros#4394)", (t) => {
  const later = { now: "2026-12-29T09:00:00Z" };
  const edited = (note) => ({ ...note, body: asWordedNow(dropped(), note.body), updatedAt: "2026-12-29T08:59:00Z" });
  const offer = { ...offerNote, body: offers(t, dropped())[1][1].b.replace("replacement", "REWORDED") };
  assert.notEqual(edited(offer).body, offer.body);
  for (const note of [offer, edited(offer)]) assert.deepEqual(offers(t, dropped(and(note)), later), [], "not offered again");
  const drop = { ...takenOut().comments.nodes[0], body: takenOutNote(OLD_RULE) };
  // The one told first is offered first. Its note is the one that was edited, so an edit that counted would put it last.
  const told = (id, at, edit) => { const note = { ...clashNote("7", at) }; return behindOne({ id, comments: { totalCount: 1, nodes: [edit ? edited(note) : note] } }); };
  const order = (edit) => offers(t, [told("second", "2026-12-29T03:30:00Z"), told("first", "2026-12-29T03:05:01Z", edit)], { ...later, clashes: new Map([["first", [7]], ["second", [7]]]), due: new Map([["first", [7]], ["second", [7]]]) })
    .filter(([op]) => op === "addLabelsToLabelable").map(([, v]) => v.id);
  assert.deepEqual(order(false), ["first", "second"]);
  assert.deepEqual(order(true), ["first", "second"]);
  const silent = recordMutations(t, () => assert.fail("no reads"));
  sayClashes([told("first", "2026-12-29T03:05:01Z", true)], new Map([["first", [7]]]), { log: () => {} });
  assert.deepEqual(silent, [], "not told again");
  const waits = (note) => offers(t, [droppedOn("2026-12-29T05:00:00Z", { id: "later" }), dropped({ id: "earlier", comments: { totalCount: 1, nodes: [note] } })], later).filter(([op]) => op === "addLabelsToLabelable").map(([, v]) => v.id);
  assert.deepEqual(waits(drop), ["earlier", "later"]);
  assert.deepEqual(waits(edited(drop)), ["earlier", "later"]);
});

test("what was true only for one comes from its note, not from how the pull request is now (ouroboros#4394)", (t) => {
  const clashOf = (pr) => { const w = recordMutations(t, () => assert.fail("no reads")); sayClashes([pr], new Map([["out", [7]]]), { log: () => {} }); return w[0][1].b; };
  const urgent = { labels: { nodes: [{ name: "priority" }] } };
  const calm = clashOf(behindOne()), hurried = clashOf(behindOne(urgent));
  assert.notEqual(calm, hurried);
  // Otherwise each label put on or taken off would edit the note again.
  for (const body of [calm, hurried]) for (const pr of [dropped(), dropped(urgent)]) assert.equal(asWordedNow(pr, body), body);
  const plain = offers(t, dropped())[1][1].b;
  const settled = offers(t, dropped(and(clashNote("7", "2026-12-29T01:30:00Z"))))[1][1].b;
  assert.match(settled, /as already settled/);
  for (const body of [plain, settled]) for (const pr of [dropped(), dropped(and(clashNote()))]) assert.equal(asWordedNow(pr, body), body);
  assert.equal(asWordedNow(dropped(), plain.replace(/\n/g, "\r\n")), plain, "one saved with Windows line ends isn't doubled");
  // The first offers in the queue didn't say which ones to bring in.
  const first = "**Nobody seems to be on the conflict named above, so it's offered to a Dev Box while this waits in the merge queue.**\n\nWhoever takes it after that publishes it.\n\n<!-- ourostack:rearm-merges:offered -->";
  const { writes } = reword(t, withNotes([["<!-- ourostack:rearm-merges:clash:5,7 -->", "2026-12-29T03:00:00Z"], [first, "2026-12-29T03:05:01Z"]]));
  assert.match(writes.find(([, v]) => v.id === "note1")[1].b, /bring in only #5 and #7\./);
});

test("a pull request that can't be read doesn't keep the notes behind it from being reworded (ouroboros#4394)", (t) => {
  const old = takenOutNote(OLD_RULE), at = "2026-12-29T02:00:01Z";
  const pr = (id, number) => withNotes([[old, at]], { id, number });
  const down = Object.assign(new Error("x"), { stderr: "gh: HTTP 502" }), refused = Object.assign(new Error("x"), { stderr: "gh: Resource not accessible by integration" });
  assert.equal(reword(t, [pr("a", 1), pr("b", 2), pr("c", 3)], { refs: { 1: down } }).writes.length, 2);
  assert.equal(reword(t, [pr("a", 1), pr("b", 2), pr("c", 3)], { refs: { 1: down, 2: down } }).writes.length, 0, "GitHub is down, so the pass ends");
  setTransport((query) => { if (/^\s*mutation/.test(query)) throw refused; return []; });
  assert.deepEqual(rewordNotes([pr("a", 1), pr("b", 2)], { now: Date.parse("2026-12-29T09:00:00Z"), log: () => {} }), { reworded: 0, failed: 2 }, "said in the result, not thrown");
});

test("every run rewords old notes, after it has told and offered (ouroboros#4394)", () => {
  const source = readFileSync(new URL("./rearm-merges.mjs", import.meta.url), "utf8");
  assert.match(source.slice(source.indexOf("\nfunction run() {")), /offerDropped\(prs[^]*rewordNotes\(prs, opts\)/);
});

test("the list of open pull requests carries the branch name that a reworded note needs (ouroboros#4394)", (t) => {
  let asked = "";
  recordMutations(t, (query) => { asked += query; return { search: { pageInfo: {}, nodes: [] } }; });
  openPrs();
  assert.match(asked, /\bheadRefName\b/);
});
