import assert from "node:assert/strict";
import { test } from "node:test";
import { finishedAt, finishedPace, hoursToClear, isSlow, issueText, keepIssues, nextStep, readPace, requiredChecks } from "./queue-pace.mjs";
import { fetchState, render } from "./pr-clock.mjs";

const at = (hours) => new Date(Date.parse("2026-12-30T00:00:00Z") + hours * 3600000).toISOString();
const REPO = "ourostack/ouroboros";
const entry = (number) => ({ position: number, state: "AWAITING_CHECKS", enqueuedAt: at(-9), pullRequest: { number, title: "A `fix` | for\nsomebody <!-- @ari", url: `https://github.com/${REPO}/pull/${number}` } });
const pace = (queued, landed, waited = 9) => ({ queued, landed, waited, front: [entry(1), entry(2)] });

// Every three hours, from the pull requests' own queue events: how many were queued, how many had landed in the three hours before, and hours since the last merge.
const OUROBOROS = [[179, 6, 0.7], [190, 8, 0.6], [198, 18, 0], [180, 22, 0], [141, 16, 1.1], [137, 5, 1.1], [158, 10, 1.6], [144, 24, 0.5], [179, 9, 0.2], [140, 33, 1], [157, 2, 1.4], [177, 11, 0.1], [169, 6, 0.9], [163, 25, 0.3], [163, 13, 1.1], [168, 16, 0.1], [176, 8, 0.8], [161, 23, 0], [169, 2, 3], [182, 8, 0.1], [164, 15, 0.7], [157, 15, 0.4], [139, 17, 0.4]];
const ANYHOO = [[2, 7], [2, 5], [3, 5], [0, 6], [1, 2], [2, 4], [2, 2], [0, 4], [1, 4], [0, 3], [3, 8], [1, 6], [2, 6], [3, 5], [0, 8], [1, 0], [0, 3], [1, 2]];

test("the jam of 28 to 31 December shows from the first look, though something merged every few hours", () => {
  assert.ok(OUROBOROS.every(([queued, landed]) => isSlow({ queued, landed, waited: 9 })));
  assert.ok(OUROBOROS.every(([, , gap]) => gap < 4), "which is why the stall check, whose limit there is four hours, stayed quiet");
  assert.ok(!isSlow({ queued: 5, landed: 0, waited: 0.2 }), "one that just filled up has had no time to land anything");
  assert.ok(!ANYHOO.some(([queued, landed]) => isSlow({ queued, landed, waited: 9 })), "a queue that keeps up says nothing, even when nothing has landed for three hours");
});

test("one issue opens, keeps its own history, asks for help when nothing gets better, and closes when the queue is short", () => {
  let issue, asked = [], closed;
  OUROBOROS.forEach(([queued, landed], i) => {
    const step = nextStep(REPO, pace(queued, landed), issue, at(i * 3));
    assert.equal(Boolean(step.open), i === 0);
    issue = { body: (step.open ?? step.edit).body };
    if (step.ask) asked.push(i * 3);
  });
  assert.deepEqual(asked.slice(0, 2), [12, 24], "whoever has claimed it, and at most twice a day");
  assert.match(issue.body, /\| 31\/12|\| 01\/01/);
  assert.ok(issue.body.length < 6000);
  const hour = OUROBOROS.length * 3;
  issue = { body: nextStep(REPO, pace(6, 20), issue, at(hour)).edit.body };
  closed = nextStep(REPO, pace(30, 12), issue, at(hour + 1));
  assert.equal(closed.close, undefined, "one good moment isn't the end");
  issue = { body: closed.edit.body };
  issue = { body: nextStep(REPO, pace(6, 20), issue, at(hour + 2)).edit.body };
  assert.match(nextStep(REPO, pace(3, 0), issue, at(hour + 3)).close, /3 queued/);
});

test("a day of looks, one every ten minutes, stays small", () => {
  let issue;
  for (let i = 0; i <= 150; i++) issue = { body: (({ open, edit }) => open ?? edit)(nextStep(REPO, pace(150, 10 + i), issue, at(i / 6))).body };
  assert.ok(issue.body.length < 7000, issue.body.length);
  assert.equal(issue.body.match(/^\| \d\d\/\d\d /gm).length, 8);
});

