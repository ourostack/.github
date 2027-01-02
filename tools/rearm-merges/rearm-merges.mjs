#!/usr/bin/env node
// Re-arms auto-merge with an explicit clean message on every open ourostack PR whose auto-merge uses GitHub's
// default message. The default squash message carries the branch commits' AI co-author lines, which the org ruleset
// "No AI co-author credit" rejects, so the PR shows BLOCKED with every check green and never merges. The one line the
// ruleset accepts, Copilot's cloud's own, is put in the squash message when a commit has it (#749).
// The rule: agents/prs-merge-within-30-minutes.md ("Merge with an explicit message").
// It also merges green Dependabot PRs labelled merge-when-green, a label their repository's dependabot.yml sets, and green Ouro
// Current updates whose auto-merge couldn't be turned on.
// A PR it took out of a merge queue, or GitHub dropped over a conflict, gets its auto-merge back, since leaving the queue turns that off, or is told to queue
// itself again (ourostack/ouro-ui#7606). One whose commits a REBASE queue can't replay is told which commit, and stays out (#1433).
// One that is out with a conflict, or can't get in over one, and that nobody has is offered to a Dev Box, with the `dev-box` label (#1155).
// A queued PR that conflicts with one ahead of it is told which one, and offered while it's still queued (#1156).
// Where branches must be up to date and there is no queue, it updates only the PR that lands next (ourostack/ouro-md#433).
//
//   node tools/rearm-merges/rearm-merges.mjs             # re-arm what needs it
//   node tools/rearm-merges/rearm-merges.mjs --dry-run   # only say what it would do
//   node tools/rearm-merges/rearm-merges.mjs --merge-ready   # also merge green PRs that have no auto-merge
//
// Needs GH_TOKEN with write access to the repositories' pull requests. Idempotent: a PR whose auto-merge already has an
// explicit message, with the cloud's line where a commit has it, is left alone.

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { standingWaits } from "../pr-clock/pr-clock.mjs";
import { COMMITS_PAGE, UNSTARTED_MS, aboutRedMain, claimOn, claimsPath, filedForSlowChecks, inOrder, keptClaims, lastActive, mayDecide, releasedClaims, thingKey, waitOn } from "../pr-clock/red-owner.mjs";
import { BUILDING, baseConflictChecker, isKnownClean } from "./base-conflicts.mjs";
import { queueClashes } from "./queue-clashes.mjs";
import { MARKER as OWN_TESTS_MARKER, UNSAY, onlyRanOutOfTime, removeOwnFailures } from "./own-tests.mjs";
import { comparePath, hasNewVersion, isWorkflow, versionsQuery } from "./new-workflow.mjs";
import { isExtraRun, isOurMerge, retryNote } from "./retry-note.mjs";

export const ORG = process.env.REARM_ORG ?? "ourostack";
export const KEEPER = "ouro-merge-keeper";
// A trailer-style line ("Co-authored-by: ...") that names an AI tool or a bot.
const AI_CREDIT = /^\s*[A-Za-z-]+-by\s*:.*(\[bot\]|(^|[^A-Za-z0-9])(copilot|claude|anthropic|openai|chatgpt|gpt|codex|gemini|cursor|devin|aider)([^A-Za-z]|$))/i;
// Ari is a person, whatever is in front of the @ in his address (the same pattern as tools/no-ai-trailer/check.sh).
const PERSON = /^\s*[A-Za-z-]+-by\s*:\s*Ari Mendelow <[^<>@\s]+@mendelow\.me>\s*$/i;
// The one AI credit that stays: Copilot's cloud requires this exact line on its commits, so a squash carries it too (#749).
export const CLOUD_LINE = "Co-authored-by: copilot-swe-agent[bot] <198982749+Copilot@users.noreply.github.com>";
// The org ruleset's own pattern (tools/no-ai-trailer/ruleset-cloud-line.json), used to prove a message is clean.
export const RULESET = /co-authored-by:[^\n]*(([^t]|[^n]t|[^e]nt|[^g]ent)\[bot\]|copilot([^-@]|$)|[^+]copilot@|([^4]9|[^9])\+copilot|anthropic|openai|(claude|chatgpt|codex|gemini|cursor|devin)[^\n@]*<)/i;

export function cleanBody(body) {
  const lines = String(body ?? "").replace(/\r/g, "").split("\n").filter((l) => PERSON.test(l) || !AI_CREDIT.test(l));
  return lines.join("\n").replace(/\n{3,}/g, "\n\n").trim();
}

const hasCloudLine = (text) => String(text ?? "").split(/\r?\n/).includes(CLOUD_LINE);
// Whether pr's squash message needs the cloud's line: one of its commits has it. Any other merge keeps the commits themselves.
const needsCloudLine = (pr) => (pr.autoMergeRequest?.mergeMethod ?? "SQUASH") === "SQUASH" && Boolean(pr.messages?.nodes?.some((n) => hasCloudLine(n?.commit?.message)));

// The line goes last, beside any trailers the body ends with.
function withCloudLine(body) {
  if (!body) return CLOUD_LINE;
  const trailers = body.split("\n\n").at(-1).split("\n").every((l) => /^[A-Za-z0-9-]+: /.test(l));
  return `${body}${trailers ? "\n" : "\n\n"}${CLOUD_LINE}`;
}

const isDependabot = (pr) => pr.author?.login === "dependabot";

export function messageFor(pr) {
  // Dependabot's description is pages of release notes; the title says what changed.
  const body = isDependabot(pr) ? "" : cleanBody(pr.body);
  return { headline: `${pr.title} (#${pr.number})`, body: needsCloudLine(pr) ? withCloudLine(body) : body };
}

// What the keeper arms a PR with. A message somebody wrote themselves keeps its words, but not a credit the rule rejects.
function armedMessage(pr) {
  const armed = pr.autoMergeRequest;
  if (!armed?.commitHeadline) {
    const message = messageFor(pr);
    // GitHub's own message leaves this description out, so what's wrong in it mustn't be written into ours.
    return !landsDescription(pr) && rejected(message).length ? messageFor({ ...pr, body: "" }) : message;
  }
  const body = cleanBody(armed.commitBody);
  return { headline: armed.commitHeadline, body: needsCloudLine(pr) ? withCloudLine(body) : body };
}
// Whether GitHub's own message carries the description. The repository's settings say; one that can't be read counts as yes.
function landsDescription(pr) {
  const { mergeMethod } = pr.autoMergeRequest ?? {};
  const setting = mergeMethod === "MERGE" ? pr.repository?.mergeCommitMessage : pr.repository?.squashMergeCommitMessage;
  return !setting || setting === "PR_BODY";
}
const rejected = (message) => Object.keys(message).filter((part) => RULESET.test(message[part]));
const canClean = (pr) => !rejected(armedMessage(pr)).length;

// Auto-merge is on and will use GitHub's default message, one written before a commit brought the cloud's line, or one the
// rule rejects.
export function needsRearm(pr) {
  const a = pr.autoMergeRequest;
  if (!a) return false;
  if (!a.commitHeadline || (needsCloudLine(pr) && !hasCloudLine(a.commitBody))) return true;
  return a.mergeMethod !== "REBASE" && [a.commitHeadline, a.commitBody].some((part) => RULESET.test(part ?? "")) && canClean(pr);
}

// With "require branches to be up to date" (rulesets/) GitHub waits for the branch to catch up.
// The queue method decides whether the keeper can do that safely.
export function needsUpdate(pr) {
  return Boolean(pr.autoMergeRequest) && pr.mergeStateStatus === "BEHIND";
}

// Every merge puts all the other PRs behind, and only one of them can land next. Updating them all restarted every one's
// checks after each merge, and all but one of those runs were thrown away (ourostack/ouro-md#433). So one PR at a time
// has the turn. The branch still has to be up to date to merge, so each change is tested on the main it lands on.
// A PR whose checks take longer than this loses its turn.
export const TURN_MS = 3 * 60 * 60 * 1000;
// How long the turn is kept for an owner who updated their branch and saw it fall behind again. It doubles each time that
// happens, up to TURN_MS, so somebody who takes longer than this to answer still lands (#1130).
export const OWNER_TURN_MS = 30 * 60 * 1000;
const lane = (pr) => `${pr.repository.nameWithOwner} ${pr.baseRefName}`;
const URGENT = ["fixes-the-queue", "fixes-main", "red-main-fix", "priority"];
const labelled = (it, names) => (it.labels?.nodes ?? []).some((l) => names.includes(l?.name));
// The kinds that go first under agents/prs-merge-within-30-minutes.md, "A fix for the queue or a red main goes first".
// GitHub gives null for a linked issue this app may not read.
export const isUrgent = (pr) => labelled(pr, URGENT)
  || (pr.closingIssuesReferences?.nodes ?? []).some((issue) => issue && (aboutRedMain(issue) || (labelled(issue, ["priority"]) && !filedForSlowChecks(issue))));
const headCommit = (pr) => pr.commits?.nodes?.[0]?.commit;
const isOverdue = (pr, now) => now - Date.parse(headCommit(pr)?.committedDate) >= TURN_MS;
const waitsForReview = (pr) => ["REVIEW_REQUIRED", "CHANGES_REQUESTED"].includes(pr.reviewDecision)
  || (pr.reviewThreads?.nodes ?? []).some((thread) => thread && !thread.isResolved);
// It won't land by itself: a required check failed or never ends, or somebody has to answer a review first.
function isStopped(pr, now) {
  return failedChecks(pr).length > 0 || (isOverdue(pr, now) && hasUnfinishedChecks(pr)) || waitsForReview(pr);
}
// Whether that ends a turn its owner was promised. A failed check that may be an optional one doesn't.
const endsPromise = (pr, now) => (pr.requiredUnread ? waitsForReview(pr) : isStopped(pr, now));

// It's up to date, and merges as soon as the checks that are running pass. One whose checks have all ended would have
// merged by now: it waits for a check that never started.
export function isLanding(pr, now = Date.now()) {
  const commit = headCommit(pr);
  const contexts = commit?.statusCheckRollup?.contexts?.nodes;
  if (contexts && !contexts.some(isUnfinished)) return false;
  return Boolean(pr.autoMergeRequest) && !workflowNeedsMessage(pr) && !needsUpdate(pr) && !isUnmergeable(pr) && !isStopped(pr, now) && !isExtraRun(pr)
    && commit?.statusCheckRollup?.state !== "SUCCESS" && now - Date.parse(commit?.committedDate) < TURN_MS;
}

// Who gets the turn first: one that is stopped only when nobody else is waiting, then an urgent fix, then the oldest.
export const byTurn = (now) => (a, b) => isStopped(a, now) - isStopped(b, now) || isUrgent(b) - isUrgent(a) || Date.parse(a.createdAt) - Date.parse(b.createdAt);

// Which of its failed or overdue checks are required, for the PRs whose turn that decides. An optional one costs nobody a
// turn: a fix for a red main would wait behind PRs that can't pass before it lands.
function withTurnChecks(pr, now, log) {
  const state = headCommit(pr)?.statusCheckRollup?.state;
  if (pr.mergeQueue !== null || !pr.autoMergeRequest || !state || state === "SUCCESS") return pr;
  if (!["FAILURE", "ERROR"].includes(state) && !isOverdue(pr, now)) return pr;
  try {
    return withRequiredContexts(pr);
  } catch (err) {
    log(`couldn't read which checks of ${label(pr)} are required (${errorText(err).trim().split("\n")[0]}), so all of them count`);
    return { ...pr, requiredUnread: true };
  }
}

// Whether another PR lands before this one. One that changes a workflow file waits too: GitHub lets this app update some of
// those, which restarts their checks like any other's. An urgent fix never waits for another PR's owner to act.
function waitsForTurn(pr, turn, now, forOwner) {
  if (pr.mergeQueue !== null || !turn) return false;
  return !isUrgent(pr) || isStopped(pr, now) || (isUrgent(turn) && !forOwner);
}

// Green, nothing but the merge itself holding it, and nobody turned auto-merge on.
export function readyWithoutAutoMerge(pr) {
  if (pr.isDraft || pr.autoMergeRequest || pr.isInMergeQueue || queueGaveUp(pr)) return false;
  // Somebody put it on hold with `gh ouro-pr wait`, and hasn't ended it.
  if (standingWaits(pr).length || pr.comments?.totalCount > 100) return false;
  // Taken out for what its own code does, with nothing pushed since. Its checks stay green, because they ran on an older base.
  const pushed = Date.parse(headCommit(pr)?.committedDate);
  if (keeperSaid(pr, OWN_TESTS_MARKER).some((c) => Date.parse(c.createdAt) > pushed)) return false;
  if (!["BLOCKED", "CLEAN"].includes(pr.mergeStateStatus)) return false;
  if (["REVIEW_REQUIRED", "CHANGES_REQUESTED"].includes(pr.reviewDecision)) return false;
  return pr.commits?.nodes?.[0]?.commit?.statusCheckRollup?.state === "SUCCESS";
}

// The queue took this head out twice: its checks stay green, so without this it would be queued again for ever.
const queueGaveUp = (pr) => (pr.timelineItems?.nodes ?? []).filter((removed) => Date.parse(removed.createdAt) > pushedAt(pr)).length > 1;

// A Dependabot PR whose repository opted in: its dependabot.yml puts this label on every PR it opens.
// A fix someone with write access pushes to that branch merges on the same terms.
export const MERGE_LABEL = "merge-when-green";
export function wantsMergeWhenGreen(pr) {
  return isDependabot(pr) && Boolean(pr.labels?.nodes?.some((l) => l.name === MERGE_LABEL));
}

// An Ouro Current update is merged by Ouro Current itself once every check on it has passed, those nothing requires included
// (ourostack/ouro-ui#7772). Its description starts a sentence with these words, whose end has been reworded before, only while
// it's to merge by itself.
export const isUpdate = (pr) => pr.author?.login === "ouro-current" && Boolean(pr.body?.includes("Your checks decide:"));

// Ouro Current can't merge one where the repository doesn't allow auto-merge and the branch requires nothing, and it would
// wait for somebody for ever (ourostack/theonlywaytocook#71, ourostack/drift#42). Auto-merge that was on and got turned off stays off.
const isPassedUpdate = (pr, now) => isUpdate(pr) && pr.lastMove?.nodes?.[0]?.__typename !== "AutoMergeDisabledEvent" && passedEverything(pr, now);

// Whether every check has passed, required or not. A workflow lists a job only once the jobs it needs have ended, so its checks
// can all look green halfway: GitHub Actions (app 15368) has to have finished as well, and had a minute to start.
const ACTIONS = `query($id:ID!){node(id:$id){... on PullRequest{commits(last:1){nodes{commit{oid checkSuites(first:100,filterBy:{appId:15368}){nodes{status}}}}}}}}`;
function passedEverything(pr, now) {
  const head = headCommit(pr);
  if (head?.statusCheckRollup?.state !== "SUCCESS" || now - pushedAt(pr) < 60 * 1000) return false;
  const commit = gql(ACTIONS, { id: pr.id }).node?.commits?.nodes?.[0]?.commit;
  return commit?.oid === head.oid && commit.checkSuites.nodes.every(({ status }) => status === "COMPLETED");
}

// GitHub's own queue drops a PR whose merge with those ahead fails. That one may be clean on its base, as ourostack/ouroboros#5887 was, so
// the keeper puts it back like its own. After failed checks it does so only once somebody has pushed, because the change itself may be what fails,
// or, in the queues of SLOW_QUEUES, when a slow machine ran out of time and no test failed (#1438).
const QUEUE_CONFLICT = ["merge_conflict", "invalid_merge_commit"];
const QUEUE_DROP = [...QUEUE_CONFLICT, "failed_checks", "checks_timed_out"];
const droppedBy = (pr, ...reasons) => {
  const last = pr.lastMove?.nodes?.[0];
  return last?.__typename === "RemovedFromMergeQueueEvent" && (last.actor?.login === KEEPER || (last.actor?.login === "github-merge-queue" && reasons.includes(last.reason)));
};

// Taking a PR out of the queue leaves its auto-merge off, so the keeper turns it back on for each PR it took out or GitHub dropped over a
// conflict, unless that was for failing its own tests (ourostack/ouro-ui#7606). GitHub queues it once its checks pass, however often it has
// left. Anything somebody did to its auto-merge or its place in the queue since then stands.
function leftToKeeper(pr, now, reasons = pushedAt(pr) > Date.parse(pr.lastMove?.nodes?.[0]?.createdAt) ? QUEUE_DROP : QUEUE_CONFLICT) {
  const last = pr.lastMove?.nodes?.[0];
  if (pr.isDraft || pr.autoMergeRequest || pr.isInMergeQueue || standingWaits(pr).length) return false;
  if (!droppedBy(pr, ...reasons)) return false;
  // tools/queue-fixes-first takes a fix out as the same app, just after writing a note for its commit, and puts it back in
  // front. If that fails, it tries again at its next look, so this leaves the PR alone for an hour.
  const out = Date.parse(last.createdAt);
  const moved = keeperSaid(pr, `<!-- queue-fixes-first: ${pr.commits?.nodes?.[0]?.commit?.oid} -->`)
    .some((c) => out >= Date.parse(c.createdAt) && out - Date.parse(c.createdAt) < 60 * 1000);
  if (moved && now - out < 60 * 60 * 1000) return false;
  // The own-tests comment is written just before that removal, and tells the owner to queue it again.
  const since = out - 5 * 60 * 1000;
  return !keeperSaid(pr, OWN_TESTS_MARKER).some((c) => Date.parse(c.createdAt) >= since);
}
const keeperSaid = (pr, marker) => (pr.comments?.nodes ?? []).filter((c) => c.author?.login === KEEPER && (marker instanceof RegExp ? marker.test(c.body ?? "") : c.body?.includes(marker)));

// A commit can be older than its push, so its first checks and a force push count as well.
const pushedAt = (pr) => Math.max(...[headCommit(pr)?.committedDate, headCommit(pr)?.checkSuites?.nodes?.[0]?.createdAt, pr.forcePushed?.nodes?.[0]?.createdAt].filter(Boolean).map((at) => Date.parse(at)));

// Its author may be gone, and its own checks are green, so nobody would look (ourostack/ouro-ui#7991). queueGaveUp stops this after one more
// try of the same commit. Each look reads the build's checks again, so it ends after three hours.
const SLOW_BUILD_MS = 3 * 60 * 60 * 1000;
function hadASlowBuild(pr, now, readLog) {
  const last = pr.lastMove?.nodes?.[0];
  if (last?.reason !== "failed_checks" || !last.beforeCommit || now - Date.parse(last.createdAt) > SLOW_BUILD_MS || !leftToKeeper(pr, now, ["failed_checks"])) return false;
  try {
    return onlyRanOutOfTime(gql, pr.repository.nameWithOwner, last.beforeCommit.oid, { readLog }).length > 0;
  } catch (err) {
    if (passes(err)) throw err;
    console.log(`::warning title=slow build::couldn't read why the queue dropped ${label(pr)}: ${errorText(err).trim().split("\n")[0]}`);
    return false;
  }
}

