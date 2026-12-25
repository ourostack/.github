#!/usr/bin/env node
// Cancels a closed pull request's runs that are still waiting or running: its pull_request runs, and the runs started by
// hand on its branch of the workflows the caller names (a release or deploy started there is never touched).
// Usage: GH_TOKEN=... GITHUB_REPOSITORY=owner/name GITHUB_RUN_ID=... BRANCH=... NUMBER=... CLOSED_AT=... [DISPATCHED=ci.yml,x.yml] node closed-pr.mjs [--dry-run]
import { cancelRuns, gh } from "./cancel.mjs";

// GitHub empties a run's pull_requests once its pull request merges, so the branch says whose run it is. A run made after
// the close is a reopened pull request's or one someone wants; a rerun counts from when it was rerun.
export function closedRuns(runs, { repo, ownRun, closedAt, dispatched = [] }) {
  return runs.filter((r) => r.status !== "completed" && String(r.id) !== String(ownRun) && r.head_repository?.full_name === repo
    && Date.parse(r.run_started_at ?? r.created_at) < Date.parse(closedAt)
    && (r.event === "pull_request" || (r.event === "workflow_dispatch" && dispatched.includes(r.path?.split("@")[0].split("/").at(-1)))));
}

export function run({ repo, branch, number, ownRun, closedAt, dispatched = [], dryRun = false, call = gh, log = console.log }) {
  const open = JSON.parse(call(["api", `repos/${repo}/pulls?state=open&head=${repo.split("/")[0]}:${encodeURIComponent(branch)}`]))
    .filter((p) => p.number !== number); // GitHub can still list the one that just closed
  if (open.length > 0) {
    log(`Nothing cancelled: #${open[0].number} is open from the same branch, and its runs can't be told apart.`);
    return { cancelled: 0, failed: 0 };
  }
  const runs = ["pull_request", ...(dispatched.length ? ["workflow_dispatch"] : [])].flatMap(
    (e) => JSON.parse(call(["api", `repos/${repo}/actions/runs?event=${e}&branch=${encodeURIComponent(branch)}&per_page=100`])).workflow_runs ?? [],
  );
  const done = cancelRuns(closedRuns(runs, { repo, ownRun, closedAt, dispatched }), { repo, why: "its pull request is closed", dryRun, call, log });
  log(`${done.cancelled} run${done.cancelled === 1 ? "" : "s"} of the closed pull request cancelled.`);
  return done;
}

if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href) {
  const { GITHUB_REPOSITORY: repo, BRANCH: branch, NUMBER: number, GITHUB_RUN_ID: ownRun, CLOSED_AT: closedAt, DISPATCHED = "" } = process.env;
  if (!repo || !branch || !number || !closedAt) throw new Error("GITHUB_REPOSITORY, BRANCH, NUMBER and CLOSED_AT must be set");
  const dispatched = DISPATCHED.split(",").map((w) => w.trim()).filter(Boolean);
  if (run({ repo, branch, number: Number(number), ownRun, closedAt, dispatched, dryRun: process.argv.includes("--dry-run") }).failed > 0) process.exitCode = 1;
}
