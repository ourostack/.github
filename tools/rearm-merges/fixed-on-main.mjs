#!/usr/bin/env node
// A pull request that failed on something main has since fixed stays red until somebody merges main into it: its own change is
// fine and auto-merge is on, but nothing starts new checks, and running the old job again tests the old merge (#1261). This merges
// main in when every required check that failed has since passed on a main the pull request wasn't tested with.
//
// A pass on a newer main doesn't prove the fault is fixed: a test that fails by chance passes there too, and so does one that this
// pull request breaks. So a failed check gets one new run at first. If it fails again there, and main itself hasn't failed it since the
// main it was tested with, there are no more, also after a push, and a comment on each commit that fails asks somebody to read it: a run
// hides the failure behind checks that are still going, so nobody comes. One that's also red over something main did fail still gets its
// run. Of the runs from 31 December 2026 to 2 January 2027 for a check main hadn't failed, 32 of the 87 first ones passed, and 7 of the
// 64 that came after one had failed (#1461).
//
// Where main did fail it, or doesn't run it, the next run comes after 3 hours, then 12, then 48 and so on, counted again from the start
// once it passes or the author pushes. When main fails the check and is fixed again after the last run, the next doesn't wait.
//
// A failed test that the pull request adds and main's passing job doesn't have can't be fixed by main. Its check gets no run, because
// an unreliable test could pass by luck and then fail on main (#1321), and its owner is told which test it is. That's known only when
// both jobs' logs name their tests (named-tests.mjs).
//
// The comment that explains a run is written before main is merged in, and names the commit it's merged into. So a run that stops
// halfway is neither lost nor counted twice, and the merge keeper can tell this run from a pull request's turn.
//
//   node tools/rearm-merges/fixed-on-main.mjs             # update what needs it
//   node tools/rearm-merges/fixed-on-main.mjs --dry-run   # only say what it would do
//
// REARM_ORG names the organization. Needs GH_TOKEN with write access to its repositories' contents and pull requests, and READ_TOKEN
// to read job logs, which the app may not.

import { pathToFileURL } from "node:url";
import { standingWaits } from "../pr-clock/pr-clock.mjs";
import { namedTests, notOnMain } from "./named-tests.mjs";
import { comparePath, hasNewVersion, isWorkflow, versionsQuery } from "./new-workflow.mjs";
import { jobLog, plain, pullDiff } from "./own-tests.mjs";
import {
  ALREADY_CURRENT, HEAD_MOVED, HOLD_LABEL, NO_WORKFLOW_SCOPE, ORG, QUOTA_OUT, TRANSIENT,
  errorText, failedRuns, gql, isUnfinished, isUpdate, isUrgent, label, main, passedRuns, rest, unfinishedRuns, withRequiredContexts,
} from "./rearm-merges.mjs";
import { RETRIERS, isExtraRun, isOurMerge, isRetryCommit, retryMarker, retryNote, retryNotes } from "./retry-note.mjs";

const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;
// Its author often pushes a fix soon after a real failure, and that push starts new checks anyway.
export const GRACE_MS = 30 * MINUTE;
// How many of one repository's pull requests may have such a run going at once. Mac runners are short.
export const AT_ONCE = 3;
// A check that hasn't ended by then never will.
const STUCK_MS = 6 * HOUR;
// How long after a commit lands main's own checks may take to show up on it.
const MAIN_STARTS_MS = HOUR;
const NEW_RUN_STARTS_MS = 15 * MINUTE;
export const waitAfter = (tries) => (tries ? 3 * HOUR * 4 ** (tries - 1) : 0);

const COMMIT = "oid author{name} parents(first:1){totalCount nodes{oid}}";
const LIST = `query($q:String!,$after:String){search(query:$q,type:ISSUE,first:100,after:$after){
  pageInfo{hasNextPage endCursor}
  nodes{... on PullRequest{id number isInMergeQueue isCrossRepository mergeable author{login} body autoMergeRequest{enabledAt} repository{nameWithOwner}
    commits(last:1){nodes{commit{author{name} parents{totalCount} statusCheckRollup{state}}}}}}}}`;

