#!/usr/bin/env node
// Auto-revert: when main's ci goes red, find the pull request that broke it and revert it, so nobody has to be awake.
// (Tandem, 2026-11: one regression stayed red 793 minutes overnight; on 2026-11-19 main stayed red 90 minutes while the old
// version, which judged only the newest commit and reverted only the last one, kept saying "main is not red".)
//
//   node tools/red-main/auto-revert.mjs                 # dry run: say what it would do for every opted-in repo
//   node tools/red-main/auto-revert.mjs --apply         # verify, revert and land the revert
//   node tools/red-main/auto-revert.mjs --repo o/r      # only that repo (it must be listed in auto-revert.json, enabled or not)
//   node tools/red-main/auto-revert.mjs --self o/r      # caller-workflow mode: that repo, opted in by the caller, with its token
//   --as-of <ISO time>   replay: judge main as it stood then (runs created later are unseen, runs finishing later still running)
//   --git <dir>          read commits and files from this clone of the repo (default: a blobless clone of its own)
//   --cache <file>       keep each finished job's parsed failures, each completed run's jobs and each failed job's annotations, so a
//                        later tick reads none of them again (they never change once the run is done)
//
// Red is a verdict, not a tip. Each workflow that counts (the repo's "workflows" in auto-revert.json, or every push workflow
// but its "ignoreWorkflows") is judged by its newest COMPLETED push run on main (for a workflow in the repo's "tagRuns", its
// newest completed run dispatched on a release tag of a commit on main; for one in "bisectRuns", its runs dispatched on an
// `auto-revert/bisect-<sha>` branch inside a red range count too, by commit order): a pending or running run says nothing, a run
// cancelled or replaced by concurrency says nothing, and one whose every failure is infrastructure says nothing. A first
// attempt still running is red for each job it has already failed (markPartial), so a red is judged without waiting for the run. Main is red
// while that verdict is a code failure; a newer completed green run clears it. "Newer" is commit order on main (first parent),
// never finish time: when each push has a run of its own (no shared concurrency group), an older commit's run can finish
// after a newer one's, and its red then says nothing about main. Runs are ordered by run number (push order) and, once main
// looks red, by their commits' first-parent order in the clone. A verdict can cover several commits (runs that share a
// concurrency group test only the newest of a burst), so the culprit is found over a range:
//   1. Failures: the red run's failed jobs (latest attempt) are read from their logs: each failing test (TAP `not ok`, its
//      `location:` file and every repository file its failure text names), or, for a job with no test failure, the job and
//      the files its error lines name and its failing step's `run:` names in the workflow file at that commit (a reusable
//      workflow's job in the file its caller's job uses), with the local actions its earlier steps ran as its setup. A job with no test failure that is infrastructure (classifyFailure) is dropped, and so is a
//      job the workflow lets fail (job-level `continue-on-error: true`, or named report-only: softJobs).
//   2. Range: for each failure, the older completed runs are read until one where it didn't fail. The failure was introduced
//      by a commit after that run and up to the first run where it failed. The newest green run is read like the reds: a job
//      already red there did not begin in the range. Past the newest 8 reds (maxWalk), a failure still open is bisected
//      among the older reds down to the newest green run, a run read per halving, not "beyond the runs read".
//   3. Attribution: from the failing test file and the files its failure names (distance 0), the code is followed through its
//      runtime imports and the repository paths it names as strings (type-only imports don't count), and, from a test, what
//      it reads as text (Tandem #4096's rule) and every file added under a directory it scans, at the commit that first failed.
//      The squash-merged PR in the range whose files are closest is the culprit; a tie goes to the PR whose change touches
//      the most code names the failing assertion uses, else the newest. With
//      nothing reachable from a job's failing step, its setup is followed the same way. With
//      nothing reachable, the range's only PR is the suspect: not blamed when it changed only CI-only paths or the repository's
//      outsideRelease paths (ciOnlyCleared),
//      else decided by a cause check (6); with several, the failure is reported unattributed, and once it reproduces, a
//      `bisectRuns` workflow runs once at commits inside the range (scan), so a later tick narrows it to one PR.
//      When the failure is a test file's own, only a PR that changes that file's import graph (the file, what it imports, reads
//      or scans) is blamed; one that changed only a file the failure text names is cleared, with a line saying so.
//   4. Confirmation (flake guard): the first time a red push run (attempt 1) has a failure not yet confirmed, its failed jobs are
//      re-run once (rerunFailed), so a flake clears within minutes instead of holding main red until the next push. A re-attempt
//      goes back to pending in main's shared concurrency group and may be replaced by the next push, losing its verdict (markPartial
//      keeps the failed jobs of its previous attempt). So the workflow is also dispatched (workflow_dispatch,
//      its own group) on a throwaway branch `auto-revert/verify-<sha>` at the red run's commit. A failure is confirmed when it
//      fails again in that run, or in two main runs in a row; one that passes there is a flake and is never reverted. A row's
//      "verifyInput" gives a workflow an input that takes the failed jobs, so that run runs only those (verifyOf), as do its cause
//      check's and a bisect's runs (namedJobs; a bisect run judges only the jobs it ran), "filesInput" gives them the failing
//      tests' files too when every failure is a test in a file and the red run has ended (namedFiles; a cause check's branches
//      are named for its files, causeWf, and a bisect's name them, bisectBranch, so it judges only those), and a commit from before that input gets a whole run (dispatchAt); "verifySha"
//      dispatches it on main with the commit as an input instead of on a branch, found by its title (verifyShaOf). Only
//      confirmed culprits are reverted, and only for a failure that itself reproduced: once main's own failures (5) are
//      dropped, a culprit left with none that did is declined as a flake, each failure a line in the run's summary and in
//      the repository's flake issue ("flakeIssue" in auto-revert.json: one open issue, by title, a line added per flake). Verify branches are deleted once main has moved past them.
//   5. Guards: skip a culprit already reverted or fixed on main since the red run (a later commit names #N), whose every failure
//      is settled since (a newer commit changed its test or a file its failure names), with an open fix or
//      revert PR, or while main has been red under the repo's minRedMinutes (Tandem: 0, act on confirmation). And a failure main
//      already had is never blamed on the range (knownBefore): one a red run of the workflow (a bisect run too) failed the same
//      way at a commit before the suspect's tree, from 24 hours before the range began until now (beforeTree), or whose test the repo's flake table (its "knownFlakes" file, under "Open known flakes") names,
//      unless the culprit changed the failing test or a file its failure names. Nor is a failure blamed on the range's one
//      pull request when nothing it changed reaches the failure and it changed only existing test files and documents
//      (loneCleared). A culprit left with no failure is not reverted, and the evidence is posted on its pull request instead.
//   6. Cause check: a culprit whose failure a later main run passed at a commit that contains it (laterPass: the test ran and
//      passed), whose failure passed when its workflow ran again at the red commit, or that is blamed only as the range's one
//      pull request with nothing it changed reaching the failure, is reverted only once its workflow,
//      dispatched "causeRuns" times (5 by default) at its parent and at it (cause branches, `auto-revert/verify-<sha>-cause-<pr>-<i>-<workflow>`;
//      one run with "repeatInput" set and only the failing files with "testInput" when every failure is a test in a file, only the failed jobs with "verifyInput"), passed every time at the parent and failed at
//      it. A parent that failed it too is a race on main, and no cause found is no revert: either way an open revert of it is
//      closed, naming the runs, and the flake issue gets a line. The same check runs again before its own open revert merges.
//      A reproduced culprit picked from several pull requests (revertOnlyNamed) gets a cause check of one run at each side,
//      and is reverted when it proves the cause; otherwise it gets its issue.
// Then it opens the revert with GitHub's revertPullRequest (one per culprit, so two breaks in one range are both reverted in
// one cycle), without auto-merge, and on every tick lands its own open revert PRs whose head checks are green (the repo's
// .github/merge-checks.json `required` list when it has one; never with a failed check, unless main already fails it now
// and its culprit isn't the revert's): it turns on squash auto-merge for that head (a merge queue's way in; rearm-merges
// keeps it up to date with a base that must be), or merges it where GitHub takes no auto-merge or over a known failure.
// Neither lands a revert until each failure it is blamed for ran and passed at its head (revertProof): in its own
// pull_request run of the red run's workflow, or in that workflow dispatched there (`auto-revert/verify-<sha>`), with one
// more try when that run showed nothing, and a comment on the revert for what no try can fix. A verify run there that still
// fails one closes the revert, its data keeping the failure, so attribution passes over its culprit for it (ruledOutBy)
// while main stays red from the same commit.
// It prints the API calls it spent. Reads use READ_TOKEN when set (the caller's GITHUB_TOKEN, which can read Checks); a new issue
// uses ISSUE_TOKEN when set (the caller's GITHUB_TOKEN with issues: write); other writes, comments on pull requests among
// them, use GH_TOKEN (contents, pull-requests and actions write).

import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, posix } from "node:path";
import { createInterface } from "node:readline";
import { promisify } from "node:util";
import { pathToFileURL } from "node:url";
import { ARTIFACT_SERVICE, OWNERS, RUNNER_LOST, neverStarted } from "./red-main.mjs";
import { cleanBody } from "../rearm-merges/rearm-merges.mjs";

export const CONFIG = JSON.parse(readFileSync(new URL("./auto-revert.json", import.meta.url), "utf8"));
export const MARKER = "Opened by tools/red-main/auto-revert.mjs in ourostack/.github.";

// A failure that says nothing about the commit under test.
const INFRA_LOG = [
  RUNNER_LOST,
  ARTIFACT_SERVICE,
  /ENOTFOUND|EAI_AGAIN|ECONNRESET|ETIMEDOUT|ECONNREFUSED/,
  /could not resolve host/i,
  /no space left on device/i,
  /fatal: could not read (username|password)/i,
  /remote: (invalid username|repository not found|permission to .* denied)/i,
  /bad credentials|resource not accessible by integration|requires authentication/i,
  /unable to resolve action/i,
  /rate limit exceeded/i,
  /\b(502|503|504) (bad gateway|service unavailable|gateway time-?out)\b/i,
];
const INFRA_STEP = /^(set up job|initialize containers|complete job|post |run actions\/checkout|checkout)/i;
const INFRA_RUN = new Set(["startup_failure", "action_required", "timed_out", "cancelled", "stale"]);

// jobs: failed jobs of the latest attempt, { name, conclusion, steps: [{ name, conclusion }], log, notes, infra }.
export function classifyFailure(run, jobs) {
  if (INFRA_RUN.has(run.conclusion)) return { infra: true, reason: `run ${run.conclusion}` };
  if (!jobs.length) return { infra: true, reason: "no failed job to inspect" };
  for (const j of jobs) {
    if (["cancelled", "timed_out", "startup_failure"].includes(j.conclusion)) return { infra: true, reason: `job "${j.name}" ${j.conclusion}` };
    if (j.unreadable) return { infra: true, reason: `job "${j.name}": annotations unreadable, can't tell infra from code, not reverting` };
    if (neverStarted(j)) return { infra: true, reason: `job "${j.name}" never started (no runner assigned)` };
    const hitNote = INFRA_LOG.find((re) => re.test(j.notes ?? ""));
    if (hitNote) return { infra: true, reason: `job "${j.name}" annotation matches ${hitNote}` };
    if (j.infra) return { infra: true, reason: `job "${j.name}" is annotated title=infra: ${j.infra}` };
    const failedSteps = (j.steps ?? []).filter((s) => s.conclusion === "failure");
    if (!failedSteps.length) return { infra: true, reason: `job "${j.name}" failed with no failed step (runner lost)` };
    const bad = failedSteps.find((s) => INFRA_STEP.test(s.name));
    if (bad) return { infra: true, reason: `job "${j.name}" failed in "${bad.name}"` };
    const hit = INFRA_LOG.find((re) => re.test(j.log ?? ""));
    if (hit) return { infra: true, reason: `job "${j.name}" log matches ${hit}` };
  }
  return { infra: false };
}

// An open PR that already reverts or fixes the red PR (or is this tool's own revert of it).
export function fixPrOpen(openPrs, pr, sha) {
  const n = pr.number;
  const short = (sha ?? "").slice(0, 7);
  const refs = new RegExp(`(^|[^0-9])#${n}([^0-9]|$)${short ? `|${short}` : ""}`);
  return openPrs.find((o) => o.head?.ref?.startsWith(`revert-${n}-`) || (/^revert\b|\b(fix|fixes|repair)\b/i.test(o.title ?? "") && refs.test(`${o.title}\n${o.body ?? ""}`)));
}

// An open fixes-main pull request whose title or body names one of `failures`' test files or jobs: a fix in flight, which a
// revert or a scan would race (a consuming app's lane was fixing a Windows journey when auto-revert first could see it).
export function fixForFailure(openPrs, failures) {
  const names = failures.flatMap((f) => [f.file, f.job]).filter(Boolean);
  return (openPrs ?? []).find((o) => (o.labels ?? []).some((l) => l.name === "fixes-main") && names.some((n) => `${o.title}\n${o.body ?? ""}`.includes(n)));
}

// An open fixes-main pull request that links one of `ids`, the runs a failure failed in: a consuming app's fixes link a run
// of main's red streak, and a bisect for a red already being fixed by hand is waste (2026-12-04).
export function fixForRuns(openPrs, ids) {
  const want = new Set(ids.map(String));
  return (openPrs ?? []).find((o) => (o.labels ?? []).some((l) => l.name === "fixes-main") && [...`${o.title}\n${o.body ?? ""}`.matchAll(/\/actions\/runs\/(\d+)/g)].some((m) => want.has(m[1])));
}

// A commit on main after the red run that names #N (a fix forward or a revert of it): the culprit is already handled.
export function fixLanded(later, n) {
  const re = new RegExp(`(^|[^0-9])#${n}([^0-9]|$)`);
  return later.find((c) => re.test(`${c.subject}\n${c.body ?? ""}`));
}

const ms = (t) => new Date(t).getTime();
const short = (sha) => String(sha).slice(0, 9);
const hhmm = (t) => new Date(t).toISOString().slice(11, 16) + "Z";

// A run of a workflow the repo lists in auto-revert.json's "ignoreWorkflows" (its file name without .yml, or its name) is not read at all.
export function ignored(run, ignore) {
  return ignore.includes(stem(run)) || ignore.includes(run.name);
}
const stem = (run) => String(run.path ?? "").split("@")[0].split("/").pop().replace(/\.ya?ml$/, "");

export const PAGE = 50;
export const MAX_PAGES = 6;

// A release tag, vX.Y.Z: the ref a `tagRuns` workflow's main runs are dispatched on.
export const RELEASE_TAG = /^v\d+\.\d+\.\d+$/;
// The branch a `bisectRuns` workflow dispatches itself on, at a commit on main inside a red range, to find the commit that
// broke it: `auto-revert/bisect-<sha>`.
export const BISECT = "auto-revert/bisect-";

// Main's push runs of the workflows that count, newest first, back to each one's newest completed green run (or MAX_PAGES).
// With `workflows`, each is read from its own list; otherwise every push run, less `ignore`. A workflow in `tagRuns` (also
// listed in `workflows`) has no push runs: its main runs are dispatched on the release tag of a commit on main (Tandem's
// Mac guards, started on each promoted release), so its workflow_dispatch runs on a release tag are read instead, each
// judging its tag's commit like a push run. A workflow in `bisectRuns` (also in `workflows`) runs on some of main's commits
// only (a shared concurrency group: a burst of merges, one run), and bisects a red range itself: its workflow_dispatch runs
// on a `BISECT` branch at a commit inside the range are read too, one page, marked `bisect`. They judge their commits like
// push runs once runs are in commit order (check), so a red range narrows to the one commit that broke it.
export async function readHistory(repo, get, { workflows = null, ignore = [], tagRuns = [], bisectRuns = [], probed = [], asOf = null, perPage = PAGE, maxPages = MAX_PAGES } = {}) {
  const created = asOf ? `&created=${encodeURIComponent(`<=${new Date(asOf).toISOString()}`)}` : "";
  const stemOf = (w) => w.replace(/\.ya?ml$/, "");
  const lists = workflows?.length ? workflows.map((w) => ({ base: `/repos/${repo}/actions/workflows/${/\.ya?ml$/.test(w) ? w : `${w}.yml`}/runs`, tags: tagRuns.includes(stemOf(w)) })) : [{ base: `/repos/${repo}/actions/runs`, tags: false }];
  let all = [];
  // The workflow files on the default branch at HEAD, read once, only when some workflow has no green run yet (a green main
  // costs no read): a workflow whose file is gone can never run on main again, so its last run can't describe main. gatefold's
  // real-unfold.yml moved into app.yml (#776), and its last push run, red over a lost runner, stayed Real unfold's verdict
  // (run 46562478005, 2026-12-01). Not when replaying the past, when the file may still have been there; a list that can't
  // be read drops nothing.
  let live;
  const gone = (r) => live && /^\.github\/workflows\//.test(r.path ?? "") && !live.has(String(r.path).split("@")[0]);
  const greenAll = (runs) => [...groupBy(runs, wfKey).values()].every((rs) => rs.some(isGreen));
  for (const { base, tags } of lists) {
    // This list's own runs: a workflow's list ends at its own newest green, whatever another workflow's list found. Judged
    // over every list read so far, one red workflow sent each list after it to maxPages, 5 pages of 50 runs each for nothing.
    let own = [];
    for (let page = 1; page <= maxPages; page++) {
      const body = await get(`${base}?${tags ? "event=workflow_dispatch" : "branch=main&event=push"}&per_page=${perPage}&page=${page}${created}`);
      const got = (body.workflow_runs ?? []).filter((r) => !tags || RELEASE_TAG.test(String(r.head_branch ?? ""))).map((r) => replay(r, asOf)).filter((r) => r && !ignored(r, ignore) && !gone(r));
      all.push(...got);
      own.push(...got);
      if (live === undefined && !asOf && all.length && !greenAll(all)) {
        live = await workflowFiles(repo, get);
        all = all.filter((r) => !gone(r));
        own = own.filter((r) => !gone(r));
      }
      const done = own.length > 0 && greenAll(own);
      if (done || (body.workflow_runs ?? []).length < perPage) break;
    }
  }
  // Each bisect workflow's probe runs (this tool's verify, cause-check and bisect dispatches) queued or running, read from the
  // same list, and each `probed` one's (verifyInput's, whose bisect runs may be off): the repo's maxProbes caps them.
  const probing = new Map();
  for (const w of (workflows ?? []).filter((x) => bisectRuns.includes(stemOf(x)) || probed.includes(stemOf(x)))) {
    const body = await get(`/repos/${repo}/actions/workflows/${/\.ya?ml$/.test(w) ? w : `${w}.yml`}/runs?event=workflow_dispatch&per_page=${perPage}&page=1${created}`);
    const listed = (body.workflow_runs ?? []).map((r) => replay(r, asOf)).filter(Boolean);
    for (const r of listed.filter((x) => x.status !== "completed" && /^auto-revert\/(verify|bisect)-/.test(String(x.head_branch ?? "")))) probing.set(wfKey(r), (probing.get(wfKey(r)) ?? 0) + 1);
    if (bisectRuns.includes(stemOf(w))) all.push(...listed.filter((r) => String(r.head_branch ?? "").startsWith(BISECT)).map((r) => ({ ...r, bisect: true })));
  }
  all.probing = probing;
  return all;
}
// The paths of the workflow files on the default branch at HEAD, or null when they can't be read (a refusal for the quota
// ends the tick instead).
export async function workflowFiles(repo, get) {
  try {
    const items = await get(`/repos/${repo}/contents/.github/workflows`);
    return Array.isArray(items) ? new Set(items.filter((x) => x.type === "file").map((x) => x.path)) : null;
  } catch (e) {
    if (isRateLimit(e)) throw e;
    return null;
  }
}
const wfKey = (r) => r.workflow_id ?? r.name;
// Newest first: by the commits' first-parent order on main when `order` (sha -> position, larger is newer) knows both, else
// by run number (push order), then creation.
const newestFirst = (order) => (a, b) => {
  const pa = order?.get(a.head_sha), pb = order?.get(b.head_sha);
  if (pa !== undefined && pb !== undefined && pa !== pb) return pb - pa;
  return (b.run_number ?? 0) - (a.run_number ?? 0) || ms(b.created_at) - ms(a.created_at);
};
const isGreen = (r) => r.status === "completed" && (r.conclusion === "success" || r.recovered === true);
// As of `asOf`: a run created later doesn't exist yet; one that finished later is still running.
function replay(r, asOf) {
  if (!asOf) return r;
  const t = ms(asOf);
  if (ms(r.created_at) > t) return null;
  if (r.status === "completed" && ms(r.updated_at) > t) return { ...r, status: "in_progress", conclusion: null, run_attempt: 1 };
  return r;
}
function groupBy(xs, key) {
  const m = new Map();
  for (const x of xs) m.set(key(x), [...(m.get(key(x)) ?? []), x]);
  return m;
}

// A job that stands for its whole workflow: it passes only when every required job of the run passed, an in-run retry of a
// cancelled shard included (gatefold#557, #563). GitHub still ends such a run `cancelled`, because one job it retried was.
const GATE_JOB = /^(Real unfold$|Full suite passed on tree )/;
const NO_VERDICT = new Set(["cancelled", "skipped", "stale", "neutral", "action_required", "startup_failure"]);
// A run cancelled after it started (by hand, or by a lane making room) still judged the jobs it finished: when one of them
// failed it is a red verdict for those jobs (`partial`). Only cancelled runs newer than their workflow's newest green, that
// ran at least 3 minutes, are looked at (a run replaced while it waited never started).
// A completed run's jobs list (every job completed) and a failed job's annotations never change, so --cache keeps them: a tick
// every few minutes while main is red read the same ones each time, a fifth of the repository's hourly quota (2026-11-26).
const NOISE = ["url", "html_url", "node_id", "run_url", "check_run_url", "labels", "annotations"];
// A run still going whose updated_at is the one its list was read at has no job newer: the list is read again only when the run changes.
const jobKept = (cache, run, attempt, page) => {
  const key = `${run.id}/${attempt}/${page}`;
  const going = cache?.running?.[key];
  return cache?.runJobs?.[key] ?? cache?.live?.get(key) ?? (going && run.updated_at && going.at === run.updated_at ? going.jobs : undefined);
};
// Every job of a run's attempt, kept as REST's pages of 100 would be (an empty last page when it ends on a full one).
const keepPages = (cache, run, attempt, jobs) => {
  for (let page = 1; page === 1 || (page - 1) * 100 <= jobs.length; page++) keepJobs(cache, run, attempt, page, jobs.slice((page - 1) * 100, page * 100));
};
function keepJobs(cache, run, attempt, page, jobs) {
  const key = `${run.id}/${attempt}/${page}`;
  cache?.live?.set(key, jobs);
  if (cache && run.status !== "completed" && attempt === (run.run_attempt ?? 1) && run.updated_at) (cache.running ??= {})[key] = { at: run.updated_at, jobs: jobs.map((j) => Object.fromEntries(Object.entries(j).filter(([k]) => !NOISE.includes(k)))) };
  // A run still going can list only finished jobs while later ones aren't created yet, so only a finished run's list is kept.
  // An empty page past the first is kept too: a run of exactly 100 jobs ends on one, and allJobs reads it.
  if (cache && (jobs.length || page > 1) && jobs.every((j) => j.status === "completed") && (run.status === "completed" || attempt < (run.run_attempt ?? 1))) {
    (cache.runJobs ??= {})[key] = jobs.map((j) => Object.fromEntries(Object.entries(j).filter(([k]) => !NOISE.includes(k))));
  }
}

// A run's jobs are its check suite's check runs, read with GraphQL (`a.query`, the caller's GITHUB_TOKEN), so the reads
// leave the repository's REST quota, which every workflow there shares: a consuming app's judging run made 612 REST
// calls, 420 of them runs' job lists (2026-12-04). A check run's databaseId is its job's id, so its log is read as before.
// RUNS_A_QUERY runs a query, each its latest attempt's jobs (LATEST: a re-run job's newest check run), 100 a page; the steps
// and annotations only of the jobs that ended red (classifyFailure and runFailures read them), RED_A_QUERY a query.
// A job keeps its check run's node id (`check_id`) for a read of its steps later (jobSteps).
const RUNS_A_QUERY = 20;
const RED_A_QUERY = 40;
const RED_JOB = new Set(["failure", "timed_out", "cancelled", "startup_failure"]);
const CHECK_RUN = "id databaseId name status conclusion startedAt completedAt";
const RUN_JOBS = `query($ids: [ID!]!) { nodes(ids: $ids) { ... on WorkflowRun { id checkSuite { checkRuns(first: 100, filterBy: {checkType: LATEST}) { pageInfo { hasNextPage endCursor } nodes { ${CHECK_RUN} } } } } } }`;
// The next page of each run's check runs, RUNS_A_QUERY runs a query, one alias each (their cursors differ).
const moreJobs = (pages) => `query { ${pages.map(({ id, after }, i) => `r${i}: node(id: ${JSON.stringify(id)}) { ... on WorkflowRun { checkSuite { checkRuns(first: 100, after: ${JSON.stringify(after)}, filterBy: {checkType: LATEST}) { pageInfo { hasNextPage endCursor } nodes { ${CHECK_RUN} } } } } }`).join(" ")} }`;
const JOB_DETAIL = `query($ids: [ID!]!, $notes: Boolean!) { nodes(ids: $ids) { ... on CheckRun { id steps(first: 100) { nodes { name number status conclusion startedAt completedAt } } annotations(first: 100) @include(if: $notes) { nodes { annotationLevel title message path } } } } }`;
const lower = (s) => (s ? String(s).toLowerCase() : null);
const stepOf = (s) => ({ name: s.name, number: s.number, status: lower(s.status), conclusion: lower(s.conclusion), started_at: s.startedAt ?? null, completed_at: s.completedAt ?? null });
const checkJob = (c) => ({ id: c.databaseId, check_id: c.id, name: c.name, status: lower(c.status), conclusion: lower(c.conclusion), started_at: c.startedAt ?? null, completed_at: c.completedAt ?? null });
// Each job's steps (and, with `notes`, its annotations in REST's shape), read by its check run's node id, in place. A job
// GraphQL doesn't answer for throws: a red job without its steps would read as a runner lost (classifyFailure).
async function detail(a, jobs, notes) {
  for (let i = 0; i < jobs.length; i += RED_A_QUERY) {
    const part = jobs.slice(i, i + RED_A_QUERY);
    const got = new Map(((await a.query(JOB_DETAIL, { ids: part.map((j) => j.check_id), notes })).nodes ?? []).filter(Boolean).map((n) => [n.id, n]));
    for (const j of part) {
      const n = got.get(j.check_id);
      if (!n) throw new Error(`GraphQL has no check run ${j.check_id} (job ${j.id})`);
      j.steps = (n.steps?.nodes ?? []).map(stepOf);
      if (notes) j.annotations = (n.annotations?.nodes ?? []).map((x) => ({ annotation_level: lower(x.annotationLevel), title: x.title, message: x.message, path: x.path }));
    }
  }
}
// A query GitHub's gateway gave up on (HTTP 502 or 504: a batch too big to answer in time) is tried again in halves, down to
// one item; three judging-run reads of a consuming app fell back to REST that way on 2026-12-04.
async function halves(items, read) {
  try {
    return await read(items);
  } catch (e) {
    if (items.length < 2 || !/HTTP 50[24]\b/.test(e.message)) throw e;
    const mid = items.length >> 1;
    return [...(await halves(items.slice(0, mid), read)), ...(await halves(items.slice(mid), read))];
  }
}
// Runs' latest attempts' jobs, in REST's shape, by run id: one query per RUNS_A_QUERY runs, and their pages past 100 as many
// at a time (a consuming app's ci runs have 125 jobs: a query a run for its second page made most of a judging run's 678
// GraphQL reads, 2026-12-04).
export async function queryJobs(a, runs) {
  const out = new Map();
  for (let i = 0; i < runs.length; i += RUNS_A_QUERY) {
    const part = runs.slice(i, i + RUNS_A_QUERY);
    const first = await halves(part, async (rs) => {
      const nodes = new Map(((await a.query(RUN_JOBS, { ids: rs.map((r) => r.node_id) })).nodes ?? []).filter(Boolean).map((n) => [n.id, n]));
      return rs.map((r) => [r, nodes.get(r.node_id)?.checkSuite?.checkRuns]);
    });
    let open = first.filter(([, page]) => page).map(([r, page]) => ({ r, page, jobs: page.nodes.map(checkJob) }));
    for (let more = 0; more < 9; more++) {
      const next = open.filter((x) => x.page.pageInfo?.hasNextPage);
      if (!next.length) break;
      const got = await halves(next, async (xs) => {
        const data = await a.query(moreJobs(xs.map((x) => ({ id: x.r.node_id, after: x.page.pageInfo.endCursor }))));
        return xs.map((x, k) => [x, data?.[`r${k}`]?.checkSuite?.checkRuns]);
      });
      for (const [x, page] of got) {
        x.page = page ?? { pageInfo: { hasNextPage: true }, nodes: [], cut: true };
        x.jobs.push(...x.page.nodes.map(checkJob));
      }
      open = open.filter((x) => !x.page.cut);
    }
    // Only a whole list: a run whose pages GraphQL stopped answering, or past ten, is read by REST (runJobs).
    for (const x of open) if (!x.page.pageInfo?.hasNextPage) out.set(x.r.id, x.jobs);
  }
  await detail(a, [...out.values()].flat().filter((j) => RED_JOB.has(j.conclusion)), true);
  return out;
}
// GraphQL's answer, or null where it refused for anything but the rate limit (a token that can't read Checks): REST reads
// those jobs as before.
async function orRest(read) {
  try {
    return await read();
  } catch (e) {
    if (isRateLimit(e)) throw e;
    console.log(`  jobs read by REST: GraphQL refused (${String(e.message).slice(0, 120)})`);
    return null;
  }
}
// Reads the latest attempt's jobs of each run not yet kept (`a.query` and the run's node id), and keeps them as REST's pages
// would be (keepJobs), so allJobs reads them without a call. A run with neither is read by REST (runJobs).
export async function prefetchJobs(a, cache, runs) {
  if (!a?.query || !cache) return;
  const need = [...new Map(runs.filter((r) => r?.node_id && !jobKept(cache, r, r.run_attempt ?? 1, 1)).map((r) => [r.id, r])).values()];
  if (!need.length) return;
  const got = await orRest(() => queryJobs(a, need));
  if (!got) return;
  for (const r of need) {
    const jobs = got.get(r.id);
    if (jobs) keepPages(cache, r, r.run_attempt ?? 1, jobs);
  }
}
// The steps of jobs that were read without them (GraphQL reads only a red job's), in place; a refused read leaves them
// unread, and no pass is read from a job without its steps (passIn).
export async function jobSteps(a, jobs) {
  const bare = jobs.filter((j) => !j.steps && j.check_id);
  if (bare.length && a?.query) await orRest(() => detail(a, bare, false));
}

