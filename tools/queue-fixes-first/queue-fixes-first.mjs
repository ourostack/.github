#!/usr/bin/env node
// Moves a fix for a merge queue, a red main or something a person is hitting now to the front of its merge queue, once, at
// a moment when that costs almost nothing. Otherwise it waits behind the failures it fixes (ourostack/ouroboros#4033), or behind
// everything else while somebody keeps hitting the problem (#998). A jump restarts every build in progress, so it waits until the queue has just
// restarted anyway, as it does when an entry at the front fails.
// The rule: agents/prs-merge-within-30-minutes.md ("A fix for the queue or a red main goes first").
//
//   node tools/queue-fixes-first/queue-fixes-first.mjs --minutes 9   # look every 20 seconds while a fix waits
//   node tools/queue-fixes-first/queue-fixes-first.mjs --dry-run     # look once and only say what it would do
//
// Needs GH_TOKEN with contents and pull requests write.

import { execFileSync } from "node:child_process";
import { appendFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { standingWaits } from "../pr-clock/pr-clock.mjs";
import { aboutRedMain } from "../pr-clock/red-owner.mjs";
import { TRANSIENT, QUOTA_OUT, ghArgs } from "../rearm-merges/rearm-merges.mjs";

const RULE = "https://github.com/ourostack/.github/blob/main/agents/prs-merge-within-30-minutes.md#a-fix-for-the-queue-or-a-red-main-goes-first";
const KEEPER = "ouro-merge-keeper";
export const FRESH_MS = 3 * 60 * 1000;
const LOOK_EVERY_MS = 20 * 1000;

// A pull request says it is such a fix with a label, or by closing an open issue: one about its repository's red main, one
// labelled `priority` because somebody is hitting the problem now, or one that links a run the merge queue started and that failed, as an issue about a test that knocks out entries does.
const OPEN = "org:ourostack is:public is:open";
const ISSUE = "... on Issue{title labels(first:20){nodes{name}} repository{nameWithOwner} closedByPullRequestsReferences(first:5){nodes{id repository{nameWithOwner}}}}";
const FIXES = `query{
  labelled:search(query:"${OPEN} is:pr label:fixes-the-queue,fixes-main,red-main-fix,priority",type:ISSUE,first:50){nodes{... on PullRequest{id}}}
  titled:search(query:"${OPEN} is:issue in:title \\"main is red\\"",type:ISSUE,first:50){nodes{${ISSUE}}}
  filed:search(query:"${OPEN} is:issue label:fixes-main",type:ISSUE,first:50){nodes{${ISSUE}}}
  hit:search(query:"${OPEN} is:issue label:priority",type:ISSUE,first:50){nodes{${ISSUE}}}
  queued:search(query:"${OPEN} is:pr is:queued linked:issue",type:ISSUE,first:100){nodes{... on PullRequest{
    id repository{nameWithOwner} closingIssuesReferences(first:5){nodes{body repository{nameWithOwner}}}}}}}`;
const jobs = (name, how) => `${name}:checkRuns(first:100,filterBy:{checkType:LATEST,conclusions:[${how}]}){nodes{completedAt}}`;
const runs = (urls) => `query{${urls.map((url, i) => `r${i}:resource(url:"${url}"){... on WorkflowRun{event checkSuite{conclusion ${jobs("failed", "FAILURE,TIMED_OUT")} ${jobs("stopped", "CANCELLED")}}}}`).join(" ")}}`;
const waiting = (ids) => `query{nodes(ids:${JSON.stringify(ids)}){... on PullRequest{
  id number headRefOid baseRefName isInMergeQueue changedFiles repository{owner{login} name}
  mergeQueueEntry{position jump} autoMergeRequest{enabledAt}
  mergeable commits(last:1){nodes{commit{statusCheckRollup{state}}}}
  comments(last:100){totalCount nodes{body createdAt authorAssociation author{login} url}}
  timelineItems(last:2,itemTypes:[ADDED_TO_MERGE_QUEUE_EVENT,REMOVED_FROM_MERGE_QUEUE_EVENT]){nodes{__typename
    ... on AddedToMergeQueueEvent{createdAt} ... on RemovedFromMergeQueueEvent{createdAt actor{login}}}}}}}`;
const BUILDS = `query($owner:String!,$name:String!,$branch:String!){repository(owner:$owner,name:$name){mergeQueue(branch:$branch){
  entries(first:30){nodes{position pullRequest{number} headCommit{checkSuites(first:1){nodes{createdAt}}}}}}}}`;
const OUT = "mutation($id:ID!){dequeuePullRequest(input:{id:$id}){mergeQueueEntry{position}}}";
const FRONT = "mutation($id:ID!,$head:GitObjectID!){enqueuePullRequest(input:{pullRequestId:$id,expectedHeadOid:$head,jump:true}){mergeQueueEntry{position}}}";
const BACK = "mutation($id:ID!,$head:GitObjectID!){enqueuePullRequest(input:{pullRequestId:$id,expectedHeadOid:$head}){mergeQueueEntry{position}}}";
const NOTE = "mutation($id:ID!,$body:String!){addComment(input:{subjectId:$id,body:$body}){clientMutationId}}";

const slug = (pr) => `${pr.repository.owner.login}/${pr.repository.name}`;

const label = (pr) => `${slug(pr)}#${pr.number}`;
const isGreen = (pr) => pr.commits?.nodes?.[0]?.commit?.statusCheckRollup?.state === "SUCCESS";

const mayPass = (err) => TRANSIENT.test(err.message) || QUOTA_OUT.test(err.message);

// Somebody put it on hold, or it has more comments than one read holds, so a hold or this job's note could be missed.
const isHeld = (pr) => standingWaits(pr).length > 0 || pr.comments.totalCount >= 100;

const marker = (pr) => `<!-- queue-fixes-first: ${pr.headRefOid} -->`;
const moveNote = (pr) => pr.comments.nodes.findLast((c) => c.author?.login === KEEPER && c.body.includes(marker(pr)));

// Queued behind others, and this job hasn't moved this commit before: it left the queue after the note written just
// before a move. An entry that failed at the front and was queued again waits its turn.
function isBehind(pr) {
  if (!pr.isInMergeQueue || !pr.mergeQueueEntry || pr.mergeQueueEntry.jump || pr.mergeQueueEntry.position <= 1) return false;
  const note = moveNote(pr);
  return !note || !pr.timelineItems.nodes.some((e) => e.__typename === "RemovedFromMergeQueueEvent" && e.createdAt >= note.createdAt);
}

// The app cannot enqueue workflow changes. A partial file list cannot prove that taking an entry out is safe.
const canRequeue = (pr) => Array.isArray(pr.files) && pr.files.length > 0 && pr.files.length === pr.changedFiles
  && pr.files.every((file) => typeof file.filename === "string" && !file.filename.startsWith(".github/workflows/")
    && (!file.previous_filename || !file.previous_filename.startsWith(".github/workflows/")));

export const canGoFirst = (pr) => canRequeue(pr) && isBehind(pr) && isGreen(pr) && !isHeld(pr);

// It can go first soon: it joins the queue by itself once its required checks pass, or it's queued and an optional check
// still runs. The queue may restart just after that, so somebody has to be looking.
export function canSoonGoFirst(pr) {
  const failed = ["FAILURE", "ERROR"].includes(pr.commits?.nodes?.[0]?.commit?.statusCheckRollup?.state);
  if (!canRequeue(pr) || failed || pr.mergeable === "CONFLICTING" || isHeld(pr)) return false;
  if (!pr.isInMergeQueue) return Boolean(pr.autoMergeRequest);
  return isBehind(pr) && !isGreen(pr);
}

// This job took this very commit out to move it, and it never went back in. The same app's other job
// (tools/rearm-merges) also takes entries out, on purpose, so the note written just before a move tells them apart.
export function leftOut(pr) {
  if (pr.isInMergeQueue || !isGreen(pr) || pr.mergeable !== "MERGEABLE" || standingWaits(pr).length || pr.comments.totalCount > 100) return false;
  const note = moveNote(pr);
  const events = pr.timelineItems.nodes;
  const out = events.at(-1);
  return Boolean(note && out?.__typename === "RemovedFromMergeQueueEvent" && out.actor?.login === KEEPER && out.createdAt >= note.createdAt
    && !events.some((e) => e.__typename === "AddedToMergeQueueEvent" && e.createdAt > note.createdAt));
}

// Every build in progress is new, so restarting them loses a few minutes at most. A build whose checks haven't
// started counts as new.
export function justRestarted(entries, now) {
  const built = entries.filter((e) => e.headCommit);
  return built.length > 0 && built.every((e) => {
    const started = e.headCommit.checkSuites?.nodes?.[0]?.createdAt;
    return !started || now - Date.parse(started) < FRESH_MS;
  });
}

const isIn = (err) => /already in the queue/i.test(err.message);

// GitHub refuses to jump an entry that is already queued, so it comes out first and must then go back in: at the front
// or, if GitHub keeps refusing, at the end. A call GitHub answers with an error may still have worked, so a later look
// reads what happened.
export async function moveToFront(pr, { gql, sleep, log }) {
  if (!canRequeue(pr)) return;
  await gql(NOTE, { id: pr.id, body: `The queue just restarted, so this fix goes to the front now ([the rule](${RULE})).\n${marker(pr)}` });
  try {
    await gql(OUT, { id: pr.id });
  } catch (err) {
    if (!mayPass(err)) throw err;
    log(`${label(pr)}: GitHub answered the removal with an error: ${err.message}`);
  }
  let refused;
  for (const wait of [0, 3000, 10000, 30000]) {
    await sleep(wait);
    try {
      await gql(FRONT, { id: pr.id, head: pr.headRefOid });
      return;
    } catch (err) {
      if (isIn(err)) return;
      refused = err.message;
    }
  }
  await gql(BACK, { id: pr.id, head: pr.headRefOid }).catch((err) => {
    if (!isIn(err)) throw new Error(`${label(pr)} is OUT of the queue until the next look puts it back. GitHub refused the front (${refused}) and the end (${err.message})`);
  });
  throw new Error(`${label(pr)} is at the end of the queue, because GitHub refused the front: ${refused}`);
}

const runLinks = (pr) => pr.closingIssuesReferences.nodes.filter((issue) => issue.repository.nameWithOwner === pr.repository.nameWithOwner)
  .flatMap((issue) => issue.body.match(/https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/actions\/runs\/\d+/g) ?? [])
  .filter((url) => url.startsWith(`https://github.com/${pr.repository.nameWithOwner}/`));

// GitHub stops a queue run once its entry is dropped, so a run whose job failed often ends as cancelled. A healthy run that is
// stopped can also hold a failed job: a summary job that runs last and sees the others cancelled. So the failure has to come first.
function hasFailed(suite) {
  if (suite?.conclusion !== "CANCELLED") return suite?.conclusion === "FAILURE";
  const first = (group) => Math.min(...group.nodes.map((job) => Date.parse(job.completedAt)));
  return first(suite.failed) < first(suite.stopped);
}

async function failedInQueue(prs, gql) {
  const urls = [...new Set(prs.flatMap(runLinks))];
  if (!urls.length) return [];
  const found = await gql(runs(urls), {});
  const failed = new Set(urls.filter((_, i) => found[`r${i}`]?.event === "merge_group" && hasFailed(found[`r${i}`].checkSuite)));
  return prs.filter((pr) => runLinks(pr).some((url) => failed.has(url)));
}

async function findFixes(gql, readFiles, log) {
  const { labelled, titled, filed, hit, queued } = await gql(FIXES, {});
  const closing = [...[...titled.nodes, ...filed.nodes].filter(aboutRedMain), ...hit.nodes]
    .flatMap((issue) => issue.closedByPullRequestsReferences.nodes.filter((pr) => pr.repository.nameWithOwner === issue.repository.nameWithOwner));
  const ids = [...new Set([...labelled.nodes, ...closing, ...await failedInQueue(queued.nodes, gql)].map((pr) => pr.id))];
  const found = ids.length ? (await gql(waiting(ids), {})).nodes.filter(Boolean) : [];
  for (const pr of found) {
    try {
      pr.files = await readFiles(pr);
    } catch (err) {
      pr.files = null;
      log(`${label(pr)}: changed files could not be read, so it cannot move to the front: ${err.message}`);
    }
  }
  return found;
}

// One look. Returns whether to look again: "moved" when something changed that the next look has to settle. A pull
// request GitHub refuses doesn't stop the others: `failed` collects what it said, and `tried` keeps each step to one
// try a run.
export async function look({ gql, readFiles = realFiles, sleep, log, now, failed = [], tried = new Set(), dryRun = false }) {
  const found = await findFixes(gql, readFiles, log);
  let again = false;
  const act = async (what, change) => {
    if (tried.has(what)) return;
    tried.add(what);
    log(dryRun ? `would do: ${what}` : what);
    if (dryRun) return;
    again = "moved";
    await change().catch((err) => {
      log(err.message);
      if (!mayPass(err) || /of the queue/.test(err.message)) failed.push(err.message);
    });
  };
  for (const pr of found) {
    if (leftOut(pr)) {
      await act(`${label(pr)}: it was left out of the queue, so it goes back in`, () => gql(BACK, { id: pr.id, head: pr.headRefOid }).catch((err) => {
        if (!isIn(err)) throw err;
      }));
    }
  }
  const coming = found.filter(canSoonGoFirst);
  if (coming.length) {
    again ||= "waiting";
    log(`${coming.map(label).join(", ")} can go first once its checks pass`);
  }
  const queues = Map.groupBy(found.filter(canGoFirst), (pr) => `${slug(pr)} ${pr.baseRefName}`);
  for (const prs of queues.values()) {
    const { repository: { owner, name }, baseRefName: branch } = prs[0];
    const { repository } = await gql(BUILDS, { owner: owner.login, name, branch });
    again ||= "waiting";
    if (!justRestarted(repository.mergeQueue?.entries.nodes ?? [], now())) {
      log(`${slug(prs[0])}: ${prs.map((p) => `#${p.number}`).join(", ")} waits until the queue restarts`);
      continue;
    }
    // GitHub puts each jump behind the earlier ones, so this keeps the order they had.
    prs.sort((a, b) => a.mergeQueueEntry.position - b.mergeQueueEntry.position);
    for (const pr of prs) await act(`${label(pr)}: moves to the front of the queue`, () => moveToFront(pr, { gql, sleep, log }));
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

function realFiles(pr) {
  try {
    return JSON.parse(execFileSync("gh", ["api", `repos/${slug(pr)}/pulls/${pr.number}/files?per_page=100`, "--paginate", "--slurp"],
      { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 })).flat();
  } catch (err) {
    throw new Error(String(err.stderr || err.message).trim());
  }
}

// Looks until no fix waits or the time is up, and returns whether one still waits. A read GitHub couldn't answer is
// tried again at the next look.
export async function main(argv, { gql = realGql, readFiles = realFiles, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), log = console.log, now = Date.now } = {}) {
  const dryRun = argv.includes("--dry-run");
  const minutes = argv.includes("--minutes") ? Number(argv[argv.indexOf("--minutes") + 1]) : 0;
  const end = now() + minutes * 60 * 1000;
  const failed = [];
  const tried = new Set();
  let again;
  for (;;) {
    again = "waiting";
    try {
      again = await look({ gql, readFiles, sleep, log, now, failed, tried, dryRun });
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