const DETAIL = `query($id:ID!){node(id:$id){... on PullRequest{id number url state createdAt isDraft isInMergeQueue isCrossRepository mergeable baseRefName headRefOid
  author{login} body repository{nameWithOwner} mergeQueue{configuration{mergeMethod}} autoMergeRequest{enabledBy{login}} labels(first:20){nodes{name}}
  closingIssuesReferences(first:5){nodes{title labels(first:20){nodes{name}}}}
  files(first:100){totalCount nodes{path changeType}}
  comments(last:100){totalCount nodes{id body authorAssociation author{login} url createdAt}}
  branch:commits(last:50){nodes{commit{${COMMIT}}}}
  commits(last:1){nodes{commit{committedDate ${COMMIT} statusCheckRollup{state}}}}}}}`;

// Some repositories run a required check on main's commits (or on the merge queue's, which become them), others only on pull requests.
const SUITES = `checkSuites(first:20){nodes{createdAt checkRuns(first:1,filterBy:{checkName:$check,checkType:LATEST}){nodes{conclusion startedAt detailsUrl}}}} status{context(name:$check){state createdAt}}`;
// Ten commits a page: GitHub refuses a larger question in a repository with many checks.
const PAGES = 20;
// The workflow stops this job after 9 minutes, and one question can take all those pages. So every pull request first gets a quick
// look, those that are ready are updated, and only then come the long looks, starting with another pull request each time.
const QUICK_PAGES = 2;
const QUICK_LOOKS_MS = 4 * MINUTE;
const ALL_LOOKS_MS = 6.5 * MINUTE;
const history = (of) => `query($owner:String!,$name:String!,$ref:String!,$check:String!,$after:String){repository(owner:$owner,name:$name){ref(qualifiedName:$ref){target{... on Commit{
  history(first:10,after:$after){pageInfo{hasNextPage endCursor} nodes{oid ${of}}}}}}}}`;
const ON_BASE = history(`committedDate parents(first:1){nodes{oid}} ${SUITES} associatedPullRequests(first:1){nodes{mergedAt}}`);
const ON_MERGED = history(`associatedPullRequests(first:1){nodes{commits(last:1){nodes{commit{${SUITES}}}}}}`);
const ON_COMMIT = `query($owner:String!,$name:String!,$oid:GitObjectID!,$check:String!){repository(owner:$owner,name:$name){object(oid:$oid){... on Commit{${SUITES}}}}}`;

const UPDATE = `mutation($id:ID!,$head:GitObjectID!){updatePullRequestBranch(input:{pullRequestId:$id,expectedHeadOid:$head}){clientMutationId}}`;
const ADD = `mutation($id:ID!,$b:String!){addComment(input:{subjectId:$id,body:$b}){commentEdge{node{id}}}}`;
const EDIT = `mutation($id:ID!,$b:String!){updateIssueComment(input:{id:$id,body:$b}){clientMutationId}}`;
const DELETE = `mutation($id:ID!){deleteIssueComment(input:{id:$id}){clientMutationId}}`;
const NEWEST = `query($id:ID!){node(id:$id){... on PullRequest{commits(last:5){nodes{commit{${COMMIT}}}}}}}`;

// Ouro Current merges its own updates, so they have auto-merge off until their checks pass.
const mergesItself = (pr) => Boolean(pr.autoMergeRequest) || isUpdate(pr);

export function candidates() {
  const all = [];
  for (let after = ""; ;) {
    const page = gql(LIST, { q: `org:${ORG} is:pr is:open draft:false archived:false`, ...(after ? { after } : {}) }).search;
    all.push(...page.nodes.filter((pr) => pr?.number && pr.repository));
    if (!page.pageInfo.hasNextPage) break;
    after = page.pageInfo.endCursor;
  }
  const head = (pr) => pr.commits?.nodes?.[0]?.commit;
  return {
    open: all.length,
    red: all.filter((pr) => mergesItself(pr) && !pr.isInMergeQueue && !pr.isCrossRepository && pr.mergeable !== "CONFLICTING" && ["FAILURE", "ERROR"].includes(head(pr)?.statusCheckRollup?.state)),
    updated: all.filter((pr) => isOurMerge(head(pr)) && head(pr).statusCheckRollup?.state !== "SUCCESS"),
  };
}