export function owedAutoMerge(pr, now = Date.now(), readLog = undefined) {
  const method = pr.mergeQueue?.configuration?.mergeMethod;
  return pr.mergeable === "MERGEABLE" && Boolean(method) && !queueGaveUp(pr) && (leftToKeeper(pr, now) || hadASlowBuild(pr, now, readLog)) && !whyNotKeeper(pr, method)
    // Auto-merge waits only for required checks, so an update gets it back once the others have passed too. Not by isUpdate:
    // Ouro Current takes the keeper's removal for somebody's choice, and rewrites the description to say so (ourostack/ouroboros#5506).
    && (pr.author?.login !== "ouro-current" || passedEverything(pr, now));
}

// Why the keeper can't put a PR back itself, or null. Throws when GitHub is briefly unable to say.
export function whyNotKeeper(pr, method) {
  if (pr.files?.totalCount > 100) return "it changes more than 100 files";
  // GitHub turns auto-merge off when an outsider pushes, but here it's off already, so somebody has to read what's new.
  if (pr.isCrossRepository) return "it comes from a fork, so somebody who can merge here has to read any new commits first";
  if (pr.comments?.totalCount > 100) return "it has more than 100 comments, and one of them may put it on hold";
  if (!["MERGE", "REBASE"].includes(method)) return "this queue squashes, which would credit the bot";
  try {
    return newWorkflow(pr);
  } catch (err) {
    // The next look may read it, and what the owner is told here is told once.
    if (passes(err)) throw err;
    return UNREAD_WORKFLOW;
  }
}

const QUEUE_IT_MARKER = "<!-- ourostack:rearm-merges:queue-it -->";
const queueIt = (pr, why) => `the merge keeper can't queue it again, because ${why}. Once it's ready and its checks pass, run \`gh ouro-pr merge ${pr.url}\``;

// GitHub turns off auto-merge that this app turned on when the base then changes a workflow file the PR changes too, and says so
// only in the timeline (#1118). The owner's own token may merge it, so they are told, once each time.
const TURNED_OFF_MARKER = "<!-- ourostack:rearm-merges:turned-off -->";
const sayOff = (pr, what) => gql(COMMENT, { id: pr.id, b: `${what}, because \`${pr.baseRefName}\` has changed a workflow file that this changes too, and the merge keeper may not write workflow files. Your own sign-in may: run \`gh ouro-pr merge ${pr.url}\`.\n\n${TURNED_OFF_MARKER}` });
function sayTurnedOff(pr, { dryRun, log = console.log }) {
  const last = pr.lastMove?.nodes?.[0];
  if (last?.reasonCode !== "workflow_policy_update_error" || pr.isDraft || pr.autoMergeRequest || pr.isInMergeQueue || standingWaits(pr).length) return;
  if (keeperSaid(pr, TURNED_OFF_MARKER).some((c) => Date.parse(c.createdAt) >= Date.parse(last.createdAt))) return;
  if (!dryRun) sayOff(pr, "GitHub turned auto-merge off here");
  log(`${dryRun ? "would tell" : "told"} ${label(pr)} that GitHub turned its auto-merge off over a workflow file`);
}

// Says so once, also on a PR whose earlier comment promised that auto-merge would do it.
function sayQueueIt(pr, { dryRun, now = Date.now(), log = console.log }) {
  const method = pr.mergeQueue?.configuration?.mergeMethod;
  const why = method && leftToKeeper(pr, now) && whyNotKeeper(pr, method);
  if (!why || keeperSaid(pr, QUEUE_IT_MARKER).length) return;
  if (!dryRun) gql(COMMENT, { id: pr.id, b: `This left the merge queue, and ${queueIt(pr, why)}.\n\n${QUEUE_IT_MARKER}` });
  log(`${dryRun ? "would tell" : "told"} ${label(pr)} to queue itself again: ${why}`);
}

// The own-tests comment goes up before the removal. When GitHub refused that and the comment couldn't be taken back then, it
// says a queued PR left, and stops the next search for a PR that fails its own tests. So it goes once it's a few minutes old.
function unsayLeft(pr, { dryRun, now = Date.now(), log = console.log }) {
  const last = pr.lastMove?.nodes?.[0];
  if (!pr.isInMergeQueue || !last || last.__typename === "RemovedFromMergeQueueEvent") return;
  for (const c of keeperSaid(pr, OWN_TESTS_MARKER)) {
    const at = Date.parse(c.createdAt);
    if (at <= Date.parse(last.createdAt) || now - at < 5 * 60 * 1000) continue;
    if (!dryRun) gql(UNSAY, { id: c.id });
    log(`${dryRun ? "would delete" : "deleted"} the comment that says ${label(pr)} left the queue: it's still in it`);
  }
}

// PR cannot be merged due to conflicts or unmergeable state.
export function isUnmergeable(pr) {
  return pr.mergeable === "CONFLICTING" || pr.mergeStateStatus === "CONFLICTING";
}

// Open non-draft PR blocked on required checks whose head commit has 0 check runs past NO_CHECKS_GRACE_MS
// (for example, a push made while GitHub was still settling a dequeued PR started no pull_request workflow,
// leaving it unqueueable: ourostack/ouro-ui#5599).
export const NO_CHECKS_GRACE_MS = 5 * 60 * 1000;
export const RESTART_MARKER = (sha) => `<!-- ourostack:rearm-merges:restarted:${sha} -->`;

export function needsChecksRestart(pr, now = Date.now()) {
  if (pr.isDraft || isUnmergeable(pr)) return false;
  if (pr.mergeStateStatus !== "BLOCKED") return false;
  if (["REVIEW_REQUIRED", "CHANGES_REQUESTED"].includes(pr.reviewDecision)) return false;
  const commit = pr.commits?.nodes?.[0]?.commit;
  if (!commit?.oid || !commit.committedDate) return false;
  const committedAt = Date.parse(commit.committedDate);
  if (!Number.isFinite(committedAt) || now - committedAt < NO_CHECKS_GRACE_MS) return false;
  const rollup = commit.statusCheckRollup;
  return !rollup || rollup.contexts?.totalCount === 0;
}

const QUERY = `query($q:String!,$first:Int!,$after:String){search(query:$q,type:ISSUE,first:$first,after:$after){
  pageInfo{hasNextPage endCursor}
  nodes{... on PullRequest{id number title body url createdAt baseRefName headRefName isDraft isCrossRepository isInMergeQueue mergeQueue{configuration{mergeMethod}} mergeable mergeStateStatus reviewDecision
    author{login} labels(first:20){nodes{name}} assignees(first:1){totalCount}
    repository{nameWithOwner squashMergeAllowed mergeCommitMessage squashMergeCommitMessage defaultBranchRef{name}}
    closingIssuesReferences(first:5){nodes{title labels(first:20){nodes{name}}}}
    reviewThreads(last:50){nodes{isResolved}}
    files(first:100){totalCount nodes{path changeType}}
    comments(last:100){totalCount nodes{id body authorAssociation author{login} url createdAt updatedAt}}
    messages:commits(first:100){pageInfo{hasNextPage endCursor} nodes{commit{message author{name email}}}}
    autoMergeRequest{mergeMethod commitHeadline commitBody}
    timelineItems(last:2,itemTypes:[REMOVED_FROM_MERGE_QUEUE_EVENT]){nodes{... on RemovedFromMergeQueueEvent{createdAt}}}
    joined:timelineItems(last:1,itemTypes:[ADDED_TO_MERGE_QUEUE_EVENT]){nodes{... on AddedToMergeQueueEvent{createdAt}}}
    lastMove:timelineItems(last:1,itemTypes:[REMOVED_FROM_MERGE_QUEUE_EVENT,ADDED_TO_MERGE_QUEUE_EVENT,AUTO_MERGE_ENABLED_EVENT,AUTO_MERGE_DISABLED_EVENT]){nodes{__typename ... on RemovedFromMergeQueueEvent{createdAt reason actor{login} beforeCommit{oid}} ... on AddedToMergeQueueEvent{createdAt} ... on AutoMergeEnabledEvent{createdAt} ... on AutoMergeDisabledEvent{createdAt reasonCode}}}
    lastArmed:timelineItems(last:20,itemTypes:[AUTO_MERGE_ENABLED_EVENT]){nodes{... on AutoMergeEnabledEvent{createdAt actor{login}}}}
    forcePushed:timelineItems(last:1,itemTypes:[HEAD_REF_FORCE_PUSHED_EVENT]){nodes{... on HeadRefForcePushedEvent{createdAt}}}
    unlabelled:timelineItems(last:20,itemTypes:[UNLABELED_EVENT]){nodes{... on UnlabeledEvent{createdAt actor{login} label{name}}}}
    labelled:timelineItems(last:20,itemTypes:[LABELED_EVENT]){nodes{... on LabeledEvent{createdAt actor{login} label{name}}}}
    commits(last:1){nodes{commit{oid committedDate author{name} parents(first:1){totalCount nodes{oid}} checkSuites(first:1){nodes{createdAt}} statusCheckRollup{state contexts(first:1){totalCount}}}}}}}}} `;

// A GitHub 5xx or a dropped connection is retried with backoff; anything else (a rejected mutation, a 4xx) fails at once.
export const TRANSIENT = /Something went wrong while executing your query|secondary rate limit|abuse detection|\bHTTP 50[0234]\b|\b50[0234] (Bad Gateway|Service Unavailable|Gateway Time-?out)\b|ETIMEDOUT|ECONNRESET|EAI_AGAIN|unexpected end of JSON input/i;
// The quota running out (not the secondary limit, which TRANSIENT retries) says nothing about any PR: the next tick tries again.
export const QUOTA_OUT = /API rate limit exceeded|rate limit already exceeded/i;
export const RETRY_DELAYS_MS = [2000, 5000, 15000, 30000];
const sleepSync = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

// What went wrong, without the command: Node's "Command failed: gh ..." repeats the commit body, which may quote these very failures.
export const errorText = (err) => String(err.stderr || String(err.message ?? "").replace(/^Command failed: [^]*/, "gh failed and gave no reason"));

export function withRetry(call, { delays = RETRY_DELAYS_MS, sleep = sleepSync, log = console.error } = {}) {
  for (let attempt = 0; ; attempt++) {
    try {
      return call();
    } catch (err) {
      const text = errorText(err);
      if (attempt >= delays.length || !TRANSIENT.test(text)) throw err;
      log(`GitHub answered with a server error (${text.trim().split("\n")[0]}); retrying in ${delays[attempt] / 1000}s`);
      sleep(delays[attempt]);
    }
  }
}

let transport = null;
// Tests swap the GitHub transport; null means the real gh call.
export function setTransport(fn) {
  transport = fn;
}

// gh sends -f as a string and -F as a typed value; an Int! variable (the PR number) fails as a string.
export function ghArgs(query, vars) {
  const args = ["api", "graphql", "-f", `query=${query}`];
  for (const [k, v] of Object.entries(vars)) {
    if (Array.isArray(v)) args.push(...v.flatMap((one) => ["-f", `${k}[]=${one}`]));
    else args.push(typeof v === "number" ? "-F" : "-f", `${k}=${v}`);
  }
  return args;
}

// A token that can't read part of an answer (a repository created since it was granted: ourostack/butler, 2026-12-23) gets the rest
// with FORBIDDEN errors, and gh exits non-zero. That says nothing about the PRs it can read, so they still get re-armed; the ones it
// can't come back as null fields.
export function readableData(stdout, log = console.error) {
  let body;
  try { body = JSON.parse(stdout); } catch { return null; }
  const errors = body?.errors ?? [];
  if (!body?.data || !errors.length || !errors.every((e) => e.type === "FORBIDDEN" || /^Resource not accessible/.test(e.message ?? ""))) return null;
  // GitHub also returns mergeQueue: null for a branch with no queue. Don't mistake a denied read for that answer.
  for (const { path } of errors) {
    const [root, field, index, denied] = path ?? [];
    if (root === "search" && field === "nodes" && denied === "mergeQueue" && body.data.search?.nodes?.[index]) {
      body.data.search.nodes[index] = null;
    }
  }
  log(`::notice::The token can't read ${errors.length} part(s) of GitHub's answer (${[...new Set(errors.map((e) => e.path?.slice(0, 3).join(".")))].join(", ")}); those pull requests are skipped. Give the Ouro Merge Keeper app every ourostack repository.`);
  return body.data;
}

export function gql(query, vars, { delays = RETRY_DELAYS_MS } = {}) {
  if (transport) return transport(query, vars, delays);
  const args = ghArgs(query, vars);
  return withRetry(() => {
    try {
      return JSON.parse(execFileSync("gh", args, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 })).data;
    } catch (err) {
      const data = readableData(err.stdout ?? "");
      if (data) return data;
      throw err;
    }
  }, { delays });
}

export function rest(path) {
  if (transport) return transport(`GET ${path}`, {});
  return withRetry(() => JSON.parse(execFileSync("gh", ["api", path], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 })));
}

const MESSAGES = `query($id:ID!,$after:String!){node(id:$id){... on PullRequest{messages:commits(first:100,after:$after){pageInfo{hasNextPage endCursor} nodes{commit{message author{name email}}}}}}}`;

// Any commit may bring the cloud's line, so read every one GitHub lists: a PR's newest 250.
function withAllMessages(pr) {
  const nodes = [...(pr.messages?.nodes ?? [])];
  for (let page = pr.messages?.pageInfo; page?.hasNextPage;) {
    const more = gql(MESSAGES, { id: pr.id, after: page.endCursor }).node?.messages;
    nodes.push(...(more?.nodes ?? []));
    page = more?.pageInfo;
  }
  return { ...pr, messages: { nodes } };
}

// A page this heavy can take GitHub longer than the time it allows, and asking for the same page again often fails again: 7 of the 17
// passes up to 18:26Z on 31 December 2026 ended there and re-armed nothing. So one that fails twice is asked for in halves, from there on.
const PAGE = 50;
const SMALLEST_PAGE = 12;
// TRANSIENT without its rate limits: smaller pages mean more requests, which is wrong for those.
const TOO_HEAVY = /Something went wrong while executing your query|\bHTTP 50[0234]\b|unexpected end of JSON input/i;

export function openPrs(where = `org:${ORG}`) {
  const out = [];
  let after = "";
  let first = PAGE;
  for (;;) {
    const vars = { q: `${where} is:pr is:open draft:false`, first, ...(after ? { after } : {}) };
    let d;
    try {
      d = gql(QUERY, vars, first > SMALLEST_PAGE ? { delays: RETRY_DELAYS_MS.slice(0, 1) } : {}).search;
    } catch (err) {
      const text = errorText(err);
      if (first <= SMALLEST_PAGE || !TRANSIENT.test(text)) throw err;
      if (TOO_HEAVY.test(text)) {
        first = Math.floor(first / 2);
        console.error(`GitHub couldn't answer for that many pull requests at once; asking for ${first} at a time`);
        continue;
      }
      d = gql(QUERY, vars).search;
    }
    out.push(...d.nodes.filter((n) => n?.number).map(withAllMessages));
    if (!d.pageInfo.hasNextPage) return out;
    after = d.pageInfo.endCursor;
  }
}

const UPDATE = `mutation($id:ID!){updatePullRequestBranch(input:{pullRequestId:$id}){clientMutationId}}`;
const CLOSE = `mutation($id:ID!){closePullRequest(input:{pullRequestId:$id}){clientMutationId}}`;
const REOPEN = `mutation($id:ID!){reopenPullRequest(input:{pullRequestId:$id}){clientMutationId}}`;
const HEAD_CHECKS = `query($id:ID!){node(id:$id){... on PullRequest{commits(last:1){nodes{commit{oid statusCheckRollup{state contexts(first:1){totalCount}}}}}}}}`;
const DISABLE = `mutation($id:ID!){disablePullRequestAutoMerge(input:{pullRequestId:$id}){clientMutationId}}`;
const ENABLE = `mutation($id:ID!,$m:PullRequestMergeMethod!,$h:String!,$b:String!){enablePullRequestAutoMerge(input:{pullRequestId:$id,mergeMethod:$m,commitHeadline:$h,commitBody:$b}){clientMutationId}}`;
// $o is the commit whose checks were read: GitHub refuses the merge if anything was pushed since.
export const HEAD_MOVED = /head (branch|sha).*(modified|match)/i;
const MERGE = `mutation($id:ID!,$o:GitObjectID,$m:PullRequestMergeMethod!,$h:String!,$b:String!){mergePullRequest(input:{pullRequestId:$id,expectedHeadOid:$o,mergeMethod:$m,commitHeadline:$h,commitBody:$b}){clientMutationId}}`;

const REREAD = `query($id:ID!){node(id:$id){... on PullRequest{state isInMergeQueue autoMergeRequest{mergeMethod commitHeadline commitBody}}}}`;

// A write that failed may have lost a race with a merge. Re-read the PR: merged, closed or queued, or auto-merge already
// carrying an explicit message, means the wanted state holds and the failure is not one.
export function settledAfterFailure(pr) {
  let now;
  try {
    now = gql(REREAD, { id: pr.id }).node;
  } catch {
    return false;
  }
  if (!now) return false;
  if (now.state === "MERGED" || now.state === "CLOSED" || now.isInMergeQueue) return true;
  // Armed when read and disarmed now: someone (or the queue) took auto-merge off, so there is nothing left to re-arm.
  // GitHub then answers the disable with "Failed to remove PR" (ourostack/ouro-ui#5480, 2026-12-08).
  if (pr.autoMergeRequest && !now.autoMergeRequest) return true;
  return Boolean(now.autoMergeRequest) && !needsRearm({ ...pr, autoMergeRequest: now.autoMergeRequest });
}

export const label = (pr) => `${pr.repository.nameWithOwner}#${pr.number}`;

