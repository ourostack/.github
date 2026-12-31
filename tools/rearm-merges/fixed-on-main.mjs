#!/usr/bin/env node
// A pull request that failed on something main has since fixed stays red until somebody merges main into it: its own change is
// fine and auto-merge is on, but nothing starts new checks, and running the old job again tests the old merge (#1261). This merges
// main in when every required check that failed has since passed on a main the pull request wasn't tested with.
//
// A pass on a newer main doesn't prove the fault is fixed: a test that fails by chance passes there too, and so does one that this
// pull request breaks. So a failed check gets one new run at first, and another only after 3 hours, then 12, then 48 and so on,
// counted again from the start once it passes or the author pushes. A real failure costs one extra run in its first hours and few
// after that. When main itself fails the check and is fixed again, the next run doesn't wait.
//
// The comment that explains a run is written before main is merged in, and names the commit it's merged into. So a run that stops
// halfway is neither lost nor counted twice, and the merge keeper can tell this run from a pull request's turn.
//
//   node tools/rearm-merges/fixed-on-main.mjs             # update what needs it
//   node tools/rearm-merges/fixed-on-main.mjs --dry-run   # only say what it would do
//
// REARM_ORG names the organization. Needs GH_TOKEN with write access to its repositories' contents and pull requests.

import { pathToFileURL } from "node:url";
import { standingWaits } from "../pr-clock/pr-clock.mjs";
import { comparePath, hasNewVersion, isWorkflow, versionsQuery } from "./new-workflow.mjs";
import {
  ALREADY_CURRENT, HEAD_MOVED, HOLD_LABEL, NO_WORKFLOW_SCOPE, ORG, QUOTA_OUT, TRANSIENT,
  errorText, failedRuns, gql, isUnfinished, isUrgent, label, main, passedRuns, rest, unfinishedRuns, withRequiredContexts,
} from "./rearm-merges.mjs";
import { RETRIERS, isExtraRun, isOurMerge, isRetryCommit, retryMarker, retryNote } from "./retry-note.mjs";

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
  nodes{... on PullRequest{id number isInMergeQueue isCrossRepository mergeable autoMergeRequest{enabledAt} repository{nameWithOwner}
    commits(last:1){nodes{commit{author{name} parents{totalCount} statusCheckRollup{state}}}}}}}}`;

const DETAIL = `query($id:ID!){node(id:$id){... on PullRequest{id number url state createdAt isDraft isInMergeQueue isCrossRepository mergeable baseRefName headRefOid
  repository{nameWithOwner} mergeQueue{configuration{mergeMethod}} autoMergeRequest{enabledBy{login}} labels(first:20){nodes{name}}
  closingIssuesReferences(first:5){nodes{title labels(first:20){nodes{name}}}}
  files(first:100){totalCount nodes{path changeType}}
  comments(last:100){totalCount nodes{id body authorAssociation author{login} url createdAt}}
  branch:commits(last:50){nodes{commit{${COMMIT}}}}
  commits(last:1){nodes{commit{committedDate ${COMMIT} statusCheckRollup{state}}}}}}}`;

// Some repositories run a required check on main's commits (or on the merge queue's, which become them), others only on pull requests.
const SUITES = `checkSuites(first:20){nodes{createdAt checkRuns(first:1,filterBy:{checkName:$check,checkType:LATEST}){nodes{conclusion startedAt}}}} status{context(name:$check){state createdAt}}`;
// Ten commits a page: GitHub refuses a larger question in a repository with many checks.
const PAGES = 20;
const history = (of) => `query($owner:String!,$name:String!,$ref:String!,$check:String!,$after:String){repository(owner:$owner,name:$name){ref(qualifiedName:$ref){target{... on Commit{
  history(first:10,after:$after){pageInfo{hasNextPage endCursor} nodes{oid ${of}}}}}}}}`;
const ON_BASE = history(`committedDate parents(first:1){nodes{oid}} ${SUITES} associatedPullRequests(first:1){nodes{mergedAt}}`);
const ON_MERGED = history(`associatedPullRequests(first:1){nodes{commits(last:1){nodes{commit{${SUITES}}}}}}`);
const ON_COMMIT = `query($owner:String!,$name:String!,$oid:GitObjectID!,$check:String!){repository(owner:$owner,name:$name){object(oid:$oid){... on Commit{${SUITES}}}}}`;

const UPDATE = `mutation($id:ID!,$head:GitObjectID!){updatePullRequestBranch(input:{pullRequestId:$id,expectedHeadOid:$head}){clientMutationId}}`;
const ADD = `mutation($id:ID!,$b:String!){addComment(input:{subjectId:$id,body:$b}){commentEdge{node{id}}}}`;
const EDIT = `mutation($id:ID!,$b:String!){updateIssueComment(input:{id:$id,body:$b}){clientMutationId}}`;
const DELETE = `mutation($id:ID!){deleteIssueComment(input:{id:$id}){clientMutationId}}`;
const NEWEST = `query($id:ID!){node(id:$id){... on PullRequest{state headRefOid isInMergeQueue autoMergeRequest{enabledAt} commits(last:5){nodes{commit{${COMMIT}}}}}}}`;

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
    red: all.filter((pr) => pr.autoMergeRequest && !pr.isInMergeQueue && !pr.isCrossRepository && pr.mergeable !== "CONFLICTING" && ["FAILURE", "ERROR"].includes(head(pr)?.statusCheckRollup?.state)),
    updated: all.filter((pr) => isOurMerge(head(pr)) && head(pr).statusCheckRollup?.state !== "SUCCESS"),
  };
}

// What a commit says about a check: whether it ran at all, and its newest finished run. A skipped one says nothing.
function verdict(commit) {
  const runs = (commit?.checkSuites?.nodes ?? []).flatMap((suite) => (suite?.checkRuns?.nodes ?? [])
    .map((run) => ({ said: run.conclusion, startedAt: Date.parse(run.startedAt), testedAt: Date.parse(suite.createdAt) })));
  const status = commit?.status?.context;
  if (status) runs.push({ said: status.state, startedAt: Date.parse(status.createdAt), testedAt: Date.parse(status.createdAt) });
  const ended = runs.filter(({ said }) => said && !["SKIPPED", "NEUTRAL", "STALE", "CANCELLED", "PENDING", "EXPECTED"].includes(said)).sort((a, b) => b.startedAt - a.startedAt)[0];
  return { going: runs.some(({ said }) => !said || ["PENDING", "EXPECTED"].includes(said)), passed: ended?.said === "SUCCESS", failed: Boolean(ended) && ended.said !== "SUCCESS", testedAt: ended?.testedAt };
}

const landedAt = (commit) => Date.parse(commit.associatedPullRequests?.nodes?.[0]?.mergedAt ?? commit.committedDate);

// When main last got to where this check passes, so that a pull request tested before then may pass now, and when that began (null
// if these commits don't show it). `at` is NaN while main fails it, or when nothing says it passes. Newest commit first; `merged`
// has the checks each commit's pull request passed before it merged, for commits on which main didn't run this one. `more` says
// that an older commit could still change the answer.
export function passesOn(commits, merged, now) {
  const said = commits.map((commit) => ({ landed: landedAt(commit), ...verdict(commit) }));
  const mainRuns = said.some((it) => it.passed || it.failed || it.going);
  const from = said.findIndex((it) => it.failed);
  // When main broke: the oldest of its failures since it last passed.
  const passed = said.findIndex((it, i) => i > from && it.passed);
  const broke = from < 0 ? NaN : said.slice(from, passed < 0 ? undefined : passed).filter((it) => it.failed).at(-1).landed;
  const passes = [];
  let more = false;
  for (const [i, it] of said.slice(0, from < 0 ? undefined : from).entries()) {
    if (it.passed) passes.push(it.landed);
    else if (!it.going && !(mainRuns && now - it.landed < MAIN_STARTS_MS)) {
      // It passed as a pull request. After main broke, that counts only if it was tested with a main that was broken.
      const own = verdict(merged.get(commits[i].oid));
      if (!own.passed) continue;
      if (own.testedAt < broke) more ||= passed < 0;
      else passes.push(it.landed);
    }
  }
  return { at: passes[0] ?? NaN, since: from >= 0 && passes.length ? passes.at(-1) : null, first: passes.at(-1), broken: from >= 0, more };
}

// The commits main itself went through. A merge commit brings a pull request's own commits into the history too.
function ownLine(commits) {
  const byOid = new Map(commits.map((commit) => [commit.oid, commit]));
  const line = [];
  for (let commit = commits[0]; commit; commit = byOid.get(commit.parents.nodes[0]?.oid)) line.push(commit);
  return line;
}

function mainReader(now) {
  const known = new Map();
  // Reads back until it knows whether the check passes on a main newer than `until`. With `whole`, it also finds out whether main
  // broke and was fixed again after `until`.
  return (repo, base, check, until, whole = false) => {
    const key = `${repo} ${base} ${check}`;
    if (!known.has(key)) known.set(key, { pages: [], merged: new Map() });
    const { pages, merged } = known.get(key);
    const [owner, name] = repo.split("/");
    const ask = (query, after) => gql(query, { owner, name, ref: `refs/heads/${base}`, check, ...(after ? { after } : {}) }).repository?.ref?.target?.history;
    for (let count = 1; ; count++) {
      if (count > pages.length) {
        const after = pages.at(-1)?.pageInfo.endCursor;
        const page = ask(ON_BASE, after);
        if (!page) return passesOn([], merged, now);
        pages.push({ ...page, after });
      }
      const commits = ownLine(pages.slice(0, count).flatMap(({ nodes }) => nodes));
      const page = pages[count - 1];
      const verdicts = commits.map(verdict);
      const end = verdicts.findIndex((it) => it.failed || (it.passed && !whole));
      const silent = (end < 0 ? commits : commits.slice(0, end)).filter((_, i) => !verdicts[i].passed && !verdicts[i].going);
      if (!page.asked && page.nodes.some((commit) => silent.includes(commit))) {
        for (const commit of ask(ON_MERGED, page.after)?.nodes ?? []) merged.set(commit.oid, commit.associatedPullRequests?.nodes?.[0]?.commits?.nodes?.[0]?.commit);
        page.asked = true;
      }
      const answer = passesOn(commits, merged, now);
      const settled = whole ? answer.broken || answer.first < until : answer.broken || answer.at > 0 || landedAt(commits.at(-1)) < until;
      if ((settled && !answer.more) || !page.pageInfo.hasNextPage || count >= PAGES) return answer;
    }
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
  const note = retryNote(pr);
  if (note?.commit !== authorsCommit(pr)) return { tries: {}, at: null };
  const commits = branch(pr);
  const first = commits.findIndex((commit) => isRetryCommit(commit, note));
  if (first < 0 && note.outcome === "updated") return { tries: note.before, at: null };
  // A later merge of main starts every check again, so ask the commits before it whether the check passed there.
  const earlier = first < 0 ? [] : commits.slice(first, -1);
  const passed = passedRuns(pr);
  const tries = Object.fromEntries(Object.entries(note.tries).filter(([name]) => !passed.includes(name) && !earlier.some(({ oid }) => passedOn(pr, oid, name))));
  return { tries, at: note.outcome === "failed" || (note.outcome === "refused" && !note.github) ? null : note.at };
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
  if (pr.mergeQueue && RETRIERS.includes(pr.autoMergeRequest.enabledBy?.login)) {
    return "This changes a workflow file, and the merge keeper turned its auto-merge on. With a merge of the base in it too, GitHub wouldn't let the keeper put it in the queue.";
  }
  const repo = pr.repository.nameWithOwner;
  const { base_commit: base, merge_base_commit: start } = rest(comparePath(repo, pr.baseRefName, pr.headRefOid));
  return hasNewVersion(gql(versionsQuery(repo, { base: base.sha, start: start.sha, head: pr.headRefOid }, paths), {}).repository, paths) ? NOT_ALLOWED : null;
}
const NOT_ALLOWED = "It and its base have both changed the same workflow file, and GitHub doesn't let the merge keeper write those.";

// Why this one gets no new run now, or null. Leaves what it found out on the pull request.
export function whyNot(pr, passes, now) {
  if (pr.state !== "OPEN" || pr.isDraft || !pr.autoMergeRequest || pr.isInMergeQueue || pr.isCrossRepository) return "it isn't waiting to merge";
  if (pr.mergeable !== "MERGEABLE") return "GitHub can't merge it as it is";
  if (standingWaits(pr).length || (pr.labels?.nodes ?? []).some((l) => HOLD_LABEL.test(l?.name))) return "it's on hold";
  if (pr.comments?.totalCount > 100) return "it has more than 100 comments, and one of them may put it on hold";
  const failed = failedRuns(pr);
  if (!failed.length) return "no required check failed";
  const pushed = Date.parse(pr.commits.nodes[0].commit.committedDate);
  const going = unfinishedRuns(pr).filter(({ startedAt }) => now - (startedAt || pushed) < STUCK_MS);
  if (going.length) return `${going.map(({ name }) => name).join(", ")} hasn't ended yet`;
  if (now - Math.max(...failed.map(({ endedAt }) => endedAt)) < GRACE_MS) return "it failed less than half an hour ago, and its author may be on it";
  const passesSince = (name, until, whole) => passes(pr.repository.nameWithOwner, pr.baseRefName, name, until, whole);
  const unfixed = failed.filter(({ name, testedAt }) => !(passesSince(name, testedAt).at > testedAt));
  if (unfixed.length) return `${unfixed.map(({ name }) => name).join(", ")} hasn't passed on a newer ${pr.baseRefName}`;
  pr.soFar = triesSoFar(pr);
  const { tries, at } = pr.soFar;
  const fixedSince = (name, time) => passesSince(name, time, true).since > time;
  const most = Math.max(...failed.map(({ name }) => tries[name] ?? 0));
  const next = at + waitAfter(most);
  if (at && most && now < next && !failed.some(({ name }) => tries[name] && fixedSince(name, at))) return `it failed again after ${most} new run(s), so the next one is due at ${new Date(next).toISOString().slice(0, 16)}Z`;
  pr.obstacle = obstacle(pr);
  const note = retryNote(pr);
  pr.told = note?.outcome === "refused" && note.commit === authorsCommit(pr) && !failed.some(({ name }) => !note.checks.includes(name) || fixedSince(name, note.toldAt));
  return pr.obstacle && pr.told ? "this app can't update it, and its owner was told" : null;
}