// What a commit says about a check: whether it ran at all, and its newest finished run. A skipped one says nothing.
function verdict(commit) {
  const runs = (commit?.checkSuites?.nodes ?? []).flatMap((suite) => (suite?.checkRuns?.nodes ?? [])
    .map((run) => ({ said: run.conclusion, startedAt: Date.parse(run.startedAt), testedAt: Date.parse(suite.createdAt), url: run.detailsUrl })));
  const status = commit?.status?.context;
  if (status) runs.push({ said: status.state, startedAt: Date.parse(status.createdAt), testedAt: Date.parse(status.createdAt) });
  const ended = runs.filter(({ said }) => said && !["SKIPPED", "NEUTRAL", "STALE", "CANCELLED", "PENDING", "EXPECTED"].includes(said)).sort((a, b) => b.startedAt - a.startedAt)[0];
  return { going: runs.some(({ said }) => !said || ["PENDING", "EXPECTED"].includes(said)), passed: ended?.said === "SUCCESS", failed: Boolean(ended) && ended.said !== "SUCCESS", testedAt: ended?.testedAt, url: ended?.url };
}

const landedAt = (commit) => Date.parse(commit.associatedPullRequests?.nodes?.[0]?.mergedAt ?? commit.committedDate);

// The commits main itself went through. A merge commit brings a pull request's own commits into the history too.
function ownLine(commits) {
  const byOid = new Map(commits.map((commit) => [commit.oid, commit]));
  const line = [];
  for (let commit = commits[0]; commit; commit = byOid.get(commit.parents.nodes[0]?.oid)) line.push(commit);
  return line;
}

class NeedsLongerLook extends Error {}

// Whether each of these is true, as far as it takes to know if any is. Throws only if that hangs on one that needs a longer look.
function find(names, isTrue) {
  let longer = null;
  for (const name of names) {
    try {
      if (isTrue(name)) return name;
    } catch (err) {
      if (!(err instanceof NeedsLongerLook)) throw err;
      longer = err;
    }
  }
  if (longer) throw longer;
  return null;
}

// Says when a check began to pass on main. `look` holds how far back it may read now, and until when.
function mainReader(now, look) {
  const known = new Map();
  const reader = (repo, base, check) => {
    const key = `${repo} ${base} ${check}`;
    if (!known.has(key)) known.set(key, { pages: [], merged: new Map() });
    const { pages, merged } = known.get(key);
    let unread = false;
    const [owner, name] = repo.split("/");
    const ask = (query, after) => {
      if (look.clock() > look.until) throw new NeedsLongerLook();
      return gql(query, { owner, name, ref: `refs/heads/${base}`, check, ...(after ? { after } : {}) }).repository?.ref?.target?.history;
    };
    const more = () => {
      const last = pages.at(-1)?.pageInfo;
      if (pages.length >= PAGES || last?.hasNextPage === false) return false;
      if (pages.length >= look.pages) throw new NeedsLongerLook();
      const page = ask(ON_BASE, last?.endCursor);
      unread = !page;
      if (unread) return false;
      pages.push({ ...page, after: last?.endCursor });
      return true;
    };
    // Main's commits, newest first, and what main's own run said on each: as many as it takes for `enough` to be true of one.
    const readTo = (enough) => {
      for (;;) {
        const line = ownLine(pages.flatMap(({ nodes }) => nodes)).map((commit) => ({ oid: commit.oid, landed: landedAt(commit), ...verdict(commit) }));
        const end = line.findIndex(enough);
        if (end >= 0 || !more()) return { line, end, unread };
      }
    };
    // When main broke: the oldest of its failures since it last passed.
    const brokeAt = (from) => {
      const { line, end } = readTo((it, i) => i > from && it.passed);
      return line.slice(from, end < 0 ? undefined : end).filter((it) => it.failed).at(-1).landed;
    };
    // The run that passed, or null. Where main ran nothing, it's what the commit's pull request said before it merged. After main
    // broke, a pass counts only if it was tested with a main that was broken. Main's own run gets an hour to start, if main runs this
    // check at all.
    const passedBefore = (it, mainRuns, broke) => {
      if (it.passed || it.going || (mainRuns && now - it.landed < MAIN_STARTS_MS)) return it.passed ? it : null;
      if (!merged.has(it.oid)) {
        const page = pages.find(({ nodes }) => nodes.some(({ oid }) => oid === it.oid));
        for (const { oid } of page.nodes) merged.set(oid, undefined);
        const asked = ask(ON_MERGED, page.after)?.nodes ?? [];
        for (const commit of asked) merged.set(commit.oid, commit.associatedPullRequests?.nodes?.[0]?.commits?.nodes?.[0]?.commit);
      }
      const own = verdict(merged.get(it.oid));
      return own.passed && !(own.testedAt < broke) ? own : null;
    };
    return { readTo, brokeAt, passedBefore };
  };
  return {
    // The run in which the check passes now on a main that is newer than this, or null.
    passesSince(repo, base, check, time) {
      const { readTo, brokeAt, passedBefore } = reader(repo, base, check);
      const { line, end } = readTo((it) => it.passed || it.failed);
      const newer = line.slice(0, end < 0 ? undefined : end + 1).filter((it) => it.landed > time && !it.failed);
      if (!newer.length) return null;
      const broke = line[end]?.failed ? brokeAt(end) : NaN;
      for (const it of newer) {
        const passed = passedBefore(it, end >= 0 || line.some(({ going }) => going), broke);
        if (passed) return passed;
      }
      return null;
    },
    // Whether main itself failed the check on a commit newer than this, or was failing it then. Null when main doesn't run it or
    // couldn't be read.
    failedSince(repo, base, check, time) {
      const { line, end, unread } = reader(repo, base, check).readTo((it) => it.failed || (it.passed && it.landed < time));
      if (end >= 0) return line[end].failed;
      return !unread && line.some((it) => it.passed) ? false : null;
    },
    // Whether main itself failed the check, and a fix came after this.
    fixedSince(repo, base, check, time) {
      const { readTo, brokeAt, passedBefore } = reader(repo, base, check);
      const { line, end } = readTo((it) => it.failed || (it.passed && it.landed < time));
      if (!line[end]?.failed) return false;
      const broke = brokeAt(end);
      const first = line.slice(0, end).findLast((it) => passedBefore(it, true, broke));
      return Boolean(first) && first.landed > time;
    },
  };
}