// This app may not write workflow files, so GitHub refuses it a merge that makes a new version of one (new-workflow.mjs).
// GitHub can't be asked: while auto-merge is on it always says yes, and turning it off first may lose it. A queue replays or
// batches commits, so there a branch with the base merged into it counts as new too. Returns why, or null, and
// throws when it can't tell.
const MOST_FILES = 300;
// GitHub says this about a commit that is gone, every time, and in passing about anything else.
const UNANSWERABLE = /something went wrong while executing/i;
const passes = (err) => TRANSIENT.test(errorText(err)) || QUOTA_OUT.test(errorText(err));
const UNREAD_WORKFLOW = "it changes a workflow file, and GitHub didn't say whether this app may merge it";
const NEW_WORKFLOW = "its base has changed a workflow file that it changes too, and this app may not write those";
const checkedWorkflows = new WeakMap();
// A rename may have moved a workflow file away, and only the comparison below names where a file came from.
const mayChangeWorkflow = (pr) => Boolean(pr.files?.totalCount > 100 || pr.files?.nodes?.some((f) => isWorkflow(f.path) || f.changeType === "RENAMED"));
function newWorkflow(pr) {
  if (!mayChangeWorkflow(pr)) return null;
  if (!checkedWorkflows.has(pr)) checkedWorkflows.set(pr, readNewWorkflow(pr));
  return checkedWorkflows.get(pr);
}
function readNewWorkflow(pr) {
  const repo = pr.repository.nameWithOwner;
  const head = pr.headRefOid ?? headCommit(pr)?.oid;
  const { base_commit: base, merge_base_commit: start, total_commits: total, commits, files } = rest(comparePath(repo, pr.baseRefName, head));
  if (files.length >= MOST_FILES) throw new Error(`GitHub lists at most ${MOST_FILES} of its files`);
  const paths = [...new Set(files.flatMap((f) => [f.filename, f.previous_filename]).filter(isWorkflow))];
  if (!paths.length) return null;
  if (pr.mergeQueue !== null) {
    if (commits.length !== total) throw new Error(`GitHub listed ${commits.length} of its ${total} commits`);
    if (commits.some((commit) => commit.parents.length > 1)) return "it changes a workflow file and its branch has a merge commit, which this app may not queue";
  }
  return hasNewVersion(gql(versionsQuery(repo, { base: base.sha, start: start.sha, head }, paths), {}).repository, paths) ? NEW_WORKFLOW : null;
}

// Why this app may not turn a PR's auto-merge back on, or null. One it can't tell about is left alone too.
function whyNotArm(pr) {
  try {
    return newWorkflow(pr);
  } catch (err) {
    return `${UNREAD_WORKFLOW} (${errorText(err).trim().split("\n")[0]})`;
  }
}

// The lines the rule rejects in what would land. A rebase lands the commits as they are, and a merge commit brings them along.
// Otherwise it's only the message auto-merge was given, or GitHub's own, built from the title, the description, the commits' messages and their authors.
const creditLines = (parts) => [...new Set(parts.flatMap((part) => String(part ?? "").split(/\r?\n/)).filter((line) => RULESET.test(line)))].sort();
const commitMessages = (pr) => (pr.messages?.nodes ?? []).map((n) => n.commit.message);
const landsCommits = (pr) => ["REBASE", "MERGE"].includes(pr.autoMergeRequest.mergeMethod);
const creditInCommits = (pr) => landsCommits(pr) && creditLines(commitMessages(pr)).length > 0;
function rejectedLines(pr) {
  const armed = pr.autoMergeRequest;
  const authors = (pr.messages?.nodes ?? []).map(({ commit: { author } }) => author && `Co-authored-by: ${author.name} <${author.email}>`);
  return creditLines([
    ...(landsCommits(pr) || !armed.commitHeadline ? commitMessages(pr) : []),
    ...(armed.mergeMethod === "REBASE" ? [] : armed.commitHeadline ? [armed.commitHeadline, armed.commitBody] : [pr.title, landsDescription(pr) ? pr.body : ""]),
    ...(landsCommits(pr) || armed.commitHeadline ? [] : authors),
  ]);
}

// Why only its owner can fix the message it would merge with, or null. Some of these last however up to date the branch is.
// The other, a workflow file the base changed too, ends once the branch is updated or its conflict settled, and then this app
// writes the message. So that one counts only for a branch GitHub says is neither behind nor in conflict.
const messageNeeded = new WeakMap();
function workflowNeedsMessage(pr) {
  if (!messageNeeded.has(pr)) messageNeeded.set(pr, readMessageNeeded(pr));
  return messageNeeded.get(pr);
}
// The organization's rule covers only a repository's default branch.
const isRuled = (pr) => (pr.repository.defaultBranchRef?.name ?? pr.baseRefName) === pr.baseRefName;
const messageIsFine = (pr) => !isRuled(pr) || (!rejectedLines(pr).length && !(pr.autoMergeRequest.commitHeadline && needsRearm(pr)));
function lastingMessageProblem(pr) {
  if (creditInCommits(pr)) return pr.autoMergeRequest.mergeMethod === "REBASE" ? "a rebase lands its commits' own messages" : "a merge commit brings its commits along with their own messages";
  if (!canClean(pr)) return "it only removes a credit that's a line of its own";
  // newWorkflow can't answer for one this big, and no update makes it smaller.
  return pr.files?.totalCount >= MOST_FILES ? `GitHub lists at most ${MOST_FILES} of its files, so it can't tell whether one is a workflow file that this app may not write` : null;
}
const isSettled = (pr) => !needsUpdate(pr) && !isUnmergeable(pr) && pr.mergeable !== "UNKNOWN" && pr.mergeStateStatus !== "UNKNOWN" && pr.mergeStateStatus !== "DIRTY";
function readMessageNeeded(pr) {
  if (pr.mergeQueue !== null || !pr.autoMergeRequest || !mayChangeWorkflow(pr) || messageIsFine(pr)) return null;
  const lasting = lastingMessageProblem(pr);
  if (lasting || !isSettled(pr)) return lasting;
  try {
    return newWorkflow(pr);
  } catch (err) {
    // Briefly unable to say: the next look may read it.
    return passes(err) ? null : "GitHub didn't say whether it changes a workflow file that this app may not write";
  }
}

const OWNER_COMMENTS = `query($id:ID!,$before:String){node(id:$id){... on PullRequest{comments(last:100,before:$before){pageInfo{hasPreviousPage startCursor} nodes{id body createdAt author{login}}}}}}`;
const OWNER_UPDATE = "<!-- ourostack:rearm-merges:workflow-update:";
const ownerMarker = (kind, key) => `<!-- ourostack:rearm-merges:${kind}:${key} -->`;

function ownerComments(pr) {
  const comments = [];
  let before;
  for (;;) {
    const page = gql(OWNER_COMMENTS, { id: pr.id, ...(before ? { before } : {}) }).node?.comments;
    comments.push(...(page?.nodes ?? []).filter((c) => c.author?.login === KEEPER));
    if (!page?.pageInfo?.hasPreviousPage) return comments;
    before = page.pageInfo.startCursor;
  }
}

// When somebody last turned auto-merge on. The keeper does it too when it restarts the checks, and that's no news to an owner.
const lastArmedAt = (pr) => pr.lastArmed?.nodes?.filter((armed) => armed && armed.actor?.login !== KEEPER).at(-1)?.createdAt;
const MESSAGE_NOTICE = "<!-- ourostack:rearm-merges:workflow-message:";
function sayMessageProblem(pr, { dryRun = false, log = console.log } = {}) {
  const key = createHash("sha256").update(JSON.stringify([rejectedLines(pr), needsCloudLine(pr), lastArmedAt(pr)])).digest("hex");
  const marker = ownerMarker("workflow-message", key);
  if (ownerComments(pr).some((c) => c.body?.includes(marker))) return;
  // The command builds the message from these two, and removes only a credit that's a line of its own.
  const places = rejected({ title: pr.title, description: cleanBody(pr.body) });
  // It squashes where the repository allows that. Elsewhere the commits land as they are, so the credit has to leave them first.
  if (creditInCommits(pr) && pr.repository.squashMergeAllowed === false) places.push("commits' messages");
  const run = places.length ? `Take the credit out of its ${places.join(" and ")}, then run` : "Run";
  if (!dryRun) gql(COMMENT, { id: pr.id, b: `This PR can't merge: its auto-merge message would break the organization's rule about AI credit, or lacks the credit line Copilot's cloud requires. The merge keeper can't fix it, because ${workflowNeedsMessage(pr)}. ${run} \`gh ouro-pr merge ${pr.url}\` with a token that can update workflows. That sets a clean message and turns auto-merge on again.\n\n${marker}` });
  log(`${dryRun ? "would tell" : "told"} ${label(pr)} to fix its auto-merge message`);
}

// Once the message is fixed the notice is wrong, and while it's there the same problem coming back would not be told.
function unsayMessageProblem(pr, { dryRun = false, log = console.log } = {}) {
  if (pr.mergeQueue !== null || !pr.autoMergeRequest) return;
  if (!messageIsFine(pr)) return;
  const all = pr.comments?.totalCount > 100 && mayChangeWorkflow(pr) ? ownerComments(pr) : keeperSaid(pr, MESSAGE_NOTICE);
  const said = all.filter((c) => c.body?.includes(MESSAGE_NOTICE));
  if (!said.length) return;
  for (const c of said) if (!dryRun) gql(UNSAY, { id: c.id });
  log(`${dryRun ? "would delete" : "deleted"} the comment that says the auto-merge message of ${label(pr)} needs fixing: it's fixed`);
}

// How many of the base's commits the branch has, and how many it lacks. The first grows when the branch is updated, so a push
// that leaves the branch behind isn't a new reason to tell its owner.
const BASE_POSITION = `query($id:ID!,$head:String!){node(id:$id){... on PullRequest{baseRef{target{... on Commit{history{totalCount}}} compare(headRef:$head){behindBy}}}}}`;
const positions = new WeakMap();
const UNPLACED = new WeakSet(); // the failures of this question
const headOid = (pr) => headCommit(pr)?.oid ?? "unknown";
function basePosition(pr, head = headOid(pr)) {
  if (!positions.has(pr)) positions.set(pr, new Map());
  const known = positions.get(pr);
  if (!known.has(head)) {
    // Asked once a look and never retried: for a commit that's gone GitHub gives the same error every time, and a wait for each
    // old notice could use up the whole run. The next look asks again.
    try {
      const base = gql(BASE_POSITION, { id: pr.id, head }, { delays: [] }).node?.baseRef;
      const behind = base?.compare?.behindBy;
      const at = base?.target?.history?.totalCount - behind;
      known.set(head, Number.isFinite(at) ? { at: `base-${at}`, behind } : null);
    } catch (failure) {
      UNPLACED.add(failure);
      known.set(head, { failure });
    }
  }
  const { failure } = known.get(head) ?? {};
  if (failure) throw failure;
  return known.get(head);
}

const ownerTurnMs = (updates) => (updates ? Math.min(OWNER_TURN_MS * 2 ** (updates - 1), TURN_MS) : 0);
const turnWords = (ms) => (ms < 3_600_000 ? `${ms / 60_000} minutes` : ms === 3_600_000 ? "1 hour" : `${ms / 3_600_000} hours`);
// How long a turn a notice promised, by its own words.
function promisedMs(note) {
  const [, count, unit] = /keeps its turn for (\d+) (minutes|hours?)/.exec(note.body) ?? [];
  return count ? Number(count) * (unit === "minutes" ? 60_000 : 3_600_000) : 0;
}

// Whether the turn its last notice promised still runs, by the notices alone, for a look when GitHub can't say where the
// branch is. It ends when the notice said, so an outage never makes a turn or lengthens one.
function wasPromised(pr, notes, now) {
  const last = [...notes].sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt)).at(-1);
  return Boolean(last) && !endsPromise(pr, now) && now - Date.parse(last.createdAt) < promisedMs(last);
}

// Where the head a notice was written for is now. Its base's count can grow with no update, when a pull request this branch was
// built on lands with a merge commit, so the count it had then is used only when GitHub can't place that head any more.
function noticePosition(pr, note, position) {
  // "base-N:<head>", or one half: "base-N" from before heads were recorded, "<head>" when GitHub couldn't place it.
  const key = note.body.split(OWNER_UPDATE)[1].split(" ")[0].split(":");
  const recorded = key[0].startsWith("base-") ? key.shift() : null;
  const [oid] = key;
  if (recorded === position || oid === headOid(pr)) return position;
  if (!oid) return recorded;
  try {
    return basePosition(pr, oid)?.at ?? recorded;
  } catch (err) {
    if (passes(err) && !UNANSWERABLE.test(errorText(err))) throw err;
    return recorded; // That commit is gone, which is no sign of an update.
  }
}

// The notice for where the branch is now, and how long the turn is kept for its owner: not at all until they have updated it
// once, so an owner who does nothing holds up nobody. When GitHub doesn't say where it is, that's no sign of an update.
function ownerTurn(pr, comments, now) {
  const notes = comments.filter((c) => c.body?.includes(OWNER_UPDATE));
  const { at: position, behind } = basePosition(pr) ?? {};
  if (!position) return { marker: ownerMarker("workflow-update", headOid(pr)), told: notes.at(-1), keptMs: 0, open: wasPromised(pr, notes, now) };
  const placed = notes.map((note) => ({ note, at: noticePosition(pr, note, position) }));
  const told = placed.find(({ at }) => at === position)?.note;
  const updates = new Set(placed.map(({ at }) => at).filter((at) => at && at !== position)).size;
  // At least what the notice for here promised, even when an older notice's commit can't be placed at this look.
  const promised = told && !endsPromise(pr, now) ? promisedMs(told) : 0;
  const keptMs = isStopped(pr, now) ? promised : Math.max(ownerTurnMs(updates), promised);
  return { marker: ownerMarker("workflow-update", `${position}:${headOid(pr)}`), behind, told, keptMs, open: keptMs > 0 && (!told || now - Date.parse(told.createdAt) < keptMs) };
}

// Tells the owner once each time the branch falls behind. True while the turn is kept for them.
function sayUpdateProblem(pr, { now, log = console.log }) {
  const { marker, told, keptMs, open } = ownerTurn(pr, ownerComments(pr), now);
  if (!told) {
    const kept = keptMs ? ` The keeper keeps its turn for ${turnWords(keptMs)}: update it in that time and it's next.` : "";
    gql(COMMENT, { id: pr.id, b: `This PR is behind its base and changes a workflow file, which the merge keeper's token may not update. Merge the base branch into it with a token that can update workflows; auto-merge then continues once green.${kept} If something else, such as an urgent fix, merges before its checks pass, you'll be told here to update it again, and get longer to do it.\n\n${marker}` });
    log(`told ${label(pr)} to update its branch`);
  }
  return open;
}

// Whether the turn is kept for this PR's owner now. While GitHub hasn't worked out whether the branch can merge, that
// takes a notice for where it is, or one for where it was before they updated it and commits it lacks now.
const isUnclear = (pr) => Boolean(pr.autoMergeRequest) && !isUnmergeable(pr) && (pr.mergeStateStatus === "UNKNOWN" || pr.mergeable === "UNKNOWN");
const ownerCouldTurn = (pr, now) => pr.mergeQueue === null && (needsUpdate(pr) || isUnclear(pr)) && mayChangeWorkflow(pr) && !workflowNeedsMessage(pr) && !endsPromise(pr, now);
function ownerTurnPending(pr, now) {
  if (!ownerCouldTurn(pr, now)) return false;
  const comments = pr.comments?.totalCount > 100 ? ownerComments(pr) : keeperSaid(pr, OWNER_UPDATE);
  if (!comments.some((c) => c.body?.includes(OWNER_UPDATE))) return false;
  const { told, behind, open } = ownerTurn(pr, comments, now);
  return open && (needsUpdate(pr) || Boolean(told) || behind > 0);
}

export function rearm(pr, { dryRun = false, log = console.log } = {}) {
  const armed = pr.autoMergeRequest;
  const { headline, body } = armedMessage(pr);
  const method = armed?.mergeMethod ?? "SQUASH";
  // Turning auto-merge off and then being refused left it off for good (ourostack/ouro-ui#4830), so it isn't touched.
  const refused = whyNotArm(pr);
  if (refused) {
    return log(`left ${label(pr)} as it is: ${refused}. ${armed?.commitHeadline ? "Its merge message breaks the rule about AI credit or lacks the credit line Copilot's cloud requires, so before it merges" : "If it's stuck,"} its owner runs: gh ouro-pr merge ${pr.url}`);
  }
  if (dryRun) return log(`would re-arm ${label(pr)} (${method}) as "${headline}"`);
  gql(DISABLE, { id: pr.id });
  try {
    gql(ENABLE, { id: pr.id, m: method, h: headline, b: body });
    log(`re-armed ${label(pr)} (${method}) as "${headline}"`);
  } catch (err) {
    // A PR that is already mergeable cannot wait on auto-merge, so merge it with the same message.
    if (!/clean status|unstable status/i.test(String(err.stderr ?? err.message))) {
      log(`could not re-arm ${label(pr)}: ${String(err.stderr ?? err.message).trim().split("\n")[0]}`);
      if (NO_WORKFLOW_SCOPE.test(errorText(err))) sayOff(pr, "Auto-merge is off here"); // The base changed after the check above.
      return;
    }
    gql(MERGE, { id: pr.id, o: pr.commits?.nodes?.[0]?.commit?.oid, m: method, h: headline, b: body });
    log(`merged ${label(pr)} (${method}) as "${headline}"`);
  }
}

export function mergeNow(pr, { dryRun = false, log = console.log } = {}) {
  const { headline, body } = messageFor(pr);
  if (dryRun) return log(`would merge ${label(pr)} as "${headline}"`);
  // A branch with a merge queue refuses a direct merge; auto-merge queues it. The queue ignores this message, and one
  // that squashes credits the bot, which the organization's commit rule rejects (ourostack/ouro-ui#6896).
  const queue = pr.mergeQueue?.configuration?.mergeMethod;
  if (queue === "SQUASH") return log(`left ${label(pr)} alone: its merge queue squashes, so it would be rejected`);
  if (queue) {
    gql(ENABLE, { id: pr.id, m: "SQUASH", h: headline, b: body });
    return log(`queued ${label(pr)}`);
  }
  gql(MERGE, { id: pr.id, o: pr.commits?.nodes?.[0]?.commit?.oid, m: "SQUASH", h: headline, b: body });
  log(`merged ${label(pr)} as "${headline}"`);
}

// The bot's token has no `workflow` scope, so it cannot update a branch that changes a workflow file.
// A personal token is refused "without `workflow` scope", an app "without `workflows` permission".
export const NO_WORKFLOW_SCOPE = /without .?workflows?.? (scope|permission)/i;
// Updating a branch that is already current (another updater got there between the read and the write) is refused this way.
export const ALREADY_CURRENT = /no new commits on the base branch/i;

// updatePullRequestBranch merges the base into the head. Decide before dequeuing or disabling auto-merge.
function queueUpdateBlocker(method) {
  if (method === "MERGE" || method === "SQUASH") return null;
  if (method === "REBASE") return "the REBASE queue skips merge commits; rebase onto the current base if needed";
  return "the merge queue method is unknown";
}