test("a queue getting shorter is left alone", () => {
  const looks = [{ at: at(0), queued: 150, landed: 10 }];
  const issue = { body: issueText(REPO, pace(150, 10), looks).body };
  assert.equal(nextStep(REPO, pace(60, 20), issue, at(7)).ask, undefined);
  const none = { body: issueText(REPO, pace(150, 0), [{ at: at(0), queued: 150, landed: 0 }]).body };
  assert.match(nextStep(REPO, pace(150, 0), none, at(7)).ask, /never/, "nothing at all landing is no better either");
  assert.match(nextStep(REPO, pace(150, 11), issue, at(7)).ask, /^For Slugger: .*41 hours, and 6 hours ago it was 45 hours/);
});

test("the pace counts what landed on the default branch in the last three hours", () => {
  const merged = (hours, baseRefName = "main") => ({ mergedAt: at(hours), baseRefName });
  const read = readPace({ pullRequests: { nodes: [merged(-1), merged(-2.9), merged(-3.1), merged(-1, "release")] }, mergeQueue: { entries: { totalCount: 12, nodes: [entry(2), entry(1)] } } }, "main", at(0));
  assert.deepEqual([read.queued, read.landed, read.front.map((e) => e.position)], [12, 2, [1, 2]]);
  assert.equal(read.waited, 9);
  assert.equal(hoursToClear(read), 18);
  assert.equal(hoursToClear({ queued: 0, landed: 0 }), 0);
  assert.match(issueText(REPO, pace(9, 0), [{ at: at(0), queued: 9, landed: 0 }]).body, /never, since nothing landed.*[^]*\[#1\][^\n]*A  fix    for somebody  !-- @\u200bari: AWAITING_CHECKS/);
});

test("the issues go through GitHub once each, and only a slow queue makes one", async () => {
  const calls = [], issues = [];
  let refuses = () => false;
  const call = async (path, { method = "GET", body } = {}) => {
    if (method === "GET") return issues.filter((i) => path.includes("state=all") || i.state === "open").map((i) => ({ ...i }));
    if (refuses(path, method)) throw new Error(`${method} ${path}: 502 no`);
    calls.push([method, path.replace(/^\/repos\/o\/r/, ""), body.state ?? (body.labels ? "labelled" : undefined)]);
    if (path.endsWith("/labels")) throw new Error("POST /labels: 422 already there");
    if (method === "POST" && path.endsWith("/issues")) issues.push({ number: 7, html_url: "https://example.test/7", body: body.body, state: "open" });
    if (method === "PATCH") Object.assign(issues[0], body);
    return issues[0];
  };
  const look = (hours, ...of) => keepIssues([[REPO, pace(...of)], ["ourostack/anyhoo", pace(1, 0)]], at(hours), call, "o/r", () => {});
  assert.deepEqual(await look(0, 150, 10), []);
  assert.deepEqual(calls.splice(0), [["POST", "/labels", undefined], ["POST", "/labels", undefined], ["POST", "/issues", "labelled"]]);
  await look(7, 150, 10);
  assert.deepEqual(calls.splice(0), [["POST", "/issues/7/comments", undefined], ["PATCH", "/issues/7", undefined]]);
  await look(8, 2, 9);
  refuses = (path, method) => method === "PATCH";
  assert.match((await look(8.2, 1, 9))[0], /ourostack\/ouroboros: .*502/);
  assert.deepEqual(calls.splice(0), [["PATCH", "/issues/7", undefined]], "a close that fails says nothing");
  refuses = () => false;
  await look(8.4, 1, 9);
  assert.deepEqual(calls.splice(0), [["PATCH", "/issues/7", "closed"], ["POST", "/issues/7/comments", undefined]]);
  await look(9, 150, 10);
  assert.deepEqual(calls.splice(0), [["PATCH", "/issues/7", "open"], ["PATCH", "/issues/7", undefined]], "the same issue goes on, with its history");
  assert.match(issues[0].body, /30\/12 00:00/);
});

test("the clock's own list shows it, and a private repository isn't named", () => {
  const main = (nameWithOwner, isPrivate) => ({ repository: { nameWithOwner, isPrivate }, name: "main", pace: pace(150, 10) });
  const { body } = render([], at(0), undefined, [main(REPO, false), main("ourostack/secret", true)]);
  assert.match(body, /isn't landing in 1 repository[^]*\| 45 h \| \[ourostack\/ouroboros\][^\n]*\| 150 \| 10 \|/);
  assert.doesNotMatch(body, /secret|All clear/);
});

const REQUIRED = [{ context: "Build", app_id: 7 }, { context: "Tests", app_id: 7 }];
const check = (name, hours, conclusion = "SUCCESS") => ({ __typename: "CheckRun", databaseId: name === "Build" ? 1 : 2, name, status: "COMPLETED", conclusion, startedAt: at(hours - 0.1), completedAt: at(hours), isRequired: true, appId: 7 });
const commit = (oid, hours, parent) => ({
  oid, author: { name: parent ? "ouro-merge-keeper[bot]" : "An author" },
  parents: { totalCount: parent ? 2 : 1, nodes: [{ oid: parent ?? "base" }] },
  statusCheckRollup: { contexts: { nodes: [check("Build", hours - 0.5), check("Tests", hours)], pageInfo: { hasNextPage: false } } },
});
const finishedPr = (number, head = commit(`head${number}`, -9)) => ({
  id: `P${number}`, number, title: "A change", url: `https://github.com/${REPO}/pull/${number}`,
  createdAt: at(-10), repository: { nameWithOwner: REPO }, baseRefName: "main", mergeStateStatus: "BEHIND",
  mergeable: "MERGEABLE", autoMergeRequest: { enabledAt: at(-1) }, commits: { nodes: [{ commit: head }] },
});
const protection = async (path) => path.includes("/rules/") ? [] : path.includes("/check-runs?") ? { check_runs: [1, 2].map((id) => ({ id, app: { id: 7 } })) } : { checks: REQUIRED };

test("finished means the latest required checks all passed, including absent checks and app identity", () => {
  const head = commit("h", -9);
  assert.equal(finishedAt(head, REQUIRED), at(-9));
  head.statusCheckRollup.contexts.nodes.push(check("Optional", -1, "FAILURE"));
  assert.equal(finishedAt(head, REQUIRED), at(-9), "an optional failure doesn't stop finished work");
  head.statusCheckRollup.contexts.nodes.push(check("Tests", -2, "FAILURE"));
  assert.equal(finishedAt(head, REQUIRED), undefined, "a rerun's failure replaces the older pass");
  head.statusCheckRollup.contexts.nodes.pop();
  for (const required of [[...REQUIRED, { context: "Missing" }], []]) assert.equal(finishedAt(head, required), undefined);
  head.statusCheckRollup.contexts.nodes[0].appId = 8;
  assert.equal(finishedAt(head, REQUIRED), undefined, "the same name from another app isn't a required check");
  head.statusCheckRollup.contexts.nodes[0].appId = 7;
  head.statusCheckRollup.contexts.pageInfo.hasNextPage = true;
  assert.equal(finishedAt(head, REQUIRED), undefined, "a partial page isn't proof");
});

test("rulesets and legacy protection both contribute checks, and failed reads aren't no requirements", async () => {
  const rules = [{ type: "required_status_checks", parameters: { required_status_checks: [{ context: "Rule", integration_id: 8 }] } }];
  assert.deepEqual(await requiredChecks(REPO, "main", async (p) => p.includes("/rules/") ? rules : { checks: REQUIRED }), [{ context: "Rule", app_id: 8 }, ...REQUIRED]);
  assert.deepEqual(await requiredChecks(REPO, "main", async (p) => {
    if (p.includes("/rules/")) return rules;
    throw new Error("GET protection: 404 absent");
  }), [{ context: "Rule", app_id: 8 }]);
  await assert.rejects(requiredChecks(REPO, "main", async () => { throw new Error("GET rules: 403 refused"); }), /403/);
});

test("the scheduled workflow token reads legacy requirements through the public branch rule", async () => {
  const refused = async (p) => {
    if (p.includes("/rules/")) return [];
    throw new Error("GET protection: 403 Resource not accessible by integration");
  };
  const run = async (q) => {
    assert.match(q, /ref\(qualifiedName:"refs\/heads\/main"\)/);
    return { repository: { ref: { branchProtectionRule: { requiredStatusCheckContexts: ["Build", "Tests"] } } } };
  };
  assert.deepEqual(await requiredChecks(REPO, "main", refused, run), [{ context: "Build" }, { context: "Tests" }]);
  await assert.rejects(requiredChecks(REPO, "main", refused, async () => ({ repository: { ref: { branchProtectionRule: null } } })), /403/, "unreadable legacy protection is never treated as no requirements");
});

test("a queue-less backlog opens the same issue, using check-pass time rather than auto-merge time", async () => {
  const prs = Array.from({ length: 11 }, (_, i) => finishedPr(i + 1));
  prs.push(finishedPr(20, commit("failed", -9)));
  prs.at(-1).commits.nodes[0].commit.statusCheckRollup.contexts.nodes[1].conclusion = "FAILURE";
  for (const over of [{ autoMergeRequest: null }, { isDraft: true }, { mergeable: "CONFLICTING" }, { mergeStateStatus: "BLOCKED" }, { reviewDecision: "REVIEW_REQUIRED" }, { baseRefName: "release" }]) prs.push({ ...finishedPr(30), ...over });
  const run = async (q) => q.includes("object(oid:") ? { repository: { object: prs.find((p) => q.includes(`oid:"${p.commits.nodes[0].commit.oid}"`)).commits.nodes[0].commit } } : { repository: { pullRequests: { nodes: [1, 2].map((n) => ({ mergedAt: at(-n), baseRefName: "main" })) }, mergeQueue: null } };
  const read = await finishedPace(REPO, "main", prs, at(0), run, protection);
  assert.deepEqual([read.queued, read.landed, read.waited], [11, 2, 9]);
  const step = nextStep(REPO, read, undefined, at(0));
  assert.match(step.open.body, /has no merge queue/);
  assert.match(step.open.body, /checks passed since 29\/12 15:00/);
  assert.doesNotMatch(step.open.body, /\/queue/);
});

test("catching up repeatedly preserves the first pass, but a new author's change starts a new wait", async () => {
  const original = commit("original", -11);
  const updated = commit("updated", -6, "original");
  const current = commit("current", -1, "updated");
  const parents = { original, updated, current };
  const run = async (q) => q.includes("object(oid:") ? { repository: { object: parents[/object\(oid:"([^"]+)"/.exec(q)[1]] } } : { repository: { pullRequests: { nodes: [] } } };
  const read = (head) => {
    parents[head.oid] = head;
    return finishedPace(REPO, "main", [finishedPr(1, head)], at(0), run, protection);
  };
  assert.equal((await read(current)).waited, 11);
  assert.equal((await read(commit("new-change", -1))).waited, 1);
  const untested = commit("untested", -1, "original");
  untested.statusCheckRollup.contexts.nodes[1].status = "IN_PROGRESS";
  assert.equal((await read(untested)).queued, 0, "catch-up checks must finish before it's counted again");
  await assert.rejects(read(commit("broken", -1, "missing")), /original check pass/);
});

test("fetchState measures queue-less finished work, excludes standing holds, and uses no pace reads for quiet repositories", async () => {
  const held = { ...finishedPr(9), comments: { nodes: [{ body: "Waiting on more proof", authorAssociation: "MEMBER" }] } };
  const prs = [...Array.from({ length: 5 }, (_, i) => finishedPr(i + 1)), held];
  const queries = [];
  const run = async (q) => {
    queries.push(q);
    if (q.includes("object(oid:")) return { repository: { object: prs.find((p) => q.includes(`oid:"${p.commits.nodes[0].commit.oid}"`)).commits.nodes[0].commit } };
    if (q.includes("states:MERGED")) return { repository: { pullRequests: { nodes: [] }, mergeQueue: null } };
    return { r0: {
      nameWithOwner: REPO, isPrivate: false, mergeQueue: null,
      defaultBranchRef: { name: "main", target: { oid: "main", committedDate: at(0) } },
      pullRequests: { nodes: prs, pageInfo: { hasNextPage: false } },
    } };
  };
  const rest = async (p) => p.includes("/rules/") || p.includes("/protection/") || p.includes("/check-runs?") ? protection(p) : { workflow_runs: [] };
  const { mains } = await fetchState([REPO], run, rest, at(0));
  assert.equal(mains[0].pace.queued, 5);
  assert.ok(nextStep(REPO, mains[0].pace, undefined, at(0)).open);
  prs.splice(0);
  queries.splice(0);
  const quiet = await fetchState([REPO], run, rest, at(0));
  assert.equal(quiet.mains[0].pace.queued, 0);
  assert.equal(queries.length, 1, "quiet repositories spend nothing on pace");
});

test("same-name optional checks cannot hide a pass, and distinct required sources cannot borrow it", async () => {
  const head = commit("h", -9);
  const optional = { ...check("Build", -1, "FAILURE"), databaseId: 3, appId: 8, isRequired: false };
  head.statusCheckRollup.contexts.nodes.push(optional);
  assert.equal(finishedAt(head, REQUIRED), at(-9));
  const pr = finishedPr(1, head);
  const run = async (q) => q.includes("object(oid:") ? { repository: { object: head } } : { repository: { pullRequests: { nodes: [] } } };
  const rest = async (p) => p.includes("/check-runs?") ? { check_runs: [1, 2, 3].map((id) => ({ id, app: { id: id === 3 ? 8 : 7 } })) } : protection(p);
  assert.equal((await finishedPace(REPO, "main", [pr], at(0), run, rest)).queued, 1);
  head.statusCheckRollup.contexts.nodes.pop();
  assert.equal(finishedAt(head, [...REQUIRED, { context: "Build", app_id: 8 }]), undefined, "a second required app must supply its own pass");
  head.statusCheckRollup.contexts.nodes.push({ __typename: "StatusContext", context: "Build", state: "FAILURE", createdAt: at(-10), isRequired: true });
  assert.equal(finishedAt(head, REQUIRED), undefined, "a required status cannot borrow a passing check run's verdict");
});

test("a verified manual base merge preserves the wait, but merging another change does not", async () => {
  const original = commit("original", -11);
  const manual = commit("manual", -1, "original");
  manual.author.name = "An author";
  manual.parents.nodes.push({ oid: "second" });
  const run = async (q) => q.includes("object(oid:") ? { repository: { object: q.includes('oid:"manual"') ? manual : original } } : { repository: { pullRequests: { nodes: [] } } };
  const read = (status) => finishedPace(REPO, "main", [finishedPr(1, manual)], at(0), run, async (p) => p.includes("/compare/") ? { status } : protection(p));
  assert.equal((await read("ahead")).waited, 11);
  assert.equal((await read("diverged")).waited, 1);
});

test("all pages of required checks are read, and unreadable identities don't become a short backlog", async () => {
  const head = commit("h", -9);
  const run = async (q) => {
    if (!q.includes("object(oid:")) return { repository: { pullRequests: { nodes: [] } } };
    const last = q.includes('after:"next"');
    return { repository: { object: { ...head, statusCheckRollup: { contexts: {
      nodes: [check(last ? "Tests" : "Build", -9)],
      pageInfo: { hasNextPage: !last, endCursor: last ? null : "next" },
    } } } } };
  };
  assert.equal((await finishedPace(REPO, "main", [finishedPr(1, head)], at(0), run, protection)).queued, 1);
  await assert.rejects(finishedPace(REPO, "main", [finishedPr(1, head)], at(0), run, async (p) => p.includes("/check-runs?") ? { check_runs: [] } : protection(p)), /app identity/);
});
