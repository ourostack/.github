#!/usr/bin/env node
// Cancels this repository's merge_group runs whose merge group is no longer in the queue. A reformed queue
// leaves the old groups' runs going, and they hold runners (macOS ones above all) that the live groups wait for.
// It runs with the repository's own GITHUB_TOKEN (actions: write), so no personal token is involved.
// Usage: GH_TOKEN=... GITHUB_REPOSITORY=owner/name node cancel.mjs [--dry-run]
import { execFileSync } from "node:child_process";

// The ways a run can be unfinished and still take a machine later. A pending one waits for its concurrency group.
const UNFINISHED = ["queued", "in_progress", "pending"];

const QUEUE = "gh-readonly-queue/";

// GitHub makes a branch for each group before its runs, and deletes it when the group leaves its queue.
export function orphanRuns(runs, groups) {
  const live = new Set(groups.map((g) => `${g.ref} ${g.object.sha}`));
  return runs.filter((r) => r.head_branch?.startsWith(QUEUE) && !live.has(`refs/heads/${r.head_branch} ${r.head_sha}`));
}

export function gh(args) {
  return execFileSync("gh", args, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
}

const refusal = (err) => String(err.stderr ?? err.message).trim().split("\n")[0];
const spent = (err) => /rate limit/i.test(refusal(err));
const finished = (err) => /run that is completed/.test(refusal(err));
const passing = (err) => /HTTP 5\d\d|something went wrong|stream error|timed? ?out|connection|connecting|connect:|TLS|\bEOF\b|no such host/i.test(refusal(err));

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
// that ends pulls others onto a page already read, and looking again finds those.
function mergeGroupRuns(status, { repo, call }) {
  const found = new Map();
  for (let page = 1; ; page++) {
    const answer = JSON.parse(call(["api", `repos/${repo}/actions/runs?event=merge_group&status=${status}&per_page=100&page=${page}`]));
    const runs = answer.workflow_runs ?? [];
    for (const r of runs) found.set(r.id, r);
    if (runs.length === 0 || page * 100 >= (answer.total_count ?? 0)) return [...found.values()];
  }
}

// Cleanups often run side by side, one for each group of a restarted queue. Each stops a few at random and looks again, so
// they share the runs out: a dozen that each stopped them all spent the repository's API allowance.
const AT_ONCE = 10;

// self: the ID of the workflow run this is in, which it must not stop.
export function run({ repo, dryRun = false, call = gh, log = console.log, self, random = Math.random }) {
  const tried = new Set([Number(self)]);
  const sum = { cancelled: 0, failed: 0 };
  for (let more = true; more;) {
    // Runs first, groups second: read the other way round, a group made in between has a run but no branch.
    const found = new Map(UNFINISHED.flatMap((s) => mergeGroupRuns(s, { repo, call })).map((r) => [r.id, r]));
    const groups = JSON.parse(call(["api", `repos/${repo}/git/matching-refs/heads/${QUEUE}`]));
    const left = orphanRuns([...found.values()], groups).filter((r) => !tried.has(r.id));
    const batch = dryRun ? left : left.map((r) => [random(), r]).sort(([a], [b]) => a - b).slice(0, AT_ONCE).map(([, r]) => r);
    for (const r of batch) tried.add(r.id);
    const { cancelled, failed } = cancelRuns(batch, { repo, why: "its merge group is gone", dryRun, call, log, force: true, runsAgain: true });
    sum.cancelled += cancelled;
    sum.failed += failed;
    // Looking once more finds a run that moved to a page already read while the others ended.
    more = batch.length > 0 && !dryRun;
  }
  log(`${sum.cancelled} orphaned merge-group run${sum.cancelled === 1 ? "" : "s"} cancelled.`);
  return sum;
}

// The next scheduled run does the same work, so a spent API allowance or GitHub's own trouble skips this one: a red
// check here reads as the queued pull request's own failure.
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
  if (runOrSkip({ repo, self: process.env.GITHUB_RUN_ID, dryRun: process.argv.includes("--dry-run") }).failed > 0) process.exitCode = 1;
}
