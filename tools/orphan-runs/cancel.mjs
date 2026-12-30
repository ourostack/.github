#!/usr/bin/env node
// Cancels this repository's merge_group runs whose group commit is no longer a merge-queue entry. A reformed queue
// leaves the old groups' runs going, and they hold runners (macOS ones above all) that the live groups wait for.
// It runs with the repository's own GITHUB_TOKEN (actions: write), so no personal token is involved.
// Usage: GH_TOKEN=... GITHUB_REPOSITORY=owner/name node cancel.mjs [--dry-run]
import { execFileSync } from "node:child_process";

const QUERY = `query($o:String!,$n:String!){repository(owner:$o,name:$n){mergeQueue{entries(first:100){nodes{headCommit{oid}}}}}}`;

// A run is live while some queue entry's group commit is its head. A queue with no entries proves nothing about
// groups being gone, so it leaves every run alone.
export function orphanRuns(runs, liveShas) {
  const live = new Set(liveShas.filter(Boolean));
  if (live.size === 0) return [];
  return runs.filter((r) => r.head_branch?.startsWith("gh-readonly-queue/") && !live.has(r.head_sha));
}

export function gh(args) {
  return execFileSync("gh", args, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
}

const refusal = (err) => String(err.stderr ?? err.message).trim().split("\n")[0];
const spent = (err) => /rate limit/i.test(refusal(err));
const finished = (err) => /run that is completed/.test(refusal(err));

// A cancelled run still runs its `if: always()` jobs, so it waits for a machine to run them on. Force-cancel skips those.
// Where GitHub refuses to force it, the ordinary cancel does what it can.
function stop(path, { force, call }) {
  if (force) {
    try {
      return call(["api", "-X", "POST", `${path}/force-cancel`]);
    } catch (err) {
      if (spent(err) || finished(err)) throw err;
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
      failed++;
      log(`::error title=cancel failed::${what}: ${reason}`);
    }
  }
  return { cancelled, failed };
}

// GitHub lists the newest first and a run can move to the next page while they are read, so one can turn up twice.
function mergeGroupRuns(status, { repo, call }) {
  const found = new Map();
  for (let page = 1; ; page++) {
    const answer = JSON.parse(call(["api", `repos/${repo}/actions/runs?event=merge_group&status=${status}&per_page=100&page=${page}`]));
    const runs = answer.workflow_runs ?? [];
    for (const r of runs) found.set(r.id, r);
    if (runs.length === 0 || page * 100 >= (answer.total_count ?? 0)) return [...found.values()];
  }
}

export function run({ repo, dryRun = false, call = gh, log = console.log }) {
  const [owner, name] = repo.split("/");
  // Runs first, queue second: read the other way round, an entry that joins in between has a run but no place in the queue.
  const runs = ["queued", "in_progress"].flatMap((s) => mergeGroupRuns(s, { repo, call }));
  const q = JSON.parse(call(["api", "graphql", "-f", `query=${QUERY}`, "-f", `o=${owner}`, "-f", `n=${name}`]));
  const nodes = q.data?.repository?.mergeQueue?.entries?.nodes ?? [];
  const live = nodes.map((n) => n.headCommit?.oid);
  const { cancelled, failed } = cancelRuns(orphanRuns(runs, live), { repo, why: "its merge group is gone", dryRun, call, log, force: true, runsAgain: true });
  log(`${cancelled} orphaned merge-group run${cancelled === 1 ? "" : "s"} cancelled.`);
  return { cancelled, failed };
}

// The next scheduled run does the same work, so a spent API allowance skips this one: a red check here reads as the queued
// pull request's own failure.
export function runOrSkip(options) {
  try {
    return run(options);
  } catch (err) {
    if (!spent(err)) throw err;
    (options.log ?? console.log)(`::warning title=stopped early::The next run will try again: ${refusal(err)}`);
    return { cancelled: 0, failed: 0 };
  }
}

if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href) {
  const repo = process.env.GITHUB_REPOSITORY;
  if (!repo) throw new Error("GITHUB_REPOSITORY is not set");
  if (runOrSkip({ repo, dryRun: process.argv.includes("--dry-run") }).failed > 0) process.exitCode = 1;
}