const branch = (pr) => (pr.branch?.nodes ?? []).map((n) => n.commit);
// The newest commit that isn't one of our own merges of main: what its author last pushed.
const authorsCommit = (pr) => (branch(pr).filter((commit) => !isOurMerge(commit)).at(-1) ?? branch(pr)[0])?.oid;

function passedOn(pr, oid, check) {
  const [owner, name] = pr.repository.nameWithOwner.split("/");
  return verdict(gql(ON_COMMIT, { owner, name, oid, check }).repository?.object).passed;
}

// How many new runs each check has had since it last passed, and when the last one began (null if the next needn't wait for it).
export function triesSoFar(pr) {
  const note = lastNote(pr);
  if (!note.commit) return { tries: {}, at: null };
  const commits = branch(pr);
  const first = commits.findIndex((commit) => isRetryCommit(commit, note));
  if (first < 0 && note.outcome === "updated") return { tries: note.before, at: null };
  // A later merge of main starts every check again, so ask the commits before it whether the check passed there.
  const earlier = first < 0 ? [] : commits.slice(first, -1);
  const passed = passedRuns(pr);
  const tries = Object.fromEntries(Object.entries(note.tries).filter(([name]) => !passed.includes(name) && !earlier.some(({ oid }) => passedOn(pr, oid, name))));
  return { tries, at: note.outcome === "failed" || (note.outcome === "refused" && !note.github) ? null : note.at };
}

// Our last run that's still on the branch: where its commit is, and what it was for. None after a rebase. A later try that GitHub refused
// has a note of its own.
function lastRun(pr) {
  const commits = branch(pr);
  return retryNotes(pr).map((note) => ({ note, first: commits.findIndex((commit) => isRetryCommit(commit, note)) })).filter(({ first }) => first >= 0).at(-1);
}
// Which of these it was for and haven't passed since, in that run or after a later push.
function failedAgain(pr, names, { note, first }) {
  const since = branch(pr).slice(first, -1);
  return names.filter((name) => note.tries[name] > 0 && !since.some(({ oid }) => passedOn(pr, oid, name)));
}

const READ_IT = "<!-- ourostack:fixed-on-main-read-it";
// Once for each commit that failed.
const wasAsked = (pr) => (pr.comments?.nodes ?? []).some((c) => RETRIERS.includes(c.author?.login) && c.body?.includes(`${READ_IT} ${pr.headRefOid} -->`));