function noteText(pr, note, why) {
  const base = `\`${pr.baseRefName}\``;
  const checks = note.checks.map((name) => `\`${name}\``).join(", ");
  const most = Math.max(...note.checks.map((name) => note.tries[name] ?? 0));
  const said = {
    refused: `**This failed ${checks}, which now passes on ${base}. Merge ${base} into it to run its checks again**, and once that's pushed, run \`gh ouro-pr merge ${pr.url}\`. ${why}`,
    failed: `**This failed ${checks}, which now passes on ${base}, but the merge keeper couldn't merge ${base} in.** It tries again every ten minutes. Merge it in yourself if you don't want to wait. GitHub said: \`${why}\``,
    updated: `**This failed ${checks}, which now passes on ${base}, so the merge keeper merges ${base} in to run its checks again.** Pull before you push here.\n\nIf it still fails, the cause may be in this change, so look at the failure. It gets another run ${waitAfter(most) / HOUR} hours after this one, or sooner if ${base} breaks and is fixed again, as long as it's still red and nobody has pushed.`,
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
  const note = { outcome: "updated", commit: authorsCommit(pr), from: pr.headRefOid, at: now, checks, tries, before };
  if (dryRun) {
    log(`would ${pr.obstacle ? "tell the owner of" : "merge main into"} ${label(pr)}: ${names} has since passed on main`);
    return !pr.obstacle;
  }
  const add = (body) => gql(ADD, { id: pr.id, b: body }).addComment.commentEdge.node.id;
  // Always a new comment, because GitHub tells nobody about an edited one.
  const tell = (why, rest) => {
    add(noteText(pr, { ...note, outcome: "refused", toldAt: now, ...rest }, why));
    log(`told the owner of ${label(pr)} to merge main in: ${why}`);
  };
  if (pr.obstacle) {
    tell(pr.obstacle, { tries: before });
    return false;
  }
  // The keeper merges main in too, for the one whose turn it is, and this read the pull request a while ago.
  const newest = gql(NEWEST, { id: pr.id }).node;
  if (newest?.state !== "OPEN" || newest.headRefOid !== pr.headRefOid || newest.isInMergeQueue || !newest.autoMergeRequest) {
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
      if (NO_WORKFLOW_SCOPE.test(text)) {
        if (pr.told) gql(EDIT, { id, b: noteText(pr, { ...note, outcome: "refused", github: true, toldAt: old.toldAt }, NOT_ALLOWED) });
        else {
          tell(NOT_ALLOWED, { github: true });
          putBack();
        }
        return false;
      }
      if (ALREADY_CURRENT.test(text) || HEAD_MOVED.test(text)) {
        putBack();
        log(`left ${label(pr)} alone: somebody got there first`);
        return false;
      }
      // After a timeout it may still turn out merged, so the comment stays as it is, and the branch says whether the run counts.
      if (!TRANSIENT.test(text) && !QUOTA_OUT.test(text)) gql(EDIT, { id, b: noteText(pr, { ...note, outcome: "failed", tries: before }, text.split("\n")[0]) });
      throw err;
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

export function run({ dryRun = process.argv.includes("--dry-run"), now = Date.now(), log = console.log } = {}) {
  const { open, red, updated: ours } = candidates();
  const passes = mainReader(now);
  let updated = 0;
  let failed = 0;
  let spent = false;
  const each = (pr, act) => {
    if (spent) return null;
    try {
      return act();
    } catch (err) {
      const msg = errorText(err).trim().split("\n")[0];
      if (QUOTA_OUT.test(msg) || TRANSIENT.test(msg)) {
        log(`::warning title=infra::${label(pr)}: ${msg}; the next run tries again`);
        spent = QUOTA_OUT.test(msg);
      } else {
        log(`failed on ${label(pr)}: ${msg}`);
        failed++;
      }
      return null;
    }
  };
  const read = new Map();
  const whole = ({ id }) => {
    if (!read.has(id)) {
      const pr = gql(DETAIL, { id }).node;
      read.set(id, pr && withRequiredContexts(pr));
    }
    return read.get(id);
  };
  const ready = red.map((it) => each(it, () => {
    const pr = whole(it);
    if (!pr) return null;
    const why = whyNot(pr, passes, now);
    if (why) log(`left ${label(it)} alone: ${why}`);
    return why ? null : pr;
  })).filter(Boolean);
  const triesOf = (pr) => Math.max(0, ...failedRuns(pr).map(({ name }) => pr.soFar.tries[name] ?? 0));
  ready.sort((a, b) => triesOf(a) - triesOf(b) || isUrgent(b) - isUrgent(a) || Date.parse(a.createdAt) - Date.parse(b.createdAt));
  const running = new Map();
  // One it can't read may still be going, so it counts.
  const goingIn = (repo) => ours.filter((it) => it.repository.nameWithOwner === repo && (each(it, () => { const pr = whole(it); return Boolean(pr) && isGoing(pr, now); }) ?? true)).length;
  for (const pr of ready) {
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
  log(`${open} open pull requests in ${ORG}, ${red.length} red with auto-merge on, main merged into ${updated}${dryRun ? " (dry run)" : ""}.`);
  if (failed) process.exitCode = 1;
  return { updated, failed };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) main(run);