// Brings a branch up to date; a branch that already is counts as done, not as a failure (ouro-ui#4276, 2026-11-28).
function updateBranch(pr, log = console.log, name = label(pr)) {
  try {
    gql(UPDATE, { id: pr.id });
    return true;
  } catch (err) {
    if (!ALREADY_CURRENT.test(String(err.stderr ?? err.message))) throw err;
    log(`${name} is already up to date with its base`);
    return false;
  }
}

// Runs a step of a restart, and says how the PR is left when it fails.
function halfway(pr, left, step) {
  try {
    return step();
  } catch (err) {
    throw Object.assign(new Error(`left ${left} by a restart of its checks: ${errorText(err).trim().split("\n")[0]}`), { halfway: true });
  }
}

export function restartChecks(pr, { dryRun = false, log = console.log } = {}) {
  const sha = pr.commits?.nodes?.[0]?.commit?.oid;
  if (!sha) return false;
  const marker = RESTART_MARKER(sha);
  const prior = gql(COMMENTS, { id: pr.id }).node?.comments?.nodes ?? [];
  if (prior.some((c) => c.body?.includes(marker))) return false;
  if (dryRun) {
    log(`would close and reopen ${label(pr)} to start PR checks on ${sha.slice(0, 7)} (0 check runs)`);
    return true;
  }
  // Closing it turns auto-merge off. Without checks it can't merge at all, so it's still restarted when GitHub would refuse to
  // turn that back on, and the owner is told. If GitHub is briefly unable to say, the next look does it.
  let refused = null;
  try {
    refused = pr.autoMergeRequest && newWorkflow(pr);
  } catch (err) {
    if (passes(err)) throw err;
  }
  gql(CLOSE, { id: pr.id });
  // From here on the PR isn't as it was found, and the next look may not see it, so an error isn't one to try again later.
  halfway(pr, "closed", () => gql(REOPEN, { id: pr.id }));
  const armed = pr.autoMergeRequest ? "without auto-merge" : "without a comment";
  halfway(pr, armed, () => gql(COMMENT, { id: pr.id, b: `Reopened to start PR checks on \`${sha.slice(0, 7)}\`, which had no check runs (ourostack/ouro-ui#5599).${refused ? ` That turned auto-merge off, and the merge keeper left it off, because ${refused}. To turn it on again, run \`gh ouro-pr merge ${pr.url}\`.` : ""}\n\n${marker}` }));
  if (pr.autoMergeRequest && !refused) {
    const { headline, body } = pr.autoMergeRequest.commitHeadline ? messageFor(pr) : armedMessage(pr);
    const method = pr.autoMergeRequest.mergeMethod ?? "SQUASH";
    try {
      gql(ENABLE, { id: pr.id, m: method, h: headline, b: body });
    } catch (err) {
      log(`reopened ${label(pr)}, could not restore auto-merge: ${String(err.stderr ?? err.message).trim().split("\n")[0]}`);
      if (NO_WORKFLOW_SCOPE.test(errorText(err))) halfway(pr, armed, () => sayOff(pr, "Auto-merge is off here"));
      else if (!/clean status|unstable status/i.test(errorText(err))) halfway(pr, armed, () => { throw err; });
    }
  }
  log(`reopened ${label(pr)} to start PR checks on ${sha.slice(0, 7)}`);
  return true;
}

export function processPrs(open, args, opts = {}) {
  const log = opts.log ?? console.log;
  let acted = 0;
  let failed = 0;
  const unmergeable = [];
  const skipped = [];
  const now = opts.now ?? Date.now();
  const prs = open.map((pr) => withTurnChecks(pr, now, log));
  // Most failed calls are retried for most of a minute, so in an outage the rest of the owners' notices wait for the next look, and
  // the other PRs still get theirs. PRs GitHub can't answer about aren't an outage, and mustn't silence every other owner: asking
  // where a branch is costs no wait, so however many of those fail, only the calls that waited count towards the limit.
  let noticesDown = false;
  let waited = 0;
  const seen = new Set();
  const isOutage = (err) => {
    if (seen.has(err)) return false;
    seen.add(err);
    if (!UNPLACED.has(err) && ++waited >= 5) return true;
    try {
      gql("query{viewer{login}}", {});
      return false;
    } catch {
      return true;
    }
  };
  const aboutOwner = (pr, what, step) => {
    if (noticesDown) return false;
    try {
      return step();
    } catch (err) {
      log(`couldn't ${what} ${label(pr)}: ${errorText(err).trim().split("\n")[0]}`);
      if (!passes(err)) return null;
      noticesDown = isOutage(err);
      return false;
    }
  };
  // The answer from GitHub, or what the owner was already promised when it can't say.
  const keepsTurn = (pr, what, read) => {
    let kept = null;
    const answer = aboutOwner(pr, what, () => (kept = read()));
    return { kept: kept ?? (ownerCouldTurn(pr, now) && wasPromised(pr, keeperSaid(pr, OWNER_UPDATE), now)), failed: answer === null };
  };
  const ownerTurns = new Set(prs.filter((pr) => keepsTurn(pr, "read owner notices for", () => ownerTurnPending(pr, now)).kept));
  // One whose owner was promised the turn isn't stopped, even while GitHub can't say whether its failed check is required.
  const stopped = (pr) => isStopped(pr, now) && !ownerTurns.has(pr);
  const goesFirst = (pr) => !isUrgent(pr) && ownerTurns.has(pr);
  const keptForOwner = new Set();
  const turns = new Map();
  for (const pr of prs) if (pr.mergeQueue === null && isLanding(pr, now)) turns.set(lane(pr), pr);
  // One GitHub hasn't settled yet gets no update below, so its owner's turn is kept here.
  const mayKeep = (pr) => (turns.get(lane(pr)) ?? pr) === pr;
  const keepFor = (pr) => {
    if (!mayKeep(pr)) return;
    turns.set(lane(pr), pr);
    keptForOwner.add(pr);
  };
  for (const pr of ownerTurns) {
    if (needsUpdate(pr) || !mayKeep(pr)) continue;
    // Told first, because the turn runs from the notice: one kept for an owner who can't be told would never run out.
    const { kept, failed: untold } = opts.dryRun ? { kept: true } : keepsTurn(pr, "tell the owner of", () => sayUpdateProblem(pr, { now, log }));
    if (untold) failed++;
    if (kept) keepFor(pr);
  }
  const stuck = cannotReplay(prs, now, { ...opts, log });
  for (const pr of [...prs].sort((a, b) => stopped(a) - stopped(b) || isUrgent(b) - isUrgent(a) || goesFirst(b) - goesFirst(a) || byTurn(now)(a, b))) {
    const blocker = pr.mergeQueue === null && !pr.isInMergeQueue
      ? null
      : queueUpdateBlocker(pr.mergeQueue?.configuration?.mergeMethod);
    try {
      sayTurnedOff(pr, { ...opts, log });
      if (stuck.has(pr.id)) {
        const { entry, culprit } = stuck.get(pr.id);
        sayReplay(entry, culprit, { ...opts, log });
        log(`left ${label(pr)} out of the queue: it can't replay ${culprit.commit.slice(0, 9)}`);
        continue;
      }
      sayQueueIt(pr, { ...opts, log });
      unsayLeft(pr, { ...opts, log });
      aboutOwner(pr, "take back a notice on", () => unsayMessageProblem(pr, { ...opts, log }));
      const needsMessage = workflowNeedsMessage(pr);
      if (needsMessage && needsChecksRestart(pr, opts.now) && restartChecks(pr, opts)) {
        acted++; // That turns auto-merge on again with a clean message, or tells the owner to.
        continue;
      }
      if (needsMessage && aboutOwner(pr, "tell the owner of", () => (sayMessageProblem(pr, { ...opts, log }), true)) === null) failed++;
      if (isUnmergeable(pr)) {
        unmergeable.push(label(pr));
      } else if (needsMessage) {
        continue;
      } else if (blocker && needsUpdate(pr)) {
        log(`${opts.dryRun ? "would leave" : "left"} ${label(pr)} alone: ${blocker}`);
      } else if (blocker && pr.isInMergeQueue) {
        // Don't undo the queue pass by toggling auto-merge or closing and reopening a queued PR.
        continue;
      } else if (needsUpdate(pr) && waitsForTurn(pr, turns.get(lane(pr)), now, keptForOwner.has(turns.get(lane(pr))))) {
        log(`${opts.dryRun ? "would leave" : "left"} ${label(pr)} behind until its turn: ${label(turns.get(lane(pr)))} lands first`);
        if (needsRearm(pr)) {
          acted++;
          rearm(pr, opts);
        }
      } else if (needsUpdate(pr)) {
        acted++;
        if (opts.dryRun) log(`would update the branch of ${label(pr)}`);
        else if (updateBranch(pr, log)) log(`updated the branch of ${label(pr)} so its checks run on the current main`);
        // Only now: one GitHub refuses to update, such as a PR that changes a workflow file, doesn't use up the turn.
        turns.set(lane(pr), pr);
        if (needsRearm(pr)) rearm(pr, opts);
      } else if (needsChecksRestart(pr, opts.now) && restartChecks(pr, opts)) {
        acted++;
      } else if (needsRearm(pr)) {
        acted++;
        rearm(pr, opts);
      } else if (owedAutoMerge(pr, opts.now)) {
        acted++;
        const { headline, body } = messageFor(pr);
        if (opts.dryRun) log(`would turn auto-merge back on for ${label(pr)}, which the queue dropped`);
        else {
          gql(ENABLE, { id: pr.id, m: "SQUASH", h: headline, b: body });
          opts.putBack?.add(pr.id);
          log(`turned auto-merge back on for ${label(pr)}, which the queue dropped`);
        }
      } else if (readyWithoutAutoMerge(pr) && (args.has("--merge-ready") || wantsMergeWhenGreen(pr) || isPassedUpdate(pr, now))) {
        acted++;
        mergeNow(pr, opts);
      }
    } catch (err) {
      const msg = String(err.stderr ?? err.message).trim().split("\n")[0];
      // Only fail on actual errors, not on unmergeable PRs
      if (err.halfway) {
        console.log(`::error title=restart::${label(pr)}: ${msg}`);
        failed++;
      } else if (/not mergeable|CONFLICTING/i.test(msg)) {
        unmergeable.push(`${label(pr)} (${msg})`);
      } else if (NO_WORKFLOW_SCOPE.test(msg)) {
        skipped.push(`${label(pr)} (behind its base and changes a workflow file; the token lacks the workflow scope)`);
        const action = blocker ? "Rebase onto the base branch" : "Merge the base branch into it";
        if (!opts.dryRun && pr.mergeQueue === null && !pr.isInMergeQueue) {
          const { kept, failed: untold } = keepsTurn(pr, "tell the owner of", () => sayUpdateProblem(pr, { now, log }));
          if (untold) failed++;
          if (kept) keepFor(pr);
        } else if (!opts.dryRun) comment(pr, `This PR is behind its base and changes a workflow file, which this bot's token may not update. ${action} (your token has the \`workflow\` scope); auto-merge then continues once green.`, log);
      } else if (TRANSIENT.test(msg) || QUOTA_OUT.test(msg) || HEAD_MOVED.test(msg)) {
        console.log(`::warning title=infra::${label(pr)}: ${msg}; the next tick tries again`);
        // Only a turn already announced, because one nobody was told about has no end.
        if (ownerTurns.has(pr) && !pr.isInMergeQueue && wasPromised(pr, keeperSaid(pr, OWNER_UPDATE), now)) keepFor(pr);
      } else if (!opts.dryRun && settledAfterFailure(pr)) {
        console.log(`${label(pr)} changed under us (${msg}); on re-read it is merged, closed, queued, already armed or disarmed by someone else, so nothing to do`);
      } else {
        console.log(`failed on ${label(pr)}: ${msg}`);
        failed++;
      }
    }
  }
  return { acted, failed, unmergeable, skipped };
}

// ---- Merge queues: an entry whose head cannot merge blocks every entry behind it, so it is taken out. ----

export const STUCK_AFTER_MS = 10 * 60 * 1000;
const MARKER = "<!-- ourostack:rearm-merges:dequeued -->";

const QUEUES_QUERY = `query($org:String!,$after:String){organization(login:$org){repositories(first:50,after:$after,isArchived:false){
  pageInfo{hasNextPage endCursor}
  nodes{nameWithOwner defaultBranchRef{name target{oid}} mergeQueue{configuration{mergeMethod} entries(first:50){pageInfo{hasNextPage endCursor} nodes{id state jump enqueuedAt headCommit{oid}
    pullRequest{id number title url author{login} mergeable mergeStateStatus labels(first:20){nodes{name}} headRefName headRefOid isCrossRepository comments{totalCount} files(first:100){totalCount nodes{path changeType}}
      autoMergeRequest{mergeMethod commitHeadline commitBody}
      commits(last:1){nodes{commit{statusCheckRollup{state}}}}}}}}}}}}`;

const MORE_ENTRIES = `query($owner:String!,$name:String!,$after:String!){repository(owner:$owner,name:$name){
  mergeQueue{entries(first:50,after:$after){pageInfo{hasNextPage endCursor} nodes{id state jump enqueuedAt headCommit{oid}
    pullRequest{id number title url author{login} mergeable mergeStateStatus labels(first:20){nodes{name}} headRefName headRefOid isCrossRepository comments{totalCount} files(first:100){totalCount nodes{path changeType}}
      autoMergeRequest{mergeMethod commitHeadline commitBody}
      commits(last:1){nodes{commit{statusCheckRollup{state}}}}}}}}}}`;

// A red rollup counts every check, optional ones too. For those PRs, ask which failed checks the base requires.
// A head can carry more contexts than one page holds (a run cancelled by concurrency stays beside its replacement),
// so read every page.
const REQUIRED_QUERY = `query($id:ID!,$n:Int!,$after:String){node(id:$id){... on PullRequest{commits(last:1){nodes{commit{statusCheckRollup{state
  contexts(first:100,after:$after){pageInfo{hasNextPage endCursor} nodes{__typename ... on CheckRun{name conclusion startedAt completedAt detailsUrl checkSuite{createdAt} isRequired(pullRequestNumber:$n)}
    ... on StatusContext{context state createdAt isRequired(pullRequestNumber:$n)}}}}}}}}}}`;

export function withRequiredContexts(pr) {
  const nodes = [];
  let after = null;
  let rollup;
  for (;;) {
    rollup = gql(REQUIRED_QUERY, { id: pr.id, n: pr.number, ...(after ? { after } : {}) }).node?.commits?.nodes?.[0]?.commit?.statusCheckRollup;
    if (!rollup?.contexts) return pr;
    nodes.push(...rollup.contexts.nodes);
    if (!rollup.contexts.pageInfo?.hasNextPage) break;
    after = rollup.contexts.pageInfo.endCursor;
  }
  return { ...pr, commits: { nodes: [{ commit: { ...headCommit(pr), statusCheckRollup: { state: rollup.state, contexts: { totalCount: nodes.length, nodes } } } }] } };
}

export function queueEntries() {
  const out = [];
  let after = "";
  for (;;) {
    const d = gql(QUEUES_QUERY, { org: ORG, ...(after ? { after } : {}) }).organization.repositories;
    for (const repo of d.nodes) {
      let page = repo.mergeQueue?.entries;
      while (page) {
        for (const e of page.nodes ?? []) {
          out.push({
            ...e, pullRequest: e.pullRequest && (failedChecks(e.pullRequest).length ? withRequiredContexts(e.pullRequest) : e.pullRequest),
            repo: repo.nameWithOwner, base: repo.defaultBranchRef?.name ?? "main",
            baseOid: repo.defaultBranchRef?.target?.oid,
            queueMethod: repo.mergeQueue.configuration?.mergeMethod,
          });
        }
        if (!page.pageInfo?.hasNextPage) break;
        const [owner, name] = repo.nameWithOwner.split("/");
        page = gql(MORE_ENTRIES, { owner, name, after: page.pageInfo.endCursor }).repository?.mergeQueue?.entries;
      }
    }
    if (!d.pageInfo.hasNextPage) return out;
    after = d.pageInfo.endCursor;
  }
}

const FAILED = new Set(["FAILURE", "ERROR", "TIMED_OUT", "CANCELLED", "STARTUP_FAILURE", "ACTION_REQUIRED"]);

// The required checks that failed on the PR's head. A failed optional check never blocks the queue, and counting
// one kept a green PR out (gatefold#491's Shots). Without per-check detail, the rollup's state stands in.
export function failedChecks(pr) {
  const rollup = pr.commits?.nodes?.[0]?.commit?.statusCheckRollup;
  if (!rollup?.contexts?.nodes) return ["FAILURE", "ERROR"].includes(rollup?.state) ? ["required checks"] : [];
  return failedRuns(pr).map(({ name }) => name);
}

// The same checks, each with its page, when it ended and when GitHub started its run. Running a job again tests the same merge again, so
// the second is when that main was the current one.
const required = (pr) => newestRequired(headCommit(pr)?.statusCheckRollup?.contexts?.nodes ?? []);
const testedAt = (c) => Date.parse(c.checkSuite?.createdAt ?? c.startedAt ?? c.createdAt);
export function failedRuns(pr) {
  return required(pr).filter(([, { c }]) => FAILED.has(c.conclusion ?? c.state))
    .map(([name, { c }]) => ({ name, testedAt: testedAt(c), endedAt: Date.parse(c.completedAt ?? c.startedAt ?? c.createdAt), url: c.detailsUrl }));
}
export const unfinishedRuns = (pr) => required(pr).filter(([, { c }]) => isUnfinished(c))
  .map(([name, { c }]) => ({ name, startedAt: Date.parse(c.startedAt ?? c.checkSuite?.createdAt ?? c.createdAt) }));
export const passedRuns = (pr) => required(pr).filter(([, { c }]) => (c.conclusion ?? c.state) === "SUCCESS").map(([name]) => name);

export const isUnfinished = (c) => Boolean(c) && ["PENDING", "EXPECTED"].includes(c.conclusion ?? c.state ?? "PENDING");
// Whether a required check has yet to finish. Without per-check detail, the rollup's state stands in.
function hasUnfinishedChecks(pr) {
  const rollup = headCommit(pr)?.statusCheckRollup;
  if (!rollup?.contexts?.nodes) return ["PENDING", "EXPECTED"].includes(rollup?.state);
  return newestRequired(rollup.contexts.nodes).some(([, { c }]) => isUnfinished(c));
}