function askToRead(pr, { dryRun, log }) {
  const checks = failedRuns(pr).filter(({ name }) => pr.again.includes(name)).map(({ name, url }) => (url ? `[\`${name}\`](${url})` : `\`${name}\``)).join(", ");
  if (dryRun) return log(`would ask somebody to read ${label(pr)}: ${checks}`);
  const base = `\`${pr.baseRefName}\``;
  gql(ADD, { id: pr.id, b: `**This failed again after a new run with a newer ${base}, so the cause is probably in this change:** ${checks}.\n\n${base} itself hasn't failed any of that since the one this was tested with, so merging it in again wouldn't help. Somebody has to read the failure and push a fix. If it looks like chance, run only the job that failed again.\n\n${READ_IT} ${pr.headRefOid} -->` });
  log(`asked somebody to read ${label(pr)}`);
}

// Every workflow file it changes, moved ones by both names.
function changedWorkflows(pr) {
  const listed = pr.files?.nodes ?? [];
  if (!(pr.files?.totalCount > 100) && !listed.some((f) => isWorkflow(f.path) || f.changeType === "RENAMED")) return [];
  const files = [];
  for (let page = 1; ; page++) {
    const more = rest(`repos/${pr.repository.nameWithOwner}/pulls/${pr.number}/files?per_page=100&page=${page}`);
    files.push(...more);
    if (more.length < 100) break;
  }
  return [...new Set(files.flatMap((f) => [f.filename, f.previous_filename]).filter(isWorkflow))];
}

// Why this app can't merge main in, or shouldn't, as its owner is told. Null when it can.
function obstacle(pr) {
  const paths = changedWorkflows(pr);
  if (!paths.length) return null;
  if (pr.mergeQueue && RETRIERS.includes(pr.autoMergeRequest?.enabledBy?.login)) {
    return "This changes a workflow file, and the merge keeper turned its auto-merge on. With a merge of the base in it too, GitHub wouldn't let the keeper put it in the queue.";
  }
  const repo = pr.repository.nameWithOwner;
  const { base_commit: base, merge_base_commit: start } = rest(comparePath(repo, pr.baseRefName, pr.headRefOid));
  return hasNewVersion(gql(versionsQuery(repo, { base: base.sha, start: start.sha, head: pr.headRefOid }, paths), {}).repository, paths) ? NOT_ALLOWED : null;
}
const NOT_ALLOWED = "It and its base have both changed the same workflow file, and GitHub doesn't let the merge keeper write those.";

// Why nothing may update this one, whatever its checks say, or null.
function offLimits(pr) {
  if (pr.state !== "OPEN" || pr.isDraft || !mergesItself(pr) || pr.isInMergeQueue || pr.isCrossRepository) return "it isn't waiting to merge";
  if (pr.mergeable === "CONFLICTING") return "it has a conflict";
  if (standingWaits(pr).length || (pr.labels?.nodes ?? []).some((l) => HOLD_LABEL.test(l?.name))) return "it's on hold";
  if (pr.comments?.totalCount > 100) return "it has more than 100 comments, and one of them may put it on hold";
  return null;
}

const BROUGHT = "<!-- ourostack:fixed-on-main-own-test -->";
const MOST_TESTS = 20;
// Each failed job is read and told once: running it again makes another job.
const wasTold = (pr, { url }) => (pr.comments?.nodes ?? []).some((c) => RETRIERS.includes(c.author?.login) && c.body?.includes(BROUGHT) && c.body.includes(`](${url})`));

function tellBrought(pr, { dryRun, log }) {
  const base = `\`${pr.baseRefName}\``;
  const more = pr.brought.length - MOST_TESTS;
  const tests = pr.brought.slice(0, MOST_TESTS).map(({ name, url, test }) => `- \`${plain(test)}\`, in [\`${name}\`](${url})`).join("\n") + (more > 0 ? `\n- and ${more} more` : "");
  if (dryRun) return log(`would tell the owner of ${label(pr)}:\n${tests}`);
  gql(ADD, { id: pr.id, b: `**This failed a test that it adds itself, so the merge keeper leaves it red:**\n\n${tests}\n\nThe same check passes on ${base}, which doesn't have that test, so merging ${base} in wouldn't fix it, and another run could only pass by luck. Fix the test, or what it tests, and push.\n\n${BROUGHT}` });
}

