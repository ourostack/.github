#!/usr/bin/env node
// Moves a fix for a merge queue, a red main or something a person is hitting now to the front of its merge queue at
// a moment when that costs almost nothing: once, and once more if it's queued again after its build then failed there or it
// stepped aside for another pull request that has merged since (#1192).
// Without this it would wait behind the failures it fixes (ourostack/ouroboros#4033), or behind everything else while
// somebody keeps hitting the problem (#998). A jump restarts every build in progress, so it waits until the queue has just
// restarted anyway, as it does when an entry at the front fails. That may never happen, so after RESTART_MS it goes anyway
// (#1144), as long as this job's last move in that queue is as long ago, and at a moment within the next hour when the builds it
// would restart are still young, if there is one (#1237). One labelled `fixes-the-queue` goes in front of the
// others, because without it their builds can fail on the very problem it fixes (#1025).
// One that conflicts with a pull request that stays ahead of it keeps its place and is told so: GitHub couldn't build it there.
// The rule: agents/prs-merge-within-30-minutes.md ("A fix for the queue or a red main goes first").
//
//   node tools/queue-fixes-first/queue-fixes-first.mjs --minutes 9   # look every 20 seconds while a fix waits
//   node tools/queue-fixes-first/queue-fixes-first.mjs --dry-run     # look once and only say what it would do
//
// Needs GH_TOKEN with contents and pull requests write, and READ_TOKEN to read job logs if that one may not.