// Only the newest run of each check counts, as it does for the merge: a run cancelled by concurrency stays on the
// head beside the replacement that passed, and counting it dequeued green PRs (ourostack/.github#512).
function newestRequired(contexts) {
  const newest = new Map();
  for (const c of contexts) {
    if (!c?.isRequired) continue; // null for a check this app may not read
    const name = c.name ?? c.context;
    const at = Date.parse(c.startedAt ?? c.createdAt ?? "") || 0;
    const seen = newest.get(name);
    if (!seen || at >= seen.at) newest.set(name, { at, c });
  }
  return [...newest];
}

// Why an entry has to leave the queue, or null. Failed checks count after the entry has sat 10 minutes, so a rerun gets its chance.
export function stuckReason(entry, now = Date.now()) {
  const pr = entry.pullRequest;
  if (!pr) return null;
  const failing = failedChecks(pr).length > 0;
  if (failing && (entry.state === "UNMERGEABLE" || now - Date.parse(entry.enqueuedAt) > STUCK_AFTER_MS)) return "failed-checks";
  if (pr.mergeable === "CONFLICTING") return "conflict";
  return entry.state === "UNMERGEABLE" ? "unmergeable" : null;
}

// Whether processQueue takes out one that GitHub marked UNMERGEABLE, though it conflicts with nothing: over failed checks, or to update its
// branch. By the time anybody behind it reads that they conflict with it, it's gone.
export const isOnItsWayOut = (entry, now = Date.now()) => entry.state === "UNMERGEABLE"
  && (stuckReason(entry, now) === "failed-checks" || !queueUpdateBlocker(entry.queueMethod));

// How a PR the keeper took out gets back in.
const comesBack = ({ pullRequest: pr, queueMethod, repo, base }) => {
  let why;
  try {
    why = whyNotKeeper({ ...pr, repository: { nameWithOwner: repo }, baseRefName: base }, queueMethod);
  } catch {
    why = UNREAD_WORKFLOW;
  }
  return why ? `${queueIt(pr, why)}. ${QUEUE_IT_MARKER}` : "the merge keeper then turns auto-merge back on, which queues it once green.";
};

const DEQUEUE = `mutation($id:ID!){dequeuePullRequest(input:{id:$id}){clientMutationId}}`;
const COMMENTS = `query($id:ID!){node(id:$id){... on PullRequest{comments(last:50){nodes{body}}}}}`;
export const COMMENT = `mutation($id:ID!,$b:String!){addComment(input:{subjectId:$id,body:$b}){clientMutationId}}`;
const QUEUED_HEAD = `query($id:ID!){node(id:$id){... on PullRequest{state isInMergeQueue mergeQueueEntry{state} headRefOid baseRefName baseRef{target{oid}}}}}`;

function queueOrder(entries, now) {
  const queues = new Map();
  for (const entry of entries) {
    if (!queues.has(entry.repo)) queues.set(entry.repo, []);
    queues.get(entry.repo).push(entry);
  }
  const groups = [...queues.values()];
  if (!groups.length) return [];
  const start = Math.floor(now / (10 * 60 * 1000)) % groups.length;
  return [...groups.slice(start), ...groups.slice(0, start)].flat();
}

function ensureQueueChecks(pr, log, name, { checkAttempts = 3, checkWaitMs = 5000, sleep = sleepSync } = {}) {
  let commit;
  for (let i = 0; i < checkAttempts; i++) {
    commit = gql(HEAD_CHECKS, { id: pr.id }).node?.commits?.nodes?.[0]?.commit;
    if (!commit) return "unchecked";
    const rollup = commit.statusCheckRollup;
    if (rollup && (rollup.contexts?.totalCount ?? 1) > 0) return "started";
    if (i + 1 < checkAttempts && checkWaitMs > 0) sleep(checkWaitMs);
  }
  gql(CLOSE, { id: pr.id });
  gql(REOPEN, { id: pr.id });
  log(`reopened ${name} after branch update so PR checks start on ${commit.oid.slice(0, 7)}`);
  return "restarted";
}

export function processQueue(entries, { dryRun = false, now = Date.now(), log = console.log, onBase = new Set(), fits = new Set(), checker = baseConflictChecker(entries, { onBase, fits }), checkAttempts = 3, checkWaitMs = 5000, sleep = sleepSync } = {}) {
  let dequeued = 0;
  let failed = 0;
  const skipped = [];
  const clashes = new Map();
  try {
    for (const entry of queueOrder(entries, now)) {
      const pr = entry.pullRequest;
      if (!pr) continue;
      const name = `${entry.repo}#${pr.number}`;
      const blocker = queueUpdateBlocker(entry.queueMethod);
      let why = stuckReason(entry, now);
      if (why === "failed-checks") {
        // Required check failures have their existing independent removal path.
      } else if (entry.state === "UNMERGEABLE" || ["UNKNOWN", "CONFLICTING"].includes(pr.mergeable)) {
        if (BUILDING.has(entry.state) || isKnownClean(entry, onBase)) continue;
        const repairable = entry.state === "UNMERGEABLE" && !blocker;
        let verdict;
        try {
          verdict = checker.check(entry);
        } catch (err) {
          verdict = `check failed: ${String(err.stderr ?? err.message).trim().split("\n")[0]}`;
        }
        // Neither taking it out nor updating its branch settles a conflict with one ahead, and that one may never merge. So it stays.
        const ahead = verdict === "clean" && why === "unmergeable" ? checker.ahead?.(entry) : null;
        if (ahead?.numbers.length) {
          clashes.set(pr.id, ahead.numbers);
          log(`left ${name} in the queue: it conflicts with ${numbered(ahead.numbers)}, ahead of it`);
          continue;
        }
        if (ahead?.unread) log(`couldn't test ${name} against ${ahead.unread} of those ahead of it`);
        if (verdict === "conflict") {
          why = "conflict";
        } else if (!repairable) {
          if (verdict !== "clean") log(`left ${name} in the queue: ${verdict}${why === "unmergeable" ? `; ${blocker}` : ""}`);
          else if (why) log(`left ${name} in the queue (${why}): no confirmed base conflict${ahead && !ahead.unread ? ", and it conflicts with no single one ahead" : ""}`);
          continue;
        } else {
          why = "unmergeable";
          log(`could not confirm a conflict for ${name} (${verdict}); keeping the stale-base repair`);
        }
      } else if (why !== "unmergeable") {
        continue;
      }
      if (why === "unmergeable" && blocker) {
        log(`left ${name} in the queue (unmergeable): ${blocker}`);
        continue;
      }
      try {
        if (why === "conflict") {
          const current = gql(QUEUED_HEAD, { id: pr.id }).node;
          if (current?.state !== "OPEN" || !current.isInMergeQueue || current.headRefOid !== pr.headRefOid ||
              current.baseRefName !== entry.base || current.baseRef?.target?.oid !== entry.baseOid ||
              BUILDING.has(current.mergeQueueEntry?.state)) {
            log(`left ${name} in the queue: its head, base or place in the queue changed`);
            continue;
          }
        }
        if (dryRun) {
          log(`would dequeue ${name} (${why})`);
          continue;
        }
        gql(DEQUEUE, { id: pr.id });
        dequeued++;
        log(`dequeued ${name} (${why}) so the entries behind it can merge`);
        if (why === "failed-checks") {
          comment(pr, `Taken out of the merge queue: required checks failed (see the PR's Checks tab). Fix them and push; ${comesBack(entry)}`, log);
        } else if (why === "conflict" && checker.culprit?.(entry)) {
          sayReplay(entry, checker.culprit(entry), { log });
        } else if (why === "conflict") {
          const action = entry.queueMethod === "REBASE" ? afterDrop(pr, entry.base, entry.repo)
            : `${blocker ? "Rebase onto" : "Rebase or merge"} \`${entry.base}\` and resolve the conflict; `;
          comment(pr, `Taken out of the merge queue: it conflicts with \`${entry.base}\`. ${action}${comesBack(entry)}`, log);
        } else {
          // A stale base is not a conflict: bring it up to date, make sure PR checks started on the new head
          // (a push right after dequeue can otherwise start 0 workflows, ourostack/ouro-ui#5599), and arm it again.
          if (updateBranch(pr, log, name)) ensureQueueChecks(pr, log, name, { checkAttempts, checkWaitMs, sleep });
          // Its checks started again, and auto-merge waits only for required ones. owedAutoMerge turns it on once all have passed.
          if (pr.author?.login === "ouro-current") {
            log(`updated ${name} from ${entry.base}; it goes back once every check has passed`);
            continue;
          }
          const { headline, body } = messageFor({ ...pr, body: "" });
          gql(ENABLE, { id: pr.id, m: pr.autoMergeRequest?.mergeMethod ?? "SQUASH", h: headline, b: body });
          log(`updated ${name} from ${entry.base} and re-armed auto-merge`);
        }
      } catch (err) {
        const msg = String(err.stderr ?? err.message).trim().split("\n")[0];
        if (/conflict|not mergeable/i.test(msg) && why === "unmergeable") {
          comment(pr, `Taken out of the merge queue: it cannot be updated from \`${entry.base}\` (${msg}). Resolve the conflict and push.`, log);
        } else if (NO_WORKFLOW_SCOPE.test(msg) && why === "unmergeable") {
          skipped.push(`${name} (behind ${entry.base} and changes a workflow file; the token lacks the workflow scope)`);
          const action = blocker ? `Rebase onto \`${entry.base}\`` : `Merge \`${entry.base}\` into the branch`;
          comment(pr, `Taken out of the merge queue: it is behind \`${entry.base}\` and changes a workflow file, which this bot's token may not update. ${action} (your token has the \`workflow\` scope); ${comesBack(entry)}`, log);
        } else if (TRANSIENT.test(msg)) {
          log(`::warning title=infra::${name}: ${msg}; the next tick tries again`);
        } else {
          log(`failed on ${name}: ${msg}`);
          failed++;
        }
      }
    }
  } finally {
    checker.close();
  }
  const building = new Set(entries.filter((e) => BUILDING.has(e.state)).map((e) => e.pullRequest?.id));
  return { dequeued, failed, skipped, clashes, building };
}

// Its writer hears of the conflict here first. Told only to rebase, most opened a new pull request instead (ourostack/ouroboros#4394). The lease
// names the writer's own last push: any other could write over another agent's commit, since agents share an account. The branch is pushed by name,
// because HEAD in the middle of a rebase would leave the pull request empty. Whoever claims it may do the same, offered or not: the claim keeps
// others off, and a lease on the commit from then is refused if anybody has pushed since.
// Somebody pushed meanwhile: settled with, not a reason for a new number, and never over and over (ourostack/desk#4899). The boxes' brief,
// gh ouro-pr and the repositories' rules say the same.
const REFUSED = "If that push is refused as stale and this hasn't merged, somebody else has pushed, and their work stays. Fetch it, and look whether they're still working on it (`gh ouro-pr status` here and on its issue): they are if their claim is live, or if they pushed in the last hour and haven't released their claim since; a bot or Desk itself never is. If they are, leave it to them, even with a conflict: save your work on another branch and say here where it is. If not, settle it again with what they pushed, check that all of their change is in the result, and push with the lease naming the exact commit you settled with. Write that commit down when you fetch, and don't look it up again: a newer one could be there by then. After a second refusal, stop, save your work the same way and leave it.";
const afterDrop = (pr, base, repo, how = `rebase onto \`${base}\`, resolve the conflict`) => `If you pushed this branch's last commit yourself, keep this pull request: ${how} and run \`git push --force-with-lease=${pr.headRefName}:<the commit you last pushed> origin ${pr.headRefName}\`. If you only fetched that commit, claim this pull request first (\`gh ouro-pr claim https://github.com/${repo}/issues/${pr.number}\`), and right after that read which commit the branch is at (\`git ls-remote origin ${pr.headRefName}\`). Start from that commit, do the same, and name it in the lease. ${REFUSED} Open a replacement that says \`Replaces #${pr.number}\` in its description only if GitHub won't let you push to this branch at all. After a push here, `;

// ---- A PR whose commits a REBASE queue can't replay, though the branch as a whole is clean and GitHub calls it mergeable (#1433). ----

const replayMarker = (head) => `<!-- ourostack:rearm-merges:replay:${head} -->`;
// Told once for each head, because only a push can settle it.
function sayReplay(entry, { commit, files }, { dryRun = false, log = console.log } = {}) {
  const { pullRequest: pr, repo, base } = entry;
  const marker = replayMarker(pr.headRefOid);
  const prior = gql(COMMENTS, { id: pr.id }).node?.comments?.nodes ?? [];
  if (prior.some((c) => c.body?.includes(marker))) return;
  const where = files.slice(0, 5).map((f) => `\`${f}\``).join(", ") + (files.length > 5 ? ` and ${files.length - 5} more` : "");
  const how = `make it one commit on the latest \`${base}\` (\`git fetch origin && git reset --soft "$(git merge-base HEAD origin/${base})" && git commit && git rebase origin/${base}\`), resolve what conflicts, check the diff, test it`;
  if (!dryRun) gql(COMMENT, { id: pr.id, b: `**The merge queue can't merge this as it is, and would drop it every time.** It replays each commit on \`${base}\` by itself, and ${commit} conflicts there in ${where}. The branch as a whole merges cleanly, so GitHub calls it mergeable. The merge keeper won't queue it again until this is settled.\n\n**How to settle it:** ${afterDrop(pr, base, repo, how)}${comesBack(entry)}\n\n${marker}` });
  log(`${dryRun ? "would tell" : "told"} ${repo}#${pr.number} that the queue can't replay ${commit.slice(0, 9)} on ${base}`);
}

// Few are out of the queue, clean and more than one commit, so this mostly costs nothing. The run has 8 minutes for everything.
const REPLAY_BUDGET_MS = 45_000;

// Those the keeper would put back, or has given up on, that the queue can't replay: by PR ID, the entry and the commit. One that can't be
// tested is treated as before.
function cannotReplay(prs, now, { log, replayChecker = (entries) => baseConflictChecker(entries, { budget: REPLAY_BUDGET_MS }) }) {
  const found = new Map();
  const entries = [];
  for (const pr of prs) {
    if (pr.mergeQueue?.configuration?.mergeMethod !== "REBASE" || pr.mergeable !== "MERGEABLE" || !(pr.messages?.nodes?.length > 1) || !leftToKeeper(pr, now)) continue;
    try {
      const at = gql(QUEUED_HEAD, { id: pr.id }).node;
      if (at?.state !== "OPEN" || at.isInMergeQueue || at.headRefOid !== headCommit(pr)?.oid) continue;
      entries.push({ repo: pr.repository.nameWithOwner, base: at.baseRefName, baseOid: at.baseRef?.target?.oid, queueMethod: "REBASE", dropped: true, pullRequest: { ...pr, headRefOid: at.headRefOid } });
    } catch (err) {
      log(`couldn't test whether the queue can replay ${label(pr)}: ${errorText(err).trim().split("\n")[0]}`);
    }
  }
  if (!entries.length) return found;
  const checker = replayChecker(entries);
  try {
    for (const entry of entries) {
      let verdict;
      try {
        verdict = checker.check(entry);
      } catch (err) {
        verdict = `check failed: ${errorText(err).trim().split("\n")[0]}`; // such as a full disk, which mustn't end the whole pass
      }
      const culprit = checker.culprit(entry);
      if (culprit) found.set(entry.pullRequest.id, { entry, culprit });
      else if (verdict !== "clean") log(`couldn't test whether the queue can replay ${entry.repo}#${entry.pullRequest.number}: ${verdict}`);
    }
  } finally {
    checker.close();
  }
  return found;
}

// One comment per PR is enough: a PR that was already told stays quiet.
function comment(pr, text, log) {
  const prior = gql(COMMENTS, { id: pr.id }).node?.comments?.nodes ?? [];
  if (prior.some((c) => c.body?.includes(MARKER))) return log(`#${pr.number} was already told why it left the queue`);
  gql(COMMENT, { id: pr.id, b: `${text}\n\n${MARKER}` });
}

// ---- A queued PR that conflicts with one ahead of it: GitHub can't build it, and drops it when that one merges (#1156). ----

// Agents share an account, so its name on a commit doesn't show whose push it was.
const NOT_YOURS = "A commit you only fetched isn't yours, even under our shared account's name.";
const CLASH = (numbers) => `<!-- ourostack:rearm-merges:clash:${numbers.join(",")} -->`;
const CLASHES = /<!-- ourostack:rearm-merges:clash:([\d,]+) -->/;
const numbered = (numbers) => numbers.map((n) => `#${n}`).join(", ").replace(/, (?=[^,]*$)/, " and ");

// The clashes this PR was told of since it last joined the queue, also once it has left. After it has come back, they are news again.
function clashNotes(pr) {
  const joined = pr.joined?.nodes?.[0]?.createdAt;
  return keeperSaid(pr, "<!-- ourostack:rearm-merges:clash:").filter((c) => !joined || Date.parse(c.createdAt) >= Date.parse(joined));
}

// GitHub refuses a push to a queued branch, and a branch that carries the other PR's commits would merge them along with it. So the
// settled version waits on a branch of its own, with what's ahead in commits of its own that are left behind when it's published.
function clashText(pr, numbers, urgent = isUrgent(pr)) {
  const base = `\`${pr.baseRefName ?? "main"}\``;
  const many = numbers.length > 1;
  const them = numbered(numbers);
  return [
    `**This conflicts with ${them}, ahead of it in the merge queue.** It's clean on ${base} and stays queued, because ${many ? "they" : "it"} may still leave without merging. If ${many ? "one of them" : "it"} merges, the queue drops this one.`,
    `**When to settle it:** once ${many ? "one of them" : them} is being built at the front of the queue. Before that it's likely to be wasted work.${urgent ? ` This one is urgent, so it may go to the front first. Then ordinary ones that conflict with it are redone, not this. So bring in only those that stay ahead of it: other urgent ones, and any already moved to the front or being built.` : ""}`,
    `**If you're on it,** run \`gh ouro-pr claim https://github.com/${pr.repository.nameWithOwner}/issues/${pr.number}\`. Otherwise a Dev Box may be offered it.`,
    `**To get it ready:** don't push here or take it out of the queue. Start a new branch from the latest ${base}. Bring in ${them} first, ${many ? "in that order and each " : ""}as a commit of its own: \`git fetch origin pull/<number>/head\`, \`git merge --squash FETCH_HEAD\`, commit. Then do the same with this one, settle the conflict, keep what each side does, test it and commit once, so that this one's whole change is the last commit. Push the branch without opening a pull request, and say here which branch and commit it is, and which commit of this pull request it was made from. If this pull request changes after that, or conflicts with another one ahead, make a new branch the same way instead of adding to it.`,
    `**Once ${them} ${many ? "have" : "has"} merged:** start another branch from the latest ${base}, \`git cherry-pick\` only that last commit onto it, unless this pull request has newer commits than it was made from: then settle it again from here. Finish the cherry-pick, check that \`git diff origin/${pr.baseRefName ?? "main"}...<new branch>\` shows this one's whole change and nothing else, and test it.`,
    `**If you pushed this pull request's last commit yourself, or hold its claim, keep it.** Never name any other commit in the lease unless all of its change is in what you push: ${NOT_YOURS.replace(/^A/, "a")} Wait until it's out of the queue, because GitHub refuses a push before that. Then run \`git push --force-with-lease=<this one's branch>:<the commit you last pushed there, or the one it was at right after you claimed it> origin <new branch>:<this one's branch>\`.`,
    `**If it's neither, claim it first,** and right after that read which commit its branch is at (\`git ls-remote origin <this one's branch>\`). If the new branch wasn't made from that commit, settle it again from there. Then push as above and name that commit.`,
    `**If the push is refused:** ${REFUSED} Open a replacement only if GitHub won't let you push to this one's branch at all. Only then, publish the new branch with \`gh ouro-pr\`, write \`Replaces #${pr.number}\` and the issues this one names in its description, and close this one without a comment: GitHub shows the link by itself.`,
    `**If ${them} ${many ? "leave" : "leaves"} without merging,** this one needs nothing.`,
  ].join("\n\n") + `\n\n${CLASH(numbers)}`;
}

