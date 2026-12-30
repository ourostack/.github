#!/usr/bin/env node
// Cancels this repository's merge_group runs whose group commit is no longer a merge-queue entry. A reformed queue
// leaves the old groups' runs going, and they hold runners (macOS ones above all) that the live groups wait for.
// It runs with the repository's own GITHUB_TOKEN (actions: write), so no personal token is involved.
// Usage: GH_TOKEN=... GITHUB_REPOSITORY=owner/name node cancel.mjs [--dry-run]
import { execFileSync } from "node:child_process";

const QUERY = `query($o:String!,$n:String!,$b:String!,$after:String){repository(owner:$o,name:$n){mergeQueue(branch:$b){entries(first:100,after:$after){pageInfo{hasNextPage endCursor} nodes{headCommit{oid}}}}}}`;
// The ways a run can be unfinished and still take a machine later. A pending one waits for its concurrency group.
const UNFINISHED = ["queued", "in_progress", "pending"];

// The branch whose queue a run's group was in.
const queueOf = (branch) => /^gh-readonly-queue\/(.+)\/pr-\d+-/.exec(branch ?? "")?.[1];

// A run is live while some entry in its queue has its commit as the group's. A queue with no groups proves nothing about
// others being gone, so it leaves every run alone.
export function orphanRuns(runs, liveShas) {
  const live = new Map(Object.entries(liveShas).map(([branch, shas]) => [branch, new Set(shas)]));
  return runs.filter((r) => live.get(queueOf(r.head_branch))?.size && !live.get(queueOf(r.head_branch)).has(r.head_sha));
}

export function gh(args) {
  return execFileSync("gh", args, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
}

const refusal = (err) => String(err.stderr ?? err.message).trim().split("\n")[0];
const spent = (err) => /rate limit/i.test(refusal(err));
const finished = (err) => /run that is completed/.test(refusal(err));
const passing = (err) => /HTTP 5\d\d|timed? ?out|connection|connect:|TLS|\bEOF\b|no such host/i.test(refusal(err));

// A cancelled run still runs its `if: always()` jobs, so it waits for a machine to run them on. Force-cancel skips those.
// Where GitHub refuses to force it, the ordinary cancel does what it can.
function stop(path, { force, call }) {
  if (force) {
    try {
      return call(["api", "-X", "POST", `${path}/force-cancel`]);
    } catch (err) {
      if (spent(err) || finished(err) || passing(err)) throw err;
    }
  }
  return call(["api", "-X", "POST", `${path}/cancel`]);
}

// force: nobody needs what these runs' last jobs would report.
// runsAgain: a later run does whatever this one leaves, so a spent API allowance ends it instead of failing each cancel.
export function cancelRuns(runs, { repo, why, dryRun, call, log, force = false, runsAgain = false }) {
  let cancelled = 0;
  let failed = 0;
  for (const r of runs) {
    const what = `${repo} run ${r.id} (${r.name}) for ${r.head_branch}`;
    if (dryRun) {
      log(`would cancel ${what}: ${why}`);
      continue;
    }
    try {
      stop(`repos/${repo}/actions/runs/${r.id}`, { force, call });
      cancelled++;
      log(`cancelled ${what}: ${why}`);
    } catch (err) {
      if (runsAgain && spent(err)) throw err;
      const reason = refusal(err);
      // It finished after it was listed, or another cleanup is already cancelling it, so there is nothing left to cancel.
      if (finished(err)) {
        log(`${what} had already finished`);
        continue;
      }
      if (/run that is not in progress/.test(reason)) {
        log(`${what} is already stopping`);
        continue;
      }
      if (runsAgain && passing(err)) {
        log(`::warning title=cancel failed::${what}: ${reason}. The next cleanup tries again.`);
        continue;
      }
      failed++;
      log(`::error title=cancel failed::${what}: ${reason}`);
    }
  }
  return { cancelled, failed };
}

// GitHub lists the newest first. A run that starts meanwhile pushes others onto the next page, so one can turn up twice. One
// that ends pulls others onto a page already read, and the next cleanup finds those.
function mergeGroupRuns(status, { repo, call }) {
  const found = new Map();
  for (let page = 1; ; page++) {
    const answer = JSON.parse(call(["api", `repos/${repo}/actions/runs?event=merge_group&status=${status}&per_page=100&page=${page}`]));
    const runs = answer.workflow_runs ?? [];
    for (const r of runs) found.set(r.id, r);
    if (runs.length === 0 || page * 100 >= (answer.total_count ?? 0)) return [...found.values()];
  }
}

// The group commits in one branch's queue, front first.
function groupsIn(branch, { repo, call }) {
  const [owner, name] = repo.split("/");
  const shas = [];
  // No cursor on the first page: gh sends a null one as the word "null", which GitHub refuses.
  for (let after = []; ;) {
    const args = ["api", "graphql", "-f", `query=${QUERY}`, "-f", `o=${owner}`, "-f", `n=${name}`, "-f", `b=${branch}`, ...after];
    const entries = JSON.parse(call(args)).data?.repository?.mergeQueue?.entries;
    if (!entries) return [];
    shas.push(...entries.nodes.map((n) => n.headCommit?.oid).filter(Boolean));
    if (!entries.pageInfo?.hasNextPage) return shas;
    after = ["-f", `after=${entries.pageInfo.endCursor}`];
  }
}

// self: the workflow run this is, as { id, event, sha, branch }.
export function run({ repo, dryRun = false, call = gh, log = console.log, self = {} }) {
  // A restarted queue starts a cleanup for each new group at once. The last group's does the work of them all: a dozen
  // cancelling the same runs spent the repository's API allowance.
  if (self.event === "merge_group" && groupsIn(queueOf(self.branch), { repo, call }).at(-1) !== self.sha) {
    log("Left to the cleanup of the last group in the queue, or to the next scheduled one.");
    return { cancelled: 0, failed: 0 };
  }
  // Runs first, queue second: read the other way round, an entry that joins in between has a run but no place in the queue.
  const found = new Map(UNFINISHED.flatMap((s) => mergeGroupRuns(s, { repo, call })).map((r) => [r.id, r]));
  found.delete(Number(self.id));
  const runs = [...found.values()];
  const live = Object.fromEntries([...new Set(runs.map((r) => queueOf(r.head_branch)).filter(Boolean))].map((b) => [b, groupsIn(b, { repo, call })]));
  const { cancelled, failed } = cancelRuns(orphanRuns(runs, live), { repo, why: "its merge group is gone", dryRun, call, log, force: true, runsAgain: true });
  log(`${cancelled} orphaned merge-group run${cancelled === 1 ? "" : "s"} cancelled.`);
  return { cancelled, failed };
}

// The next scheduled run does the same work, so a spent API allowance or GitHub's own trouble skips this one: a red check here reads as the queued
// pull request's own failure.
export function runOrSkip(options) {
  try {
    return run(options);
  } catch (err) {
    if (!spent(err) && !passing(err)) throw err;
    (options.log ?? console.log)(`::warning title=stopped early::The next run will try again: ${refusal(err)}`);
    return { cancelled: 0, failed: 0 };
  }
}

if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href) {
  const repo = process.env.GITHUB_REPOSITORY;
  if (!repo) throw new Error("GITHUB_REPOSITORY is not set");
  const self = { id: process.env.GITHUB_RUN_ID, event: process.env.GITHUB_EVENT_NAME, sha: process.env.GITHUB_SHA, branch: process.env.GITHUB_REF_NAME };
  if (runOrSkip({ repo, self, dryRun: process.argv.includes("--dry-run") }).failed > 0) process.exitCode = 1;
}
