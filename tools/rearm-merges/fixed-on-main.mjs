#!/usr/bin/env node
// A pull request that failed on something main has since fixed stays red until somebody merges main into it: its own change is
// fine and auto-merge is on, but nothing starts new checks, and running the old job again tests the old merge (#1261). This merges
// main in when every required check that failed has since passed on a main the pull request wasn't tested with.
//
// A pass on a newer main doesn't prove the fault is fixed: a test that fails by chance passes there too, and so does one that this
// pull request breaks. So a pull request gets one new run at first, and another only after 3 hours, then 12, then 48 and so on,
// counted again from the start when its author pushes. A real failure costs one extra run in its first hours and few after that,
// and there is always a later one for a fix that lands late.
//
//   node tools/rearm-merges/fixed-on-main.mjs             # update what needs it
//   node tools/rearm-merges/fixed-on-main.mjs --dry-run   # only say what it would do
//
// REARM_ORG names the organization. Needs GH_TOKEN with write access to its repositories' contents and pull requests.

import { pathToFileURL } from "node:url";
import { standingWaits } from "../pr-clock/pr-clock.mjs";
import { isWorkflow } from "./new-workflow.mjs";
import {
  ALREADY_CURRENT, COMMENT, HEAD_MOVED, HOLD_LABEL, NO_WORKFLOW_SCOPE, ORG, QUOTA_OUT, RETRIERS, TRANSIENT,
  errorText, failedRuns, gql, isUrgent, label, main, retryNote, withRequiredContexts,
} from "./rearm-merges.mjs";

const MINUTE = 60 * 1000;
// Its author often pushes a fix soon after a real failure, and that push starts new checks anyway.
export const GRACE_MS = 30 * MINUTE;
// How many of one repository's pull requests may have such a run going at once. Mac runners are short.
export const AT_ONCE = 3;
export const waitAfter = (tries) => (tries ? 3 * 60 * MINUTE * 4 ** (tries - 1) : 0);

const LIST = `query($q:String!,$after:String){search(query:$q,type:ISSUE,first:100,after:$after){
  pageInfo{hasNextPage endCursor}
  nodes{... on PullRequest{id number isInMergeQueue isCrossRepository mergeable autoMergeRequest{enabledAt} repository{nameWithOwner}
    commits(last:1){nodes{commit{author{name} parents{totalCount} statusCheckRollup{state}}}}}}}}`;

const DETAIL = `query($id:ID!){node(id:$id){... on PullRequest{id number url state createdAt isDraft isInMergeQueue isCrossRepository mergeable baseRefName headRefOid
  repository{nameWithOwner} mergeQueue{configuration{mergeMethod}} autoMergeRequest{enabledBy{login}} labels(first:20){nodes{name}}
  closingIssuesReferences(first:5){nodes{title labels(first:20){nodes{name}}}}
  files(first:100){totalCount nodes{path changeType}}
  comments(last:100){totalCount nodes{id body authorAssociation author{login} url createdAt}}
  branch:commits(last:50){nodes{commit{oid author{name} parents{totalCount}}}}
  commits(last:1){nodes{commit{oid committedDate statusCheckRollup{state}}}}}}}`;

// Some repositories run a required check on main's commits (or on the merge queue's, which become them), others only on pull requests.
const SUITES = `checkSuites(first:20){nodes{createdAt checkRuns(first:1,filterBy:{checkName:$check,checkType:LATEST}){nodes{conclusion startedAt}}}} status{context(name:$check){state createdAt}}`;
// Ten commits a page: GitHub refuses a larger question in a repository with many checks.
const PAGES = 3;
const history = (of) => `query($owner:String!,$name:String!,$ref:String!,$check:String!,$after:String){repository(owner:$owner,name:$name){ref(qualifiedName:$ref){target{... on Commit{
  history(first:10,after:$after){pageInfo{hasNextPage endCursor} nodes{${of}}}}}}}}`;
const ON_BASE = history(`committedDate ${SUITES} associatedPullRequests(first:1){nodes{mergedAt}}`);
const ON_MERGED = history(`associatedPullRequests(first:1){nodes{mergedAt commits(last:1){nodes{commit{${SUITES}}}}}}`);

const UPDATE = `mutation($id:ID!,$head:GitObjectID!){updatePullRequestBranch(input:{pullRequestId:$id,expectedHeadOid:$head}){clientMutationId}}`;
const EDIT = `mutation($id:ID!,$b:String!){updateIssueComment(input:{id:$id,body:$b}){clientMutationId}}`;

const isOurs = (commit) => commit?.parents?.totalCount > 1 && RETRIERS.some((name) => commit.author?.name === `${name}[bot]`);