// Why this one gets no new run now, or null. Leaves what it found out on the pull request.
export function whyNot(pr, main, now, { testsIn, readDiff, log }) {
  if (offLimits(pr)) return offLimits(pr);
  if (pr.mergeable !== "MERGEABLE") return "GitHub doesn't say yet whether it has a conflict";
  const failed = failedRuns(pr);
  if (!failed.length) return "no required check failed";
  const pushed = Date.parse(pr.commits.nodes[0].commit.committedDate);
  const going = unfinishedRuns(pr).filter(({ startedAt }) => now - (startedAt || pushed) < STUCK_MS);
  if (going.length) return `${going.map(({ name }) => name).join(", ")} hasn't ended yet`;
  if (now - Math.max(...failed.map(({ endedAt }) => endedAt)) < GRACE_MS) return "it failed less than half an hour ago, and its author may be on it";
  const where = [pr.repository.nameWithOwner, pr.baseRefName];
  const names = failed.map(({ name }) => name);
  const testedAt = Object.fromEntries(failed.map((it) => [it.name, it.testedAt]));
  const passed = {};
  const unfixed = find(names, (name) => !(passed[name] = main.passesSince(...where, name, testedAt[name])));
  if (unfixed) return `${unfixed} hasn't passed on a newer ${pr.baseRefName}`;
  pr.soFar ??= triesSoFar(pr);
  let diff;
  const reading = { testsIn, readDiff: () => (diff ??= readDiff(pr)), log };
  const broughtTests = () => failed.flatMap((it) => notOnMain(it.url, passed[it.name].url, reading).map((test) => ({ ...it, test })));
  const ownTest = "it failed a test of its own, and its owner was told";
  const ran = lastRun(pr);
  // A status, which has no page here, doesn't say when its run started: that was after this commit was made.
  const testedFrom = Object.fromEntries(failed.map((it) => [it.name, it.url ? it.testedAt : Math.min(it.testedAt, pushed)]));
  if (ran && !find(names, (name) => main.failedSince(...where, name, testedFrom[name]) !== false)) {
    const red = "it failed again in a new run, and not because of main, so somebody has to read it";
    if (wasAsked(pr)) return red;
    if (failed.some((it) => wasTold(pr, it))) return ownTest;
    pr.again = failedAgain(pr, names, ran);
    if (pr.again.length) {
      pr.brought = broughtTests();
      pr.unread = !pr.brought.length;
      return red;
    }
  }
  const { tries, at } = pr.soFar;
  const most = Math.max(...names.map((name) => tries[name] ?? 0));
  const next = at + waitAfter(most);
  if (at && most && now < next && !find(names.filter((name) => tries[name]), (name) => main.fixedSince(...where, name, at))) return `it failed again after ${most} new run(s), so the next one is due at ${new Date(next).toISOString().slice(0, 16)}Z`;
  if (failed.some((it) => wasTold(pr, it))) return ownTest;
  const { told } = lastNote(pr);
  pr.told = told && names.every((name) => told.checks.includes(name)) && !find(names, (name) => main.fixedSince(...where, name, told.at)) ? told : undefined;
  pr.obstacle = obstacle(pr);
  if (pr.obstacle && pr.told) return "this app can't update it, and its owner was told";
  pr.brought = broughtTests();
  return pr.brought.length ? `it failed a test that it adds itself: ${plain(pr.brought[0].test)}` : null;
}

// Our note, while it's about what the author last pushed.
const lastNote = (pr) => { const note = retryNote(pr); return note?.commit === authorsCommit(pr) ? note : {}; };

function noteText(pr, note, why) {
  const base = `\`${pr.baseRefName}\``;
  const checks = note.checks.map((name) => `\`${name}\``).join(", ");
  const most = Math.max(...note.checks.map((name) => note.tries[name] ?? 0));
  const said = {
    refused: `**This failed ${checks}, which now passes on ${base}. Merge ${base} into it to run its checks again**, and once that's pushed, run \`gh ouro-pr merge ${pr.url}\`. ${why}`,
    failed: `**This failed ${checks}, which now passes on ${base}, but the merge keeper couldn't merge ${base} in.** It tries again every ten minutes. Merge it in yourself if you don't want to wait. GitHub said: \`${why}\``,
    updated: `**This failed ${checks}, which now passes on ${base}, so the merge keeper merges ${base} in to run its checks again.** Pull before you push here.\n\nIf it still fails, the cause is probably in this change, so read the failure. Another run comes only once ${base} fails the check itself and is fixed again, or, if ${base} doesn't run that check, ${waitAfter(most) / HOUR} hours after this one, as long as it's still red and nobody has pushed.`,
  }[note.outcome];
  return `${said}\n\n${retryMarker(note)}`;
}