// GitHub blocks an app that posts too much at once, and the first look at a long queue finds dozens (47 of 139 on 30 December 2026).
const TELL_AT_ONCE = 20;

// Tells each PR once about each one ahead that it conflicts with. Returns those that were just told of one.
export function sayClashes(prs, clashes, { dryRun = false, log = console.log, due = new Map() } = {}) {
  const told = new Set();
  let failed = 0;
  for (const pr of [...prs].sort((a, b) => isUrgent(b) - isUrgent(a) || due.has(b.id) - due.has(a.id))) {
    const numbers = clashes.get(pr.id);
    if (!numbers || !pr.isInMergeQueue) continue;
    const known = clashNotes(pr).flatMap((c) => CLASHES.exec(c.body)?.[1].split(",").map(Number) ?? []);
    if (numbers.every((n) => known.includes(n))) continue;
    if (told.size >= TELL_AT_ONCE) {
      log(`${TELL_AT_ONCE} PRs were told what they conflict with; the next tick tells the others`);
      break;
    }
    try {
      if (!dryRun) gql(COMMENT, { id: pr.id, b: clashText(pr, numbers) });
      told.add(pr.id);
      log(`${dryRun ? "would tell" : "told"} ${label(pr)} that it conflicts with ${numbered(numbers)}, ahead of it in the queue`);
    } catch (err) {
      const msg = errorText(err).trim().split("\n")[0];
      if (QUOTA_OUT.test(msg) || TRANSIENT.test(msg)) {
        log(`::warning title=infra::telling ${label(pr)} what it conflicts with: ${msg}; the next tick tries again`);
        break;
      }
      log(`failed on telling ${label(pr)} what it conflicts with: ${msg}`);
      failed++;
    }
  }
  return { told, failed };
}

// ---- A PR dropped over a conflict: by then its writer has mostly gone, so somebody else is asked to finish it (#1155). ----

// One that nobody has is offered at once: most drops come hours after the last push, when the writer has gone. A push, a comment or
// turning auto-merge on in the last hour shows somebody who may still be there, so then it's left with them until the hour is up, or until
// they release their claim on it: see leftBy.
export const QUIET_MS = 60 * 60 * 1000;
// A sign of somebody counts for as long as a claim does (agents/claim-before-building.md).
const SIGN_MS = 2 * 60 * 60 * 1000;
// How many are offered in one run: urgent ones first, then the longest wait, and one somebody has doesn't count. Only GitHub's limit on an app that posts too much at once sets
// it, and each offer is a label and a comment. How many offers wait for a box isn't limited: boxes take turns between pull requests and
// issues, so a backlog can't take every box, and the offer that has waited longest goes first (ms-desk's pickup does both). With five places
// and the newest first, ones in the middle waited for ever: ourostack/ouroboros#5776 had 16 older and 10 newer on 1 January 2027.
const OFFER_AT_ONCE = 10;
const BOX_LABEL = "dev-box";
// The name settle.mjs claims under.
export const SETTLER = "conflict-script";
const SETTLED_MARK = /<!-- ouro-settled: ([0-9a-f]+) -->/;
const SETTLED_FAILED_MARKER = "<!-- ourostack:rearm-merges:settled-failed -->";
const OFFERED_MARKER = "<!-- ourostack:rearm-merges:offered -->";
const PAUSED_MARKER = "<!-- ourostack:rearm-merges:paused -->";
export const HOLD_LABEL = /^(hold|on-hold|waiting|blocked|probe)\b/i;
// Notes that scripts leave on a PR. They say what is wrong, not that anybody is on it.
const SCRIPT_NOTE = /<!-- (pr-route |ouro-drain-status|ouro-settle:)/;
const boxRepos = () => JSON.parse(readFileSync(new URL("../dev-box/repositories.json", import.meta.url), "utf8")).repositories.map((name) => `${ORG}/${name}`);

const BOX_LABEL_ID = `query($owner:String!,$name:String!){repository(owner:$owner,name:$name){label(name:"${BOX_LABEL}"){id}}}`;
const LABEL = `mutation($id:ID!,$l:ID!){addLabelsToLabelable(input:{labelableId:$id,labelIds:[$l]}){clientMutationId}}`;
const UNLABEL = `mutation($id:ID!,$l:ID!){removeLabelsFromLabelable(input:{labelableId:$id,labelIds:[$l]}){clientMutationId}}`;

// The issues in its own repository that a PR says it's for.
function issuesOf(pr) {
  const repo = pr.repository.nameWithOwner.replace(/[.]/g, "\\.");
  const found = String(pr.body ?? "").matchAll(new RegExp(`\\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?|refs?|relates to|part of|(?<=^|[.!?]\\s)for):?\\s+(?:https://github\\.com/${repo}/issues/|${repo}#|#)(\\d{1,9})\\b`, "gim"));
  return [...new Set([...found].map(([, number]) => Number(number)))].slice(0, 5);
}