export function candidates() {
  const all = [];
  for (let after = ""; ;) {
    const page = gql(LIST, { q: `org:${ORG} is:pr is:open draft:false archived:false`, ...(after ? { after } : {}) }).search;
    all.push(...page.nodes.filter((pr) => pr?.number && pr.repository));
    if (!page.pageInfo.hasNextPage) break;
    after = page.pageInfo.endCursor;
  }
  const running = new Map();
  const red = [];
  for (const pr of all) {
    const commit = pr.commits?.nodes?.[0]?.commit;
    const state = commit?.statusCheckRollup?.state;
    const repo = pr.repository.nameWithOwner;
    if (isOurs(commit) && ["PENDING", "EXPECTED"].includes(state)) running.set(repo, (running.get(repo) ?? 0) + 1);
    if (pr.autoMergeRequest && !pr.isInMergeQueue && !pr.isCrossRepository && pr.mergeable !== "CONFLICTING" && ["FAILURE", "ERROR"].includes(state)) red.push(pr);
  }
  return { open: all.length, red, running };
}

// What a commit says about a check: its newest finished run, or null. A skipped one says nothing.
function verdict(commit) {
  const runs = (commit?.checkSuites?.nodes ?? []).flatMap((suite) => (suite?.checkRuns?.nodes ?? [])
    .map((run) => ({ passed: run.conclusion === "SUCCESS", said: run.conclusion, startedAt: Date.parse(run.startedAt), testedAt: Date.parse(suite.createdAt) })));
  const status = commit?.status?.context;
  if (status) runs.push({ passed: status.state === "SUCCESS", said: status.state, startedAt: Date.parse(status.createdAt), testedAt: Date.parse(status.createdAt) });
  return runs.filter(({ said }) => said && !["SKIPPED", "NEUTRAL", "STALE", "CANCELLED", "PENDING", "EXPECTED"].includes(said)).sort((a, b) => b.startedAt - a.startedAt)[0] ?? null;
}

const pullRequest = (commit) => commit.associatedPullRequests?.nodes?.[0];

// When main got to where this check passes: a pull request tested before then may pass now. NaN if main's last word is a
// failure, null if these commits say nothing.
export function passesOnBase(commits) {
  const newest = commits.map((commit) => ({ commit, said: verdict(commit) })).find(({ said }) => said);
  if (!newest) return null;
  return newest.said.passed ? Date.parse(pullRequest(newest.commit)?.mergedAt ?? newest.commit.committedDate) : NaN;
}

// The same from merged pull requests' own checks, which ran on the main of that moment.
export function passesOnMerged(commits) {
  const passed = commits.filter((commit) => pullRequest(commit)?.mergedAt).map((commit) => verdict(pullRequest(commit).commits?.nodes?.[0]?.commit)).filter((said) => said?.passed);
  return passed.length ? Math.max(...passed.map(({ testedAt }) => testedAt)) : null;
}

function mainReader() {
  const known = new Map();
  const look = (query, vars, read) => {
    let after = null;
    for (let page = 0; page < PAGES; page++) {
      const history = gql(query, { ...vars, ...(after ? { after } : {}) }).repository?.ref?.target?.history;
      const at = read(history?.nodes ?? []);
      if (at !== null) return at;
      if (!history?.pageInfo?.hasNextPage) break;
      after = history.pageInfo.endCursor;
    }
    return null;
  };
  return (repo, base, check) => {
    const key = `${repo} ${base} ${check}`;
    if (!known.has(key)) {
      const [owner, name] = repo.split("/");
      const vars = { owner, name, ref: `refs/heads/${base}`, check };
      known.set(key, look(ON_BASE, vars, passesOnBase) ?? look(ON_MERGED, vars, passesOnMerged) ?? NaN);
    }
    return known.get(key);
  };
}

// The newest commit that isn't one of our own merges of main: what its author last pushed.
const authorsCommit = (pr) => ((pr.branch?.nodes ?? []).map((n) => n.commit).filter((commit) => !isOurs(commit)).at(-1) ?? pr.branch?.nodes?.[0]?.commit)?.oid;

// Why this one gets no new run now, or null.
export function whyNot(pr, passes, now) {
  if (pr.state !== "OPEN" || pr.isDraft || !pr.autoMergeRequest || pr.isInMergeQueue || pr.isCrossRepository) return "it isn't waiting to merge";
  if (pr.mergeable !== "MERGEABLE") return "GitHub can't merge it as it is";
  if (standingWaits(pr).length || (pr.labels?.nodes ?? []).some((l) => HOLD_LABEL.test(l?.name))) return "it's on hold";
  if (pr.comments?.totalCount > 100) return "it has more than 100 comments, and one of them may put it on hold";
  const failed = failedRuns(pr);
  if (!failed.length) return "no required check failed";
  const unfixed = failed.filter(({ name, testedAt }) => !(passes(pr.repository.nameWithOwner, pr.baseRefName, name) > testedAt));
  if (unfixed.length) return `${unfixed.map(({ name }) => name).join(", ")} hasn't passed on a newer ${pr.baseRefName}`;
  if (now - Math.max(...failed.map(({ endedAt }) => endedAt)) < GRACE_MS) return "it failed less than half an hour ago, and its author may be on it";
  const note = retryNote(pr);
  if (note?.commit === authorsCommit(pr)) {
    if (note.outcome === "refused") return "GitHub doesn't let this app update it, and its owner was told";
    const next = note.at + waitAfter(note.tries);
    if (now < next) return `it failed again after ${note.tries} new run(s), so the next one is due at ${new Date(next).toISOString().slice(0, 16)}Z`;
  }
  return null;
}