import { execFileSync } from "node:child_process";
import { appendFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { everyWait, standingWaits } from "../pr-clock/pr-clock.mjs";
import { aboutRedMain, filedForSlowChecks } from "../pr-clock/red-owner.mjs";
import { TRANSIENT, QUOTA_OUT, ghArgs } from "../rearm-merges/rearm-merges.mjs";
import { MARKER as OWN_TESTS_MARKER, jobLog, whatFailed } from "../rearm-merges/own-tests.mjs";
import { baseConflictChecker } from "../rearm-merges/base-conflicts.mjs";
import { comparePath, hasNewVersion, versionsQuery } from "../rearm-merges/new-workflow.mjs";

const RULE = "https://github.com/ourostack/.github/blob/main/agents/prs-merge-within-30-minutes.md#a-fix-for-the-queue-or-a-red-main-goes-first";
const KEEPER = "ouro-merge-keeper";
export const FRESH_MS = 3 * 60 * 1000;
const LOOK_EVERY_MS = 20 * 1000;
const OWN_TESTS_MS = 5 * 60 * 1000;
const QUEUE_LABEL = "fixes-the-queue";
// How long the other fixes wait for one labelled for the queue at each step on its way in. From auto-merge to joining, such
// fixes took 29 to 87 minutes in ouroboros on 28 and 29 December 2026, and ouro-ui#7483 took 161.
export const LEAD_MS = 3 * 60 * 60 * 1000;
// How long a queued fix waits for the queue to restart by itself. In ouroboros, on 28 to 30 December 2026, it did so about every
// 100 minutes, then not at all for over an hour once a failed build no longer stopped the ones behind it. After a restart it
// took a median of 77 minutes to merge anything, so with a much shorter wait the pull requests that aren't fixes might never
// merge (#1144). All the fixes that are ready go together, and this job's last move in the queue has to be this long ago too. The
// fix's own wait isn't enough: one that is queued for longer and only then gets a label is due at once, and on 30 December four of
// those helped restart the queue six times in 78 minutes, with nothing merged.
export const RESTART_MS = 2 * 60 * 60 * 1000;
// Once a move without a restart is due, how long it waits for a moment when the builds it would restart are this young on
// average. In ouroboros, on 30 and 31 December 2026, such moves threw away builds that were 117, 65 and 29 minutes old. Trying every
// minute of 16 hours there, waiting up to an hour lost a quarter less work and found such a moment 7 times in 10 (#1237).
export const YOUNG_MS = 20 * 60 * 1000;
export const PATIENCE_MS = 60 * 60 * 1000;

// A pull request says it is such a fix with a label, or by closing an open issue: one about its repository's red main, one
// labelled `priority` because somebody is hitting the problem now, or one that links a run the merge queue started and that failed, as an issue about a test that knocks out entries does.
// A comment on the issue can link that run too, but then the issue or the comment has to name a test that failed in it: comments also link runs that failed on
// something else (#1172). A comment that links another issue may be about that one, so there only the name in this issue counts.
// For those last two, a sentence that starts with `Relates to #n` counts as well: a fix says so when its issue stays open until
// somebody has tried it (#1105), and most fixes for what a person is hitting do.
const OPEN = "org:ourostack is:public is:open";
const ISSUE = "... on Issue{title labels(first:20){nodes{name}} repository{nameWithOwner} closedByPullRequestsReferences(first:5){nodes{id repository{nameWithOwner}}}}";
const FIXES = `query{
  labelled:search(query:"${OPEN} is:pr label:${QUEUE_LABEL},fixes-main,red-main-fix,priority",type:ISSUE,first:50){nodes{... on PullRequest{id}}}
  titled:search(query:"${OPEN} is:issue in:title \\"main is red\\"",type:ISSUE,first:50){nodes{${ISSUE}}}
  reported:search(query:"${OPEN} is:issue in:title \\"main red\\"",type:ISSUE,first:50){nodes{${ISSUE}}}
  filed:search(query:"${OPEN} is:issue label:fixes-main",type:ISSUE,first:50){nodes{${ISSUE}}}
  hit:search(query:"${OPEN} is:issue label:priority linked:pr",type:ISSUE,first:100){nodes{${ISSUE}}}
  queued:search(query:"${OPEN} is:pr is:queued linked:issue",type:ISSUE,first:100){nodes{... on PullRequest{
    id repository{nameWithOwner} closingIssuesReferences(first:5){nodes{id number title body updatedAt repository{nameWithOwner}}}}}}}`;
const RELATING = `query($after:String){relating:search(query:"${OPEN} is:pr is:queued in:body \\"relates to\\"",type:ISSUE,first:100,after:$after){
  pageInfo{hasNextPage endCursor} nodes{... on PullRequest{id bodyHTML repository{nameWithOwner}}}}}`;
const related = (urls) => `query{${urls.map((url, i) => `i${i}:resource(url:"${url}"){... on Issue{id number state title body updatedAt labels(first:20){nodes{id name}} repository{nameWithOwner}}}`).join(" ")}}`;
const remarks = (ids) => `query{comments:nodes(ids:${JSON.stringify(ids)}){... on Issue{id comments(last:100){nodes{body bodyHTML}}}}}`;
const jobs = (name, how, more = "") => `${name}:checkRuns(first:100,filterBy:{checkType:LATEST,conclusions:[${how}]}){nodes{completedAt ${more}}}`;
const runs = (urls) => `query{${urls.map((url, i) => `r${i}:resource(url:"${url}"){... on WorkflowRun{event checkSuite{conclusion ${jobs("failed", "FAILURE,TIMED_OUT", "detailsUrl")} ${jobs("stopped", "CANCELLED", "detailsUrl annotations(first:10){nodes{message}}")}}}}`).join(" ")}}`;
const merges = (urls) => `query{${urls.map((url, i) => `p${i}:resource(url:"${url}"){... on PullRequest{mergedAt}}`).join(" ")}}`;
// How many of its last queue events one read holds.
const EVENTS = 20;
const waiting = (ids) => `query{nodes(ids:${JSON.stringify(ids)}){... on PullRequest{
  id number headRefOid baseRefName isInMergeQueue changedFiles repository{owner{login} name} labels(first:20){nodes{name}}
  mergeQueueEntry{position jump} autoMergeRequest{enabledAt}
  mergeable commits(last:1){nodes{commit{statusCheckRollup{state}}}}
  comments(last:100){totalCount nodes{body createdAt authorAssociation author{login} url}}
  timelineItems(last:${EVENTS},itemTypes:[ADDED_TO_MERGE_QUEUE_EVENT,REMOVED_FROM_MERGE_QUEUE_EVENT]){nodes{__typename
    ... on AddedToMergeQueueEvent{createdAt actor{login}} ... on RemovedFromMergeQueueEvent{createdAt reason actor{login}}}}}}}`;
const BUILDS = `query($owner:String!,$name:String!,$branch:String!){repository(owner:$owner,name:$name){object(expression:$branch){oid} mergeQueue(branch:$branch){
  configuration{mergeMethod} entries(first:50){nodes{position jump state pullRequest{number headRefOid} headCommit{statusCheckRollup{state} checkSuites(first:1){nodes{createdAt}}}}}}}}`;
// The pull requests that changed last, with what shows that this job moved them.
const HISTORY = `query($owner:String!,$name:String!,$branch:String!,$after:String){repository(owner:$owner,name:$name){
  pullRequests(baseRefName:$branch,orderBy:{field:UPDATED_AT,direction:DESC},first:100,after:$after){pageInfo{hasNextPage endCursor} nodes{updatedAt
    comments(last:50){nodes{body createdAt author{login}}}
    timelineItems(last:${EVENTS},itemTypes:[REMOVED_FROM_MERGE_QUEUE_EVENT]){nodes{... on RemovedFromMergeQueueEvent{createdAt actor{login}}}}}}}}`;
const OUT = "mutation($id:ID!){dequeuePullRequest(input:{id:$id}){mergeQueueEntry{position}}}";
const FRONT = "mutation($id:ID!,$head:GitObjectID!){enqueuePullRequest(input:{pullRequestId:$id,expectedHeadOid:$head,jump:true}){mergeQueueEntry{position}}}";
const BACK = "mutation($id:ID!,$head:GitObjectID!){enqueuePullRequest(input:{pullRequestId:$id,expectedHeadOid:$head}){mergeQueueEntry{position}}}";
const LABEL = "mutation($id:ID!,$label:ID!){addLabelsToLabelable(input:{labelableId:$id,labelIds:[$label]}){clientMutationId}}";
const NOTE = "mutation($id:ID!,$body:String!){addComment(input:{subjectId:$id,body:$body}){clientMutationId}}";

const slug = (pr) => `${pr.repository.owner.login}/${pr.repository.name}`;

const label = (pr) => `${slug(pr)}#${pr.number}`;
const fixesQueue = (pr) => pr.labels.nodes.some((l) => l.name === QUEUE_LABEL);
const isGreen = (pr) => pr.commits?.nodes?.[0]?.commit?.statusCheckRollup?.state === "SUCCESS";

const mayPass = (err) => TRANSIENT.test(err.message) || QUOTA_OUT.test(err.message);

// Somebody put it on hold, or it has more comments than one read holds, so a hold or this job's note could be missed.
const isHeld = (pr) => standingWaits(pr).length > 0 || pr.comments.totalCount >= 100;

const marker = (pr) => `<!-- queue-fixes-first: ${pr.headRefOid} -->`;
const eventsSinceMove = (pr) => pr.timelineItems.nodes.filter((e) => e.createdAt >= moveNotes(pr).at(-1)?.createdAt);
const moveNotes = (pr) => pr.comments.nodes.filter((c) => c.author?.login === KEEPER && c.body.includes(marker(pr)));

// In ouroboros the merge keeper takes an entry out once its build and two on top fail on the same thing, before GitHub would, so
// GitHub calls that removal "manual". The keeper's comment just before, with no other queue event between, tells it apart from
// every other removal (../rearm-merges/own-tests.mjs).
const failedOwnTests = (pr, event) => event?.__typename === "RemovedFromMergeQueueEvent" && event.actor?.login === KEEPER
  && pr.comments.nodes.some((c) => c.author?.login === KEEPER && c.body.includes(OWN_TESTS_MARKER)
    && c.createdAt <= event.createdAt && Date.parse(event.createdAt) - Date.parse(c.createdAt) < OWN_TESTS_MS
    && !pr.timelineItems.nodes.some((e) => e !== event && e.createdAt > c.createdAt && e.createdAt < event.createdAt));
const buildFailed = (pr, event) => ["failed_checks", "checks_timed_out"].includes(event?.reason) || failedOwnTests(pr, event);

// Each time it left the queue since the move, with when it had last joined before that and when it joined again. Null if this job
// isn't the one that took it out and put it back for the move: then GitHub may refuse to let it, as it does for a workflow file
// (#994), so it isn't taken out again. Null too if the events go back further than one read holds.
function exitsSinceMove(pr) {
  const since = eventsSinceMove(pr);
  if (since.length >= EVENTS || since[0]?.__typename !== "RemovedFromMergeQueueEvent" || since.slice(0, 2).some((e) => e.actor?.login !== KEEPER)) return null;
  return since.flatMap((event, i) => (i < 2 || event.__typename !== "RemovedFromMergeQueueEvent" ? []
    : [{ event, joined: since[i - 1].createdAt, again: since[i + 1]?.createdAt }]));
}

// The pull requests that a hold says it waits for: those in the sentence that says what it waits on and in each that says what
// ends the wait, which `gh ouro-pr wait` takes anywhere in the text. Those after "because" are a reason, and other sentences say
// who looks or what else happened. `other/repo#1` is another repository's.
const WHAT_ENDS = /what ends the wait[*_`]*(?::|\s+(?:is|will be)\b|\s*[—–-])[\s*_`:+-]*([^\n]*)/gi;
function waitsFor(hold, repo) {
  const what = [hold.said, ...[...hold.body.matchAll(WHAT_ENDS)].map((end) => end[1])]
    .map((words) => words.split(/\bbecause\b|\bwho (?:looks|starts|runs)\b|(?<!\b(?:i\.e|e\.g|cf|vs))[.!?][*_`)\]]*\s/i)[0]).join("\n");
  const own = repo.replaceAll(".", "\\.");
  const names = new RegExp(`(?:https://github\\.com/${own}/pull/|(?<![\\w/.-])(?:${own})?#)(\\d+)\\b`, "gi");
  return [...new Set([...what.matchAll(names)].map((name) => name[1]))].slice(0, 5);
}

// The pull requests somebody took it out to wait for at this exit. A hold counts if it was written before it was queued again:
// `gh ouro-pr wait` takes it out first and comments a few seconds later.
function steppedAsideFor(pr, { event, joined, again }) {
  if (event.reason !== "manual" || event.actor?.login === KEEPER) return [];
  return everyWait(pr).filter((hold) => hold.createdAt >= joined && !(hold.createdAt > again)).flatMap((hold) => waitsFor(hold, slug(pr)));
}

// Whether, since the move, it stepped aside for a pull request that merged after it left, and left for nothing else but that and
// failed builds. GitHub has to say what merged.
async function readStepAside(pr, gql) {
  const exits = moveNotes(pr).length === 1 ? (exitsSinceMove(pr) ?? []).filter(({ event }) => !buildFailed(pr, event)) : [];
  const asides = exits.map((exit) => ({ left: exit.event.createdAt, numbers: steppedAsideFor(pr, exit) }));
  if (!asides.length || asides.some(({ numbers }) => !numbers.length)) return false;
  const all = [...new Set(asides.flatMap(({ numbers }) => numbers))];
  const found = await gql(merges(all.map((number) => `https://github.com/${slug(pr)}/pull/${number}`)), {});
  return asides.every(({ left, numbers }) => numbers.some((number) => found[`p${all.indexOf(number)}`]?.mergedAt > left));
}

// This commit may still be moved: this job never tried to, or it hasn't left the queue since the last try, or it earned a
// second go, because its build failed once, which can be somebody else's flaky test, or because it stepped aside. A try GitHub
// refused outright counts as one, so then there is no second go. Without a limit, a broken pull request would restart the queue
// over and over.
function hasGo(pr) {
  if (!eventsSinceMove(pr).some((e) => e.__typename === "RemovedFromMergeQueueEvent")) return true;
  const exits = exitsSinceMove(pr);
  return moveNotes(pr).length === 1 && Boolean(pr.steppedAside || (exits?.length === 1 && buildFailed(pr, exits[0].event)));
}

const isBehind = (pr) => Boolean(pr.isInMergeQueue && pr.mergeQueueEntry && !pr.mergeQueueEntry.jump && pr.mergeQueueEntry.position > 1) && hasGo(pr);

// With both names of a renamed file, because a merge carries what the base changed under the old name into the new one.
const workflowsOf = (pr) => [...new Set(pr.files.map((file) => [file.filename, file.previous_filename].filter(Boolean))
  .filter((names) => names.some((name) => name.startsWith(".github/workflows/"))).flat())];

const hasAllFiles = (pr) => Array.isArray(pr.files) && pr.files.length > 0 && pr.files.length === pr.changedFiles
  && pr.files.every((file) => typeof file.filename === "string");

// Whether GitHub would let this job put it back. A partial file list can't show that. `newWorkflow` is from `makesNewWorkflow`.
const canRequeue = (pr) => hasAllFiles(pr) && !pr.newWorkflow;

// How long it has been queued without a break.
const queuedFor = (pr, now) => now - Date.parse(pr.timelineItems.nodes.findLast((e) => e.__typename === "AddedToMergeQueueEvent")?.createdAt);

// GitHub queues a pull request only once its required checks have passed, and merges it with an optional one that failed. So a queued one
// that has one is as ready as it gets. ourostack/ouroboros#5928 and #5954 kept their places on 31 December 2026 over such a check.
const hasPassed = (pr) => isGreen(pr) || hasRed(pr);
const hasRed = (pr) => ["FAILURE", "ERROR"].includes(pr.commits?.nodes?.[0]?.commit?.statusCheckRollup?.state);

export const canGoFirst = (pr) => canRequeue(pr) && isBehind(pr) && hasPassed(pr) && !isHeld(pr);

// Nothing stops it: its checks haven't failed, it doesn't conflict and it isn't on hold.
const canGoOn = (pr) => !hasRed(pr) && pr.mergeable !== "CONFLICTING" && !isHeld(pr);

// It can go first soon: it joins the queue by itself once its required checks pass, or it's queued and an optional check
// still runs. The queue may restart just after that, so somebody has to be looking.
export function canSoonGoFirst(pr) {
  if (!canRequeue(pr) || !canGoOn(pr)) return false;
  if (!pr.isInMergeQueue) return Boolean(pr.autoMergeRequest) && hasGo(pr);
  return isBehind(pr) && !isGreen(pr);
}

// The others wait for it: it's labelled for the queue and is first without a jump, can go first now or soon, or its build in
// the queue just failed and it may be queued again. Waiting starts afresh when auto-merge goes on, when it's queued and when
// it drops out, and after LEAD_MS it counts as stuck. The first entry needs no limit, because GitHub merges it or drops it.
// Behind one that jumped, the others land after it anyway.
function isLeading(pr, now) {
  if (!fixesQueue(pr)) return false;
  if (pr.mergeQueueEntry?.position === 1) return !pr.mergeQueueEntry.jump;
  const last = pr.timelineItems.nodes.at(-1);
  const dropped = !pr.isInMergeQueue && buildFailed(pr, last) && canRequeue(pr) && canGoOn(pr) && hasGo(pr);
  return (dropped || canSoonGoFirst(pr) || canGoFirst(pr)) && now - Date.parse(pr.autoMergeRequest?.enabledAt ?? last?.createdAt) < LEAD_MS;
}

// This job took this very commit out to move it, and it never went back in. The same app's other job
// (tools/rearm-merges) also takes entries out, on purpose, so the note written just before a move tells them apart.
export function leftOut(pr) {
  if (pr.isInMergeQueue || !hasPassed(pr) || pr.mergeable !== "MERGEABLE" || standingWaits(pr).length || pr.comments.totalCount > 100) return false;
  const note = moveNotes(pr).at(-1);
  const events = pr.timelineItems.nodes;
  const out = events.at(-1);
  // A comment from before the move is left over from a removal that never happened, so it doesn't explain this one.
  const tookOut = failedOwnTests(pr, out) && pr.comments.nodes.some((c) => c.author?.login === KEEPER && c.body.includes(OWN_TESTS_MARKER)
    && c.createdAt >= note?.createdAt && c.createdAt <= out.createdAt);
  return Boolean(note && !tookOut && out?.__typename === "RemovedFromMergeQueueEvent" && out.actor?.login === KEEPER && out.createdAt >= note.createdAt
    && !events.some((e) => e.__typename === "AddedToMergeQueueEvent" && e.createdAt > note.createdAt));
}

// Every build a jump would restart is new, so that loses a few minutes at most. A build whose checks haven't started counts
// as new. One that jumped earlier stays ahead of the next jump and keeps its build, so its age doesn't matter.
export function justRestarted(entries, now) {
  return entries.some((e) => e.headCommit) && agesLost(entries, now).every((age) => age < FRESH_MS);
}

// How old each build is that a jump would restart.
const agesLost = (entries, now) => entries.filter((e) => e.headCommit && !e.jump).map((e) => {
  const started = e.headCommit.checkSuites?.nodes?.[0]?.createdAt;
  return started ? now - Date.parse(started) : 0;
});

const areYoung = (entries, now) => {
  const ages = agesLost(entries, now);
  return ages.reduce((sum, age) => sum + age, 0) <= ages.length * YOUNG_MS;
};

// More than half of the builds a jump would restart have failed already, so finishing the others isn't worth a wait for what fixes them.
// In ouroboros, on 31 December 2026, a fix for the queue (#5981) waited while 9 of 15 had failed and none had passed. One broken pull request
// also fails every build behind it, which is why those ahead of it count even before they say anything. A failed optional check counts too:
// asking which are required would cost a long read at every look, and a move is made at most once in RESTART_MS.
const areFailing = (entries) => {
  const lost = entries.filter((e) => e.headCommit && !e.jump);
  const failed = lost.filter((e) => ["FAILURE", "ERROR"].includes(e.headCommit.statusCheckRollup?.state)).length;
  return failed >= 3 && failed > lost.length / 2;
};

// It has waited long enough for a restart, or it's labelled for a queue that is failing. And no build of it is running that a jump would
// throw away, and nothing says the jump would be for nothing: it conflicts, or two tries since then changed nothing.
const isOverdue = (pr, entries, now) => (queuedFor(pr, now) >= RESTART_MS || (fixesQueue(pr) && areFailing(entries))) && pr.mergeable !== "CONFLICTING"
  && moveNotes(pr).filter((note) => now - Date.parse(note.createdAt) < RESTART_MS).length < 2
  && !entries.some((e) => e.headCommit && e.pullRequest?.number === pr.number);

// When this job last moved a pull request in this queue, or 0 if that is too long ago to matter. It asks every pull request
// that changed since, because one that was moved may have merged or left. GitHub's search missed notes that were
// up to two hours old. A note with no removal by this app just after it is a move GitHub refused, which restarted nothing. One that
// GitHub took out and then wouldn't put first does count, because taking it out can restart builds too.
const MOVE_MS = 60 * 1000;
const HISTORY_MS = RESTART_MS + PATIENCE_MS;
async function readLastMove({ owner, name, branch }, gql, now) {
  let last = 0;
  for (let after = null; ;) {
    const { nodes, pageInfo } = (await gql(HISTORY, { owner, name, branch, ...(after && { after }) })).repository.pullRequests;
    for (const pr of nodes) {
      const outs = pr.timelineItems.nodes.filter((e) => e.actor?.login === KEEPER).map((e) => Date.parse(e.createdAt));
      const notes = pr.comments.nodes.filter((c) => c.author?.login === KEEPER && c.body.includes("<!-- queue-fixes-first: ")).map((c) => Date.parse(c.createdAt));
      last = Math.max(last, ...notes.filter((at) => outs.some((out) => out >= at && out - at < MOVE_MS)));
    }
    if (!pageInfo.hasNextPage || now - Date.parse(nodes.at(-1).updatedAt) >= HISTORY_MS) return now - last < HISTORY_MS ? last : 0;
    after = pageInfo.endCursor;
  }
}

// Which of these fixes conflict with something that would be ahead of them once they've moved: a pull request that jumped earlier, or
// a fix that goes in front of them now. `goers` is in the order they'd go. One GitHub can't build is in nobody's way
// (../rearm-merges/base-conflicts.mjs). One that conflicts with the base is listed with no numbers: that is its own trouble, not the
// others'. One that can't be tested moves as before. A branch stacked on an older version of one ahead can look like a conflict that
// a rebase queue would settle; it then keeps its place until that one has merged or left.
export function findClashes({ repo, base, baseOid, queueMethod, entries, goers }, { log, makeChecker = baseConflictChecker }) {
  const clashes = new Map();
  const at = (state, number, headRefOid) => ({ repo, base, baseOid, queueMethod, state, pullRequest: { number, headRefOid, mergeable: "MERGEABLE" } });
  const staying = entries.filter((e) => e.jump && e.state !== "UNMERGEABLE").map((e) => at(e.state, e.pullRequest.number, e.pullRequest.headRefOid));
  if (staying.length + goers.length < 2) return clashes;
  const asked = goers.map((pr) => at("UNMERGEABLE", pr.number, pr.headRefOid));
  const checker = makeChecker([...staying, ...goers.flatMap((pr, i) => [asked[i], at("QUEUED", pr.number, pr.headRefOid)])]);
  try {
    for (const entry of asked) {
      const { number } = entry.pullRequest;
      const verdict = checker.check(entry);
      if (verdict === "conflict") {
        clashes.set(number, []);
        continue;
      }
      const { numbers, unread } = verdict === "clean" ? checker.ahead(entry) : { numbers: [], unread: "some" };
      const real = numbers.filter((n) => clashes.get(n)?.length !== 0);
      if (real.length) clashes.set(number, real);
      if (unread) log(`${repo}#${number}: ${unread} of those ahead of it couldn't be tested for a conflict (${verdict})`);
    }
  } finally {
    checker.close();
  }
  return clashes;
}

const isIn = (err) => /already in the queue/i.test(err.message);
const isWorkflowRefusal = (err) => /refusing to allow .* workflow/i.test(err.message);
const toGoFirst = (pr) => `rebase its branch on \`${pr.baseRefName}\`, push, and run \`gh ouro-pr merge https://github.com/${slug(pr)}/pull/${pr.number}\``;

const clashMarker = (pr, number) => `<!-- queue-fixes-first-clash: ${pr.headRefOid} ${number} -->`;
// tools/rearm-merges tells it too, once GitHub has tried to build it.
const knowsClash = (pr, number) => pr.comments.nodes.some((c) => c.author?.login === KEEPER && (c.body.includes(clashMarker(pr, number))
  || c.body.match(/<!-- ourostack:rearm-merges:clash:([\d,]+) -->/)?.[1].split(",").includes(String(number))));
function clashNote(pr, numbers) {
  const them = numbers.map((n) => `#${n}`).join(", ").replace(/, (?=[^,]*$)/, " and ");
  const many = numbers.length > 1;
  return `This fix keeps its place in the queue for now, because it conflicts with ${them}, already at the front. GitHub couldn't build it behind ${many ? "those" : "that one"} ([the rule](${RULE})).\n\n- **If ${them} ${many ? "leave" : "leaves"} without merging,** there's nothing to do: this can go to the front at the next chance.\n- **If ${many ? "one of them" : them} merges,** the queue drops this. Then ${toGoFirst(pr)}. To be ready for that, settle the conflict now on another branch, because GitHub takes no push to this one while it's queued.\n${numbers.map((n) => clashMarker(pr, n)).join("\n")}`;
}

const staysMarker = (pr) => `<!-- queue-fixes-first-stays: ${pr.headRefOid} -->`;
const wasToldItStays = (pr) => pr.comments.nodes.some((c) => c.author?.login === KEEPER && c.body.includes(staysMarker(pr)));

// This job may not write workflow files, so GitHub refuses to queue a pull request for it when merging it makes a new version of
// one (../rearm-merges/new-workflow.mjs). A rebase queue replays each commit, so with the base merged into the branch, the versions in between may be new: that counts as new too.
// Asking GitHub instead means trying to queue it, which could undo somebody's removal, and is wrong while it's being built.
async function makesNewWorkflow(pr, { gql, readCompare }) {
  const paths = workflowsOf(pr);
  if (!paths.length) return false;
  const { base_commit: base, merge_base_commit: start, total_commits: total, commits } = await readCompare(pr);
  if (commits.length !== total) throw new Error(`GitHub listed ${commits.length} of its ${total} commits`);
  if (commits.some((commit) => commit.parents.length > 1)) return true;
  const at = { base: base.sha, start: start.sha, head: pr.headRefOid };
  const { repository: found } = await gql(versionsQuery(`${pr.repository.owner.login}/${pr.repository.name}`, at, paths), {});
  return hasNewVersion(found, paths);
}

// GitHub refuses to jump an entry that is already queued, so it comes out first and must then go back in: at the front
// or, if GitHub keeps refusing, at the end. A call GitHub answers with an error may still have worked, so a later look
// reads what happened. `onOut` runs once it's out, or may be. Returns false unless
// GitHub put it in front.
export async function moveToFront(pr, { gql, readCompare = realCompare, sleep, log, why = "The queue just restarted", onOut = () => {} }) {
  if (!canRequeue(pr)) return false;
  if (await makesNewWorkflow(pr, { gql, readCompare })) {
    log(`${label(pr)} stays where it is, because GitHub wouldn't let this job put it back`);
    return false;
  }
  await gql(NOTE, { id: pr.id, body: `${why}, so this fix goes to the front now ([the rule](${RULE})).\n${marker(pr)}` });
  try {
    await gql(OUT, { id: pr.id });
  } catch (err) {
    if (!mayPass(err)) throw err;
    log(`${label(pr)}: GitHub answered the removal with an error: ${err.message}`);
  }
  onOut();
  let refused;
  for (const wait of [0, 3000, 10000, 30000]) {
    await sleep(wait);
    try {
      await gql(FRONT, { id: pr.id, head: pr.headRefOid });
      return;
    } catch (err) {
      // It may be in front already, or never have left its place.
      if (isIn(err)) return (await gql(waiting([pr.id]), {}).catch(() => null))?.nodes[0]?.mergeQueueEntry?.jump === true;
      refused = err.message;
    }
  }
  await gql(BACK, { id: pr.id, head: pr.headRefOid }).catch(async (err) => {
    if (!isIn(err) && isWorkflowRefusal(err)) await gql(NOTE, { id: pr.id, body: `This fix is out of the queue, and GitHub won't let this job put it back, because this job may not write workflow files. Most likely \`${pr.baseRefName}\` has just changed one that this changes too. To queue it again, ${toGoFirst(pr)}.` }).catch((e) => log(e.message));
    if (!isIn(err)) throw new Error(`${label(pr)} is OUT of the queue until the next look puts it back. GitHub refused the front (${refused}) and the end (${err.message})`);
  });
  throw new Error(`${label(pr)} is at the end of the queue, because GitHub refused the front: ${refused}`);
}

// The issues in its own repository that a pull request says it relates to, at the start of a paragraph or sentence. Anywhere
// else, or in a quote, crossed out, in code or in a comment, it only mentions them. It reads the description as GitHub shows
// it, so GitHub decides what is code and which numbers are issues. A line can also start within a wrapped sentence, so there
// it takes a capital.
const NAMED = "(?:\u0001\\d+|\u0002)"; // An issue in the same repository, or anything else on GitHub with a number.
const ISSUES = `${NAMED}(?:(?:,| and|, and)\\s+${NAMED})*`;
// A quotation opens before a word and closes after one, so an inch mark or an apostrophe is neither. Nor is the one in '26 or '90s,
// or one right after code, a link or a quotation, as in `make`'s.
const QUOTED = [/(?<![\w`\u0002])["“](?=\S)([^]*?)["”](?!\w)/g, /(?<![\w`\u0002])['‘](?!(?:\d\ds?|em|til|tis|twas|n)\b)(?=\S)([^]*?)['’](?!\w)/gi];
const unquoted = (text) => QUOTED.reduce((rest, quoted) => rest.replace(quoted, (_, said) => `\`${/[.!?]\s*$/.test(said) ? "." : ""}`), text);
const SAID = new RegExp(`(?:^\\s*[Rr](?:elates|ELATES)|(?:\\n ?|[.!?]["”')\\]]*\\s+)R(?:elates|ELATES))\\s+[Tt][Oo]\\b(?:[:,\\s]|and\\b)*(${ISSUES})`, "g");
export function relatesTo({ bodyHTML, repository: { nameWithOwner: repo } }) {
  let html = bodyHTML.replace(/<pre\b[^]*?<\/pre>/g, "<p>").replace(/<code\b[^]*?<\/code>/g, "`")
    .replace(/<(del|s|strike)\b[^>]*>[^]*?<\/\1>/g, "\u0003").replace(/(?:, and|,| and)? ?\u0003(?=,| and\b)/g, "").replaceAll("\u0003", "");
  for (let before; before !== html;) {
    before = html;
    html = html.replace(/<blockquote\b(?:(?!<blockquote\b)[^])*?<\/blockquote>/g, "<p>");
  }
  const link = new RegExp(`<a\\b[^>]*\\shref="https://github\\.com/${repo.replaceAll(".", "\\.")}/issues/(\\d+)(?:#[^"]*)?"[^>]*>[^]*?</a>`, "gi");
  const other = /<a\b[^>]*\shref="https:\/\/github\.com\/[^"\/]+\/[^"\/]+\/(?:issues|pull)\/\d+[^"]*"[^>]*>[^]*?<\/a>/g;
  const text = html.replace(link, "\u0001$1").replace(other, "\u0002").replace(/\s+/g, " ").replace(/(?:<br\b[^>]*> ?)+/g, "\n")
    .replace(/<\/?(?:p|li|ul|ol|h[1-6]|hr|div|section|table|thead|tbody|tr|td|th|details|summary)\b[^>]*>/g, "\n\n").replace(/<[^>]*>/g, "").replaceAll("&quot;", '"');
  const numbers = text.split("\n\n").flatMap((part) => [...unquoted(part).matchAll(SAID)])
    .flatMap((said) => [...said[1].matchAll(/\u0001(\d+)/g)].map((issue) => issue[1]));
  return [...new Set(numbers)].slice(0, 5).map((number) => `https://github.com/${repo}/issues/${number}`);
}

// GitHub answers a pull request's number as an open Issue too; only its id tells them apart.
const isOpenIssue = (issue) => issue?.state === "OPEN" && !issue.id.startsWith("PR_");

async function findRelating(gql) {
  const prs = [];
  for (let after = null; ;) {
    const { nodes, pageInfo } = (await gql(RELATING, after ? { after } : {})).relating;
    prs.push(...nodes.map((pr) => ({ ...pr, urls: relatesTo(pr) })).filter((pr) => pr.urls.length));
    if (!pageInfo.hasNextPage) break;
    after = pageInfo.endCursor;
  }
  const urls = [...new Set(prs.flatMap((pr) => pr.urls))];
  const issues = {};
  for (let i = 0; i < urls.length; i += 100) {
    const some = urls.slice(i, i + 100);
    const found = await gql(related(some), {});
    some.forEach((url, j) => { issues[url] = found[`i${j}`]; });
  }
  return prs.map((pr) => ({ ...pr, issues: pr.urls.map((url) => issues[url]).filter(isOpenIssue) }));
}

const ownIssues = (pr) => pr.issues.filter((issue) => issue.repository.nameWithOwner === pr.repository.nameWithOwner);
// The `priority` label of an open issue in its own repository that somebody is hitting now, when it says it relates to one.
const URGENT_LABEL = "priority";
const urgentLabel = (pr) => ownIssues(pr).filter((issue) => !filedForSlowChecks(issue)).flatMap((issue) => issue.labels?.nodes ?? []).find((l) => l.name === URGENT_LABEL)?.id;

const linksIn = (text, repo) => (text.match(/https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/actions\/runs\/\d+/g) ?? [])
  .filter((url) => url.startsWith(`https://github.com/${repo}/`));
const runLinks = (pr) => ownIssues(pr).flatMap((issue) => linksIn(issue.body, issue.repository.nameWithOwner));

// GitHub stops a queue run once its entry is dropped, so a run whose job failed often ends as cancelled. A healthy run that is
// stopped can also hold a failed job: a summary job that runs last and sees the others cancelled. So the failure has to come first.
// GitHub also calls a job cancelled when it hung until its time limit, which is a failure; only its note tells the two apart.
const ranOutOfTime = (job) => job.annotations?.nodes.some((note) => /^The job\b.* has exceeded the maximum execution time/.test(note.message));
function hasFailed(suite) {
  if (suite?.conclusion !== "CANCELLED") return suite?.conclusion === "FAILURE";
  const first = (list) => Math.min(...list.map((job) => Date.parse(job.completedAt)));
  return first([...suite.failed.nodes, ...suite.stopped.nodes.filter(ranOutOfTime)]) < first(suite.stopped.nodes.filter((job) => !ranOutOfTime(job)));
}

// Whether a text names a test, given what its job's log calls it: `suite::test` from Rust, `file > suite > test` from Vitest.
// People often leave out the path or suite in front, so the last part is enough, unless it's a single word such as `works`,
// which any text may hold: that needs the part before it too. What does stand in front has to agree, because `stops::it_works`
// isn't `socket::it_works`. A file may be written without its folders.
export function namesTest(said, test) {
  const oneSpace = (text) => text.replace(/[ \t]+/g, " ");
  const between = test.includes(" > ") ? " > " : "::";
  const parts = oneSpace(test).split(between).map((part) => part.trim());
  const file = between === "::" ? "" : `/${parts[0].split(" ").at(-1)}`;
  const last = parts.pop();
  const text = oneSpace(said).replace(/^(?: ?(?:[-*+>]|\d+\.)(?=\s))+/gm, ""); // The marks of a quote or a list aren't part of a name.
  if (!last) return text.includes(oneSpace(test).trim());
  // Each place the name stands looks back only as far as the name is long, so a long comment can't hold up the job.
  for (let at = text.indexOf(last); at >= 0; at = text.indexOf(last, at + 1)) {
    if (/\w$/.test(last) && /\w/.test(text[at + last.length] ?? "")) continue;
    let start = at;
    let agreed = 0;
    for (; text.endsWith(between, start); agreed++) {
      const end = start - between.length;
      const part = parts.at(-1 - agreed);
      const path = agreed === parts.length - 1 && /[^\s`'"(\[]+$/.exec(text.slice(Math.max(0, end - file.length - 1), end))?.[0];
      const written = part && text.endsWith(part, end) ? part : path && file.endsWith(`/${path}`) ? path : "";
      if (!written) {
        agreed = -1;
        break;
      }
      start = end - written.length;
    }
    if (agreed >= 0 && !/\w/.test(text[start - 1] ?? "") && (agreed || /[\s_]/.test(last))) return true;
  }
  return false;
}

// Whether a comment links another issue, as one does that says a run failed on something else. It reads the comment as GitHub
// shows it, because only there does a number say whether it's an issue or a pull request.
const pointsElsewhere = (html, issue) => [...html.matchAll(/\shref="https:\/\/github\.com\/([^"\/]+\/[^"\/]+)\/issues\/(\d+)/g)]
  .some(([, repo, number]) => repo.toLowerCase() !== issue.repository.nameWithOwner.toLowerCase() || Number(number) !== issue.number);

// `known` keeps what was read, because reading it again at every look would use up the API allowance: for each run that has
// ended, whether it failed in the queue, with its failed jobs; what each of those jobs says failed; and each issue's comments.
export const nothingKnown = () => ({ runs: new Map(), failures: new Map(), comments: new Map() });

async function readRuns(links, gql, known) {
  const urls = [...new Set(links)].filter((url) => !known.runs.has(url));
  for (let i = 0; i < urls.length; i += 50) {
    const some = urls.slice(i, i + 50);
    const found = await gql(runs(some), {});
    some.forEach((url, j) => {
      const run = found[`r${j}`];
      if (run?.checkSuite?.conclusion) known.runs.set(url, { failed: run.event === "merge_group" && hasFailed(run.checkSuite), jobs: [...run.checkSuite.failed?.nodes ?? [], ...(run.checkSuite.stopped?.nodes ?? []).filter(ranOutOfTime)] });
    });
  }
}

async function readComments(issues, gql, known) {
  const ids = [...new Set(issues.filter((issue) => known.comments.get(issue.id)?.updatedAt !== issue.updatedAt).map((issue) => issue.id))];
  const updated = new Map(issues.map((issue) => [issue.id, issue.updatedAt]));
  for (let i = 0; i < ids.length; i += 20) { // 50 at once came to 1.4 MB.
    for (const issue of (await gql(remarks(ids.slice(i, i + 20)), {})).comments.filter(Boolean)) {
      known.comments.set(issue.id, { updatedAt: updated.get(issue.id), comments: issue.comments.nodes });
    }
  }
}

// GitHub answered that the log is gone or refused, or it's too big to read, so another try wouldn't help.
const isFinal = (err, why) => (err.code && err.code !== "ETIMEDOUT") || (/HTTP 4(?!29)\d\d/.test(why) && !/rate limit|abuse detection/i.test(why));

// What the logs of a run's failed jobs name. One that can't be read names nothing. `known.unread` says that another look may read it.
async function testsFailedIn(url, { readLog, log, known }) {
  const all = [];
  for (const { detailsUrl } of known.runs.get(url).jobs) {
    if (!/\/actions\/runs\/\d+\/job\/\d+/.test(detailsUrl)) continue; // An app can add a check that has no log.
    if (!known.failures.has(detailsUrl)) {
      try {
        known.failures.set(detailsUrl, [...whatFailed(await readLog(detailsUrl))]);
      } catch (err) {
        const why = String(err.stderr || err.message).trim();
        log(`${detailsUrl}: its log could not be read, so a comment that links it moves nothing: ${why.split("\n")[0]}`);
        if (isFinal(err, why)) known.failures.set(detailsUrl, []);
        else known.unread = true;
      }
    }
    all.push(...known.failures.get(detailsUrl) ?? []);
  }
  return all;
}

async function failedInQueue(prs, { gql, readLog, log, known }) {
  known.unread = false;
  const failed = (url) => known.runs.get(url)?.failed;
  await readRuns(prs.flatMap(runLinks), gql, known);
  const byDescription = prs.filter((pr) => runLinks(pr).some(failed));
  const others = prs.filter((pr) => !byDescription.includes(pr));
  await readComments(others.flatMap(ownIssues), gql, known);
  const linking = (issue) => (known.comments.get(issue.id)?.comments ?? [])
    .map(({ body, bodyHTML }) => ({ body, about: !pointsElsewhere(bodyHTML, issue), urls: linksIn(body, issue.repository.nameWithOwner) }));
  await readRuns(others.flatMap(ownIssues).flatMap(linking).flatMap((comment) => comment.urls), gql, known);
  const isReported = async (pr) => {
    for (const issue of ownIssues(pr)) {
      for (const { body, about, urls } of linking(issue)) {
        const texts = [issue.title, issue.body, ...(about ? [body] : [])];
        for (const url of new Set(urls.filter(failed))) {
          const tests = await testsFailedIn(url, { readLog, log, known });
          if (tests.some((test) => texts.some((text) => namesTest(text, test)))) return true;
        }
      }
    }
    return false;
  };
  const byComment = [];
  for (const pr of others) if (await isReported(pr)) byComment.push(pr);
  return [...byDescription, ...byComment];
}

async function findFixes({ gql, readFiles, readCompare, readLog, log, known }) {
  const { labelled, titled, reported, filed, hit, queued } = await gql(FIXES, {});
  const closing = [...[...titled.nodes, ...reported.nodes, ...filed.nodes].filter(aboutRedMain), ...hit.nodes.filter((issue) => !filedForSlowChecks(issue))]
    .flatMap((issue) => issue.closedByPullRequestsReferences.nodes.filter((pr) => pr.repository.nameWithOwner === issue.repository.nameWithOwner));
  const relating = await findRelating(gql);
  const linking = [...queued.nodes.map((pr) => ({ ...pr, issues: pr.closingIssuesReferences.nodes })), ...relating];
  const ids = [...new Set([...labelled.nodes, ...closing, ...relating.filter(urgentLabel), ...await failedInQueue(linking, { gql, readLog, log, known })].map((pr) => pr.id))];
  const found = ids.length ? (await gql(waiting(ids), {})).nodes.filter(Boolean) : [];
  for (const pr of found) {
    pr.owedLabel = pr.labels.nodes.some((l) => l.name === URGENT_LABEL) ? undefined : relating.filter((p) => p.id === pr.id).map(urgentLabel)[0];
    try {
      pr.files = await readFiles(pr);
      if (hasAllFiles(pr)) pr.newWorkflow = await makesNewWorkflow(pr, { gql, readCompare });
    } catch (err) {
      pr.files = null;
      log(`${label(pr)}: what it changes could not be read, so it cannot move to the front: ${err.message}`);
    }
    try {
      pr.steppedAside = await readStepAside(pr, gql);
    } catch (err) {
      pr.asideUnread = mayPass(err);
      log(`${label(pr)}: what it waited for could not be read: ${err.message}`);
    }
  }
  return found;
}

// One look. Returns whether to look again: "moved" when something changed that the next look has to settle. A pull
// request GitHub refuses doesn't stop the others: `failed` collects what it said, and `tried` keeps each step to one
// try a run. `moves` keeps when each queue was last moved in: only one run at a time moves anything, so it's read once.
export async function look({ gql, readFiles = realFiles, readCompare = realCompare, readLog = jobLog, sleep, log, now, failed = [], tried = new Set(), known = nothingKnown(), moves = new Map(), clashed = new Map(), readClashes = findClashes, dryRun = false }) {
  const found = await findFixes({ gql, readFiles, readCompare, readLog, log, known });
  let again = known.unread ? "waiting" : false;
  // The search for "Relates to" finds only what is queued. With the label it's still found once it's out of the queue, by this
  // job, by tools/rearm-merges, and by an agent that looks for an urgent release.
  for (const pr of found.filter((p) => p.owedLabel && !isHeld(p))) {
    const what = `${label(pr)} gets the label \`${URGENT_LABEL}\` of the issue it relates to`;
    if (tried.has(what)) continue;
    tried.add(what);
    log(dryRun ? `would do: ${what}` : what);
    if (!dryRun) await gql(LABEL, { id: pr.id, label: pr.owedLabel }).catch((err) => log(`${label(pr)} couldn't get it: ${err.message}`));
  }
  const act = async (what, change) => {
    if (tried.has(what)) return false;
    tried.add(what);
    log(dryRun ? `would do: ${what}` : what);
    if (dryRun) return true;
    again = "moved";
    try {
      return (await change()) !== false;
    } catch (err) {
      log(err.message);
      if (!mayPass(err) || /of the queue/.test(err.message)) failed.push(err.message);
      return false;
    }
  };
  for (const pr of found) {
    if (leftOut(pr)) {
      await act(`${label(pr)}: it was left out of the queue, so it goes back in`, () => gql(BACK, { id: pr.id, head: pr.headRefOid }).catch((err) => {
        if (!isIn(err)) throw err;
      }));
    }
  }
  // Said as soon as it's queued, so that whoever wrote it can still do something about it.
  for (const pr of found.filter((p) => p.newWorkflow && isBehind(p) && !isHeld(p) && !wasToldItStays(p))) {
    log(`${label(pr)} keeps its place, because GitHub wouldn't let this job put it back`);
    if (dryRun) continue;
    await gql(NOTE, { id: pr.id, body: `This fix can't go to the front of the queue as it is. It changes a workflow file, and either \`${pr.baseRefName}\` has changed that file since this branch started or this branch has a merge commit. This job may not write workflow files, so GitHub might not let it put this back in the queue. It keeps its place, so if that's soon enough, there's nothing to do.\n\nTo give it a chance to go first, ${toGoFirst(pr)}. That takes it out of the queue until its checks pass again. Then it can go to the front ([the rule](${RULE})).\n${staysMarker(pr)}` })
      .catch((err) => log(`${label(pr)}: it couldn't be told why: ${err.message}`));
  }
  const coming = found.filter(canSoonGoFirst);
  if (coming.length) {
    again ||= "waiting";
    log(`${coming.map(label).join(", ")} can go first once its checks pass`);
  }
  const unread = found.map((pr) => ({ ...pr, steppedAside: true })).filter((pr) => pr.asideUnread && (canGoFirst(pr) || canSoonGoFirst(pr)));
  if (unread.length) {
    again ||= "waiting";
    log(`${unread.map(label).join(", ")} may go first once GitHub says whether what it waited for has merged`);
  }
  // `clashed` keeps each answer for the run, because every look asks again while one that conflicts waits.
  const clashesNow = (queue) => {
    const key = JSON.stringify([queue.repo, queue.baseOid, queue.entries.filter((e) => e.jump && e.state !== "UNMERGEABLE").map((e) => e.pullRequest.headRefOid), queue.goers.map((pr) => pr.headRefOid)]);
    try {
      if (!clashed.has(key)) clashed.set(key, readClashes(queue, { log }));
    } catch (err) {
      log(`${queue.repo}: what conflicts could not be tested, so fixes move as if nothing did: ${err.message}`);
      clashed.set(key, new Map());
    }
    return clashed.get(key);
  };
  const queueOf = (pr) => `${slug(pr)} ${pr.baseRefName}`;
  for (const [queue, all] of Map.groupBy(found.filter(canGoFirst), queueOf)) {
    const { repository: { owner, name }, baseRefName: branch } = all[0];
    const { repository } = await gql(BUILDS, { owner: owner.login, name, branch });
    const entries = repository.mergeQueue?.entries.nodes ?? [];
    // While a fix is first, GitHub is about to merge or drop it, so a jump that throws its build away can wait for that.
    const isFirst = found.some((pr) => queueOf(pr) === queue && pr.mergeQueueEntry?.position === 1 && !pr.mergeQueueEntry.jump);
    const goesNow = (pr) => !isFirst && isOverdue(pr, entries, now());
    // Asked once, so that the time a download takes doesn't use up a restart.
    const fresh = justRestarted(entries, now());
    // GitHub puts each jump behind the earlier ones, so this is the order they get.
    all.sort((a, b) => fixesQueue(b) - fixesQueue(a) || a.mergeQueueEntry.position - b.mergeQueueEntry.position);
    const list = (prs) => `${slug(prs[0])}: ${prs.map((p) => `#${p.number}`).join(", ")}`;
    // The fixes that go now, all in one go because each move starts the builds behind it again, or nothing if they have to wait.
    // Those in `stuck` can't go, so they are no reason to move and nothing waits for them.
    const decide = async (stuck) => {
      const ready = all.filter((pr) => !stuck.has(pr.number));
      const leading = found.filter((pr) => queueOf(pr) === queue && !stuck.has(pr.number) && isLeading(pr, now()));
      // Once one has been queued for LEAD_MS, all that are ready stop waiting for the fixes for the queue, or a new one of those
      // each time could keep them there for good.
      const waited = ready.some((pr) => goesNow(pr) && queuedFor(pr, now()) >= LEAD_MS);
      // When every fix for the queue is ready too, the others only wait to go behind it, so their time counts as well.
      const prs = waited || leading.every((pr) => ready.includes(pr)) ? ready : ready.filter(fixesQueue);
      if (prs.length < ready.length) {
        again ||= "waiting";
        log(`${ready.filter((pr) => !prs.includes(pr)).map(label).join(", ")} waits for ${leading.map(label).join(", ")}, which fixes the queue`);
      }
      if (!prs.length) return null;
      again ||= "waiting";
      if (!fresh && !prs.some(goesNow)) {
        log(`${list(prs)} waits until the queue restarts, or until it has been queued for ${RESTART_MS / 3600000} hours`);
        return null;
      }
      try {
        if (!moves.has(queue)) moves.set(queue, await readLastMove({ owner: owner.login, name, branch }, gql, now()));
      } catch (err) {
        if (!mayPass(err)) failed.push(err.message);
        log(`${slug(prs[0])}: when a fix last moved there could not be read, so nothing moves before the next look: ${err.message}`);
        return null;
      }
      // A restart that this job made itself isn't a free one: moving again would start every build a second time.
      const last = moves.get(queue);
      const restarted = fresh && now() - last >= 2 * FRESH_MS;
      if (!restarted && now() < last + RESTART_MS) {
        log(`${list(prs)} waits until the queue restarts by itself, or until ${new Date(last + RESTART_MS).toISOString().slice(11, 16)} UTC, ${RESTART_MS / 3600000} hours after the last move there`);
        return null;
      }
      // Builds behind a fix for the queue can fail on what it fixes, so finishing them isn't worth a wait.
      const latest = Math.max(last, Math.min(...prs.filter(goesNow).map((pr) => now() - queuedFor(pr, now())))) + RESTART_MS + PATIENCE_MS;
      if (!restarted && !prs.some(fixesQueue) && now() < latest && !areYoung(entries, now())) {
        log(`${list(prs)} waits until the builds it would restart are younger, or until ${new Date(latest).toISOString().slice(11, 16)} UTC`);
        return null;
      }
      return { prs, restarted };
    };
    // Finding conflicts takes a download, so that waits until something would move. A fix that conflicts with what is at the front
    // already can't go, so it's all decided again without it. One that conflicts with a fix in this go stays behind that one, but
    // its wait still counts: the move it's due for takes the other to the front.
    const jumped = new Set(entries.filter((e) => e.jump).map((e) => e.pullRequest.number));
    const stuck = new Map();
    let go;
    let clashes;
    while ((go = await decide(stuck))) {
      clashes = clashesNow({ repo: slug(all[0]), base: branch, baseOid: repository.object?.oid, queueMethod: repository.mergeQueue?.configuration?.mergeMethod, entries, goers: go.prs });
      const more = go.prs.filter((pr) => clashes.has(pr.number) && (!clashes.get(pr.number).length || clashes.get(pr.number).some((n) => jumped.has(n))));
      if (!more.length) break;
      for (const pr of more) stuck.set(pr.number, clashes.get(pr.number).filter((n) => jumped.has(n)));
    }
    const goers = go?.prs ?? [];
    const asked = all.filter((pr) => stuck.has(pr.number) || goers.includes(pr));
    if (!goers.length && !stuck.size) continue;
    // Somebody may have taken one out, pushed to it or put it on hold during the download.
    let current;
    try {
      current = (await gql(waiting(asked.map((pr) => pr.id)), {})).nodes.filter(Boolean);
    } catch (err) {
      if (!mayPass(err)) failed.push(err.message);
      log(`${list(asked)} couldn't be read again, so nothing moves before the next look: ${err.message}`);
      continue;
    }
    const still = (pr) => current.some((p) => p.id === pr.id && p.isInMergeQueue && p.headRefOid === pr.headRefOid && !isHeld(p));
    const stays = async (pr, numbers) => {
      log(`${label(pr)} keeps its place, because it conflicts with ${numbers.length ? `${numbers.map((n) => `#${n}`).join(", ")}, at the front` : branch}`);
      const news = numbers.filter((n) => !knowsClash(pr, n));
      if (dryRun || !news.length) return;
      await gql(NOTE, { id: pr.id, body: clashNote(pr, news) }).catch((err) => log(`${label(pr)}: it couldn't be told why: ${err.message}`));
    };
    for (const pr of all.filter((p) => stuck.has(p.number) && still(p))) await stays(pr, stuck.get(pr.number));
    const why = go?.restarted ? undefined : !go?.prs.some((pr) => queuedFor(pr, now()) >= RESTART_MS) ? "Most of the queue's builds are failing" : `A fix has been queued for ${RESTART_MS / 3600000} hours and the queue hasn't restarted by itself`;
    const moved = new Set();
    for (const pr of goers.filter(still)) {
      const ahead = (clashes.get(pr.number) ?? []).filter((n) => moved.has(n));
      if (ahead.length) await stays(pr, ahead);
      else if (await act(`${label(pr)}: moves to the front of the queue`, () => moveToFront(pr, { gql, readCompare, sleep, log, why, onOut: () => moves.set(queue, now()) }))) moved.add(pr.number);
      // Nothing gets in front of a fix for the queue whose move failed.
      else if (fixesQueue(pr)) break;
    }
  }
  return again;
}

async function realGql(query, vars) {
  try {
    return JSON.parse(execFileSync("gh", ghArgs(query, vars), { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 })).data;
  } catch (err) {
    throw new Error(String(err.stderr || err.message).trim());
  }
}

function rest(args) {
  try {
    return JSON.parse(execFileSync("gh", ["api", ...args], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 }));
  } catch (err) {
    throw new Error(String(err.stderr || err.message).trim());
  }
}

const realFiles = (pr) => rest([`repos/${slug(pr)}/pulls/${pr.number}/files?per_page=100`, "--paginate", "--slurp"]).flat();
const realCompare = (pr) => rest([comparePath(slug(pr), pr.baseRefName, pr.headRefOid)]);

// Looks until no fix waits or the time is up, and returns whether one still waits. A read GitHub couldn't answer is
// tried again at the next look.
export async function main(argv, { gql = realGql, readFiles = realFiles, readCompare = realCompare, readLog = jobLog, readClashes = findClashes, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), log = console.log, now = Date.now } = {}) {
  const dryRun = argv.includes("--dry-run");
  const minutes = argv.includes("--minutes") ? Number(argv[argv.indexOf("--minutes") + 1]) : 0;
  const end = now() + minutes * 60 * 1000;
  const failed = [];
  const tried = new Set();
  const known = nothingKnown();
  const moves = new Map();
  const clashed = new Map();
  let again;
  for (;;) {
    again = "waiting";
    try {
      again = await look({ gql, readFiles, readCompare, readLog, sleep, log, now, failed, tried, known, moves, clashed, readClashes, dryRun });
    } catch (err) {
      if (!mayPass(err)) throw err;
      log(`GitHub didn't answer: ${err.message.split("\n")[0]}`);
    }
    if (!again || dryRun || (again === "waiting" && now() + LOOK_EVERY_MS > end)) break;
    await sleep(LOOK_EVERY_MS);
  }
  if (failed.length) throw new Error(failed.join("\n"));
  return Boolean(again) && !dryRun;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).then((waiting) => {
    if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `waiting=${waiting}\n`);
  }).catch((err) => {
    console.error(`::error::${err.message}`);
    process.exit(1);
  });
}