export const comments = (pr) => (pr.comments?.nodes ?? []).filter(mayDecide).map((c) => ({ ...c, body: c.body ?? "" }));
const isPutOff = (said, now) => said.some((c) => Date.parse(waitOn([c])?.until) > now);
const isTalkedOf = (said, out, now) => said.some((c) => Date.parse(c.createdAt) > out && now - Date.parse(c.createdAt) < SIGN_MS && !SCRIPT_NOTE.test(c.body));
function dependencyRelease(pr, said = comments(pr)) {
  const released = said.findLast((comment) => /<!-- ouro-claim-release: devbox-[\w.-]+ -->/.test(comment.body));
  const number = /^Released by [^:\n]+: Unfinished:[^\n]*\(#(\d+)\)/m.exec(released?.body ?? "")?.[1];
  return number ? { released, number } : null;
}

// From when a plain comment shows that somebody is on it: since it joined the queue, or in the last hour once it's out.
const signsFrom = (pr, now) => pr.isInMergeQueue ? Date.parse(pr.lastMove?.nodes?.[0]?.createdAt) : now - QUIET_MS;

// Dependabot and Ouro Current settle their own conflicts, and leave a branch alone once somebody else pushed to it. A push to
// ourostack/ouroboros#5506 came 48 minutes after its drop, so one the queue dropped gets an hour, and one that was never queued is theirs.
const settlesItself = (pr) => isDependabot(pr) || pr.author?.login === "ouro-current";

// With auto-merge on, a PR that conflicts looks as if it needs nothing, but GitHub never queues it: a writer settled one conflict, turned
// auto-merge back on and left, and then main moved again (ourostack/ouroboros#5776).
const isShutOut = (pr) => !settlesItself(pr) && !pr.isDraft && !pr.isInMergeQueue && Boolean(pr.autoMergeRequest && pr.mergeQueue) && !standingWaits(pr).length;

// When its writer last did something to it: a push, or turning auto-merge on, if it wasn't the keeper that turned it on.
const armedAt = (pr) => Date.parse((pr.lastArmed?.nodes ?? []).findLast((e) => e?.actor?.login !== KEEPER)?.createdAt) || 0;
const touchedAt = (pr) => Math.max(pushedAt(pr), armedAt(pr));
// Nobody is behind a push that settle.mjs made, so it starts no hour (ourostack/ouroboros#6553).
const isScripts = (pr) => SETTLED_MARK.exec(keeperSaid(pr, SETTLED_MARK).at(-1)?.body)?.[1] === headCommit(pr)?.oid;
const writerTouchedAt = (pr) => isScripts(pr) ? armedAt(pr) : touchedAt(pr);

// The last claim on the PR itself that a worker released, if nobody has claimed it, pushed or turned auto-merge on since: that worker is gone.
// settle.mjs's own claim says nothing about its writer, nor does one that was only looking for a worker and found none. `kept` are the
// claims kept as commits, which take a read of their own, so they're asked for only when the answer matters.
function leftBy(pr, kept = () => []) {
  const said = inOrder([...comments(pr), ...kept()]);
  if (claimOn(said)) return null;
  const last = releasedClaims(said).findLast((claim) => claim.session !== SETTLER && !claim.unstarted);
  return last?.at > writerTouchedAt(pr) ? last : null;
}

// What was said while that worker had it came from them or reached them before they left. Our agents share one account, so another account
// is how somebody else shows.
const isTheirs = (comment, left) => Boolean(left.login) && comment.author?.login === left.login && Date.parse(comment.createdAt) >= left.since && Date.parse(comment.createdAt) <= left.at;

const isQuiet = (pr, now, kept) => now - writerTouchedAt(pr) >= QUIET_MS || Boolean(leftBy(pr, kept));

// When the queue dropped it, unless it has been back since.
function droppedAt(pr) {
  const out = Date.parse(pr.timelineItems?.nodes?.at(-1)?.createdAt);
  return out > (Date.parse(pr.joined?.nodes?.[0]?.createdAt) || 0) ? out : NaN;
}

// When the keeper last ended an offer of it.
const endedAt = (pr) => Date.parse((pr.unlabelled?.nodes ?? []).findLast((e) => e?.label?.name === BOX_LABEL && e.actor?.login === KEEPER)?.createdAt) || 0;

// GitHub calls it mergeable, but the keeper found that the queue can't replay one of its commits, and nobody has pushed since. One that
// fitted after all when main had moved, and was then dropped for failing its checks, is its writer's.
const cantReplay = (pr, now) => pr.mergeable === "MERGEABLE" && keeperSaid(pr, replayMarker(headCommit(pr)?.oid)).length > 0 && leftToKeeper(pr, now);
const isOutWithConflict = (pr, now) => (pr.mergeable === "CONFLICTING" && (leftToKeeper(pr, now, QUEUE_DROP) || isShutOut(pr))) || cantReplay(pr, now);

// Taken out for failing its own tests, which is its writer's to fix, and then main moved into it. With its writer gone it lay there for good
// (ourostack/ouroboros#5342 and #5854), so a box gets it after twice the usual quiet. A script can't fix a test, so settle.mjs leaves it.
function failedItself(pr) {
  const out = Date.parse(pr.lastMove?.nodes?.[0]?.createdAt);
  return !pr.isDraft && !pr.autoMergeRequest && !pr.isInMergeQueue && !standingWaits(pr).length && droppedBy(pr)
    && keeperSaid(pr, OWN_TESTS_MARKER).some((c) => Date.parse(c.createdAt) >= out - 5 * 60 * 1000);
}
const failedAndConflicts = (pr) => pr.mergeable === "CONFLICTING" && failedItself(pr);
const isLeft = (pr, now) => now - Math.max(touchedAt(pr), Date.parse(pr.lastMove?.nodes?.[0]?.createdAt)) >= SIGN_MS
  && !isTalkedOf(comments(pr), now - SIGN_MS, now);

// Why one that is out with a conflict isn't even looked at for an offer, for the log: else nobody can tell it from one that was missed (#1411).
function whyPassedOver(pr, now, kept) {
  if (failedAndConflicts(pr) && !isLeft(pr, now)) return "it failed its own tests, and its writer may still be there";
  if (settlesItself(pr) ? now - touchedAt(pr) < QUIET_MS : !isQuiet(pr, now, kept)) return "it was touched in the last hour";
  if (settlesItself(pr) && now - Date.parse(pr.lastMove?.nodes?.[0]?.createdAt) < QUIET_MS) return "it left the queue in the last hour, and whoever opened it settles its own conflicts";
  if (pr.isCrossRepository) return "it comes from a fork";
  if (pr.comments?.totalCount > 100) return "it has more than 100 comments";
  if ((pr.labels?.nodes ?? []).some((l) => HOLD_LABEL.test(l?.name))) return "it's labelled as on hold";
  if (pr.assignees?.totalCount) return "it's assigned";
  if (isPutOff(comments(pr), now)) return "it's to be looked at later";
  if (isTalkedOver(pr, comments(pr), signsFrom(pr, now), now, kept)) return "somebody wrote on it in the last hour";
  return "it was offered before, and nothing changed since";
}

// Whether settle.mjs may try it: out with a conflict, nobody is on it, and nobody touched it in the last hour who hasn't released it since.
// An offer to a Dev Box stops nothing, because a box that has begun shows in its claim. settle.mjs reads the claims on the PR itself, from git, just before it makes its own.
export function mayTryToSettle(pr, now = Date.now(), kept = () => []) {
  // One the keeper can't queue again would lie there without its conflict, and without a box.
  if (!pr.autoMergeRequest && (pr.files?.totalCount > 100 || !["MERGE", "REBASE"].includes(pr.mergeQueue?.configuration?.mergeMethod))) return false;
  return isOutWithConflict(pr, now) && !settlesItself(pr) && isQuiet(pr, now, kept) && !showsSomebody(pr, signsFrom(pr, now), now, kept);
}

// Out of the queue with a conflict: the keeper dropped it, GitHub did for one of QUEUE_DROP, or it can't get in. Nobody has touched it for an hour, or whoever did has
// released it, and nobody said anything on it that stops an offer. takenHere looks for a claim, because one may be kept as a commit, which takes a read of its own.
function lies(pr, now, kept) {
  if (!isOutWithConflict(pr, now) && !(failedAndConflicts(pr) && isLeft(pr, now))) return false;
  const touched = touchedAt(pr), moved = Date.parse(pr.lastMove?.nodes?.[0]?.createdAt) || 0;
  if (settlesItself(pr) && now - Math.max(touched, moved) < QUIET_MS) return false;
  // What makes it news since the last offer: a push, a drop, auto-merge turned on, or the keeper ending that offer because the conflict was gone.
  return isFree(pr, signsFrom(pr, now), Math.max(touched, moved, endedAt(pr)), now, kept) && isQuiet(pr, now, kept);
}

// How one is doing whose conflict settle.mjs settled, for as long as nobody else has pushed to it: "failed" when a required check did, or the
// queue took it out again and the keeper won't put it back. Its conflict is gone, so nothing else would ever offer it. "running" while its checks
// are, "fine" otherwise, and null for any other PR. The keeper's own merge of main into it, for another run, leaves it what the script made.
// Only one with a failed check takes a read.
export function sinceSettled(pr, now) {
  const note = keeperSaid(pr, SETTLED_MARK).at(-1);
  const made = SETTLED_MARK.exec(note?.body)?.[1];
  const ours = made && (headCommit(pr)?.oid === made || (isOurMerge(headCommit(pr)) && retryNote(pr)?.commit === made));
  if (!ours || pr.isDraft || pr.isInMergeQueue || pr.mergeable !== "MERGEABLE" || standingWaits(pr).length) return null;
  // Somebody took it out themselves, or turned its auto-merge off.
  const last = pr.lastMove?.nodes?.[0];
  if (last?.__typename === "AutoMergeDisabledEvent") return null;
  if (!pr.autoMergeRequest && Date.parse(last?.createdAt) > Date.parse(note.createdAt)) {
    return droppedBy(pr, ...QUEUE_DROP) ? (owedAutoMerge(pr, now) ? "running" : "failed") : null;
  }
  const state = headCommit(pr)?.statusCheckRollup?.state;
  if (!["FAILURE", "ERROR"].includes(state)) return state === "SUCCESS" ? "fine" : "running";
  const read = withRequiredContexts(pr);
  return hasUnfinishedChecks(read) ? "running" : failedChecks(read).length ? "failed" : "fine";
}

// Since when that's news: the script's push, the queue taking it out, or the keeper ending an offer.
const settledNews = (pr) => Math.max(Date.parse(keeperSaid(pr, SETTLED_MARK).at(-1)?.createdAt) || 0, droppedAt(pr) || 0, endedAt(pr));

// Which queued PRs with a conflict are worth a worker's time now. A third of these conflicts come to nothing (#1156), so one waits until
// the one ahead is being built. In ouroboros 90% of those merged, half of them more than 3.7 hours after their first build began (113
// that built, 30 and 31 December 2026). GitHub marks an entry it can't build only near the front, so that alone is too late a sign.
// An urgent one doesn't wait for a build, since boxes are slow to start. But
// tools/queue-fixes-first takes it past the ordinary ones, and then those are redone, not this. So it's offered only over one that
// stays ahead of it, or may merge before it's moved: one that is urgent too, was moved to the front, or is being built. One labelled
// `fixes-the-queue` goes past the other urgent ones as well. An urgent one ahead that can't be moved, such as one on hold, counts as
// staying there. Returns, by PR ID, the numbers of those to settle it with.
export function dueNow(prs, entries, clashes) {
  const due = new Map();
  const ranks = new Map(prs.map((pr) => [pr.id, labelled(pr, ["fixes-the-queue"]) ? 2 : Number(isUrgent(pr))]));
  const rank = (e) => ranks.get(e.pullRequest?.id) ?? 0;
  for (const entry of entries) {
    const { id } = entry.pullRequest ?? {};
    const numbers = clashes.get(id);
    if (!numbers) continue;
    const stay = entries.filter((e) => e.repo === entry.repo && numbers.includes(e.pullRequest?.number)
      && (BUILDING.has(e.state) || (rank(entry) && (e.jump || rank(e) >= rank(entry))))).map((e) => e.pullRequest.number);
    if (stay.length || entry.state === "UNMERGEABLE") due.set(id, stay.length ? stay : numbers);
  }
  return due;
}

// Told of a conflict with one ahead of it in the queue. It's offered at once: whoever is still there shows in the claim on its issue.
function clashesNow(pr, told, due, now, kept) {
  if (!pr.isInMergeQueue || !told || !due.has(pr.id)) return false;
  return isFree(pr, signsFrom(pr, now), told, now, kept);
}

// Whether nothing on the PR stops an offer: no sign of somebody since `from`, and no offer since `news`.
function isFree(pr, from, news, now, kept) {
  if (labelled(pr, [BOX_LABEL])) return false;
  const offered = keeperSaid(pr, OFFERED_MARKER).findLast((c) => Date.parse(c.createdAt) > news);
  // Only an offer the keeper paused for a blocker, and then took its label off, may be made again for the same conflict.
  const ended = (pr.unlabelled?.nodes ?? []).findLast((event) => event?.label?.name === BOX_LABEL);
  const paused = ended?.actor?.login === KEEPER && keeperSaid(pr, PAUSED_MARKER).some((comment) =>
    Date.parse(comment.createdAt) > Date.parse(offered?.createdAt) && Date.parse(comment.createdAt) <= Date.parse(ended.createdAt));
  if (offered && !paused) return false;
  return !showsSomebody(pr, from, now, kept);
}

// Whether the PR shows that somebody has it since `from` or put it off, or may show it where this can't see. A box's release that
// waits for another pull request is no such sign.
function showsSomebody(pr, from, now, kept) {
  if (pr.isCrossRepository || pr.comments?.totalCount > 100) return true;
  if ((pr.labels?.nodes ?? []).some((l) => HOLD_LABEL.test(l?.name))) return true;
  const said = comments(pr);
  const dependencyNote = dependencyRelease(pr, said)?.released;
  const available = dependencyNote ? said.filter((comment) => comment !== dependencyNote) : said;
  return Boolean(pr.assignees?.totalCount) || isPutOff(available, now) || isTalkedOver(pr, available, from, now, kept);
}

// Whether somebody wrote on it since `from` who may still be there.
function isTalkedOver(pr, said, from, now, kept) {
  if (!isTalkedOf(said, from, now)) return false;
  const left = leftBy(pr, kept);
  return !left || isTalkedOf(said.filter((comment) => !isTheirs(comment, left)), from, now);
}

const ISSUE_COMMENTS = `query($owner:String!,$name:String!,$n:Int!,$before:String){repository(owner:$owner,name:$name){issue(number:$n){comments(last:100,before:$before){pageInfo{hasPreviousPage startCursor} nodes{body createdAt updatedAt authorAssociation author{login} userContentEdits(first:100){totalCount nodes{diff editedAt}}}}}}}`;
const ISSUE_STATE = `query($owner:String!,$name:String!,$n:Int!){repository(owner:$owner,name:$name){issueOrPullRequest(number:$n){... on Issue{state} ... on PullRequest{state}}}}`;
const MENTIONS = `query($id:ID!){node(id:$id){... on PullRequest{timelineItems(last:100,itemTypes:[CROSS_REFERENCED_EVENT]){nodes{... on CrossReferencedEvent{source{... on PullRequest{number state title body repository{nameWithOwner}}}}}}}}}`;
const ISSUE_PRS = `query($owner:String!,$name:String!,$n:Int!){repository(owner:$owner,name:$name){issue(number:$n){timelineItems(last:100,itemTypes:[CROSS_REFERENCED_EVENT]){nodes{... on CrossReferencedEvent{source{... on PullRequest{number state body updatedAt repository{nameWithOwner}}}}}}}}}`;

// The claims on issue or PR n that are kept as commits. One that can't be read throws: that isn't the same as having none.
function commitClaims(repo, n) {
  const commits = [];
  for (let page = 1; ; page++) {
    let got;
    try {
      got = rest(claimsPath(repo, n, page));
    } catch (err) {
      if (page === 1 && /\(HTTP (404|409)\)/.test(errorText(err))) return []; // no such ref, or an empty repository
      throw err;
    }
    // There is a ref, so there is a commit.
    if (!Array.isArray(got) || (page === 1 && !got.length) || !got.every((c) => c?.sha && typeof c.commit?.message === "string" && Number.isFinite(Date.parse(c.commit.committer?.date)))) throw new Error(`no claim came for ${repo}#${n}`);
    commits.push(...got);
    if (got.length < COMMITS_PAGE) return keptClaims(commits);
  }
}

function issueComments(repo, n, read = gql, claims = commitClaims) {
  const [owner, name] = repo.split("/");
  let said = [];
  try {
    // A claim can be older than the last hundred comments.
    for (let before, more = true; more;) {
      const { issue } = read(ISSUE_COMMENTS, { owner, name, n, ...(before && { before }) }).repository ?? {};
      if ((before && !issue) || (issue && !Array.isArray(issue.comments?.nodes)) || (issue?.comments.pageInfo?.hasPreviousPage && !issue.comments.pageInfo.startCursor)) throw new Error(`no comments came for ${repo}#${n}`);
      said = [...(issue?.comments.nodes ?? []), ...said];
      before = issue?.comments.pageInfo?.startCursor;
      more = Boolean(before && issue.comments.pageInfo.hasPreviousPage);
    }
  } catch (err) {
    if (/Could not resolve to an? /i.test(errorText(err))) return []; // no such issue, or it's a pull request
    throw err;
  }
  return inOrder([...said, ...claims(repo, n)]);
}

// Whether somebody has the PR itself. A box takes no PR with a claim nobody released, however old.
export function takenHere(pr, now, kept = commitClaims(pr.repository.nameWithOwner, pr.number)) {
  if (claimOn(inOrder([...comments(pr), ...kept]))) return "it has a claim nobody released";
  return isPutOff(kept, now) || (isTalkedOf(kept, signsFrom(pr, now), now) && !leftBy(pr, () => kept)) ? "somebody was on it since" : null;
}

// "Replaces #8", "which replaced #8": the reference has to follow, or "replaces the lock that #8 adds" and "replaced by #8" count too, as would "Superseded: #8".
// "A replacement for #8" replaces it, while "the replacement #8" is the one that replaces something else (ourostack/ouroboros#3990).
export function saysItReplaces({ title, body }, repo, number) {
  const words = "(?:the|an?|both|and|of|for|old|older|earlier|previous|closed|conflicting|conflicted|unmerged|draft|pull|requests?|prs?|#\\d+,?)";
  const ref = `(?:https://github\\.com/${repo.replace(/[.]/g, "\\.")}/pull/|(?:${repo.replace(/[.]/g, "\\.")})?#)${number}\\b(?!['’]s\\b)`;
  const verb = `(?:replac|supersed)(?:(?:es?|ing)\\b:?|ed\\b)(?:\\s+${words}){0,6}`;
  const noun = `(?:replac|supersed)ements?\\b(?:\\s+${words}){0,3}\\s+(?:for|of)\\b:?(?:\\s+${words}){0,6}`;
  // A blank line ends it: "Superseded", then a paragraph that starts with "#8", says nothing about #8.
  return new RegExp(`(?<!(?:\\b(?:not|never)|n['’]t)\\s+(?:an?\\s+|yet\\s+)?)\\b(?:${verb}|${noun})\\s+\\[?${ref}`, "i").test(`${title}\n\n${body}`.replace(/\r?\n\s*\n/g, " ¶ "));
}

// The claim on issue n, and whether what it waits for still keeps it, by the rules of claim_waits in tools/ouro-pr/ouro-pr.sh.
// A wait for the dropped PR itself doesn't keep it here: that one moves only once somebody settles it.
function issueClaim(repo, n, pr, now, said, look) {
  const named = (number) => ["", repo.toLowerCase()].map((r) => thingKey({ kind: "issue", repo: r, number }));
  const claim = claimOn(said, undefined, named(n));
  if (!claim) return null;
  const ended = new Map(), dropped = named(pr);
  for (const { thing } of claim.waits) {
    if (!thing || dropped.includes(thingKey(thing)) || ended.has(thingKey(thing)) || (!claim.unstarted && now - claim.at < SIGN_MS)) continue;
    try {
      const found = look(`/repos/${thing.repo || repo}/${thing.kind === "run" ? "actions/runs" : "issues"}/${thing.number}`);
      const end = thing.kind === "run" ? found.status === "completed" && found.updated_at : found.state === "closed" && found.closed_at;
      if (end) ended.set(thingKey(thing), Date.parse(end));
    } catch (err) {
      // No answer never frees an issue: the claim stands until its time. Only a rate limit ends the pass.
      if (QUOTA_OUT.test(errorText(err)) || /secondary rate limit|abuse detection/i.test(errorText(err))) throw err;
      ended.set(thingKey(thing), null);
    }
  }
  // For a worker still to start, two hours more count only when the wait went on after the claim, as in unstarted_since there.
  // So each wait is looked at, not only the one that lasts longest with them.
  const stands = claimOn(said, ended, named(n)), early = (wait) => stands.unstarted && wait.until <= stands.at;
  // `signs` begins with one for each of `waits`. What an earlier text said of the dropped PR still shows that the claim stood then.
  const signs = stands.signs.filter((_, i) => !(stands.waits[i]?.thing && !stands.waits[i].next && dropped.includes(thingKey(stands.waits[i].thing))))
    .map((sign) => (sign.wait && early(sign.wait) ? { ...sign, to: sign.wait.until } : sign));
  const { unknown, wait } = lastActive({ ...stands, signs }, [], now);
  // `unknown` starts once the claim's own two hours are over, and a hand-out is free before that.
  const unread = stands.unstarted && signs.some((sign) => sign.maybe && sign.wait && now <= sign.to);
  return { ...stands, waiting: unknown || unread || Boolean(wait && now <= wait.until + (early(wait) ? 0 : wait.grace)) };
}

// Whether its issue has a live claim, or another PR replaces it: neither shows on the PR.
export function takenElsewhere(pr, now, read = gql, claims = commitClaims, replacements = true, look = rest) {
  const repo = pr.repository.nameWithOwner;
  for (const n of issuesOf(pr)) {
    const claim = issueClaim(repo, n, pr.number, now, issueComments(repo, n, read, claims).filter(mayDecide), look);
    if (!claim || !claim.waiting && now - claim.at >= SIGN_MS) continue;
    // One whose worker still waits in line is nobody at work, and `gh ouro-pr claim` gives the issue to whoever can start (arimendelow/desk#891).
    if (!claim.unstarted || claim.waiting || now - claim.unstarted < UNSTARTED_MS) return `#${n} has a live claim`;
    // A worker that never claims shows only in a pull request of its own.
    const [owner, name] = repo.split("/");
    const own = (read(ISSUE_PRS, { owner, name, n }).repository?.issue?.timelineItems?.nodes ?? []).map((e) => e?.source)
      .find((s) => s?.state === "OPEN" && s.number !== pr.number && s.repository.nameWithOwner === repo && Date.parse(s.updatedAt) >= claim.unstarted && issuesOf(s).includes(n));
    if (own) return `#${own.number} is open for #${n} too`;
  }
  if (!replacements) return null;
  const by = (read(MENTIONS, { id: pr.id }).node?.timelineItems?.nodes ?? []).map((n) => n?.source)
    .find((s) => s?.number && s.state !== "CLOSED" && s.repository?.nameWithOwner === repo && saysItReplaces(s, repo, pr.number));
  return by ? `#${by.number} says it was replaced` : null;
}

function waitsForOpenPullRequest(pr, read = gql) {
  const dependency = dependencyRelease(pr);
  if (!dependency) return null;
  const { number } = dependency;
  const [owner, name] = pr.repository.nameWithOwner.split("/");
  const upstream = read(ISSUE_STATE, { owner, name, n: Number(number) }).repository?.issueOrPullRequest;
  if (upstream === null) return null;
  const state = upstream?.state;
  if (state === "OPEN") return `#${number} is still open`;
  if (state !== "CLOSED" && state !== "MERGED") throw new Error(`could not read the state of #${number}`);
  return null;
}

// A worker who takes this nearly always inherits the branch. Told that only its last pusher may rewrite it, nearly every box opened a new pull request:
// 32 in ourostack/ouroboros in the day to 1 January 2027 (ourostack/ouroboros#4394). The offer goes out because nobody is on it, and the claim keeps
// others off, so its holder may rebase it. The lease names the commit from when it was claimed: any other could be another agent's, since agents
// share an account. The repository's rules and the box's brief say the same. The first two boxes stopped where they differed (ourostack/ouroboros#5169
// and #5294). The branch is pushed by name, because HEAD in a stopped rebase would leave the pull request empty.
// On a REBASE queue a push on top doesn't help: the keeper only drops a PR there when its commits don't replay, and a later commit can't repair an earlier one (ourostack/ouroboros#5031).
function keepIt(pr, base, hasSettled) {
  const settled = hasSettled ? "If a comment here names a branch as already settled, and it was made from this pull request's newest commit, `git cherry-pick` only its last commit onto that base instead of rebasing. " : "";
  return `**How to settle it:** keep this pull request. Nobody is on it, so whoever holds its claim may rebase its branch. Claim it first, read which commit the branch is at (\`git ls-remote origin <branch>\`) and start from that one. Rebase on the latest ${base}, settle the conflict, finish the rebase, test it and, while it's out of the queue, run \`git push --force-with-lease=<branch>:<the commit it was at right after you claimed it> origin <branch>\`. Never name another unless all of its change is in what you push: it isn't yours, even under our shared account's name. An ordinary push doesn't help, because this queue replays each commit on ${base} by itself, even once GitHub calls this mergeable. ${settled}${REFUSED}\n\n` +
    `**Open one replacement only if** GitHub won't let you push to this branch at all, for another reason than the queue or a stale lease. Start a new branch from the latest ${base}, run \`git fetch origin pull/${pr.number}/head\` and \`git merge --squash FETCH_HEAD\`, settle the conflict, test it and commit once. Publish it with \`gh ouro-pr\`, and write \`Replaces #${pr.number}\` and the issues this one names in its description. Then close this one without a comment: GitHub shows the link by itself. If somebody still uses this one, leave it open and take its \`${BOX_LABEL}\` label off.`;
}

function mergeIt(pr, base, method) {
  const why = whyNotKeeper(pr, method);
  const settled = clashNotes(pr).length ? "If a comment here names a branch as already settled, its last commit shows how. " : "";
  return `**How to settle it:** merge ${base} into this branch and push normally, never with force. ${settled}${pr.autoMergeRequest ? "Auto-merge is on already, so it's queued once its checks pass." : failedAndConflicts(pr) ? "Then see to what failed, and queue it as described above." : why ? `After that, ${queueIt(pr, why)}.` : "The merge keeper turns auto-merge back on once you've pushed and the conflict is gone, unless the pull request is on hold."}`;
}

function offerText(pr, numbers, failed = false) {
  const base = `\`${pr.baseRefName ?? "main"}\``;
  if (pr.isInMergeQueue) return clashOffer(pr, numbers);
  if (failed) {
    return [
      "**A script settled this pull request's conflict, and it still isn't back in the merge queue: a required check failed, or the queue took it out. Nobody seems to be on it, so it's offered to a Dev Box.**",
      `**If you're on it,** run \`gh ouro-pr claim https://github.com/${pr.repository.nameWithOwner}/issues/${pr.number}\`, and no box takes it.`,
      `**If you're the one who takes it:** claim it, then read what failed. Compare the branch with the commit the script's comment names, which is how it was before: the script may have settled the conflict wrongly, so what failed needn't be this change's own fault. Keep this pull request, fix it on its branch and push, then run \`gh ouro-pr merge https://github.com/${pr.repository.nameWithOwner}/pull/${pr.number}\`.`,
    ].join("\n\n") + `\n\n${SETTLED_FAILED_MARKER}\n${OFFERED_MARKER}`;
  }
  return [
    pr.autoMergeRequest ? `**This conflicts with ${base}, so it can't get into the merge queue, even with auto-merge on. Nobody seems to be on it, so it's offered to a Dev Box.**`
      : failedAndConflicts(pr) ? `**This is out of the merge queue because its own tests failed there, as an earlier comment says, and now it conflicts with ${base} too. Nobody seems to be on it, so it's offered to a Dev Box. Whoever takes it also makes sure that what failed there passes now, and then runs \`gh ouro-pr merge https://github.com/${pr.repository.nameWithOwner}/pull/${pr.number}\`, because the keeper doesn't queue it again by itself.**`
      : cantReplay(pr, Date.now()) ? `**This is out of the merge queue, which can't replay one of its commits on ${base}, and nobody seems to be on it, so it's offered to a Dev Box. An earlier comment names the commit and says how to settle it.**`
      : `**This is out of the merge queue and conflicts with ${base}, and nobody seems to be on it, so it's offered to a Dev Box.**`,
    offerSteps(pr, clashNotes(pr).length > 0),
  ].join("\n\n");
}

// Everything in an offer after its first paragraph, which says how this one came to be offered.
function offerSteps(pr, hasSettled) {
  const base = `\`${pr.baseRefName ?? "main"}\``;
  const method = pr.mergeQueue?.configuration?.mergeMethod;
  return [
    `**If you're on it,** run \`gh ouro-pr claim https://github.com/${pr.repository.nameWithOwner}/issues/${pr.number}\`, and no box takes it.`,
    `**If you're the one who takes it:** check first that it's still needed: no newer pull request does the same, and ${base} doesn't already. Keep what this change does and what ${base} changed since.`,
    method === "REBASE" ? keepIt(pr, base, hasSettled) : mergeIt(pr, base, method),
  ].join("\n\n") + `\n\n${OFFERED_MARKER}`;
}

function clashOffer(pr, numbers) {
  return [
    "**Nobody seems to be on the conflict named above, so it's offered to a Dev Box while this waits in the merge queue.**",
    `**If you're on it,** run \`gh ouro-pr claim https://github.com/${pr.repository.nameWithOwner}/issues/${pr.number}\`, and no box takes it.`,
    `**If you're the one who takes it:** it's due now, whatever that comment says about when. Follow its steps, and bring in only ${numbered(numbers)}. ${numbers.length > 1 ? "If one of them has left the queue without merging, leave it out. If they all have" : "If it has left the queue without merging"}, bring in the others named above that are being built now, and stop if none is. Look first for a branch that is named here already. Use it if it was made from this pull request's newest commit and holds exactly those; otherwise make a new one. Until ${numbers.length > 1 ? "one of them" : "that one"} has merged, stop once the branch is pushed and named here, and hand this back as finished until then. Don't start a comment with \`Waiting on\`: that would put this pull request on hold. Whoever takes it after that finishes it as described above.`,
  ].join("\n\n") + `\n\n${OFFERED_MARKER}`;
}

// clashes: the queued PRs that conflict with one ahead, told: those that heard of it in this run, building: those GitHub is building now,
// clear: those that conflict with nothing ahead any more, due: see dueNow.
export function offerDropped(prs, { now = Date.now(), dryRun = false, log = console.log, repos = boxRepos(), clashes = new Map(), told = new Set(), building = new Set(), clear = new Set(), due = new Map() } = {}) {
  const offered = [];
  // Share reads, including failures, only within this tick; the next tick must see releases and closed prerequisites.
  const cached = (read) => {
    const answers = new Map();
    return (...args) => {
      const key = JSON.stringify(args);
      if (!answers.has(key)) {
        try {
          answers.set(key, { value: read(...args) });
        } catch (error) {
          answers.set(key, { error });
        }
      }
      const answer = answers.get(key);
      if (answer.error) throw answer.error;
      return answer.value;
    };
  };
  const read = cached(gql);
  const claims = cached(commitClaims);
  const look = cached(rest);
  let failed = 0;
  let spent = false;
  let stumbled = false;
  const ids = new Map();
  const labelId = (repo) => {
    if (!ids.has(repo)) {
      const [owner, name] = repo.split("/");
      ids.set(repo, gql(BOX_LABEL_ID, { owner, name }).repository?.label?.id);
    }
    return ids.get(repo);
  };
  const tryOn = (pr, act, { reads = false } = {}) => {
    if (spent) return;
    try {
      return act();
    } catch (err) {
      const msg = errorText(err).trim().split("\n")[0];
      if (QUOTA_OUT.test(msg)) {
        log(`::warning::GitHub's API rate limit is exhausted; no more is offered this tick, the next one tries again.`);
        spent = true;
      } else if (TRANSIENT.test(msg)) {
        // Each try has already waited out its retries, and the job has 8 minutes. One that can't be read mustn't keep those behind it out
        // every time, so only a second failed read ends the pass. A failed write does at once, because GitHub may be refusing our posts.
        log(`::warning title=infra::offering ${label(pr)}: ${msg}; the next tick tries again`);
        if (!reads || stumbled) spent = true;
        stumbled = true;
      } else {
        log(`failed on offering ${label(pr)}: ${msg}`);
        failed++;
      }
    }
  };
  // When the keeper put the label on that is there now. One somebody else put on is theirs to take off.
  const offeredAt = (pr) => {
    const last = (pr.labelled?.nodes ?? []).filter((e) => e?.label?.name === BOX_LABEL).at(-1);
    return last?.actor?.login === KEEPER ? Date.parse(last.createdAt) : NaN;
  };
  const offers = prs.filter((pr) => labelled(pr, [BOX_LABEL]) && offeredAt(pr));
  const blockers = new Map();
  const blockedBy = (pr) => {
    if (!blockers.has(pr)) {
      blockers.set(pr, "blocker status could not be confirmed");
      tryOn(pr, () => blockers.set(pr, takenElsewhere(pr, now, read, claims, false, look) ?? waitsForOpenPullRequest(pr, read) ?? null), { reads: true });
    }
    return blockers.get(pr);
  };
  // Those kept on the PR itself, for whether its worker has released it. One that can't be read counts as not released, and keeps no other PR from
  // its offer. Each failure has waited out its retries, so after two no more are read for this. takenHere still needs them before an offer.
  const kept = new Map();
  let unread = 0;
  const keptOn = (pr) => () => {
    if (!kept.has(pr)) {
      kept.set(pr, []);
      if (unread < 2) {
        try {
          kept.set(pr, claims(pr.repository.nameWithOwner, pr.number));
        } catch (err) {
          unread++;
          log(`couldn't read whether ${label(pr)} was released: ${errorText(err).trim().split("\n")[0]}`);
        }
      }
    }
    return kept.get(pr);
  };
  // Whether somebody claimed it since it was offered, or undefined when its claims can't be read: then the offer stays.
  const isClaimed = (pr) => {
    const since = (said) => said.some((c) => Date.parse(c.createdAt) > offeredAt(pr) && /<!-- ouro-claim: /.test(c.body) && !(SCRIPT_NOTE.test(c.body) && keeperSaid(pr, SETTLED_MARK).length));
    return since(comments(pr)) || tryOn(pr, () => since(claims(pr.repository.nameWithOwner, pr.number)));
  };
  // One offered since it failed its own tests keeps that offer while nobody has pushed: main moving away from it fixes no test.
  const stillFails = (pr) => {
    const out = failedItself(pr) && Date.parse(pr.lastMove.nodes[0].createdAt);
    return Boolean(out) && offeredAt(pr) > out && pushedAt(pr) < out;
  };
  // The offer has done its work once the PR is queued again, or somebody settled the conflict before any box claimed it. A worker who
  // claimed it may stop before the checks pass, and then the next one needs the label. The script's own claim is no
  // worker's: afterScript says how that one is doing.
  // While a queued PR waits behind one it conflicts with, the offer stands until GitHub builds it after all, or it conflicts with nothing ahead any more.
  // One the script settled keeps its offer until its checks have passed, and while they can't be read.
  const sinceScript = new Map();
  const afterScript = (pr) => {
    if (!sinceScript.has(pr.id)) sinceScript.set(pr.id, tryOn(pr, () => sinceSettled(pr, now), { reads: true }));
    return sinceScript.get(pr.id);
  };
  const isBroken = (pr) => afterScript(pr) === "failed";
  // Offered an hour after the last push or drop, like the others. One that still has the offer of its conflict is told what changed.
  const needsBox = (pr) => {
    const news = settledNews(pr);
    if (!news || now - Math.max(touchedAt(pr), droppedAt(pr) || 0) < QUIET_MS) return false;
    const stale = offeredAt(pr) && labelled(pr, [BOX_LABEL]) && !keeperSaid(pr, SETTLED_FAILED_MARKER).some((c) => Date.parse(c.createdAt) > Date.parse(keeperSaid(pr, SETTLED_MARK).at(-1)?.createdAt));
    return (stale ? !showsSomebody(pr, signsFrom(pr, now), now, keptOn(pr)) : isFree(pr, signsFrom(pr, now), news, now, keptOn(pr))) && isBroken(pr);
  };
  const settled = (pr) => pr.isInMergeQueue ? building.has(pr.id) || clear.has(pr.id) || !clashNotes(pr).length : (pr.mergeable === "MERGEABLE" && !cantReplay(pr, now) && !stillFails(pr) && isClaimed(pr) === false && [null, "fine"].includes(afterScript(pr)));
  const isOver = (pr) => settled(pr) || (pr.number % 6 === Math.floor(now / 600000) % 6 && Boolean(blockedBy(pr)));
  const over = offers.filter(isOver);
  for (const pr of over) {
    tryOn(pr, () => {
      if (!dryRun && !settled(pr)) gql(COMMENT, { id: pr.id, b: `Offer paused: ${blockedBy(pr)}.\n\n${PAUSED_MARKER}` });
      if (!dryRun) gql(UNLABEL, { id: pr.id, l: labelId(pr.repository.nameWithOwner) });
      log(`${dryRun ? "would end" : "ended"} the offer of ${label(pr)}: ${settled(pr) ? "its conflict is settled" : blockedBy(pr)}`);
    });
  }
  // A conflict with one ahead dates from when the PR was told of it.
  const toldAt = (pr) => told.has(pr.id) ? now : clashes.has(pr.id) ? Date.parse(clashNotes(pr).at(-1)?.createdAt) : NaN;
  // One whose auto-merge was turned on after the queue dropped it has waited since the drop.
  const since = (pr) => pr.isInMergeQueue ? toldAt(pr) : droppedAt(pr) || Date.parse(pr.lastMove?.nodes?.[0]?.createdAt);
  const lying = prs.filter((pr) => !building.has(pr.id) && !clear.has(pr.id) && repos.includes(pr.repository?.nameWithOwner) && (lies(pr, now, keptOn(pr)) || clashesNow(pr, toldAt(pr), due, now, keptOn(pr)) || needsBox(pr))).sort((a, b) => isUrgent(b) - isUrgent(a) || since(a) - since(b));
  for (const pr of lying) {
    if (spent) break;
    if (offered.length >= OFFER_AT_ONCE) {
      log(`${OFFER_AT_ONCE} PRs were offered; the next run goes on from there`);
      break;
    }
    const why = tryOn(pr, () => takenHere(pr, now, claims(pr.repository.nameWithOwner, pr.number)) ?? takenElsewhere(pr, now, read, claims, true, look) ?? waitsForOpenPullRequest(pr, read) ?? "", { reads: true });
    if (why) log(`didn't offer ${label(pr)}: ${why}`);
    if (why !== "") continue;
    tryOn(pr, () => {
      const id = labelId(pr.repository.nameWithOwner);
      if (!id) return log(`can't offer ${label(pr)}: its repository has no ${BOX_LABEL} label`);
      // The label first: a comment without it would say the PR is offered when it isn't, and stop the next try.
      if (!dryRun) {
        gql(LABEL, { id: pr.id, l: id });
        try {
          gql(COMMENT, { id: pr.id, b: offerText(pr, due.get(pr.id), isBroken(pr)) });
        } catch (err) {
          gql(UNLABEL, { id: pr.id, l: id });
          throw err;
        }
      }
      offered.push(pr);
      log(`${dryRun ? "would offer" : "offered"} ${label(pr)} to a Dev Box: ${pr.isInMergeQueue ? "queued behind one it conflicts with" : isBroken(pr) ? "a script settled it, and it failed after that" : pr.autoMergeRequest ? "auto-merge is on, but it conflicts" : `out of the queue since ${new Date(since(pr)).toISOString()}`}, and nobody is on it`);
    });
  }
  for (const pr of prs) {
    if (!repos.includes(pr.repository?.nameWithOwner) || labelled(pr, [BOX_LABEL]) || lying.includes(pr) || !(isOutWithConflict(pr, now) || failedAndConflicts(pr))) continue;
    log(`didn't look at ${label(pr)}: ${whyPassedOver(pr, now, keptOn(pr))}`);
  }
  if (lying.length) log(`${lying.length} PR(s) conflict and had no offer; ${offered.length} got one now, beside ${offers.length - over.length} offered before.`);
  return { offered: offered.length, failed };
}

// ---- Notes posted before the rule for a conflict last changed still give the old one, and a worker reads them all (ourostack/ouroboros#4394). ----

const REWRITE = `mutation($id:ID!,$b:String!){updateIssueComment(input:{id:$id,body:$b}){clientMutationId}}`;
const OFFERED_IN_QUEUE = "**Nobody seems to be on the conflict named above";
const DROPPED = /^(Taken out of the merge queue: it conflicts with `([^`\n]+)`\. )(?:If you pushed this branch's last commit[^\n]*? After a push here, |Rebase (?:onto|or merge) `[^`\n]+` and resolve the conflict; )/;