const hours = (ms) => ms / (60 * MINUTE);

function noteText(pr, { outcome, tries, commit, now }) {
  const base = `\`${pr.baseRefName}\``;
  const checks = failedRuns(pr).map(({ name }) => `\`${name}\``).join(", ");
  const said = outcome === "refused"
    ? `**This failed ${checks}, which now passes on ${base}. Merge ${base} into it to run its checks again.** This changes a workflow file, so GitHub doesn't let the merge keeper do it. Your own sign-in may.`
    : `**This failed ${checks}, which now passes on ${base}, so ${base} was merged in to run its checks again.** Pull before you push here.\n\nIf it still fails, the cause may be in this change, so look at the failure. It gets another run ${hours(waitAfter(tries))} hours after this one, if it's still red by then and nobody has pushed.`;
  return `${said}\n\n<!-- ourostack:fixed-on-main:${outcome}:${commit}:${tries}:${new Date(now).toISOString()} -->`;
}

export function update(pr, { dryRun = false, now = Date.now(), log = console.log } = {}) {
  const commit = authorsCommit(pr);
  const note = retryNote(pr);
  const tries = (note?.commit === commit ? note.tries : 0) + 1;
  const names = failedRuns(pr).map(({ name }) => name).join(", ");
  // In a queue, a merge commit beside a changed workflow file means this app may not queue it, and then its own auto-merge can't either.
  let refused = Boolean(pr.mergeQueue) && RETRIERS.includes(pr.autoMergeRequest.enabledBy?.login)
    && (pr.files?.totalCount > 100 || (pr.files?.nodes ?? []).some((f) => isWorkflow(f.path) || f.changeType === "RENAMED"));
  if (dryRun) {
    log(`would ${refused ? "tell the owner of" : "merge main into"} ${label(pr)}: ${names} has since passed on main (run ${tries})`);
    return !refused;
  }
  if (!refused) {
    try {
      gql(UPDATE, { id: pr.id, head: pr.headRefOid });
    } catch (err) {
      const text = errorText(err);
      if (ALREADY_CURRENT.test(text) || HEAD_MOVED.test(text)) {
        log(`left ${label(pr)} alone: somebody got there first`);
        return false;
      }
      if (!NO_WORKFLOW_SCOPE.test(text)) throw err;
      refused = true;
    }
  }
  const body = noteText(pr, { outcome: refused ? "refused" : "updated", tries, commit, now });
  if (note) gql(EDIT, { id: note.id, b: body });
  else gql(COMMENT, { id: pr.id, b: body });
  log(refused ? `told the owner of ${label(pr)} to merge main in: it changes a workflow file` : `merged main into ${label(pr)}: ${names} has since passed on main (run ${tries})`);
  return !refused;
}

export function run({ dryRun = process.argv.includes("--dry-run"), now = Date.now(), log = console.log } = {}) {
  const { open, red, running } = candidates();
  const passes = mainReader();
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
  const ready = red.map((it) => each(it, () => {
    const pr = gql(DETAIL, { id: it.id }).node;
    if (!pr) return null;
    const full = withRequiredContexts(pr);
    const why = whyNot(full, passes, now);
    if (why) log(`left ${label(it)} alone: ${why}`);
    return why ? null : full;
  })).filter(Boolean);
  const triesOf = (pr) => (retryNote(pr)?.commit === authorsCommit(pr) ? retryNote(pr).tries : 0);
  ready.sort((a, b) => triesOf(a) - triesOf(b) || isUrgent(b) - isUrgent(a) || Date.parse(a.createdAt) - Date.parse(b.createdAt));
  for (const pr of ready) {
    const repo = pr.repository.nameWithOwner;
    if ((running.get(repo) ?? 0) >= AT_ONCE) {
      log(`${label(pr)} is next: ${AT_ONCE} others in its repository have such a run going`);
      continue;
    }
    if (each(pr, () => update(pr, { dryRun, now, log }))) {
      running.set(repo, (running.get(repo) ?? 0) + 1);
      updated++;
    }
  }
  log(`${open} open pull requests in ${ORG}, ${red.length} red with auto-merge on, main merged into ${updated}${dryRun ? " (dry run)" : ""}.`);
  if (failed) process.exitCode = 1;
  return { updated, failed };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) main(run);