const madeBy = (pr, note) => (gql(NEWEST, { id: pr.id }).node?.commits?.nodes ?? []).some(({ commit }) => isRetryCommit(commit, note));

export function update(pr, { dryRun = false, now = Date.now(), log = console.log } = {}) {
  const checks = failedRuns(pr).map(({ name }) => name);
  const names = checks.join(", ");
  const before = pr.soFar.tries;
  const tries = { ...before, ...Object.fromEntries(checks.map((name) => [name, (before[name] ?? 0) + 1])) };
  const old = retryNote(pr);
  // Our last comment says main is being merged in, and it never was: GitHub answered with an error that could have meant either.
  const never = old?.outcome === "updated" && !branch(pr).some((commit) => isRetryCommit(commit, old));
  const lastWhy = old?.commit === authorsCommit(pr) && (old.outcome === "failed" || never) ? old.why : undefined;
  const note = { outcome: "updated", commit: authorsCommit(pr), from: pr.headRefOid, at: now, checks, tries, before, told: pr.told, why: lastWhy };
  if (dryRun) {
    log(`would ${pr.obstacle ? "tell the owner of" : "merge main into"} ${label(pr)}: ${names} has since passed on main`);
    return !pr.obstacle;
  }
  const add = (body) => gql(ADD, { id: pr.id, b: body }).addComment.commentEdge.node.id;
  // Anything its owner has to know is a new comment, because GitHub tells nobody about an edited one.
  const tell = (why, rest) => {
    add(noteText(pr, { ...note, outcome: "refused", told: { at: now, checks }, ...rest }, why));
    log(`told the owner of ${label(pr)} to merge main in: ${why}`);
  };
  if (pr.obstacle) {
    tell(pr.obstacle, { tries: before });
    return false;
  }
  // This read the pull request a while ago. Since then somebody may have put it on hold, or the merge keeper merged main in for
  // its turn.
  const newest = gql(DETAIL, { id: pr.id }).node;
  if (!newest || newest.headRefOid !== pr.headRefOid || offLimits(newest)) {
    log(`left ${label(pr)} alone: it has changed since it was read`);
    return false;
  }
  const body = noteText(pr, note);
  const id = old?.id ?? add(body);
  if (old) gql(EDIT, { id, b: body });
  const putBack = () => (old ? gql(EDIT, { id, b: old.body }) : gql(DELETE, { id }));
  try {
    gql(UPDATE, { id: pr.id, head: pr.headRefOid });
  } catch (err) {
    // GitHub may have merged it and still answered with an error.
    if (!madeBy(pr, note)) {
      const text = errorText(err).trim();
      // After one of these it may still turn out merged, so the comment stays as it is, and the branch says whether the run counts.
      if (TRANSIENT.test(text) || QUOTA_OUT.test(text)) throw err;
      if (NO_WORKFLOW_SCOPE.test(text)) {
        if (pr.told) gql(EDIT, { id, b: noteText(pr, { ...note, outcome: "refused", github: true }, NOT_ALLOWED) });
        else {
          tell(NOT_ALLOWED, { github: true });
          if (never) gql(DELETE, { id });
          else putBack();
        }
        return false;
      }
      const why = text.split("\n")[0];
      if (ALREADY_CURRENT.test(text) || HEAD_MOVED.test(text)) {
        putBack();
        log(`left ${label(pr)} alone: somebody got there first`);
        return false;
      }
      const refusal = noteText(pr, { ...note, outcome: "failed", tries: before, why }, why);
      if (why !== lastWhy) {
        add(refusal);
        if (never) gql(DELETE, { id });
        else putBack();
        throw err;
      }
      gql(EDIT, { id, b: refusal });
      log(`left ${label(pr)} alone: GitHub still says: ${why}`);
      return false;
    }
  }
  log(`merged main into ${label(pr)}: ${names} has since passed on main (run ${Math.max(...checks.map((name) => tries[name]))})`);
  return true;
}