// The note as the keeper would word it now. What was true only for this one comes from the note: which ones it conflicts with, how it came
// to be offered, and how it gets back in. Only where the queue rebases: elsewhere a note has no rule about who keeps the number.
export function asWordedNow(pr, said, createdAt) {
  const body = said.replace(/\r/g, "");
  if (pr.mergeQueue?.configuration?.mergeMethod !== "REBASE") return body;
  const clash = CLASHES.exec(body)?.[1].split(",").map(Number);
  if (clash) return clashText(pr, clash, body.includes("This one is urgent"));
  if (body.includes(SETTLED_FAILED_MARKER)) return body;
  if (body.includes(OFFERED_MARKER)) {
    if (!body.startsWith(OFFERED_IN_QUEUE)) return `${body.split("\n\n")[0]}\n\n${offerSteps(pr, body.includes("as already settled"))}`;
    // The first ones didn't say which to bring in: all that the note of the conflict above them names.
    const named = /bring in only ((?:#\d+(?:, | and )?)+)/.exec(body)?.[1] ?? keeperSaid(pr, "<!-- ourostack:rearm-merges:clash:").filter((c) => c.createdAt <= createdAt).map((c) => CLASHES.exec(c.body)?.[1]).at(-1);
    const numbers = (named?.match(/\d+/g) ?? []).map(Number);
    return numbers.length ? clashOffer(pr, numbers) : body;
  }
  return body.replace(DROPPED, (_, start, base) => `${start}${afterDrop(pr, base, pr.repository.nameWithOwner)}`);
}

// As many as are told of a conflict in one run, for the same reason.
const REWRITE_AT_ONCE = TELL_AT_ONCE;

// Edits the keeper's own notes whose wording has changed since. An edit keeps a note's date and markers, which is what the keeper and the
// boxes read, so it's no new offer. Offers come first, since a box may read one at any minute. One with a claim younger than a claim
// counts for waits: its worker has read the old words, and two versions in one job would only confuse it. A claim on its issue isn't looked
// up: that's mostly its writer, who loses nothing by reading the newer words.
export function rewordNotes(prs, { now = Date.now(), dryRun = false, log = console.log } = {}) {
  const same = (text) => text.replace(/\r/g, "").trim();
  const old = prs.map((pr) => ({ pr, notes: keeperSaid(pr, "").map((c) => ({ ...c, text: asWordedNow(pr, c.body, c.createdAt) })).filter((c) => same(c.text) !== same(c.body)).reverse() }))
    .filter(({ notes }) => notes.length).sort((a, b) => labelled(b.pr, [BOX_LABEL]) - labelled(a.pr, [BOX_LABEL]));
  const left = () => old.reduce((n, { notes }) => n + notes.length, 0);
  let reworded = 0;
  let failed = 0;
  let stumbled = false;
  for (const { pr, notes } of old) {
    let writing = false;
    try {
      const claim = claimOn(inOrder([...comments(pr), ...commitClaims(pr.repository.nameWithOwner, pr.number)]));
      if (claim && now - claim.at < SIGN_MS) {
        log(`didn't reword the notes on ${label(pr)}: somebody is on it`);
        continue;
      }
      while (notes.length && reworded < REWRITE_AT_ONCE) {
        writing = true;
        if (!dryRun) gql(REWRITE, { id: notes[0].id, b: notes[0].text });
        notes.shift();
        reworded++;
      }
    } catch (err) {
      const msg = errorText(err).trim().split("\n")[0];
      if (QUOTA_OUT.test(msg) || TRANSIENT.test(msg)) {
        log(`::warning title=infra::rewording the notes on ${label(pr)}: ${msg}; the next tick tries again`);
        // As with offers: one that can't be read mustn't keep those behind it out every time.
        if (writing || stumbled || QUOTA_OUT.test(msg)) break;
        stumbled = true;
        continue;
      }
      log(`failed on rewording the notes on ${label(pr)}: ${msg}`);
      failed++;
    }
    if (reworded >= REWRITE_AT_ONCE) break;
  }
  if (old.length) log(`${dryRun ? "would reword" : "reworded"} ${reworded} note(s) whose wording has changed; ${left()} left for later runs.`);
  return { reworded, failed };
}

export function main(work = run, log = console.log) {
  try {
    work();
  } catch (err) {
    const text = errorText(err);
    if (QUOTA_OUT.test(text)) return log("::warning::GitHub's API rate limit is exhausted; nothing was re-armed this tick, the next one tries again.");
    if (!TRANSIENT.test(text)) throw err;
    const id = /\b([0-9A-F]{4}:[0-9A-F:]{6,})\b/.exec(text)?.[1] ?? "unknown";
    log(`::warning title=infra::GitHub transient failure persisted after retries: ${text.trim().split("\n")[0].slice(0, 200)} (GitHub request id ${id}); the next tick tries again`);
  }
}

// For one GitHub couldn't build, processQueue has looked too, and may know of a conflict that the look at the whole queue leaves out.
// The numbers stay in the order of the queue, because that's the order to bring them in.
export function bothLooks(whole, unbuilt, entries) {
  const clashes = new Map(whole.clashes);
  for (const [id, numbers] of unbuilt) {
    const { repo } = entries.find((e) => e.pullRequest?.id === id);
    const all = [...numbers, ...(clashes.get(id) ?? [])];
    clashes.set(id, entries.filter((e) => e.repo === repo && all.includes(e.pullRequest?.number)).map((e) => e.pullRequest.number));
  }
  return { clashes, clear: new Set([...whole.clear].filter((id) => !clashes.has(id))) };
}

function printSkipped(skipped) {
  if (!skipped?.length) return;
  console.log(`\nSkipped ${skipped.length} PR(s) the token may not update:`);
  for (const pr of skipped) console.log(`  - ${pr}`);
}

function run() {
  const args = new Set(process.argv.slice(2));
  const opts = { dryRun: args.has("--dry-run") };
  // One queue's trouble doesn't stop the rest of the pass.
  try {
    removeOwnFailures(gql, opts);
  } catch (err) {
    const msg = errorText(err).trim().split("\n")[0];
    if (TRANSIENT.test(msg) || QUOTA_OUT.test(msg)) console.log(`::warning title=infra::own tests: ${msg}; the next tick tries again`);
    else {
      console.log(`failed on the own-tests pass: ${msg}`);
      process.exitCode = 1;
    }
  }
  const entries = queueEntries();
  let whole = { clashes: new Map(), clear: new Set(), onBase: new Set(), fits: new Set() };
  try {
    whole = queueClashes(entries, { first: (e) => isUrgent(e.pullRequest), leaves: (e) => isOnItsWayOut(e) });
  } catch (err) {
    console.log(`::warning::couldn't test the queues for conflicts: ${errorText(err).trim().split("\n")[0]}; the next tick tries again`);
  }
  const queued = processQueue(entries, { ...opts, onBase: whole.onBase, fits: whole.fits });
  const { clashes, clear } = bothLooks(whole, queued.clashes, entries);
  if (queued.failed > 0) process.exitCode = 1;
  // Orphaned merge-group runs are cancelled by each repository with its own token (tools/orphan-runs).
  printSkipped(queued.skipped);
  console.log(`${queued.dequeued} stuck merge-queue entr${queued.dequeued === 1 ? "y" : "ies"} dequeued.`);
  const prs = openPrs();
  const putBack = new Set(); // `prs` was read before, so it can't show this
  const { acted, failed, unmergeable, skipped } = processPrs(prs, args, { ...opts, putBack });
  if (failed > 0) process.exitCode = 1;
  console.log(`${prs.length} open PRs checked, ${acted} needed action.`);
  printSkipped(skipped);
  const due = dueNow(prs, entries, clashes);
  const said = sayClashes(prs, clashes, { ...opts, due });
  if (said.failed + offerDropped(prs.filter((pr) => !putBack.has(pr.id)), { ...opts, told: said.told, clashes, building: queued.building, clear, due }).failed > 0) process.exitCode = 1;
  if (rewordNotes(prs, opts).failed > 0) process.exitCode = 1;
  if (unmergeable.length > 0) {
    console.log(`\nSkipped ${unmergeable.length} unmergeable PR(s):`);
    for (const pr of unmergeable) {
      console.log(`  - ${pr}`);
    }
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) main();