// `reader`: the API (a.get, and a.query for GraphQL), or a REST get function.
export async function runJobs(reader, cache, repo, run, { attempt = run.run_attempt ?? 1, page = 1 } = {}) {
  const a = typeof reader === "function" ? { get: reader } : reader;
  const get = (p) => a.get(p);
  const kept = jobKept(cache, run, attempt, page);
  if (kept) return kept;
  if (attempt === (run.run_attempt ?? 1) && run.node_id && a.query) {
    const jobs = (await orRest(() => queryJobs(a, [run])))?.get(run.id);
    if (jobs) {
      keepPages(cache, run, attempt, jobs);
      return jobs.slice((page - 1) * 100, page * 100);
    }
  }
  const path = attempt === (run.run_attempt ?? 1) ? `filter=latest&per_page=100&page=${page}` : `per_page=100&page=${page}`;
  const base = `/repos/${repo}/actions/runs/${run.id}/${attempt === (run.run_attempt ?? 1) ? "" : `attempts/${attempt}/`}jobs?`;
  let jobs;
  try {
    jobs = (await get(base + path)).jobs ?? [];
  } catch (e) {
    // A page of 100 jobs can be too much for GitHub to answer: Tandem's ci run 46081699643, re-run to 129 jobs, gave HTTP 502
    // on every read of it for 25 minutes (2026-11-27), and each tick failed. The same page is read as two pages of 50.
    if (!/HTTP 5\d\d/.test(e.message)) throw e;
    const half = (k) => get(base + path.replace(/per_page=100&page=\d+/, `per_page=50&page=${k}`)).then((r) => r.jobs ?? []);
    jobs = await half(2 * page - 1);
    if (jobs.length === 50) jobs = [...jobs, ...(await half(2 * page))];
  }
  keepJobs(cache, run, attempt, page, jobs);
  return jobs;
}
// Every page of a run's jobs. One page is 100 jobs, and a consuming app's main runs have 200: one failed four test jobs,
// all on page 2, so the first page alone read "no failed job", called the red infrastructure and re-ran it (2026-11-28).
// Ten pages bound a runaway listing.
export async function allJobs(reader, cache, repo, run, opts = {}) {
  const jobs = [];
  for (let page = 1; page <= 10; page++) {
    const got = await runJobs(reader, cache, repo, run, { ...opts, page });
    jobs.push(...got);
    if (got.length < 100) break;
  }
  return jobs;
}
// Runs' job-list pages and failed jobs' parsed logs kept across ticks. At 100 pages (50 runs of over 100 jobs) and 400 parsed
// jobs, a consuming app's red main of 47 failures and its bisect runs pushed out what the tick before read, so every tick read
// them again: 206 logs and 678 GraphQL reads in 20 minutes (2026-12-04).
const RUN_JOBS_KEPT = 1000;
const JOBS_KEPT = 2000;
const NOTES_KEPT = 1500;

// A first attempt still running is a red verdict for each job it already failed: those jobs are judged now, not when its
// slowest unrelated job ends (2026-11-28: a consuming app's ci failed its test jobs early and stayed in progress 31 more
// minutes behind a job that waits on a Mac pass, and its verify run waited for all of it). A job still running says nothing.
export async function markPartial(repo, runs, reader, order = null, cache = null, asOf = null) {
  const groups = [...groupBy(runs, wfKey).values()].map((rs) => [...rs].sort(newestFirst(order)));
  // The runs read below (each workflow's down to its newest green, at their latest attempt), in as few reads as GraphQL takes.
  const latest = (r) => (r.run_attempt ?? 1) === 1 && (r.bisect || r.status !== "completed" || (r.conclusion === "cancelled" && ms(r.updated_at) - ms(r.run_started_at ?? r.created_at) >= 3 * 60000));
  const green = (r) => isGreen(r) && !r.bisect;
  const upToGreen = (g) => g.slice(0, g.findIndex(green) < 0 ? g.length : g.findIndex(green));
  await prefetchJobs(reader, cache, groups.flatMap(upToGreen).filter(latest));
  for (const sorted of groups) {
    for (const r of sorted) {
      // A bisect run judges only the jobs it ran: dispatched with the red run's failed jobs (verifyInput), it skips the rest,
      // and says nothing of their failures (unjudged), so one that passed is never the workflow's green (verdicts).
      if (r.bisect) {
        r.judged = new Set((r.jobs = await allJobs(reader, cache, repo, r)).filter((j) => j.status === "completed" && !["skipped", "cancelled"].includes(j.conclusion)).map((j) => jobKey(j.name)));
        r.judgedFiles = branchFiles(r.head_branch);
      }
      if (green(r)) break;
      // A main run someone re-attempted goes back to pending in main's group and is usually replaced, losing its verdict: its
      // previous attempt's failed jobs still stand.
      if ((r.run_attempt ?? 1) > 1 && (r.status !== "completed" || r.conclusion === "cancelled")) {
        r.jobs = await allJobs(reader, cache, repo, r, { attempt: r.run_attempt - 1 });
        r.partial = r.jobs.some((j) => j.conclusion === "failure");
        continue;
      }
      if (r.status !== "completed") {
        r.jobs = (await allJobs(reader, cache, repo, r)).map((j) => (asOf && j.completed_at && ms(j.completed_at) > ms(asOf) ? { ...j, status: "in_progress", conclusion: null } : j));
        const failed = r.jobs.filter((j) => j.status === "completed" && j.conclusion === "failure");
        r.partial = failed.length > 0;
        r.pending = new Set(r.jobs.filter((j) => j.status !== "completed").map((j) => jobKey(j.name)));
        r.failedAt = failed.map((j) => j.completed_at).filter(Boolean).sort()[0];
        continue;
      }
      if (r.conclusion !== "cancelled" || ms(r.updated_at) - ms(r.run_started_at ?? r.created_at) < 3 * 60000) continue;
      r.jobs = await allJobs(reader, cache, repo, r);
      r.partial = r.jobs.some((j) => j.conclusion === "failure");
      // Cancelled, yet its gate job passed and no job failed: the retry covered the cancelled job, so the run is green.
      r.recovered = !r.partial && r.jobs.some((j) => GATE_JOB.test(j.name) && j.conclusion === "success");
    }
  }
  return runs;
}

// Per workflow, newest first (commit order with `order`, see newestFirst): its verdict is its newest completed run that has
// one. Returns [{ workflow, state: "green" | "red" | "none", reds: [newest red, the red before it, ...], green }].
export function verdicts(runs, order = null) {
  const out = [];
  for (const rs of groupBy(runs, wfKey).values()) {
    const sorted = [...rs].sort(newestFirst(order));
    const v = { workflow: sorted[0].name, state: "none", reds: [], green: null };
    for (const r of sorted) {
      if (r.partial) {
        v.reds.push(r);
        continue;
      }
      if (r.status !== "completed") continue;
      if (NO_VERDICT.has(r.conclusion) && !r.partial && !r.recovered) continue;
      // A passed bisect run is a step of a failure's walk, for the jobs it ran (markPartial's `judged`), not a green; with no
      // red above it, it says nothing.
      if (r.judged && r.conclusion === "success") {
        if (v.reds.length) v.reds.push(r);
        continue;
      }
      if (r.conclusion === "success" || r.recovered) {
        v.green = r;
        break;
      }
      v.reds.push(r);
    }
    v.state = v.reds.length ? "red" : v.green ? "green" : "none";
    out.push(v);
  }
  return out;
}

// --- Failures, from a job's log --------------------------------------------------------------------------------------