// Whether a run this job started still has something waiting or running, whatever has failed in it by now.
function isGoing(pr, now) {
  const { committedDate, statusCheckRollup } = pr.commits.nodes[0].commit;
  const age = now - Date.parse(committedDate);
  const contexts = statusCheckRollup?.contexts?.nodes ?? [];
  return isExtraRun(pr) && (contexts.length ? age < STUCK_MS && contexts.some(isUnfinished) : age < NEW_RUN_STARTS_MS);
}

export function run({ dryRun = process.argv.includes("--dry-run"), now = Date.now(), log = console.log, clock = Date.now, readLog = jobLog, readDiff = pullDiff } = {}) {
  const started = clock();
  const look = { clock };
  const { open, red, updated: ours } = candidates();
  const passing = mainReader(now, look);
  let updated = 0;
  let failed = 0;
  let spent = false;
  const each = (pr, act) => {
    if (spent) return null;
    try {
      return act();
    } catch (err) {
      if (err instanceof NeedsLongerLook) throw err;
      const msg = errorText(err).trim().split("\n")[0];
      if (QUOTA_OUT.test(msg) || TRANSIENT.test(msg)) {
        log(`::warning title=infra::${label(pr)}: ${msg}; the next run tries again`);
        // Logs and diffs are read on the workflow's own allowance, so without it only what needs them waits.
        spent = QUOTA_OUT.test(msg) && !err.onlyReading;
      } else {
        log(`failed on ${label(pr)}: ${msg}`);
        failed++;
      }
      return null;
    }
  };
  // Many may have failed what the same job on main passed.
  const tests = new Map();
  const testsIn = (url) => {
    if (!tests.has(url)) tests.set(url, namedTests(readLog(url)));
    return tests.get(url);
  };
  const read = new Map();
  const whole = ({ id }) => {
    if (!read.has(id)) {
      const pr = gql(DETAIL, { id }).node;
      read.set(id, pr && withRequiredContexts(pr));
    }
    return read.get(id);
  };
  const triesOf = (pr) => Math.max(0, ...failedRuns(pr).map(({ name }) => pr.soFar.tries[name] ?? 0));
  const order = (a, b) => triesOf(a) - triesOf(b) || isUrgent(b) - isUrgent(a) || Date.parse(a.createdAt) - Date.parse(b.createdAt);
  const running = new Map();
  // One it can't read may still be going, so it counts.
  const goingIn = (repo) => ours.filter((it) => it.repository.nameWithOwner === repo && (each(it, () => { const pr = whole(it); return Boolean(pr) && isGoing(pr, now); }) ?? true)).length;
  const updateReady = (ready) => {
    for (const pr of ready.sort(order)) {
      const repo = pr.repository.nameWithOwner;
      if (!pr.obstacle) {
        if (!running.has(repo)) running.set(repo, goingIn(repo));
        if (running.get(repo) >= AT_ONCE) {
          log(`${label(pr)} is next: ${AT_ONCE} others in its repository have such a run going`);
          continue;
        }
      }
      if (each(pr, () => update(pr, { dryRun, now, log }))) {
        running.set(repo, running.get(repo) + 1);
        updated++;
      }
    }
  };
  const first = red.length ? Math.floor(now / (10 * MINUTE)) % red.length : 0;
  let left = [...red.slice(first), ...red.slice(0, first)];
  for (const [pages, ms] of [[QUICK_PAGES, QUICK_LOOKS_MS], [PAGES, ALL_LOOKS_MS]]) {
    Object.assign(look, { pages, until: started + ms });
    const ready = [];
    left = left.filter((it) => {
      if (clock() > look.until) return true;
      try {
        each(it, () => {
          const pr = whole(it);
          const why = pr ? whyNot(pr, passing, now, { testsIn, readDiff, log }) : "it's gone";
          if (why) log(`left ${label(it)} alone: ${why}`);
          if (pr?.brought?.length) tellBrought(pr, { dryRun, log });
          if (pr?.unread) askToRead(pr, { dryRun, log });
          if (!why) ready.push(pr);
        });
        return false;
      } catch (err) {
        if (!(err instanceof NeedsLongerLook)) throw err;
        return true;
      }
    });
    updateReady(ready);
  }
  for (const it of left) log(`left ${label(it)} for a later run: there was no time to look far enough back`);
  log(`${open} open pull requests in ${ORG}, ${red.length} red with auto-merge on, main merged into ${updated}${dryRun ? " (dry run)" : ""}.`);
  if (failed) process.exitCode = 1;
  return { updated, failed };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) main(run);
