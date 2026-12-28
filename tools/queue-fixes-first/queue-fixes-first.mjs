#!/usr/bin/env node
// Moves a pull request labelled fixes-the-queue to the front of its merge queue, once, at a moment when that costs
// almost nothing. A fix for what makes a queue fail or stall otherwise waits behind the failures it fixes
// (ourostack/ouroboros#4033). A jump restarts every build in progress, so it waits until the queue has just
// restarted anyway, as it does when an entry at the front fails.
// The rule: agents/prs-merge-within-30-minutes.md ("A fix for the queue itself goes first").
//
//   node tools/queue-fixes-first/queue-fixes-first.mjs --minutes 9   # look every 20 seconds while a fix waits
//   node tools/queue-fixes-first/queue-fixes-first.mjs --dry-run     # look once and only say what it would do
//
// Needs GH_TOKEN with contents and pull requests write.

import { execFileSync } from "node:child_process";
import { appendFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { standingWaits } from "../pr-clock/pr-clock.mjs";
import { TRANSIENT, QUOTA_OUT, ghArgs } from "../rearm-merges/rearm-merges.mjs";

export const LABEL = "fixes-the-queue";
const RULE = "https://github.com/ourostack/.github/blob/main/agents/prs-merge-within-30-minutes.md#a-fix-for-the-queue-itself-goes-first";
const KEEPER = "ouro-merge-keeper";
export const FRESH_MS = 3 * 60 * 1000;
const LOOK_EVERY_MS = 20 * 1000;

const WAITING = `query($q:String!){search(query:$q,type:ISSUE,first:20){nodes{... on PullRequest{
  id number headRefOid baseRefName isInMergeQueue repository{owner{login} name}
  labels(first:50){nodes{id name}} mergeQueueEntry{position jump} autoMergeRequest{enabledAt}
  mergeable commits(last:1){nodes{commit{statusCheckRollup{state}}}}
  comments(last:100){totalCount nodes{body createdAt authorAssociation author{login} url}}
  timelineItems(last:2,itemTypes:[ADDED_TO_MERGE_QUEUE_EVENT,REMOVED_FROM_MERGE_QUEUE_EVENT]){nodes{__typename
    ... on AddedToMergeQueueEvent{createdAt} ... on RemovedFromMergeQueueEvent{createdAt actor{login}}}}}}}}`;
const BUILDS = `query($owner:String!,$name:String!,$branch:String!){repository(owner:$owner,name:$name){mergeQueue(branch:$branch){
  entries(first:30){nodes{position pullRequest{number} headCommit{checkSuites(first:1){nodes{createdAt}}}}}}}}`;
const OUT = "mutation($id:ID!){dequeuePullRequest(input:{id:$id}){mergeQueueEntry{position}}}";
const FRONT = "mutation($id:ID!,$head:GitObjectID!){enqueuePullRequest(input:{pullRequestId:$id,expectedHeadOid:$head,jump:true}){mergeQueueEntry{position}}}";
const BACK = "mutation($id:ID!,$head:GitObjectID!){enqueuePullRequest(input:{pullRequestId:$id,expectedHeadOid:$head}){mergeQueueEntry{position}}}";
const NOTE = "mutation($id:ID!,$body:String!){addComment(input:{subjectId:$id,body:$body}){clientMutationId}}";
const UNLABEL = "mutation($id:ID!,$label:ID!){removeLabelsFromLabelable(input:{labelableId:$id,labelIds:[$label]}){clientMutationId}}";

const slug = (pr) => `${pr.repository.owner.login}/${pr.repository.name}`;

const label = (pr) => `${slug(pr)}#${pr.number}`;
const isGreen = (pr) => pr.commits?.nodes?.[0]?.commit?.statusCheckRollup?.state === "SUCCESS";

const mayPass = (err) => TRANSIENT.test(err.message) || QUOTA_OUT.test(err.message);

// Somebody put it on hold, or it has more comments than one read holds, so a hold or this job's note could be missed.
const isHeld = (pr) => standingWaits(pr).length > 0 || pr.comments.totalCount >= 100;

// Green, queued, not on hold, and neither moved already nor at the front.
export function canGoFirst(pr) {
  return Boolean(pr?.isInMergeQueue && pr.mergeQueueEntry && !pr.mergeQueueEntry.jump && pr.mergeQueueEntry.position > 1 && isGreen(pr) && !isHeld(pr));
}

// It can go first soon: it joins the queue by itself once its required checks pass, or it's queued and an optional check
// still runs. The queue may restart just after that, so somebody has to be looking.
export function canSoonGoFirst(pr) {
  const failed = ["FAILURE", "ERROR"].includes(pr.commits?.nodes?.[0]?.commit?.statusCheckRollup?.state);
  if (failed || pr.mergeable === "CONFLICTING" || isHeld(pr)) return false;
  if (!pr.isInMergeQueue) return Boolean(pr.autoMergeRequest);
  return Boolean(pr.mergeQueueEntry && !pr.mergeQueueEntry.jump && pr.mergeQueueEntry.position > 1 && !isGreen(pr));
}

const marker = (pr) => `<!-- queue-fixes-first: ${pr.headRefOid} -->`;

// This job took this very commit out to move it, and it never went back in. The same app's other job
// (tools/rearm-merges) also takes entries out, on purpose, so the note written just before a move tells them apart.
export function leftOut(pr) {
  if (!pr || pr.isInMergeQueue || !isGreen(pr) || pr.mergeable !== "MERGEABLE" || standingWaits(pr).length || pr.comments.totalCount > 100) return false;
  const note = pr.comments.nodes.findLast((c) => c.author?.login === KEEPER && c.body.includes(marker(pr)));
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
// or, if GitHub keeps refusing, at the end. The label stays on until a later look sees the entry has jumped, because a
// call GitHub answers with an error may still have worked, and "already in the queue" doesn't say where.
export async function moveToFront(pr, { gql, sleep, log }) {
  await gql(NOTE, { id: pr.id, body: `The queue just restarted, so this fix for it goes to the front now ([the rule](${RULE})).\n${marker(pr)}` });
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
  // Trying again at every restart would send it to the end each time.
  await gql(UNLABEL, unlabel(pr));
  throw new Error(`${label(pr)} is at the end of the queue, because GitHub refused the front: ${refused}`);
}

const unlabel = (pr) => ({ id: pr.id, label: pr.labels.nodes.find((l) => l.name === LABEL).id });

// One look. Returns whether to look again: "moved" when something changed that the next look has to settle. A pull
// request GitHub refuses doesn't stop the others: `failed` collects what it said, and `tried` keeps each step to one
// try a run.
export async function look({ gql, sleep, log, now, failed = [], tried = new Set(), dryRun = false }) {
  const found = (await gql(WAITING, { q: `org:ourostack is:pr is:open label:${LABEL}` })).search.nodes
    // The search can lag behind the labels.
    .filter((pr) => pr?.labels.nodes.some((l) => l.name === LABEL));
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
    if (pr.mergeQueueEntry?.jump) await act(`${label(pr)}: it has been to the front, so its label comes off`, () => gql(UNLABEL, unlabel(pr)));
    else if (leftOut(pr)) {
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

// Looks until no fix waits or the time is up, and returns whether one still waits. A read GitHub couldn't answer is
// tried again at the next look.
export async function main(argv, { gql = realGql, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), log = console.log, now = Date.now } = {}) {
  const dryRun = argv.includes("--dry-run");
  const minutes = argv.includes("--minutes") ? Number(argv[argv.indexOf("--minutes") + 1]) : 0;
  const end = now() + minutes * 60 * 1000;
  const failed = [];
  const tried = new Set();
  let again;
  for (;;) {
    again = "waiting";
    try {
      again = await look({ gql, sleep, log, now, failed, tried, dryRun });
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