const STAMP = /^\uFEFF?\d{4}-\d\d-\d\dT[\d:.]+Z ?/;
const ANSI = /\x1b\[[0-9;]*[A-Za-z]/g;
const PATHISH = /(?:[A-Za-z]:)?[\w@.+~\-\/\\]*[\w\-]\.(?:[cm]?[jt]sx?|json|swift|cs|ps1|psm1|sh|ya?ml|css|html|md|py|go|rs|kt|java|c|cc|cpp|h|m|mm|xml|plist|txt|toml|sql)\b/g;
const BLOCK_LINES = 400;

/** What parseLog reads; a cached parse from another version is read again (2: a list judge's cases, #482). */
export const PARSE_VERSION = 2;

// One job's log lines -> { tests: [{ name, location, text }], errors: [line] }: node:test's TAP `not ok` blocks with their
// YAML (location, error), and, for jobs without them, the error lines near the end.
export async function parseLog(lines) {
  const tests = [];
  const tail = [];
  let cur = null;
  for await (const raw of lines) {
    const line = String(raw).replace(STAMP, "").replace(ANSI, "").replace(/\r$/, "");
    if (cur) {
      if (cur.indent === null && /^\s*---\s*$/.test(line)) {
        cur.indent = /^\s*/.exec(line)[0];
        continue;
      }
      if ((cur.indent !== null && line === `${cur.indent}...`) || /^\s*(not )?ok \d+ - /.test(line) || /^\s*# Subtest: /.test(line)) {
        tests.push(cur);
        cur = null;
      } else {
        const loc = /^\s*location: '(.+?)'\s*$/.exec(line);
        if (loc) cur.location = loc[1];
        else if (cur.lines < BLOCK_LINES) {
          cur.text += line.slice(0, 1000) + "\n";
          cur.lines++;
        }
        continue;
      }
    }
    const nok = /^\s*not ok \d+ - (.+?)(\s+# .*)?$/.exec(line);
    if (nok) {
      cur = { name: nok[1].trim(), location: null, text: "", lines: 0, indent: null };
      continue;
    }
    // A known-failing list's judge (Tandem's scripts/window-engine-tests.ts --block-unlisted, main's WebKit burst): each
    // case it fails is its own error line, "<engine> failed <file>[:<case>], which <list> doesn't list: <message>", in a job
    // with no TAP of its own. Each is a failing test, so a burst that stays red over several merges' breaks traces each case
    // to the merge that began it. Keyed by the job's step, they were one failure "beyond the runs read", and #5684's two
    // cases were never reverted (Tandem, 2026-11-25).
    const listed = /##\[error\](\w+) failed (\S+?\.(?:test|spec)\.[cm]?[jt]sx?)(?::(.+?))?, which \S+ doesn't list: ?(.*)$/.exec(line);
    if (listed) {
      tests.push({ name: (listed[3] ?? listed[2]).trim(), location: listed[2], text: `${listed[1]}: ${listed[4]}`.slice(0, 1000) });
      continue;
    }
    if (/##\[error\]|\berror\b|\bfail(ed|ure)?\b|✖|AssertionError/i.test(line)) {
      tail.push(line.slice(0, 1000));
      if (tail.length > 200) tail.shift();
    }
  }
  if (cur) tests.push(cur);
  // A subtest's failure fails its parent too: keep the innermost (the parent has the same location or none).
  return { tests: tests.map(({ name, location, text }) => ({ name, location, text })), errors: tail };
}

// Repository files a text names: each path-like token matched by its longest suffix that is a file of the tree.
export function mentions(text, files) {
  const out = new Set();
  for (const m of String(text).matchAll(PATHISH)) {
    const p = m[0].replace(/\\/g, "/").replace(/^file:\/+/, "/");
    if (p.includes("node_modules/")) continue;
    const parts = p.split("/").filter(Boolean);
    for (let i = 0; i < parts.length; i++) {
      const c = parts.slice(i).join("/");
      if (files.has(c)) {
        out.add(c);
        break;
      }
    }
  }
  return [...out];
}

// The workflow step a failed job failed in, as the workflow file has it at that commit: the files its `run:` names (the
// script it runs) are where a job failure with no failing test starts. Steps are matched by name ("Run <command>" when unnamed).
export function stepBlock(yml, step) {
  const lines = String(yml ?? "").split("\n");
  const at = stepAt(lines, step);
  if (!at) return "";
  const out = [lines[at.i]];
  for (let k = at.i + 1; k < lines.length; k++) {
    const ind = /^\s*/.exec(lines[k])[0].length;
    if (lines[k].trim() && (ind < at.indent || (ind === at.indent && lines[k].trim().startsWith("- ")))) break;
    out.push(lines[k]);
  }
  return out.join("\n");
}
function stepAt(lines, step) {
  for (let i = 0; i < lines.length; i++) {
    const m = /^(\s*)- (?:name: (.+)|run: (.+))$/.exec(lines[i]);
    if (!m) continue;
    const name = (m[2] ?? `Run ${m[3]}`).trim().replace(/^(["'])(.*)\1$/, "$2");
    if (name === step || (m[3] && step.startsWith("Run ") && m[3].trim().startsWith(step.slice(4).trim()))) return { i, indent: m[1].length };
  }
  return null;
}

// Each job of a workflow: its id, its `name:` and its lines.
export function jobBlocks(yml) {
  const lines = String(yml ?? "").split("\n");
  const start = lines.findIndex((l) => /^jobs:\s*$/.test(l));
  const out = [];
  if (start < 0) return out;
  let jobIndent = null;
  for (const line of lines.slice(start + 1)) {
    const indent = /^ */.exec(line)[0].length;
    if (line.trim() && !/^\s*#/.test(line)) {
      if (indent === 0) break;
      jobIndent ??= indent;
      if (indent === jobIndent) {
        out.push({ id: /^\s*([\w-]+):/.exec(line)?.[1] ?? null, name: null, keyIndent: null, lines: [line] });
        continue;
      }
      const job = out.at(-1);
      if (job) {
        job.keyIndent ??= indent;
        const name = indent === job.keyIndent && /^\s*name:\s*(.+?)\s*$/.exec(line);
        if (name) job.name = name[1].replace(/^(["'])(.*)\1$/, "$2");
      }
    }
    out.at(-1)?.lines.push(line);
  }
  return out;
}

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
// Whether a run's job name `n` is workflow job `b` (jobBlocks): its id or `name:` exactly; a matrix job's static name and
// " (…)"; or its `name:` template, each `${{ matrix.<key> }}` one of the key's listed values (else any text), when the
// template has words of its own (`${{ matrix.name }}` alone could be any job). A reusable workflow's job ("stage / build")
// is its caller's.
export function isJob(n, b) {
  const caller = n.indexOf(" / ");
  if (caller >= 0) n = n.slice(0, caller);
  if (n === b.id || n === b.name) return true;
  const x = b.name ?? b.id;
  if (!x) return false;
  if (!x.includes("${{")) return Boolean(matrixOf(b)) && n.startsWith(`${x} (`);
  const parts = x.split(/\$\{\{.*?\}\}/);
  if (!parts.some((p) => /[A-Za-z0-9]/.test(p))) return false;
  const m = matrixOf(b);
  const exprs = [...x.matchAll(/\$\{\{\s*(.*?)\s*\}\}/g)].map((e) => {
    const key = /^matrix\.([\w-]+)$/.exec(e[1])?.[1];
    const vs = key && m?.get(key);
    return vs?.length ? `(?:${vs.map(escapeRe).join("|")})` : ".*?";
  });
  return new RegExp(`^${parts.map((p, i) => escapeRe(p) + (exprs[i] ?? "")).join("")}$`).test(n);
}

// A job's matrix (`strategy:` → `matrix:`): its direct keys' listed values (`[a, b]` or a block list), or null with no matrix.
// A key that `include:` also sets, or whose values are an expression, is left out: any value can come of it.
function matrixOf(b) {
  if (!b.lines.some((l) => new RegExp(`^ {${b.keyIndent}}strategy:`).test(l))) return null;
  const at = b.lines.findIndex((l) => /^\s+matrix:(?:\s|$)/.test(l));
  if (at < 0) return null;
  // A matrix given whole on its line (an expression, a flow map): a matrix, with no value known.
  if (!/^\s+matrix:\s*(?:#.*)?$/.test(b.lines[at])) return new Map();
  const top = /^ */.exec(b.lines[at])[0].length;
  const rows = [];
  for (const l of b.lines.slice(at + 1)) {
    if (!l.trim() || /^\s*#/.test(l)) continue;
    if (/^ */.exec(l)[0].length <= top) break;
    rows.push(l);
  }
  const child = rows.length ? /^ */.exec(rows[0])[0].length : 0;
  const out = new Map();
  const loose = new Set();
  const keysIn = (text) => [...text.matchAll(/(?:^|[\s{,-])([\w-]+):/g)].map((k) => k[1]);
  let key = null;
  for (const l of rows) {
    const indent = /^ */.exec(l)[0].length;
    if (indent === child && !l.trimStart().startsWith("- ")) {
      const kv = /^\s*([\w-]+):\s*(.*?)\s*(?:#.*)?$/.exec(l);
      key = kv?.[1] ?? null;
      if (!kv || key === "exclude") continue;
      if (key === "include") {
        // Rows an expression adds could set any key: no value is known.
        if (kv[2].includes("$")) return new Map();
        keysIn(kv[2]).forEach((k) => loose.add(k));
        continue;
      }
      const list = /^\[([^\]]*)\]$/.exec(kv[2]);
      if (list && !list[1].includes("$")) out.set(key, list[1].split(",").map((v) => v.trim().replace(/^(["'])(.*)\1$/, "$2")).filter(Boolean));
      else if (kv[2]) loose.add(key);
      else out.set(key, []);
      continue;
    }
    if (key === "include") keysIn(l).forEach((k) => loose.add(k));
    else if (key && key !== "exclude" && out.has(key)) {
      const item = /^\s*-\s*(.+?)\s*(?:#.*)?$/.exec(l);
      if (item && !item[1].includes("$")) out.get(key).push(item[1].replace(/^(["'])(.*)\1$/, "$2"));
      else loose.add(key);
    }
  }
  for (const k of loose) out.delete(k);
  return out;
}

// The lines of job `b`'s steps: its own, or the anchored steps (`steps: &x`) its `steps: *x` names.
function stepsOf(yml, b) {
  const alias = b.lines.map((l) => /^\s*steps:\s*\*([\w-]+)\s*$/.exec(l)?.[1]).find(Boolean);
  if (!alias) return b.lines.join("\n");
  const lines = String(yml ?? "").split("\n");
  const at = lines.findIndex((l) => new RegExp(`^\\s*steps:\\s*&${escapeRe(alias)}\\s*$`).test(l));
  if (at < 0) return "";
  const indent = /^ */.exec(lines[at])[0].length;
  const end = lines.findIndex((l, i) => i > at && l.trim() && !/^\s*#/.test(l) && /^ */.exec(l)[0].length <= indent);
  return lines.slice(at, end < 0 ? lines.length : end).join("\n");
}

// The workflow job a run's job name is: by id or name first, then as isJob reads it.
const jobOf = (jobs, name) => jobs.find((j) => name === j.id || name === j.name) ?? jobs.find((j) => isJob(name, j));

// A gate: the failing step reads its needs' results (`toJSON(needs)`, `needs.<id>.result`) outside a step's `if:`.
const READS_NEEDS = /\btoJSON\(\s*needs\s*\)|\bneeds\.(?:\*|[\w-]+)\.result\b/;
export const gateStep = (block) => READS_NEEDS.test(String(block ?? "").split("\n").filter((l) => !/^\s*(?:-\s*)?if:/.test(l)).join("\n"));

// Whether a top-level run job is a gate over its needs: its failing step (in its own steps, never another job's) reads them.
export function isGate(yml, name, step) {
  const own = name.includes(" / ") || !step ? null : jobOf(jobBlocks(yml), name);
  return Boolean(own) && gateStep(stepBlock(stepsOf(yml, own), step));
}

// The jobs (jobBlocks) a top-level run job `needs:` in the workflow (a name, a [list] or a block list), or [].
export function jobNeeds(yml, name) {
  if (name.includes(" / ")) return [];
  const jobs = jobBlocks(yml);
  const own = jobOf(jobs, name);
  if (!own) return [];
  const ids = [];
  for (const [i, line] of own.lines.entries()) {
    const m = /^(\s*)needs:\s*(.*?)\s*(?:#.*)?$/.exec(line);
    if (!m || m[1].length !== own.keyIndent) continue;
    if (m[2].startsWith("[")) ids.push(...m[2].replace(/^\[|\]$/g, "").split(","));
    else if (m[2]) ids.push(m[2]);
    else {
      for (const l of own.lines.slice(i + 1)) {
        if (!l.trim() || /^\s*#/.test(l)) continue;
        const item = /^\s*-\s*(\S+)/.exec(l);
        if (!item) break;
        ids.push(item[1]);
      }
    }
    break;
  }
  const needed = new Set(ids.map((s) => s.trim().replace(/^(["'])(.*)\1$/, "$2")).filter(Boolean));
  return jobs.filter((j) => needed.has(j.id));
}

// The lines of the job a run's job name names, in the workflow file at that commit, or null. A reusable workflow's job
// ("stage / build-and-sign") is read from the file its caller's job (`stage`) uses: its steps aren't in the caller's file.
export async function jobSource(read, path, name, depth = 0) {
  const jobs = jobBlocks(await read(path));
  const is = (n) => (j) => [j.id, j.name].some((x) => x && (n === x || n.startsWith(`${x} (`)));
  const own = jobs.find(is(name));
  if (own) return own.lines.join("\n");
  const cut = name.indexOf(" / ");
  if (cut < 0 || depth > 3) return null;
  const caller = jobs.find(is(name.slice(0, cut)));
  const used = caller && /^\s*uses:\s*\.\/(\.github\/workflows\/[^\s@#'"]+\.ya?ml)/m.exec(caller.lines.join("\n"))?.[1];
  return used ? jobSource(read, used, name.slice(cut + 3), depth + 1) : null;
}

// The repository files of the local actions (`uses: ./<dir>`) a piece of workflow uses.
export function actionFiles(text, files) {
  const dirs = [...String(text ?? "").matchAll(/^\s*(?:- )?uses:\s*["']?\.\/([^\s@#'"]+?)\/?["']?\s*(?:#.*)?$/gm)].map((m) => m[1]).filter((d) => !/\.ya?ml$/.test(d));
  return dirs.length ? [...files].filter((f) => dirs.some((d) => f.startsWith(`${d}/`))) : [];
}

// The job's setup before its failing step: the files of the local actions its earlier steps ran. Each changes what every later
// step runs (a shim on PATH, an environment variable), so a failing step nothing else explains is theirs. Tandem, 2026-11-26:
// a gh shim's action, added before every job's steps, made two shims on PATH call each other, and the release's engine build
// failed on every run with "Resource temporarily unavailable (os error 35)", a step that names no file; it was never blamed.
export function setupBefore(block, step, files) {
  const lines = String(block ?? "").split("\n");
  const at = stepAt(lines, step);
  return at ? actionFiles(lines.slice(0, at.i).join("\n"), files) : [];
}

// A run's failures: [{ key, test, file, roots: [repo files at distance 0], job }], or { infra: reason } when none is the code's.
// A job's name without its shard ("npm test (ubuntu-latest, 3/7)" -> "npm test (ubuntu-latest)"): a failure's job, and the
// jobs a later run passed.
export const jobKey = (name) => name.replace(/,?\s*\d+\s*\/\s*\d+\)/, ")").replace(/\s*\(\)$/, "");

// Jobs whose failure never fails the run: those the workflow marks `continue-on-error: true` at job level, by id and by
// name. A report-only job (a hitch probe on a hosted VM) is red on most runs, so its red says nothing about a change
// (ouro-ui-apple #257 reverted a README change for one).
export function softJobs(yml) {
  const out = new Set();
  const lines = String(yml ?? "").split("\n");
  const start = lines.findIndex((l) => /^jobs:\s*$/.test(l));
  if (start < 0) return out;
  let jobIndent = null;
  let cur = null;
  const flush = () => cur?.soft && [cur.id, cur.name].filter(Boolean).forEach((n) => out.add(n));
  for (const line of lines.slice(start + 1)) {
    if (!line.trim() || /^\s*#/.test(line)) continue;
    const indent = /^ */.exec(line)[0].length;
    if (indent === 0) break;
    jobIndent ??= indent;
    if (indent === jobIndent) {
      flush();
      cur = { id: /^\s*([\w-]+):/.exec(line)?.[1] ?? null, name: null, soft: false, keyIndent: null };
      continue;
    }
    if (!cur) continue;
    cur.keyIndent ??= indent;
    if (indent !== cur.keyIndent) continue;
    const name = /^\s*name:\s*(.+?)\s*$/.exec(line);
    if (name) cur.name = name[1].replace(/^(["'])(.*)\1$/, "$2");
    if (/^\s*continue-on-error:\s*true\s*$/.test(line)) cur.soft = true;
  }
  flush();
  return out;
}

// A job whose red does not fail its run: named report-only, or listed by softJobs (a matrix job's name adds " (…)").
export const softJob = (name, soft = new Set()) =>
  /\breport[ -]only\b/i.test(name) || [...soft].some((n) => name === n || name.startsWith(`${n} (`));

export async function runFailures(repo, run, { a, files, cache = null, read = null }) {
  const jobs = run.jobs ?? (await allJobs(a, cache, repo, run));
  const red = jobs.filter((j) => ["failure", "timed_out", "cancelled", "startup_failure"].includes(j.conclusion));
  const yml = red.length && read && run.path ? await read(run.path.split("@")[0]) : null;
  const soft = yml ? softJobs(yml) : new Set();
  const failed = red.filter((j) => !softJob(j.name, soft));
  if (red.length && !failed.length) return { infra: `only report-only jobs failed (${red.map((j) => j.name).join(", ")})` };
  const out = [];
  const infra = [];
  const unread = [];
  // Jobs that failed with a failure of the code's, and gates over needs (gateStep) left until those are known.
  const coded = new Set();
  const gates = [];
  for (const j of failed) {
    // A job's parsed log as an older parseLog read it is read again: #482's list-judge cases weren't in the cache's older
    // entries, so a WebKit burst red before it looked as if it hadn't failed those cases, and the range started at the wrong run.
    let parsed = cache?.jobs?.[j.id]?.v === PARSE_VERSION ? cache.jobs[j.id] : undefined;
    if (!parsed) {
      parsed = { tests: [], errors: [] };
      if (!neverStarted(j) && j.conclusion === "failure") {
        try {
          parsed = await parseLog(a.lines(`/repos/${repo}/actions/jobs/${j.id}/logs`));
        } catch (e) {
          // A refusal for the quota says nothing of the job, and a completed job's parse is kept: it ends the tick instead.
          if (isRateLimit(e)) throw e;
          parsed = { tests: [], errors: [], unreadableLog: true };
        }
      }
      if (cache && j.status === "completed") (cache.jobs ??= {})[j.id] = { ...parsed, v: PARSE_VERSION };
    }
    if (parsed.unreadableLog) unread.push(`job "${j.name}": its log can't be read`);
    const jobName = jobKey(j.name);
    if (parsed.tests.length) {
      for (const t of parsed.tests) {
        const file = t.location ? mentions(t.location.replace(/:\d+(:\d+)?$/, ""), files)[0] ?? null : null;
        const named = mentions(`${t.name}\n${t.text}`, files);
        const roots = [...new Set([file, ...named].filter(Boolean))];
        out.push({ key: `${file ?? "?"} :: ${t.name}`, test: t.name, file, roots, job: jobName, text: t.text.slice(0, 4000) });
      }
      coded.add(j.name);
      continue;
    }
    const step = (j.steps ?? []).find((s) => s.conclusion === "failure")?.name ?? "";
    const wf = step && read && run.path ? run.path.split("@")[0] : null;
    const block = wf ? await jobSource(read, wf, j.name) : null;
    const own = wf ? stepBlock(block ?? (await read(wf)), step) : "";
    // A gate over needs (an `if: always()` job whose step fails when a job it needs did) is judged once the others are: if
    // one it needs failed with a failure of the code's, that failure is the gate's, and the gate's own key is no other. A
    // consuming app, 2026-12-02: a gate's log printed its needs' outputs, a table naming every test file, one of which quotes
    // a document; a promote-only merge, the range's one pull request, had edited it, so the gate's red was blamed on it one
    // reference away, it was no longer blamed only as the range's one pull request, no cause check ran at its parent, and it
    // was reverted for a test (its fixture's dates had aged past the store's retention) that failed at its parent too.
    const needs = yml && isGate(yml, j.name, step) ? jobNeeds(yml, j.name) : [];
    if (needs.length) {
      gates.push({ j, parsed, needs, jobName, step, block, own });
      continue;
    }
    if (await jobOnly({ j, parsed, jobName, step, block, own })) coded.add(j.name);
  }
  // Gates in order of their needs: one whose need failed on the code, or was a gate dropped for that, is dropped; one with no
  // need left to judge is judged as any job is (a gate over gates: each in turn).
  const dropped = new Set();
  const needsOf = (g, names) => [...names].some((n) => n !== g.j.name && g.needs.some((b) => isJob(n, b)));
  for (let left = [...gates]; left.length; ) {
    const drop = left.find((g) => needsOf(g, coded) || needsOf(g, dropped));
    if (drop) {
      dropped.add(drop.j.name);
      left = left.filter((g) => g !== drop);
      continue;
    }
    const next = left.find((g) => !needsOf(g, left.map((x) => x.j.name))) ?? left[0];
    if (await jobOnly(next)) coded.add(next.j.name);
    left = left.filter((g) => g !== next);
  }
  if (!out.length) return { infra: infra[0] ?? (failed.length ? "no failure of the code's" : "no failed job") };
  // `dropped`: failed jobs it couldn't judge as the code's (infra, a log it couldn't read) beside the failures it found.
  return { failures: dedupe(out), ...(infra.length || unread.length ? { dropped: [...infra, ...unread] } : {}) };

  // A failed job with no failing test of its own: infra (false), or its failing step's failure, kept in `out` (true).
  async function jobOnly({ j, parsed, jobName, step, block, own }) {
    const notes = await readNotes(a, repo, j, cache);
    const verdict = classifyFailure({ conclusion: "failure" }, [{ ...notes, name: j.name, conclusion: j.conclusion, runner_id: j.runner_id, steps: j.steps ?? [], log: parsed.errors.join("\n") }]);
    if (verdict.infra) {
      infra.push(verdict.reason);
      return false;
    }
    const runs = [...mentions(own.replace(/^\s*- name: .*$/m, ""), files), ...actionFiles(own, files)];
    const setup = block ? setupBefore(block, step, files) : [];
    // A repository file its failure annotations point at, as a test runner reports a failing test's file and line, is
    // what it reaches, though its log names no file (gatefold main run 47209166097: a Swift test #974 added, annotated at
    // GatefoldTests/RecoveredWordTests.swift line 62, its log only "Expectation failed: ... (text withheld)"). The
    // workflow's own annotations (".github", "Process completed with exit code 65") are the step's, not a file it reached.
    const annotated = (notes.paths ?? []).filter((p) => !/^\.github(\/|$)/.test(p)).flatMap((p) => mentions(p, files));
    out.push({ key: `job ${jobName} :: ${step}`, test: null, file: null, roots: [...new Set([...mentions(parsed.errors.join("\n"), files), ...annotated, ...runs])], setup, job: jobName, step });
    return true;
  }
}
function dedupe(fs) {
  const m = new Map();
  for (const f of fs) {
    const had = m.get(f.key);
    if (!had) m.set(f.key, { ...f, jobs: [f.job] });
    else {
      had.jobs = [...new Set([...had.jobs, f.job])];
      had.roots = [...new Set([...had.roots, ...f.roots])];
      if (f.setup) had.setup = [...new Set([...(had.setup ?? []), ...f.setup])];
    }
  }
  return [...m.values()];
}

// Annotations need Checks read, which a fine-grained write token lacks: unreadable means "can't tell", never "code".
// `paths`: the files its failure-level annotations point at, as the job reported them (a test runner's file and line).
// A kept read from before `paths` is read again.
async function readNotes(a, repo, j, cache = null) {
  const id = j.id;
  const kept = cache?.notes?.[id];
  if (kept && Array.isArray(kept.paths)) return kept;
  try {
    // A job read with GraphQL carries its annotations (queryJobs).
    const notes = j.annotations ?? (await a.get(`/repos/${repo}/check-runs/${id}/annotations?per_page=100`));
    if (!Array.isArray(notes)) return { unreadable: true };
    const n = notes.find((x) => String(x.title ?? "").trim().toLowerCase() === "infra");
    const paths = [...new Set(notes.filter((x) => x.annotation_level === "failure" && x.path).map((x) => String(x.path)))];
    const read = { infra: n ? n.message || "infra" : undefined, notes: notes.map((x) => x.message ?? "").join("\n"), paths };
    if (cache) (cache.notes ??= {})[id] = read;
    return read;
  } catch (e) {
    if (isRateLimit(e)) throw e;
    return { unreadable: true };
  }
}

// --- Attribution -----------------------------------------------------------------------------------------------------

const CODE = /\.(?:[cm]?[jt]sx?)$/;
const RESOLVE_EXT = ["", ".ts", ".tsx", ".mts", ".js", ".mjs", ".cjs", ".jsx", ".json", "/index.ts", "/index.js", "/index.mjs"];

// The repository files a source file depends on at run time: its imports and re-exports that aren't type-only, dynamic
// imports and requires, and string literals that name a repository path (a spawned script, a fixture).
export function references(path, src, files) {
  const dir = posix.dirname(path);
  const out = new Set();
  const resolve = (spec, fromRoot) => {
    const base = spec.startsWith(".") ? posix.normalize(posix.join(dir, spec)) : fromRoot ? posix.normalize(spec) : null;
    if (!base || base.startsWith("..")) return;
    const stemmed = base.replace(/\.(?:[cm]?js|jsx)$/, "");
    for (const ext of RESOLVE_EXT) {
      for (const c of [base + ext, stemmed + ext]) if (files.has(c)) return void out.add(c);
    }
  };
  const code = src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:"'`\\])\/\/[^\n]*/g, "$1");
  for (const m of code.matchAll(/(?:^|[;\n}])\s*(import|export)\s+(type\s+)?([^;'"`]*?)\bfrom\s*["']([^"']+)["']/g)) if (!m[2]) resolve(m[4]);
  for (const m of code.matchAll(/(?:^|[;\n])\s*import\s*["']([^"']+)["']/g)) resolve(m[1]);
  for (const m of code.matchAll(/\b(?:import|require)\s*\(\s*["']([^"']+)["']\s*\)/g)) resolve(m[1]);
  const rest = code.replace(/(?:^|[;\n}])\s*(?:import|export)\s+[^;'"`]*?\bfrom\s*["'][^"']+["']/g, "\n");
  for (const m of rest.matchAll(/["'`]((?:\.{1,2}\/)?[\w@.\-]+(?:\/[\w@.\-]+)+\.[A-Za-z]{1,5})["'`]/g)) {
    resolve(m[1]);
    resolve(m[1], true);
  }
  for (const p of joinedPaths(rest)) {
    resolve(p);
    resolve(p, true);
  }
  // A test (or a test helper) reads what it names as text, not only what it imports (test/hui-views.test.ts reads
  // src/app/shell.tsx): Tandem's PR test selection uses the same rule (scripts/affected-tests.ts, textReaders, #4096): a file's
  // path anywhere, its name in quotes, or, for a file that isn't a module, its name anywhere.
  // Import specifiers are left out: a type-only import still doesn't count.
  if (isTestFile(path)) for (const f of textNamed(src.replace(/(?:^|[;\n}])\s*(?:import|export)\s+[^;'"`]*?\bfrom\s*["'][^"']+["']/g, "\n"), files)) out.add(f);
  out.delete(path);
  return [...out];
}

const SOURCE = /\.(?:ts|tsx|mts|mjs|js)$/;
export const isTestFile = (p) => /^tests?\//.test(p) || /\.(?:test|spec)\.[cm]?[jt]sx?$/.test(p);
// The quoted pieces of path.join(...) / path.resolve(...), joined: path.join(root, "src", "app", "shell.tsx") is src/app/shell.tsx.
function joinedPaths(code) {
  const out = [];
  for (const m of code.matchAll(/\bpath\.(?:posix\.)?(?:join|resolve)\(([^()]*)\)/g)) {
    const parts = [...m[1].matchAll(/["'`]([^"'`\n]+)["'`]/g)].map((x) => x[1]);
    if (parts.length) out.push(parts.join("/").replace(/\/+/g, "/"));
  }
  return out;
}
const bases = new WeakMap();
function baseIndex(files) {
  if (!bases.has(files)) {
    const m = new Map();
    for (const f of files) {
      const b = posix.basename(f);
      m.set(b, [...(m.get(b) ?? []), f]);
    }
    bases.set(files, m);
  }
  return bases.get(files);
}
// The repository files a text names, by #4096's rule (Tandem scripts/affected-tests.ts `names`).
export function textNamed(text, files) {
  const out = new Set();
  const index = baseIndex(files);
  for (const t of text.match(/[\w@.+\-\/]+/g) ?? []) {
    const p = t.replace(/^(?:\.{1,2}\/)+/, "");
    if (files.has(p)) out.add(p);
  }
  for (const m of text.matchAll(/["'`]([\w@.+\-]+\.[A-Za-z0-9]{1,6})["'`]/g)) for (const f of index.get(m[1]) ?? []) out.add(f);
  for (const t of new Set(text.match(/[\w@+\-]+\.[A-Za-z0-9]{1,6}\b/g) ?? [])) for (const f of index.get(t) ?? []) if (!SOURCE.test(f)) out.add(f);
  return [...out];
}

// The repository directories a file scans (readdirSync and the like over a path it names): it depends on every file added there.
export function scannedDirs(src, dirs) {
  if (!/\b(?:readdirSync|readdir|opendirSync|opendir|globSync|glob|walk|walkSync)\s*\(/.test(src)) return [];
  const out = new Set();
  const outside = src.replace(/\bpath\.(?:posix\.)?(?:join|resolve)\([^()]*\)/g, " ");
  const cands = [...joinedPaths(src), ...[...outside.matchAll(/["'`]([\w@.\-]+(?:\/[\w@.\-]+)*)\/?["'`]/g)].map((m) => m[1])];
  for (const c of cands) {
    const d = c.replace(/^(?:\.{1,2}\/)+/, "").replace(/\/$/, "");
    if (d && dirs.has(d)) out.add(d);
  }
  return [...out];
}
// The repository directories a failure's text names exactly (an assertion's message such as a candidate's folder).
export function namedDirs(text, files) {
  const dirs = dirSet(files);
  const out = new Set();
  for (const t of String(text).match(/[\w@.+\-\/]+/g) ?? []) {
    const p = t.replace(/^(?:\.{1,2}\/)+/, "").replace(/[./]+$/, "");
    if (p.includes("/") && dirs.has(p)) out.add(p);
  }
  return [...out];
}
const dirsOf = new WeakMap();
function dirSet(files) {
  if (!dirsOf.has(files)) {
    const s = new Set();
    for (const f of files) for (let d = posix.dirname(f); d !== "."; d = posix.dirname(d)) s.add(d);
    dirsOf.set(files, s);
  }
  return dirsOf.get(files);
}

// Distance from the failure's roots to every file it reaches through references(), at one commit.
// Directories a file scans are kept in `dist.dirs` (directory -> distance): a file added under one is that far.
export async function distances(roots, { read, files, maxDepth = 12, maxFiles = 6000 }) {
  const dist = new Map(roots.map((r) => [r, 0]));
  dist.dirs = new Map();
  let frontier = [...roots];
  for (let d = 1; d <= maxDepth && frontier.length && dist.size < maxFiles; d++) {
    const next = [];
    const srcs = await pool(frontier.filter((f) => CODE.test(f)), 16, async (f) => [f, await read(f)]);
    for (const [f, src] of srcs) {
      if (src == null) continue;
      if (isTestFile(f)) for (const dir of scannedDirs(src, dirSet(files))) if (!dist.dirs.has(dir)) dist.dirs.set(dir, d);
      for (const r of references(f, src, files)) {
        // Another test file a source names (a test list, a shard plan) isn't code this one runs: following it reached the
        // whole repository (Tandem's places-motion-window.test.ts reached Windows' C# and the engine's Rust through its
        // planner's lists, 1,645 files, and a flake was blamed on a Windows change, 2026-11-26).
        if (dist.has(r) || (TEST_FILE.test(r) && !roots.includes(r))) continue;
        dist.set(r, d);
        next.push(r);
      }
    }
    frontier = next;
  }
  return dist;
}

async function pool(items, n, fn) {
  const out = new Array(items.length);
  let i = 0;
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => {
    while (i < items.length) {
      const k = i++;
      out[k] = await fn(items[k]);
    }
  }));
  return out;
}

// commits: the range's first-parent commits on main, newest first: { sha, subject, at, files, pr }.
// Returns { pr, sha, subject, distance, file, how } or null.
// `ties`: every PR at the best distance (newest first), for a tie-break on what the failure says (evidence()).
// `named`: the directories the failure names (namedDirs). A file changed under one of them, inside a directory a test the
// failure reaches scans, is as close as a file the failure names. Tandem, 2026-11-27: test/hui-boundary.test.ts scans
// src/app/ouro-candidates and failed naming src/app/ouro-candidates/quoted-message, whose README #6242 had edited; #6908, a
// reference away through an import, was picked from 8 pull requests instead, got an issue, and main stayed red 80 minutes.
export function culprit(commits, dist, named = []) {
  const scanned = [...(dist.dirs?.keys() ?? [])];
  const inScanned = named.filter((n) => scanned.some((s) => n.startsWith(`${s}/`)));
  let best = null;
  const at = new Map();
  for (const c of commits) {
    if (!c.pr) continue;
    for (const f of c.files) {
      let d = dist.get(f);
      let file = f;
      let how = null;
      if (d === undefined && (c.added ?? []).includes(f)) {
        for (let dir = posix.dirname(f); dir !== "."; dir = posix.dirname(dir)) {
          const dd = dist.dirs?.get(dir);
          if (dd !== undefined && (d === undefined || dd < d)) {
            d = dd;
            how = `added ${f} under ${dir}/, which a test ${dd} reference${dd > 1 ? "s" : ""} from the failure scans`;
          }
        }
      }
      const under = d === 0 ? null : inScanned.find((n) => f.startsWith(`${n}/`));
      if (under) {
        d = 0;
        how = `changed ${f} under ${under}/, which the failure names, in a directory a test it reaches scans`;
      }
      if (d === undefined) continue;
      how ??= d === 0 ? `changed ${f}, which the failure names` : `changed ${file}, ${d} reference${d > 1 ? "s" : ""} from the failure`;
      if (!at.has(c.pr) || d < at.get(c.pr).distance) at.set(c.pr, { pr: c.pr, sha: c.sha, parent: c.parent, subject: c.subject, distance: d, file, how });
      if (!best || d < best.distance) best = at.get(c.pr);
    }
  }
  if (best) return { ...best, ties: [...at.values()].filter((x) => x.distance === best.distance) };
  const prs = commits.filter((c) => c.pr);
  if (prs.length === 1) return { pr: prs[0].pr, sha: prs[0].sha, parent: prs[0].parent, subject: prs[0].subject, distance: Infinity, file: null, how: "the only pull request in the range" };
  return null;
}

// A failure's message: node:test's `error:` (or `message:`) with the lines indented under it, else its text's first line (a
// list judge's "<engine>: <message>").
export function failureMessage(text) {
  const lines = String(text ?? "").split("\n");
  const at = lines.findIndex((l) => /^\s*(error|message):/.test(l));
  if (at < 0) return lines[0] ?? "";
  const indent = /^\s*/.exec(lines[at])[0].length;
  const out = [lines[at].replace(/^\s*(error|message):\s*/, "")];
  for (const l of lines.slice(at + 1)) {
    if (l.trim() && /^\s*/.exec(l)[0].length <= indent) break;
    out.push(l);
  }
  return out.join("\n");
}

// The pull requests in the range a failure's message names by a file's name, before any import is followed: each that
// changed a file of that name (a bare name), or at that path (a name with a directory: the path's end, or the checkout's
// path before it). One is the culprit; several are the suspects, tied. A
// consuming app, 2026-11-28: "windows-tray.yml: no action is downloaded from this repository" failed, a pull request in
// the range had changed .github/workflows/windows-tray.yml, and another, one reference from the test, was blamed. A
// `file:line` is where code ran (a stack frame), not what the message is about: it names no one, as a helper only named in a failure never was.
export function messageNamed(commits, message) {
  const text = String(message ?? "");
  const names = [...text.matchAll(PATHISH)]
    .filter((m) => !/^:\d/.test(text.slice(m.index + m[0].length)))
    .map((m) => m[0].replace(/\\/g, "/").replace(/^\.\//, ""))
    .filter((n) => !n.includes("node_modules/"));
  if (!names.length) return null;
  const is = (x) => names.some((n) => (n.includes("/") ? n === x || n.endsWith(`/${x}`) || x.endsWith(`/${n}`) : posix.basename(x) === n));
  const hits = [];
  for (const c of commits) {
    const file = c.pr && c.files.find(is);
    if (file) hits.push({ pr: c.pr, sha: c.sha, parent: c.parent, subject: c.subject, distance: 0, file, message: true, how: `changed ${file}, which the failure's message names` });
  }
  return hits.length ? { ...hits[0], ties: hits } : null;
}

// The pull request a squash-merged revert takes back: `Revert "<title>" (#N) (#M)` or `Revert "<title> (#N)" (#M)`.
export function revertOf(subject) {
  const m = /^Revert\b.*\(#(\d+)\)"?\s*\(#\d+\)\s*$/.exec(subject ?? "");
  return m ? Number(m[1]) : null;
}

// Each failure of the newest red run, traced back through the older completed runs to where it began, and attributed.
// reds: the workflow's red runs, newest first; green: the run before them (or null).
// ruledOut: "<pr>|<failure key>|<commit it first failed at>" for each pull request a revert's own head cleared (ruledOutBy).
export async function analyse(repo, v, { a, src, cache = null, maxWalk = 8, asOf = null, cfg = {}, ruledOut = null }) {
  const files = await src.files(v.reds[0].head_sha);
  const chain = [];
  await prefetchJobs(a, cache, [...v.reds.slice(0, maxWalk), ...(v.green ? [v.green] : [])].filter((r) => !r.jobs));
  // A passed bisect run among the reds (verdicts) failed nothing it ran.
  const failuresOf = async (run) => {
    const r = await runFailures(repo, run, { a, files, cache, read: (p) => src.read(run.head_sha, p) });
    return run.judged && run.conclusion === "success" && !r.failures ? { failures: [] } : r;
  };
  for (const run of v.reds.slice(0, maxWalk)) {
    const r = await failuresOf(run);
    chain.push({ run, ...r });
    if (chain.length === 1 && r.infra) continue;
    const withF = chain.filter((c) => c.failures);
    if (!withF.length) continue;
    const open = heads(withF).filter(({ f }) => withF.every((c) => unjudged(c.run, f) || c.failures.some((g) => g.key === f.key)));
    if (!open.length) break;
  }
  const reds = chain.filter((c) => c.failures);
  if (!reds.length) return { infra: chain[0]?.infra ?? "no failure", newest: v.reds[0] };
  const newest = reds[0];
  const vi = verifyScope(cfg, newest.run, heads(reds).map(({ f }) => f));
  const check = await verification(repo, newest.run, { a, files, cache, src, asOf, cfg, vi });
  // The green run that bounds the range is read too: a job red there (one the workflow lets fail) was already failing
  // before the range, so the range did not start it.
  const failuresAt = async (run) => (await failuresOf(run)).failures ?? null;
  const green = v.green ? { run: v.green, failures: (await failuresAt(v.green)) ?? [] } : null;
  // The red runs older than the walk, newest first: a failure open through the whole walk is bisected among them, down to
  // the run where it began (main soaks, red 22 runs from #6174 on 2026-11-26: each failure was "beyond the runs read", and
  // one was blamed on a later merge).
  const unwalked = v.reds.slice(chain.length);
  const seen = new Map();
  const atRun = async (run) => {
    if (!seen.has(run.id)) seen.set(run.id, await failuresAt(run));
    return seen.get(run.id);
  };
  const results = [];
  for (const { f, from } of heads(reds)) {
    const older = [...reds.slice(reds.indexOf(from) + 1), ...(green && !unwalked.length ? [green] : [])];
    let first = from;
    let base = null;
    let runs = 1;
    let open = true;
    // The runs it failed in, which an open fix may link (fixForRuns).
    const failedIn = [from.run.id];
    for (const c of older) {
      if (unjudged(c.run, f)) continue;
      if (c.failures.some((g) => g.key === f.key)) {
        first = c;
        runs++;
        failedIn.push(c.run.id);
      } else {
        base = c.run;
        open = false;
        break;
      }
    }
    // Open through the walk, with red runs older than it and a green run that doesn't fail it: bisected. A run with no
    // verdict of its own (infra) is left out; the failure began just after the oldest run found failing it.
    if (open && unwalked.length && green && !green.failures.some((g) => g.key === f.key)) {
      const among = [...unwalked];
      let lo = -1;
      let hi = among.length;
      while (hi - lo > 1) {
        const mid = (lo + hi) >> 1;
        const at = unjudged(among[mid], f) ? null : await atRun(among[mid]);
        if (at === null) {
          among.splice(mid, 1);
          hi--;
          continue;
        }
        if (at.some((g) => g.key === f.key)) lo = mid;
        else hi = mid;
      }
      if (lo >= 0) first = { run: among[lo], failures: seen.get(among[lo].id) };
      if (lo >= 0) failedIn.push(among[lo].id);
      runs += lo + 1;
      base = hi < among.length ? among[hi] : green.run;
    }
    // A failure only in jobs a verify run of some jobs never runs (verifyInput's `unrun`) is out of judgement: neither
    // confirmed, verified nor a flake, and no culprit is judged by it (culprits); the failures beside it decide.
    const unrun = Boolean(vi) && !vi.full && unrunOnly(vi, f);
    // A verify run that never ran this failure's job (verifyInput) says nothing of it; one that finished counts while
    // another at the commit is still going.
    const again = !unrun && (check.reproduced ? check.reproduced(f) : check.state === "done" && check.keys.has(f.key));
    const confirmed = !unrun && (runs >= 2 || again);
    const verified = !unrun && (check.covers ? check.covers(f) : check.state === "done");
    const flake = !confirmed && verified;
    if (again && check.run) failedIn.push(check.run.id);
    const r = { failure: f, first: first.run, base, runs, confirmed, flake, passedVerify: verified && !again, verify: check.run ?? null, failedIn, ...(unrun ? { outside: true } : {}) };
    if (!base) {
      results.push({ ...r, blame: null, why: "where it began is beyond the runs read" });
      continue;
    }
    // A pull request already reverted after the failure began (its revert landed and the failure stayed) is not the culprit.
    const reverted = new Set((first.run.head_sha === newest.run.head_sha ? [] : await src.commits(first.run.head_sha, newest.run.head_sha)).map((c) => revertOf(c.subject)).filter(Boolean));
    const inRange = (await src.commits(base.head_sha, first.run.head_sha)).filter((c) => !reverted.has(c.pr));
    // One whose revert still failed it at its head isn't its cause, while it fails from the same commit: the next is tried.
    const passedOver = inRange.filter((c) => ruledOut?.has(`${c.pr}|${f.key}|${first.run.head_sha}`)).map((c) => `#${c.pr}`);
    const commits = inRange.filter((c) => !passedOver.includes(`#${c.pr}`));
    const firstFiles = first.run.head_sha === v.reds[0].head_sha ? files : await src.files(first.run.head_sha);
    const read = (p) => src.read(first.run.head_sha, p);
    const dist = await distances(f.roots.filter((x) => firstFiles.has(x)), { read, files: firstFiles });
    const named = namedDirs(`${f.test ?? ""}\n${f.text ?? ""}`, firstFiles);
    const byName = messageNamed(commits, failureMessage(f.text));
    let blame = byName ?? culprit(commits, dist, named);
    // A failing test file is blamed only on a pull request that changes something in its own import graph (the file, what
    // it imports, and what it reads or scans), not on a file merely named in its failure text (Tandem lead, 2026-11-26:
    // #6797 changed test/helpers/reply-box.ts, which arrive-at-end-window.test.ts doesn't import).
    let outside = null;
    if (!byName && blame && blame.distance !== Infinity && f.file && TEST_FILE.test(f.file) && firstFiles.has(f.file)) {
      const own = await distances([f.file], { read, files: firstFiles });
      const narrow = culprit(commits, own, named);
      const wide = blame;
      blame = narrow && narrow.distance !== Infinity ? narrow : null;
      if (wide.pr !== blame?.pr) outside = `#${wide.pr} ${wide.file ? `changed ${wide.file}` : "was the range's only pull request"}, which ${f.file} does not import or read (its import graph is ${own.size} files), so it is cleared`;
    }
    // Nothing the failing step names or runs changed in the range: the job's setup before it (setupBefore) is read next.
    if ((!blame || blame.distance === Infinity) && f.setup?.length) {
      const set = culprit(commits, await distances(f.setup.filter((x) => firstFiles.has(x)), { read, files: firstFiles }));
      const how = (x) => ({ ...x, how: `changed ${x.file}, ${x.distance ? `${x.distance} reference${x.distance > 1 ? "s" : ""} from ` : ""}the setup the job ran before its failing step` });
      if (set && set.distance !== Infinity) blame = { ...how(set), ties: set.ties.map(how), setup: true };
    }
    if (blame?.ties?.length > 1 && src.diff) blame = await evidence(blame, f, { src, testSha: first.run.head_sha });
    // Its PR changed the failing test or a file its failure names: a failure seen on main before still counts against it.
    // The job's setup is neither: a failure main already had stays main's (knownBefore).
    const touched = blame?.distance === 0 && !blame.setup;
    const cleared = blame?.distance === Infinity ? loneCleared(commits.find((c) => c.pr === blame.pr), f) : null;
    const ciOnly = blame?.distance === Infinity && f.test ? ciOnlyCleared(commits.find((c) => c.pr === blame.pr), f, await jobRuns(read, first.run, f.job, firstFiles), cfg.outsideRelease ?? []) : null;
    results.push({ ...r, prs: inRange.filter((c) => c.pr).length, blame, touched, cleared, ciOnly, why: blame ? blame.how : outside ?? `${passedOver.length ? `${passedOver.join(", ")} cleared, its revert still failing it at its head; ` : ""}${f.roots.length ? `no ${passedOver.length ? "other " : ""}pull request in the range touches what it reaches` : "its failure names no file and its step runs none"}` });
  }
  return { newest: newest.run, results, check, vi };
}

// A run still going has no verdict on a job it hasn't finished (markPartial's `pending`): it neither fails nor passes a
// failure there.
// A bisect run never ran a job outside its `judged` jobs (markPartial): it says nothing of a failure there either. One given
// the failing tests' files (`judgedFiles`, its branch's) judges only a test in one of them: a failure in another file of a job
// it ran, or with no file, was never run there (#568's review: a run at C5 for a.test.ts never bounds b.test.ts).
const unjudged = (run, f) =>
  (f.jobs ?? [f.job]).some((j) => run.pending?.has(j)) ||
  Boolean(run.judged && !(f.jobs ?? [f.job]).some((j) => run.judged.has(j))) ||
  Boolean(run.judgedFiles && !(f.file && run.judgedFiles.has(f.file)));
// Each failure with the newest red that judged its job: a running run's failures, and an older red's in the jobs it is
// still running. [{ f, from }]
function heads(reds) {
  const m = new Map();
  reds.forEach((c, i) => {
    for (const f of c.failures) if (!m.has(f.key) && reds.slice(0, i).every((o) => unjudged(o.run, f))) m.set(f.key, { f, from: c });
  });
  return [...m.values()];
}

export const VERIFY = "auto-revert/verify-";
export const verifyBranch = (sha) => `${VERIFY}${sha.slice(0, 12)}`;

// The verification of a red main run: its workflow dispatched on `auto-revert/verify-<sha>` at the same commit. Returns
// { state: "none" | "running" | "done", run, keys: the failure keys it reproduced }.
// A workflow named in its repository's `verifyInput` (`{ "<workflow file stem>": { input, unrun, same } }` in its row in
// auto-revert.json) has each verify run run only the jobs given to it (dispatchVerify), so one verify run may not cover a
// failure found later. A failure counts as verified only by a verify run that ran its job: `same`, a regex whose first group
// names a job, makes jobs of one name count as one (a shard's retry, `Retry (s) / Tests`, and the shard's first try), and
// `unrun`, a regex, names the jobs such a verify run never runs (a full-suite proof job): a failure only in those is out of
// judgement, never confirmed, verified or a flake, and judges no culprit; a red run with no other failure gets a full verify
// run, and only a verify run that ran its job judges it (verifyScope). Every verify run at the commit counts, VERIFY_RUNS at most, and one that finished counts
// while another is still going.
export const VERIFY_RUNS = 3;
// A workflow named in its repository's `verifySha` (`{ "<workflow file stem>": "<input>" }` in its row in auto-revert.json)
// is verified on the red run's branch (main), not on a verify branch: dispatched there with the red commit's sha in that
// input, which the workflow checks out in every job and names its run for, `Verify <sha>` (its run-name). Its run's own
// commit is main's head at the dispatch, so the run is found by that title. A verify branch at a red commit whose workflow
// files differ from main's is refused when the token can't write workflow files (HTTP 403), and its verify run never
// starts (gatefold, ourostack/.github#540).
export const verifyTitle = (sha) => `Verify ${sha}`;
export const verifyShaOf = (cfg, run) => cfg?.verifySha?.[stem(run)] ?? null;
export function verifyOf(cfg, run) {
  const v = cfg?.verifyInput?.[stem(run)];
  if (!v?.input) return null;
  return { input: v.input, unrun: v.unrun ? new RegExp(v.unrun) : null, same: v.same ? new RegExp(v.same) : null };
}
const unrunOnly = (vi, f) => (f.jobs ?? [f.job]).every((j) => vi.unrun?.test(j));
// The verifyInput a red run is verified by, or null. When every failure being judged is in jobs such a verify run never
// runs (a proof-job-only red), `full`: its verify run is the whole workflow, and of the verify runs at the commit only one
// that ran the failure's job counts (one given some jobs skipped it).
export function verifyScope(cfg, run, failures) {
  const vi = verifyOf(cfg, run);
  if (!vi) return null;
  return failures.some((f) => !unrunOnly(vi, f)) ? vi : { ...vi, full: true };
}
const sameJob = (vi, name) => (vi.same?.exec(name)?.[1] ? `same:${vi.same.exec(name)[1]}` : name);
const sameKey = (vi, f) => (f.test ? f.key : `job ${sameJob(vi, f.job)} :: ${f.step ?? ""}`);
export async function verification(repo, run, { a, files, cache = null, src = null, asOf = null, cfg = {}, vi = verifyOf(cfg, run) }) {
  const list = (await a.get(`/repos/${repo}/actions/runs?head_sha=${run.head_sha}&event=workflow_dispatch&per_page=20`)).workflow_runs ?? [];
  // verifySha: the runs dispatched on main for this commit, read as runs at it (their own commit is main's head then). A
  // verify branch's run, from before the workflow took the input, still counts.
  const onMain = verifyShaOf(cfg, run) && run.workflow_id
    ? ((await a.get(`/repos/${repo}/actions/workflows/${run.workflow_id}/runs?event=workflow_dispatch&branch=${run.head_branch ?? "main"}&per_page=100`)).workflow_runs ?? [])
      .filter((r) => r.workflow_id === run.workflow_id && r.display_title === verifyTitle(run.head_sha))
      .map((r) => ({ ...r, head_sha: run.head_sha, own_sha: r.head_sha, head_branch: verifyBranch(run.head_sha) }))
    : [];
  const ours = [...list.filter((r) => !onMain.some((o) => o.id === r.id)), ...onMain]
    .map((r) => replay(r, asOf))
    .filter((r) => r && (r.workflow_id ?? r.name) === (run.workflow_id ?? run.name) && r.head_branch === verifyBranch(run.head_sha));
  const mine = ours.filter((r) => !["cancelled", "skipped", "stale"].includes(r.conclusion)).sort((x, y) => ms(y.created_at) - ms(x.created_at));
  // `dropped`: verify runs at the commit that ended with no verdict (cancelled, skipped or stale).
  // `tries`: every attempt of every verify run at the commit, those with no verdict too.
  const n = { count: mine.length, dropped: ours.length - mine.length, tries: ours.reduce((t, r) => t + (r.run_attempt ?? 1), 0) };
  if (!mine.length) return { state: "none", keys: new Set(), ...n };
  if (vi) return { ...(await subsetVerification(repo, mine, vi, { a, files, cache, src })), ...n };
  const vr = mine[0];
  if (vr.status !== "completed") return { state: "running", run: vr, keys: new Set(), ...n };
  if (vr.conclusion === "success") return { state: "done", run: vr, keys: new Set(), ...n };
  const r = await runFailures(repo, vr, { a, files, cache, read: src ? (p) => src.read(vr.head_sha, p) : null });
  return { state: "done", run: vr, keys: new Set((r.failures ?? []).map((f) => f.key)), ...n };
}

async function subsetVerification(repo, mine, vi, { a, files, cache, src }) {
  // Running while any is going, and what each finished one ran and reproduced counts meanwhile.
  const going = mine.find((r) => r.status !== "completed");
  const keys = new Set();
  const ran = new Set();
  // Verify runs of the whole workflow: ones that ran a job a run given some jobs never runs.
  let full = 0;
  await prefetchJobs(a, cache, mine.filter((r) => r.status === "completed"));
  for (const vr of mine.filter((r) => r.status === "completed")) {
    const jobs = await allJobs(a, cache, repo, vr);
    const did = jobs.filter((j) => j.status === "completed" && ["success", "failure", "timed_out"].includes(j.conclusion)).map((j) => jobKey(j.name));
    for (const j of did) ran.add(sameJob(vi, j));
    if (did.some((j) => vi.unrun?.test(j))) full++;
    if (vr.conclusion === "success") continue;
    const r = await runFailures(repo, { ...vr, jobs }, { a, files, cache, read: src ? (p) => src.read(vr.head_sha, p) : null });
    for (const f of r.failures ?? []) keys.add(sameKey(vi, f));
  }
  const covers = (f) => (f.jobs ?? [f.job]).some((j) => (vi.full || !vi.unrun?.test(j)) && ran.has(sameJob(vi, j)));
  return { state: going ? "running" : "done", run: going ?? mine[0], keys, covers, reproduced: (f) => keys.has(sameKey(vi, f)), count: mine.length, full };
}

// Dispatches `file` on `ref` with `inputs`. A commit from before its workflow took an `optional` input (the repo's verifyInput
// or filesInput) refuses the dispatch, HTTP 422 "Unexpected inputs provided: [...]": dispatched again without the optional
// inputs it names (all of them when it names none), that run runs as before the input. A cause check's parent is older than
// the red commit, so it meets that first.
export async function dispatchAt(repo, file, ref, inputs, { a = api, log = console.log, optional = null } = {}) {
  const body = (i) => ({ ref, ...(Object.keys(i).length ? { inputs: i } : {}) });
  const optionals = [optional].flat().filter(Boolean);
  let given = inputs;
  for (;;) {
    try {
      return await a.post(`/repos/${repo}/actions/workflows/${file}/dispatches`, body(given));
    } catch (e) {
      if (!/Unexpected inputs/.test(e.message)) throw e;
      let named = null;
      try {
        named = JSON.parse(/Unexpected inputs provided: (\[[^\]]*\])/.exec(e.message)?.[1] ?? "null");
      } catch {}
      const drop = optionals.filter((k) => k in given && (!Array.isArray(named) || named.includes(k)));
      if (!drop.length || (Array.isArray(named) && named.some((k) => !optionals.includes(k)))) throw e;
      log(`  ${file} on ${ref} takes no ${drop.join(" or ")} input yet: dispatched without it, so that run runs as before it`);
      given = Object.fromEntries(Object.entries(given).filter(([k]) => !drop.includes(k)));
    }
  }
}

// The failing tests' files a verify, cause or bisect run's test jobs are given through the repo's `filesInput` (one space between),
// so each runs those files alone, or none (each named job runs whole). None unless every failure is a test in a file (a job's
// own failure, or one whose file its log doesn't name, has nothing to run), and, with `known` false (the red run still going),
// none either: a failure found after would be in a job the run ran without its file, read as passed. A cause check's runs are
// named for their files (causeWf), and a bisect run's branch names them (bisectBranch), so it judges only those (unjudged).
export function namedFiles(cfg, failures, known = true) {
  if (!cfg?.filesInput || !known || !failures.length || !failures.every((f) => f?.test && f.file && TEST_FILE.test(f.file))) return null;
  return { input: cfg.filesInput, files: [...new Set(failures.map((f) => f.file))].sort() };
}
const filesOf = (files) => (files ? { [files.input]: files.files.join(" ") } : {});
const filesSaid = (files) => (files ? `, its failing tests' files only (${files.files.join(" ")})` : "");

// The failed jobs a cause check's run is given through the repo's verifyInput, or none (every job): none when
// one of them is a job such a run never runs (`unrun`), as that run couldn't judge its failure.
export function namedJobs(cfg, red, failures) {
  const vi = verifyOf(cfg, red);
  const jobs = [...new Set(failures.flatMap((f) => f.jobs ?? [f.job]).filter(Boolean))];
  return vi && jobs.length && !jobs.some((j) => vi.unrun?.test(j)) ? { input: vi.input, jobs } : null;
}

// Dispatches the red run's workflow on a throwaway branch at its commit: its own concurrency group, so nothing on main waits
// on it or replaces it. Never re-runs the main run itself.
// Not once a newer push of the same workflow exists (newerPush): that run decides, as two red runs in a row confirm and a
// green one clears it (a consuming app's main run was verified while a newer commit's ran, 2026-11-28).
// With `input` (the repository's `verifyInput`), only `jobs`, the failed jobs' names one per line, are given to the workflow
// through that input, and the workflow runs those alone. With `sha` (its `verifySha`), the workflow is dispatched on the
// red run's branch with the commit in that input, and no branch is made.
export async function dispatchVerify(repo, run, { apply, a = api, log = console.log, runs = [], input = null, jobs = [], files = null, sha = null, why = "to tell a flake from a break", otherwise = "two red runs in a row confirm instead" } = {}) {
  const newer = newerPush(run, runs);
  if (newer) {
    log(`  not verifying run ${run.id}: run ${newer.id} at ${short(newer.head_sha)} is newer and decides`);
    return false;
  }
  const branch = sha ? run.head_branch ?? "main" : verifyBranch(run.head_sha);
  const file = String(run.path ?? "").split("@")[0].split("/").pop();
  const only = input && jobs.length ? { inputs: { [input]: jobs.join("\n"), ...filesOf(files) } } : {};
  const inputs = sha ? { inputs: { ...only.inputs, [sha]: run.head_sha } } : only;
  log(`  ${apply ? "" : "would "}dispatch ${file} on ${branch} ${sha ? `for ${short(run.head_sha)} (${sha})` : `(${short(run.head_sha)})`}${only.inputs ? ` for its failed job${jobs.length > 1 ? "s" : ""} only (${jobs.join(", ")})${filesSaid(files)}` : ""} ${why}`);
  if (!apply) return true;
  try {
    if (!sha) await a.post(`/repos/${repo}/git/refs`, { ref: `refs/heads/${branch}`, sha: run.head_sha }).catch((e) => {
      if (!/Reference already exists|422/.test(e.message)) throw e;
    });
    await dispatchAt(repo, file, branch, inputs.inputs ?? {}, { a, log, optional: only.inputs ? [files?.input, input] : null });
    return true;
  } catch (e) {
    // A refusal that stays until a person acts: no workflow_dispatch trigger (HTTP 422), a token that may not make the
    // branch or dispatch on it (HTTP 403), or no such workflow at that ref (HTTP 404). { refused }, so a caller that must
    // not wait in silence can say so.
    const refused = !isRateLimit(e) && /HTTP (403|404|422)\b/.test(e.message);
    log(`  could not dispatch ${file} (${e.message.slice(0, 120)}); ${refused ? "GitHub refuses it until that changes" : otherwise}`);
    return refused ? { refused: e.message } : false;
  }
}

// --- Scan: where a failure nothing in its range reaches began --------------------------------------------------------
// A reproduced failure that names nothing a merge in its range changed, among several pull requests, in a `bisectRuns`
// workflow: that workflow runs once at commits inside the range, SCAN of them at most and spread evenly, on
// `auto-revert/bisect-<sha>`. Read in commit order on later ticks, those runs narrow the range to the merge that broke it,
// and its cause check judges that merge. A consuming app, 2026-11-29: a Windows journey broke in a range of six merges
// whose push runs a shared concurrency group had cancelled; auto-revert said "no culprit" on every tick, and the break
// showed only when two release candidates failed ci 90 minutes later.
export const SCAN = 6;
// The commits to run at, oldest first, from a range's commits inside it (newest first).
export function scanAt(commits, n = SCAN) {
  const old = [...commits].reverse();
  if (old.length <= n) return old;
  return [...new Set(Array.from({ length: n }, (_, i) => old[Math.floor(((i + 1) * old.length) / (n + 1))]))];
}
// A bisect run given the failing tests' files (namedFiles) runs on a branch that names them, so whoever reads it knows what it
// ran (branchFiles): `-files-`, then each file with "+" for "/", joined by ",", one path component (no "/", so the caller's
// `auto-revert/bisect-*` filter matches it). A set whose name would pass BISECT_NAME_MAX, or a path with another character,
// gets the plain branch and whole jobs.
const BISECT_NAME_MAX = 200;
export function bisectBranch(sha, files = null) {
  const plain = `${BISECT}${sha.slice(0, 12)}`;
  if (!files || files.files.some((f) => !/^[\w./-]+$/.test(f) || f.includes(".."))) return { ref: plain, files: null };
  const ref = `${plain}-files-${files.files.map((f) => f.replaceAll("/", "+")).join(",")}`;
  return ref.length > BISECT_NAME_MAX ? { ref: plain, files: null } : { ref, files };
}
// The files a bisect run's branch names (bisectBranch), or null: a run of whole jobs.
export function branchFiles(branch) {
  const m = new RegExp(`^${BISECT}[0-9a-z]{12}-files-(.+)$`).exec(String(branch ?? ""));
  return m ? new Set(m[1].split(",").map((f) => f.replaceAll("+", "/"))) : null;
}
// With `named` (namedJobs: the repository's verifyInput and the red run's failed jobs), a bisect run runs those jobs alone,
// as a cause check's do: a consuming app's whole bisect runs took 93 hosted jobs each, 31 of them in 12 hours (2026-12-04).
// It judges only the jobs it ran (markPartial's `judged`): a failure in a job it skipped is unjudged there, and one that
// passed is never the workflow's green (verdicts), so it bounds only those failures' ranges (ourostack/.github#557's review).
// A commit from before the input gets a whole run (dispatchAt).
export async function dispatchScan(repo, red, commits, { apply, a = api, log = console.log, named = null, files = null }) {
  const file = String(red.path ?? "").split("@")[0].split("/").pop();
  files = named ? bisectBranch(commits[0].sha, files).files : null;
  log(`  ${apply ? "" : "would "}dispatch ${file} once at each of ${commits.length} commit${commits.length === 1 ? "" : "s"} from #${commits[0].pr ?? short(commits[0].sha)} to #${commits.at(-1).pr ?? short(commits.at(-1).sha)}${named ? `, its failed job${named.jobs.length > 1 ? "s" : ""} only (${named.jobs.join("; ")})` : ""}${filesSaid(files)}, to find where it began`);
  if (!apply) return;
  for (const c of commits) {
    const { ref } = bisectBranch(c.sha, files);
    try {
      await a.post(`/repos/${repo}/git/refs`, { ref: `refs/heads/${ref}`, sha: c.sha }).catch((e) => {
        if (!/Reference already exists|422/.test(e.message)) throw e;
      });
      await dispatchAt(repo, file, ref, named ? { [named.input]: named.jobs.join("\n"), ...filesOf(files) } : {}, { a, log, optional: [files?.input, named?.input] });
    } catch (e) {
      log(`  could not dispatch ${file} at ${short(c.sha)} (${e.message.slice(0, 120)}); the next tick tries again`);
    }
  }
}

// --- Cause check: the failing test at the culprit's parent and at the culprit, the same number of times ------------------
// A failure that a later main run passed, or that passed when its workflow ran again at the red commit, may be a race main
// already had rather than the culprit's (2026-11-28: a racy window test failed twice at a commit whose only pull request
// changed release promotion code, then passed on the next commit, and that pull request was reverted). So it is reverted only
// once its workflow, dispatched `causeRuns` times at each of the two commits, passed every time at the parent and failed it
// at least once at the culprit. A parent that fails it too is a race on main: no revert, and the flake issue gets it.
// Each cause check's runs are its own: the commit, the culprit, the run's index and the workflow name the branch, so two
// culprits that share a commit, or two workflows that blame one culprit, never count each other's runs.
export const CAUSE = "-cause-";
export const causePrefix = (sha, pr) => `${verifyBranch(sha)}${CAUSE}${pr}-`;
export const causeBranch = (sha, pr, i, wf) => `${causePrefix(sha, pr)}${i}-${wf}`;
// The workflow part of a cause check's branches: its workflow's stem, and with files (namedFiles) a digest of them, so a check
// for another set of files (its culprit blamed for one more failure since) never counts these runs: a file they didn't run
// would read as passed.
export const causeWf = (red, files) => `${stem(red)}${files ? `-f${createHash("sha1").update(files.files.join(" ")).digest("hex").slice(0, 8)}` : ""}`;

// One side of a cause check: the red run's workflow's runs dispatched on culprit `pr`'s cause branches at `sha`, each
// { run, running } or { run, keys: the failure keys it failed }, and how many were listed. A cancelled run, or one that
// failed on infrastructure only, judged nothing.
async function causeSide(repo, red, sha, pr, { a, files, cache = null, src = null, asOf = null, wf = stem(red) }) {
  const list = (await a.get(`/repos/${repo}/actions/runs?head_sha=${sha}&event=workflow_dispatch&per_page=100`)).workflow_runs ?? [];
  const ours = (b) => b.startsWith(causePrefix(sha, pr)) && b.slice(causePrefix(sha, pr).length).replace(/^\d+-/, "") === wf;
  const mine = list.map((x) => replay(x, asOf)).filter((x) => x && x.head_sha === sha && wfKey(x) === wfKey(red) && ours(String(x.head_branch ?? "")));
  const out = [];
  out.listed = mine.length;
  await prefetchJobs(a, cache, mine.filter((r) => r.status === "completed" && r.conclusion === "failure"));
  for (const r of mine) {
    if (r.status !== "completed") out.push({ run: r, running: true });
    else if (r.conclusion === "success") out.push({ run: r, keys: new Set() });
    else if (r.conclusion === "failure") {
      const got = await runFailures(repo, r, { a, files, cache, read: src ? (p) => src.read(sha, p) : null });
      if (got.failures) out.push({ run: r, keys: new Set(got.failures.map((f) => f.key)) });
    }
  }
  return out;
}

// The verdict over a culprit's failure keys, from each side's runs (causeSide) and the runs a side needs: "caused" (for one
// key, every parent run passed it and a culprit run failed it), "race" (a parent run failed it too) or "inconclusive" (both
// passed, or runs are missing); "running" while one is, "none" before any.
// `expected`: the runs each side needs, one count for both or [parent's, culprit's] (a side of repeats needs one run, a side
// of single tries n).
export function causeVerdict(keys, parent, culprit, expected) {
  if ([...parent, ...culprit].some((x) => x.running)) return { state: "running" };
  if (!parent.length && !culprit.length) return { state: "none" };
  const fails = (side, k) => side.filter((x) => x.keys.has(k));
  const [ep, ec] = Array.isArray(expected) ? expected : [expected, expected];
  const full = parent.length >= ep && culprit.length >= ec;
  const caused = full ? keys.find((k) => !fails(parent, k).length && fails(culprit, k).length) : undefined;
  const race = keys.find((k) => fails(parent, k).length);
  const key = caused ?? race ?? keys[0];
  return { state: "done", verdict: caused ? "caused" : race ? "race" : "inconclusive", key, parent: fails(parent, key).map((x) => x.run), culprit: fails(culprit, key).map((x) => x.run), runs: [parent.length, culprit.length] };
}

// Whether a cause check runs once at each commit with its failing tests' files repeated (the repo's `repeatInput` and
// `testInput`): only when every failure is a test in a file. A job's own failure (a step, no test) can be repeated only by
// running the workflow again, and one run would try it once, so a race the parent passes once would read as caused.
export const causeRepeats = (cfg, failures) => !!cfg.repeatInput && failures.length > 0 && failures.every((f) => f?.test && f.file);

// Dispatches the red run's workflow at each commit: `n` runs, each on its own cause branch, or, with `repeat`
// (causeRepeats), one run given `n` repeats through `repeatInput` and the failing tests' files through `testInput`.
export async function dispatchCause(repo, red, shas, pr, { n, cfg = {}, tests = [], named = null, files = null, repeat = false, apply, a = api, log = console.log }) {
  const file = String(red.path ?? "").split("@")[0].split("/").pop();
  files = named ? files : null;
  const inputs = { ...(repeat ? { [cfg.repeatInput]: String(n) } : {}), ...(repeat && cfg.testInput && tests.length ? { [cfg.testInput]: tests.join(" ") } : {}), ...(named ? { [named.input]: named.jobs.join("\n"), ...filesOf(files) } : {}) };
  log(`  ${apply ? "" : "would "}dispatch ${file} ${repeat ? `once with ${n} repeats` : `${n} times`} at each of ${shas.map(short).join(" and ")}${repeat && inputs[cfg.testInput] ? ` (${inputs[cfg.testInput]})` : ""}${named ? `, its failed job${named.jobs.length > 1 ? "s" : ""} only (${named.jobs.join("; ")})` : ""}${filesSaid(files)}, to find the cause`);
  if (!apply) return;
  const at = async (sha, i, given, optional = [files?.input, named?.input]) => {
    const ref = causeBranch(sha, pr, i, causeWf(red, files));
    await a.post(`/repos/${repo}/git/refs`, { ref: `refs/heads/${ref}`, sha }).catch((e) => {
      if (!/Reference already exists|422/.test(e.message)) throw e;
    });
    await dispatchAt(repo, file, ref, given, { a, log, optional });
  };
  // Without the repeats: the failed jobs alone (and their failing tests' files), `n` runs.
  const whole = named ? { [named.input]: named.jobs.join("\n"), ...filesOf(files) } : {};
  for (const sha of shas) {
    if (repeat) {
      try {
        await at(sha, 1, inputs, null);
        continue;
      } catch (e) {
        // A commit from before its workflow took the repeats: `n` runs there, never one run that tries the failure once.
        if (!/Unexpected inputs/.test(e.message)) throw e;
        log(`  ${file} at ${short(sha)} takes no ${cfg.repeatInput} input yet: ${n} runs there instead`);
      }
    }
    for (let i = 1; i <= n; i++) await at(sha, i, whole);
  }
}

// First red on a push run: re-run its failed jobs once. Attempt 2 is never re-run again; a 403 is logged and the tick goes on.
// A newer push of `run`'s workflow at another commit (`runs`, any status), or undefined: once one exists it gives main its
// verdict, so neither re-running nor verifying the older run tells main anything.
export const newerPush = (run, runs = []) =>
  runs.find((r) => wfKey(r) === wfKey(run) && r.event === "push" && r.id !== run.id && r.head_sha !== run.head_sha && newestFirst(null)(r, run) < 0);

// The push run of `run`'s workflow at its branch's head, when the head is another commit, or null. GitHub's run list can miss
// newer runs for minutes; the branch's ref can't. gatefold's App run 46915450757 was re-run at 17:07Z on 2026-12-02 while
// its list for main's pushes still named it the newest, though run 46930154067 had been running since 17:02; the re-run
// never started. Null when the head is the run's own commit, when the workflow has no run there (a push its paths skip),
// or when either can't be read.
export async function headRun(repo, run, a = api) {
  const branch = run.head_branch;
  const file = String(run.path ?? "").split("@")[0].split("/").pop();
  if (!branch || !file) return null;
  try {
    const head = (await a.get(`/repos/${repo}/git/ref/heads/${branch.split("/").map(encodeURIComponent).join("/")}`))?.object?.sha;
    if (!head || head === run.head_sha) return null;
    const body = await a.get(`/repos/${repo}/actions/workflows/${file}/runs?head_sha=${head}&per_page=5`);
    return (body.workflow_runs ?? []).find((r) => r.head_sha === head && r.event === "push" && r.id !== run.id) ?? null;
  } catch (e) {
    if (isRateLimit(e)) throw e;
    return null;
  }
}

// Not once a newer push of the same workflow exists (`runs`, any status, or a run at its branch's head: headRun): that run
// gives main its verdict, and re-running an older commit only spends runners (a consuming app's main run was re-run while a
// newer commit's ran: about 38 Mac jobs).
export async function rerunFailed(repo, run, { apply, a = api, log = console.log, runs = [] } = {}) {
  if ((run.run_attempt ?? 1) > 1 || run.status !== "completed" || run.event !== "push" || run.conclusion !== "failure") return false;
  const newer = newerPush(run, runs);
  if (newer) {
    log(`  not re-running run ${run.id}: run ${newer.id} at ${short(newer.head_sha)} is newer and decides`);
    return false;
  }
  const atHead = await headRun(repo, run, a);
  if (atHead) {
    log(`  not re-running run ${run.id}: ${run.head_branch} is at ${short(atHead.head_sha)} now, where run ${atHead.id} decides`);
    return false;
  }
  log(`  ${apply ? "" : "would "}re-run the failed jobs of run ${run.id} once (attempt 1)`);
  if (!apply) return true;
  try {
    await a.post(`/repos/${repo}/actions/runs/${run.id}/rerun-failed-jobs`, {});
    return true;
  } catch (e) {
    log(`  could not re-run run ${run.id} (${e.message.slice(0, 120)})`);
    return false;
  }
}

// Verify branches for commits main no longer needs verified are deleted.
export async function pruneVerify(repo, keep, { apply, a = api, log = console.log } = {}) {
  let refs = [];
  try {
    refs = await a.get(`/repos/${repo}/git/matching-refs/heads/${VERIFY}`);
  } catch {
    return;
  }
  for (const r of Array.isArray(refs) ? refs : []) {
    const name = r.ref.replace(/^refs\/heads\//, "");
    if (keep.has(name)) continue;
    log(`${repo}: ${apply ? "" : "would "}delete ${name}, no longer needed`);
    if (apply) await a.del(`/repos/${repo}/git/${r.ref}`).catch(() => {});
  }
}

// Names in code (camelCase, snake_case, $-names) a failure's assertion uses: the line of the test that carries the failure's
// message, and the failure text itself.
const KEYWORDS = new Set(["assert", "match", "equal", "deepEqual", "strictEqual", "const", "true", "false", "null", "undefined", "await", "async", "return", "function", "length", "expected", "actual", "operator", "failureType", "testCodeFailure", "duration_ms", "AssertionError", "ERR_ASSERTION"]);
export function codeNames(text) {
  return new Set([...String(text).matchAll(/[A-Za-z_$][\w$]{3,}/g)].map((m) => m[0]).filter((w) => !KEYWORDS.has(w) && (/[a-z][A-Z]|_|\$/.test(w))));
}
// PRs tied at the closest distance: the one whose change to that file touches the most names the failing assertion uses wins
// (#4081 changed `railBadge(e, { activityNew: ...` that hui-views asserts; #4089, newer, only moved another line of the same file).
export async function evidence(blame, f, { src, testSha }) {
  // The assertion's message, as node:test prints it (`error: "..."`, or `error: |-` and the lines under it).
  const err = /^\s*error: (?:[|>][-+]?\s*\n\s*)?["']?(.+?)["']?\s*$/m.exec(f.text ?? "")?.[1] ?? "";
  const pieces = err.split(/["'`\\]/).filter((x) => x.trim().length >= 12).map((x) => x.slice(0, 50));
  let assertion = "";
  if (f.file && pieces.length) {
    const test = (await src.read(testSha, f.file)) ?? "";
    assertion = test.split("\n").filter((l) => pieces.some((m) => l.includes(m))).join("\n");
  }
  const names = codeNames(`${assertion}\n${(f.text ?? "").split("\n").slice(0, 12).join("\n")}`);
  if (!names.size) return blame;
  const scored = await Promise.all(blame.ties.map(async (t) => {
    const changed = (await src.diff(t.sha, t.file)) ?? "";
    return { ...t, score: [...names].filter((n) => changed.includes(n)).length };
  }));
  const top = scored.reduce((a, b) => (b.score > a.score ? b : a));
  if (!top.score || scored.filter((x) => x.score === top.score).length > 1) return blame;
  return { ...top, ties: blame.ties, how: `${top.how}; of ${blame.ties.length} pull requests that did, its change has ${top.score} of the names the failing assertion uses` };
}

// Groups the attributed failures by culprit: [{ pr, sha, subject, failures, confirmed }].
export function culprits(results) {
  const m = new Map();
  for (const r of results.filter((x) => x.blame && !x.outside)) {
    const c = m.get(r.blame.pr) ?? { pr: r.blame.pr, sha: r.blame.sha, parent: r.blame.parent, subject: r.blame.subject, failures: [], confirmed: false, first: r.first };
    c.failures.push(r);
    c.confirmed ||= r.confirmed;
    c.flake = (c.flake ?? true) && r.flake;
    m.set(r.blame.pr, c);
  }
  return [...m.values()].sort((x, y) => y.pr - x.pr);
}

// The newest later run of the red run's workflow on main, at a commit that contains the culprit (`contains`, by commit
// order), that ran the failure and passed it: its job passed whole (skipped shards aside, one at least green) and, for a
// test, a log of that job shows the test passing (passedIn). A skipped or cancelled job, or a run that didn't run the test,
// counts as nothing. Reads up to `max` newer runs, newest first, running or done: a run still going counts for its finished jobs.
export async function laterPass(repo, runs, red, f, { a, order = null, contains = null, max = 3, asOf = null, cache = null }) {
  const pos = (sha) => order?.get(sha);
  const newer = runs
    .filter((r) => wfKey(r) === wfKey(red) && r.id !== red.id && r.head_sha !== red.head_sha && newestFirst(order)(r, red) < 0)
    .filter((r) => !order?.size || !contains || pos(r.head_sha) >= pos(contains))
    .sort(newestFirst(order))
    .slice(0, max);
  await prefetchJobs(a, cache, newer);
  for (const r of newer) if (await ranAndPassed(repo, r, f, { a, asOf, cache })) return r;
  return null;
}

// Whether run `r` ran failure `f` and passed it: every job of its name (`same` maps a job's name to the job it counts as)
// ended passed or skipped, one at least passed, and, for a test, a passing job's log shows the test passing (passedIn); for a
// job's own failure, its failing step ran and passed. A cancelled job, or a run that didn't run the test, is no pass.
export const ranAndPassed = async (repo, r, f, opts) => (await passIn(repo, r, f, opts)) === "passed";
// "passed", "skipped" (every job of its name skipped: one that runs only on push, in a dispatched run) or "missing".
async function passIn(repo, r, f, { a, asOf = null, cache = null, same = (n) => n }) {
  // Always the latest attempt's jobs: markPartial may have left a run's previous attempt in r.jobs.
  let jobs = await allJobs(a, cache, repo, r);
  if (asOf) jobs = jobs.map((j) => (j.completed_at && ms(j.completed_at) > ms(asOf) ? { ...j, status: "in_progress", conclusion: null } : j));
  const js = jobs.filter((j) => same(jobKey(j.name)) === same(f.job));
  if (js.length && js.every((j) => j.status === "completed" && j.conclusion === "skipped")) return "skipped";
  if (!js.length || !js.every((j) => j.status === "completed" && ["success", "skipped"].includes(j.conclusion)) || !js.some((j) => j.conclusion === "success")) return "missing";
  const passed = js.filter((x) => x.conclusion === "success");
  if (!f.test && f.step) await jobSteps(a, passed);
  if (!f.test) return !f.step || passed.some((j) => (j.steps ?? []).some((s) => s.name === f.step && s.conclusion === "success")) ? "passed" : "missing";
  for (const j of passed) {
    const k = `${j.id}/${f.key}`;
    let ran = cache?.passes?.[k];
    if (ran === undefined) {
      try {
        ran = await passedIn(a.lines(`/repos/${repo}/actions/jobs/${j.id}/logs`), f);
        if (cache) (cache.passes ??= {})[k] = ran;
      } catch {
        ran = false;
      }
    }
    if (ran) return "passed";
  }
  return "missing";
}

// Whether a passing job's log ran the failure's test and passed it: node:test's `ok N - <test>`, or, in a log with no TAP
// (a known-failing list's judge, which names each file it judged, not each case that passed), the test's file named. Never
// when the log skips the test: `# SKIP` or `# TODO` on its line, or its name or file in a "Not run:" list. Where the log
// says which file a passing case is in (a `# Subtest: <path>` around it, or a `location:` under it), it must be the
// failure's file: another file's case of the same name is no pass.
export async function passedIn(lines, f) {
  let ok = false, tap = false, named = false, skipped = false, notRun = false, found = false, around = null;
  // A Windows shard's paths use backslashes; a file matches whole, or after a "/" (subtest/x.test.ts isn't test/x.test.ts).
  const test = String(f.test).replace(/\\/g, "/");
  const file = f.file ? f.file.replace(/\\/g, "/") : null;
  const isFile = (p) => Boolean(file) && (p === file || p.endsWith(`/${file}`));
  const names = file ? new RegExp(`(?:^|[^\\w.-])${file.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\w/-]|\\.\\w)`) : null;
  for await (const raw of lines) {
    const line = String(raw).replace(STAMP, "").replace(ANSI, "").replace(/\r$/, "").replace(/\\/g, "/");
    if (/^\s*Not run\b.*:/i.test(line)) {
      notRun = true;
      continue;
    }
    if (notRun && !/^\s{2,}\S/.test(line)) notRun = false;
    if (notRun) {
      if (line.includes(test) || names?.test(line)) skipped = true;
      continue;
    }
    if (line.includes(test) && /#\s*(SKIP|TODO)\b/i.test(line)) skipped = true;
    const sub = /^(\s*)# Subtest: (\S*\/\S+\.[cm]?[jt]sx?)\s*$/.exec(line);
    if (sub) around = { indent: sub[1].length, file: sub[2] };
    const loc = /^\s*location: '(.+?)(?::\d+){0,2}'/.exec(line);
    if (found && loc && file && !isFile(loc[1])) found = false;
    const t = /^(\s*)(?:not )?ok \d+ - (.+?)(\s+#\s.*)?$/.exec(line);
    if (t || /^\s*\.\.\.\s*$/.test(line)) {
      ok ||= found;
      found = false;
    }
    if (names?.test(line)) named = true;
    if (!t) continue;
    tap = true;
    if (around && t[1].length <= around.indent) around = null;
    found = !line.trimStart().startsWith("not") && t[2].trim() === test && !t[3] && (!around || !file || isFile(around.file));
  }
  return !skipped && (ok || found || (!tap && named));
}

// Why a failure no longer needs its culprit reverted, or null: a commit on main since changed the test or a file its failure
// names (changedLater, first-parent commits after the red run with their files). A consuming app, 2026-11-20: two reverts of #4243
// were opened over a test #4252 had already fixed. A later run that passed it settles nothing on its own: a flaky
// regression passes now and then, so that starts a cause check (causeCheck) instead.
export function settledBy(f, { changedLater = [] } = {}) {
  const named = new Set(f.roots ?? (f.file ? [f.file] : []));
  const changed = named.size ? changedLater.find((c) => c.files?.some((x) => named.has(x))) : null;
  if (changed) return `${changed.pr ? `#${changed.pr}` : short(changed.sha)} (${short(changed.sha)}) changed ${changed.files.find((x) => named.has(x))} on main since`;
  return null;
}

const FLAKE_REASON = "passed when its workflow was dispatched at the same commit: a flake";

// What a culprit is left with once main's own failures are dropped must itself have reproduced: one that did and was
// dropped confirms nothing about the rest. Null when it did; else a flake (every one passed at the same commit) or a wait.
// Tandem, #7976 reverted #7963 for a WebKit test that passed when the burst ran again at its commit, because two of its
// other failures failed there again and were then found failing on main before it.
export function reproducedNow(c) {
  if ((c.failures ?? []).some((x) => x.confirmed)) return null;
  if ((c.failures ?? []).every((x) => x.flake)) return { action: "flake", reason: FLAKE_REASON };
  return { action: "wait", reason: "not yet reproduced: the verify run at the same commit decides" };
}

// Per culprit: { action: "revert" | "wait" | "skip" | "flake" | "known" | "issue", reason }.
export function decide(c, { later = [], openPrs = [], minutes, minRedMinutes, changedLater = [], namedOnly = false }) {
  const landed = fixLanded(later, c.pr);
  if (landed) return { action: "skip", reason: `${short(landed.sha)} on main since names #${c.pr}: ${landed.subject}` };
  // A failure blamed on the job's setup, or on a file its message names, is settled by a later change to that setup or file too.
  const also = (x) => (x.blame?.setup ? x.failure.setup ?? [] : x.blame?.message ? (x.blame.ties ?? [x.blame]).map((t) => t.file) : []);
  const settled = (c.failures ?? []).map((x) => settledBy(also(x).length ? { ...x.failure, roots: [...(x.failure.roots ?? []), ...also(x)] } : x.failure, { changedLater }));
  if (settled.length && settled.every(Boolean)) return { action: "skip", reason: settled.join("; ") };
  const open = fixPrOpen(openPrs, { number: c.pr }, c.sha) ?? fixForFailure(openPrs, (c.failures ?? []).map((x) => x.failure).filter(Boolean));
  if (open) return { action: "skip", reason: `a fix or revert PR is already open (#${open.number})` };
  if (!c.confirmed && c.flake) return { action: "flake", reason: FLAKE_REASON };
  if (!c.confirmed) return { action: "wait", reason: "not yet reproduced: the verify run at the same commit decides" };
  if (minutes < minRedMinutes) return { action: "wait", reason: `red for ${minutes}m, under ${minRedMinutes}m` };
  // namedOnly (a repository's revertOnlyNamed): reverted only when its range is that one pull request (a bisect or a single
  // merge named it); one picked among several by what it changed gets an issue for its lane instead. Tandem, 2026-11-24:
  // #5333 reverted #5289 over Windows failures #5289 didn't cause, picked from a range of several.
  // Named alone, too: a failure that names a file only this pull request in the range changed (coordinator ruling, Tandem,
  // 2026-11-25: #5789 added a product name to engine/crates/agents/tests/rules.rs, which test/product-names.test.ts names,
  // in a range of two, and got an issue rather than a revert).
  const alone = (x) => (x.prs ?? 1) <= 1 || (x.blame?.distance === 0 && x.blame?.pr === c.pr && (x.blame?.ties?.length ?? 1) === 1);
  const shared = (c.failures ?? []).find((x) => (x.prs ?? 1) > 1);
  if (namedOnly && shared && !(c.failures ?? []).some(alone)) return { action: "issue", reason: `#${c.pr} was picked from ${shared.prs} pull requests in the range (${shared.blame?.how ?? "by what it changed"}), not named alone` };
  return { action: "revert", reason: "reproduced" };
}

// --- Failures main already had: never blamed on the range -----------------------------------------------------------
// A failure that main's runs of the workflow already had in the KNOWN_HOURS before the range began (its base run), or whose
// test the repository's flake table names as an open known flake, did not begin in the range, so no pull request there is
// its culprit, unless that pull request changed the failing test or a file its failure names. Tandem, 2026-11-24: #5252
// reverted #5241 (types only, in test/organization.test.ts) for sent-echo-window.test.ts's mention test, which had failed
// the same way on main at d6e0dd53 and e2da1c5b before it (Windows runners' stalls and a reply-box bug, B172).
export const KNOWN_HOURS = 24;
/** The newest red runs before a range that are read for its failures (each a jobs list, and its failed jobs' logs once: --cache). */
export const KNOWN_RUNS = 12;
export const KNOWN_MARKER = "Not reverted by tools/red-main/auto-revert.mjs in ourostack/.github:";

// A test file of its own (not a helper, fixture or harness under a test directory), and a document.
const TEST_FILE = /(^|\/)[^/]+\.(test|spec)\.[cm]?[jt]sx?$/;
const NOT_A_TEST = /(^|\/)(helpers?|fixtures?|harness|support|__mocks__|__fixtures__)\//;
const DOC = /\.md$/;
// Why a pull request blamed only as the range's one pull request (nothing it changed reaches the failure) didn't cause it,
// or null (coordinator ruling, Tandem 2026-11-24, after #5252 reverted #5241, which typed one test file's readers): it
// changed only existing test files of its own and documents, so no product code, test helper or harness, workflow, CI
// config, package or lock file; it added, removed or renamed no test file, so no shard's files moved; and the failing test
// is none of its files (nor imports one: its distance to all of them is none).
export function loneCleared(c, f) {
  if (!c?.files?.length) return null;
  const changed = [...c.files, ...(c.deleted ?? [])];
  if (changed.some((x) => x.startsWith(".github/") || !((TEST_FILE.test(x) && !NOT_A_TEST.test(x)) || DOC.test(x)))) return null;
  if ([...(c.added ?? []), ...(c.deleted ?? [])].some((x) => TEST_FILE.test(x))) return null;
  if (f.file && changed.includes(f.file)) return null;
  return `#${c.pr} was blamed only as the range's one pull request, and it changed only test files and documents (${c.files.slice(0, 4).join(", ")}${c.files.length > 4 ? ", ..." : ""}), none that the failing test is or reaches, and added or removed no test file`;
}

// CI-only paths: the repository's workflows and actions, scripts, and documents. A test loads none of them unless it reaches
// them, through its imports or a path it names, or its job runs them.
const CI_ONLY = /^(\.github\/|scripts\/)/;
// What a test's job runs, at that commit: the workflow, a reusable workflow its job calls, the local actions it uses and the
// files its steps name (the script a step runs).
export async function jobRuns(read, run, job, files) {
  const wf = String(run?.path ?? "").split("@")[0];
  if (!wf) return new Set();
  const own = (await jobSource(read, wf, job)) ?? "";
  const caller = job.includes(" / ") ? (await jobSource(read, wf, job.slice(0, job.indexOf(" / ")))) ?? "" : "";
  const called = [...caller.matchAll(/uses:\s*\.\/(\.github\/workflows\/[^\s@#'"]+\.ya?ml)/g)].map((m) => m[1]);
  return new Set([wf, ...called, ...actionFiles(own, files), ...mentions(own, files)]);
}
// Why a test failure's culprit, blamed only as the range's one pull request (nothing it changed reaches the failure), is not
// blamed at all, or null: it changed (renamed and removed paths too) only CI-only paths and test files other than the failing
// one, none its job runs (`runs`, jobRuns), and added or removed no test file (that moves what each shard runs). Picked so, it was reverted for a racy window test on a change to two CI scripts (a consuming app,
// 2026-11-28); one that changed other code is decided by a cause check instead (byCause). A repository's `outsideRelease` patterns (auto-revert.json) name paths its release never contains (Tandem's website, 2026-12-01: a site-only stylesheet was reverted for a window test it can't reach); they count as paths the test doesn't load.
export function ciOnlyCleared(c, f, runs = new Set(), outside = []) {
  const changed = [...new Set([...(c?.files ?? []), ...(c?.deleted ?? [])])];
  if (!f.test || !changed.length || [...(c.added ?? []), ...(c.deleted ?? [])].some((x) => TEST_FILE.test(x))) return null;
  if (!changed.every((x) => x !== f.file && !runs.has(x) && (CI_ONLY.test(x) || DOC.test(x) || outside.some((p) => new RegExp(p).test(x)) || (TEST_FILE.test(x) && !NOT_A_TEST.test(x))))) return null;
  return `#${c.pr} was blamed only as the range's one pull request, and it changed only paths the test doesn't load (${changed.slice(0, 4).join(", ")}${changed.length > 4 ? ", ..." : ""}): CI, scripts, documents and other tests`;
}
// A culprit's failure that ciOnlyCleared spared, for the flake issue: the test, and the commits it failed and passed at.
export const ciOnlyLine = (pr, x, run) =>
  `#${pr}: \`${x.failure.test}\` (${x.failure.file ?? x.failure.jobs?.join(", ") ?? x.failure.job}) failed in main's \`${run.name}\` (${x.first.html_url}) at ${short(x.first.head_sha)} and passed at ${short(x.base.head_sha)}; ${x.ciOnly}, so it isn't blamed`;

// The open known flakes a repository's flake table names: under a heading "Open known flakes", each list item or table row
// naming a file in backticks. Returns Map(file -> that line).
export function openFlakes(md) {
  const out = new Map();
  let level = 0;
  for (const line of String(md ?? "").split("\n")) {
    const h = /^(#{1,6})\s+(.*)$/.exec(line);
    if (h) {
      if (level && h[1].length <= level) level = 0;
      if (/\bopen known flakes\b/i.test(h[2])) level = h[1].length;
      continue;
    }
    if (!level || !/^\s*(?:[-*]|\|)/.test(line) || /^\s*\|\s*-/.test(line)) continue;
    for (const m of line.matchAll(/`([^`\s]+\.[A-Za-z]+)(?::\d+)?`/g)) if (!out.has(m[1])) out.set(m[1], line.trim().replace(/^[-*|]\s*/, "").slice(0, 300));
  }
  return out;
}

// Whether a run is at a commit before a suspect's tree: on main's first-parent line (`order`) at or before its parent. When
// the parent isn't in `order`, a push run created before `before` (the range's start), as before.
export const beforeTree = (order, parent, before) => (r) => {
  const p = parent ? order?.get(parent) : undefined;
  if (p !== undefined) return (order.get(r.head_sha) ?? Infinity) <= p;
  return r.event === "push" && ms(r.created_at) < ms(before);
};

// Main's red runs of the run's workflow from `hours` before `before` until `until`, newest first, that `keep` admits (by
// default push runs created before `before`; beforeTree: at a commit before the suspect's tree), at most `max`, with their
// failures: [{ run, keys, failures }]. With `bisect`, its runs on a bisect branch are read too. A bursting workflow bisects
// and passes in between, so its red at an older commit is often a run created after the range began (a consuming app,
// 2026-11-28: a window test family failed main's bursts at three commits before a pull request's tree, and that pull
// request was blamed for it twice). A red run judged on a bisect branch reads them as a push run does.
export async function earlierReds(repo, run, before, { a, files, cache = null, src = null, hours = KNOWN_HOURS, max = KNOWN_RUNS, until = before, bisect = false, keep = null }) {
  const from = ms(before) - hours * 3600000;
  const to = Math.max(ms(until), ms(before));
  const admit = keep ?? ((r) => r.event === "push" && ms(r.created_at) < ms(before));
  const range = encodeURIComponent(`${new Date(from).toISOString()}..${new Date(to).toISOString()}`);
  const base = `/repos/${repo}/actions/workflows/${run.workflow_id}/runs?per_page=100&created=${range}`;
  const list = [
    ...((await a.get(`${base}&branch=main&event=push`)).workflow_runs ?? []),
    ...(bisect ? ((await a.get(`${base}&event=workflow_dispatch`)).workflow_runs ?? []).filter((r) => String(r.head_branch ?? "").startsWith(BISECT)) : []),
  ];
  const reds = list
    .filter((r) => r.status === "completed" && ["failure", "cancelled"].includes(r.conclusion) && ms(r.created_at) >= from && ms(r.updated_at ?? r.created_at) <= to && r.id !== run.id && admit(r))
    .sort((x, y) => ms(y.created_at) - ms(x.created_at))
    .slice(0, max);
  const out = [];
  await prefetchJobs(a, cache, reds);
  for (const r of reds) {
    const got = await runFailures(repo, r, { a, files, cache, read: src ? (p) => src.read(r.head_sha, p) : null });
    if (got.failures) out.push({ run: r, keys: new Set(got.failures.map((f) => f.key)), failures: got.failures });
  }
  return out;
}

// The same failing test: the same key, or the same file where either log names no case (a list judge's red for a whole file).
const sameTest = (f, g) => g.key === f.key || Boolean(f.file && g.file === f.file && (f.test === f.file || g.test === g.file));
// The earlier red (earlierReds) that already failed this failure's test, or undefined.
export const seenBefore = (f, earlier = []) => earlier.find((e) => e.keys.has(f.key) || (e.failures ?? []).some((g) => sameTest(f, g)));
// A failure a suspect isn't blamed for because main failed it before the suspect's tree, for the flake issue.
export const earlierLine = (pr, f, seen) =>
  `#${pr}: ${f.test ? `\`${f.test}\` (${f.file ?? f.job})` : `job \`${f.job}\``} failed on main at ${short(seen.run.head_sha)} (${seen.run.html_url}), before #${pr}'s tree, so main already had it and #${pr} isn't blamed`;

// Why one attributed failure (an analyse result) is not its culprit's, or null: main already had it (`earlier`, from
// earlierReds), or its test is an open known flake (`flakes`, from openFlakes). Never when the culprit touched it.
export function knownBefore(x, { pr, earlier = [], flakes = new Map(), flakeDoc = "the flake table" }) {
  if (x.touched) return null;
  if (x.cleared) return x.cleared;
  const f = x.failure;
  const flake = f.file ? flakes.get(f.file) : null;
  if (flake) return `${f.file} is an open known flake in ${flakeDoc}: ${flake}`;
  const seen = seenBefore(f, earlier);
  if (seen) return `it failed the same way on main before #${pr}: ${seen.run.html_url} (${short(seen.run.head_sha)}, ${hhmm(seen.run.created_at)})`;
  return null;
}

// Posts the evidence on the pull request it didn't revert, once per pull request.
export async function postKnown(repo, c, reasons, { run, apply, a = api, log = console.log }) {
  const body = [
    `${KNOWN_MARKER} main's \`${run.name}\` went red (${run.html_url}) and blamed #${c.pr}, but none of its failures is #${c.pr}'s:`,
    "",
    ...c.failures.map((x, i) => `- ${x.failure.test ? `\`${x.failure.test}\` (${x.failure.file ?? x.failure.jobs.join(", ")})` : `job \`${x.failure.job}\`${x.failure.step ? `, step "${x.failure.step}"` : ""}`}: ${reasons[i]}.`),
    "",
    "So #" + c.pr + " stays. A failure in what it changed, or one main never had before, is still reverted.",
  ].join("\n");
  log(`  ${apply ? "" : "would "}post the evidence on #${c.pr}`);
  if (!apply) return;
  const had = (await a.get(`/repos/${repo}/issues/${c.pr}/comments?per_page=100`)) ?? [];
  if (had.some((m) => String(m.body ?? "").includes(KNOWN_MARKER))) return log(`  #${c.pr} already has it`);
  await a.post(`/repos/${repo}/issues/${c.pr}/comments`, { body });
}

// GitHub's revert of a culprit that conflicts with main (a later merge changed the same lines): said once on the culprit, for
// its lane to revert or fix by hand, and not a failure of the tick (a consuming app's ticks exited red for 9 hours on one, its
// #11321, 2026-12-04). Each tick still tries the revert, so one main no longer conflicts with opens.
export const CONFLICT_MARKER = "Revert conflicted, said by tools/red-main/auto-revert.mjs in ourostack/.github:";
export const CONFLICT = /\bmerge conflict\b/i;
export async function noteConflict(repo, c, error, { run, apply, a = api, log = console.log }) {
  log(`  ${apply ? "" : "would "}say on #${c.pr} that its revert conflicts with main`);
  if (!apply) return;
  const had = (await a.get(`/repos/${repo}/issues/${c.pr}/comments?per_page=100`)) ?? [];
  if (had.some((m) => String(m.body ?? "").includes(CONFLICT_MARKER))) return log(`  #${c.pr} already has it`);
  await a.post(`/repos/${repo}/issues/${c.pr}/comments`, { body: `${CONFLICT_MARKER} main's \`${run.name}\` is red (${run.html_url}) and its failures are #${c.pr}'s, but GitHub's revert of #${c.pr} conflicts with main (${error.slice(0, 160)}). Next: its lane reverts or fixes it by hand. auto-revert tries the revert again each tick and says nothing more here.` });
}

// A declined revert's line for the flake issue: the culprit it spared, the test, and the runs that failed and passed it.
export const flakeLine = (pr, x, run) =>
  `#${pr}: ${x.failure.test ? `\`${x.failure.test}\` (${x.failure.file ?? x.failure.jobs.join(", ")})` : `job \`${x.failure.job}\`${x.failure.step ? `, step "${x.failure.step}"` : ""}`} failed in main's \`${run.name}\` (${x.first.html_url}) and passed when ${x.verify?.html_url ?? "its workflow"} ran at the same commit (${short(x.first.head_sha)})`;

// The repository's one open issue for declined reverts (cfg.flakeIssue: { title, labels }), found by title: a new line is
// added to its body, never a comment per tick; opened when none is open. Closing it once its flakes are fixed starts the next.
export async function flakeIssue(repo, { title, labels = [] }, lines, { apply, a = api, log = console.log }) {
  const q = labels.length ? `&labels=${encodeURIComponent(labels.join(","))}` : "";
  const open = apply ? ((await a.get(`/repos/${repo}/issues?state=open&per_page=100${q}`)) ?? []) : [];
  const had = open.filter((i) => i.title === title && !i.pull_request).sort((x, y) => x.number - y.number)[0];
  const body = String(had?.body ?? "");
  const fresh = [...new Set(lines)].filter((l) => !body.includes(l));
  if (!fresh.length) return log(`  the flake issue #${had.number} already lists them`);
  log(`  ${apply ? "" : "would "}${had ? `add ${fresh.length} to the flake issue #${had.number}` : `open the flake issue "${title}"`}`);
  if (!apply) return;
  const items = fresh.map((l) => `- ${l}`).join("\n");
  if (had) return a.patch(`/repos/${repo}/issues/${had.number}`, { body: `${body.trimEnd()}\n${items}` });
  const head = `Auto-revert declined to revert these pull requests: each failure passed when its workflow ran again at the same commit, or failed without the pull request too. Each is a flake to fix, by its test's owner. ${FLAKE_MARKER}`;
  await a.post(`/repos/${repo}/issues`, { title, body: `${head}\n\n${items}`, labels });
}
export const FLAKE_MARKER = "Written by tools/red-main/auto-revert.mjs in ourostack/.github.";

export const SUSPECT_MARKER = "Opened by tools/red-main/auto-revert.mjs in ourostack/.github instead of a revert:";
// One open issue per suspect pull request, for its lane: what failed, the range, and why it wasn't reverted.
export async function suspectIssue(repo, c, reason, { run, apply, log = console.log, a = api }) {
  const title = `Main red: #${c.pr} is one suspect of several for main's ${run.name}`;
  log(`  ${apply ? "" : "would "}open issue "${title}"`);
  if (!apply) return null;
  const open = (await a.get(`/repos/${repo}/issues?state=open&per_page=100`)) ?? [];
  if (open.some((i) => String(i.body ?? "").includes(SUSPECT_MARKER) && i.title === title)) return log(`  already open`);
  const lines = c.failures.map((r) => `- ${r.failure.test ? `\`${r.failure.test}\` (${r.failure.file ?? r.failure.jobs.join(", ")})` : `job \`${r.failure.job}\``}: first failed in ${r.first.html_url} (${short(r.first.head_sha)}), passed in ${r.base.html_url} (${short(r.base.head_sha)}); ${r.prs} pull requests between.`);
  const body = [`Main's \`${run.name}\` is red (${run.html_url}). ${reason}, so it is not reverted.`, "", ...lines, "", `#${c.pr}'s lane: check whether it's yours; fix forward, or revert it yourself. ${SUSPECT_MARKER}`].join("\n");
  const made = await a.post(`/repos/${repo}/issues`, { title, body });
  log(`  opened ${made?.html_url ?? "the issue"}`);
  return made;
}

// What a revert needs to be judged again before it merges, kept in its body as a hidden comment: the red run, the culprit,
// its parent and each failure.
const DATA = /<!-- auto-revert: (\{.*?\}) -->\n*/s;
export function revertData(body) {
  try {
    return JSON.parse(DATA.exec(String(body ?? ""))?.[1] ?? "null");
  } catch {
    return null;
  }
}
// This tool's closed, unmerged reverts, with their data, from the 300 pull requests closed or edited last (pull-requests:
// read is all it needs); null when they can't be read.
export async function closedReverts(repo, a) {
  const out = [];
  for (let page = 1; page <= 3; page++) {
    const got = await a.get(`/repos/${repo}/pulls?state=closed&sort=updated&direction=desc&per_page=100&page=${page}`).catch(unlessLimited(null));
    if (!Array.isArray(got)) return null;
    for (const p of got) if (!p.merged_at && String(p.body ?? "").includes(MARKER) && revertData(p.body)) out.push({ number: p.number, data: revertData(p.body) });
    if (got.length < 100) break;
  }
  return out;
}
// The failures a closed revert still failed at its own head (revertProof keeps them in its data): "<culprit>|<failure
// key>|<commit it first failed at>", each a pull request analyse passes over for that failure.
export const ruledOutBy = (closed) => new Set((closed ?? []).flatMap(({ data: d }) => (d.failures ?? []).filter((f) => d.cleared?.includes(f.key)).map((f) => `${d.pr}|${f.key}|${f.first}`)));
// A revert's body as its merge commit's message: without the hidden data or any AI credit.
export const plainBody = (body) => cleanBody(String(body ?? "").replace(DATA, ""));
const dataLine = (data) => `<!-- auto-revert: ${JSON.stringify(data).replace(/>/g, "\\u003e")} -->`;

// `first`: the commit each failure first failed at, so a revert closed for it holds back only that red stretch's.
export function revertBody({ repo, c, run, minutes }) {
  const data = { run: run.id, pr: c.pr, sha: c.sha, parent: c.parent ?? null, failures: c.failures.map((x) => ({ key: x.failure.key, test: x.failure.test, file: x.failure.file, job: x.failure.job, jobs: x.failure.jobs, step: x.failure.step, first: x.first?.head_sha, ...(x.passedVerify || x.flake ? { passedVerify: true } : {}), ...(x.blame?.distance === Infinity ? { lone: true } : {}), ...(x.touched ? { touched: true } : {}), before: x.base?.created_at ?? x.first?.created_at })) };
  const lines = c.failures.map((r) => `- ${r.failure.test ? `\`${r.failure.test}\` (${r.failure.file ?? r.failure.jobs.join(", ")})` : `job \`${r.failure.job}\`${r.failure.step ? `, step "${r.failure.step}"` : ""}`}: first failed in ${r.first.html_url} (${short(r.first.head_sha)}), passed in ${r.base.html_url} (${short(r.base.head_sha)}); of the ${r.prs} pull requests between, #${c.pr} ${r.blame.how}. Failed in ${r.runs} run${r.runs > 1 ? "s" : ""}${r.runs >= 2 ? " in a row" : r.confirmed ? `, and again when ${r.verify?.html_url ?? "its workflow"} ran at the same commit` : r.flake ? `, and passed when ${r.verify?.html_url ?? "its workflow"} ran at the same commit` : ""}.`);
  return [
    dataLine(data),
    `Automatic revert of #${c.pr} (${c.subject.replace(/\s*\(#\d+\)\s*$/, "")}).`,
    "",
    `Main's \`${run.name}\` in ${repo} has been red for ${minutes} minutes (${run.html_url}). What it failed and why #${c.pr}:`,
    "",
    ...lines,
    "",
    `Merging this turns those failures green. Re-land #${c.pr} with the fix; to keep it instead, close this and fix forward. ${MARKER}`,
  ].join("\n");
}

// --- GitHub ----------------------------------------------------------------------------------------------------------

const run = promisify(execFile);
// A new issue (for a suspect picked from several) uses ISSUE_TOKEN when set: the caller's own GITHUB_TOKEN with issues: write.
// A fine-grained GH_TOKEN without Issues was refused with HTTP 403 ("Resource not accessible by personal access token",
// Tandem, 2026-11-26), and no issue was opened. Comments stay GH_TOKEN's: each is on a pull request (the evidence on one
// that stays, the owner on a revert), which the caller's token, with pull-requests: read, was refused with HTTP 403
// ("Resource not accessible by integration", #6869's evidence, 2026-11-26), and GH_TOKEN's pull-requests: write allows.
export const ISSUE_WRITE = /^\/repos\/[^/]+\/[^/]+\/issues(\/\d+)?$/;
// QUERY is a GraphQL read (api.query), sent as a POST with the reading token.
export const envFor = (method, path, env = process.env) =>
  (method === "GET" || method === "QUERY") && env.READ_TOKEN ? { ...env, GH_TOKEN: env.READ_TOKEN }
  : method !== "GET" && env.ISSUE_TOKEN && ISSUE_WRITE.test(path) ? { ...env, GH_TOKEN: env.ISSUE_TOKEN }
  : env;
// gh's own error, without the request trace GH_DEBUG adds before it ("* Request at", "> GET", "< HTTP/2.0 502"): kept from the
// front, the trace hid the error and its HTTP status, so a 5xx was never tried again (Tandem, 2026-11-27: "could not check:
// GET ...: * Request at ...").
// GitHub's rate limit refusal runs past 200 characters, so a cut one still says so (2026-11-29: "08:04:20 UTC. For more on
// scraping GitHub" was all that was left, and isRateLimit didn't see it).
export const ghError = (stderr) => {
  const all = String(stderr ?? "").split("\n").filter((l) => l.trim() && !/^[*<>] /.test(l)).join("\n").trim();
  const kept = all.slice(-200);
  return RATE_LIMIT.test(all) && !RATE_LIMIT.test(kept) ? `API rate limit exceeded: ${kept}` : kept;
};
// GitHub's own transient failures (5xx, a reset connection) are tried once more after a pause.
async function http5(method, path, body) {
  try {
    return await http1(method, path, body);
  } catch (e) {
    if (!/HTTP 5\d\d|ECONNRESET|ETIMEDOUT|EOF/.test(e.message)) throw e;
    await new Promise((r) => setTimeout(r, 5000));
    return http1(method, path, body);
  }
}
async function http(method, path, body) {
  try {
    return await http5(method, path, body);
  } catch (e) {
    if (!(await untilReset(e, quota(method, path)))) throw e;
    return http5(method, path, body);
  }
}

// A call GitHub refused for its rate limit waits for the quota's reset and is tried once more, when the reset comes before
// `deadline` (the caller's AUTO_REVERT_DEADLINE, epoch ms: its job's time limit); otherwise its error keeps the reset
// (e.reset, epoch ms), so main asks for a run after it. A consuming app, 2026-11-29: its write token's quota was spent for
// 15 minutes while main stayed red.
export async function untilReset(e, { reset, deadline, now = Date.now, sleep = (ms) => new Promise((r) => setTimeout(r, ms)) }) {
  if (!isRateLimit(e)) return false;
  const at = await reset().catch(() => null);
  if (at === null) return false;
  if (at + 1000 > deadline) {
    e.reset = at;
    return false;
  }
  await sleep(Math.max(0, at + 1000 - now()));
  return true;
}
// When the quota that refused a call comes back: its reset, or a minute on for a secondary limit (some calls still left).
const quota = (method, path) => ({
  deadline: Number(process.env.AUTO_REVERT_DEADLINE) || 0,
  reset: async () => {
    const r = JSON.parse((await run("gh", ["api", "rate_limit"], { env: envFor(method, path) })).stdout).resources[path === "/graphql" ? "graphql" : "core"];
    return r.remaining > 0 ? Date.now() + 60000 : r.reset * 1000;
  },
});
async function http1(method, path, body) {
  const args = ["api", "-X", method === "QUERY" ? "POST" : method, path.replace(/^\/graphql$/, "graphql"), ...(body ? ["--input", "-"] : [])];
  const child = run("gh", args, { maxBuffer: 64 * 1024 * 1024, env: envFor(method, path) });
  if (body) child.child.stdin.end(JSON.stringify(body));
  else child.child.stdin.end();
  let out;
  try {
    out = (await child).stdout;
  } catch (err) {
    throw new Error(`${method} ${path}: ${ghError(err.stderr) || String(err.message).trim().slice(0, 200)}`);
  }
  try {
    return JSON.parse(out);
  } catch {
    return out;
  }
}
// A job's log, a line at a time: logs run to hundreds of megabytes, so they are streamed, never held.
async function* lines(path) {
  let n = 0;
  try {
    for await (const l of lines1(path)) yield (n++, l);
  } catch (e) {
    if (n || !(await untilReset(e, quota("GET", path)))) throw e;
    yield* lines1(path);
  }
}
async function* lines1(path) {
  const child = spawn("gh", ["api", path, "--allow-escape-sequences"], { env: envFor("GET", path), stdio: ["ignore", "pipe", "pipe"] });
  let err = "";
  child.stderr.on("data", (d) => (err += d));
  const done = new Promise((res) => child.on("close", res));
  yield* createInterface({ input: child.stdout, crlfDelay: Infinity });
  if ((await done) !== 0) throw new Error(`GET ${path}: ${ghError(err)}`);
}
export const api = {
  get: (path) => http("GET", path),
  post: (path, body) => http("POST", path, body ?? {}),
  put: (path, body) => http("PUT", path, body ?? {}),
  patch: (path, body) => http("PATCH", path, body ?? {}),
  del: (path) => http("DELETE", path),
  lines,
  graphql: (query, variables) => graphqlData(() => http("POST", "/graphql", { query, variables }), { retry: (e) => untilReset(e, quota("POST", "/graphql")) }),
  // A read: its data even beside errors (a node gone since its run was listed is null), but never past a rate limit.
  query: (query, variables) => graphqlData(() => http("QUERY", "/graphql", { query, variables }), { partial: true, retry: (e) => untilReset(e, quota("QUERY", "/graphql")) }),
};

// A GraphQL answer's data. GraphQL's rate limit comes as HTTP 200 with a RATE_LIMITED error, past http()'s wait for the reset:
// it waits here (`retry`, untilReset) and is tried once more, or throws a rate-limit error, so the tick stops and asks to run
// after the reset (rerun_at). Any other error throws, or with `partial` (a read) only when there is no data.
export async function graphqlData(send, { partial = false, retry }) {
  for (let tried = 0; ; tried++) {
    const r = await send();
    if (!r.errors) return r.data;
    const limited = r.errors.some((e) => e.type === "RATE_LIMITED");
    const message = r.errors.map((e) => e.message).join("; ");
    const err = new Error(limited && !RATE_LIMIT.test(message) ? `API rate limit exceeded: ${message}` : message);
    if (limited && !tried && (await retry(err))) continue;
    if (limited || !partial || !r.data) throw err;
    return r.data;
  }
}

// Counts every API call a run makes, by method.
export function counted(a = api) {
  const calls = { GET: 0, POST: 0, graphql: 0, query: 0 };
  return {
    calls,
    get: (p) => (calls.GET++, a.get(p)),
    lines: (p) => (calls.GET++, a.lines(p)),
    post: (p, b) => (calls.POST++, a.post(p, b)),
    put: (p, b) => (calls.POST++, a.put(p, b)),
    patch: (p, b) => (calls.POST++, a.patch(p, b)),
    del: (p) => (calls.POST++, a.del(p)),
    graphql: (q, v) => (calls.graphql++, a.graphql(q, v)),
    query: (q, v) => (calls.query++, a.query(q, v)),
  };
}

// --- The repository's history, from git ------------------------------------------------------------------------------

// In Actions, git authenticates with the reading token through the environment (GIT_CONFIG_*), never the command line or a
// config file, so no error message or log line can carry it. Elsewhere git uses the machine's own sign-in.
function gitEnv() {
  const token = process.env.GITHUB_ACTIONS === "true" ? process.env.READ_TOKEN || process.env.GH_TOKEN : "";
  if (!token) return process.env;
  const header = `AUTHORIZATION: basic ${Buffer.from(`x-access-token:${token}`).toString("base64")}`;
  return { ...process.env, GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "http.https://github.com/.extraheader", GIT_CONFIG_VALUE_0: header, GIT_TERMINAL_PROMPT: "0" };
}
// `at`: ["-C", dir] for a working clone, ["--git-dir", dir] for a bare one (some machines refuse -C on a bare repository).
const git = (at, args) =>
  run("git", [...at, ...args], { maxBuffer: 256 * 1024 * 1024, env: gitEnv() }).then(
    (r) => r.stdout,
    (e) => {
      throw new Error(`git ${args[0]} failed: ${String(e.stderr ?? "").trim().split("\n").pop()?.slice(0, 200) ?? ""}`);
    },
  );

function gitInput(at, args, input, env = {}) {
  const child = run("git", [...at, ...args], { maxBuffer: 256 * 1024 * 1024, env: { ...gitEnv(), ...env } });
  child.child.stdin.end(input);
  return child.then(
    (r) => r.stdout,
    (e) => {
      throw new Error(`git ${args.filter((x) => !x.startsWith("-"))[0]} failed: ${String(e.stderr ?? "").trim().split("\n").pop()?.slice(0, 200) ?? ""}`);
    },
  );
}

// One `git cat-file --batch` for every read: `<sha>:<path>` in, the blob (or null when there is none) out, in order.
function catFile(at) {
  let child = null;
  let buf = Buffer.alloc(0);
  const waiting = [];
  const pump = () => {
    while (waiting.length) {
      const nl = buf.indexOf(10);
      if (nl < 0) return;
      const head = /^\S+ (\w+) (\d+)$/.exec(buf.subarray(0, nl).toString());
      if (!head) {
        buf = buf.subarray(nl + 1);
        waiting.shift()(null);
        continue;
      }
      const size = Number(head[2]);
      if (buf.length < nl + 1 + size + 1) return;
      const body = buf.subarray(nl + 1, nl + 1 + size).toString("utf8");
      buf = buf.subarray(nl + 1 + size + 1);
      waiting.shift()(head[1] === "blob" ? body : null);
    }
  };
  const read = (spec) =>
    new Promise((resolve) => {
      if (!child) {
        child = spawn("git", [...at, "cat-file", "--batch"], { env: gitEnv(), stdio: ["pipe", "pipe", "ignore"] });
        child.stdout.on("data", (d) => {
          buf = Buffer.concat([buf, d]);
          pump();
        });
        child.on("close", () => waiting.splice(0).forEach((w) => w(null)));
        child.stdin.on("error", () => {});
      }
      waiting.push(resolve);
      child.stdin.write(`${spec}\n`);
    });
  read.close = () => child?.stdin.end();
  return read;
}

// A clone to read commits and files from: `dir` as given, or a blobless clone of the repo's main of its own.
export async function gitSource(repo, { dir = null, asOf = null } = {}) {
  let at = ["-C", dir];
  if (!dir) {
    dir = join(process.env.RUNNER_TEMP ?? join(homedir(), ".cache"), "auto-revert", repo.replace("/", "__"));
    if (!existsSync(join(dir, "HEAD"))) {
      mkdirSync(dirname(dir), { recursive: true });
      await git([], ["clone", "-q", "--bare", "--filter=blob:none", "--single-branch", "--branch", "main", `https://github.com/${repo}.git`, dir]);
    }
    at = ["--git-dir", dir];
  }
  await git(at, ["fetch", "-q", "origin", "+refs/heads/main:refs/remotes/origin/main"]).catch(() => {});
  const lists = new Map();
  const reads = new Map();
  const until = asOf ? [`--until=${new Date(asOf).toISOString()}`] : [];
  const batch = catFile(at);
  // The tree's file list, and, in a blobless clone, every source file's blob at that commit fetched in one request rather
  // than one lazy fetch per file the attribution reads.
  async function tree(sha) {
    const entries = (await git(at, ["ls-tree", "-r", "-z", sha])).split("\0").filter(Boolean).map((e) => {
      const [meta, path] = e.split("\t");
      return { oid: meta.split(" ")[2], type: meta.split(" ")[1], path };
    });
    const code = entries.filter((e) => e.type === "blob" && CODE.test(e.path)).map((e) => e.oid);
    const have = await gitInput(at, ["cat-file", "--batch-check"], code.join("\n") + "\n", { GIT_NO_LAZY_FETCH: "1" });
    const missing = have.split("\n").filter((l) => l.endsWith(" missing")).map((l) => l.split(" ")[0]);
    if (missing.length) await gitInput(at, ["-c", "fetch.negotiationAlgorithm=noop", "fetch", "-q", "--no-tags", "--no-write-fetch-head", "--recurse-submodules=no", "--filter=blob:none", "--stdin", "origin"], missing.join("\n") + "\n");
    return new Set(entries.map((e) => e.path));
  }
  return {
    dir,
    close: () => batch.close(),
    files(sha) {
      if (!lists.has(sha)) lists.set(sha, tree(sha));
      return lists.get(sha);
    },
    read(sha, path) {
      const k = `${sha}:${path}`;
      if (!reads.has(k)) reads.set(k, batch(k));
      return reads.get(k);
    },
    // First-parent commits in (base, head], newest first, with the files each changed and the PR it landed (squash or merge).
    async commits(base, head) {
      const out = await git(at, ["log", "--first-parent", "--no-renames", "--format=%x1e%H%x1f%P%x1f%cI%x1f%s", "--name-status", `${base}..${head}`]);
      return parseLog1e(out);
    },
    // Main's first-parent commits, newest last: sha -> position, so runs are judged in commit order, not by finish time.
    async order() {
      const shas = (await git(at, ["rev-list", "--first-parent", "--max-count=2000", ...until, "refs/remotes/origin/main"])).split("\n").filter(Boolean);
      return new Map(shas.map((sha, i) => [sha, shas.length - i]));
    },
    // Commits on main after `sha` (up to asOf), with their messages, to see a fix or revert that already landed.
    async later(sha) {
      const out = await git(at, ["log", "--first-parent", ...until, "--format=%x1e%H%x1f%P%x1f%cI%x1f%s%x1f%b", `${sha}..refs/remotes/origin/main`]);
      return out.split("\x1e").filter((s) => s.trim()).map((rec) => {
        const [sha, , at, subject, body] = rec.split("\x1f");
        return { sha, at, subject, body };
      });
    },
    // The lines a commit changed in one file (its +/- lines), for evidence().
    async diff(sha, path) {
      try {
        return (await git(at, ["show", "--format=", "--no-ext-diff", "-U0", sha, "--", path])).split("\n").filter((l) => /^[-+](?![-+]{2})/.test(l)).join("\n");
      } catch {
        return null;
      }
    },
    async mergeChecks() {
      try {
        return JSON.parse(await git(at, ["cat-file", "blob", "refs/remotes/origin/main:.github/merge-checks.json"])).required ?? null;
      } catch {
        return null;
      }
    },
  };
}
// `git log --name-status` records: each line is "<status>\t<path>" (a bare path, from --name-only, counts as modified).
export function parseLog1e(out) {
  return out.split("\x1e").filter((s) => s.trim()).map((rec) => {
    const [head, ...rest] = rec.split("\n");
    const [sha, parents, at, subject] = head.split("\x1f");
    // A squash ends "(#N)"; GitHub's merge commit for a pull request reads "Merge pull request #N from <owner>/<branch>".
    // Gatefold lands its pull requests that way; reading only squashes left its ranges with no pull request at all
    // (main run 47209166097, #974's 1029260f). Another merge ("Merge branch ... (#7)") is no pull request's.
    const merge = parents.trim().split(" ").length > 1;
    const pr = Number((merge ? /^Merge pull request #(\d+) from \S/ : /\(#(\d+)\)\s*$/).exec(subject)?.[1]) || null;
    const entries = rest.map((l) => l.trim()).filter(Boolean).map((l) => (/^[ACDMRTUX]\d*\t/.test(l) ? l.split("\t") : ["M", l]));
    // A rename adds its new path and removes its old one; a copy adds.
    return { sha, parent: parents.trim().split(" ")[0] || null, at, subject, pr, files: entries.map((e) => e.at(-1)), added: entries.filter((e) => /^[ACR]/.test(e[0])).map((e) => e.at(-1)), deleted: entries.filter((e) => /^[DR]/.test(e[0])).map((e) => e[1]) };
  });
}

// --- Acting ----------------------------------------------------------------------------------------------------------

const ENABLE = `mutation($id:ID!,$sha:GitObjectID!,$h:String!,$b:String!){enablePullRequestAutoMerge(input:{pullRequestId:$id,expectedHeadOid:$sha,mergeMethod:SQUASH,commitHeadline:$h,commitBody:$b}){clientMutationId}}`;
const DISABLE = `mutation($id:ID!){disablePullRequestAutoMerge(input:{pullRequestId:$id}){clientMutationId}}`;
const REVERT = `mutation($id:ID!,$t:String!,$b:String!){revertPullRequest(input:{pullRequestId:$id,title:$t,body:$b,draft:false}){revertPullRequest{id number url}}}`;

// Opened without auto-merge: GitHub would merge it once its checks are green, before its head proved it fixes its failures
// (revertProof); landReverts arms it then.
export async function revert(repo, c, { run, minutes, apply, log = console.log, a = api, owners = OWNERS }) {
  const title = `Revert "${c.subject.replace(/\s*\(#\d+\)\s*$/, "")}" (#${c.pr})`;
  const body = revertBody({ repo, c, run, minutes });
  log(`  ${apply ? "" : "would "}open revert PR "${title}"`);
  if (!apply) return null;
  const { node_id } = await a.get(`/repos/${repo}/pulls/${c.pr}`);
  const made = (await a.graphql(REVERT, { id: node_id, t: title, b: body })).revertPullRequest.revertPullRequest;
  log(`  opened ${made.url}; a later tick merges it once its failures pass at its head`);
  const owner = owners.repos[repo] ?? owners.fallback;
  await a.post(`/repos/${repo}/issues/${made.number}/comments`, { body: `Owner: ${owner.name} (session ${owner.session}). Main is red in ${repo}; merging this reverts #${c.pr}. The red-main gate wakes the owner.` });
  return made;
}

// The tool's own open revert PRs whose head checks are green merge now (squash), the way any pull request lands.
// `over`: its failed checks carry only main's known failures (onlyKnown), so a failed check doesn't hold it, and a required
// check that ended counts as reported.
export function landable(checks, required, over = false) {
  const runs = checks.check_runs ?? [];
  if (!over && runs.some((r) => FAILED.includes(r.conclusion))) return { ok: false, why: "a check failed" };
  if (over && runs.some((r) => r.status !== "completed")) return { ok: false, why: "checks still running" };
  if (required?.length) {
    const missing = required.filter((n) => !runs.some((r) => r.name === n && r.status === "completed" && (r.conclusion === "success" || (over && FAILED.includes(r.conclusion)))));
    return missing.length ? { ok: false, why: `waiting for ${missing.join(", ")}` } : { ok: true };
  }
  if (!runs.length || runs.some((r) => r.status !== "completed")) return { ok: false, why: "checks still running" };
  return { ok: true };
}
const FAILED = ["failure", "timed_out", "cancelled", "action_required", "startup_failure"];
// Each check name's newest run on a commit, of every suite there (as rearm-merges reads them): a verify run dispatched at a
// revert's head reports its jobs on that commit too, and an old one cancelled or lost to infrastructure never holds it. A
// skipped run never stands for one that ran (a dispatched verify run skips the pull_request-only jobs, whose failure or pass
// still counts); otherwise the later start wins, and the higher id on a tie.
export const newestChecks = (runs) => {
  const m = new Map();
  const skipped = (r) => r.conclusion === "skipped";
  const at = (r) => Date.parse(r.started_at ?? r.completed_at ?? "") || 0;
  const newer = (r, o) => (skipped(r) !== skipped(o) ? skipped(o) : at(r) !== at(o) ? at(r) > at(o) : (r.id ?? 0) > (o.id ?? 0));
  for (const r of runs ?? []) if (!m.has(r.name) || newer(r, m.get(r.name))) m.set(r.name, r);
  return [...m.values()];
};
// Every page of a commit's check runs (a revert's head had 136), each name's newest.
async function checksAt(repo, sha, a) {
  const all = [];
  for (let page = 1; page <= 10; page++) {
    const got = (await a.get(`/repos/${repo}/commits/${sha}/check-runs?per_page=100&page=${page}`))?.check_runs ?? [];
    all.push(...got);
    if (got.length < 100) break;
  }
  return { check_runs: newestChecks(all) };
}

// The failures a revert's failed checks carry, or null unless every failed check is a run of a workflow here and all it
// failed is read as the code's: a check of another app, or a job dropped as infrastructure (a cancelled shard) or one whose
// log couldn't be read beside the failures found, could hide a failure of the revert's own.
export async function checkFailures(repo, checks, { a, files, cache = null, read = null }) {
  const ids = (checks.check_runs ?? []).filter((r) => FAILED.includes(r.conclusion)).map((r) => /\/actions\/runs\/(\d+)\//.exec(r.details_url ?? "")?.[1] ?? null);
  if (!ids.length || ids.includes(null)) return null;
  const out = [];
  for (const id of new Set(ids)) {
    const run = await a.get(`/repos/${repo}/actions/runs/${id}`);
    const r = await runFailures(repo, run, { a, files, cache, read });
    if (!r.failures || r.dropped?.length) return null;
    out.push(...r.failures);
  }
  return out;
}

// Main's red now, failure by failure: each failure's key and the pull request blamed for it (null: a flake, or not
// attributed). A revert may carry these and still land (onlyKnown).
export function knownOnMain(analyses) {
  const m = new Map();
  for (const r of analyses) for (const x of r?.results ?? []) m.set(x.failure.key, x.blame?.pr ?? null);
  return m;
}

// Whether a revert's own failures are all main's already and none is its culprit's: it adds no red and takes its culprit's
// out, so it lands over them (a consuming app's revert waited 33 minutes behind another pull request's failure in its own
// gate). A gate that only adds the others up is no failure of its own: runFailures drops it (isGate).
export function onlyKnown(failures, known, culpritPr) {
  return (failures ?? []).length > 0 && failures.every((f) => known.has(f.key) && known.get(f.key) !== culpritPr);
}

// `hold(pr)`: why a revert must not merge now ({ why, closed }), or null. A held revert with auto-merge on has it turned off.
// It is asked before the checks, so a verify run it needs (revertProof) runs beside them. A proven revert whose checks are
// green gets auto-merge, which a merge queue takes as joining the queue and rearm-merges keeps up to date with a base that
// must be; GitHub refuses auto-merge on a pull request it can merge now, or in a repository without it, and that one is
// merged here. One revert's error is logged and the others still land.
export async function landReverts(repo, openPrs, { a, required, apply, log = console.log, known = new Map(), failuresOf = null, hold = null }) {
  const mine = openPrs.filter((p) => /^revert-\d+-/.test(p.head?.ref ?? "") && String(p.body ?? "").includes(MARKER) && !p.draft);
  for (const pr of mine) {
    try {
      await land(pr);
    } catch (e) {
      if (isRateLimit(e)) throw e;
      log(`${repo}: revert #${pr.number} not landed this tick: ${/HTTP \d{3}/.exec(e.message)?.[0] ?? e.name} (${e.message.slice(0, 160)}); the next tick tries again`);
    }
  }
  async function land(pr) {
    const h = hold ? await hold(pr) : null;
    if (h) {
      if (h.closed) return;
      if (!pr.auto_merge) return log(`${repo}: revert #${pr.number} not merged yet: ${h.why}`);
      log(`${repo}: revert #${pr.number} held: ${h.why}; ${apply ? "" : "would "}turn its auto-merge off`);
      if (apply) await a.graphql(DISABLE, { id: pr.node_id });
      return;
    }
    const checks = await checksAt(repo, pr.head.sha, a);
    let v = landable(checks, required);
    let over = null;
    if (!v.ok && v.why === "a check failed" && known.size && failuresOf) {
      const target = Number(/^revert-(\d+)-/.exec(pr.head.ref)[1]);
      const fs = await failuresOf(checks).catch(unlessLimited(null));
      if (fs && onlyKnown(fs, known, target)) {
        const w = landable(checks, required, true);
        if (w.ok) { v = w; over = [...new Set(fs.filter((f) => known.has(f.key)).map((f) => f.test ?? f.key))]; }
        else v = w;
      }
    }
    if (!v.ok) {
      log(`${repo}: revert #${pr.number} not merged yet: ${v.why}`);
      if (v.why !== "a check failed") return;
      // Proven, and held by a check that failed with more than main's known failures: said once, not each tick.
      const bad = checks.check_runs.filter((r) => FAILED.includes(r.conclusion)).map((r) => `\`${r.name}\``);
      await heldNotes(repo, pr, { a, apply, log }).note("checks", `each failure it reverts for passed at this head (${short(pr.head.sha)}), but ${bad.slice(0, 5).join(", ")}${bad.length > 5 ? ` and ${bad.length - 5} more` : ""} failed there, and not only with failures main already has. Re-run them (\`gh pr checks ${pr.number} -R ${repo}\` lists them) or push a fix to this branch; the next tick lands it once they pass.`);
      return;
    }
    // Over a failed required check, auto-merge would wait for ever (GitHub calls it blocked): it is merged here, armed or not.
    if (pr.auto_merge && !over) return log(`${repo}: revert #${pr.number} has auto-merge on; GitHub merges it once its checks pass`);
    log(over ? `${repo}: revert #${pr.number} fails only what main already fails without it (${over.slice(0, 3).join("; ")}); ${apply ? "" : "would "}merge it` : `${repo}: revert #${pr.number} is green; ${apply ? "" : "would "}merge it`);
    if (!apply) return;
    const msg = { h: `${pr.title} (#${pr.number})`, b: plainBody(pr.body) };
    const merge = () => a.put(`/repos/${repo}/pulls/${pr.number}/merge`, { merge_method: "squash", sha: pr.head.sha, commit_title: msg.h, commit_message: msg.b });
    if (over) return merge();
    try {
      // On the head revertProof judged: a push after it leaves auto-merge off.
      await a.graphql(ENABLE, { id: pr.node_id, sha: pr.head.sha, ...msg });
      log(`  auto-merge on`);
    } catch (e) {
      if (!/clean status|unstable status|auto.?merge is not allowed|not allowed for this repository|protected branch rules not configured/i.test(e.message)) throw e;
      await merge();
    }
  }
}

// Closes the tool's own revert that a cause check found isn't its culprit's, saying why on it. `cleared`: the failures its
// own head still failed, kept in its data, so attribution passes over its culprit for them (ruledOutBy).
export async function closeRevert(repo, pr, why, { apply, a = api, log = console.log, cleared = null }) {
  log(`${repo}: ${apply ? "" : "would "}close revert #${pr.number}: ${why}`);
  if (!apply) return;
  await a.post(`/repos/${repo}/issues/${pr.number}/comments`, { body: `Closed, not merged: ${why}. ${MARKER}` });
  const data = cleared && revertData(pr.body);
  await a.patch(`/repos/${repo}/pulls/${pr.number}`, { state: "closed", ...(data ? { body: String(pr.body).replace(DATA, () => `${dataLine({ ...data, cleared })}\n`) } : {}) });
}

// The held revert's comments, said once per blocker (`kind`) and head, never one a tick: { noted(kind), note(kind, text) }.
function heldNotes(repo, pr, { a, apply, log, sha = pr.head.sha }) {
  const mark = (kind) => `<!-- auto-revert held: ${kind} ${sha} -->`;
  let said = null;
  const noted = async (kind) => (said ??= ((await a.get(`/repos/${repo}/issues/${pr.number}/comments?per_page=100`).catch(unlessLimited([]))) ?? []).map((c) => String(c.body ?? ""))).some((b) => b.includes(mark(kind)));
  const note = async (kind, text) => {
    if (await noted(kind)) return;
    log(`  ${apply ? "" : "would "}say on revert #${pr.number} what holds it: ${text}`);
    if (apply) await a.post(`/repos/${repo}/issues/${pr.number}/comments`, { body: `Held, not merged: ${text}\n${mark(kind)}` });
  };
  return { noted, note };
}

// A revert merges only once each failure it is blamed for ran and passed at its head, in each job it failed in that a
// verify run runs (passIn): in the revert's own pull_request run of the red run's workflow there, or that workflow
// dispatched there as a verify run (dispatchVerify). Green checks, or checks red only with main's known failures, prove
// nothing of a failure they never ran: a consuming app's revert merged while fail-fast had cancelled the shard that runs the
// failure it was for, and main still failed it. A failure verifyInput's `unrun` leaves out of judgement stays out. A test or
// job the culprit (`culpritSha`) added or renamed, not there at its parent (`parent`), is gone at the revert's head: the
// jobs that ran it passing, or the whole run passing for a job that is gone, proves it. A verify run there that fails one
// closes the revert: it doesn't fix that failure, so its culprit isn't the cause. Only runs on that exact head count: a head
// rearm-merges brought up to date needs its own pass. A verify run that ended without showing it
// (cancelled, fail-fast, a lost runner) gets one more try, a re-run of its failed jobs or a new dispatch; what no try can fix
// (GitHub refusing the dispatch or the re-run, a job that runs on push only, a second try that showed nothing either) is said
// once on the revert, which stays held, never while its pull_request run there is still going. Null once proven, else
// { why } or { why, closed }. `probe` ({ fits, took, atCap }): the repo's maxProbes, so a proof run or re-run waits for room.
export async function revertProof(repo, pr, culprit, red, failures, { a, cfg = {}, files, cache = null, src = null, apply, log = console.log, keep = null, parent = null, culpritSha = null, probe = null }) {
  const vi = verifyScope(cfg, red, failures);
  const judged = failures.filter((f) => !vi || vi.full || !unrunOnly(vi, f));
  if (!judged.length) return null;
  const wf = String(red.path ?? "").split("@")[0];
  const file = wf.split("/").pop();
  // The clone holds main's commits: a head it lacks is read at the red commit.
  const local = src && wf ? { ...src, read: async (s, p) => src.read((await src.read(s, wf)) == null ? red.head_sha : s, p) } : src;
  const at = (s) => ({ ...red, head_sha: s });
  const verify = (s) => verification(repo, at(s), { a, files, cache, src: local, cfg, vi });
  const ownRuns = async (s) => ((await a.get(`/repos/${repo}/actions/runs?head_sha=${s}&event=pull_request&per_page=100`).catch(unlessLimited(null)))?.workflow_runs ?? [])
    .filter((r) => r.event === "pull_request" && r.head_sha === s && wfKey(r) === wfKey(red));
  const sha = pr.head.sha;
  keep?.add(verifyBranch(sha));
  const v = await verify(sha);
  const what = (f) => (f.test ? `\`${f.test}\` (${f.file ?? f.job})` : `job \`${f.job}\``);
  const held = (f, more = "") => ({ why: `${what(f)} hasn't passed on its head's verify run${more}` });
  const same = vi ? (n) => sameJob(vi, n) : undefined;
  const jobsOf = (f) => (f.jobs ?? [f.job]).filter((j) => !vi || vi.full || !vi.unrun?.test(j));
  const gone = new Map();
  // What the culprit added, so the revert takes it away: { test, jobs }. A test is its when the culprit's commit has its
  // file and the parent hasn't, or hasn't the case; a job, when the culprit's workflow file has it and the parent's hasn't.
  const absent = (f) => {
    if (!gone.has(f.key)) gone.set(f.key, (async () => {
      const jobs = new Set();
      if (!src || !parent || !culpritSha) return { test: false, jobs };
      const job = (s, j) => (wf ? jobSource((p) => src.read(s, p), wf, j) : null);
      for (const j of jobsOf(f)) if ((await job(culpritSha, j)) && !(await job(parent, j))) jobs.add(j);
      const now = f.file && f.test ? await src.read(culpritSha, f.file) : null;
      const before = now == null ? null : await src.read(parent, f.file);
      return { test: now != null && (before == null || (!before.includes(f.test) && now.includes(f.test))), jobs };
    })());
    return gone.get(f.key);
  };
  // The first failure `run` doesn't show passing, { f, got, job }, or null.
  const unproven = async (run) => {
    for (const f of judged) {
      const g = await absent(f);
      for (const job of jobsOf(f)) {
        if (g.jobs.has(job)) {
          if (run.status === "completed" && run.conclusion === "success") continue;
          return { f, got: "missing", job };
        }
        const got = await passIn(repo, run, { ...f, job, ...(g.test ? { test: null, step: null } : {}) }, { a, cache, same });
        if (got !== "passed") return { f, got, job };
      }
    }
    return null;
  };
  const failed = v.state === "done" ? judged.filter((f) => (v.reproduced ? v.reproduced(f) : v.keys.has(f.key))) : [];
  if (failed.length) {
    const why = `${what(failed[0])} still failed when its workflow ran at this revert's head (${v.run.html_url}), so reverting #${culprit} doesn't fix it and #${culprit} isn't its cause`;
    await closeRevert(repo, pr, why, { apply, a, log, cleared: failed.map((f) => f.key) });
    return { why, closed: true };
  }
  // Its verify run, or a completed pull_request run of the workflow there, showing every failure passing.
  const miss = v.state === "done" ? await unproven(v.run) : null;
  if (v.state === "done" && !miss) return null;
  const prs = await ownRuns(sha);
  for (const r of prs.filter((x) => x.status === "completed")) {
    if (await unproven(r)) continue;
    log(`  revert #${pr.number}: its own ${r.name} run (${r.html_url}) ran its failures and passed them`);
    return null;
  }
  // Its own pull_request run still going may yet prove it: nothing is said on the revert until it ends.
  const going = prs.find((r) => r.status !== "completed");
  const wait = going ? `; its pull_request run is still going (${going.html_url})` : "";
  const { noted, note: say } = heldNotes(repo, pr, { a, apply, log });
  const note = (kind, text) => (going ? null : say(kind, text));
  const by_hand = `or run it at ${short(sha)} yourself and merge this pull request by hand`;
  const input = verifyShaOf(cfg, red);
  const full = () => {
    if (!probe || probe.fits()) return false;
    log(`  revert #${pr.number}: its proof run waits: ${probe.atCap()}`);
    return true;
  };
  const again = async () => {
    if (full()) return false;
    const jobs = vi && !vi.full ? [...new Set(judged.flatMap(jobsOf))] : [];
    const d = await dispatchVerify(repo, at(sha), { apply, a, log, input: jobs.length ? vi.input : null, jobs, sha: input, why: `to prove revert #${pr.number} fixes its failures`, otherwise: "the next tick tries again" });
    if (d === true) probe?.took();
    return d;
  };
  const refuse = async (err, f) => {
    const fix = /workflow_dispatch/i.test(err)
      ? `add \`workflow_dispatch:\` to the \`on:\` of \`${wf}\`, then update this branch (\`gh pr update-branch ${pr.number} -R ${repo}\`) and the next tick runs it at the new head`
      : /HTTP 404/.test(err)
      ? `check that \`${wf}\` is on this branch and the token can see this repository, then delete this comment and the next tick tries again`
      : `give the token auto-revert writes with (the \`token\` secret, or its caller's \`GITHUB_TOKEN\`) contents and actions write, and workflow write if this branch changes a workflow file, then delete this comment and the next tick tries again`;
    await note("refused", `GitHub refused to run ${file} at this revert's head (${short(sha)}), so nothing can show ${what(f)} passing there: ${err.slice(0, 200)}. Next: ${fix}; ${by_hand}.`);
    return held(f, going ? wait : ": GitHub refused the dispatch");
  };
  const spent = async (run, f) => {
    const cmd = run ? `gh run rerun ${run.id}${run.conclusion === "success" ? "" : " --failed"} -R ${repo}` : input ? `gh workflow run ${file} --ref ${red.head_branch ?? "main"} -f ${input}=${sha} -R ${repo}` : `gh workflow run ${file} --ref ${verifyBranch(sha)} -R ${repo}`;
    log(`  revert #${pr.number}: ${what(f)} hasn't passed in 2 tries at its head; the last: ${run?.html_url ?? `${v.dropped} verify runs that ended with no verdict`}`);
    await note("retries", `${file} ran twice at this revert's head (${short(sha)}) and never showed ${what(f)} passing${run ? ` (${run.html_url})` : ""}. Run it again (\`${cmd}\`) and the next tick reads it, ${by_hand}.`);
    return held(f, `${run ? ` (${run.html_url})` : ""} in 2 tries${wait}`);
  };
  // One more try: the run's failed and cancelled jobs again, or a new dispatch after a run that passed without showing it,
  // one GitHub won't re-run (it never started, or waits for approval), or a re-run GitHub refused.
  const retry = async (f) => {
    const more = held(f, ` (${v.run.html_url}); trying once more${wait}`);
    if (v.run.conclusion !== "success" && !["startup_failure", "action_required"].includes(v.run.conclusion)) {
      if (full()) return held(f, ` (${v.run.html_url}); it tries once more when there is room${wait}`);
      log(`  ${apply ? "" : "would "}re-run the failed jobs of verify run ${v.run.id} once, for ${what(f)}`);
      if (!apply) return more;
      try {
        await a.post(`/repos/${repo}/actions/runs/${v.run.id}/rerun-failed-jobs`, {});
        probe?.took();
        return more;
      } catch (e) {
        if (isRateLimit(e)) throw e;
        if (!/HTTP (403|422)\b/.test(e.message)) {
          log(`  could not re-run run ${v.run.id} (${e.message.slice(0, 120)}); the next tick tries again`);
          return more;
        }
        log(`  GitHub won't re-run verify run ${v.run.id} (${e.message.slice(0, 120)}); dispatching its workflow once more instead`);
      }
    }
    const d = await again();
    return d?.refused ? refuse(d.refused, f) : more;
  };
  if (await noted("refused")) return held(judged[0], `: GitHub refuses the dispatch (see the comment on #${pr.number})`);
  if (v.state === "none") {
    if (v.tries >= 2) return spent(null, judged[0]);
    const d = await again();
    return d?.refused ? refuse(d.refused, judged[0]) : held(judged[0], wait);
  }
  if (v.state !== "done") return held(judged[0], wait);
  // Skipped in a run nothing failed in: its `if:` skips it on a dispatched run (one that runs on push only, say).
  if (miss.got === "skipped" && v.run.conclusion === "success") {
    await note("skipped", `job \`${miss.job}\` was skipped when ${file} ran at this revert's head (${v.run.html_url}): its \`if:\` skips it on a dispatched run (one that runs on push only, say), so no run here shows ${what(miss.f)} passing. Next: let it run on \`workflow_dispatch\` too (its \`if:\`), then update this branch (\`gh pr update-branch ${pr.number} -R ${repo}\`) and the next tick runs it at the new head; ${by_hand}.`);
    return held(miss.f, ` (${v.run.html_url}): job \`${miss.job}\` is skipped on a dispatched run${wait}`);
  }
  if (v.tries >= 2 || (await noted("retries"))) return spent(v.run, miss.f);
  return retry(miss.f);
}

function describe(r) {
  const f = r.failure;
  const what = f.test ? `${f.file ?? "?"} "${f.test}"` : `job "${f.job}"${f.step ? ` step "${f.step}"` : ""}`;
  const where = r.base ? `failing since ${short(r.first.head_sha)} (run ${r.first.id}), passing at ${short(r.base.head_sha)}` : `failing since ${short(r.first.head_sha)}`;
  const who = r.blame ? `#${r.blame.pr} (${r.blame.how}${r.prs ? `; ${r.prs} PRs in range` : ""})` : `unattributed: ${r.why}`;
  return `  ${what}: ${where}, ${r.runs} run${r.runs > 1 ? "s" : ""}${r.outside ? ", not judged: a verify run of the failed jobs never runs it" : r.confirmed ? "" : r.flake ? ", passed at the same commit (flake)" : ", unconfirmed"} -> ${who}`;
}

// The first job of a `yieldTo` workflow's active runs that waits for a runner, said as a reason, or null. A run that hasn't
// started (queued, pending, requested or waiting: a pending run lists no jobs yet, as a consuming app's release did) waits
// whole, and so does a job queued or waiting inside one in progress. A read that fails (not for the quota) counts as waiting:
// shipping a fix outranks proving a revert.
export async function waitingFor(repo, workflows, a = api) {
  for (const w of workflows) {
    try {
      const file = /\.ya?ml$/.test(w) ? w : `${w}.yml`;
      const active = ((await a.get(`/repos/${repo}/actions/workflows/${file}/runs?per_page=20`))?.workflow_runs ?? []).filter((r) => r.status !== "completed");
      for (const r of active) {
        if (r.status !== "in_progress") return `${w} run ${r.id} (${r.status}) waits for a runner`;
        const jobs = (await a.get(`/repos/${repo}/actions/runs/${r.id}/jobs?filter=latest&per_page=100`))?.jobs ?? [];
        const q = jobs.find((j) => ["queued", "waiting", "pending", "requested"].includes(j.status));
        if (q) return `${w}'s job "${q.name}" (run ${r.id}) waits for a runner`;
      }
    } catch (e) {
      if (isRateLimit(e)) throw e;
      return `${w}'s runs couldn't be read (${e.message.slice(0, 80)}), so it may be waiting`;
    }
  }
  return null;
}

// One repo, one tick.
export async function check(repo, cfg, { a, now, apply, asOf = null, gitDir = null, cache = null, log = console.log, source = gitSource, rerunOnly = false }) {
  const minRedMinutes = cfg.minRedMinutes ?? CONFIG.minRedMinutes;
  const runs = await readHistory(repo, (p) => a.get(p), { workflows: cfg.workflows ?? null, ignore: cfg.ignoreWorkflows ?? [], tagRuns: cfg.tagRuns ?? [], bisectRuns: cfg.bisectRuns ?? [], probed: Object.keys(cfg.verifyInput ?? {}), asOf });
  // A bisect run is at an older commit than the push run it narrows, but newer by run number: by push order it says nothing.
  let vs = verdicts(await markPartial(repo, runs.filter((r) => !r.bisect), a, null, cache, asOf));
  let red = vs.filter((v) => v.state === "red");
  // Re-run only: a caller whose token has actions write and nothing else (the revert stays with the central cron's PAT).
  if (rerunOnly) {
    if (!red.length) log(`${repo}: main is not red`);
    for (const v of red) {
      log(`${repo}: ${v.workflow} red at ${short(v.reds[0].head_sha)} (run ${v.reds[0].id})`);
      if (cfg.rerun !== false) await rerunFailed(repo, v.reds[0], { apply, a, log, runs });
    }
    return;
  }
  let openPrs = null;
  let src = null;
  let order = null;
  const getSrc = async () => (src ??= await source(repo, { dir: gitDir, asOf }));
  // Red by push order: judged again by commit order before anything acts, so an older commit's run that finished after a
  // newer one's never makes main red.
  if (red.length) {
    order = (await (await getSrc()).order?.()) ?? null;
    if (order?.size) {
      for (const r of runs) delete r.partial;
      vs = verdicts(await markPartial(repo, runs, a, order, cache, asOf), order);
      red = vs.filter((v) => v.state === "red");
    }
  }
  if (apply && !asOf) openPrs = await a.get(`/repos/${repo}/pulls?state=open&per_page=100`);
  const mine = () => apply && !asOf && openPrs.some((p) => String(p.body ?? "").includes(MARKER));
  const keep = new Set();
  const analyses = [];
  // Failures main had before a range (earlierReds), by the range's start, and the flake table's open flakes, read once a tick.
  const earlier = new Map();
  const earlierOf = new Map();
  const bisects = (run) => (cfg.bisectRuns ?? []).includes(stem(run));
  // At most cfg.maxProbes of a bisect workflow's probe runs queued or running (readHistory counts them): a tick at the cap
  // dispatches none. A consuming app's six bisect runs at once held 144 queued hosted jobs, its biggest discretionary load
  // while its runners were short (2026-12-04). A cause check starts only when all its runs fit (fits).
  const probing = runs.probing ?? new Map();
  const probed = (red) => bisects(red) || Object.keys(cfg.verifyInput ?? {}).includes(stem(red));
  // While a job of a workflow the repo yields to (yieldTo, its release) waits for a runner, nothing is dispatched: a consuming
  // app's proof run and two cause checks held 69 running jobs while its release's plan and build-and-sign sat queued
  // (2026-12-04, the lead's ruling). Read once a tick, before anything is dispatched.
  let yielding = null;
  const probeRoom = (red) => (yielding ? 0 : cfg.maxProbes == null || !probed(red) ? Infinity : Math.max(0, cfg.maxProbes - (probing.get(wfKey(red)) ?? 0)));
  const took = (red, k) => probing.set(wfKey(red), (probing.get(wfKey(red)) ?? 0) + k);
  // A probe of `k` runs goes only within the cap, or alone: a cause check of more runs than the cap starts with none going.
  // maxProbes 0 dispatches none.
  const fits = (red, k) => probeRoom(red) > 0 && (probeRoom(red) >= k || !(probing.get(wfKey(red)) ?? 0));
  const atCap = (red) => yielding ? `${yielding}, and a release outranks a probe (yieldTo)` : `${probing.get(wfKey(red)) ?? 0} of its probe runs are queued or running, the cap (maxProbes ${cfg.maxProbes})`;
  let flakes = null;
  // This tool's closed reverts (closedReverts), read once a tick main is red.
  let closed;
  let ruledOut = null;
  // Each failure a revert was declined for, because it passed at the same commit or a cause check found it failing without
  // its culprit: a flake to fix (cfg.flakeIssue).
  const declined = [];
  // Set when judge() logged a workflow or culprit it couldn't judge (their branches aren't in `keep`).
  let judgeFailed = false;
  const flakesNow = async (sha) => (flakes ??= cfg.knownFlakes ? openFlakes((await (await getSrc()).read(sha, cfg.knownFlakes)) ?? "") : new Map());
  const causeRuns = cfg.causeRuns ?? CONFIG.causeRuns ?? 5;
  try {
    if (cfg.yieldTo?.length && !asOf && (red.length || mine())) yielding = await waitingFor(repo, cfg.yieldTo, a);
    if (yielding) log(`${repo}: dispatching nothing this tick: ${yielding}`);
    if (red.length) await judge();
    else log(`${repo}: main is not red`);
    if (mine()) {
      const s = await getSrc();
      // Main is red: a revert may land over what main already fails without it, but never over its own culprit's failure.
      const head = red[0]?.reds[0].head_sha;
      const files = head ? await s.files(head) : null;
      const failuresOf = (checks) => checkFailures(repo, checks, { a, files, cache, read: (p) => s.read(head, p) });
      await landReverts(repo, openPrs, { a, required: await s.mergeChecks(), apply, log, hold, ...(head ? { known: knownOnMain(analyses), failuresOf } : {}) });
    }
  } finally {
    // Even when a later write failed: a revert closed this tick is never judged again.
    if (declined.length && cfg.flakeIssue) await flakeIssue(repo, cfg.flakeIssue, declined, { apply: apply && !asOf, a, log }).catch((e) => log(`  could not update the flake issue: ${e.message}`));
    src?.close?.();
  }
  // A workflow or culprit judge() couldn't judge kept no branches: pruning now would delete its verify and cause runs.
  if (apply && !asOf && !judgeFailed) await pruneVerify(repo, keep, { apply, a, log });

  // Before the tool's own open revert merges, its culprit is judged again by cause (byCause), from the data its body keeps,
  // and its head must pass its failures (revertProof): { why } holds it while those run, and one found not to be its
  // culprit's is closed ({ closed }).
  async function hold(pr) {
    const kept = revertData(pr.body);
    if (!kept?.failures?.length) return null;
    const redRun = runs.find((r) => r.id === kept.run) ?? (await a.get(`/repos/${repo}/actions/runs/${kept.run}`));
    order ??= (await (await getSrc()).order?.()) ?? null;
    const c = { pr: kept.pr, sha: kept.sha, parent: kept.parent, failures: kept.failures.map(({ passedVerify, lone, touched, before, first, ...failure }) => ({ failure, passedVerify: passedVerify === true, lone: lone === true, touched: touched === true, before })) };
    // A failure main had before the culprit's tree is never its: the revert closes, as one never opened would not have opened.
    // Read as the judge read it (the same window, by the range's start); a revert whose data has no start predates the rule.
    const s = await getSrc();
    const seen = [];
    for (const x of c.failures) {
      if (x.touched || !x.before) {
        seen.push(undefined);
        continue;
      }
      const key = `${wfKey(redRun)}|${x.before}|${c.parent ?? ""}`;
      if (!earlier.has(key)) earlier.set(key, await earlierReds(repo, redRun, x.before, { a, files: await s.files(redRun.head_sha), cache, src: s, until: now, bisect: bisects(redRun), keep: beforeTree(order, c.parent, x.before) }).catch(unlessLimited([])));
      seen.push(seenBefore(x.failure, earlier.get(key)));
    }
    if (seen.every(Boolean)) {
      for (const [i, x] of c.failures.entries()) declined.push(earlierLine(c.pr, x.failure, seen[i]));
      const why = `main already failed it before #${c.pr}'s tree: ${[...new Set(seen.map((e) => `${e.run.html_url} (${short(e.run.head_sha)})`))].join(", ")}`;
      await closeRevert(repo, pr, why, { apply, a, log });
      return { why, closed: true };
    }
    c.failures = c.failures.filter((_, i) => !seen[i]);
    const d = await byCause(c, redRun);
    if (d && d.action !== "revert" && d.action !== "wait") {
      declined.push(`#${c.pr}: ${d.reason}`);
      await closeRevert(repo, pr, d.reason, { apply, a, log });
      return { why: d.reason, closed: true };
    }
    // Its verify run is dispatched while a cause check still runs, so the two run side by side.
    const proof = await revertProof(repo, pr, c.pr, redRun, c.failures.map((x) => x.failure), { a, cfg, files: await s.files(redRun.head_sha), cache, src: s, apply, log, keep, parent: c.parent, culpritSha: c.sha, probe: { fits: () => fits(redRun, 1), took: () => took(redRun, 1), atCap: () => atCap(redRun) } });
    if (proof?.closed || d?.action !== "wait") return proof;
    return { why: d.reason };
  }

  // Scan (dispatchScan) each range a reproduced failure nothing in it reaches began in, but for commits its workflow already
  // ran at there, and not while an open fixes-main pull request names the failure or links a run it failed in. The oldest
  // failure's range goes first, and below maxProbes only as many commits as there is room for, spread over the range.
  async function scan(r) {
    if (asOf || !bisects(r.newest)) return;
    const done = new Set();
    // Each run names the failed jobs, and the failing tests' files (filesInput), of the failures whose range it bisects only,
    // so a commit sent for one of them serves the others there. Named for every failure of the red run, a journey's bisect run
    // ran every job the red run failed, and one failure with no file kept every bisect run whole: a consuming app's six held
    // 89 hosted jobs each (2026-12-04).
    const sent = new Set();
    const range = (y) => `${y.base?.head_sha}|${y.first?.head_sha}`;
    for (const x of [...r.results].sort((p, q) => ms(p.first?.created_at ?? 0) - ms(q.first?.created_at ?? 0))) {
      // A range is scanned once per job: another failure's probe or open fix over the same range says nothing of this one.
      const key = `${x.base?.head_sha}|${x.first?.head_sha}|${(x.failure.jobs ?? [x.failure.job]).join(",")}`;
      if (x.blame || !x.confirmed || !x.base || (x.prs ?? 0) < 2 || done.has(key)) continue;
      const fix = fixForFailure(openPrs, [x.failure]) ?? fixForRuns(openPrs, x.failedIn ?? []);
      if (fix) {
        log(`  not scanning: a fix is open (#${fix.number})`);
        continue;
      }
      done.add(key);
      // A commit's bisect run counts for this failure while it runs, and once it ran its job; a commit with two that didn't
      // gets no third (its workflow's plan there runs other jobs, and another would too).
      const mine = runs.filter((y) => y.bisect && wfKey(y) === wfKey(r.newest));
      const ran = new Set(mine.filter((y) => y.status !== "completed" || !unjudged({ judged: y.judged, judgedFiles: y.judgedFiles }, x.failure) || mine.filter((z) => z.head_sha === y.head_sha).length >= 2).map((y) => y.head_sha));
      const inside = (await (await getSrc()).commits(x.base.head_sha, x.first.head_sha)).filter((c) => c.sha !== x.first.head_sha);
      const due = scanAt(inside).filter((c) => !ran.has(c.sha) && !sent.has(`${c.sha}|${range(x)}`));
      if (!due.length) continue;
      const free = probeRoom(r.newest);
      if (!free) {
        log(`  not scanning yet: ${atCap(r.newest)}`);
        continue;
      }
      const at = due.length > free ? scanAt([...due].reverse(), free) : due;
      at.forEach((c) => sent.add(`${c.sha}|${range(x)}`));
      took(r.newest, at.length);
      const group = r.results.filter((y) => range(y) === range(x) && !y.blame && y.confirmed).map((y) => y.failure);
      await dispatchScan(repo, r.newest, at, { apply, a, log, named: namedJobs(cfg, r.newest, group), files: namedFiles(cfg, group, r.newest.status === "completed") });
    }
  }

  // A culprit with a failure a later main run passed (laterPass), one that passed when its workflow ran again at the red
  // commit, or one it is blamed for only as the range's one pull request (nothing it changed reaches it: reproducing at the
  // culprit says nothing of its cause), is decided by a cause check: { action: "revert" | "wait" | "race" | "inconclusive",
  // reason }. Null for any other. `picked`: why a reproduced culprit picked from several pull requests (revertOnlyNamed) is
  // one; it runs once at each side, as its failure already reproduced.
  async function byCause(c, redRun, picked = null) {
    const what = (f) => (f.test ? `\`${f.test}\` (${f.file ?? f.job})` : `job \`${f.job}\``);
    const flaky = c.failures.find((x) => x.passedVerify || x.flake);
    // Only when it reaches none of them: a failure it does reach reverts it as before.
    const lone = c.failures.length && c.failures.every((x) => x.lone || x.blame?.distance === Infinity) ? c.failures[0] : null;
    let why = flaky ? `${what(flaky.failure)} passed when its workflow ran again at ${short(redRun.head_sha)}`
      : lone ? `#${c.pr} is blamed for ${what(lone.failure)} only as the range's one pull request: nothing it changed reaches it`
      : null;
    for (const x of why ? [] : c.failures) {
      const p = await laterPass(repo, runs, redRun, x.failure, { a, order, contains: c.sha, asOf, cache });
      if (p) {
        why = `${what(x.failure)} passed in ${p.html_url} at ${short(p.head_sha)} on main since, which contains #${c.pr}`;
        break;
      }
    }
    const n = why || !picked ? causeRuns : 1;
    why ??= picked;
    if (!why) return null;
    if (!c.parent) return { action: "inconclusive", reason: `${why}; #${c.pr}'s parent commit is unknown, so no cause check ran` };
    const s = await getSrc();
    const files = await s.files(redRun.head_sha);
    const shas = [c.parent, c.sha];
    const sides = [];
    const named = namedJobs(cfg, redRun, c.failures.map((x) => x.failure));
    const probeFiles = named ? namedFiles(cfg, c.failures.map((x) => x.failure)) : null;
    const wf = causeWf(redRun, probeFiles);
    for (const sha of shas) sides.push(await causeSide(repo, redRun, sha, c.pr, { a, files, cache, src: s, asOf, wf }));
    const repeat = causeRepeats(cfg, c.failures.map((x) => x.failure));
    // Every branch a cause check may make at a commit: `n` of them, as a commit from before the repeats gets `n` runs.
    const branches = (sha) => Array.from({ length: n }, (_, i) => causeBranch(sha, c.pr, i + 1, wf));
    // Each side's cause branches. With repeatInput, a side needs one run only while it has no branch past the first: a side
    // dispatched n times (a commit that refused the repeats, or an earlier tick without them) needs all n, its branches
    // made before any of its runs started (#558's review).
    // Null when unread: that side then needs all n.
    const refsOf = async (sha) => (await a.get(`/repos/${repo}/git/matching-refs/heads/${causePrefix(sha, c.pr)}`).then((l) => (l ?? []).map((r) => r.ref.replace(/^refs\/heads\//, "")), () => null));
    const refs = [];
    for (const [i, sha] of shas.entries()) refs.push(cfg.repeatInput || !sides[i].listed ? await refsOf(sha) : []);
    const expected = shas.map((sha, i) => (repeat && refs[i] && !refs[i].some((r) => r !== branches(sha)[0] && branches(sha).includes(r)) ? 1 : n));
    const repeated = expected.map((e) => e === 1 && n > 1);
    // A side with no run listed: dispatched, its runs not listed yet (its branches are there), or not yet dispatched.
    const empty = [];
    for (const [i, sha] of shas.entries()) {
      if (sides[i].listed) continue;
      if ((refs[i] ?? []).some((r) => branches(sha).includes(r))) sides[i].push({ running: true });
      else empty.push(sha);
    }
    const at = `at #${c.pr}'s parent (${short(c.parent)}) and at #${c.pr} (${short(c.sha)})`;
    if (empty.length) {
      if (asOf) return { action: "wait", reason: `${why}; a cause check would run it ${at}` };
      if (!fits(redRun, empty.length * (repeat ? 1 : n))) return { action: "wait", reason: `${why}; a cause check runs it ${at} when there is room: ${atCap(redRun)}` };
      try {
        took(redRun, empty.length * (repeat ? 1 : n));
        await dispatchCause(repo, redRun, empty, c.pr, { n, cfg, tests: [...new Set(c.failures.map((x) => x.failure.file).filter(Boolean))], named, files: probeFiles, repeat, apply, a, log });
        empty.flatMap(branches).forEach((b) => keep.add(b));
      } catch (e) {
        log(`  could not dispatch the cause check (${e.message.slice(0, 120)}); the next tick tries again`);
      }
      return { action: "wait", reason: `${why}; a cause check runs it ${at}` };
    }
    const v = causeVerdict(c.failures.map((x) => x.failure.key), ...sides, expected);
    if (v.state === "running") {
      shas.flatMap(branches).forEach((b) => keep.add(b));
      return { action: "wait", reason: `${why}; its cause check is running` };
    }
    // Every cause run listed ended without judging (each cancelled, or failed on infrastructure only): the check runs once more
    // at each side, then is inconclusive. It has no key, and reading one threw on every check for six hours (2026-12-03).
    if (v.state === "none") {
      const listed = sides.map((side) => side.listed);
      if (listed.every((k, i) => k < 2 * expected[i])) {
        if (asOf) return { action: "wait", reason: `${why}; its cause check ${at} judged nothing, so it would run again` };
        if (!fits(redRun, shas.length * (repeat ? 1 : n))) return { action: "wait", reason: `${why}; its cause check ${at} judged nothing, and runs again when there is room: ${atCap(redRun)}` };
        try {
          took(redRun, shas.length * (repeat ? 1 : n));
          await dispatchCause(repo, redRun, shas, c.pr, { n, cfg, tests: [...new Set(c.failures.map((x) => x.failure.file).filter(Boolean))], named, files: probeFiles, repeat, apply, a, log });
          shas.flatMap(branches).forEach((b) => keep.add(b));
        } catch (e) {
          log(`  could not dispatch the cause check (${e.message.slice(0, 120)}); the next tick tries again`);
        }
        return { action: "wait", reason: `${why}; its cause check ${at} judged nothing (each run cancelled or failed on infrastructure only), so it runs again` };
      }
      return { action: "inconclusive", reason: `${why}; its cause check ${at} judged nothing in ${listed[0]} and ${listed[1]} runs (each cancelled or failed on infrastructure only)` };
    }
    // No failure of the culprit's matches the verdict's key (no keys at all: causeVerdict falls back to keys[0]): nothing to
    // name, so no cause is found, rather than a throw that ends the repository's whole check (2026-12-03).
    const f = c.failures.find((x) => x.failure?.key === v.key)?.failure;
    if (!f) return { action: "inconclusive", reason: `${why}; its cause check named no failure of #${c.pr}'s` };
    const of = (k, i) => `${k} of ${v.runs[i]} run${v.runs[i] === 1 ? "" : "s"}${repeated[i] ? ` of ${n} repeats` : ""}`;
    const failed = [...v.parent, ...v.culprit].map((r) => r.html_url);
    const found = `${what(f)} failed in ${of(v.parent.length, 0)} at #${c.pr}'s parent (${short(c.parent)}) and in ${of(v.culprit.length, 1)} at #${c.pr} (${short(c.sha)})${failed.length ? ` (${failed.join(", ")})` : ""}`;
    if (v.verdict === "caused") return { action: "revert", reason: `${why}; ${found}, so #${c.pr} caused it` };
    if (v.verdict === "race") return { action: "race", reason: `${why}; ${found}: a race on main, not #${c.pr}'s` };
    return { action: "inconclusive", reason: `${why}; ${found}: no cause found${v.runs.some((r, i) => r < expected[i]) ? ` (runs missing: ${expected.join(" and ")} needed)` : ""}` };
  }
  async function judge() {
    // Bisect runs go after every verify run and cause check (each nearer a verdict), the oldest red's first (scan).
    const scans = [];
    for (const v of red) {
      try {
        const s = await getSrc();
        if (closed === undefined) closed = asOf ? [] : await closedReverts(repo, a);
        ruledOut ??= ruledOutBy(closed);
        const r = await analyse(repo, v, { a, src: s, cache, asOf, cfg, ruledOut });
        analyses.push(r);
        if (r.infra) {
          log(`${repo}: ${v.workflow} failed at ${short(v.reds[0].head_sha)} on infrastructure only (${r.infra}); not red, the next run decides`);
          // What infrastructure stopped (a cancelled job, a lost runner) measured nothing: its jobs run again once, so main gets a
          // verdict without waiting for the next push (Tandem's rollup says a cancelled job "cancelled, not judged", 2026-11-26).
          if (!asOf && cfg.rerun !== false) await rerunFailed(repo, v.reds[0], { apply, a, log, runs });
          continue;
        }
        const since = Math.min(...r.results.map((x) => ms(x.first.failedAt ?? x.first.updated_at)));
        const minutes = Math.round((now - since) / 60000);
        log(`${repo}: ${v.workflow} red at ${short(r.newest.head_sha)} (run ${r.newest.id}, ${r.newest.status === "completed" ? "finished" : "failed"} ${hhmm(r.newest.failedAt ?? r.newest.updated_at)}), red ${minutes}m, ${r.results.length} failure${r.results.length > 1 ? "s" : ""}:`);
        for (const x of r.results) log(describe(x));
        const pending = r.results.some((x) => !x.confirmed && !x.flake && !x.outside);
        if (pending && !asOf && cfg.rerun !== false) await rerunFailed(repo, r.newest, { apply, a, log, runs });
        // A workflow in verifyInput: a failure no verify run ran (one found after the last dispatch) gets a verify run of its
        // own, VERIFY_RUNS at most at one commit; then two red runs in a row confirm.
        const vi = r.vi;
        const unverified = r.results.filter((x) => !x.confirmed && !x.flake && !x.outside);
        // A proof-job-only red (vi.full) gets the whole workflow, with no input.
        const jobs = vi && !vi.full ? [...new Set(unverified.flatMap((x) => (x.failure.jobs ?? [x.failure.job]).filter((j) => !vi.unrun?.test(j))))] : [];
        // A proof-job-only red gets one full run past the cap: its key names its tree, so two red runs in a row never confirm it.
        // One at most, so a full run that never reached the proof job (its changes job failed) gets no other.
        const room = (r.check.count ?? 1) < VERIFY_RUNS || (vi?.full && !r.check.full && (r.check.count ?? 1) < VERIFY_RUNS + 1);
        const again = vi && r.check.state === "done" && unverified.length && (vi.full || jobs.length) && room;
        // Every failure's file, not only the unverified ones', so a confirmed failure in a named job runs too (one left out
        // would read as passing its verify run).
        const files = namedFiles(cfg, r.results.map((x) => x.failure), r.newest.status === "completed");
        if ((pending && r.check.state === "none") || again) {
          if (!probeRoom(r.newest)) log(`  not verifying yet: ${atCap(r.newest)}`);
          else if ((await dispatchVerify(repo, r.newest, { apply, a, log, runs, input: vi && !vi.full ? vi.input : null, jobs, files, sha: verifyShaOf(cfg, r.newest) })) === true) took(r.newest, 1);
        }
        if (again) keep.add(verifyBranch(r.newest.head_sha));
        if (r.check.state === "running") log(`  verifying at ${short(r.newest.head_sha)}: run ${r.check.run.id} on ${r.check.run.own_sha ? `${r.newest.head_branch ?? "main"} ("${verifyTitle(r.newest.head_sha)}")` : r.check.run.head_branch}`);
        if (pending || r.check.state === "running") keep.add(verifyBranch(r.newest.head_sha));
        scans.push(r);
        const cs = culprits(r.results);
        if (!cs.length) {
          log(`  no culprit to revert; red-main wakes the owner`);
          continue;
        }
        openPrs ??= asOf ? [] : await a.get(`/repos/${repo}/pulls?state=open&per_page=100`);
        const later = await s.later(r.newest.head_sha);
        const after = new Set(later.map((c) => c.sha));
        const changedLater = later.length && s.commits ? (await s.commits(r.newest.head_sha, "refs/remotes/origin/main")).filter((c) => after.has(c.sha)) : [];
        for (const c of cs.slice(0, 5)) {
          try {
            let d = decide(c, { later, openPrs, minutes, minRedMinutes, changedLater, namedOnly: cfg.revertOnlyNamed === true });
            // A reproduced pick from several (revertOnlyNamed) is judged as a revert is, and its cause check decides; only one
            // that check doesn't prove gets the issue. A consuming app, 2026-11-29: a merge broke three window tests on every run,
            // was picked from five pull requests, got an issue, and main stayed red until a person reverted it.
            const picked = d.action === "issue" ? d.reason.replace(/, not named alone$/, "") : null;
            if (picked) d = { action: "revert", reason: "reproduced" };
            let culpritNow = c;
            let ci = [];
            if (d.action === "revert") {
              const reasons = [];
              for (const x of c.failures) {
                const before = x.base?.created_at ?? x.first.created_at;
                const key = `${wfKey(r.newest)}|${before}|${c.parent ?? ""}`;
                if (!earlier.has(key) && !x.touched && !x.cleared) earlier.set(key, await earlierReds(repo, r.newest, before, { a, files: await s.files(r.newest.head_sha), cache, src: s, until: now, bisect: bisects(r.newest), keep: beforeTree(order, c.parent, before) }).catch(unlessLimited([])));
                earlierOf.set(x, earlier.get(key) ?? []);
                reasons.push(knownBefore(x, { pr: c.pr, earlier: earlierOf.get(x), flakes: await flakesNow(r.newest.head_sha), flakeDoc: cfg.knownFlakes }));
                const seen = reasons.at(-1) && !x.touched && !x.cleared ? seenBefore(x.failure, earlierOf.get(x)) : null;
                if (seen) declined.push(earlierLine(c.pr, x.failure, seen));
              }
              if (reasons.every(Boolean)) {
                d = { action: "known", reason: [...new Set(reasons)].join("; ") };
              } else if (reasons.some(Boolean)) {
                for (const [i, x] of c.failures.entries()) if (reasons[i]) log(`  not blaming #${c.pr} for ${x.failure.key}: ${reasons[i]}`);
                culpritNow = { ...c, failures: c.failures.filter((_, i) => !reasons[i]) };
              }
              ci = d.action === "revert" ? culpritNow.failures.filter((x) => x.ciOnly) : [];
              if (ci.length && ci.length === culpritNow.failures.length) d = { action: "ci-only", reason: ci[0].ciOnly };
              else if (ci.length) {
                for (const x of ci) log(`  not blaming #${c.pr} for ${x.failure.key}: ${x.ciOnly}`);
                culpritNow = { ...culpritNow, failures: culpritNow.failures.filter((x) => !x.ciOnly) };
              }
              if (d.action === "revert") d = reproducedNow(culpritNow) ?? d;
              if (d.action === "revert") d = (await byCause(culpritNow, r.newest, picked)) ?? d;
              if (picked && (d.action === "race" || d.action === "inconclusive")) d = { action: "issue", reason: d.reason };
            }
            // A revert of it this tool opened that was closed, not merged, for these failures in this red stretch (each first
            // failing at the same commit) is not opened again: a person kept it. One its own head still failed is ruledOutBy's.
            if (d.action === "revert" && !asOf) {
              const stretch = culpritNow.failures.map((x) => `${x.failure.key}|${x.first?.head_sha}`);
              const was = closed?.find(({ data: k }) => k.pr === c.pr && !k.cleared && stretch.every((e) => k.failures?.some((f) => `${f.key}|${f.first}` === e)));
              if (!closed) d = { action: "skip", reason: "its closed pull requests can't be read, so whether a person closed a revert of it isn't known" };
              else if (was) d = { action: "skip", reason: `its revert #${was.number} was closed, not merged, for the same failures` };
            }
            log(`  culprit #${c.pr} "${c.subject.slice(0, 90)}": ${d.action === "revert" ? (d.reason === "reproduced" ? "revert" : `revert: ${d.reason}`) : `${d.action === "wait" ? "revert pending" : d.action === "issue" ? "an issue, not a revert" : "not reverting"}: ${d.reason}`}`);
            if (d.action === "flake") {
              for (const x of culpritNow.failures) {
                const line = flakeLine(c.pr, x, r.newest);
                log(`  declined revert, a flake to fix: ${line}`);
                declined.push(line);
              }
              continue;
            }
            if (d.action === "ci-only") {
              for (const x of ci) {
                const line = ciOnlyLine(c.pr, x, r.newest);
                log(`  declined revert, not its cause: ${line}`);
                declined.push(line);
              }
              continue;
            }
            if (d.action === "race" || d.action === "inconclusive") {
              log(`  declined revert, ${d.action === "race" ? "a race on main" : "no cause found"}: #${c.pr}`);
              declined.push(`#${c.pr}: ${d.reason}`);
              continue;
            }
            if (d.action === "known") {
              await postKnown(repo, c, c.failures.map((x) => knownBefore(x, { pr: c.pr, earlier: earlierOf.get(x) ?? [], flakes: flakes ?? new Map(), flakeDoc: cfg.knownFlakes })), { run: r.newest, apply: apply && !asOf, a, log }).catch((e) => log(`  could not post the evidence on #${c.pr}: ${e.message}`));
              continue;
            }
            if (d.action === "issue") {
              await suspectIssue(repo, c, d.reason, { run: r.newest, apply: apply && !asOf, a, log }).catch((e) => log(`  could not open the issue for #${c.pr}: ${e.message}`));
              continue;
            }
            if (d.action !== "revert") continue;
            try {
              await revert(repo, culpritNow, { run: r.newest, minutes, apply, log, a });
            } catch (e) {
              log(`  could not revert #${c.pr}: ${e.message}`);
              if (CONFLICT.test(e.message)) await noteConflict(repo, c, e.message, { run: r.newest, apply: apply && !asOf, a, log }).catch((err) => log(`  could not say so on #${c.pr}: ${err.message}`));
              else if (!isRateLimit(e)) process.exitCode = 1;
            }
          } catch (err) {
            if (isRateLimit(err)) throw err;
            // One culprit's error is its own: said with its stack, and the other culprits are still judged.
            log(`::error::${repo}: ${v.workflow}: culprit #${c.pr} could not be judged: ${err.stack ?? err.message}`);
            judgeFailed = true;
            process.exitCode = 1;
          }
        }
      } catch (err) {
        if (isRateLimit(err)) throw err;
        // One workflow's error is its own: said with its stack, and the rest are still judged (2026-12-03: one undefined read
        // in a cause check stopped every check of a consuming app for six hours).
        log(`::error::${repo}: ${v.workflow} could not be judged: ${err.stack ?? err.message}`);
        judgeFailed = true;
        process.exitCode = 1;
      }
    }
    const oldest = (r) => Math.min(...r.results.map((x) => ms(x.first?.created_at ?? 0)));
    for (const r of scans.sort((p, q) => oldest(p) - oldest(q))) {
      try {
        await scan(r);
      } catch (err) {
        if (isRateLimit(err)) throw err;
        log(`::error::${repo}: ${r.newest.name ?? "a workflow"} could not be scanned: ${err.stack ?? err.message}`);
        judgeFailed = true;
        process.exitCode = 1;
      }
    }
  }
}

// GitHub's quota running out says nothing about main: a tick that hits it waits for the next one, with a warning, and never fails.
const RATE_LIMIT = /rate limit exceeded|secondary rate limit/i;
export const isRateLimit = (e) => RATE_LIMIT.test(e?.message ?? "");
// A catch that stands in `fallback` for a failed read, but not for one the quota refused: that ends the tick (main).
const unlessLimited = (fallback) => (e) => {
  if (isRateLimit(e)) throw e;
  return fallback;
};
const ghOutput = (k, v) => process.env.GITHUB_OUTPUT && appendFileSync(process.env.GITHUB_OUTPUT, `${k}=${v}\n`);

export async function main(argv = process.argv.slice(2), now = Date.now(), base = api, { source = gitSource, output = ghOutput } = {}) {
  const a = counted(base);
  const opt = (name) => (argv.includes(name) ? argv[argv.indexOf(name) + 1] : null);
  const apply = argv.includes("--apply");
  const asOf = opt("--as-of");
  const self = opt("--self");
  const only = self ?? opt("--repo");
  const cachePath = opt("--cache");
  const rerunOnly = argv.includes("--rerun-only");
  const cache = cachePath ? (existsSync(cachePath) ? JSON.parse(readFileSync(cachePath, "utf8")) : {}) : null;
  // This run's own reads of a run still going, so none is sent twice (not saved: the run's jobs change).
  if (cache) Object.defineProperty(cache, "live", { value: new Map() });
  if (asOf && apply) throw new Error("--as-of replays the past: it never acts (drop --apply)");
  console.log(apply ? "auto-revert: applying" : `auto-revert: dry run${asOf ? ` as of ${asOf}` : ""} (pass --apply to act)`);
  const repos = self ? { [self]: { ...CONFIG.repos[self], enabled: true } } : CONFIG.repos;
  for (const [repo, cfg] of Object.entries(repos)) {
    if (only && only !== repo) continue;
    if (!cfg.enabled && !only) {
      console.log(`${repo}: disabled in auto-revert.json`);
      continue;
    }
    try {
      await check(repo, cfg, { a, now: asOf ? ms(asOf) : now, apply: apply && cfg.enabled, asOf, gitDir: opt("--git"), cache, source, rerunOnly });
    } catch (err) {
      console.log(`${repo}: could not check: ${err.message}`);
      // A throw that isn't GitHub's answer is this script's own: its stack names the line (2026-12-03, six hours of
      // "Cannot read properties of undefined (reading 'failure')" with no line to fix).
      if (!isRateLimit(err) && !err.status && err.stack) console.log(err.stack.split("\n").slice(1, 6).join("\n"));
      if (isRateLimit(err)) {
        console.log(`::warning::GitHub's API rate limit is exhausted; the remaining repositories wait for the next tick.`);
        // The caller's workflow runs this again after the reset (rerun_at, epoch seconds), not at the next hourly tick.
        if (err.reset) {
          console.log(`auto-revert: the quota comes back at ${new Date(err.reset).toISOString()}; run again then`);
          output("rerun_at", String(Math.ceil(err.reset / 1000)));
        }
        break;
      }
      process.exitCode = 1;
    }
  }
  if (cachePath) {
    const ids = Object.keys(cache.jobs ?? {}).sort((x, y) => Number(y) - Number(x));
    for (const id of ids.slice(JOBS_KEPT)) delete cache.jobs[id];
    const newest = (o, n) => {
      for (const k of Object.keys(o ?? {}).sort((x, y) => Number(y.split("/")[0]) - Number(x.split("/")[0])).slice(n)) delete o[k];
    };
    newest(cache.runJobs, RUN_JOBS_KEPT);
    newest(cache.running, 20);
    newest(cache.notes, NOTES_KEPT);
    newest(cache.passes, NOTES_KEPT);
    mkdirSync(dirname(cachePath), { recursive: true });
    writeFileSync(cachePath, JSON.stringify(cache));
  }
  const { GET, POST, graphql, query } = a.calls;
  console.log(`auto-revert: ${GET + query + POST + graphql} API calls (${GET + query} read, ${POST + graphql} write)${query ? `; ${GET} REST reads, ${query} GraphQL` : ""}`);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) await main();
