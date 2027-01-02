#!/usr/bin/env node
// Auto-revert: when main's ci goes red, find the pull request that broke it and report it to its lane, so a fix forward starts
// without anyone awake to bisect. It never reverts (fix forward, no rollbacks: a consuming app's ruling, 2026-12-04): a
// confirmed culprit gets one comment saying what broke and how to fix it forward, and one fixes-main issue for its lane.
// (Tandem, 2026-11: one regression stayed red 793 minutes overnight; on 2026-11-19 main stayed red 90 minutes while the old
// version, which judged only the newest commit, kept saying "main is not red".)
//
//   node tools/red-main/auto-revert.mjs                 # dry run: say what it would do for every opted-in repo
//   node tools/red-main/auto-revert.mjs --apply         # verify, find the cause and report the culprit
//   node tools/red-main/auto-revert.mjs --repo o/r      # only that repo (it must be listed in auto-revert.json, enabled or not)
//   node tools/red-main/auto-revert.mjs --self o/r      # caller-workflow mode: that repo, opted in by the caller, with its token
//                                                       (only re-runs while its auto-revert.json row is enabled: the central cron reports)
//   --as-of <ISO time>   replay: judge main as it stood then (runs created later are unseen, runs finishing later still running)
//   --git <dir>          read commits and files from this clone of the repo (default: a blobless clone of its own)
//   --cache <file>       keep each finished job's parsed failures, each completed run's jobs and each failed job's annotations, so a
//                        later tick reads none of them again (they never change once the run is done), and each workflow's runs
//                        list, so a later tick within LIST_FRESH_MS reads its page 1 and takes the older pages from there,
//                        and each commit's probe runs (this tool's verify and cause-check runs), read again only while one
//                        is going, after LIST_FRESH_MS, and for LIST_FRESH_MS after it dispatches another there, and when a read
//                        of the verify branches found none, so a green main within LIST_FRESH_MS doesn't read them again
//
// A run list GitHub answers out of date is not judged from: when a filtered read of the same runs (the newest failed one, or
// for a list that may read red the newest pass) is newer than every run in it, the tick judges nothing for that repository,
// warns and stays green (notBehind, #1197).
//
// Red is a verdict, not a tip. Each workflow that counts (the repo's "workflows" in auto-revert.json, or every push workflow
// but its "ignoreWorkflows") is judged by its newest COMPLETED push run on main (for a workflow in the repo's "tagRuns", its
// newest completed run dispatched on a release tag of a commit on main; for one in "bisectRuns", its runs dispatched on an
// `auto-revert/bisect-<sha>` branch inside a red range count too, by commit order): a pending or running run says nothing, a run
// cancelled or replaced by concurrency says nothing, and one whose every failure is infrastructure says nothing. A job that
// ran out of time has failed, though GitHub calls it and its run cancelled (uncoveredHangs). A first
// attempt still running is red for each job it has already failed (markPartial), so a red is judged without waiting for the run. Main is red
// while that verdict is a code failure; a newer completed green run clears it. "Newer" is commit order on main (first parent),
// never finish time: when each push has a run of its own (no shared concurrency group), an older commit's run can finish
// after a newer one's, and its red then says nothing about main. Runs are ordered by run number (push order) and, once main
// looks red, by their commits' first-parent order in the clone. A verdict can cover several commits (runs that share a
// concurrency group test only the newest of a burst), so the culprit is found over a range:
//   1. Failures: the red run's failed jobs (latest attempt) are read from their own annotations when those explain the whole
//      failure (parseNotes), else from their logs: each failing test (TAP `not ok`, its
//      `location:` file and every repository file its failure text names), or, for a job with no test failure, the job and
//      the files its error lines name and its failing step's `run:` names in the workflow file at that commit (a reusable
//      workflow's job in the file its caller's job uses), with the local actions its earlier steps ran as its setup. A job with no test failure that is infrastructure (classifyFailure) is dropped, and so is a
//      job the workflow lets fail (job-level `continue-on-error: true`, or named report-only: softJobs).
//   2. Range: for each failure, the older completed runs are read until one that ran it and passed (ranThere: its job ran
//      and, for a test, that job's log shows the test passing). A run that omitted it (one that selects its cases or jobs)
//      says nothing of it, and with no such run the failure stays unattributed (#627). The failure was introduced
//      by a commit after that run and up to the first run where it failed. A run with no verdict of its own (cancelled by a newer
//      push, or still going) bounds a failure its finished jobs passed, by the same proof, within the reds read (#466). The newest green run is read like the reds: a job
//      already red there did not begin in the range. Past the newest 8 reds (maxWalk), a failure still open is bisected
//      among the older reds down to the newest green run, a run read per halving, not "beyond the runs read".
//   3. Attribution: from the failing test file and the files its failure names (distance 0), the code is followed through its
//      runtime imports and the repository paths it names as strings (type-only imports don't count), and, from a test, what
//      it reads as text in its code, never its comments (Tandem #4096's rule) and every file added under a directory it scans,
//      at the commit that first failed; and, last, the code a test runs without importing it (a row's `exercises`).
//      The squash-merged PR in the range whose files are closest is the culprit, not counting a code file whose change
//      touched only comments; a tie goes to the PR whose change touches
//      the most code names the failing assertion uses, else the newest. With
//      nothing reachable from a job's failing step, its setup is followed the same way. With
//      nothing reachable, the range's only PR is the suspect: not blamed when it changed only CI-only paths or the repository's
//      outsideRelease paths (ciOnlyCleared),
//      else decided by a cause check (6); with several, the failure is reported unattributed, and once it reproduces, a
//      `bisectRuns` workflow runs once at commits inside the range (scan), so a later tick narrows it to one PR.
//      When the failure is a test file's own, only a PR that changes that file's import graph (the file, what it imports, reads
//      or scans) is blamed; one that changed only a file the failure text names is cleared, with a line saying so.
//   4. Confirmation (flake guard): the first time a red push run (firstTry) has a failure not yet confirmed, its failed jobs are
//      re-run once (rerunFailed), so a flake clears within minutes instead of holding main red until the next push. A re-attempt
//      goes back to pending in main's shared concurrency group and may be replaced by the next push, losing its verdict (markPartial
//      keeps the failed jobs of its previous attempt). So the workflow is also dispatched (workflow_dispatch,
//      its own group) on a throwaway branch `auto-revert/verify-<sha>` at the red run's commit. A failure is confirmed when it
//      fails again in that run, or in two main runs in a row, the newer not being run again (#442); one that passes there is a flake and is never reported. A row's
//      "verifyInput" gives a workflow an input that takes the failed jobs, so that run runs only those (verifyOf), as do its cause
//      check's and a bisect's runs (namedJobs; a bisect run judges only the jobs it ran), "filesInput" gives them the failing
//      tests' files too when every failure is a test in a file and the red run has ended (namedFiles; a cause check's branches
//      are named for its files, causeWf, and a bisect's name them, bisectBranch, so it judges only those), a workflow in
//      "filesOnly" is given those files with no jobs input (takesFiles), and a commit from before that input gets a whole run (dispatchAt); "verifySha"
//      dispatches it on main with the commit as an input instead of on a branch, found by its title (verifyShaOf). Only
//      confirmed culprits are reported, and only for a failure that itself reproduced: once main's own failures (5) are
//      dropped, a culprit left with none that did is declined as a flake, each failure a line in the run's summary and in
//      the repository's flake issue ("flakeIssue" in auto-revert.json: one open issue, by title, a line added per flake). Verify branches are deleted once main has moved past them.
//      Where no run can confirm or judge a failure, it is still reported after minRedMinutes, as unproven (#770, #1027): no
//      re-run and no verify run may start; no verify run ran the failed job and step (a job that runs only on push); two
//      red runs confirm it and the cause check its culprit needs is refused, or its runs skip the job too; or a newer
//      run on main was cancelled without a verdict and none passed it. A first attempt cancelled after one job failed has
//      that job alone re-run once when no verify run can say, never the jobs that were cancelled. A failure seen only once waits
//      UNPROVEN_MINUTES even where minRedMinutes is less.
//   5. Guards: skip a culprit already reverted or fixed on main since the red run (a later commit names #N, or links a run only it failed), whose every failure
//      is settled since (a newer commit changed its test or a file its failure names), with an open fix PR, or while main has been red under the repo's minRedMinutes (Tandem: 0, act on confirmation). And a failure main
//      already had is never blamed on the range (knownBefore): one a red run of the workflow (a bisect run too) failed the same
//      way at a commit before the suspect's tree, from 24 hours before the range began until now (beforeTree), or whose test the repo's flake table (its "knownFlakes" file, under "Open known flakes") names,
//      unless the culprit changed the failing test or a file its failure names. Nor is a failure blamed on the range's one
//      pull request when nothing it changed reaches the failure and it changed only existing test files and documents
//      (loneCleared). A culprit left with no failure is not reported as one, and the evidence is posted on its pull request.
//   6. Cause check: a culprit whose failure a later main run passed at a commit that contains it (laterPass: the test ran and
//      passed), whose failure passed when its workflow ran again at the red commit, or that is blamed only as the range's one
//      pull request with nothing it changed reaching the failure, is reported only once its workflow,
//      dispatched "causeRuns" times (5 by default) at its parent and at it (cause branches, `auto-revert/verify-<sha>-cause-<pr>-<i>-<generation>-<workflow>`;
//      one run with "repeatInput" set and only the failing files with "testInput" when every failure is a test in a file, only the failed jobs with "verifyInput"), passed every time at the parent and failed at
//      it. The runs go one pair at a time, and one cause check is in flight in a repository at once ("causePairs", #625). A
//      parent that failed it too is a race on main, and stops the check; no cause found is no report: either way the flake
//      issue gets a line. A reproduced culprit picked from several pull requests (revertOnlyNamed) gets a cause check of one run at each
//      side, and is reported when it proves the cause; otherwise it gets a suspect issue, which names the others tied with it.
// Then it reports each culprit (report): one comment on its pull request naming each failure it earned (reproduced, or
// found by its cause check), its job and file, the runs it failed and passed in, and how to fix it forward, and one open
// issue labelled fixes-main and with its lane labels, assigned to its author, naming its commits' sessions when it has no
// lane label. An open report for the culprit is never repeated, a closed one
// only for a run it wasn't made for, at the commit that fixes it or later (#465). A green run closes its workflow's (closeGreen),
// and newer main runs that passed every listed failure close a report even while other faults keep the workflow red (closeReports). It opens
// no revert, no revert branch and no proof run.
// A failure that failed again with no culprit to report gets the workflow's one fixes-main issue for those (unknownIssue, #1086).
// It prints the API calls it spent. Reads use READ_TOKEN when set (the caller's GITHUB_TOKEN, which can read Checks); a new issue
// uses ISSUE_TOKEN when set (the caller's GITHUB_TOKEN with issues: write); other writes, comments on pull requests and the
// dispatches among them, use GH_TOKEN (contents, pull-requests and actions write).

import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, posix } from "node:path";
import { createInterface } from "node:readline";
import { promisify } from "node:util";
import { pathToFileURL } from "node:url";
import { ARTIFACT_SERVICE, RUNNER_LOST, neverStarted } from "./red-main.mjs";

export const CONFIG = JSON.parse(readFileSync(new URL("./auto-revert.json", import.meta.url), "utf8"));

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
    if (j.unreadable) return { infra: true, reason: `job "${j.name}": annotations unreadable, can't tell infra from code, not judged` };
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

// An open PR that already reverts or fixes the red PR.
export function fixPrOpen(openPrs, pr, sha) {
  const n = pr.number;
  const short = (sha ?? "").slice(0, 7);
  const refs = new RegExp(`(^|[^0-9])#${n}([^0-9]|$)${short ? `|${short}` : ""}`);
  // A title that only has the word "fix" in it, over a body that mentions #N, is about something else. It must start as a fix
  // (after a "scope:" at most), name #N itself, or carry fixes-main.
  const fix = (o) => /^(?:[\w./-]+(?:\([^)]*\))?!?:\s*)?(?:revert|fix|fixes|repair)\b/i.test(o.title ?? "") || (/\b(fix|fixes|repair)\b/i.test(o.title ?? "") && refs.test(o.title)) || (o.labels ?? []).some((l) => l.name === "fixes-main");
  return openPrs.find((o) => o.head?.ref?.startsWith(`revert-${n}-`) || (fix(o) && refs.test(`${o.title}\n${o.body ?? ""}`)));
}

// An open fixes-main pull request whose title or body names one of `failures`' test files or jobs: a fix in flight, which a
// revert or a scan would race (a consuming app's lane was fixing a Windows journey when auto-revert first could see it).
export function fixForFailure(openPrs, failures) {
  const names = failures.flatMap((f) => [f.file, f.job]).filter(Boolean);
  return (openPrs ?? []).find((o) => (o.labels ?? []).some((l) => l.name === "fixes-main") && names.some((n) => `${o.title}\n${o.body ?? ""}`.includes(n)));
}

// The culprit without the failures an open fix already names, each with that fix, so a fix for one test never holds the report
// on the rest. A fix that names any of the failing files is for those files, and for a named job's failures that have no file,
// whatever culprit it mentions too; one that names only a job is for that job. `openPrs` is then what may still hold the rest. A revert of the culprit is for all of it.
// Unchanged when no failure is named, or every one is: decide then says which fix holds it.
export function unfixed(c, openPrs) {
  const failures = c.failures ?? [];
  const held = new Map();
  const partial = new Set();
  for (const o of openPrs ?? []) {
    const revert = o.head?.ref?.startsWith(`revert-${c.pr}-`) || /^(?:[\w./-]+(?:\([^)]*\))?!?:\s*)?revert\b/i.test(o.title ?? "");
    if (revert && fixPrOpen([o], { number: c.pr }, c.sha)) continue;
    const names = (x, by) => x.failure?.[by] && fixForFailure([o], [{ [by]: x.failure[by] }]);
    const files = failures.some((x) => names(x, "file"));
    // A job called `test` is not named by the path test/a.test.ts.
    const bare = (t) => String(t ?? "").replace(/[\w@.+-]+(?:\/[\w@.+-]+)*\.[a-z]\w*/gi, " ");
    const prose = { ...o, title: bare(o.title), body: bare(o.body) };
    const its = failures.filter((x) => names(x, "file") || (files ? !x.failure?.file && x.failure?.job && fixForFailure([prose], [{ job: x.failure.job }]) : names(x, "job")));
    if (its.length) partial.add(o);
    for (const x of its) if (!held.has(x)) held.set(x, o);
  }
  if (!held.size || held.size === failures.length) return { c, openPrs, held: [] };
  const left = failures.filter((x) => !held.has(x));
  return {
    c: { ...c, failures: left, confirmed: left.some((x) => x.confirmed), flake: left.every((x) => x.flake) },
    openPrs: openPrs.filter((o) => !partial.has(o)),
    held: [...held].map(([x, fix]) => ({ x, fix })),
  };
}

// An open fixes-main pull request that links one of `ids`, the runs a failure failed in: a consuming app's fixes link a run
// of main's red streak, and a bisect for a red already being fixed by hand is waste (2026-12-04).
export function fixForRuns(openPrs, ids) {
  const want = new Set(ids.map(String));
  return (openPrs ?? []).find((o) => (o.labels ?? []).some((l) => l.name === "fixes-main") && [...`${o.title}\n${o.body ?? ""}`.matchAll(/\/actions\/runs\/(\d+)/g)].some((m) => want.has(m[1])));
}

// A commit on main after the red run that names #N (a fix forward or a revert of it): the culprit is already handled.
// So is one whose message links a run in `ids`, as a report asks its fix to: merged, that fix is no longer an open pull request
// (fixForRuns), and main's newest red can still be from before it (#465). `ids` are the runs that failed only by this culprit
// (culprits' `ownRuns`): a link to a run two of them broke, or a flake failed in too, doesn't say which failure was fixed.
export function fixLanded(later, n, ids = []) {
  const re = new RegExp(`(^|[^0-9])#${n}([^0-9]|$)`);
  const want = new Set(ids.map(String));
  return later.find((c) => re.test(`${c.subject}\n${c.body ?? ""}`) || [...String(c.body ?? "").matchAll(/\/actions\/runs\/(\d+)/g)].some((m) => want.has(m[1])));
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
// How many workflows' own lists a tick reads for what the newest push runs don't hold (readHistory's readBeyond), however
// many workflows the repository has.
export const HIDDEN_READS = 10;
// The oldest failure out of those runs' reach that still makes its workflow red: one that no longer runs on push keeps its
// last failure for ever.
export const HIDDEN_FRESH_MS = 30 * 86400_000;
// How often a repository's failed runs are read back that far again: a run that ends red long after it was made is listed
// behind the newer failures, past the page every other tick reads.
export const HIDDEN_SCAN_MS = 86400_000;
// How long a list read in turn (HIDDEN_READS) stands in for its workflow until its next turn, while no newer run of it is
// known: longer than two ticks of a caller that runs every 30 minutes.
export const HIDDEN_KEPT_MS = 2 * 3600_000;
// How long a list's older pages are served from --cache before they are read again in full: a completed run doesn't change
// but for a re-run, which this bounds.
export const LIST_FRESH_MS = 30 * 60_000;
// A run's fields no judgement reads, dropped from the cached lists to keep the cache small.
const RUN_NOISE = ["repository", "head_repository", "head_commit", "actor", "triggering_actor"];

// --- Lists a decision reads (#643) ---------------------------------------------------------------------------------------
// A list GitHub answered is read only when it holds what a decision needs: an array of records, each with the fields the
// decision reads, all of it (pages read until a short one), and as many as its total_count says. A `null`, a `{}`, a `[{}]`,
// a total_count of 1 beside no runs, or a full page with no match proved nothing: read as "none there", they opened a second
// issue, fired a second dispatch, or made a red main green and pruned its branches.
export const isIssue = (i) => i != null && typeof i === "object" && Number.isInteger(i.number) && typeof i.title === "string" && "body" in i && (i.body === null || typeof i.body === "string");
export const isComment = (m) => m != null && typeof m === "object" && typeof m.body === "string";
export const isPull = (o) => o != null && typeof o === "object" && Number.isInteger(o.number) && typeof o.title === "string" && (o.body == null || typeof o.body === "string");
const isRun = (r) => r != null && typeof r === "object" && Number.isInteger(r.id) && typeof r.head_sha === "string" && typeof r.status === "string";
// A run that says whose it is: the branch or tag it ran on and its workflow. A probe's or a release tag's run without them read
// as another's (#648): a verify run at the red commit missing them fired the verify dispatch again, and a red Mac guards run on
// a release tag missing its branch was dropped, so main read green and its verify branches were pruned. A list that decides
// by them, holding one without them, is unknown.
// A blank branch names no branch: it read as another's too (#651).
const placed = (r) => isBranch(r.head_branch) && Number.isInteger(r.workflow_id);
const isBranch = (b) => typeof b === "string" && b.trim() !== "";
// A timestamp as GitHub writes one (ISO 8601 UTC, `2026-12-18T20:00:00Z`, optional fractional seconds): "0" or "2026" parse
// as dates but name no moment GitHub would write, and one before the dispatch read as "not made yet" (#651).
const ISO_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;
export const isServiceTime = (t) => typeof t === "string" && ISO_TIME.test(t) && Number.isFinite(Date.parse(t));
// A write a list gates, skipped this tick because the list can't be told: check logs it and prunes nothing.
export class Unlisted extends Error {}
const unlisted = (what, path) => new Unlisted(`${what} can't be told from what GitHub listed (GET ${path})`);
// A run list GitHub answered can end long before the runs do: the newest push runs listed were a day older than failed ones,
// and main was judged from them (#1197). A filtered read's runs are all in the whole list too, so one newer than every run
// `listed` holds says the list is out of date: check judges nothing.
export class OutOfDate extends Error {}
function notBehind(listed, filtered, path) {
  const newest = Math.max(-Infinity, ...listed.map((r) => ms(r.created_at)));
  const ahead = filtered.find((r) => ms(r.created_at) > newest);
  if (ahead) throw new OutOfDate(`GET ${path}: the run list is out of date: run ${ahead.id}, created ${ahead.created_at}, is newer than every run in it`);
}
// Every page of the array list at `path` (its per_page, read until a page is short), or null when a page isn't an array of
// records `valid` accepts, or MAX_PAGES are full.
export async function wholeList(get, path, valid, { pages = MAX_PAGES } = {}) {
  const per = Number(/[?&]per_page=(\d+)/.exec(path)?.[1] ?? 30);
  const out = [];
  for (let page = 1; page <= pages; page++) {
    const body = await get(page === 1 ? path : `${path}&page=${page}`);
    if (!Array.isArray(body) || !body.every(valid)) return null;
    out.push(...body);
    if (body.length < per) return out;
  }
  return null;
}
// A page of a run list's runs (`page` of `perPage`), or a throw: runs missing, a run without the fields judged by, or a
// total_count the page disagrees with.
export function runList(body, path, { page = 1, perPage } = {}) {
  const runs = body?.workflow_runs;
  if (!Array.isArray(runs) || !runs.every(isRun)) throw new Error(`GET ${path}: a run list without its runs (${JSON.stringify(body)?.slice(0, 80)}), so its runs are unknown`);
  const total = body.total_count;
  if (total !== undefined && !(Number.isInteger(total) && runs.length === Math.min(perPage ?? runs.length, Math.max(0, total - (page - 1) * (perPage ?? 0))))) {
    throw new Error(`GET ${path}: ${runs.length} run${runs.length === 1 ? "" : "s"} listed where GitHub counts ${JSON.stringify(total)}, so its runs are unknown`);
  }
  return runs;
}
// Every page of the run list at `path` (its per_page), or a throw (runList), or when MAX_PAGES are full. Whole only when
// every page gives the same total_count (or, as runList allows, none does), no run is listed twice, and the pages hold as
// many distinct runs as that count. Each page agreeing with its own count let a list that lost a run between its pages
// (101, then 100 and no rows) or listed one twice (page 2 repeating page 1's last, or one run twice on a page) read as
// whole, and the run it hid never held its branch.
async function allRuns(get, path) {
  const perPage = Number(/[?&]per_page=(\d+)/.exec(path)?.[1] ?? 30);
  const out = [];
  let total;
  for (let page = 1; page <= MAX_PAGES; page++) {
    const p = page === 1 ? path : `${path}&page=${page}`;
    const body = await get(p);
    const runs = runList(body, p, { page, perPage });
    if (page === 1) total = body.total_count;
    if (body.total_count !== total) throw new Error(`GET ${p}: GitHub counts ${JSON.stringify(body.total_count)} where page 1 counted ${JSON.stringify(total)}, so its runs are unknown`);
    out.push(...runs);
    if (runs.length < perPage) {
      const ids = new Set(out.map((r) => r.id));
      if (ids.size !== out.length || (total !== undefined && ids.size !== total)) throw new Error(`GET ${path}: ${ids.size} distinct run${ids.size === 1 ? "" : "s"} in ${out.length} listed where GitHub counts ${total}, so its runs are unknown`);
      return out;
    }
  }
  throw new Error(`GET ${path}: more than ${MAX_PAGES} pages, so its runs are unknown`);
}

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
// With `cache` (--cache), a list's page 1 is always read and its later pages come from the list a tick read within
// LIST_FRESH_MS, when page 1 reaches into it and its older runs had all completed: a red main once sent every tick through
// six pages of each workflow's runs, about 40 of a judgement's 67 calls (2026-12-05, 1,113 an hour on the installation's
// 15,000).
export async function readHistory(repo, get, { workflows = null, ignore = [], tagRuns = [], bisectRuns = [], probed = [], asOf = null, perPage = PAGE, maxPages = MAX_PAGES, cache = null, now = Date.now() } = {}) {
  const created = asOf ? `&created=${encodeURIComponent(`<=${new Date(asOf).toISOString()}`)}` : "";
  const stemOf = (w) => w.replace(/\.ya?ml$/, "");
  // A run list GitHub answered without its runs (`{}`, `null`), or with runs it doesn't count or records without their
  // fields, says nothing of main: read as no runs, it made a red main green and its verify branches were pruned (#640, #643).
  // It throws (runList), so the tick judges nothing and prunes nothing.
  const runsOf = (body, path, page = 1) => runList(body, path, { page, perPage });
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
  const rawByWf = new Map();
  const readLive = async () => {
    const keptFiles = cache?.workflowFiles;
    if (keptFiles && now - keptFiles.at < LIST_FRESH_MS) live = new Set(keptFiles.files);
    else {
      live = await workflowFiles(repo, get);
      if (cache && live) cache.workflowFiles = { at: now, files: [...live] };
    }
    all = all.filter((r) => !gone(r));
  };
  // One list's runs, back to its workflows' green ones; whether that was every run it lists (`complete`). It throws when a
  // filtered read is ahead of it (notBehind): of its failed runs, or `failed` where the caller has read them, and, when the
  // list may read red, of its newest pass (`passes`).
  const readList = async ({ base, tags, failed = null }) => {
    // This list's own runs: a workflow's list ends at its own newest green, whatever another workflow's list found. Judged
    // over every list read so far, one red workflow sent each list after it to maxPages, 5 pages of 50 runs each for nothing.
    let own = [];
    const filter = tags ? "event=workflow_dispatch" : "branch=main&event=push";
    const query = `${base}?${filter}&per_page=${perPage}`;
    const kept = !asOf && cache?.lists?.[query];
    let raw = [], tail = null, at = now, complete = false;
    for (let page = 1; page <= maxPages; page++) {
      const served = tail?.slice((page - 2) * perPage, (page - 1) * perPage);
      const fromCache = served?.length === perPage;
      const body = fromCache ? { workflow_runs: served } : await get(`${query}&page=${page}${created}`);
      const pageRuns = fromCache ? served : runsOf(body, `${query}&page=${page}`, page);
      if (tags && !pageRuns.every(placed)) throw new Error(`GET ${query}&page=${page}: a run without its head_branch or workflow_id, so whether it ran on a release tag is unknown`);
      raw.push(...pageRuns);
      if (page === 1 && kept && now - kept.at < LIST_FRESH_MS && pageRuns.length === perPage) {
        const from = kept.runs.findIndex((r) => r.id === pageRuns.at(-1).id);
        const older = from < 0 ? [] : kept.runs.slice(from + 1);
        if (from >= 0 && older.every((r) => r.status === "completed")) [tail, at] = [older, kept.at];
      }
      const got = pageRuns.filter((r) => !tags || RELEASE_TAG.test(String(r.head_branch ?? ""))).map((r) => replay(r, asOf)).filter((r) => r && !ignored(r, ignore) && !gone(r));
      own.push(...got);
      const seen = all.concat(own);
      if (live === undefined && !asOf && seen.length && !greenAll(seen)) {
        await readLive();
        own = own.filter((r) => !gone(r));
      }
      const done = own.length > 0 && greenAll(own);
      if (!fromCache && pageRuns.length < perPage) complete = true;
      if (done || pageRuns.length < perPage) break;
    }
    let passes = null;
    // Not for a replay, which never acts.
    if (!asOf) {
      const newestOne = async (status) => {
        const path = `${base}?${filter}&status=${status}&per_page=1`;
        const got = runList(await get(path), path, { page: 1, perPage: 1 });
        notBehind(raw, got, path);
        return got;
      };
      if (failed) notBehind(raw, failed, query);
      // An incomplete list of every push run has its failed runs read by readBeyond, which checks them.
      else if (workflows?.length || complete) {
        await newestOne("failure");
        await newestOne("timed_out");
      }
      // An older list that reads red may be missing the passes since. A release tag's runs aren't in commit order.
      if ([...groupBy(own, wfKey).values()].some(tags ? (rs) => rs.some(maybeFailed) : mayBeRed)) passes = await newestOne("success");
    }
    if (!asOf && workflows?.length && !tags && raw.length && raw[0].workflow_id != null) {
      rawByWf.set(`${raw[0].workflow_id}|push`, { runs: raw, complete });
    }
    // Every push run's list holds each workflow's push runs back to its oldest (`reach`), so earlierReds reads none again
    // when it reaches far enough: a red main of a repo without "workflows" read its workflow's runs again each tick.
    if (!asOf && !workflows?.length && raw.length) {
      for (const [id, runs] of groupBy(raw.filter((r) => r.workflow_id != null), (r) => r.workflow_id)) rawByWf.set(`${id}|push`, { runs, complete, reach: raw.at(-1).created_at });
    }
    if (cache && !asOf) (cache.lists ??= {})[query] = { at, runs: raw.map((r) => Object.fromEntries(Object.entries(r).filter(([k]) => !RUN_NOISE.includes(k)))) };
    return { own, complete, raw, passes };
  };
  let complete = true, pushed = [];
  for (const list of lists) {
    const read = await readList(list);
    all.push(...read.own);
    ({ complete, raw: pushed } = read);
  }
  // The newest push runs cover a short while in a repository with many workflows on each merge (#1129): a workflow that runs
  // for a few files only may have its last pass, or its last failure, further back. When they aren't every push run, one
  // read each of the newest failed and timed out ones finds those failures, and each workflow that may be red with no pass
  // in sight is read from its own list, HIDDEN_READS of them at most, those read longest ago first. The others are judged by
  // the list a tick read within HIDDEN_KEPT_MS. Resolves to how many have neither, or a state GitHub didn't tell, and one
  // more while the failures aren't read back to HIDDEN_FRESH_MS.
  const settling = [];
  const readBeyond = async () => {
    const failing = (r) => r.conclusion === "failure" || r.conclusion === "timed_out";
    // The first read of a repository, and one every HIDDEN_SCAN_MS, goes back HIDDEN_FRESH_MS (the newest 100 of
    // ourostack/desk's failed runs held 8 days'), maxPages a tick: `scan.next` is where the next tick goes on. In between
    // `open` keeps each failure once it has been listed.
    const before = cache && !asOf ? cache.hiddenScan?.[repo] : null;
    // A copy: a tick that finds the push runs' list out of date keeps none of its progress, so these pages are read again.
    const scan = before && now - before.at < HIDDEN_SCAN_MS ? { at: before.at, next: { ...before.next } } : { at: now, next: { failure: 1, timed_out: 1 } };
    const listed = [];
    for (const status of ["failure", "timed_out"]) {
      const path = `/repos/${repo}/actions/runs?branch=main&event=push&status=${status}&per_page=100`;
      const read = async (page) => {
        const p = page === 1 ? path : `${path}&page=${page}`;
        const got = runList(await get(`${p}${created}`), p, { page, perPage: 100 });
        listed.push(...got);
        return got.length < 100 || now - ms(got.at(-1).created_at) > HIDDEN_FRESH_MS;
      };
      let page = scan.next[status], whole = !page;
      if (page !== 1) await read(1);
      for (let n = 0; !whole && n < maxPages; n++) whole = await read(page++);
      if (whole) delete scan.next[status];
      else scan.next[status] = page;
    }
    if (!asOf) notBehind(pushed, listed, `/repos/${repo}/actions/runs?branch=main&event=push&per_page=${perPage}`);
    const failed = listed
      .map((r) => replay(r, asOf))
      .filter((r) => r && failing(r) && r.workflow_id != null && !ignored(r, ignore))
      .sort((x, y) => ms(y.created_at) - ms(x.created_at));
    const seen = groupBy(all.filter((r) => r.workflow_id != null), (r) => r.workflow_id);
    // Ranked: a red in sight (0), a failure out of sight (1), a run that may hold a failed job (2).
    const want = new Map();
    for (const [id, rs] of seen) {
      if (rs.some(isGreen)) continue;
      if (rs.some(failing)) want.set(id, { rank: 0 });
      else if (rs.some((r) => r.status !== "completed" || r.conclusion === "cancelled")) want.set(id, { rank: 2 });
    }
    // Those listed before, until a pass is read, kept by --cache: a re-run takes one off GitHub's failed list while it runs,
    // a re-run that passes never puts it back, and newer failures push it past the first page.
    const open = cache && !asOf ? ((cache.hidden ??= {})[repo] ??= {}) : {};
    for (const [id, [failure]] of groupBy([...failed, ...Object.values(open)], (r) => r.workflow_id)) {
      // It passed after this failure, as an earlier tick read.
      const passed = !asOf && cache?.settled?.[`${repo}|${id}`] === `${failure.id}:${failure.run_attempt}`;
      if (passed || (seen.get(id) ?? []).some((r) => isGreen(r) || failing(r)) || now - ms(failure.updated_at) > HIDDEN_FRESH_MS) delete open[id];
      else {
        want.set(id, { rank: 1, failure });
        open[id] = Object.fromEntries(["id", "workflow_id", "run_attempt", "conclusion", "name", "path", "created_at", "updated_at"].map((k) => [k, failure[k]]));
      }
    }
    const wanted = [...want.values()].some((w) => w.failure);
    if (!asOf && wanted && live === undefined) await readLive();
    const lastRead = cache && !asOf ? ((cache.hiddenRead ??= {})[repo] ??= {}) : {};
    for (const id of Object.keys(lastRead)) if (!want.has(Number(id))) delete lastRead[id];
    const ranked = [...want].sort(([i, x], [j, y]) => (lastRead[i] ?? 0) - (lastRead[j] ?? 0) || x.rank - y.rank);
    const have = new Set(all.map((r) => r.id));
    // A run found out of sight this late is not re-run (mayRerun), as an old release isn't (rerunReleases).
    const add = (runs) => all.push(...runs.filter((r) => !have.has(r.id)).map((r) => (now - ms(r.updated_at) > RELEASE_FRESH_MS ? { ...r, stale: true } : r)));
    let turns = 0, untold = Object.keys(scan.next).length ? 1 : 0;
    for (const [id, { failure }] of ranked) {
      if (failure && !asOf && gone(failure)) {
        delete open[id];
        continue;
      }
      const base = `/repos/${repo}/actions/workflows/${id}/runs`;
      const kept = () => (asOf ? null : cache?.lists?.[`${base}?branch=main&event=push&per_page=${perPage}`]);
      if (turns >= HIDDEN_READS) {
        // Not when it lacks a run this tick knows of, or has one from before it finished: a verdict from it would be an old one.
        const list = kept(), known = [failure, ...(seen.get(id) ?? [])].filter(Boolean);
        if (list?.judged && now - list.at < HIDDEN_KEPT_MS && known.every((r) => list.runs.some((k) => k.id === r.id && k.run_attempt === r.run_attempt && (k.conclusion ?? null) === (r.conclusion ?? null)))) add(list.runs.concat(list.pass ?? []).filter((r) => !ignored(r, ignore)));
        else untold++;
        continue;
      }
      turns++;
      lastRead[id] = now;
      // Not judged from again until this turn's reads have all come back, a refusal for the quota included.
      if (kept()) kept().judged = false;
      // A workflow that is disabled or gone can't run again, so a failure out of sight says nothing of main. One whose state
      // GitHub didn't tell may be either: it is judged on a tick that can tell.
      if (failure && !asOf) {
        const state = (await get(`/repos/${repo}/actions/workflows/${id}`).catch(unlessLimited(null)))?.state;
        if (/^(disabled|deleted)/.test(state)) {
          delete open[id];
          continue;
        }
        if (state !== "active") {
          untold++;
          continue;
        }
      }
      const known = [failure, ...(seen.get(id) ?? []), ...listed.filter((r) => r.workflow_id === id)].filter(Boolean);
      const { own, complete: whole, passes } = await readList({ base, tags: false, failed: known });
      // With no pass as far as those pages reach, its last one is read by itself, so it isn't taken for one that never had one.
      if (!whole && own.length && !own.some(isGreen)) {
        const path = `${base}?branch=main&event=push&status=success&per_page=1`;
        const pass = (passes ?? runList(await get(`${path}${created}`), path, { page: 1, perPage: 1 })).map((r) => replay(r, asOf)).filter((r) => r && isGreen(r) && !ignored(r, ignore));
        own.push(...pass);
        if (kept()) kept().pass = pass;
      }
      if (kept()) kept().judged = true;
      add(own);
      // Settled only by a pass nothing newer may overturn: a run cancelled or still going since may hold a failed job.
      if (cache && !asOf && failure && isGreen([...own].sort(newestFirst(null)).find((r) => r.conclusion !== "skipped") ?? failure)) {
        settling.push(() => {
          (cache.settled ??= {})[`${repo}|${id}`] = `${failure.id}:${failure.run_attempt}`;
          delete open[id];
        });
      }
    }
    if (cache && !asOf) (cache.hiddenScan ??= {})[repo] = scan;
    return untold;
  };
  // With "workflows", each already has its own list.
  const unread = !workflows?.length && !complete ? await readBeyond() : 0;
  // Each bisect workflow's probe runs (this tool's verify, cause-check and bisect dispatches) queued or running, read from the
  // same list, and each `probed` one's (verifyInput's, whose bisect runs may be off): the repo's maxProbes caps them.
  const probing = new Map();
  for (const w of (workflows ?? []).filter((x) => bisectRuns.includes(stemOf(x)) || probed.includes(stemOf(x)))) {
    const path = `/repos/${repo}/actions/workflows/${/\.ya?ml$/.test(w) ? w : `${w}.yml`}/runs?event=workflow_dispatch&per_page=${perPage}&page=1`;
    const pageRuns = runsOf(await get(`${path}${created}`), path);
    if (!pageRuns.every(placed)) throw new Error(`GET ${path}: a run without its head_branch or workflow_id, so its probe runs are unknown`);
    const listed = pageRuns.map((r) => replay(r, asOf)).filter(Boolean);
    for (const r of listed.filter((x) => x.status !== "completed" && /^auto-revert\/(verify|bisect)-/.test(String(x.head_branch ?? "")))) probing.set(wfKey(r), (probing.get(wfKey(r)) ?? 0) + 1);
    if (!asOf) {
      const entry = { runs: listed, complete: pageRuns.length < perPage };
      rawByWf.set(`stem:${stemOf(w)}|workflow_dispatch`, entry);
      if (listed[0]?.workflow_id != null) rawByWf.set(`${listed[0].workflow_id}|workflow_dispatch`, entry);
    }
    if (bisectRuns.includes(stemOf(w))) all.push(...listed.filter((r) => String(r.head_branch ?? "").startsWith(BISECT)).map((r) => ({ ...r, bisect: true })));
  }
  all.probing = probing;
  all.rawByWf = rawByWf;
  all.unread = unread;
  // Called once the pass's reports are closed: a workflow settled before that is read no more, and its
  // report stays open. A tick without --apply closes none, so it settles none.
  all.settle = () => settling.forEach((f) => f());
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
// Whether this tool re-runs `run`'s failed jobs: not with "rerun": false, nor for a workflow in "ownRerun", whose repository
// has its own rule for what runs again (ouro-ui re-runs a quarantined test and leaves a missed bound red: #997).
export const mayRerun = (cfg, run) => cfg.rerun !== false && !run.stale && !(cfg.ownRerun ?? []).includes(stem(run));
// Newest first: by the commits' first-parent order on main when `order` (sha -> position, larger is newer) knows both, else
// by run number (push order), then creation.
const newestFirst = (order) => (a, b) => {
  const pa = order?.get(a.head_sha), pb = order?.get(b.head_sha);
  if (pa !== undefined && pb !== undefined && pa !== pb) return pb - pa;
  return (b.run_number ?? 0) - (a.run_number ?? 0) || ms(b.created_at) - ms(a.created_at);
};
const isGreen = (r) => r.status === "completed" && (r.conclusion === "success" || r.recovered === true);
// A run that may make main red (verdicts): a failed one, or a cancelled one, which may hold a failed job.
const maybeFailed = (r) => !isGreen(r) && ["failure", "timed_out", "cancelled"].includes(r.conclusion);
// Whether one workflow's runs may make it red: the newest of its passes and those runs isn't a pass.
const mayBeRed = (runs) => {
  const last = [...runs].sort(newestFirst(null)).find((r) => isGreen(r) || maybeFailed(r));
  return last !== undefined && !isGreen(last);
};
// As of `asOf`: a run created later doesn't exist yet; one that finished later is still running.
function replay(r, asOf) {
  if (!asOf) return r;
  const t = ms(asOf);
  if (ms(r.created_at) > t) return null;
  // Its re-run had started by then: that attempt was the one going (#442's run, red on its first, re-run before it was judged).
  const again = (r.run_attempt ?? 1) > 1 && r.run_started_at && ms(r.run_started_at) <= t;
  if (r.status === "completed" && ms(r.updated_at) > t) return { ...r, status: "in_progress", conclusion: null, run_attempt: again ? r.run_attempt : 1 };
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
const gatePassed = (jobs) => jobs.some((j) => GATE_JOB.test(j.name) && j.conclusion === "success");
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
  // This tick's own read first: a finished run's kept list leaves out its red jobs' annotations, which GraphQL read with them,
  // and readNotes would ask REST for each (98 reads in one tick of tandem's, 2026-12-06).
  return cache?.live?.get(key) ?? cache?.runJobs?.[key] ?? (going && run.updated_at && going.at === run.updated_at ? going.jobs : undefined);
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
      // A field GraphQL answered with an error (null) is unread, never "no annotations": readNotes reads it by REST.
      // So is a list with a node GraphQL couldn't answer: dropped, it could hide a failure or bring a capped list under its cap.
      if (notes && Array.isArray(n.annotations?.nodes) && n.annotations.nodes.every(Boolean)) j.annotations = n.annotations.nodes.map((x) => ({ annotation_level: lower(x.annotationLevel), title: x.title, message: x.message, path: x.path }));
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
// A job the repo lists in auto-revert.json's "ignoreJobs" (how its name starts) is left out, as if the run never had it
// (withoutJobs): Poopalz's Duo tour fails when its Mac is busy, and its own workflow runs it again and says when it's stuck.
const skipped = (reader, name) => (reader.skipJobs ?? []).some((n) => String(name).startsWith(n));
export function withoutJobs(a, names = []) {
  return names.length ? Object.assign(Object.create(a), { skipJobs: names }) : a;
}
// With "startsRuns": false, every run this tool would start to judge a failure (verify, cause check, bisect) is refused here,
// as GitHub refuses the central job's: the failed jobs still run again once, and a failure that stays red is reported after
// its hour. For a repository moved off the central cron, whose workflows were never written to be started like that: friends'
// publish job runs only on a push, so its verify run passes without it and can only be reported as unproven, and this repository's
// own workflows would act on live issues and merge queues with a replaced commit's code (#997).
export function withoutStarts(a, startsRuns) {
  if (startsRuns !== false) return a;
  return Object.assign(Object.create(a), {
    post: async (path, ...rest) => {
      if (/\/(dispatches|git\/refs)$/.test(path)) throw new Error(`POST ${path}: not started, "startsRuns" is false (HTTP 403)`);
      return a.post(path, ...rest);
    },
  });
}
export async function allJobs(reader, cache, repo, run, opts = {}) {
  return (await everyJob(reader, cache, repo, run, opts)).filter((j) => !skipped(reader, j.name));
}
async function everyJob(reader, cache, repo, run, opts = {}) {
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

// Whether a run is on its first real attempt: attempt 1, or attempt 2 when every job of attempt 1 was skipped. ourostack/desk's
// Main tests skips each push's first attempt and starts the second when its turn comes, so a replaced run leaves no cancelled
// check on main (ourostack/desk#4179).
export async function firstTry(reader, cache, repo, run) {
  const attempt = run.run_attempt ?? 1;
  if (attempt !== 2) return attempt === 1;
  const before = await everyJob(reader, cache, repo, run, { attempt: 1 });
  return before.length > 0 && before.every((j) => j.conclusion === "skipped");
}

// A first attempt still running is a red verdict for each job it already failed: those jobs are judged now, not when its
// slowest unrelated job ends (2026-11-28: a consuming app's ci failed its test jobs early and stayed in progress 31 more
// minutes behind a job that waits on a Mac pass, and its verify run waited for all of it). A job still running says nothing.
export async function markPartial(repo, runs, reader, order = null, cache = null, asOf = null) {
  const groups = [...groupBy(runs, wfKey).values()].map((rs) => [...rs].sort(newestFirst(order)));
  const a = typeof reader === "function" ? { get: reader } : reader;
  const ranOut = (r, jobs, gates) => uncoveredHangs(a, cache, repo, r, jobs, gates);
  // The runs read below (each workflow's down to its newest green, at their latest attempt), in as few reads as GraphQL takes.
  const latest = (r) => (r.run_attempt ?? 1) === 1 && (r.bisect || r.status !== "completed" || (r.conclusion === "cancelled" && ms(r.updated_at) - ms(r.run_started_at ?? r.created_at) >= 3 * 60000));
  const green = (r) => isGreen(r) && !r.bisect;
  const upToGreen = (g) => g.slice(0, g.findIndex(green) < 0 ? g.length : g.findIndex(green));
  // A run red only for jobs the repo leaves out (ignoreJobs) passed everything that counts.
  if (reader.skipJobs?.length) {
    for (const g of groups) {
      for (const r of g) {
        if (green(r)) break;
        if (r.status !== "completed" || r.conclusion !== "failure") continue;
        const red = (await everyJob(reader, cache, repo, r)).filter((j) => RED_JOB.has(j.conclusion));
        if (red.length && red.every((j) => skipped(reader, j.name))) r.conclusion = "success";
      }
    }
  }
  await prefetchJobs(reader, cache, groups.flatMap(upToGreen).filter(latest));
  for (const sorted of groups) {
    const brief = [];
    for (const r of sorted) {
      // A bisect run judges only the jobs it ran: dispatched with the red run's failed jobs (verifyInput), it skips the rest,
      // and says nothing of their failures (unjudged), so one that passed is never the workflow's green (verdicts).
      if (r.bisect) {
        r.judged = new Set((r.jobs = await ranOut(r, await allJobs(reader, cache, repo, r))).filter((j) => j.status === "completed" && !["skipped", "cancelled"].includes(j.conclusion)).map((j) => jobKey(j.name)));
        r.judgedFiles = branchFiles(r.head_branch);
      }
      if (green(r)) break;
      // A main run someone re-attempted goes back to pending in main's group and is usually replaced, losing its verdict: its
      // previous attempt's failed jobs still stand.
      if ((r.status !== "completed" || r.conclusion === "cancelled") && !(await firstTry(reader, cache, repo, r))) {
        const rerun = r.status === "completed" ? await allJobs(reader, cache, repo, r) : [];
        const prior = await allJobs(reader, cache, repo, r, { attempt: r.run_attempt - 1 });
        r.jobs = await ranOut(r, prior, [...prior, ...rerun]);
        // Re-running one job of a cancelled run leaves the run cancelled, whatever that job does (rerunFailed): what a job did
        // in the new attempt stands over what it did before. GitHub lists a job it didn't run again with its old start.
        if (r.status === "completed") {
          const now = new Map((await ranOut(r, rerun)).filter((j) => ["success", "failure"].includes(j.conclusion)).map((j) => [j.name, j]));
          const ranAgain = (j) => now.has(j.name) && now.get(j.name).started_at !== j.started_at;
          const before = r.jobs;
          // One that only the new attempt has (it needs the job that ran again) counts too.
          r.jobs = [...before.map((j) => (ranAgain(j) ? now.get(j.name) : j)), ...[...now.values()].filter((j) => !before.some((b) => b.name === j.name))];
          const failed = before.filter((j, i) => j.conclusion === "failure" && r.jobs[i].conclusion === "failure");
          r.failedAgain = failed.length > 0 && failed.every(ranAgain);
        }
        r.partial = r.jobs.some((j) => j.conclusion === "failure");
        // Still going, it may pass what the attempt before failed: those failures confirm nothing until it ends (analyse).
        r.rerunning = r.partial && r.status !== "completed";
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
      // One cancelled within minutes is read only where no newer run will judge what it failed: it is the newest, or a newer
      // one was cancelled too and none has a verdict (#1027). One GitHub skipped whole changes nothing here (newerPush).
      const over = sorted.slice(0, sorted.indexOf(r)).filter((x) => x.conclusion !== "skipped");
      const last = !over.length || (over.some((x) => x.status === "completed") && over.every((x) => !x.partial && (x.status !== "completed" || x.conclusion === "cancelled")));
      const quick = ms(r.updated_at) - ms(r.run_started_at ?? r.created_at) < 3 * 60000;
      if (r.conclusion !== "cancelled" || (!last && quick)) continue;
      r.jobs = await ranOut(r, await allJobs(reader, cache, repo, r));
      r.partial = r.jobs.some((j) => j.conclusion === "failure");
      if (quick && r.partial) brief.push(r);
      // Cancelled, yet its gate job passed and no job failed: the retry covered the cancelled job, so the run is green.
      r.recovered = !r.partial && gatePassed(r.jobs);
    }
    // Main already red before it: the older red stays the one judged, as the newest red run is the only one judged in full.
    const older = upToGreen(sorted).filter((r) => !brief.includes(r) && (r.partial || (r.status === "completed" && !r.bisect && !r.recovered && !NO_VERDICT.has(r.conclusion))));
    for (const r of brief) if (older.some((o) => sorted.indexOf(o) > sorted.indexOf(r))) Object.assign(r, { partial: undefined, jobs: undefined });
  }
  return runs;
}

// Per workflow, newest first (commit order with `order`, see newestFirst): its verdict is its newest completed run that has
// one. Returns [{ workflow, state: "green" | "red" | "none", reds: [newest red, the red before it, ...], green }].
export function verdicts(runs, order = null) {
  const out = [];
  for (const rs of groupBy(runs, wfKey).values()) {
    const sorted = [...rs].sort(newestFirst(order));
    const v = { workflow: sorted[0].name, state: "none", reds: [], green: null, passing: [] };
    for (const r of sorted) {
      if (r.partial) {
        v.reds.push(r);
        continue;
      }
      // A run with no verdict of its own, a newer push having cancelled it or some of its jobs still going, may have finished
      // jobs all the same: kept with how many reds are newer (`at`), it bounds a failure it passed (analyse).
      if (r.jobs && (r.status !== "completed" || r.conclusion === "cancelled") && !r.partial && !r.recovered && !r.bisect) v.passing.push({ run: r, at: v.reds.length });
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

/** What parseLog reads; a cached parse from another version is read again (2: a list judge's cases, #482; 3: skip TAP # TODO / # SKIP directives; 4: cancelled timeouts' logs). */
export const PARSE_VERSION = 4;

// One job's log lines -> { tests: [{ name, location, text }], errors: [line] }: node:test's TAP `not ok` blocks with their
// YAML (location, error), and, for jobs without them, the error lines near the end.
export async function parseLog(lines) {
  const tests = [];
  const tail = [];
  const python = pythonSpots();
  let cur = null;
  for await (const raw of lines) {
    const line = String(raw).replace(STAMP, "").replace(ANSI, "").replace(/\r$/, "");
    python.read(line);
    if (cur) {
      if (cur.indent === null && /^\s*---\s*$/.test(line)) {
        cur.indent = /^\s*/.exec(line)[0];
        continue;
      }
      if ((cur.indent !== null && line === `${cur.indent}...`) || /^\s*(not )?ok \d+ - /.test(line) || /^\s*# Subtest: /.test(line)) {
        if (!cur.skip) tests.push(cur);
        cur = null;
      } else {
        if (!cur.skip) {
          const loc = /^\s*location: '(.+?)'\s*$/.exec(line);
          if (loc) cur.location = loc[1];
          else if (cur.lines < BLOCK_LINES) {
            cur.text += line.slice(0, 1000) + "\n";
            cur.lines++;
          }
        }
        continue;
      }
    }
    const nok = /^\s*not ok \d+ - (.+?)(\s+#(?:\s|TODO\b|SKIP\b).*)?$/i.exec(line);
    if (nok) {
      const skip = /^\s+#\s*(?:TODO|SKIP)(?:\s|$)/i.test(nok[2] ?? "");
      cur = { name: nok[1].trim(), location: null, text: "", lines: 0, indent: null, skip };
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
    if (/##\[error\]|\berror\b|\bfail(ed|ure)?\b|✖|✘|AssertionError/i.test(line)) {
      tail.push(line.slice(0, 1000));
      if (tail.length > 200) tail.shift();
    }
  }
  if (cur && !cur.skip) tests.push(cur);
  // A subtest's failure fails its parent too: keep the innermost (the parent has the same location or none).
  const spots = python.spots();
  return { tests: tests.map(({ name, location, text }) => ({ name, location, text })), errors: tail, ...(spots.length ? { spots } : {}) };
}

// Where Python's unittest says each failed test failed, as "<path>:<line>": the frames of the traceback under its heading. Any
// other traceback in the log may be one the code handled. In the file with the test's own frame only that frame counts, since a
// helper it called there says less. None when a test it lists has no frame: that one could be anywhere. Only the last step
// that failed counts, since one before it may be allowed to fail.
function pythonSpots() {
  let found = [], failed = [];
  let cur = null, ruled = false;
  return {
    read(line) {
      if (line.startsWith("##[group]Run ")) found = [];
      else if (line.startsWith("##[error]Process completed with exit code")) failed = found;
      const head = ruled ? /^(?:FAIL|ERROR|UNEXPECTED SUCCESS): (\S+)/.exec(line) : null;
      ruled = /^={10,}$/.test(line);
      if (head) found.push((cur = { test: head[1], frames: [] }));
      else if (ruled || /^Ran \d+ tests? in /.test(line)) cur = null;
      const at = cur && /^\s+File "(.+?)", line (\d+), in (.+)$/.exec(line);
      if (at) cur.frames.push({ path: at[1], line: at[2], own: at[3] === cur.test });
    },
    spots() {
      if (failed.some((f) => !f.frames.length)) return [];
      return [...new Set(failed.flatMap(({ frames }) => {
        const its = new Set(frames.filter((x) => x.own).map((x) => x.path));
        return frames.filter((x) => x.own || !its.has(x.path)).map((x) => `${x.path}:${x.line}`);
      }))];
    },
  };
}

// --- Failures, from a job's annotations, before its log -----------------------------------------------------------------

// The runner's own failure line for a step that exited non-zero, which names no test.
const STEP_EXIT = /^Process completed with exit code \d+\.?$/;
// A list judge's line (parseLog's), anywhere in a log line, and as its annotation's first line has it.
const LISTED_LINE = /(?:^|##\[error\])(\w+) failed (\S+?\.(?:test|spec)\.[cm]?[jt]sx?)(?::(.+?))?, which \S+ doesn't list: ?(.*)$/;
const LISTED_NOTE = /^(\w+) failed (\S+?\.(?:test|spec)\.[cm]?[jt]sx?)(?::(.+?))?, which \S+ doesn't list: ?(.*)$/;
// The runner cuts an annotation's message at 4,096 characters; a message that long may have lost its end.
const NOTE_MAX = 4096;
/**
 * A failed job's failing tests from its own annotations, in the order it wrote them, which the job's GraphQL read already
 * carries, so its log isn't read: a log read was most of auto-revert's REST (55 of a tick's 88 on 2026-12-06, a red of 277
 * failures). Only when they explain the whole failure, since a red the notes miss is worse than a log read:
 * - one failed step (`steps`) and one runner exit line: a second failed step (a typecheck before `node --test`) can fail
 *   with nothing annotated;
 * - fewer than 10 failure annotations, the exit line counted: GitHub keeps at most 10 error annotations a step, the exit
 *   line among them, and 50 annotations a job;
 * - every other failure annotation names a test: a list judge's line, as parseLog reads it from the log, or one titled
 *   `not ok`, whose path is the test's file and whose message is the test's name, then the lines TAP prints under its
 *   `not ok` (`error:`, `stack:`, …, without `location:`), uncut. Any other (a timeout's note, a judge's other lines, a
 *   path GitHub gave as `.github`) leaves the job to its log.
 * Null, so the log is read, otherwise.
 */
export function parseNotes(notes, steps) {
  if (!Array.isArray(notes) || !Array.isArray(steps) || notes.length >= 50) return null;
  if (steps.filter((x) => x.conclusion === "failure").length !== 1) return null;
  const clean = (x) => String(x.message ?? "").replace(ANSI, "");
  const failures = notes.filter((x) => x.annotation_level === "failure");
  const exits = failures.filter((x) => STEP_EXIT.test(clean(x).trim()));
  if (exits.length !== 1 || failures.length >= 10) return null;
  const tests = [];
  for (const x of failures) {
    if (x === exits[0]) continue;
    const message = clean(x);
    if (message.length >= NOTE_MAX) return null;
    const [first = "", ...rest] = message.split(/\r?\n/);
    const listed = LISTED_NOTE.exec(first);
    const path = String(x.path ?? "");
    if (listed) tests.push({ name: (listed[3] ?? listed[2]).trim(), location: listed[2], text: `${listed[1]}: ${listed[4]}`.slice(0, 1000) });
    else if (String(x.title ?? "").trim() === "not ok" && path && path !== ".github" && first.trim())
      tests.push({ name: first.trim(), location: path, text: rest.slice(0, BLOCK_LINES).map((l) => `${l.slice(0, 1000)}\n`).join("") });
    else return null;
  }
  return tests.length ? { tests, errors: [] } : null;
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

// The expression of job `b`'s own `if:`, on one line or several, or null when it has none or one that can't be read.
function jobIf(b) {
  const at = b.lines.findIndex((l) => l.startsWith(`${" ".repeat(b.keyIndent)}if:`));
  if (at < 0) return null;
  const rest = b.lines.slice(at + 1);
  const end = rest.findIndex((l) => l.trim() && /^ */.exec(l)[0].length <= b.keyIndent);
  const more = (end < 0 ? rest : rest.slice(0, end)).map((l) => l.trim());
  const first = b.lines[at].slice(b.keyIndent + 3).trim();
  const folded = /^[|>][-+\d]*(?:\s+#.*)?$/.test(first);
  let text = folded ? more.join(" ") : [first, ...more].map((l) => l.replace(/(?:^|\s)#.*$/, "")).join(" ");
  text = text.trim();
  const quoted = folded ? null : /^(["'])(.*)\1$/.exec(text);
  if (quoted && (quoted[1] === '"' || !/(?:^|[^'])'(?:[^']|$)/.test(quoted[2]))) text = quoted[1] === '"' ? quoted[2] : quoted[2].replaceAll("''", "'");
  const wrapped = /^\$\{\{(.*)\}\}$/.exec(text);
  text = wrapped ? wrapped[1] : text;
  return text.includes("${{") || text.includes("}}") ? null : text.trim();
}

const EXPR = /\s*(?:('(?:[^']|'')*')|(&&|\|\||[=!<>]=|[!<>(),])|(-?\d+(?:\.\d+)?)(?![\w.])|([A-Za-z_][\w-]*(?:\.(?:\*|[\w-]+)|\[[^\]]*\])*))/y;
// GitHub compares two strings without case, and any other two kinds as numbers.
const alike = (x, y) => (typeof x === "string" && typeof y === "string" ? x.toLowerCase() === y.toLowerCase() : Number(x) === Number(y));
// An `if:` expression as `run`, a function of what its needs came to and `value(name)`, which answers anything else it names, and
// `can(name)`, every value to try for such a name. Null when it isn't one this reads.
function readIf(text) {
  const tokens = [];
  EXPR.lastIndex = 0;
  for (let end = 0; text.slice(end).trim(); end = EXPR.lastIndex) {
    const m = EXPR.exec(text);
    if (!m) return null;
    tokens.push(m[1] ? { text: m[1].slice(1, -1).replaceAll("''", "'") } : m[2] ? { op: m[2] } : m[3] ? { number: Number(m[3]) } : { name: m[4] });
  }
  let i = 0;
  const is = (op) => tokens[i]?.op === op && Boolean(++i);
  const fail = () => { throw new SyntaxError("an expression this doesn't read"); };
  const either = () => {
    let x = both();
    while (is("||")) { const l = x, r = both(); x = { run: (w) => l.run(w) || r.run(w) }; }
    return x;
  };
  const both = () => {
    let x = compared();
    while (is("&&")) { const l = x, r = compared(); x = { run: (w) => l.run(w) && r.run(w) }; }
    return x;
  };
  const compared = () => {
    const l = not();
    const op = ["==", "!=", "<", ">", "<=", ">="].find(is);
    if (!op) return l;
    const r = not();
    // A list of results is known here only by what one of them is.
    if (l.all || r.all) fail();
    if (!["==", "!="].includes(op)) return { run: (w) => w.value(`${l.said} ${op} ${r.said}`) };
    return { run: (w) => alike(l.run(w), r.run(w)) === (op === "==") };
  };
  const not = () => {
    if (is("!")) { const x = not(); return { run: (w) => !x.run(w), said: `!${x.said}` }; }
    if (is("(")) { const x = either(); if (!is(")")) fail(); return { run: x.run, said: x.said, all: x.all }; }
    const t = tokens[i++];
    if (!t || t.op) fail();
    if (t.text !== undefined) return { run: () => t.text, text: t.text, said: `'${t.text}'` };
    if (t.number !== undefined) return { run: () => t.number, said: `${t.number}` };
    if (["true", "false", "null"].includes(t.name)) return { run: () => JSON.parse(t.name), said: t.name };
    if (!is("(")) {
      const all = /^needs\.\*\.result$/i.test(t.name);
      if (all || /^needs(?:\.[\w-]+|\['[^']*'\])\.result$/i.test(t.name)) return { run: (w) => (all ? [w.result] : w.result), said: t.name, all };
      return { run: (w) => w.value(t.name), said: t.name };
    }
    const from = i;
    const args = [];
    if (!is(")")) {
      do args.push(either()); while (is(","));
      if (!is(")")) fail();
    }
    const said = `${t.name}(${tokens.slice(from, i).map((x) => x.op ?? x.name ?? x.number ?? `'${x.text}'`).join(" ")}`;
    const name = t.name.toLowerCase();
    if (["always", "success", "failure", "cancelled"].includes(name)) return { run: (w) => name === "always" || name === ({ success: "success", failure: "failure", cancelled: "cancelled" })[w.result], said };
    if (["join", "tojson"].includes(name) && args[0]?.all) return { run: (w) => w.result, said, all: true, joined: true };
    if (name === "contains" && args[0]?.joined && !/^[a-z]*$/i.test(args[1]?.text ?? "")) fail();
    if (name === "contains" && args[0]?.all && args[1]?.text !== undefined) return { run: (w) => (args[0].joined ? w.result.includes(args[1].text.toLowerCase()) : alike(w.result, args[1].text)), said };
    return { run: (w) => w.value(said), said };
  };
  try {
    const x = either();
    if (i < tokens.length) return null;
    // GitHub puts success() before a condition that asks for no status itself.
    const asks = tokens.some((t, n) => /^(?:always|success|failure|cancelled)$/i.test(t.name ?? "") && tokens[n + 1]?.op === "(");
    // Each text and number in the condition, wherever it stands, what a needed job comes to when it passes, or something else.
    const any = [...new Set([true, false, "true", "false", "", "success", "something else", ...tokens.flatMap((t) => t.text ?? t.number ?? [])])];
    // An output of a needed job that is only ever compared with 'true' or 'false' is one of those two.
    const flagAt = (n) => [1, -1].some((d) => ["==", "!="].includes(tokens[n + d]?.op) && ["true", "false"].includes(tokens[n + 2 * d]?.text));
    const isFlag = (name) => /^needs\.[\w-]+\.outputs\.[\w-]+$/i.test(name) && tokens.every((t, n) => t.name !== name || flagAt(n));
    return { run: (w) => Boolean((asks || w.result === "success") && x.run(w)), can: (name) => (isFlag(name) ? ["true", "false"] : any) };
  } catch (error) {
    if (error instanceof SyntaxError) return null;
    throw error;
  }
}

// Whether a top-level run job is a closing job: its own `if:` skips it once everything it needs passed, and lets it run when
// something didn't, so a green run that skipped it has passed it. Every value its other conditions can take is tried, so a job
// a changed path or an event can start in a run where all passed isn't one: its skip proves nothing.
const IF_WORLDS = 4096;
export function skipsOncePassed(yml, name) {
  const own = name.includes(" / ") ? null : jobOf(jobBlocks(yml), name);
  const text = own && jobIf(own);
  const cond = text ? readIf(text) : null;
  if (!cond) return false;
  // Whether the job runs in some world with this result, or null when there are too many to try.
  const canRun = (result) => {
    const can = new Map();
    for (let n = 0, total = 1; n < total; n += 1) {
      const world = new Map();
      let rest = n;
      for (const [name, xs] of can) {
        world.set(name, xs[rest % xs.length]);
        rest = Math.floor(rest / xs.length);
      }
      const before = can.size;
      const ran = cond.run({ result, value: (name) => { if (!can.has(name)) can.set(name, cond.can(name)); return world.get(name) ?? false; } });
      if (can.size === before) {
        if (ran) return true;
        continue;
      }
      // A name first met in this world starts the count again with its values.
      total = [...can.values()].reduce((x, xs) => x * xs.length, 1);
      if (total > IF_WORLDS) return null;
      n = -1;
    }
    return false;
  };
  return canRun("success") === false && ["failure", "cancelled"].some((x) => canRun(x));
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

// Each is how an annotation itself begins (readNotes): a failed test's may quote either further on.
const STOPPED = /^Not run: this main run had already failed/;
export const OUT_OF_TIME = /^The job\b.* has exceeded the maximum execution time/;
const hitLimit = (j, notes) => j.conclusion === "cancelled" && Boolean(notes.outOfTime);
const asFailed = (j) => ({ ...j, conclusion: "failure", timedOut: true, steps: j.steps?.map((s) => (s.conclusion === "cancelled" ? { ...s, conclusion: "failure" } : s)) });
// GitHub ends a run `cancelled` when the only jobs that didn't pass ran out of time (ouro-md run 52528244087). A verify or
// cause run that hangs as main did has its verdict: it's returned as a failed run with those jobs failed, and any other run
// as it is. Read as one somebody stopped, a real hang was never confirmed, and its verify run was dispatched on every tick.
async function timedOutRun(a, repo, run, cache) {
  if (run.status !== "completed" || run.conclusion !== "cancelled") return run;
  const jobs = await hungAsFailed(a, cache, repo, await allJobs(a, cache, repo, run));
  return jobs.some((j) => j.timedOut) ? { ...run, conclusion: "failure", jobs } : run;
}
// `jobs` with each one that ran out of time, and that `counts` accepts, as a failed job (asFailed).
async function hungAsFailed(a, cache, repo, jobs, counts = () => true) {
  const out = [];
  for (const j of jobs) {
    // A job cancelled while it waited has no cancelled step, so its annotations aren't read.
    const ran = j.conclusion === "cancelled" && j.steps?.some((s) => s.conclusion === "cancelled");
    const notes = ran ? await readNotes(a, repo, j, cache) : null;
    out.push(notes && hitLimit(j, notes) && (await counts(j, notes)) ? asFailed(j) : j);
  }
  return out;
}
// A repository file's text at a commit, or null where it has none: read once a tick (per API object `a`), as a hung job's
// every shard asks for the same workflow.
const tickFiles = new WeakMap();
function fileAt(a, repo, sha, path) {
  const files = tickFiles.get(a) ?? tickFiles.set(a, new Map()).get(a);
  const at = `/repos/${repo}/contents/${path}?ref=${sha}`;
  if (!files.has(at)) {
    const text = a.get(at).then(
      (f) => (typeof f?.content === "string" ? Buffer.from(f.content, "base64").toString("utf8") : null),
      (e) => {
        if (/HTTP 404/.test(e.message)) return null;
        files.delete(at);
        throw e;
      },
    );
    files.set(at, text);
  }
  return files.get(at);
}
// The same for a main run's jobs (#1077), except where a gate job passed (in `gates`): an in-run retry covered the hang. Only
// a hang that is a failure of the code's (runFailures) counts. A report-only job's, or one in a checkout, would make its run
// red with nothing to judge: that hid the real failure of a run cancelled within minutes, and lost the jobs its own run
// passed, so a pull request from before them was blamed. The answer is kept with the job's notes.
async function uncoveredHangs(a, cache, repo, run, jobs, gates = jobs) {
  if (gatePassed(gates)) return jobs;
  return hungAsFailed(a, cache, repo, jobs, async (j, notes) => {
    if (notes.hangCounts !== undefined) return notes.hangCounts;
    // A workflow that couldn't be read may say the job is report-only: the hang waits for a tick that can tell.
    let whole = true;
    const read = async (path) => {
      try {
        return await fileAt(a, repo, run.head_sha, path);
      } catch (e) {
        if (isRateLimit(e)) throw e;
        whole = false;
        return null;
      }
    };
    const { failures } = await runFailures(repo, { ...run, jobs: [asFailed(j)] }, { a, files: new Set(), cache, read });
    if (!whole) return false;
    if (!failures?.some((f) => f.unread)) notes.hangCounts = Boolean(failures);
    return Boolean(failures);
  });
}

export async function runFailures(repo, run, { a, files, cache = null, read = null }) {
  const jobs = run.jobs ?? (await allJobs(a, cache, repo, run));
  const red = jobs.filter((j) => ["failure", "timed_out", "cancelled", "startup_failure"].includes(j.conclusion));
  const yml = red.length && read && run.path ? await read(run.path.split("@")[0]) : null;
  const soft = yml ? softJobs(yml) : new Set();
  const failed = red.filter((j) => !softJob(j.name, soft));
  if (red.length && !failed.length) return { infra: `only report-only jobs failed (${red.map((j) => j.name).join(", ")})` };
  const out = [];
  const infra = [];
  // The failed jobs that ran, by name and failing step.
  const stopped = [];
  const unread = [];
  // Jobs that failed with a failure of the code's, and gates over needs (gateStep) left until those are known.
  const coded = new Set();
  const gates = [];
  for (const original of failed) {
    const notes = await readNotes(a, repo, original, cache);
    if (notes.stopped) {
      infra.push(`job "${original.name}" not run: this main run had already failed`);
      continue;
    }
    const broke = (original.steps ?? []).find((s) => s.conclusion === "failure")?.name;
    stopped.push({ job: jobKey(original.name), step: broke, ...(yml && skipsOncePassed(yml, original.name) ? { gate: true } : {}) });
    // GitHub calls a job that exceeded its time limit cancelled too. Only its annotation distinguishes it from a
    // person's or concurrency's cancellation; keep its cancelled step as the failure, without changing the API job.
    const timedOut = Boolean(original.timedOut) || hitLimit(original, notes);
    const j = timedOut ? asFailed(original) : original;
    // A job's parsed log as an older parseLog read it is read again: #482's list-judge cases weren't in the cache's older
    // entries, so a WebKit burst red before it looked as if it hadn't failed those cases, and the range started at the wrong run.
    // One kept before #644 from a log that couldn't be read is read again too.
    let parsed = cache?.jobs?.[j.id]?.v === PARSE_VERSION && !cache.jobs[j.id].unreadableLog ? cache.jobs[j.id] : undefined;
    if (!parsed) {
      parsed = { tests: [], errors: [] };
      // GraphQL gives a job's annotations newest first: reversed, they are in the order the job wrote them, as its log is.
      const named = j.conclusion === "failure" && Array.isArray(j.annotations) ? parseNotes([...j.annotations].reverse(), j.steps) : null;
      if (named) parsed = named;
      else if (!neverStarted(j) && j.conclusion === "failure") {
        try {
          parsed = await parseLog(a.lines(`/repos/${repo}/actions/jobs/${j.id}/logs`));
        } catch (e) {
          // A refusal for the quota says nothing of the job, and a completed job's parse is kept: it ends the tick instead.
          if (isRateLimit(e)) throw e;
          parsed = { tests: [], errors: [], unreadableLog: true };
        }
      }
      // A log that couldn't be read (a 503) is no parse: kept, every later tick took it as the job's final answer (#644).
      if (cache && j.status === "completed" && !parsed.unreadableLog) (cache.jobs ??= {})[j.id] = { ...parsed, v: PARSE_VERSION };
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
      // One that then ran out of time failed at that as well: the hang may come back where the test passes.
      if (!timedOut) continue;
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
      gates.push({ j, parsed, needs, jobName, step, block, own, notes, timedOut });
      continue;
    }
    if (await jobOnly({ j, parsed, jobName, step, block, own, notes, timedOut })) coded.add(j.name);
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
  if (!out.length) return { infra: infra[0] ?? (failed.length ? "no failure of the code's" : "no failed job"), stopped };
  // `dropped`: failed jobs it couldn't judge as the code's (infra, a log it couldn't read) beside the failures it found.
  return { failures: dedupe(out), ...(infra.length || unread.length ? { dropped: [...infra, ...unread] } : {}) };

  // A failed job with no failing test of its own: infra (false), or its failing step's failure, kept in `out` (true).
  async function jobOnly({ j, parsed, jobName, step, block, own, notes, timedOut }) {
    // A timeout cancels its step too; that generic cancellation is not runner loss when GitHub says it hit the limit.
    const text = (s) => timedOut ? s.replace(/the operation was canceled/gi, "") : s;
    const verdict = classifyFailure({ conclusion: "failure" }, [{ ...notes, notes: text(notes.notes ?? ""), name: j.name, conclusion: j.conclusion, runner_id: j.runner_id, steps: j.steps ?? [], log: text(parsed.errors.join("\n")) }]);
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
    // Where in those files it says it failed ("<path>:<line>"), and then the files it names itself, without what its step runs.
    // Swift Testing gives a file's name without its folder: every file of that name is meant. Neither that nor a Python
    // traceback clears what the step runs: a test another file inherits fails at a line of the file that declares it.
    // When another line names a Swift file that isn't found here, as a crash does by its module, the bare names may not be the
    // failure. A known issue isn't one.
    const said = [...parsed.errors.filter((l) => !/ recorded a known issue /.test(l)).join("\n").matchAll(/([^\s:]+\.\w+):(\d+)/g)].map((m) => [m[1], m[2]]);
    const lost = said.some(([p]) => /\/.*\.swift$/.test(p) && !mentions(p, files).length);
    const meant = (p) => (/^[\w+-]+\.(?:swift|py)$/.test(p) && !files.has(p) ? (lost ? [] : [...files]).filter((x) => x.endsWith(`/${p}`)) : mentions(p, files));
    const spots = [...new Set([...said, ...(parsed.spots ?? []).map((x) => /^(.*):(\d+)$/.exec(x).slice(1))].flatMap(([p, n]) => meant(p).map((x) => `${x}:${n}`)))];
    out.push({ key: `job ${jobName} :: ${step}`, test: null, file: null, roots: [...new Set([...mentions(parsed.errors.join("\n"), files), ...annotated, ...runs])], ...(spots.length ? { spots } : {}), ...(said.some(([p]) => mentions(p, files).length) ? { names: [...new Set([...mentions(parsed.errors.join("\n"), files), ...annotated, ...spots.map((x) => x.replace(/:\d+$/, ""))])] } : {}), setup, job: jobName, step, ...(yml && skipsOncePassed(yml, j.name) ? { gate: true } : {}), ...(parsed.unreadableLog ? { unread: true } : {}) });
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
      // One that doesn't say where it failed can have failed in anything its step runs.
      had.spots = had.spots && f.spots ? [...new Set([...had.spots, ...f.spots])] : undefined;
      if (had.names) had.names = f.names ? [...new Set([...had.names, ...f.names])] : null;
      if (f.setup) had.setup = [...new Set([...(had.setup ?? []), ...f.setup])];
    }
  }
  return [...m.values()];
}

// Annotations need Checks read, which a fine-grained write token lacks: unreadable means "can't tell", never "code".
// `paths`: the files its failure-level annotations point at, as the job reported them (a test runner's file and line).
// A kept read from before `paths`, or before `stopped` and `outOfTime`, is read again.
async function readNotes(a, repo, j, cache = null) {
  const id = j.id;
  const kept = cache?.notes?.[id];
  if (kept && Array.isArray(kept.paths) && "outOfTime" in kept) return kept;
  try {
    // A job read with GraphQL carries its annotations (queryJobs).
    const notes = j.annotations ?? (await a.get(`/repos/${repo}/check-runs/${id}/annotations?per_page=100`));
    if (!Array.isArray(notes)) return { unreadable: true };
    const n = notes.find((x) => String(x.title ?? "").trim().toLowerCase() === "infra");
    const paths = [...new Set(notes.filter((x) => x.annotation_level === "failure" && x.path).map((x) => String(x.path)))];
    const read = { infra: n ? n.message || "infra" : undefined, notes: notes.map((x) => x.message ?? "").join("\n"), paths, stopped: notes.some((x) => STOPPED.test(x.message ?? "")), outOfTime: notes.some((x) => OUT_OF_TIME.test(x.message ?? "")) };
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
  // path anywhere in its code, its name in quotes, or, for a file that isn't a module, its name anywhere in its code.
  // Import specifiers are left out: a type-only import still doesn't count. So are comments: a comment names a file, it
  // doesn't read it (#12227 was reported for a Tandem window test through docs/first-run.md and scripts/screenshots.ts,
  // which helpers named only in comments, 2026-12-05).
  if (isTestFile(path)) for (const f of textNamed(code.replace(/(?:^|[;\n}])\s*(?:import|export)\s+[^;'"`]*?\bfrom\s*["'][^"']+["']/g, "\n"), files)) out.add(f);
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
// `exercises` (a repository's config): [{ tests, dirs }], a root whose path matches the `tests` pattern runs the code under
// `dirs` without importing it (a window test drives the built window), so a file there is reached too, but last: past
// everything it imports (`dist.exercised`, directory -> maxDepth + 1), as anything there could be what it saw.
export async function distances(roots, { read, files, exercises = [], maxDepth = 12, maxFiles = 6000 }) {
  const dist = new Map(roots.map((r) => [r, 0]));
  dist.dirs = new Map();
  dist.exercised = new Map();
  for (const { tests, dirs } of exercises) if (roots.some((r) => new RegExp(tests).test(r))) for (const d of dirs) dist.exercised.set(d.replace(/\/$/, ""), maxDepth + 1);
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
      const ran = [...(dist.exercised?.keys() ?? [])].find((dir) => f.startsWith(`${dir}/`));
      if (ran && (d === undefined || dist.exercised.get(ran) < d)) {
        d = dist.exercised.get(ran);
        how = `changed ${f}, in ${ran}/, which the failing test runs`;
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

// The files that pin what a project builds with, and the code each one governs. A bump there changes every test in its
// project, though no import names it: housesitter's app/project.yml moved Ouro UI for Apple to 1.21.0, a test in
// app/UITests failed, and the bump counted as reaching nothing (#770).
const PINS = [
  [/^(package(-lock)?\.json|npm-shrinkwrap\.json|pnpm-lock\.yaml|yarn\.lock|bun\.lockb?)$/, /\.(?:[cm]?[jt]sx?)$/],
  [/^(project\.yml|Package\.swift|Package\.resolved|Podfile\.lock)$/, /\.(?:swift|mm?|h)$/],
  [/^(go\.mod|go\.sum)$/, /\.go$/],
  [/^Cargo\.(toml|lock)$/, /\.rs$/],
  [/^(requirements[^/]*\.txt|pyproject\.toml|uv\.lock|poetry\.lock)$/, /\.py$/],
];
const projectOf = (pin) => posix.dirname(pin.replace(/[^/]+\.(xcodeproj|xcworkspace)\/.*$/, "x"));
// Whether `pin` governs `file`: the same language, in or under the pin's folder, with no nearer pin file of its name.
function governs(pin, file, files) {
  const name = posix.basename(pin);
  const code = PINS.find(([p]) => p.test(name))?.[1];
  const project = projectOf(pin);
  if (!code?.test(file) || !(project === "." || file.startsWith(`${project}/`))) return false;
  for (let dir = posix.dirname(file); dir !== project && dir !== "."; dir = posix.dirname(dir)) if (files.has(`${dir}/${name}`)) return false;
  return true;
}
// The pull request in the range that changed a pin governing a file the failure is in or names, or null. The newest of
// several, with all of them as its ties.
export function pinned(commits, roots, files) {
  const at = new Map();
  for (const c of commits.filter((x) => x.pr && !at.has(x.pr))) {
    const file = c.files.find((p) => roots.some((f) => governs(p, f, files)));
    if (file) at.set(c.pr, { pr: c.pr, sha: c.sha, parent: c.parent, subject: c.subject, distance: 1, file, how: `changed ${file}, which pins what the failing test's project builds with` });
  }
  const ties = [...at.values()];
  return ties.length ? { ...ties[0], ties } : null;
}

// A change to code that touches only its comments and blank lines runs nothing new: #12227 was reported for two Tandem
// failures through test/helpers/state-explorer.ts, where it had reworded one comment (2026-12-05). `diff`: its -/+ lines.
// Its code lines are compared in order, so moving a statement is a change.
export function commentOnly(diff) {
  const norm = (l) => l.slice(1).replace(/\/\*.*?\*\//g, "").replace(/(^|[^:"'`\\])\/\/.*$/, "$1").trim();
  const code = (sign) => String(diff).split("\n").filter((l) => l.startsWith(sign)).map(norm).filter((l) => l && !/^(?:\/\*|\*)/.test(l));
  const [gone, came] = [code("-"), code("+")];
  return gone.length === came.length && gone.every((l, i) => l === came[i]);
}

// The blame `find(commits)` gives, with a pull request's change to a code file set aside when it touched only comments
// there: the blame, or any pull request tied with it, through such a change is found again without it, so a tied pull
// request that also changed real code at that distance stays tied (#581's review).
export async function codeBlame(commits, find, src) {
  const mere = new Map();
  const isMere = (sha, file) => {
    if (!src?.diff || !CODE.test(file ?? "")) return false;
    const k = `${sha}:${file}`;
    if (!mere.has(k)) mere.set(k, src.diff(sha, file).then((d) => d != null && commentOnly(d)));
    return mere.get(k);
  };
  let cs = commits;
  for (;;) {
    const b = find(cs);
    if (!b) return b;
    const drop = [];
    for (const t of [b, ...(b.ties ?? [])]) if (t.file && (await isMere(t.sha, t.file))) drop.push(t);
    if (!drop.length) return b;
    cs = cs.map((c) => (drop.some((t) => t.sha === c.sha) ? { ...c, files: c.files.filter((f) => !drop.some((t) => t.sha === c.sha && t.file === f)) } : c));
  }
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

const PASSING_RUNS = 3;
// Each failure of the newest red run, traced back through the older completed runs to where it began, and attributed.
// reds: the workflow's red runs, newest first; green: the run before them (or null).
export async function analyse(repo, v, { a, src, cache = null, maxWalk = 8, asOf = null, cfg = {}, history = null, now = Date.now() }) {
  const files = await src.files(v.reds[0].head_sha);
  const chain = [];
  await prefetchJobs(a, cache, [...v.reds.slice(0, maxWalk), ...(v.green ? [v.green] : [])].filter((r) => !r.jobs));
  // A passed bisect run among the reds (verdicts) failed nothing it ran.
  const failuresOf = async (run) => {
    const r = await runFailures(repo, run, { a, files, cache, read: (p) => src.read(run.head_sha, p) });
    return run.judged && run.conclusion === "success" && !r.failures ? { failures: [] } : r;
  };
  // A run bounds a failure it doesn't fail only where it ran it (ranThere): one that omitted it says nothing there.
  let all = [];
  const ran = (run, f) => ranThere(repo, run, f, { a, cache, also: all });
  for (const run of v.reds.slice(0, maxWalk)) {
    const r = await failuresOf(run);
    chain.push({ run, ...r });
    if (chain.length === 1 && r.infra) continue;
    const withF = chain.filter((c) => c.failures);
    if (!withF.length) continue;
    all = heads(withF).map(({ f }) => f);
    let open = false;
    for (const f of all) {
      open = true;
      for (const c of withF) {
        if (!unjudged(c.run, f) && !c.failures.some((g) => g.key === f.key) && (await ran(c.run, f))) {
          open = false;
          break;
        }
      }
      if (open) break;
    }
    if (!open) break;
  }
  const reds = chain.filter((c) => c.failures);
  if (!reds.length) return { infra: chain[0]?.infra ?? "no failure", stopped: chain[0]?.stopped ?? [], newest: v.reds[0] };
  const newest = reds[0];
  const vi = verifyScope(cfg, newest.run, heads(reds).map(({ f }) => f));
  const check = await verification(repo, newest.run, { a, files, cache, src, asOf, cfg, vi, history, now });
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
  all = heads(reds).map(({ f }) => f);
  const passedInVerify = async (chk, f) => {
    for (const vr of chk.done ?? []) if (await ranThere(repo, vr, f, { a, cache, also: all, same: chk.same })) return true;
    return false;
  };
  // The newest run with no verdict of its own (verdicts' `passing`) between the reds at `p` and `q` that passed `f` all the
  // same, or null (#466: a commit's Windows shards had all passed in a run a newer push cancelled, and its pull request, taken
  // into the range from the last green run, was blamed). Every job of each name it fails in must have passed there: one platform's
  // pass says nothing of the other, nor one shard's of a shard that was cancelled. PASSING_RUNS of them are read at most for a
  // failure: a red main with many cancelled runs would otherwise read every shard's log of each for a new test.
  const passedBetween = async (f, p, q, looked) => {
    const names = f.jobs ?? [f.job];
    const whole = (js) => js.some((j) => j.conclusion === "success") && js.every((j) => ["success", "skipped"].includes(j.conclusion));
    next: for (const { run } of (v.passing ?? []).filter((x) => x.at > p && x.at <= q)) {
      if (!names.every((n) => whole(run.jobs.filter((j) => jobKey(j.name) === n)))) continue;
      if (!looked.has(run.id) && looked.size >= PASSING_RUNS) break;
      looked.add(run.id);
      for (const n of names) if (!(await ran(run, { ...f, job: n, jobs: [n] }))) continue next;
      return run;
    }
    return null;
  };
  const place = (run) => (run === v.green ? v.reds.length : v.reds.indexOf(run));
  const results = [];
  for (const { f, from } of heads(reds)) {
    const older = [...reds.slice(reds.indexOf(from) + 1), ...(green && !unwalked.length ? [green] : [])];
    let first = from;
    let base = null;
    let runs = 1;
    let open = true;
    // The runs it failed in, which an open fix may link (fixForRuns).
    const failedIn = [from.run.id];
    const looked = new Set();
    for (const c of older) {
      if (unjudged(c.run, f)) continue;
      const passed = await passedBetween(f, place(first.run), place(c.run), looked);
      if (passed) {
        base = passed;
        open = false;
        break;
      }
      if (c.failures.some((g) => g.key === f.key)) {
        first = c;
        runs++;
        failedIn.push(c.run.id);
      } else if (await ran(c.run, f)) {
        base = c.run;
        open = false;
        break;
      }
    }
    // Open through the walk, with red runs older than it and a green run that doesn't fail it: bisected. A run with no
    // verdict of its own (infra), or one that never ran it, is left out; the failure began just after the oldest run found
    // failing it. With no older red that ran it and passed, the green bounds it only if it ran it too.
    if (open && unwalked.length && green && !green.failures.some((g) => g.key === f.key)) {
      const among = [...unwalked];
      let lo = -1;
      let hi = among.length;
      while (hi - lo > 1) {
        const mid = (lo + hi) >> 1;
        let at = unjudged(among[mid], f) ? null : await atRun(among[mid]);
        if (at && !at.some((g) => g.key === f.key) && !(await ran(among[mid], f))) at = null;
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
      base = hi < among.length ? among[hi] : (await ran(green.run, f)) ? green.run : null;
    }
    if (open) base = (await passedBetween(f, place(first.run), base ? place(base) : v.reds.length, looked)) ?? base;
    // A failure only in jobs a verify run of some jobs never runs (verifyInput's `unrun`) is out of judgement: neither
    // confirmed, verified nor a flake, and no culprit is judged by it (culprits); the failures beside it decide.
    const unrun = Boolean(vi) && !vi.full && unrunOnly(vi, f);
    // A verify run that never ran this failure's job (verifyInput) says nothing of it; one that finished counts while
    // another at the commit is still going.
    const again = !unrun && (check.reproduced ? check.reproduced(f) : check.state === "done" && check.keys.has(f.key));
    // Two red runs in a row confirm it, but not while the newer is being run again: its new attempt may pass there. #442: a
    // change was reverted on two reds in a row while the second's re-run was going, which then passed at the same commit.
    // Three in a row are confirmed by the two older ones.
    const rerunning = !again && runs === 2 && from.run.rerunning ? from.run : null;
    const confirmed = !unrun && ((runs >= 2 && !rerunning) || again);
    // A verify run that passed it counts only where it ran this case and its log proves it passed (ranThere), as a run that
    // bounds a range must (#636's review): one that ran its job and omitted or skipped the case says nothing of it.
    const verified = !unrun && (again || ((check.covers ? check.covers(f) : check.state === "done") && (await passedInVerify(check, f))));
    const flake = !confirmed && verified;
    if (again && check.run) failedIn.push(check.run.id);
    const r = { failure: f, first: first.run, base, runs, confirmed, flake, passedVerify: verified && !again, verify: check.run ?? null, failedIn, failedAt: from.run.head_sha, ...(rerunning ? { rerunning } : {}), ...(unrun ? { outside: true } : {}) };
    if (!base) {
      results.push({ ...r, blame: null, why: "where it began is beyond the runs read" });
      continue;
    }
    // A pull request already reverted after the failure began (its revert landed and the failure stayed) is not the culprit.
    const reverted = new Set((first.run.head_sha === newest.run.head_sha ? [] : await src.commits(first.run.head_sha, newest.run.head_sha)).map((c) => revertOf(c.subject)).filter(Boolean));
    const inRange = (await src.commits(base.head_sha, first.run.head_sha)).filter((c) => !reverted.has(c.pr));
    const commits = inRange;
    const firstFiles = first.run.head_sha === v.reds[0].head_sha ? files : await src.files(first.run.head_sha);
    const read = (p) => src.read(first.run.head_sha, p);
    const dist = await distances(f.roots.filter((x) => firstFiles.has(x)), { read, files: firstFiles, exercises: cfg.exercises });
    const named = namedDirs(`${f.test ?? ""}\n${f.text ?? ""}`, firstFiles);
    const byName = await codeBlame(commits, (cs) => messageNamed(cs, failureMessage(f.text)), src);
    let blame = byName ?? (await codeBlame(commits, (cs) => culprit(cs, dist, named), src));
    // A failing test file is blamed only on a pull request that changes something in its own import graph (the file, what
    // it imports, and what it reads or scans), not on a file merely named in its failure text (Tandem lead, 2026-11-26:
    // #6797 changed test/helpers/reply-box.ts, which arrive-at-end-window.test.ts doesn't import).
    let outside = null;
    if (!byName && blame && blame.distance !== Infinity && f.file && TEST_FILE.test(f.file) && firstFiles.has(f.file)) {
      const own = await distances([f.file], { read, files: firstFiles, exercises: cfg.exercises });
      const narrow = await codeBlame(commits, (cs) => culprit(cs, own, named), src);
      const wide = blame;
      blame = narrow && narrow.distance !== Infinity ? narrow : null;
      if (wide.pr !== blame?.pr) outside = `#${wide.pr} ${wide.file ? `changed ${wide.file}` : "was the range's only pull request"}, which ${f.file} does not import or read (its import graph is ${own.size} files), so it is cleared`;
    }
    // Nothing the failing step names or runs changed in the range: the job's setup before it (setupBefore) is read next.
    if ((!blame || blame.distance === Infinity) && f.setup?.length) {
      const setDist = await distances(f.setup.filter((x) => firstFiles.has(x)), { read, files: firstFiles });
      const set = await codeBlame(commits, (cs) => culprit(cs, setDist), src);
      const how = (x) => ({ ...x, how: `changed ${x.file}, ${x.distance ? `${x.distance} reference${x.distance > 1 ? "s" : ""} from ` : ""}the setup the job ran before its failing step` });
      if (set && set.distance !== Infinity) blame = { ...how(set), ties: set.ties.map(how), setup: true };
    }
    // Nothing closer changed: a pin in the failing test's project did.
    if (!blame || blame.distance === Infinity) blame = pinned(commits, f.roots, firstFiles) ?? blame;
    if (blame?.ties?.length > 1 && src.diff) blame = await evidence(blame, f, { src, testSha: first.run.head_sha });
    // Its PR changed the failing test or a file its failure names: a failure seen on main before still counts against it.
    // The job's setup is neither: a failure main already had stays main's (knownBefore).
    const touched = blame?.distance === 0 && !blame.setup;
    const cleared = blame?.distance === Infinity ? loneCleared(commits.find((c) => c.pr === blame.pr), f) : null;
    const ciOnly = blame?.distance === Infinity && f.test ? ciOnlyCleared(commits.find((c) => c.pr === blame.pr), f, await jobRuns(read, first.run, f.job, firstFiles), cfg.outsideRelease ?? []) : null;
    results.push({ ...r, prs: inRange.filter((c) => c.pr).length, blame, touched, cleared, ciOnly, why: blame ? blame.how : outside ?? `${f.roots.length ? "no pull request in the range touches what it reaches" : "its failure names no file and its step runs none"}` });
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
// Whether a completed run that doesn't fail `f` ran it, and so passed it (#627): a run that selects its jobs or cases by the
// paths a change touched omits the rest, and a case it never ran is unknown there, not passed. Its job of `f`'s name ran
// (completed, not skipped) and, for a test, that job's log shows the test passing (passedInAll); for a job's own failure, its
// failing step ran and passed. A bisect run's `judged` (markPartial) says only which jobs and files it ran (read by
// unjudged), not that a case in them passed: it needs the same proof (#636: a files-only bisect run whose log omitted or
// skipped alpha bounded alpha's range). `same` maps a job's name to the job it counts as (a verify run's, verifyInput).
async function ranThere(repo, run, f, { a, cache = null, also = [], same = (n) => n }) {
  const names = new Set((f.jobs ?? [f.job]).map(same));
  const js = (run.jobs ?? (await allJobs(a, cache, repo, run))).filter((j) => names.has(same(jobKey(j.name))) && j.status === "completed" && j.conclusion !== "skipped");
  if (!js.length) return false;
  if (f.test) return logShowsPass(repo, js, f, { a, cache, also: also.filter((x) => (x.jobs ?? [x.job]).some((n) => names.has(same(n)))), quota: true });
  if (!f.step) return true;
  await jobSteps(a, js);
  return js.some((j) => (j.steps ?? []).some((s) => s.name === f.step && s.conclusion === "success"));
}
// Whether the verify run `run` tried `f`: its job ran to an end there, and so did a step that failed (the failure's own, or
// for a test's, those its job failed in the red run `red`). A job that runs only on a push is skipped in a verify run, which
// then passes without it (#1027). A job whose steps can't be read counts as tried; one that failed before any step did not.
const triedThere = async (...args) => (await stepsThere(...args)).length > 0;
// How each job of `f`'s that tried it in `run` ended the step that failed: [{ job, passed }], empty when none did.
async function stepsThere(repo, run, f, red, { a, cache = null, same = (n) => n }) {
  const names = new Set((f.jobs ?? [f.job]).map(same));
  const named = async (r) => {
    const js = (r.jobs ?? (await allJobs(a, cache, repo, r))).filter((j) => names.has(same(jobKey(j.name))));
    await jobSteps(a, js);
    return js;
  };
  const steps = new Set(f.step ? [f.step] : (await named(red)).flatMap((j) => (j.steps ?? []).filter((s) => s.conclusion === "failure").map((s) => s.name)));
  const ended = ["success", "failure", "timed_out"];
  const own = (j) => (j.steps ?? []).filter((s) => steps.has(s.name) && ended.includes(s.conclusion));
  return (await named(run))
    .filter((j) => j.status === "completed" && ended.includes(j.conclusion) && (j.steps?.length || j.conclusion !== "failure" || !j.steps) && (!steps.size || !j.steps?.length || own(j).length))
    .map((job) => ({ job, passed: own(job).length ? own(job).every((s) => s.conclusion === "success") : job.conclusion === "success" }));
}
// Whether the verify runs `done` tried test `f`, passed its step in every job that did, and no log shows the test ran
// (#1040). A log that can't be read may show it: the next tick reads it again. A file that failed as a whole stays pending:
// node:test prints no row for a file that loads, so its log can't show it passing, and a flake would be blamed.
async function passedUnseen(repo, done, f, red, { a, cache = null, same }) {
  if (!f.test || /^\S+\.[cm]?[jt]sx?$/.test(f.test)) return false;
  const tried = [];
  for (const vr of done) tried.push(...(await stepsThere(repo, vr, f, red, { a, cache, same })));
  if (!tried.length || !tried.every((t) => t.passed)) return false;
  const unread = [];
  return !(await logShowsPass(repo, tried.map((t) => t.job), f, { a, cache, quota: true, unread })) && !unread.length;
}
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
// A commit's dispatched runs (this tool's verify and cause-check runs there), kept across ticks in cache.probes. A caller's
// workflow reads with a new token each tick, and GitHub ties a list's ETag to the token that read it, so a kept ETag never
// answered 304 there: these lists were 15 of a judged tick's 53 REST reads, the same lists every tick (2026-12-09). A list is
// served unread while every run in it has completed, for LIST_FRESH_MS (a re-run of one, which this bounds), and this tool's
// own dispatch at the commit forgets it (forgetProbes), so a probe it started is never missed.
const tickProbes = new WeakMap();
const tickVerifyRefs = new WeakMap();
/** All verify/cause branch names under VERIFY, read once per tick per API client (shared by cause checks and pruneVerify). */
export async function verifyRefs(a, repo) {
  let byRepo = tickVerifyRefs.get(a);
  if (!byRepo) tickVerifyRefs.set(a, (byRepo = new Map()));
  if (byRepo.has(repo)) return byRepo.get(repo);
  const p = Promise.resolve(a.get(`/repos/${repo}/git/matching-refs/heads/${VERIFY}`))
    .then((l) => (Array.isArray(l) && l.every((r) => typeof r?.ref === "string") ? l.map((r) => r.ref.replace(/^refs\/heads\//, "")) : null), () => null);
  byRepo.set(repo, p);
  return p;
}
export const forgetVerifyRefs = (a, repo) => { tickVerifyRefs.get(a)?.delete(repo); };

/** Dispatched auto-revert runs for `run`'s workflow at `sha` from readHistory's already-fetched list when complete or older than `sinceMs`, else null. */
function probesFromHistory(history, run, sha, sinceMs = null) {
  const byWf = history?.rawByWf;
  if (!byWf) return null;
  const h = (run.workflow_id != null && byWf.get(`${run.workflow_id}|workflow_dispatch`)) || byWf.get(`stem:${stem(run)}|workflow_dispatch`);
  if (!h) return null;
  const covers = h.complete || (sinceMs != null && h.runs.length > 0 && ms(h.runs.at(-1).created_at) <= sinceMs);
  if (!covers) return null;
  return h.runs.filter((r) => r.head_sha === sha && String(r.head_branch ?? "").startsWith("auto-revert/"));
}

export async function probeRuns(a, cache, repo, sha, perPage, { asOf = null, now = Date.now() } = {}) {
  const path = `/repos/${repo}/actions/runs?head_sha=${sha}&event=workflow_dispatch&per_page=${perPage}`;
  const tickKey = `${repo}|${sha}`;
  if (!asOf) {
    const inTick = tickProbes.get(a)?.get(tickKey);
    if (inTick && inTick.now === now && inTick.perPage >= perPage) return structuredClone(inTick.runs);
  }
  const probePrefix = `/repos/${repo}/actions/runs?head_sha=${sha}&event=workflow_dispatch&per_page=`;
  const kept = !asOf && (cache?.probes?.[path] ?? Object.entries(cache?.probes ?? {}).find(([k]) => k.startsWith(probePrefix) && Number(k.slice(probePrefix.length)) >= perPage)?.[1]);
  if (kept && now - kept.at < LIST_FRESH_MS && kept.runs.every((r) => r.status === "completed")) return structuredClone(kept.runs);
  // Only this tool's runs (on its auto-revert/ branches): the readers judge no other, and main's commits carry dozens of
  // other dispatched runs, some always going (a release's, a site's), which would keep the list from ever being kept.
  // Every page, each run with its fields (allRuns): a malformed list, or a full page, read as no probe there fired one again.
  const listed = await allRuns((p) => a.get(p), path);
  if (!listed.every(placed)) throw unlisted(`the probe runs at ${short(sha)}`, path);
  const runs = listed.filter((r) => r.head_branch.startsWith("auto-revert/"));
  if (!asOf) {
    let byKey = tickProbes.get(a);
    if (!byKey) tickProbes.set(a, (byKey = new Map()));
    const prev = byKey.get(tickKey);
    if (!prev || prev.now !== now || perPage >= prev.perPage) byKey.set(tickKey, { now, perPage, runs: structuredClone(runs) });
  }
  // Never an empty list, nor one read within LIST_FRESH_MS of this tool's dispatch there (cache.probeHold): GitHub may not have
  // made the dispatched run yet, and a list kept without it would hide that probe and start another.
  const held = now - (cache?.probeHold?.[sha] ?? -Infinity) < LIST_FRESH_MS;
  if (cache && !asOf && runs.length && !held) (cache.probes ??= {})[path] = { at: now, runs: runs.map((r) => Object.fromEntries(Object.entries(r).filter(([k]) => !RUN_NOISE.includes(k)))) };
  return runs;
}
export const forgetProbes = (cache, sha, now = Date.now(), a = null) => {
  if (a) {
    const byKey = tickProbes.get(a);
    if (byKey) for (const k of [...byKey.keys()]) if (k.endsWith(`|${sha}`)) byKey.delete(k);
  }
  if (!cache) return;
  for (const k of Object.keys(cache.probes ?? {})) if (k.includes(`head_sha=${sha}&`)) delete cache.probes[k];
  (cache.probeHold ??= {})[sha] = now;
};

export async function verification(repo, run, { a, files, cache = null, src = null, asOf = null, cfg = {}, vi = verifyOf(cfg, run), history = null, now = Date.now() }) {
  const fromHist = !asOf ? probesFromHistory(history, run, run.head_sha, run.created_at ? ms(run.created_at) - 3600_000 : null) : null;
  const list = fromHist ?? (await probeRuns(a, cache, repo, run.head_sha, 20, { asOf, now }));
  // verifySha: the runs dispatched on main for this commit, read as runs at it (their own commit is main's head then). A
  // verify branch's run, from before the workflow took the input, still counts. Read whole (allRuns), from an hour before the
  // red run: every dispatch on main since the workflow began would grow past MAX_PAGES and never be read again.
  const since = run.created_at ? `&created=${encodeURIComponent(`>=${new Date(ms(run.created_at) - 3600_000).toISOString()}`)}` : "";
  const mainPath = `/repos/${repo}/actions/workflows/${run.workflow_id}/runs?event=workflow_dispatch&branch=${run.head_branch ?? "main"}&per_page=100${since}`;
  const dispatched = verifyShaOf(cfg, run) && run.workflow_id ? await allRuns((p) => a.get(p), mainPath) : [];
  if (!dispatched.every((r) => Number.isInteger(r.workflow_id))) throw unlisted(`the verify runs on ${run.head_branch ?? "main"} for ${short(run.head_sha)}`, mainPath);
  const onMain = dispatched
    .filter((r) => r.workflow_id === run.workflow_id && r.display_title === verifyTitle(run.head_sha))
    .map((r) => ({ ...r, head_sha: run.head_sha, own_sha: r.head_sha, head_branch: verifyBranch(run.head_sha) }));
  const listed = [...list.filter((r) => !onMain.some((o) => o.id === r.id)), ...onMain]
    .map((r) => replay(r, asOf))
    .filter((r) => r && (r.workflow_id ?? r.name) === (run.workflow_id ?? run.name) && r.head_branch === verifyBranch(run.head_sha));
  await prefetchJobs(a, cache, listed.filter((r) => r.status === "completed" && r.conclusion === "cancelled"));
  const ours = [];
  for (const r of listed) ours.push(await timedOutRun(a, repo, r, cache));
  const mine = ours.filter((r) => !["cancelled", "skipped", "stale"].includes(r.conclusion)).sort((x, y) => ms(y.created_at) - ms(x.created_at));
  // `dropped`: verify runs at the commit that ended with no verdict (cancelled but for timedOutRun's, skipped or stale).
  // `tries`: every attempt of every verify run at the commit, those with no verdict too.
  const n = { count: mine.length, dropped: ours.length - mine.length, tries: ours.reduce((t, r) => t + (r.run_attempt ?? 1), 0) };
  // A verify run whose every job was skipped (a workflow with only push jobs) has run, and tried nothing: `done` with no run
  // to read, not `none`, which would dispatch it again on every tick (#1027).
  const skips = ours.filter((r) => r.status === "completed" && r.conclusion === "skipped");
  if (!mine.length && skips.length) return { state: "done", run: skips[0], keys: new Set(), done: [], ...n, count: skips.length };
  if (!mine.length) return { state: "none", keys: new Set(), ...n };
  if (vi) return { ...(await subsetVerification(repo, mine, vi, { a, files, cache, src })), ...n };
  const vr = mine[0];
  if (vr.status !== "completed") return { state: "running", run: vr, keys: new Set(), ...n };
  // `done`: the finished verify runs a failure they didn't reproduce may have passed in (analyse reads each one's proof).
  if (vr.conclusion === "success") return { state: "done", run: vr, keys: new Set(), done: [vr], ...n };
  const r = await runFailures(repo, vr, { a, files, cache, read: src ? (p) => src.read(vr.head_sha, p) : null });
  return { state: "done", run: vr, keys: new Set((r.failures ?? []).map((f) => f.key)), done: [vr], ...n };
}

async function subsetVerification(repo, mine, vi, { a, files, cache, src }) {
  // Running while any is going, and what each finished one ran and reproduced counts meanwhile.
  const going = mine.find((r) => r.status !== "completed");
  const keys = new Set();
  const ran = new Set();
  // Verify runs of the whole workflow: ones that ran a job a run given some jobs never runs.
  let full = 0;
  const done = [];
  await prefetchJobs(a, cache, mine.filter((r) => r.status === "completed"));
  for (const vr of mine.filter((r) => r.status === "completed")) {
    const jobs = vr.jobs ?? (await allJobs(a, cache, repo, vr));
    done.push({ ...vr, jobs });
    const did = jobs.filter((j) => j.status === "completed" && ["success", "failure", "timed_out"].includes(j.conclusion)).map((j) => jobKey(j.name));
    for (const j of did) ran.add(sameJob(vi, j));
    if (did.some((j) => vi.unrun?.test(j))) full++;
    if (vr.conclusion === "success") continue;
    const r = await runFailures(repo, { ...vr, jobs }, { a, files, cache, read: src ? (p) => src.read(vr.head_sha, p) : null });
    for (const f of r.failures ?? []) keys.add(sameKey(vi, f));
  }
  const covers = (f) => (f.jobs ?? [f.job]).some((j) => (vi.full || !vi.unrun?.test(j)) && ran.has(sameJob(vi, j)));
  return { state: going ? "running" : "done", run: going ?? mine[0], keys, covers, reproduced: (f) => keys.has(sameKey(vi, f)), count: mine.length, full, done, same: (j) => sameJob(vi, j) };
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
      return await a.post(`/repos/${repo}/actions/workflows/${file}/dispatches`, body(given), { made: dispatchedSince(a, repo, file, ref, Date.now()) });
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
// A workflow in the row's `filesOnly` takes the failing tests' files (filesInput) with no jobs input: its verify, cause and
// bisect runs run those files alone (a consuming app's WebKit burst: a whole run is 38 jobs, one of a red's files 4).
export const takesFiles = (cfg, red) => (cfg?.filesOnly ?? []).includes(stem(red));
// A probe run's inputs: the failed jobs (namedJobs) and the failing tests' files (namedFiles), each when given.
const probeInputs = (named, files) => ({ ...(named ? { [named.input]: named.jobs.join("\n") } : {}), ...filesOf(files) });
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
// With `alone` (filesOnly), the failing tests' files are given with no jobs.
export async function dispatchVerify(repo, run, { apply, a = api, log = console.log, runs = [], input = null, jobs = [], files = null, alone = false, sha = null, why = "to tell a flake from a break", otherwise = "two red runs in a row confirm instead", cache = null, now = Date.now() } = {}) {
  const newer = newerPush(run, runs);
  if (newer) {
    log(`  not verifying run ${run.id}: run ${newer.id} at ${short(newer.head_sha)} is newer and decides`);
    return false;
  }
  const branch = sha ? run.head_branch ?? "main" : verifyBranch(run.head_sha);
  const file = String(run.path ?? "").split("@")[0].split("/").pop();
  const named = input && jobs.length ? { input, jobs } : null;
  const only = named || (alone && files) ? { inputs: probeInputs(named, files) } : {};
  const inputs = sha ? { inputs: { ...only.inputs, [sha]: run.head_sha } } : only;
  log(`  ${apply ? "" : "would "}dispatch ${file} on ${branch} ${sha ? `for ${short(run.head_sha)} (${sha})` : `(${short(run.head_sha)})`}${named ? ` for its failed job${jobs.length > 1 ? "s" : ""} only (${jobs.join(", ")})` : ""}${only.inputs ? filesSaid(files) : ""} ${why}`);
  if (!apply) return true;
  forgetProbes(cache, run.head_sha, now, a);
  try {
    if (!sha) {
      forgetVerifyRefs(a, repo);
      await a.post(`/repos/${repo}/git/refs`, { ref: `refs/heads/${branch}`, sha: run.head_sha }).catch((e) => {
        if (!/Reference already exists|422/.test(e.message)) throw e;
      });
    }
    await dispatchAt(repo, file, branch, inputs.inputs ?? {}, { a, log, optional: only.inputs ? [files?.input, input] : null });
    return true;
  } catch (e) {
    // A refusal that stays until a person acts: no workflow_dispatch trigger (HTTP 422), a token that may not make the
    // branch or dispatch on it (HTTP 403), or no such workflow at that ref (HTTP 404). { refused }, so a caller that must
    // not wait in silence can say so.
    const refused = refusal(e);
    log(`  could not dispatch ${file} (${e.message.slice(0, 120)}); ${refused ? "GitHub refuses it until that changes" : otherwise}`);
    return refused ? { refused: e.message } : false;
  }
}

const refusal = (e) => !isRateLimit(e) && /HTTP (403|404|422)\b|Resource not accessible/.test(e.message);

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
// With `alone` (filesOnly), it runs the failing tests' files with no jobs input, on a branch that names them.
export async function dispatchScan(repo, red, commits, { apply, a = api, log = console.log, named = null, files = null, alone = false }) {
  const file = String(red.path ?? "").split("@")[0].split("/").pop();
  files = named || alone ? bisectBranch(commits[0].sha, files).files : null;
  log(`  ${apply ? "" : "would "}dispatch ${file} once at each of ${commits.length} commit${commits.length === 1 ? "" : "s"} from #${commits[0].pr ?? short(commits[0].sha)} to #${commits.at(-1).pr ?? short(commits.at(-1).sha)}${named ? `, its failed job${named.jobs.length > 1 ? "s" : ""} only (${named.jobs.join("; ")})` : ""}${filesSaid(files)}, to find where it began`);
  if (!apply) return;
  for (const c of commits) {
    const { ref } = bisectBranch(c.sha, files);
    try {
      await a.post(`/repos/${repo}/git/refs`, { ref: `refs/heads/${ref}`, sha: c.sha }).catch((e) => {
        if (!/Reference already exists|422/.test(e.message)) throw e;
      });
      await dispatchAt(repo, file, ref, probeInputs(named, files), { a, log, optional: [files?.input, named?.input] });
    } catch (e) {
      log(`  could not dispatch ${file} at ${short(c.sha)} (${e.message.slice(0, 120)}); the next tick tries again`);
    }
  }
}

// --- Cause check: the failing test at the culprit's parent and at the culprit, the same number of times ------------------
// A failure that a later main run passed, or that passed when its workflow ran again at the red commit, may be a race main
// already had rather than the culprit's (2026-11-28: a racy window test failed twice at a commit whose only pull request
// changed release promotion code, then passed on the next commit, and that pull request was reverted). So it is reported only
// once its workflow, dispatched `causeRuns` times at each of the two commits, passed every time at the parent and failed it
// at least once at the culprit. A parent that fails it too is a race on main: no report, and the flake issue gets it.
// Each cause check's runs are its own: the commit, the culprit, the run's index and the workflow name the branch, so two
// culprits that share a commit, or two workflows that blame one culprit, never count each other's runs.
// Each branch this tool makes also carries its generation after the index: the making tick's clock, 13 digits of ms
// (`<i>-<gen>-<workflow>`), so a branch made again at an index (its earlier one lost and pruned) is another branch, with its
// own key in the cache. GitHub's ref list gives no creation time, and a cache restored from before the prune still holds the
// earlier branch's first sight (cache.unlisted) under its name: read for the new one, that made it lost at once, and the
// check sent past it while its run was on the way (#667's limit). A branch with no generation (`<i>-<workflow>`) is one made
// before generations, read as before. Digits only, after the index segment, under the same prefix: callers that select by
// the prefix still match.
export const CAUSE = "-cause-";
export const causePrefix = (sha, pr) => `${verifyBranch(sha)}${CAUSE}${pr}-`;
export const causeGen = (now) => String(Math.max(0, Math.floor(now))).padStart(13, "0").slice(-13);
export const causeBranch = (sha, pr, i, wf, gen = null) => `${causePrefix(sha, pr)}${i}-${gen != null ? `${gen}-` : ""}${wf}`;
// A branch's { k: index, gen: generation, or null for one made before generations } when it is culprit `pr`'s cause check's
// at `sha` for the workflow part `wf` (causeWf), or null. Read against `wf` itself, so a workflow part that starts with
// digits is never taken for a generation.
export function causeOf(name, sha, pr, wf) {
  const s = String(name ?? "");
  const prefix = causePrefix(sha, pr);
  const tail = `-${wf}`;
  if (!s.startsWith(prefix) || !s.endsWith(tail) || s.length < prefix.length + tail.length) return null;
  const m = /^(\d+)(?:-(\d{13}))?$/.exec(s.slice(prefix.length, s.length - tail.length));
  return m ? { k: Number(m[1]), gen: m[2] ?? null } : null;
}
// The workflow part of a cause check's branches: its workflow's stem, and with files (namedFiles) a digest of them, so a check
// for another set of files (its culprit blamed for one more failure since) never counts these runs: a file they didn't run
// would read as passed.
export const causeWf = (red, files) => `${stem(red)}${files ? `-f${createHash("sha1").update(files.files.join(" ")).digest("hex").slice(0, 8)}` : ""}`;
// Whether `run` is of the workflow a cause branch's workflow part `wf` (causeWf) names: its path's stem, with or without the
// files digest. A run with no path names no workflow.
const ranAs = (run, wf) => {
  const s = stem(run);
  return s !== "" && (wf === s || (wf.startsWith(`${s}-f`) && /^-f[0-9a-f]{8}$/.test(wf.slice(s.length))));
};

// One side of a cause check: the red run's workflow's runs dispatched on culprit `pr`'s cause branches at `sha`, each
// { run, running } or { run, keys: the failure keys it failed }, and how many were listed. A cancelled run (but one that ran
// out of time: timedOutRun), or one that failed on infrastructure only, judged nothing.
async function causeSide(repo, red, sha, pr, { a, files, cache = null, src = null, asOf = null, wf = stem(red), history = null, sinceMs = null, now = Date.now() }) {
  const fromHist = !asOf ? probesFromHistory(history, red, sha, sinceMs) : null;
  const list = fromHist ?? (await probeRuns(a, cache, repo, sha, 100, { asOf, now }));
  const ours = (b) => causeOf(b, sha, pr, wf) != null;
  const mine = list.map((x) => replay(x, asOf)).filter((x) => x && x.head_sha === sha && wfKey(x) === wfKey(red) && ours(String(x.head_branch ?? "")));
  const out = [];
  out.listed = mine.length;
  // Every listed run's branch, judged or not (a cancelled one too): the branches a next run must not take; and when each was made.
  out.branches = mine.map((r) => r.head_branch);
  out.made = mine.map((r) => r.created_at);
  await prefetchJobs(a, cache, mine.filter((r) => r.status === "completed" && ["failure", "cancelled"].includes(r.conclusion)));
  for (const listed of mine) {
    const r = await timedOutRun(a, repo, listed, cache);
    if (r.status !== "completed") out.push({ run: r, running: true });
    // Skipped whole (every job runs only on a push): it would be again, so it is a run, one that tried nothing (byCause).
    else if (r.conclusion === "success" || r.conclusion === "skipped") out.push({ run: r, keys: new Set() });
    else if (r.conclusion === "failure") {
      const got = await runFailures(repo, r, { a, files, cache, read: src ? (p) => src.read(sha, p) : null });
      if (got.failures) out.push({ run: r, keys: new Set(got.failures.map((f) => f.key)) });
    }
  }
  return out;
}

// Each finished run of a cause check's side (causeSide) with `passes`: the keys of `fs` it didn't fail that it ran and passed
// (ranThere, the proof a run needs to bound a range), read from its log and kept in cache.passes. A run that didn't fail a key
// may have skipped it or never run it (#642: a parent whose file row read `| 1 | 0 | 1 |` cleared the key, and its culprit got
// a report).
async function provePasses(repo, side, fs, { a, cache = null, same = (n) => n }) {
  if (!fs.length) return;
  const done = side.filter((x) => x.run && x.keys);
  await prefetchJobs(a, cache, done.map((x) => x.run));
  for (const x of done) {
    x.passes = new Set();
    for (const f of fs) if (!x.keys.has(f.key) && (await ranThere(repo, x.run, f, { a, cache, also: fs, same }))) x.passes.add(f.key);
  }
}

// The verdict over a culprit's failure keys, from each side's runs (causeSide, a parent's with `passes`: provePasses) and the
// runs a side needs: "caused" (for one key, every parent run passed it and a culprit run failed it), "unknown" (a culprit run
// failed one, no parent run failed it, and a parent run's log doesn't show it passing: it may yet prove caused, so it outranks
// a race on another key), "race" (a parent run failed it too) or "inconclusive" (both passed, or runs are missing);
// "running" while one is, "none" before any.
// `expected`: the runs each side needs, one count for both or [parent's, culprit's] (a side of repeats needs one run, a side
// of single tries n).
export function causeVerdict(keys, parent, culprit, expected) {
  if ([...parent, ...culprit].some((x) => x.running)) return { state: "running" };
  if (!parent.length && !culprit.length) return { state: "none" };
  const fails = (side, k) => side.filter((x) => x.keys.has(k));
  const passed = (x, k) => !x.keys.has(k) && Boolean(x.passes?.has(k));
  const [ep, ec] = Array.isArray(expected) ? expected : [expected, expected];
  const full = parent.length >= ep && culprit.length >= ec;
  const caused = full ? keys.find((k) => parent.every((x) => passed(x, k)) && fails(culprit, k).length) : undefined;
  const unknown = full && !caused ? keys.find((k) => !fails(parent, k).length && fails(culprit, k).length) : undefined;
  const race = keys.find((k) => fails(parent, k).length);
  const key = caused ?? unknown ?? race ?? keys[0];
  const unproven = unknown ? parent.filter((x) => !passed(x, unknown)).map((x) => x.run) : [];
  return { state: "done", verdict: caused ? "caused" : unknown ? "unknown" : race ? "race" : "inconclusive", key, parent: fails(parent, key).map((x) => x.run), culprit: fails(culprit, key).map((x) => x.run), runs: [parent.length, culprit.length], unproven };
}

// Whether a cause check runs once at each commit with its failing tests' files repeated (the repo's `repeatInput` and
// `testInput`): only when every failure is a test in a file. A job's own failure (a step, no test) can be repeated only by
// running the workflow again, and one run would try it once, so a race the parent passes once would read as caused.
export const causeRepeats = (cfg, failures) => !!cfg.repeatInput && failures.length > 0 && failures.every((f) => f?.test && f.file);

// Dispatches one run of the red run's workflow at each sample's commit (`samples`, [{ sha, i, repeat }]: a cause check's next
// pair, or one side of it, #625), on its own cause branch `i` of generation `gen` (causeBranch): with `repeat`
// (causeRepeats), one run given `n` repeats through `repeatInput` and the failing tests' files through `testInput`; otherwise
// one try. A commit from before its workflow took the repeats refuses them: its run goes as one try on branch i + 1 (a branch
// past the first within n marks a side of single tries: byCause). A branch this call made whose dispatch was refused made no
// run, so it is deleted: a branch with no run listed is a run dispatched and not listed yet, in flight. Only a creation
// whose own answer came gives that authority; a branch found there after a fault is kept (held), never deleted here.
export async function dispatchCause(repo, red, samples, pr, { n, cfg = {}, tests = [], named = null, files = null, apply, a = api, log = console.log, cache = null, now = Date.now(), gen = causeGen(now) }) {
  const file = String(red.path ?? "").split("@")[0].split("/").pop();
  files = named || takesFiles(cfg, red) ? files : null;
  const inputs = { ...(cfg.repeatInput ? { [cfg.repeatInput]: String(n) } : {}), ...(cfg.testInput && tests.length ? { [cfg.testInput]: tests.join(" ") } : {}), ...probeInputs(named, files) };
  const shas = samples.map((s) => short(s.sha));
  const how = samples.every((s) => s.repeat)
    ? `once with ${n} repeats at each of ${shas.join(" and ")}${inputs[cfg.testInput] ? ` (${inputs[cfg.testInput]})` : ""}`
    : samples.every((s) => !s.repeat)
      ? `once at ${shas.length > 1 ? "each of " : ""}${shas.join(" and ")}, one try of the ${n} ${shas.length > 1 ? "each" : "it"} needs`
      : `once at ${samples.map((s) => `${short(s.sha)} (${s.repeat ? `${n} repeats` : `one try of the ${n} it needs`})`).join(" and ")}`;
  log(`  ${apply ? "" : "would "}dispatch ${file} ${how}${named ? `, its failed job${named.jobs.length > 1 ? "s" : ""} only (${named.jobs.join("; ")})` : ""}${filesSaid(files)}, to find the cause`);
  if (!apply) return;
  const at = async (sha, i, given, optional = [files?.input, named?.input]) => {
    const ref = causeBranch(sha, pr, i, causeWf(red, files), gen);
    forgetProbes(cache, sha, now, a);
    forgetVerifyRefs(a, repo);
    const key = `${repo}|${ref}`;
    // made: this create's own answer came, so this call certainly made the branch. held: already there on the transport's
    // retry after a fault (afterFault), with no record of it: the first create may have made it (its answer lost), or it was
    // there before (an exact-name collision, a review's counterexample to #674). The two read the same, so a held
    // branch is a reason to keep it, never authority to delete it.
    let made = true;
    let held = false;
    await a.post(`/repos/${repo}/git/refs`, { ref: `refs/heads/${ref}`, sha }).catch((e) => {
      if (!/Reference already exists|422/.test(e.message)) throw e;
      made = false;
      // Saved as already there, no creation was recorded, and a list that omitted it read as no branch, so the next pair
      // went while its run was on the way (#674). A cache that already has the branch (made, held or first seen by an
      // earlier tick) shows it was there before this create: a collision, as a 422 on the first try is, and its older time
      // is kept.
      held = Boolean(e.afterFault) && /Reference already exists/.test(e.message) && cache?.causeSent?.[key] == null && cache?.causeHeld?.[key] == null && cache?.unlisted?.[key] == null;
    });
    // A branch this call made is recorded (cache.causeSent): this path sends one run per branch it makes, so its one listed
    // run is all there is. The legacy path (before #658) never wrote it, and its retry sent on branches already there.
    // A branch made here is a new one: a first sight kept for an earlier branch of that name (cache.unlisted, one lost and
    // pruned) is not its, and would make it lost at once. A branch already there keeps its first sight.
    // A held branch is recorded apart (cache.causeHeld): read only to hold it in flight within LIST_FRESH_MS (byCause's
    // recent) and as a branch already there to a later create, never as this tool's creation.
    if (made && cache) {
      (cache.causeSent ??= {})[key] = now;
      delete cache.unlisted?.[key];
      delete cache.causeHeld?.[key];
    }
    if (held && cache) (cache.causeHeld ??= {})[key] = now;
    try {
      await dispatchAt(repo, file, ref, given, { a, log, optional });
    } catch (e) {
      // A dispatch whose outcome is unknown may have made its run: its branch stays, and reads as in flight.
      if (made && !/outcome unknown/.test(e.message)) {
        await Promise.resolve(a.del?.(`/repos/${repo}/git/refs/heads/${ref}`)).catch(() => {});
        forgetVerifyRefs(a, repo);
        delete cache?.causeSent?.[key];
      }
      // A held branch stays, and may carry a run on its way: its check stays in flight (issueCauses keeps its place).
      if (held) e.held = true;
      throw e;
    }
  };
  // Without the repeats: the failed jobs alone (and their failing tests' files).
  const whole = probeInputs(named, files);
  // A throw says how many runs went before it (`sent`), so a check that sent none frees its place (issueCauses).
  let sent = 0;
  for (const s of samples) {
    let kept = false;
    try {
      if (s.repeat) {
        try {
          await at(s.sha, s.i, inputs, null);
          sent++;
          continue;
        } catch (e) {
          // A commit from before its workflow took the repeats: single tries there, one at a time, never one run that tries
          // the failure once.
          if (!/Unexpected inputs/.test(e.message)) throw e;
          // Its held branch may still carry a run on its way, whatever the single try's own dispatch does (#677).
          kept = Boolean(e.held);
          log(`  ${file} at ${short(s.sha)} takes no ${cfg.repeatInput} input yet: single tries there instead, one at a time`);
        }
      }
      await at(s.sha, s.repeat ? s.i + 1 : s.i, whole);
      sent++;
    } catch (e) {
      throw Object.assign(e, { sent }, kept ? { held: true } : {});
    }
  }
}

// First red on a push run: re-run its failed jobs once. A run already re-run (firstTry) never is again; a 403 is logged and the tick goes on.
// A newer push of `run`'s workflow at another commit (`runs`, any status), or undefined: once one exists it gives main its
// verdict, so neither re-running nor verifying the older run tells main anything. One GitHub skipped whole gives none: desk's
// Main tests skips every push's first attempt, so its failed runs were never re-run (run 52528722128, 2026-12-29). Once such a
// run is started again, it is no longer skipped, and decides.
export const newerPush = (run, runs = []) =>
  runs.find((r) => wfKey(r) === wfKey(run) && r.event === "push" && r.conclusion !== "skipped" && r.id !== run.id && r.head_sha !== run.head_sha && newestFirst(null)(r, run) < 0);

// The push run of `run`'s workflow at its branch's head, when the head is another commit, or null. GitHub's run list can miss
// newer runs for minutes; the branch's ref can't. gatefold's App run 46915450757 was re-run at 17:07Z on 2026-12-02 while
// its list for main's pushes still named it the newest, though run 46930154067 had been running since 17:02; the re-run
// never started. Null when the head is the run's own commit, when the workflow has no run there (a push its paths skip) or a skipped one,
// or when either can't be read.
export async function headRun(repo, run, a = api) {
  const branch = run.head_branch;
  const file = String(run.path ?? "").split("@")[0].split("/").pop();
  if (!branch || !file) return null;
  try {
    const head = (await a.get(`/repos/${repo}/git/ref/heads/${branch.split("/").map(encodeURIComponent).join("/")}`))?.object?.sha;
    if (!head || head === run.head_sha) return null;
    const body = await a.get(`/repos/${repo}/actions/workflows/${file}/runs?head_sha=${head}&per_page=5`);
    return (body.workflow_runs ?? []).find((r) => r.head_sha === head && r.event === "push" && r.conclusion !== "skipped" && r.id !== run.id) ?? null;
  } catch (e) {
    if (isRateLimit(e)) throw e;
    return null;
  }
}

// Not once a newer push of the same workflow exists (`runs`, any status, or a run at its branch's head: headRun): that run
// gives main its verdict, and re-running an older commit only spends runners (a consuming app's main run was re-run while a
// newer commit's ran: about 38 Mac jobs).
// `cancelled`: also a run cancelled after one of its jobs had failed, where nothing else will run it again (#1027). Only that
// job, and those that need it: "re-run failed jobs" runs a cancelled run's cancelled jobs too (run 52510300876), so a publish
// somebody stopped would go out. GitHub re-runs one job by itself, so a run with more than one failed job is { refused }.
export async function rerunFailed(repo, run, { apply, a = api, log = console.log, runs = [], cache = null, cancelled = false } = {}) {
  if (run.status !== "completed" || run.event !== "push" || !(run.conclusion === "failure" || (cancelled && run.conclusion === "cancelled")) || !(await firstTry(a, cache, repo, run))) return false;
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
  let path = `/repos/${repo}/actions/runs/${run.id}/rerun-failed-jobs`;
  let what = "the failed jobs";
  if (run.conclusion === "cancelled") {
    const failed = (await uncoveredHangs(a, cache, repo, run, await allJobs(a, cache, repo, run))).filter((j) => j.conclusion === "failure");
    if (failed.length !== 1) {
      log(`  not re-running run ${run.id}: it was cancelled with ${failed.length} failed jobs, and re-running them would run its cancelled jobs too`);
      return { refused: "more than one failed job in a cancelled run" };
    }
    path = `/repos/${repo}/actions/jobs/${failed[0].id}/rerun`;
    what = `only the failed job (${failed[0].name})`;
  }
  log(`  ${apply ? "" : "would "}re-run ${what} of run ${run.id} once (attempt ${run.run_attempt ?? 1})`);
  if (!apply) return true;
  try {
    await a.post(path, {});
    return true;
  } catch (e) {
    log(`  could not re-run run ${run.id} (${e.message.slice(0, 120)})`);
    return refusal(e) ? { refused: e.message } : false;
  }
}

const RELEASE_FRESH_MS = 6 * 3600_000;
// Releases that another workflow starts (`workflow_run`) aren't push runs, so nothing above sees them (#1009). Those a
// repository names in "rerunReleases", by file stem, have their failed jobs re-run once when the newest run on main failed,
// whatever started it.
// Named, never found: most releases that fail stopped on purpose (desk's and ouro-ui's say main is red, or that a release is
// going), and each one named has been read for what a second try does after the first stopped halfway.
// Any newer run decides instead, even one that found nothing to release: that may be because the failed one's change was
// taken back, and its saved jobs would publish it all the same. One GitHub skipped decided nothing.
// A failure from before `RELEASE_FRESH_MS` is left alone. Nothing here reports one: each release named opens its own issue.
export async function rerunReleases(repo, cfg, { apply, a = api, now = Date.now(), log = console.log, cache = null } = {}) {
  if (cfg.rerun === false) return;
  const newest = async (name) => {
    const path = `/repos/${repo}/actions/workflows/${name}.yml/runs?branch=main&per_page=50`;
    return runList(await a.get(path), path, { page: 1, perPage: 50 }).filter((r) => !/^pull_request/.test(r.event) && r.conclusion !== "skipped").sort((x, y) => y.id - x.id)[0];
  };
  const attempt = async (what, run) => {
    try {
      return (await run()) ?? true;
    } catch (e) {
      if (isRateLimit(e)) throw e;
      log(`  could not ${what} (${e.message.slice(0, 120)})`);
      return null;
    }
  };
  for (const name of cfg.rerunReleases ?? []) {
    const run = await newest(name);
    if (run?.status !== "completed" || run.conclusion !== "failure" || now - ms(run.updated_at) > RELEASE_FRESH_MS || !(await firstTry(a, cache, repo, run))) continue;
    log(`${repo}: ${run.name} failed at ${hhmm(run.updated_at)} (run ${run.id}): ${apply ? "" : "would "}re-run its failed jobs once`);
    if (!apply || !(await attempt(`re-run run ${run.id}`, () => a.post(`/repos/${repo}/actions/runs/${run.id}/rerun-failed-jobs`, {})))) continue;
    // One that started since the list was read may go first, and this older one would then publish over it. So this one is
    // stopped while it still waits; once going, it is ahead of the newer one, which publishes last.
    await attempt(`check that nothing newer started before run ${run.id}`, async () => {
      const since = await newest(name);
      if (!(since?.id > run.id)) return;
      const { status } = await a.get(`/repos/${repo}/actions/runs/${run.id}`);
      if (status === "in_progress" || status === "completed") return;
      await a.post(`/repos/${repo}/actions/runs/${run.id}/cancel`, {});
      log(`  run ${since.id} started meanwhile and decides instead, so the re-run was stopped`);
    });
  }
}

// Cancels the unfinished runs on verify branch `name`, which nothing will read. Deleting a branch leaves its runs going: two
// checks dropped once main was green again still had 64 jobs queued for a Mac ahead of every pull request (2026-12-25). Best
// effort: a run that can't be read or cancelled ends by itself, and the branch is deleted all the same. A rate limit ends the
// tick, so the next one finds the branch and tries again. Needs `actions: write`, which the central cron's app token lacks:
// there it only logs the refusal.
async function stopRuns(repo, name, { a, log }) {
  const missed = (what) => (e) => {
    if (isRateLimit(e)) throw e;
    log(`${repo}: could not ${what} on ${name} (${e.message.slice(0, 120)})`);
  };
  const body = await a.get(`/repos/${repo}/actions/runs?branch=${encodeURIComponent(name)}&event=workflow_dispatch&per_page=20`).catch(missed("read the runs"));
  for (const r of body?.workflow_runs ?? []) {
    if (r.head_branch !== name || r.status === "completed") continue;
    await a.post(`/repos/${repo}/actions/runs/${r.id}/cancel`, {}).then(() => log(`${repo}: cancelled run ${r.id} on ${name}`), missed(`cancel run ${r.id}`));
  }
}

// Verify branches for commits main no longer needs verified are deleted. With `stop`, their unfinished runs are cancelled first:
// only for a main with no red left. While one is, a branch can be dropped whose runs a later tick still reads by commit (a red
// whose newest run failed only on infrastructure keeps no branch), and a cancelled run would use up its side's repeats.
// Returns the branches it found, or null when they couldn't be read. A branch deleted takes its first sight (cache.unlisted)
// with it, so a cache saved now never gives it to a later branch of that name.
export async function pruneVerify(repo, keep, { apply, stop = false, a = api, log = console.log, cache = null } = {}) {
  const names = await verifyRefs(a, repo);
  if (!names) return null;
  for (const name of names) {
    if (keep.has(name)) continue;
    log(`${repo}: ${apply ? "" : "would "}delete ${name}, no longer needed`);
    if (apply) {
      if (stop) await stopRuns(repo, name, { a, log });
      forgetVerifyRefs(a, repo);
      await a.del(`/repos/${repo}/git/refs/heads/${name}`).then(() => delete cache?.unlisted?.[`${repo}|${name}`], () => {});
    }
  }
  return names;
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
  // The runs in which every failure is its own and none is a flake: a fix that links one of them fixes it (fixLanded).
  for (const c of m.values()) {
    const others = new Set(results.filter((x) => x.flake || !c.failures.includes(x)).flatMap((x) => x.failedIn ?? []));
    c.ownRuns = [...new Set(c.failures.flatMap((x) => x.failedIn ?? []))].filter((id) => !others.has(id));
  }
  return [...m.values()].sort((x, y) => y.pr - x.pr);
}

// The newest later run of the red run's workflow on main, at a commit that contains the culprit (`contains`, by commit
// order), that ran the failure and passed it: its job passed whole (skipped shards aside, one at least green) and, for a
// test, a log of that job shows the test passing (passedIn). A skipped or cancelled job, or a run that didn't run the test,
// counts as nothing. Reads up to `max` newer runs, newest first, running or done: a run still going counts for its finished jobs.
// One GitHub skipped whole takes none of those places: desk's Main tests has one for every push.
export async function laterPass(repo, runs, red, f, { a, order = null, contains = null, max = 3, asOf = null, cache = null, also = [], quota = false }) {
  const pos = (sha) => order?.get(sha);
  const newer = runs
    .filter((r) => wfKey(r) === wfKey(red) && r.conclusion !== "skipped" && r.id !== red.id && r.head_sha !== red.head_sha && newestFirst(order)(r, red) < 0)
    .filter((r) => !order?.size || !contains || pos(r.head_sha) >= pos(contains))
    .sort(newestFirst(order))
    .slice(0, max);
  await prefetchJobs(a, cache, newer);
  for (const r of newer) if (await ranAndPassed(repo, r, f, { a, asOf, cache, also, quota })) return r;
  return null;
}

// Whether run `r` ran failure `f` and passed it: every job of its name (`same` maps a job's name to the job it counts as)
// ended passed or skipped, one at least passed, and, for a test, a passing job's log shows the test passing (passedIn); for a
// job's own failure, its failing step ran and passed. A cancelled job, or a run that didn't run the test, is no pass. A
// closing job (skipsOncePassed) is passed by a green run that skipped it.
export const ranAndPassed = async (repo, r, f, opts) => (await passIn(repo, r, f, opts)) === "passed";
// "passed", "skipped" (every job of its name skipped: one that runs only on push, in a dispatched run) or "missing".
// `also`: the other failures being judged against the same run, answered from the same log read and kept in cache.passes,
// so a log streams once however many failures ask of it.
async function passIn(repo, r, f, { a, asOf = null, cache = null, same = (n) => n, also = [], quota = false }) {
  // Always the latest attempt's jobs: markPartial may have left a run's previous attempt in r.jobs.
  let jobs = await allJobs(a, cache, repo, r);
  if (asOf) jobs = jobs.map((j) => (j.completed_at && ms(j.completed_at) > ms(asOf) ? { ...j, status: "in_progress", conclusion: null } : j));
  const js = jobs.filter((j) => same(jobKey(j.name)) === same(f.job));
  if (js.length && js.every((j) => j.status === "completed" && j.conclusion === "skipped")) return f.gate && r.conclusion === "success" && jobs.every((j) => j.status === "completed") ? "passed" : "skipped";
  if (!js.length || !js.every((j) => j.status === "completed" && ["success", "skipped"].includes(j.conclusion)) || !js.some((j) => j.conclusion === "success")) return "missing";
  const passed = js.filter((x) => x.conclusion === "success");
  if (!f.test && f.step) await jobSteps(a, passed);
  if (!f.test) return !f.step || passed.some((j) => (j.steps ?? []).some((s) => s.name === f.step && s.conclusion === "success")) ? "passed" : "missing";
  return (await logShowsPass(repo, passed, f, { a, cache, quota, also: also.filter((x) => same(x.job) === same(f.job)) })) ? "passed" : "missing";
}
// The rule passedInAll reads a log by, in each cache.passes key, so a verdict kept under another rule is read again: before
// #633 a list judge's row proved a case whatever its counts, so a `true` kept then may be a skip; before #636 a sibling's
// failure with no row, or a row with a blank count, did too (rule 2); before #648 a header with a blank cell wasn't read as
// one, and its rows were read by position, Seconds as Passed (rule 3); before #653 a reporter's bullet that a listed case
// didn't run was read as nothing, so its file's clean row proved it (rule 4). The value stays a boolean
// under a key the old code never reads, so a rollback can't take this rule's `false` for a pass.
const PASS_RULE = 5;
const passKey = (job, f) => `${job}/rule ${PASS_RULE}: ${f.key}`;

// Whether a log of one of `jobs` shows `f`'s test passing (passedInAll), kept per job in cache.passes. `also`: other failures
// of those jobs, answered from the same read. A log that can't be read shows nothing; with `quota`, a refusal for the quota
// ends the tick instead, so a range isn't left unbounded for a tick only because the budget ran out.
async function logShowsPass(repo, jobs, f, { a, cache = null, also = [], quota = false, unread = [] }) {
  for (const j of jobs) {
    let ran = cache?.passes?.[passKey(j.id, f)];
    if (ran === undefined) {
      try {
        const asked = [f, ...also.filter((x) => x.test && x.key !== f.key && cache?.passes?.[passKey(j.id, x)] === undefined)];
        const got = await passedInAll(a.lines(`/repos/${repo}/actions/jobs/${j.id}/logs`), asked);
        ran = got[0];
        if (cache) asked.forEach((x, i) => ((cache.passes ??= {})[passKey(j.id, x)] = got[i]));
      } catch (e) {
        if (quota && isRateLimit(e)) throw e;
        unread.push(j.id);
        ran = false;
      }
    }
    if (ran) return true;
  }
  return false;
}

// Whether a passing job's log ran the failure's test and passed it: node:test's `ok N - <test>`, or, in a log with no TAP,
// a known-failing list's judge's verdict on the test's file (it runs each file whole and names each case it fails, not each
// that passed): its row for the file, beside any failure of another case there. A row proves the case only when, read by its
// table's header (`| File | Passed | Failed | Skipped | Seconds |`, those columns by position where the log has none), it
// counts a pass, no skip and no failure the judge didn't name in that file (#633): `| <file> | 1 | 0 | 1 | 12 |` may be
// another case's pass beside this one's skip. A row under a header without those columns, one that doesn't fit its header,
// or one with a count the rule doesn't know (a todo) or a blank one proves nothing, and nor does a sibling's failure beside
// such a row or with no row at all (#636). Any other mention of the file is no pass (#629): a reporter's line for the file
// around another case's pass, or a list of the
// cases selected to run, says nothing of whether this case ran. Never when the log skips the test: `# SKIP` or `# TODO` on its
// line, or its name or file in a "Not run:" list, or a reporter's bullet that the case was listed but didn't run (DIDNT_RUN,
// #653); nor when a judge failed it, failed the file without naming its cases, or
// failed a case of a file listed whole. Where the log says which file a passing case is in (a `# Subtest: <path>` around it,
// or a `location:` under it), it must be the failure's file: another file's case of the same name is no pass.
export async function passedIn(lines, f) {
  return (await passedInAll(lines, [f]))[0];
}

// A known-failing list's reporter's bullet for one case it lists that didn't run: `- Listed but didn't run (renamed or gone),
// so take it off <list>: <file>:<test> (<issue>)` (a WebKit window-test reporter's), with either apostrophe, whatever the list.
const DIDNT_RUN = /^\s*(?:##\[\w+\])?\s*[-*]\s+Listed but didn['’]t run\b.*?,\s*so take it off .+?:\s+(\S+?\.(?:test|spec)\.[cm]?[jt]sx?):(.+?)\s+\([^()]+\)\s*$/i;

// A list judge's table: a header's count columns by name, and a row's counts read by them. A header is a row of names
// (no numbers, not a `| --- |` rule), some of them maybe blank (#648: `| File | Seconds | Passed | Failed |  |` wasn't read as
// a header, so its row was read by position); a blank or unknown column's nonzero count makes a row unknown. Without a
// header, a row is read as `| File | Passed | Failed | Skipped | Seconds |`, and one of another width proves nothing.
const TABLE_ROW = /^\s*\|(.*)\|\s*$/;
const COUNT = { passed: /^pass(?:ed|es)?$/i, failed: /^fail(?:ed|ures|s)?$/i, skipped: /^skip(?:ped|s)?$/i, total: /^total$/i, time: /^(?:s|secs?|seconds|ms|time|duration)(?:\s*\((?:s|ms)\))?$/i };
function tableHeader(line) {
  const m = TABLE_ROW.exec(line);
  if (!m) return null;
  const cells = m[1].split("|").map((c) => c.trim());
  if (cells.some((c) => /^\d+(?:\.\d+)?$/.test(c)) || cells.filter(Boolean).every((c) => /^:?-+:?$/.test(c)) || cells.slice(1).every((c) => !c)) return null;
  const at = {};
  cells.slice(1).forEach((c, i) => {
    const kind = Object.keys(COUNT).find((k) => COUNT[k].test(c)) ?? `other ${i}`;
    if (!(kind in at)) at[kind] = i;
    else at[`other ${i}`] = i;
  });
  return { width: cells.length, at, known: ["passed", "failed", "skipped"].every((k) => k in at) };
}
const POSITIONAL = { width: 5, at: { passed: 0, failed: 1, skipped: 2, time: 3 }, known: true };
// A row's { passed, failed, skipped }, or null when the header doesn't say them.
function rowCounts(nums, header) {
  const h = header ?? POSITIONAL;
  if (!h.known || nums.length + 1 !== h.width) return null;
  const n = Object.fromEntries(Object.entries(h.at).map(([k, i]) => [k, nums[i]]));
  if (["passed", "failed", "skipped"].some((k) => !Number.isFinite(n[k]))) return null;
  if (Object.keys(n).some((k) => k.startsWith("other") && n[k] !== 0)) return null;
  if ("total" in n && n.total !== n.passed + n.failed + n.skipped) return null;
  return { passed: n.passed, failed: n.failed, skipped: n.skipped };
}

// passedIn for several failures in one pass over the log: a log streams once however many failures it answers, as a red main
// with 183 failures read the same passing job's log once a failure, 67 log reads in one tick (2026-12-06).
export async function passedInAll(lines, fs) {
  const states = fs.map((f) => {
    // A Windows shard's paths use backslashes; a file matches whole, or after a "/" (subtest/x.test.ts isn't test/x.test.ts).
    const test = String(f.test).replace(/\\/g, "/");
    const file = f.file ? f.file.replace(/\\/g, "/") : null;
    const isFile = (p) => Boolean(file) && (p === file || p.endsWith(`/${file}`));
    const names = file ? new RegExp(`(?:^|[^\\w.-])${file.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\w/-]|\\.\\w)`) : null;
    return { test, file, isFile, names, ok: false, tap: false, judged: false, unproven: false, skipped: false, notRun: false, found: false, around: null, rows: [], siblings: new Set() };
  });
  let header = null;
  for await (const raw of lines) {
    const line = String(raw).replace(STAMP, "").replace(ANSI, "").replace(/\r$/, "").replace(/\\/g, "/");
    const notRunHead = /^\s*Not run\b.*:/i.test(line), indented = /^\s{2,}\S/.test(line);
    const sub = /^(\s*)# Subtest: (\S*\/\S+\.[cm]?[jt]sx?)\s*$/.exec(line);
    const loc = /^\s*location: '(.+?)(?::\d+){0,2}'/.exec(line);
    const t = /^(\s*)(?:not )?ok \d+ - (.+?)(\s+#\s.*)?$/.exec(line);
    const ends = Boolean(t) || /^\s*\.\.\.\s*$/.test(line), skip = /#\s*(SKIP|TODO)\b/i.test(line);
    const row = /^\s*\|\s*([^|\s]+)\s*\|(?:\s*\d*\s*\|)+\s*$/.exec(line), listed = LISTED_LINE.exec(line), gone = DIDNT_RUN.exec(line);
    header = tableHeader(line) ?? header;
    // A blank count is unknown, not 0 (#636's review): the row proves nothing.
    const counts = row ? rowCounts(line.trim().slice(1, -1).split("|").slice(1).map((c) => (c.trim() ? Number(c) : NaN)), header) : null;
    for (const s of states) {
      // Only this file's case: a bullet for a sibling, or for another file's case of the same name, says nothing of this one.
      if (gone && s.isFile(gone[1]) && gone[2].trim() === s.test) s.skipped = true;
      if (notRunHead) {
        s.notRun = true;
        continue;
      }
      if (s.notRun && !indented) s.notRun = false;
      if (s.notRun) {
        if (line.includes(s.test) || s.names?.test(line)) s.skipped = true;
        continue;
      }
      if (skip && line.includes(s.test)) s.skipped = true;
      if (sub) s.around = { indent: sub[1].length, file: sub[2] };
      if (s.found && loc && s.file && !s.isFile(loc[1])) s.found = false;
      if (ends) {
        s.ok ||= s.found;
        s.found = false;
      }
      if (row && s.isFile(row[1])) {
        s.judged = true;
        s.rows.push(counts);
      }
      // The judge failed this case, or a case of the file this failure is (one listed whole): no pass. A whole file's failure
      // ("<file>, which ...: 2 subtests failed") may hide a case it doesn't name, so it leaves the file's cases unproven.
      if (listed && s.isFile(listed[2])) {
        const whole = s.test === s.file;
        if (whole || listed[3]?.trim() === s.test) s.skipped = true;
        else if (listed[3]) {
          s.judged = true;
          s.siblings.add(listed[3].trim());
        } else s.unproven = true;
      }
      if (!t) continue;
      s.tap = true;
      if (s.around && t[1].length <= s.around.indent) s.around = null;
      s.found = !line.trimStart().startsWith("not") && t[2].trim() === s.test && !t[3] && (!s.around || !s.file || s.isFile(s.around.file));
    }
  }
  // Each row of the file must count a pass, no skip, and no more failures than the judge named of other cases there, and there
  // must be one: a sibling's failure alone says the file ran, not that this case passed (#636: `[].every` was true).
  const rowsProve = (s) => s.rows.length > 0 && s.rows.every((n) => n && n.passed >= 1 && n.skipped === 0 && n.failed <= s.siblings.size);
  return states.map((s) => !s.skipped && (s.ok || s.found || (!s.tap && s.judged && !s.unproven && rowsProve(s))));
}

// Why a failure no longer needs its culprit reported, or null: a commit on main since changed the test or a file its failure
// names (changedLater, first-parent commits after the red run with their files). A consuming app, 2026-11-20: two reverts of #4243
// were opened over a test #4252 had already fixed. A later run that passed it settles nothing on its own: a flaky
// regression passes now and then, so that starts a cause check (causeCheck) instead. `spared`: what otherTestsOnly found.
export function settledBy(f, { changedLater = [], spared = new Set() } = {}) {
  const named = new Set(f.roots ?? (f.file ? [f.file] : []));
  const touched = (c) => c.files?.find((x) => named.has(x) && !spared.has(`${c.sha} ${x}`));
  const changed = named.size ? changedLater.find(touched) : null;
  if (changed) return `${changed.pr ? `#${changed.pr}` : short(changed.sha)} (${short(changed.sha)}) changed ${touched(changed)} on main since`;
  return null;
}

// A title with an escape or a placeholder in it isn't the name a log gives.
const TEST_DECLARED = [/^\s*(?:test|it)(?:\.\w+)*\(\s*(["'`])((?:(?!\1)[^\\$])*)\1/, /^\s*(?:[\w@]+\s+)*(?:func|def)\s+(?<name>test\w*)/, /@Test\b.*\bfunc\s+(?<name>\w+)/];
// A test that runs once for each row of a table: its title fills in from the row, and can stand lines below its start.
const TEST_TABLE = /^\s*(?:test|it)(?:\.\w+)*\.each\b/;
const TABLE_TITLE = /[)`]\s*\(\s*(["'`])((?:(?!\1)[^\\])*)\1/;
// A group of tests: a describe block, or a class.
const GROUP_DECLARED = [/^\s*(?:describe|suite)(?:\.\w+)*(?:\(\s*["'`]|\.each\b)/, /^\s*(?:@\w+(?:\((?:[^()]|\([^()]*\))*\))?\s+|\w+\s+)*(?:class|struct|actor|enum)\s+(?<name>\w+)/];
// What can stand above a test and belong to it: a comment, an attribute or a decorator, unless it declares something itself.
const ABOVE_TEST = /^\s*(?:\/\/|\/\*|\*[\s/]|\*$|#\s|@\w(?!.*\b(?:func|var|let|init|class|struct|actor|enum)\b))/;
const indent = (l) => l.match(/^\s*/)[0].length;
// Where what stands above the declaration at `from` begins, an attribute or a decorator over several lines included.
function topOf(lines, from) {
  let top = from;
  while (top > 0) {
    if (ABOVE_TEST.test(lines[top - 1])) {
      top--;
      continue;
    }
    if (!/^\s*[)\]]+\s*$/.test(lines[top - 1]) || indent(lines[top - 1]) !== indent(lines[from])) break;
    let i = top - 2;
    while (i >= 0 && (!lines[i].trim() || indent(lines[i]) > indent(lines[from]))) i--;
    if (i < 0 || indent(lines[i]) !== indent(lines[from]) || !/^\s*@[\w.]+\(/.test(lines[i]) || !ABOVE_TEST.test(lines[i])) break;
    top = i;
  }
  return top;
}
// The last line of what is declared at `from`, by the indentation.
function endOf(lines, from) {
  let to = from;
  for (let i = from + 1; i < lines.length; i++) {
    if (!lines[i].trim()) continue;
    if (indent(lines[i]) > indent(lines[from])) {
      to = i;
      continue;
    }
    const closes = indent(lines[i]) === indent(lines[from]) && /^\s*[)\]}`]/.test(lines[i]);
    if (closes) to = i;
    // A signature over several lines closes before its body opens.
    if (!closes || !/[:{]\s*$/.test(lines[i])) break;
  }
  return to;
}
// The tests a source file declares: each one's name and first and last line, and `top`, where what stands above it begins.
export function testBlocks(lines) {
  return lines.flatMap((l, from) => {
    const top = topOf(lines, from);
    const block = (name, more = {}) => [{ name, called: false, top, from, to: endOf(lines, from), ...more }];
    if (TEST_TABLE.test(l)) {
      const title = TABLE_TITLE.exec(lines.slice(from, endOf(lines, from) + 1).join("\n"))?.[2];
      return title ? block(title, { table: true }) : [];
    }
    const marked = lines.slice(top, from).some((x) => /^\s*@Test\b/.test(x)) ? /^\s*(?:\w+\s+)*func\s+(?<name>\w+)/.exec(l) : null;
    const m = marked ?? TEST_DECLARED.map((re) => re.exec(l)).find(Boolean);
    return m ? block(m.groups?.name ?? m[2], { called: Boolean(m.groups?.name) }) : [];
  });
}
// What a line that opens a describe block or a class calls it.
function groupName(l) {
  const m = GROUP_DECLARED.map((re) => re.exec(l)).find(Boolean);
  return m ? m.groups?.name ?? l.trim() : null;
}
// The groups of tests that aren't in `before`, as testBlocks gives tests. A class with no test in it is a helper.
function newGroups(lines, tests, before) {
  const had = new Set(before.split("\n").map(groupName));
  return lines.flatMap((l, from) => {
    const name = groupName(l);
    if (!name || had.has(name)) return [];
    const to = endOf(lines, from);
    if (!tests.some((t) => t.from > from && t.from <= to)) return [];
    return [{ name, called: name !== l.trim(), top: topOf(lines, from), from, to }];
  });
}
// Whether block `b` is the test a log calls `name`: "it" when its name says so, a table's title standing for each of its rows'
// names; "maybe" when it only could be, which doesn't tell which test failed: a table titled with nothing but placeholders,
// which any name fits, or one whose name is the end of this one, which may begin with its group's.
function declares(b, name) {
  if (!b.table) return b.name === name ? "it" : name.endsWith(b.name) && !/\w/.test(name.at(-b.name.length - 1) ?? "x") ? "maybe" : null;
  const parts = b.name.split(/%[\w#%$]|\$\{[^}]*\}|\$[\w.#]+/).map((x) => x.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  const fits = (from) => new RegExp(`${from}${parts.join("[^]*")}$`).test(name);
  if (parts.some((x) => /\w/.test(x)) && fits("^")) return "it";
  return fits("(?:^|\\W)") ? "maybe" : null;
}
// A test file without its other tests and the groups of them that `before` didn't have, or null when it doesn't declare the
// failing one (`own`), whose lines all stay, as do those of each test in `before` that may be it. Blank lines don't count. A function named like a test that the file also uses is a
// helper, and stays, and so does a class of tests that anything else there names. The setup of a group that was there already
// stays too: it can run around a failing test the group inherits, or leave something behind for one that runs after it.
function withoutOthers(text, own, before = text) {
  const lines = text.split("\n");
  const blocks = testBlocks(lines);
  const had = new Set(testBlocks(before.split("\n")).map((b) => b.name));
  const its = blocks.filter((b) => own(b) === "it" || (own(b) && had.has(b.name)));
  if (!its.some((b) => own(b) === "it")) return null;
  const inside = (b, i) => i >= b.from && i <= b.to;
  const used = (b) => b.called && lines.some((l, i) => (i < b.top || i > b.to) && !blocks.some((o) => o.from === i && o.name === b.name) && new RegExp(`\\b${b.name}\\b`).test(l));
  const others = [...blocks, ...newGroups(lines, blocks, before)].filter((b) => !its.some((o) => inside(b, o.from) || inside(o, b.from)) && !used(b));
  return lines.filter((l, i) => its.some((o) => inside(o, i)) || (l.trim() && !others.some((b) => i >= b.top && i <= b.to))).join("\n");
}
// Which of `changedLater` changed the file failure `f` is in only in its other tests, as "<sha> <file>": they fixed nothing here
// (#1086: a pull request that added two tests to a file silenced a third there that had failed twice and still did). The
// failing test is known by its name, or by the line it failed at in the red commit. When it can't be found, nothing is spared.
// When every line it gives is in a test, a file its step only runs is spared too, unless the culprit is blamed for it (`blamed`).
export async function otherTestsOnly(src, f, changedLater, red, blamed = []) {
  const spared = new Set();
  const read = async (at, path) => (at ? await Promise.resolve(src.read(at, path)).catch(() => null) : null);
  // The name of the test each line it gives in `file` is in.
  const at = async (file) => {
    const spots = (f.spots ?? []).filter((s) => s.replace(/:\d+$/, "") === file).map((s) => Number(s.slice(file.length + 1)) - 1);
    const blocks = spots.length ? testBlocks(((await read(red, file)) ?? "").split("\n")) : [];
    return spots.map((n) => blocks.find((b) => n >= b.top && n <= b.to)?.name);
  };
  const ran = f.names ? (f.roots ?? []).filter((x) => !f.names.includes(x) && !blamed.includes(x)) : [];
  const later = changedLater.flatMap((c) => ran.filter((x) => c.files?.includes(x)).map((x) => `${c.sha} ${x}`));
  if (later.length) {
    const tests = [];
    for (const file of new Set(f.spots.map((s) => s.replace(/:\d+$/, "")))) tests.push(...(await at(file)));
    if (tests.every(Boolean)) for (const x of later) spared.add(x);
  }
  for (const file of new Set(f.names ?? f.roots ?? (f.file ? [f.file] : []))) {
    const changes = changedLater.filter((c) => c.files?.includes(file));
    if (!changes.length) continue;
    // A failure of a whole file is named by its path, and could be any of its tests'.
    let own = f.test && f.test !== f.file && file === f.file ? (b) => declares(b, f.test) : null;
    if (!own) {
      const names = await at(file);
      if (names.length && names.every(Boolean)) own = (b) => names.includes(b.name) && "it";
    }
    if (!own) continue;
    for (const c of changes) {
      const [before, after] = [await read(c.parent, file), await read(c.sha, file)];
      if (typeof before !== "string" || typeof after !== "string" || before === after) continue;
      const rest = withoutOthers(before, own);
      if (rest !== null && rest === withoutOthers(after, own, before)) spared.add(`${c.sha} ${file}`);
    }
  }
  return spared;
}

const FLAKE_REASON = "passed when its workflow was dispatched at the same commit: a flake";

// What a culprit is left with once main's own failures are dropped must itself have reproduced: one that did and was
// dropped confirms nothing about the rest. Null when it did; else a flake (every one passed at the same commit) or a wait.
// Tandem, #7976 reverted #7963 for a WebKit test that passed when the burst ran again at its commit, because two of its
// other failures failed there again and were then found failing on main before it.
export function reproducedNow(c) {
  if ((c.failures ?? []).some((x) => x.confirmed)) return null;
  if ((c.failures ?? []).every((x) => x.flake)) return { action: "flake", reason: FLAKE_REASON };
  return { action: "wait", reason: unreproduced(c) };
}
// The least time a failure seen once, and never run again, keeps main red before it is reported: a repository with
// "minRedMinutes": 0 acts at once on what is confirmed, and this isn't.
const UNPROVEN_MINUTES = 60;
// How many newer runs are read for a pass before a failure no run judged is reported: a busy main cancels several in a row.
const PASS_LOOK = 20;
const unreproduced = (c) => {
  const again = (c.failures ?? []).find((x) => x.rerunning)?.rerunning;
  return again ? `not yet reproduced: ${again.html_url} is being run again at ${short(again.head_sha)}, and that attempt or the verify run at the same commit decides` : "not yet reproduced: the verify run at the same commit decides";
};

// How a failure of `run` failed again: "same" when it failed in each of the run's last two finished tries, "other" when the try
// before failed on something else, "infra" when infrastructure stopped it, false when its job didn't run again or the try before didn't fail. While a newer try is
// going, or was cancelled, those are the two before it (markPartial judges the run by them).
export async function failedTwice(repo, run, { a, cache = null, files, read }) {
  const tries = run.run_attempt ?? 1;
  const last = run.status === "completed" && (["failure", "timed_out"].includes(run.conclusion) || run.failedAgain) ? tries : tries - 1;
  if (last < 2) return () => false;
  const jobs = await allJobs(a, cache, repo, run, { attempt: last - 1 });
  if (!jobs.some((j) => ["failure", "timed_out"].includes(j.conclusion))) return () => false;
  const before = (await runFailures(repo, { ...run, jobs }, { a, files, cache, read })).failures ?? [];
  const now = run.jobs ?? (await allJobs(a, cache, repo, run));
  // Only some jobs run again in a re-run of failed jobs, and GitHub lists the rest again with their old start.
  const ranAgain = (name) => now.some((j) => jobKey(j.name) === name && j.conclusion !== "success" && !jobs.some((b) => b.name === j.name && b.started_at && b.started_at === j.started_at));
  return (f) => {
    const its = f.jobs ?? [f.job];
    if (!its.some(ranAgain)) return false;
    return before.some((b) => b.key === f.key || ((b.unread || f.unread) && (b.jobs ?? [b.job]).some((j) => its.includes(j)))) ? "same" : before.length ? "other" : "infra";
  };
}

// Per culprit: { action: "report" | "wait" | "skip" | "flake" | "known" | "issue", reason }.
// `unproven`: GitHub refuses to run the workflow again at that commit, so no run will ever confirm it, and why it's reported
// all the same once main has been red long enough.
export function decide(c, { later = [], openPrs = [], minutes, minRedMinutes, changedLater = [], namedOnly = false, unproven = null }) {
  const landed = fixLanded(later, c.pr, c.ownRuns);
  if (landed) return { action: "skip", reason: `${short(landed.sha)} on main since names #${c.pr} or a run only it failed: ${landed.subject}` };
  // A failure blamed on the job's setup, or on a file its message names, is settled by a later change to that setup or file too.
  const also = (x) => (x.blame?.setup ? x.failure.setup ?? [] : x.blame?.message ? (x.blame.ties ?? [x.blame]).map((t) => t.file) : []);
  const settled = (c.failures ?? []).map((x) => settledBy(also(x).length ? { ...x.failure, roots: [...(x.failure.roots ?? []), ...also(x)] } : x.failure, { changedLater, spared: x.spared }));
  if (settled.length && settled.every(Boolean)) return { action: "skip", reason: settled.join("; ") };
  const open = fixPrOpen(openPrs, { number: c.pr }, c.sha) ?? fixForFailure(openPrs, (c.failures ?? []).map((x) => x.failure).filter(Boolean));
  if (open) return { action: "skip", reason: `a fix PR is already open (#${open.number})` };
  if (!c.confirmed && c.flake) return { action: "flake", reason: FLAKE_REASON };
  if (!c.confirmed && !unproven) return { action: "wait", reason: unreproduced(c) };
  if (minutes < minRedMinutes) return { action: "wait", reason: `red for ${minutes}m, under ${minRedMinutes}m` };
  // namedOnly (a repository's revertOnlyNamed): reported only when its range is that one pull request (a bisect or a single
  // merge named it); one picked among several by what it changed gets an issue for its lane instead. Tandem, 2026-11-24:
  // #5333 reverted #5289 over Windows failures #5289 didn't cause, picked from a range of several.
  // Named alone, too: a failure that names a file only this pull request in the range changed (coordinator ruling, Tandem,
  // 2026-11-25: #5789 added a product name to engine/crates/agents/tests/rules.rs, which test/product-names.test.ts names,
  // in a range of two, and got an issue rather than a revert).
  // Only a reproduced failure counts here: one that failed once is no evidence yet, so it names no one alone.
  const alone = (x) => (x.prs ?? 1) <= 1 || (x.blame?.distance === 0 && x.blame?.pr === c.pr && (x.blame?.ties?.length ?? 1) === 1);
  const sure = (c.failures ?? []).filter((x) => x.confirmed);
  const shared = sure.find((x) => (x.prs ?? 1) > 1);
  if (namedOnly && shared && !sure.some(alone)) return { action: "issue", reason: `#${c.pr} was picked from ${shared.prs} pull requests in the range (${shared.blame?.how ?? "by what it changed"}), not named alone` };
  return { action: "report", reason: "reproduced" };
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

// One read of a workflow's runs a tick (per API object `a`) serves every range. It takes the newest 100 that GitHub didn't
// skip whole, over as many pages as they fill: skipped runs decide nothing, and 99 of them hid an earlier failure (#1076).
// Every range ends at the same `to`, so a list cut at 100 holds the newest 100 of any older range too, and a list that isn't
// cut holds every run since its start. The first read reaches `margin` further back, for the ranges older than the first.
const tickLists = new WeakMap();
async function runsFrom(a, path, from, to, margin) {
  const lists = tickLists.get(a) ?? tickLists.set(a, new Map()).get(a);
  const key = `${path}|${to}`;
  let kept = lists.get(key);
  if (kept && kept.from > from && !(await kept.list.catch(() => null))?.cut) kept = null;
  if (!kept) {
    const start = from - margin;
    const range = encodeURIComponent(`${new Date(start).toISOString()}..${new Date(to).toISOString()}`);
    const [base, query] = path.split("?");
    const entry = { from: start, list: (async () => {
      const runs = [], seen = new Set();
      for (let page = 1; ; page++) {
        const p = `${base}?per_page=100&created=${range}&${query}${page === 1 ? "" : `&page=${page}`}`;
        const batch = (await a.get(p)).workflow_runs ?? [];
        // A run listed late moves one already read onto the next page: it's counted once.
        const fresh = batch.filter((r) => !seen.has(r.id));
        for (const r of fresh) {
          seen.add(r.id);
          if (r.conclusion !== "skipped") runs.push(r);
        }
        if (runs.length >= 100 || batch.length < 100 || !fresh.length) return { runs: runs.slice(0, 100), cut: runs.length >= 100 };
      }
    })() };
    entry.list.catch(() => lists.get(key) === entry && lists.delete(key));
    lists.set(key, (kept = entry));
  }
  return (await kept.list).runs.filter((r) => ms(r.created_at) >= from);
}

// Main's red runs of the run's workflow from `hours` before `before` until `until`, newest first, that `keep` admits (by
// default push runs created before `before`; beforeTree: at a commit before the suspect's tree), at most `max`, with their
// failures: [{ run, keys, failures }]. With `bisect`, its runs on a bisect branch are read too. A bursting workflow bisects
// and passes in between, so its red at an older commit is often a run created after the range began (a consuming app,
// 2026-11-28: a window test family failed main's bursts at three commits before a pull request's tree, and that pull
// request was blamed for it twice). A red run judged on a bisect branch reads them as a push run does.
export async function earlierReds(repo, run, before, { a, files, cache = null, src = null, hours = KNOWN_HOURS, max = KNOWN_RUNS, until = before, bisect = false, keep = null, history = null }) {
  const from = ms(before) - hours * 3600000;
  const to = Math.max(ms(until), ms(before));
  const admit = keep ?? ((r) => r.event === "push" && ms(r.created_at) < ms(before));
  const base = `/repos/${repo}/actions/workflows/${run.workflow_id}/runs`;
  const fromHistory = (event) => {
    const h = history?.rawByWf?.get(`${run.workflow_id}|${event}`);
    if (!h) return null;
    const same = h.runs.filter((r) => r.workflow_id === run.workflow_id);
    const inRange = same.filter((r) => ms(r.created_at) <= to);
    const oldest = h.reach ?? same.at(-1)?.created_at;
    const covers = h.complete || (oldest != null && ms(oldest) <= from) || inRange.filter((r) => r.conclusion !== "skipped").length >= 100;
    return covers ? inRange.filter((r) => ms(r.created_at) >= from) : null;
  };
  const list = [
    ...(fromHistory("push") ?? (await runsFrom(a, `${base}?branch=main&event=push`, from, to, hours * 3600000))),
    ...(bisect ? (fromHistory("workflow_dispatch") ?? (await runsFrom(a, `${base}?event=workflow_dispatch`, from, to, hours * 3600000))).filter((r) => String(r.head_branch ?? "").startsWith(BISECT)) : []),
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

// A list of open issues at `path`, read once a tick (`lists`: path -> its read, check's own) by every report and issue that
// looks in it for one already open, so N culprits read it once, not N times. The tick's own write of an issue clears them
// (`lists.clear()`, before it is sent), so the next look reads again and finds it. Without `lists`, a read of its own.
// Never for `made` (its read must be new each time it looks). Every page of it, each an issue with its number, title and
// body (wholeList); one that can't be told throws Unlisted, and the issue waits for a tick that can tell (#643: a `null`
// read as no issue open opened a second report).
const openList = async (a, path, lists) => {
  const read = () => wholeList((p) => a.get(p), path, isIssue);
  let got;
  if (!lists) got = await read();
  else {
    if (!lists.has(path)) {
      const p = Promise.resolve(read());
      lists.set(path, p);
      p.catch(() => lists.get(path) === p && lists.delete(path));
    }
    got = await lists.get(path);
  }
  if (!got) throw unlisted(`${path.split("/")[2]}/${path.split("/")[3]}'s open issues`, path);
  return got;
};

// Posts the evidence on the pull request it didn't report, once per pull request.
export async function postKnown(repo, c, reasons, { run, apply, a = api, log = console.log }) {
  const body = [
    `${KNOWN_MARKER} main's \`${run.name}\` went red (${run.html_url}) and blamed #${c.pr}, but none of its failures is #${c.pr}'s:`,
    "",
    ...c.failures.map((x, i) => `- ${x.failure.test ? `\`${x.failure.test}\` (${x.failure.file ?? x.failure.jobs.join(", ")})` : `job \`${x.failure.job}\`${x.failure.step ? `, step "${x.failure.step}"` : ""}`}: ${reasons[i]}.`),
    "",
    "So #" + c.pr + " isn't reported as its cause. A failure in what it changed, or one main never had before, still is.",
  ].join("\n");
  log(`  ${apply ? "" : "would "}post the evidence on #${c.pr}`);
  if (!apply) return;
  const path = `/repos/${repo}/issues/${c.pr}/comments?per_page=100`;
  const had = await wholeList((p) => a.get(p), path, isComment);
  if (!had) throw unlisted(`#${c.pr}'s comments`, path);
  if (had.some((m) => m.body.includes(KNOWN_MARKER))) return log(`  #${c.pr} already has it`);
  await a.post(`/repos/${repo}/issues/${c.pr}/comments`, { body }, { made: commentSince(a, repo, c.pr, Date.now(), KNOWN_MARKER, run.html_url) });
}

// A declined report's line for the flake issue: the culprit it spared, the test, and the runs that failed and passed it.
export const flakeLine = (pr, x, run) =>
  `#${pr}: ${x.failure.test ? `\`${x.failure.test}\` (${x.failure.file ?? x.failure.jobs.join(", ")})` : `job \`${x.failure.job}\`${x.failure.step ? `, step "${x.failure.step}"` : ""}`} failed in main's \`${run.name}\` (${x.first.html_url}) and passed when ${x.verify?.html_url ?? "its workflow"} ran at the same commit (${short(x.first.head_sha)})`;

// The repository's one open issue for declined reports (cfg.flakeIssue: { title, labels }), found by title: a new line is
// added to its body, never a comment per tick; opened when none is open. Closing it once its flakes are fixed starts the next.
export async function flakeIssue(repo, { title, labels = [] }, lines, { apply, a = api, log = console.log, lists = null }) {
  const q = labels.length ? `&labels=${encodeURIComponent(labels.join(","))}` : "";
  const open = apply ? await openList(a, `/repos/${repo}/issues?state=open&per_page=100${q}`, lists) : [];
  const had = open.filter((i) => i.title === title && !i.pull_request).sort((x, y) => x.number - y.number)[0];
  const body = String(had?.body ?? "");
  const fresh = [...new Set(lines)].filter((l) => !body.includes(l));
  if (!fresh.length) return log(`  the flake issue #${had.number} already lists them`);
  log(`  ${apply ? "" : "would "}${had ? `add ${fresh.length} to the flake issue #${had.number}` : `open the flake issue "${title}"`}`);
  if (!apply) return;
  const items = fresh.map((l) => `- ${l}`).join("\n");
  lists?.clear();
  if (had) return a.patch(`/repos/${repo}/issues/${had.number}`, { body: `${body.trimEnd()}\n${items}` });
  const head = `Auto-revert didn't report these pull requests as main's culprits: each failure passed when its workflow ran again at the same commit, or failed without the pull request too. Each is a flake to fix, by its test's owner. ${FLAKE_MARKER}`;
  await a.post(`/repos/${repo}/issues`, { title, body: `${head}\n\n${items}`, labels }, { made: openIssue(a, repo, title, FLAKE_MARKER, q) });
}
export const FLAKE_MARKER = "Written by tools/red-main/auto-revert.mjs in ourostack/.github.";

export const SUSPECT_MARKER = "Opened by tools/red-main/auto-revert.mjs in ourostack/.github instead of a revert:";
// One open issue per suspect pull request, for its lane: what failed, the range, and why it wasn't reported as the cause.
// The other pull requests tied with suspect `c` for its failures, as lines for its issue. A failure in `before` (keys that
// failed at its parent too) is older than it, so only the older ones are named for that. suspectIssue passes the suspect with
// only the failures that were judged (`judged`): one main already had names nobody.
export function otherSuspects(c, before = []) {
  const older = new Map();
  const tied = new Map();
  for (const x of c.failures) {
    // Ties are newest first.
    const ties = x.blame?.ties ?? [];
    const at = ties.findIndex((t) => t.pr === c.pr);
    if (at < 0) continue;
    const was = before.includes(x.failure.key);
    for (const t of was ? ties.slice(at + 1) : ties) if (t.pr !== c.pr) (was ? older : tied).set(t.pr, t);
  }
  const list = (m) => [...m.values()].slice(0, 10).map((t) => `#${t.pr}`).join(", ") + (m.size > 10 ? ` and ${m.size - 10} more` : "");
  return [
    ...(older.size ? [`Look at these first: ${list(older)}. A failure above was already there just before #${c.pr}, and they are older and as close to it.`] : []),
    ...(tied.size ? [`As close to a failure above as #${c.pr}, and not checked on their own for it: ${list(tied)}.`] : []),
  ];
}

export async function suspectIssue(repo, c, reason, { run, before = [], judged = c, apply, log = console.log, a = api, lists = null }) {
  const title = `Main red: #${c.pr} is one suspect of several for main's ${run.name}`;
  log(`  ${apply ? "" : "would "}open issue "${title}"`);
  if (!apply) return null;
  const open = await openList(a, `/repos/${repo}/issues?state=open&per_page=100`, lists);
  if (open.some((i) => String(i.body ?? "").includes(SUSPECT_MARKER) && i.title === title)) return log(`  already open`);
  const lines = c.failures.map((r) => `- ${r.failure.test ? `\`${r.failure.test}\` (${r.failure.file ?? r.failure.jobs.join(", ")})` : `job \`${r.failure.job}\``}: first failed in ${r.first.html_url} (${short(r.first.head_sha)}), passed in ${r.base.html_url} (${short(r.base.head_sha)}); ${r.prs} pull requests between.`);
  const body = [`Main's \`${run.name}\` is red (${run.html_url}). ${reason}, so it is not reported as the cause.`, "", ...lines, "", ...otherSuspects(judged, before).flatMap((l) => [l, ""]), `#${c.pr}'s lane: check whether it's yours, and fix it forward. ${SUSPECT_MARKER}`].join("\n");
  lists?.clear();
  const made = await a.post(`/repos/${repo}/issues`, { title, body }, { made: openIssue(a, repo, title, SUSPECT_MARKER) });
  log(`  opened ${made?.html_url ?? "the issue"}`);
  return made;
}

// --- GitHub ----------------------------------------------------------------------------------------------------------

const run = promisify(execFile);
// A new issue (for a suspect picked from several) uses ISSUE_TOKEN when set: the caller's own GITHUB_TOKEN with issues: write.
// A fine-grained GH_TOKEN without Issues was refused with HTTP 403 ("Resource not accessible by personal access token",
// Tandem, 2026-11-26), and no issue was opened. Comments stay GH_TOKEN's: each is on a pull request (the evidence on one
// that stays, a report on a culprit), which the caller's token, with pull-requests: read, was refused with HTTP 403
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
// GitHub's own transient failures (5xx, a reset connection) are tried again 5, 20 and 60 s on: a consuming app's run
// went red on 2026-12-15 when a 503 outlasted one try 5 s on.
const FAULT = /HTTP 5\d\d|ECONNRESET|ETIMEDOUT|EOF/;
export async function overFaults(once, sleep = (ms) => new Promise((r) => setTimeout(r, ms))) {
  for (const wait of [5000, 20000, 60000]) {
    try {
      return await once();
    } catch (e) {
      if (!FAULT.test(e.message)) throw e;
    }
    await sleep(wait);
  }
  return once();
}
// A write's fault may come after GitHub made it (its answer lost to an EOF or a reset, or a 5xx past the commit): sent again
// blindly, it opened a second issue or fired a second dispatch (#630). So only a read, or a write a repeat can't make twice
// (a branch made or deleted: GitHub refuses the second, and its callers take that as done), is tried again over a fault.
// Another write is sent again only with `made`, a read that finds what it makes (a dispatch's run on its branch, an issue by
// its title and marker, a comment by its marker): looked for after the waits a read would take (5, 20 and 60 s); what it
// finds is the answer. It is sent again only once nothing was made is proved: a well-formed list without it, read twice a
// wait apart, as GitHub may not list a write it made a moment ago (#637: a dispatch's run missing from the first read, then
// listed, was fired twice). A lookup that is malformed (`{}`, `null`) or unread proves nothing (#637: read as an empty list,
// it sent a second issue and a second dispatch). Without `made`, or when the lookup can't tell, its error is thrown, said
// to be of unknown outcome, and the next tick's reads find what it made before anything is written again. A rate limit's
// refusal made nothing, so any call is sent again after the reset.
const READS = new Set(["GET", "QUERY"]);
const SAME_TWICE = /\/git\/refs(\/heads\/.+)?$/;
const unknown = (e) => ((e.message = `${e.message} (outcome unknown: a write isn't sent again blindly)`), e);
async function reconciled(once, made, sleep = (ms) => new Promise((r) => setTimeout(r, ms))) {
  const waits = [5000, 20000, 60000];
  for (;;) {
    try {
      return await once();
    } catch (e) {
      if (!FAULT.test(e.message)) throw e;
      if (!made) throw unknown(e);
      for (let absent = 0; absent < 2; absent++) {
        if (!waits.length) throw unknown(e);
        await sleep(waits.shift());
        let seen;
        try {
          seen = await made();
        } catch {
          throw unknown(e);
        }
        if (seen?.state === "found") return seen.value;
        if (seen?.state !== "absent") throw unknown(e);
      }
    }
  }
}
// One call (`once`) tried again over server or connection faults (a read, or a write as above), and once more after a rate
// limit's reset. A write's refusal that comes after one of its tries faulted is marked `afterFault`: the faulted try may
// have made what the refusal finds there (a branch made, its answer lost, then "Reference already exists"), which a
// refusal of the first try can't be.
async function retried(method, path, send, { sleep, wait = (e) => untilReset(e, quota(method, path)), made = null } = {}) {
  let faulted = false;
  const once = READS.has(method) ? send : async () => {
    try {
      return await send();
    } catch (e) {
      if (FAULT.test(e.message)) faulted = true;
      else if (faulted) e.afterFault = true;
      throw e;
    }
  };
  const five = () => (READS.has(method) || SAME_TWICE.test(path) ? overFaults(once, sleep) : reconciled(once, made, sleep));
  try {
    return await five();
  } catch (e) {
    if (!(await wait(e))) throw e;
    return five();
  }
}
// The REST and GraphQL calls over `send` (http1: gh api), each tried again as retried says; a write may name `made`. `sleep`
// and `wait` (the rate limit's) are the tests'.
export const transport = (send, opts = {}) => (method, path, body, { made = null } = {}) => retried(method, path, () => send(method, path, body), { ...opts, made });
const http = transport((method, path, body) => http1(method, path, body));
// What a write made, found by a read once its answer is lost (`made`, above): { state: "found", value }, "absent" (a
// well-formed list with no match) or "unknown" (anything else; a read that throws is unknown too). Well formed (#643): an
// array whose every record has the fields the match reads (`valid`), short of its page (`per`: a full page with no match
// may hold it on the next), and as long as its `total` (a run list's total_count) when that is given. A run's or comment's
// clock may be GitHub's, a little off this one's: a minute's slack.
const SLACK_MS = 60_000;
export const lookedUp = (list, match, { valid = (x) => x != null && typeof x === "object", per = Infinity, total } = {}) => {
  if (!Array.isArray(list) || !list.every(valid)) return { state: "unknown" };
  const value = list.find(match);
  if (value) return { state: "found", value };
  if (list.length >= per || (total !== undefined && total !== list.length)) return { state: "unknown" };
  return { state: "absent" };
};
// The open issue titled `title` whose body has `marker` (newest first, as GitHub lists them).
export const openIssue = (a, repo, title, marker, q = "") => async () =>
  lookedUp(await a.get(`/repos/${repo}/issues?state=open&per_page=100${q}`), (i) => !i.pull_request && i.title === title && String(i.body ?? "").includes(marker), { valid: isIssue, per: 100 });
// A comment on issue or pull request `n` since `since` (epoch ms) whose body has every one of `marks`.
export const commentSince = (a, repo, n, since, ...marks) => async () =>
  lookedUp(await a.get(`/repos/${repo}/issues/${n}/comments?per_page=100&since=${new Date(since - SLACK_MS).toISOString()}`), (m) => marks.every((k) => m.body.includes(k)), { valid: isComment, per: 100 });
// A run of workflow `file` dispatched on `ref` since `since` (epoch ms): each listed run with its branch and creation time.
export const dispatchedSince = (a, repo, file, ref, since) => async () => {
  const body = await a.get(`/repos/${repo}/actions/workflows/${file}/runs?event=workflow_dispatch&branch=${encodeURIComponent(ref)}&per_page=5`);
  // A created_at that isn't a date GitHub writes (null, a number, missing, unparseable) is unknown: `new Date(null)` is epoch 0,
  // before the dispatch, so a run listed with it read as "not made yet", and two such reads fired it again (#648).
  const valid = (r) => r != null && typeof r === "object" && isBranch(r.head_branch) && isServiceTime(r.created_at);
  return lookedUp(body?.workflow_runs, (r) => r.head_branch === ref && ms(r.created_at) >= since - SLACK_MS, { valid, per: 5, total: body?.total_count });
};

// A call GitHub refused for its rate limit waits for the quota's reset and is tried once more, when the reset comes before
// `deadline` (the caller's AUTO_REVERT_DEADLINE, epoch ms: its job's time limit); otherwise its error keeps the reset
// (e.reset, epoch ms), so main asks for a run after it. A consuming app, 2026-11-29: its write token's quota was spent for
// 15 minutes while main stayed red.
export async function untilReset(e, { reset, deadline, now = Date.now, sleep = (ms) => new Promise((r) => setTimeout(r, ms)) }) {
  if (!isRateLimit(e)) return false;
  const at = e.resetAt ?? (await reset().catch(() => null));
  if (at === null) return false;
  if (at + 1000 > deadline) {
    e.reset = at;
    return false;
  }
  await sleep(Math.max(0, at + 1000 - now()));
  return true;
}
// When the quota that refused a call comes back (epoch ms), by the refusal's own headers (`gh api -i`): its reset, or a minute
// on for a secondary limit (some calls still left, or no headers). GitHub keeps two core counts for one token, with different
// resets, and /rate_limit shows only one; which one GitHub enforces is not known, so the answer that refused the call decides.
export const resetIn = (out, now = Date.now()) => {
  const [left, reset] = ["remaining", "reset"].map((k) => new RegExp(`^x-ratelimit-${k}:[ \\t]*(\\d+)`, "im").exec(headOf(out)[0])?.[1]);
  return left === "0" && reset ? reset * 1000 : now + 60000;
};
// An answer of `gh api -i` as [its headers, its body].
const headOf = (out) => {
  const [head, ...rest] = String(out ?? "").split(/\r?\n\r?\n/);
  return [head, rest.join("\n\n")];
};
const failed = (method, path, stderr, out, message = "") =>
  Object.assign(new Error(`${method} ${path}: ${ghError(stderr) || String(message).trim().slice(0, 200)}`), { resetAt: resetIn(out) });
// GraphQL's HTTP 200 refusal reaches graphqlData without its headers, so its reset is read from /rate_limit.
const quota = (method, path) => ({
  deadline: Number(process.env.AUTO_REVERT_DEADLINE) || 0,
  reset: async () => {
    const r = JSON.parse((await run("gh", ["api", "rate_limit"], { env: envFor(method, path) })).stdout).resources.graphql;
    return r.remaining > 0 ? Date.now() + 60000 : r.reset * 1000;
  },
});
async function http1(method, path, body) {
  const args = ["api", "-i", "-X", method === "QUERY" ? "POST" : method, path.replace(/^\/graphql$/, "graphql"), ...(body ? ["--input", "-"] : [])];
  const child = run("gh", args, { maxBuffer: 64 * 1024 * 1024, env: envFor(method, path) });
  if (body) child.child.stdin.end(JSON.stringify(body));
  else child.child.stdin.end();
  let out;
  try {
    out = headOf((await child).stdout)[1];
  } catch (err) {
    throw failed(method, path, err.stderr, err.stdout, err.message);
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
  const child = spawn("gh", ["api", "-i", path, "--allow-escape-sequences"], { env: envFor("GET", path), stdio: ["ignore", "pipe", "pipe"] });
  let err = "";
  child.stderr.on("data", (d) => (err += d));
  const done = new Promise((res) => child.on("close", res));
  let head = "";
  let inHead = true;
  for await (const l of createInterface({ input: child.stdout, crlfDelay: Infinity })) {
    if (!inHead) yield l;
    else if (l) head += `${l}\n`;
    else inHead = false;
  }
  if ((await done) !== 0) throw failed("GET", path, err, head);
}
// A run list asked with the ETag it had (`gh api -i`, If-None-Match): GitHub answers 304, which its rate limit doesn't count,
// while the list is unchanged. { notModified } then, else { etag, body }; a fault is tried again as any read is (retried).
export async function getTagged(path, etag, { gh = (args, env) => run("gh", args, { maxBuffer: 64 * 1024 * 1024, env }), retry = (once) => retried("GET", path, once) } = {}) {
  return retry(async () => {
    let out;
    try {
      out = String((await gh(["api", "-i", ...(etag ? ["-H", `If-None-Match: ${etag}`] : []), path], envFor("GET", path))).stdout);
    } catch (err) {
      if (etag && /HTTP 304\b/.test(String(err.stderr))) return { notModified: true };
      throw failed("GET", path, err.stderr, err.stdout, err.message);
    }
    const [head, text] = headOf(out);
    try {
      return { etag: /^etag:[ \t]*(\S[^\r\n]*?)[ \t]*$/im.exec(head)?.[1] ?? null, body: JSON.parse(text) };
    } catch {
      return { etag: null, body: text };
    }
  });
}
export const api = {
  get: (path) => http("GET", path),
  getTagged: (path, etag) => getTagged(path, etag),
  post: (path, body, opts) => http("POST", path, body ?? {}, opts),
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
/** A REST path as its kind of read: the repository, the query and every id or sha left out, so a tick's reads tally by endpoint. */
export const endpointOf = (p) => String(p).replace(/^\/?repos\/[^/]+\/[^/]+\//, "").replace(/\?.*$/, "").replace(/\b[0-9a-f]{40}\b/g, "SHA").replace(/\/\d+(?=\/|$)/g, "/N");

export function counted(a = api) {
  // `by`: each REST read's endpoint and how often, for the summary line: the Actions token's spend, by what spends it.
  const calls = { GET: 0, POST: 0, graphql: 0, query: 0, by: {} };
  const tally = (p) => (calls.by[endpointOf(p)] = (calls.by[endpointOf(p)] ?? 0) + 1);
  return {
    calls,
    get: (p) => (calls.GET++, tally(p), a.get(p)),
    ...(a.getTagged ? { getTagged: (p, e) => (calls.GET++, tally(p), a.getTagged(p, e)) } : {}),
    lines: (p) => (calls.GET++, tally(p), a.lines(p)),
    post: (p, b, o) => (calls.POST++, a.post(p, b, o)),
    put: (p, b) => (calls.POST++, a.put(p, b)),
    patch: (p, b) => (calls.POST++, a.patch(p, b)),
    del: (p) => (calls.POST++, a.del(p)),
    graphql: (q, v) => (calls.graphql++, a.graphql(q, v)),
    query: (q, v) => (calls.query++, a.query(q, v)),
  };
}

/** The run lists a tick reads (actions/runs?…, actions/workflows/<id>/runs?…), asked with their last ETag. */
const RUN_LISTS = /\/actions\/(?:workflows\/[^/]+\/)?runs\?/;
/** How long a run list's ETag and body are kept unread: the commits a tick judges are main's last few hours. */
export const TAGS_KEPT_MS = 3 * 3600_000;
/** The most run lists kept: a judged tick read 23. */
export const TAGS_KEPT = 200;
// What no reader here takes from a run (repository, head_repository, head_commit, actor, triggering_actor: 12.8 of a run's
// 14 KB), left out of the cache.
const HEAVY = ["repository", "head_repository", "head_commit", "actor", "triggering_actor"];
const slim = (body) => (Array.isArray(body?.workflow_runs) ? { ...body, workflow_runs: body.workflow_runs.map((r) => Object.fromEntries(Object.entries(r).filter(([k]) => !HEAVY.includes(k)))) } : body);

/**
 * `a` whose run-list reads go by ETag (cache.etags: path -> { etag, body, at }): a list GitHub hasn't changed since a tick read
 * it answers 304, free of the REST quota, and its kept body stands for it (`calls.free` counts them). A judged tick read 45
 * REST calls, 23 of them run lists, and none was free (2026-12-06). `prune` drops what no tick read for TAGS_KEPT_MS, and the least recently read past TAGS_KEPT.
 */
export function conditional(a, cache, now = Date.now()) {
  if (!cache || !a.getTagged) return a;
  const etags = (cache.etags ??= {});
  a.calls.free ??= 0;
  const get = async (p) => {
    // A list by `created=` names its time, so its URL is new each tick and never answers 304: read as ever, never kept.
    if (!RUN_LISTS.test(p) || /[?&]created=/.test(p)) return a.get(p);
    const kept = etags[p];
    const r = await a.getTagged(p, kept?.etag);
    if (r.notModified && kept) {
      a.calls.free++;
      kept.at = now;
      return structuredClone(kept.body);
    }
    if (r.etag) etags[p] = { etag: r.etag, body: slim(r.body), at: now };
    else delete etags[p];
    return r.body;
  };
  // What no tick read for TAGS_KEPT_MS goes, and past TAGS_KEPT the least recently read.
  const prune = () => Object.entries(etags).sort((x, y) => (y[1].at ?? 0) - (x[1].at ?? 0)).forEach(([k, v], i) => (i >= TAGS_KEPT || now - (v.at ?? 0) > TAGS_KEPT_MS) && delete etags[k]);
  return { ...a, get, prune };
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
    // A commit's whole message (its trailers too).
    async message(sha) {
      return git(at, ["log", "-1", "--format=%B", sha]);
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

// A confirmed culprit is reported, never reverted: one fixes-main issue labelled with its pull request's lane labels and
// assigned to its author (unassigned for a bot or when GitHub won't assign them), and one comment on it linking the issue. The
// lane labels go on either way: agents' pull requests can share one author, so the lane is what says whose it is. An open
// report issue for the culprit, whatever workflow it broke, means it was reported, and neither is said again: a failure it
// doesn't list yet is added to it, once (#1041).
export const REPORT_MARKER = "Reported by tools/red-main/auto-revert.mjs in ourostack/.github";
const LANE = /^lane[:/]/i;
export const reportTitle = (pr, run) => `Main red: #${pr} broke main's ${run.name}`;
const REPORT_MAX = 20;
// A report names only what it earned: a failure that failed again, in main's runs or a verify run, or the one its cause
// check found failing at the culprit and passing before it (`caused`, its key). One that passed when run again is a flake,
// for the flake issue; one that failed once is left out (#12361 listed 14 of those beside its 4 reproduced ones, 2026-12-05).
export function earnedOf(failures, caused = null) {
  const earned = failures.filter((x) => x.confirmed || x.unproven || (caused && x.failure.key === caused)).map((x) => (x.confirmed || x.unproven ? x : { ...x, caused: true }));
  const rest = failures.filter((x) => !x.confirmed && !x.unproven && !(caused && x.failure.key === caused));
  return { earned, flaky: rest.filter((x) => x.flake), once: rest.filter((x) => !x.flake) };
}
// A report's failures, under the range each began in (said once: one red's failures nearly always share it), the reproduced
// ones first, each with its file and job, at most REPORT_MAX.
// A file that failed as a whole (it never loaded, say on Windows) reports its own path, with backslashes, as its test.
const failureName = (f) =>
  f.test && f.file && f.test.replace(/\\+/g, "/") === f.file ? `\`${f.file}\` as a whole` : f.test ? `\`${f.test}\`${f.file ? ` in \`${f.file}\`` : ""}` : `job \`${f.job}\`${f.step ? `, step "${f.step}"` : ""}`;
const UNREAD = "; its log couldn't be read";
// What a report past REPORT_MAX leaves out, kept in it unseen, so a later tick knows a new failure from one left out (#1041).
const nameHash = (f) => createHash("sha256").update(failureName(f)).digest("hex").slice(0, 10);
export function reportLines(c) {
  const at = (r) => `[${short(r.head_sha)}](${r.html_url})`;
  const groups = new Map();
  const sorted = [...c.failures].sort((x, y) => Number(Boolean(y.confirmed)) - Number(Boolean(x.confirmed)));
  for (const r of sorted.slice(0, REPORT_MAX)) {
    const k = `${r.first.id}|${r.base?.id ?? ""}`;
    groups.set(k, [...(groups.get(k) ?? []), r]);
  }
  const out = [];
  for (const rs of groups.values()) {
    const { first, base, prs = 1 } = rs[0];
    const these = rs.length === 1 ? "this failure points" : "these failures point";
    const range = prs === 1 ? `, and #${c.pr} is the one pull request between:` : `. Of the ${prs} pull requests between, ${these} to #${c.pr}:`;
    out.push("", base ? `First failed at ${at(first)}, after passing at ${at(base)}${range}` : `First failed at ${at(first)}:`, "");
    for (const r of rs) {
      const f = r.failure;
      const jobs = (f.jobs ?? [f.job]).filter(Boolean).map((j) => `\`${j}\``).join(", ");
      const what = `${failureName(f)}${f.test && jobs ? `, job ${jobs}` : ""}`;
      const seen = r.caused ? `failed at #${c.pr} and passed at its parent in its cause check` : r.unproven ? r.unproven : r.confirmed ? (r.runs >= 2 ? `failed in ${r.runs} main runs` : "failed again at the same commit") : r.flake ? "passed when run again at the same commit" : "failed once so far";
      out.push(`- ${what}: ${seen}${f.unread ? UNREAD : ""}. #${c.pr} ${r.blame?.how ?? "is the one"}.`);
    }
  }
  if (c.failures.length > REPORT_MAX) out.push("", `<!-- left out: ${sorted.slice(REPORT_MAX).map((r) => nameHash(r.failure)).join(" ")} -->`, "", `And ${c.failures.length - REPORT_MAX} more, in the runs above.`);
  return out;
}
// Those of `failures`, red in `workflow`, that the text of a report (its issue's body, then its comments) doesn't name. A
// test is the same failure in any workflow; a job is only its own workflow's. While a job's log can't be read, its failure
// goes by the job's name instead of its tests' names, so either one listed covers the other.
function unnamed(failures, text, workflow) {
  const parts = text.split(/^(?=Main's `)/m).map((t) => ({ of: /^Main's `([^`]+)`/.exec(t)?.[1], lines: t.split("\n"), left: new Set(/^<!-- left out: ([0-9a-f ]+) -->$/m.exec(t)?.[1].split(" ")), more: Number(/^And (\d+) more, in the runs above\.$/m.exec(t)?.[1] ?? 0) }));
  const here = parts.filter((p) => !p.of || p.of === workflow);
  const jobIn = (l, f) => {
    const jobs = /^- (?:.*, )?job (`[^`]+`(?:, `[^`]+`)*)[,:]/.exec(l)?.[1] ?? "";
    return (f.jobs ?? [f.job]).some((j) => jobs.includes(`\`${j}\``));
  };
  const named = (f) => {
    const name = `- ${failureName(f)}`;
    if ((f.test ? parts : here).some((p) => p.left.has(nameHash(f)) || p.lines.some((l) => l.startsWith(name) && /^[,:]/.test(l.slice(name.length))))) return true;
    return here.some((p) => p.lines.some((l) => ((f.unread && !l.startsWith("- job ")) || (f.test && l.includes(`${UNREAD}.`))) && jobIn(l, f)));
  };
  const left = failures.filter((x) => !named(x.failure));
  // A report from before `left out` says only how many it left out.
  const more = parts.reduce((n, p) => n + (p.left.size ? 0 : p.more), 0);
  return left.length > more ? left : [];
}
// A report issue's body and the failures its own comments added to it (#1041).
async function reportText(repo, issue, a) {
  const path = `/repos/${repo}/issues/${issue.number}/comments?per_page=100`;
  const said = await wholeList((p) => a.get(p), path, isComment);
  if (!said) throw unlisted(`what #${issue.number} already lists`, path);
  return [String(issue.body ?? ""), ...said.map((m) => m.body).filter((b) => b.includes(REPORT_MARKER) || b.includes(UNKNOWN_MARKER))].join("\n");
}
// A commit message that says it fixes issue `n`.
const fixesIssue = (repo, n) => {
  const name = repo.replace(/[.]/g, "\\.");
  return new RegExp(`\\b(?:fix(?:es|ed)?|close[sd]?|resolve[sd]?):?\\s+(?:https://github\\.com/${name}/issues/|(?:${name})?#)${n}(?![0-9])`, "i");
};
// #N's closed report of this workflow that names each of `c`'s failures and still covers this red, or null, found by the
// comment each report leaves on its pull request ("Tracked in ..."). It covers the run it was made for, which somebody has
// handled, and a red from before the commit that says it fixes the report: a workflow that runs on only some of main's commits
// goes on being judged by one, and a consuming app got a second revert two minutes after its fix merged, and another hours
// later (#465). A red at that fix, or after it, is a fix that didn't work, and is reported.
async function closedReport(repo, c, run, { a, src }) {
  const path = `/repos/${repo}/issues/${c.pr}/comments?per_page=100`;
  const said = await wholeList((p) => a.get(p), path, isComment);
  if (!said) throw unlisted(`whether #${c.pr} had a report before`, path);
  const ids = new Set(said.filter((m) => m.body.includes(REPORT_MARKER)).map((m) => /Tracked in \S+\/issues\/(\d+)/.exec(m.body)?.[1]).filter(Boolean));
  const later = ids.size ? ((await src?.later?.(run.head_sha)) ?? []) : [];
  for (const n of ids) {
    // Deleted (HTTP 410) or moved away (404): it says nothing.
    const i = await a.get(`/repos/${repo}/issues/${n}`).catch((e) => {
      if (isRateLimit(e) || !/HTTP (404|410)\b/.test(e.message)) throw e;
      return null;
    });
    if (i?.state !== "closed" || i.title !== reportTitle(c.pr, run)) continue;
    let body = String(i.body ?? "");
    if (unnamed(c.failures, body, run.name).length) body = await reportText(repo, i, a);
    if (unnamed(c.failures, body, run.name).length) continue;
    const fixes = fixesIssue(repo, n);
    if (body.includes(`([run](${run.html_url}))`) || later.some((m) => fixes.test(`${m.subject}\n${m.body ?? ""}`))) return i;
  }
  return null;
}
// `src`: the clone, to read the session its squash commit names (a Session: trailer) when its pull request has no lane label:
// a consuming app's agents share one author login, so the session is what tells a lane its report.
// The issue and the comment are each made once: a report that stopped between them (the issue landed and its answer was lost,
// or the comment failed) gets its comment on a later tick, when a well-formed list of the pull request's comments since the
// issue was opened has no report comment; a list that can't be read or is malformed proves nothing, and none is posted (#640).
// Well formed means every page of it, each comment with its body, and the open issues each with a number, title and body
// (#643): one that can't be told throws Unlisted, and nothing is written for the report this tick.
// `cache.commented` (--cache) keeps each issue whose comment was posted, seen or refused, so a red main doesn't read for it
// (or send it) every tick.
// Found by its title and marker, never by label: GitHub drops the labels of an issue whose author can't set them, and each
// tick then opened another (ouro-ui-apple, 2026-12: 19 reports of two failures).
export async function report(repo, c, { run, minutes, apply, a = api, log = console.log, src = null, lists = null, cache = null, all = c.failures, now = Date.now() }) {
  const title = reportTitle(c.pr, run);
  log(`  ${apply ? "" : "would "}report #${c.pr}: the issue "${title}" and a comment on it`);
  if (!apply) return null;
  const open = await openList(a, `/repos/${repo}/issues?state=open&per_page=100`, lists);
  let had = open.find((i) => !i.pull_request && String(i.body ?? "").includes(REPORT_MARKER) && i.title.startsWith(`Main red: #${c.pr} broke `));
  // A guess adds nothing to an issue somebody filed by hand, and sends a second worker to the wrong pull request.
  const guesses = c.failures.filter((x) => x.unproven);
  const news = had ? unnamed(guesses, String(had.body ?? ""), run.name) : guesses;
  if (news.length) {
    const left = await notByHand(repo, news, { run, all, open, a, src, cache, now });
    const taken = news.filter((x) => !left.includes(x));
    if (taken.length) {
      log(`  not blaming #${c.pr}, unproven, for what an issue filed by hand has: ${taken.map((x) => x.failure.key).join(", ")}`);
      c = { ...c, failures: c.failures.filter((x) => !taken.includes(x)) };
      if (!c.failures.length) return null;
    }
  }
  // Filed before its cause was known (unknownIssue): the pull request's comment names that issue, which
  // gains the culprit's other failures, and no second one opens. A culprit with none of its failures there gets its own.
  const nameless = had ? null : openUnknown(open, run.name);
  if (nameless && unnamed(c.failures, await reportText(repo, nameless, a), run.name).length < c.failures.length) had = nameless;
  const lines = reportLines(c);
  const broke = c.failures.every((x) => x.unproven) ? "is the likeliest cause" : "broke it";
  const fix = `Next: fix it forward in a pull request labelled \`fixes-main\` that links one of these runs`;
  const fixIssue = `${fix} and closes this issue (\`Fixes #<its number>\`). Nothing is reverted.`;
  // An issue filed before its cause was known may be several pull requests'.
  const saidOn = (issue) => `${repo}#${issue.number}${issue === nameless ? `@${c.pr}` : ""}`;
  const commented = (issue) => issue?.number != null && cache && ((cache.commented ??= {})[saidOn(issue)] = now);
  const comment = async (issue) => {
    await a.post(`/repos/${repo}/issues/${c.pr}/comments`, { body: [`Main's \`${run.name}\` is red ([run](${run.html_url})), and this pull request ${broke}.`, ...lines, "", `${fix}${issue?.number ? ` and says \`Fixes #${issue.number}\`` : ""}. Nothing is reverted. Tracked in ${issue?.html_url ?? "its issue"}.`, "", `${REPORT_MARKER}.`].join("\n") }, { made: commentSince(a, repo, c.pr, Date.now(), REPORT_MARKER, run.html_url) });
    commented(issue);
  };
  // A failure that became due after the issue was opened is added to it once, as a comment (#1041).
  const add = async () => {
    const key = (x) => `${repo}#${had.number}|${x.failure.test ? "" : `${run.name}|`}${x.failure.key}`;
    const listed = (text) => unnamed(c.failures, text, run.name).filter((x) => !cache?.commented?.[key(x)]);
    if (!listed(String(had.body ?? "")).length) return;
    const late = listed(await reportText(repo, had, a));
    if (late.length) {
      log(`  adding to ${had.html_url ?? `#${had.number}`}: ${late.map((x) => x.failure.key).join(", ")}`);
      const which = late.every((x) => x.unproven) ? "is the likeliest cause" : "broke it";
      const body = [`Main's \`${run.name}\` is red with more than this issue listed ([run](${run.html_url})), and #${c.pr} ${which}.`, ...reportLines({ ...c, failures: late }), "", recordOf(run, late), `${REPORT_MARKER}.`].join("\n");
      // Refused, it is said and kept as done, and one of unknown outcome is read for again, as the pull request's comment below.
      try {
        await a.post(`/repos/${repo}/issues/${had.number}/comments`, { body }, { made: commentSince(a, repo, had.number, Date.now(), REPORT_MARKER, run.html_url) });
      } catch (e) {
        if (isRateLimit(e)) throw e;
        log(`  could not add to #${had.number}: ${e.message.slice(0, 160)}`);
        if (/outcome unknown/.test(e.message)) return;
      }
    }
    if (cache) for (const x of c.failures) if (!x.failure.unread || late.includes(x)) (cache.commented ??= {})[key(x)] = now;
  };
  if (had) {
    await add();
    const said = `  #${c.pr} is already reported: ${had.html_url ?? `#${had.number}`}`;
    if (cache?.commented?.[saidOn(had)]) return log(said);
    const since = had.created_at ? `&since=${new Date(ms(had.created_at) - SLACK_MS).toISOString()}` : "";
    // Every page, each comment with its body (#643: a cold cache's `[{}]` posted a second comment).
    const path = `/repos/${repo}/issues/${c.pr}/comments?per_page=100${since}`;
    const got = await wholeList((p) => a.get(p), path, isComment);
    if (!got) {
      log(said);
      throw unlisted(`whether #${c.pr} has its comment`, path);
    }
    if (got.some((m) => m.body.includes(REPORT_MARKER))) {
      commented(had);
      return log(said);
    }
    log(`${said}, without its comment on #${c.pr}: posting it`);
    // Refused here (a token without pull request writes, a locked conversation), it is said and kept as done for
    // KEPT_COMMENTED_MS, not sent each tick and failing each tick (which stops its pruning); a write of unknown outcome is
    // read for again next tick. The quota's refusal still ends the tick.
    try {
      await comment(had);
    } catch (e) {
      if (isRateLimit(e)) throw e;
      if (!/outcome unknown/.test(e.message)) commented(had);
      log(`  could not post its comment on #${c.pr}: ${e.message.slice(0, 160)}`);
    }
    return had;
  }
  // One held below is kept (--cache) for this run and these failures, so a main that stays red doesn't read it again each tick.
  const held = `${repo}#${c.pr}|${run.id}|${c.failures.map((x) => x.failure.key).sort().join("|")}`;
  if (cache?.handled?.[held]) return log(`  not reported again: #${c.pr}'s closed report covers it`);
  const shut = await closedReport(repo, c, run, { a, src });
  if (shut) {
    if (cache) (cache.handled ??= {})[held] = now;
    return log(`  not reported again: #${c.pr}'s report ${shut.html_url} was closed, for this run or by a fix that landed after it`);
  }
  const pr = (await a.get(`/repos/${repo}/pulls/${c.pr}`)) ?? {};
  const author = pr.user?.type === "Bot" ? undefined : pr.user?.login;
  const labels = ["fixes-main", ...(pr.labels ?? []).map((l) => l.name).filter((n) => LANE.test(n))];
  const sessions = labels.length > 1 || !src?.message ? [] : [...new Set([...String(await src.message(c.sha).catch(() => "")).matchAll(/^Session:[ \t]*(\S+)[ \t]*$/gim)].map((m) => m[1]))];
  const lane = sessions.length ? ["", `#${c.pr} has no \`lane:\` label; its commits name session${sessions.length > 1 ? "s" : ""} ${sessions.map((x) => `\`${x}\``).join(", ")}.`] : [];
  const body = [`Main's \`${run.name}\` in ${repo} has been red for ${minutes} minutes ([run](${run.html_url})), and #${c.pr} ${broke}.`, ...lane, ...lines, "", fixIssue, "", recordOf(run, c.failures), `${REPORT_MARKER}.`].join("\n");
  let made;
  const found = { made: openIssue(a, repo, title, REPORT_MARKER) };
  lists?.clear();
  try {
    made = await a.post(`/repos/${repo}/issues`, { title, body, labels, ...(author ? { assignees: [author] } : {}) }, found);
  } catch (e) {
    if (!/HTTP 422\b/.test(e.message) && !(/HTTP 403\b/.test(e.message) && /Assigning agents is not supported with GitHub App installation tokens/i.test(e.message) && !isRateLimit(e))) throw e;
    log(`  ${author ?? "its author"} can't be assigned (${e.message.slice(0, 80)}); opened for its lane only: ${labels.slice(1).join(", ") || "none"}`);
    made = await a.post(`/repos/${repo}/issues`, { title, body, labels }, found);
  }
  log(`  opened ${made?.html_url ?? "the issue"}`);
  await comment(made);
  return made;
}

// A workflow whose newest verdict on main is green has its suspect and report issues closed, each with a comment linking
// that run (#585). Read once per green run: `cache.closedAt` (--cache) keeps the last one whose issues were all closed.
export async function closeGreen(repo, greens, { apply, a = api, log = console.log, lists = null, cache = null }) {
  for (const { workflow, green } of greens) {
    const key = `${repo}|${workflow}`;
    if (cache?.closedAt?.[key] === green.id) continue;
    const open = await openList(a, `/repos/${repo}/issues?state=open&per_page=100`, lists);
    const done = open.filter((i) => !i.pull_request && [SUSPECT_MARKER, REPORT_MARKER].some((m) => String(i.body ?? "").includes(m)) && i.title.startsWith("Main red: #") && i.title.endsWith(` main's ${workflow}`));
    for (const i of done) {
      log(`  ${apply ? "" : "would "}close #${i.number}: main's ${workflow} is green (${green.html_url})`);
      if (!apply) continue;
      lists?.clear();
      await a.patch(`/repos/${repo}/issues/${i.number}`, { state: "closed", state_reason: "completed" });
      await a.post(`/repos/${repo}/issues/${i.number}/comments`, { body: `Main's \`${workflow}\` is green again: ${green.html_url} (${short(green.head_sha)}).` }).catch((e) => log(`  closed #${i.number} without its comment: ${e.message.slice(0, 160)}`));
    }
    if (apply && cache) (cache.closedAt ??= {})[key] = green.id;
  }
}

// --- A red nobody knows the cause of ---------------------------------------------------------------------------------------
// A failure that failed again and has no culprit to report still gets one fixes-main issue, the workflow's one open issue for
// them: a consuming app's main failed the same job twice at one commit, and nobody was told (#1086, 2026-12-29).
export const UNKNOWN_MARKER = "Filed by tools/red-main/auto-revert.mjs in ourostack/.github, its cause unknown";
export const unknownTitle = (workflow) => `Main red: main's ${workflow} keeps failing, cause unknown`;
const RECORD = "red-main failures: ";
const linksRun = (text, id) => new RegExp(`/actions/runs/${id}(?![0-9])`).test(text);
const recordOf = (run, xs) => {
  const failures = xs.slice(0, REPORT_MAX).map(({ failure: f }) => ({ key: f.key, job: f.job, jobs: f.jobs, file: f.file, test: f.test, step: f.step, infra: f.infra, gate: f.gate, unread: f.unread }));
  const { id, head_sha, run_number, created_at, workflow_id, name, path } = run;
  // Escaped, so a test's name can't end the comment.
  return `<!-- ${RECORD}${JSON.stringify({ run: { id, head_sha, run_number, created_at, workflow_id, name, path }, more: Math.max(0, xs.length - REPORT_MAX), failures }).replace(/[<>]/g, (c) => (c === "<" ? "\\u003c" : "\\u003e"))} -->`;
};
// The records in an issue's text, or null when one can't be read.
function recordsIn(text) {
  try {
    return [...text.matchAll(new RegExp(`^<!-- ${RECORD}(.+) -->$`, "gm"))].map((m) => JSON.parse(m[1]));
  } catch {
    return null;
  }
}

// Older reports have no record: read only their generated failure bullets and the first-failed run, never their suggested fix.
function reportRecords(repo, text) {
  const out = [];
  for (const section of text.split(/^(?=Main's `)/m).filter((s) => /^Main's `/.test(s))) {
    const records = recordsIn(section);
    if (!records) return null;
    if (records.length) {
      out.push(...records);
      continue;
    }
    const workflow = /^Main's `([^`]+)`/.exec(section)[1];
    let current = null;
    for (const line of section.split("\n")) {
      if (/^(?:First failed|First seen failing|Failed) at /.test(line)) {
        const url = /https:\/\/github\.com\/([^/]+\/[^/]+)\/actions\/runs\/(\d+)/.exec(line);
        if (!url || url[1] !== repo) return null;
        current = { run: { id: Number(url[2]), name: workflow }, failures: [], more: 0 };
        out.push(current);
      } else if (line.startsWith("- ")) {
        if (!current) return null;
        const job = /^- job `([^`]+)`(?:, step "([^"]+)")?:/.exec(line);
        const test = /^- `([^`]+)`(?: in `([^`]+)`| as a whole)?, job (`[^`]+`(?:, `[^`]+`)*):/.exec(line);
        if (!job && !test) return null;
        const jobs = test ? [...test[3].matchAll(/`([^`]+)`/g)].map((m) => m[1]) : [job[1]];
        const file = test?.[2] ?? (test && line.startsWith(`- \`${test[1]}\` as a whole`) ? test[1] : null);
        current.failures.push({ key: test ? `${file ?? ""} :: ${test[1]}` : `job ${job[1]} :: ${job[2] ?? ""}`, job: jobKey(jobs[0]), jobs, test: test?.[1], file, step: job?.[2], unread: line.includes(UNREAD) });
      } else if (/^And \d+ more, in the runs above\.$/.test(line) || /^<!-- left out:/.test(line)) {
        return null;
      }
    }
  }
  return out.length && out.every((r) => r.failures.length) ? out : null;
}

export async function closeReports(repo, { runs, order = null, apply, a = api, log = console.log, lists = null, cache = null }) {
  const open = await openList(a, `/repos/${repo}/issues?state=open&per_page=100`, lists);
  const mainRuns = runs.filter((r) => r.event === "push" && r.head_branch === "main");
  for (const i of open.filter((i) => !i.pull_request && String(i.body ?? "").includes(REPORT_MARKER) && i.title.startsWith("Main red: #"))) {
    try {
      const initial = recordsIn(String(i.body ?? ""));
      if (initial?.some(({ run: red }) => red?.head_sha && !mainRuns.some((r) => wfKey(r) === wfKey(red) && r.head_sha !== red.head_sha && newestFirst(order)(r, red) < 0))) {
        log(`  #${i.number} stays open: no newer main commit has run since its report`);
        continue;
      }
      const records = reportRecords(repo, await reportText(repo, i, a));
      let why = !records?.length ? "what it lists can't be read" : null;
      const passed = [];
      for (const { run: red, failures, more } of records ?? []) {
        if (!red || !Number.isInteger(red.id) || more || !Array.isArray(failures) || !failures.length) {
          why = "what it lists can't all be checked";
          break;
        }
        const was = runs.find((r) => r.id === red.id) ?? await a.get(`/repos/${repo}/actions/runs/${red.id}`);
        if (!isRun(was) || was.event !== "push" || was.head_branch !== "main" || was.name !== red.name) {
          why = `run ${red.id} can't be placed on main in ${red.name}`;
          break;
        }
        for (const f of failures) {
          if (!f || typeof f.key !== "string" || typeof f.job !== "string" || f.unread) {
            why = "a listed failure can't be read";
            break;
          }
          let pass = await laterPass(repo, mainRuns, was, { ...f, gate: false }, { a, order, max: PASS_LOOK, cache, also: failures, quota: true });
          for (const r of pass ? mainRuns.filter((r) => wfKey(r) === wfKey(was) && newestFirst(order)(r, pass) < 0) : []) {
            const jobs = (await allJobs(a, cache, repo, r)).filter((j) => jobKey(j.name) === f.job && ["failure", "timed_out", "cancelled"].includes(j.conclusion));
            if (!jobs.length) continue;
            const found = await runFailures(repo, { ...r, jobs }, { a, files: new Set(failures.map((f) => f.file).filter(Boolean)), cache });
            if (found.failures?.some((g) => g.unread || (f.test ? g.test === f.test && (!f.file || !g.file || g.file === f.file) : !g.test && g.job === f.job && (!f.step || g.step === f.step))) || found.dropped?.some((s) => /can't be read|unreadable/.test(s))) {
              why = `a newer failure of ${failureName(f)} has not been shown to pass (${r.html_url})`;
              pass = null;
              break;
            }
          }
          if (pass) passed.push({ failure: f, run: pass });
          else why ??= `no newer main run has shown ${failureName(f)} passing`;
        }
      }
      if (why) {
        log(`  #${i.number} stays open: ${why}${passed.length ? `; passed since: ${passed.map(({ failure, run }) => `${failureName(failure)} (${run.html_url})`).join(", ")}` : ""}`);
        continue;
      }
      const links = [...new Map(passed.map(({ run }) => [run.id, run])).values()].map((r) => `${r.html_url} (${short(r.head_sha)})`).join(", ");
      log(`  ${apply ? "" : "would "}close #${i.number}: every listed failure ran and passed in ${links}`);
      if (!apply) continue;
      await a.post(`/repos/${repo}/issues/${i.number}/comments`, { body: `Every failure listed here has since run and passed: ${links}. Other failures in the workflow do not keep this report open.` });
      lists?.clear();
      await a.patch(`/repos/${repo}/issues/${i.number}`, { state: "closed", state_reason: "completed" });
    } catch (e) {
      if (isRateLimit(e)) throw e;
      log(`  could not settle #${i.number}: its evidence or closing write could not be read or completed: ${e.message}`);
    }
  }
}
function unknownLines(xs) {
  const at = (r) => `[${short(r.head_sha)}](${r.html_url})`;
  const groups = new Map();
  for (const x of xs.slice(0, REPORT_MAX)) {
    const k = `${x.first.id}|${x.base?.id ?? ""}`;
    groups.set(k, [...(groups.get(k) ?? []), x]);
  }
  const out = [];
  for (const g of groups.values()) {
    const { first, base, prs = 0 } = g[0];
    out.push("", g[0].passedNow || g[0].failure.infra ? `Failed at ${at(first)}:` : base ? `First failed at ${at(first)}, after passing at ${at(base)}, with ${prs} pull request${prs === 1 ? "" : "s"} between:` : `First seen failing at ${at(first)}; no run was found where it passed before that:`, "");
    for (const x of g) {
      const f = x.failure;
      const jobs = (f.jobs ?? [f.job]).filter(Boolean).map((j) => `\`${j}\``).join(", ");
      out.push(`- ${failureName(f)}${f.test && jobs ? `, job ${jobs}` : ""}: ${x.twice === "same" || (x.twice && f.infra) ? "failed again when its jobs were re-run" : x.twice ? "failed when its jobs were re-run, after something else failed the try before" : `failed in ${x.runs} main runs`}${f.unread ? UNREAD : ""}. ${x.passedNow ? "It passed when it ran once more at the same commit" : f.infra ? x.unnamed[0].toUpperCase() + x.unnamed.slice(1) : `No pull request is named because ${x.unnamed}`}.`);
    }
  }
  if (xs.length > REPORT_MAX) out.push("", `<!-- left out: ${xs.slice(REPORT_MAX).map((x) => nameHash(x.failure)).join(" ")} -->`, "", `And ${xs.length - REPORT_MAX} more, in the runs above.`);
  return out;
}
// Whether prose names job `job`: a one-word job (`tests`, `ci`) only in quotes or beside the word "job", since any sentence may
// have that word in it.
const namesJob = (text, job) => {
  const j = job.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return (/^\w+$/.test(job) ? new RegExp(`[\`'"]${j}[\`'"]|\\bjobs?:?\\s+${j}\\b|\\b${j}\\s+jobs?\\b`, "i") : new RegExp(`(?<![\\w-])${j}(?![\\w-])`)).test(text);
};
// Whether prose covers failure `x`, by the closest thing it names of that run's failures (`all`): a test covers only itself,
// then a file its tests, then a job its failures; prose that names none of them is the whole run's.
const covers = (text, x, all) => {
  // Not where it is part of a longer name: another failure's, or one in backquotes (a suite before the test is still the test).
  const says = (y, field) => {
    const name = y.failure[field];
    if (!name) return false;
    const quoted = field === "test" ? [...text.matchAll(/`([^`\n]+)`/g)].map((m) => m[1]).filter((q) => !/(^|[>›:]\s*)$/.test(q.slice(0, q.lastIndexOf(name))) || !q.endsWith(name)) : [];
    const longer = [...all.map((z) => z.failure[field]), ...quoted].filter((n) => n && n !== name && n.includes(name)).sort((m, n) => n.length - m.length);
    return longer.reduce((t, n) => t.replaceAll(n, ""), text).includes(name);
  };
  const test = (y) => says(y, "test");
  const file = (y) => says(y, "file");
  const job = (y) => (y.failure.jobs ?? [y.failure.job]).some((n) => n && namesJob(text, n));
  if (test(x)) return true;
  // It names only a test whose longer name has this one's in it.
  if (x.failure.test && text.includes(x.failure.test)) return false;
  if (file(x)) return !all.some((y) => test(y) && y.failure.file === x.failure.file);
  if (all.some((y) => test(y) || file(y))) return false;
  return job(x) || !all.some(job);
};
// An issue somebody else filed has failure `x` when it's labelled fixes-main, links one of `ids` and covers it.
const byHand = (i, x, all, ids) => {
  const text = `${i.title}\n${i.body ?? ""}`;
  return (i.labels ?? []).some((l) => (l.name ?? l) === "fixes-main") && ![REPORT_MARKER, UNKNOWN_MARKER].some((m) => text.includes(m)) && ids.some((id) => linksRun(text, id)) && covers(text, x, all);
};
// Whether issue `i` was closed after `run` began, by a person or by a fix `run` doesn't have. A merge closes its issue within
// moments of starting its own run on main, and that run judges the fix.
const closedAfter = (repo, i, run, later) => !(ms(i.closed_at) - ms(run.created_at) <= CLOSED_WITH_MS) || later.some((m) => fixesIssue(repo, i.number).test(`${m.subject}\n${m.body ?? ""}`));
// Those of `xs` that no issue somebody else filed has: one of `open`, or one closed since `run` began. What a closed one has is
// kept (--cache), so a main that stays red doesn't read for it again each tick.
async function notByHand(repo, xs, { run, all, open, a, src, cache = null, now = Date.now() }) {
  const without = (left, issues) => left.filter((x) => !issues.some((i) => !i.pull_request && byHand(i, x, all, x.failedIn ?? [x.first?.id, run.id])));
  const key = (x) => `${repo}|byhand|${run.id}|${x.failure.key}`;
  const unheld = without(xs, open).filter((x) => !cache?.handled?.[key(x)]);
  const from = unheld.map((x) => x.first?.created_at).filter(Boolean).sort()[0];
  if (!from) return unheld;
  const path = `/repos/${repo}/issues?state=closed&since=${from}&per_page=100`;
  const closed = await wholeList((p) => a.get(p), path, isIssue);
  if (!closed) throw unlisted(`${repo}'s closed issues`, path);
  const later = closed.length ? ((await src?.later?.(run.head_sha)) ?? []) : [];
  const left = without(unheld, closed.filter((i) => closedAfter(repo, i, run, later)));
  if (cache) for (const x of unheld) if (!left.includes(x)) (cache.handled ??= {})[key(x)] = now;
  return left;
}
// Those of `xs` that an issue naming a pull request for `run`'s workflow (a report, or a suspect issue) never told anybody of.
// One closed since main passed still told them, of the runs it links or of any that passed since.
async function untold(repo, i, xs, run, a) {
  const body = String(i.body ?? "");
  const suspect = body.includes(SUSPECT_MARKER) && i.title.endsWith(` main's ${run.name}`);
  if (!suspect && !body.includes(REPORT_MARKER)) return xs;
  const text = suspect ? body : await reportText(repo, i, a);
  const its = xs.filter((x) => x.passedNow || (x.failedIn ?? [run.id]).some((id) => linksRun(text, id)));
  const news = suspect ? its.filter(({ failure: f }) => !text.includes(f.test ? `- \`${f.test}\` (` : `- job \`${f.job}\`:`)) : unnamed(its, text, run.name);
  return xs.filter((x) => !its.includes(x) || news.includes(x));
}
// The open issue of this kind for `workflow`, and its text with what its own comments added.
const openUnknown = (open, workflow) => open.find((i) => !i.pull_request && i.title === unknownTitle(workflow) && String(i.body ?? "").includes(UNKNOWN_MARKER));

// Opens or adds to the workflow's issue for `xs`, those of `all` (the red's failures) with no culprit to report. Not for one an
// open report or a person's fixes-main issue already has, nor one whose issue was closed since this run began, by somebody who
// had it or by a fix that landed after it: a red at that fix, or after it, is a fix that didn't work, and is filed again.
const CLOSED_WITH_MS = 2 * 60_000;
// The issues a tick opened, by title under its `lists`: GitHub's list may not have one yet when the tick files again.
const openedNow = new WeakMap();
export async function unknownIssue(repo, xs, { run, all = xs, apply, a = api, log = console.log, src = null, lists = null, cache = null, order = null, now = Date.now() }) {
  const title = unknownTitle(run.name);
  if (!apply) return void log(`  would open or add to the issue "${title}": ${xs.map((x) => x.failure.key).join(", ")}`);
  const heldKey = (x) => `${repo}|unknown|${run.id}|${x.failure.key}`;
  let left = xs.filter((x) => !cache?.handled?.[heldKey(x)]);
  if (!left.length) return void log(`  its cause is unknown, and an issue already has it`);
  const open = (await openList(a, `/repos/${repo}/issues?state=open&per_page=100`, lists)).filter((i) => !i.pull_request);
  const ours = lists && openedNow.get(lists)?.[title];
  if (ours && !open.some((i) => i.number === ours.number)) open.push(ours);
  const had = openUnknown(open, run.name);
  for (const i of open.filter((o) => o === had || String(o.body ?? "").includes(REPORT_MARKER))) {
    if (left.length) left = unnamed(left, String(i.body ?? ""), run.name);
    if (left.length && (i === had || i.title.endsWith(` main's ${run.name}`))) left = unnamed(left, await reportText(repo, i, a), run.name);
  }
  for (const i of open) if (left.length) left = await untold(repo, i, left, run, a);
  left = left.filter((x) => !open.some((i) => byHand(i, x, all, x.failedIn ?? [run.id])));
  if (!left.length) return void log(`  its cause is unknown, and an open issue already has it`);
  // Closed since the first of these runs began. GitHub's `since` is when an issue last changed. Without a label asked for: a
  // report can have lost its own, and a suspect issue has none.
  const from = left.map((x) => x.first.created_at).sort()[0];
  const path = `/repos/${repo}/issues?state=closed&since=${from}&per_page=100`;
  const closed = await wholeList((p) => a.get(p), path, isIssue);
  if (!closed) throw unlisted(`${repo}'s closed issues`, path);
  const later = closed.length ? ((await src?.later?.(run.head_sha)) ?? []) : [];
  for (const i of closed.filter((c) => !c.pull_request)) {
    if (!left.length) break;
    if (!closedAfter(repo, i, run, later)) continue;
    if (String(i.body ?? "").includes(REPORT_MARKER) || String(i.body ?? "").includes(SUSPECT_MARKER)) {
      left = await untold(repo, i, left, run, a);
      continue;
    }
    const mine = i.title === title && String(i.body ?? "").includes(UNKNOWN_MARKER);
    // Closed here because a commit passed what it lists (closeUnknown): that says nothing of a newer commit that failed again.
    const passed = mine ? await passedBefore(repo, i, a) : null;
    if (passed && newestFirst(order)(run, passed) < 0) continue;
    left = mine ? unnamed(left, await reportText(repo, i, a), run.name) : left.filter((x) => !byHand(i, x, all, x.failedIn ?? [run.id]));
  }
  const done = (which) => cache && which.forEach((x) => ((cache.handled ??= {})[heldKey(x)] = now));
  if (!left.length) {
    done(xs);
    return void log(`  its cause is unknown, and its issue was closed after this run began`);
  }
  const said = [...unknownLines(left), ""];
  const end = [`${UNKNOWN_MARKER}.`, recordOf(run, left)];
  if (had) {
    log(`  adding to ${had.html_url ?? `#${had.number}`}: ${left.map((x) => x.failure.key).join(", ")}`);
    const body = [`Main's \`${run.name}\` is red with more than this issue listed ([run](${run.html_url})), and nobody knows why yet.`, ...said, ...end].join("\n");
    await a.post(`/repos/${repo}/issues/${had.number}/comments`, { body }, { made: commentSince(a, repo, had.number, Date.now(), UNKNOWN_MARKER, run.html_url) });
    done(left);
    return had;
  }
  const next = `Next: find the cause and fix it in a pull request labelled \`fixes-main\` that links the run and closes this issue (\`Fixes #<its number>\`). ${left.every((x) => x.failure.infra) ? "It closes by itself once these jobs pass." : "If it passes when it runs once more, it still has a cause: this issue stays open until that is fixed."}`;
  const body = [`Main's \`${run.name}\` in ${repo} failed again ([run](${run.html_url})), and nobody knows why yet.`, ...said, next, "", ...end].join("\n");
  lists?.clear();
  const made = await a.post(`/repos/${repo}/issues`, { title, body, labels: ["fixes-main"] }, { made: openIssue(a, repo, title, UNKNOWN_MARKER) });
  if (lists && made?.number) openedNow.set(lists, { ...openedNow.get(lists), [title]: { ...made, title, body } });
  done(left);
  log(`  opened ${made?.html_url ?? `the issue "${title}"`}`);
  return made;
}

const PASSED = "red-main passed: ";
// Left on an issue once a commit both failed and passed what it lists, since the runs that show it leave the list in time.
const FLICKERS = "<!-- red-main comes and goes -->";
// The run closeUnknown closed issue `i` for, or null when somebody else closed it.
async function passedBefore(repo, i, a) {
  const path = `/repos/${repo}/issues/${i.number}/comments?per_page=100`;
  const said = await wholeList((p) => a.get(p), path, isComment);
  if (!said) throw unlisted(`why #${i.number} was closed`, path);
  try {
    return JSON.parse(said.map((m) => new RegExp(`^<!-- ${PASSED}(.+) -->$`, "m").exec(m.body)?.[1]).filter(Boolean).at(-1) ?? "null");
  } catch {
    return null;
  }
}
// The run in which a commit passed failure `f` that it also failed, since run `red` failed it, or null: one that passed in a
// later try, or another run at the commit, a verify run included. The same code failing and passing is a failure that comes and
// goes, and only its fix ends that.
async function didBoth(repo, runs, red, f, { a, cache, order, now }) {
  const failed = async (run) => ((await runFailures(repo, run, { a, files: new Set(), cache })).failures ?? []).some((g) => (f.test ? g.test === f.test : !g.test && g.job === f.job && (g.step ?? "") === (f.step ?? "")));
  const passed = (run) => ranAndPassed(repo, run, f, { a, cache });
  const wf = (r) => r.workflow_id ?? r.name;
  const since = runs.filter((r) => r.status === "completed" && r.id !== red.id && wf(r) === wf(red) && r.conclusion !== "skipped" && newestFirst(order)(r, red) < 0).sort(newestFirst(order));
  for (const r of since) {
    if ((r.run_attempt ?? 1) < 2 || !(await passed(r))) continue;
    for (let attempt = 1; attempt < r.run_attempt; attempt++) if (await failed({ ...r, jobs: await allJobs(a, cache, repo, r, { attempt }) })) return r;
  }
  for (const r of [red, ...since.filter((x) => x.conclusion === "failure")]) {
    if (r !== red && !(await failed({ ...r, jobs: await allJobs(a, cache, repo, r) }))) continue;
    const probes = await probeRuns(a, cache, repo, r.head_sha, 20, { now });
    for (const other of [...runs, ...probes]) if (other.id !== r.id && other.head_sha === r.head_sha && other.status === "completed" && wf(other) === wf(r) && (await passed(other))) return other;
  }
  return null;
}
// Closes a green workflow's issue for a red of unknown cause once newer commits' runs ran each failure it lists and passed it,
// and no commit since did both (didBoth). What infrastructure stopped is over once it passes anywhere. Tried once per green run
// (cache.unknownAt).
export async function closeUnknown(repo, greens, { runs, order = null, apply, a = api, log = console.log, lists = null, cache = null, now = Date.now() }) {
  for (const { workflow, green } of greens) {
    const key = `${repo}|${workflow}`;
    if (cache?.unknownAt?.[key] === green.id) continue;
    const i = openUnknown(await openList(a, `/repos/${repo}/issues?state=open&per_page=100`, lists), workflow);
    const text = i ? await reportText(repo, i, a) : "";
    const records = recordsIn(text);
    const passes = new Map();
    let why = i && !records?.length ? "what it lists can't be read" : text.includes(FLICKERS) ? "one commit both failed and passed what it lists" : null;
    for (const { run: red, more, failures } of records ?? []) {
      const was = runs.find((r) => r.id === red.id) ?? (await a.get(`/repos/${repo}/actions/runs/${red.id}`).catch(unlessLimited(null)));
      if (more) why = "it lists more failures than can be checked";
      else if (was?.status !== "completed") why = `run ${red.id} can't be read, or is going again`;
      for (const f of why ? [] : failures) {
        const itself = was.conclusion === "success" || (await ranAndPassed(repo, was, f, { a, cache }));
        if (itself && !f.infra) {
          why = `run ${red.id} failed ${f.key} and later passed it, so the same code does both`;
          break;
        }
        const pass = itself ? was : await laterPass(repo, runs, red, f, { a, order, max: PASS_LOOK, cache });
        if (!pass || runs.some((r) => wfKey(r) === wfKey(red) && r.conclusion === "failure" && newestFirst(order)(r, pass) < 0)) why = `no newer run has passed ${f.key}`;
        const both = why || f.infra ? null : await didBoth(repo, runs, red, f, { a, cache, order, now });
        if (both) {
          why = `run ${both.id} passed ${f.key} at a commit that also failed it, so the same code does both`;
          if (apply) await a.post(`/repos/${repo}/issues/${i.number}/comments`, { body: `${failureName(f)} both failed and passed at ${short(both.head_sha)} ([run](${both.html_url})), so it comes and goes. This issue stays open until a fix closes it.\n\n${UNKNOWN_MARKER}.\n${FLICKERS}` }).catch((e) => log(`  could not say on #${i.number} that it comes and goes: ${e.message.slice(0, 160)}`));
        }
        if (why) break;
        passes.set(pass.id, pass);
      }
      if (why) break;
    }
    if (i && why) log(`  #${i.number} stays open: ${why}`);
    if (i && !why) {
      const ran = [...passes.values()].sort(newestFirst(order));
      const links = ran.map((r) => `${r.html_url} (${short(r.head_sha)})`).join(", ");
      log(`  ${apply ? "" : "would "}close #${i.number}: what it lists ran and passed in ${links}`);
      if (apply) {
        lists?.clear();
        const { id, head_sha, run_number, created_at } = ran[0];
        await a.patch(`/repos/${repo}/issues/${i.number}`, { state: "closed", state_reason: "completed" });
        await a.post(`/repos/${repo}/issues/${i.number}/comments`, { body: `Everything listed here has since run and passed: ${links}.\n\n<!-- ${PASSED}${JSON.stringify({ id, head_sha, run_number, created_at })} -->` }).catch((e) => log(`  closed #${i.number} without its comment: ${e.message.slice(0, 160)}`));
      }
    }
    if (apply && cache) (cache.unknownAt ??= {})[key] = green.id;
  }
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
// whole, and so does a job queued or waiting inside one in progress. A pending run while another of the workflow's runs is in
// progress or queued waits in the workflow's concurrency group (a consuming app's release keeps one run and the newest push's
// waiting), not for a runner; the runs a newer push replaced can push the running one off the newest 20, so a pending run with
// none running among them reads the running and queued ones by status. A read that fails (not for the quota) counts as
// waiting: shipping a fix outranks proving a culprit.
// A run's jobs are read as runJobs reads them (GraphQL first, then REST), once a tick by its id and attempt (`cache.live`),
// never from an earlier tick's: a job just queued must be seen.
export async function waitingFor(repo, workflows, a = api, cache = null) {
  const tick = cache?.live ? Object.defineProperty({}, "live", { value: cache.live }) : null;
  for (const w of workflows) {
    try {
      const file = /\.ya?ml$/.test(w) ? w : `${w}.yml`;
      // Each list read whole or not at all (runList): a `{}` read as no runs let a probe go while the release may have been
      // queued (#648).
      const listOf = async (path) => runList(await a.get(path), path, { perPage: 20 });
      const runs = await listOf(`/repos/${repo}/actions/workflows/${file}/runs?per_page=20`);
      const isStarted = (r) => r.status === "in_progress" || r.status === "queued";
      if (!runs.some(isStarted) && runs.some((r) => r.status === "pending")) {
        for (const status of ["in_progress", "queued"]) {
          const more = await listOf(`/repos/${repo}/actions/workflows/${file}/runs?status=${status}&per_page=20`);
          runs.push(...more.filter((r) => r.status === status && !runs.some((x) => x.id === r.id)));
        }
      }
      const active = runs.filter((r) => r.status !== "completed");
      const started = active.some(isStarted);
      for (const r of active.filter((r) => !(r.status === "pending" && started))) {
        if (r.status !== "in_progress") return `${w} run ${r.id} (${r.status}) waits for a runner`;
        const jobs = await runJobs(a, tick, repo, r);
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
  a = withoutStarts(withoutJobs(a, cfg.ignoreJobs), cfg.startsRuns);
  const runs = await readHistory(repo, (p) => a.get(p), { workflows: cfg.workflows ?? null, ignore: cfg.ignoreWorkflows ?? [], tagRuns: cfg.tagRuns ?? [], bisectRuns: cfg.bisectRuns ?? [], probed: Object.keys(cfg.verifyInput ?? {}), asOf, cache, now });
  if (runs.unread) log(`::warning::${repo}: ${runs.unread} more workflows may be red past the newest push runs: a tick reads ${HIDDEN_READS}${cache ? ", and a later one reads them" : ""}`);
  // A bisect run is at an older commit than the push run it narrows, but newer by run number: by push order it says nothing.
  let vs = verdicts(await markPartial(repo, runs.filter((r) => !r.bisect), a, null, cache, asOf));
  let red = vs.filter((v) => v.state === "red");
  // Re-run only: a caller whose token has actions write and nothing else (the report stays with the central cron's PAT).
  if (rerunOnly) {
    if (!red.length) log(`${repo}: main is not red`);
    for (const v of red) {
      log(`${repo}: ${v.workflow} red at ${short(v.reds[0].head_sha)} (run ${v.reds[0].id})`);
      if (mayRerun(cfg, v.reds[0])) await rerunFailed(repo, v.reds[0], { apply, a, log, runs, cache });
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
  // Open pull requests, read once a tick and only once a red needs them: a green main reads none. Every page, each with its
  // number, title and body (wholeList): one that can't be told (Unlisted) holds what it gates, a report or a scan.
  const openPrsNow = async () => {
    if (openPrs) return openPrs;
    const path = `/repos/${repo}/pulls?state=open&per_page=100`;
    const got = await wholeList((p) => a.get(p), path, isPull);
    if (!got) throw unlisted(`${repo}'s open pull requests`, path);
    return (openPrs = got);
  };
  // Lists of open issues, read once a tick by every report and issue that looks for one already open (openList).
  const issueLists = new Map();
  const keep = new Set();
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
  // (2026-12-04, the lead's ruling). Read lazily once a tick, only when a probe would actually be dispatched.
  let yielding;
  const ensureYielding = async () => {
    if (yielding !== undefined) return yielding;
    yielding = cfg.yieldTo?.length && !asOf ? await waitingFor(repo, cfg.yieldTo, a, cache) : null;
    if (yielding) log(`${repo}: dispatching nothing this tick: ${yielding}`);
    return yielding;
  };
  const probeRoom = async (red) => {
    const cap = cfg.maxProbes == null || !probed(red) ? Infinity : Math.max(0, cfg.maxProbes - (probing.get(wfKey(red)) ?? 0));
    if (cap === 0) return 0;
    return (await ensureYielding()) ? 0 : cap;
  };
  const took = (red, k) => probing.set(wfKey(red), (probing.get(wfKey(red)) ?? 0) + k);
  // A probe of `k` runs goes only within the cap, or alone: a cause check of more runs than the cap starts with none going.
  // maxProbes 0 dispatches none.
  const fits = async (red, k) => {
    const room = await probeRoom(red);
    return room > 0 && (room >= k || !(probing.get(wfKey(red)) ?? 0));
  };
  const atCap = (red) => yielding ? `${yielding}, and a release outranks a probe (yieldTo)` : `${probing.get(wfKey(red)) ?? 0} of its probe runs are queued or running, the cap (maxProbes ${cfg.maxProbes})`;
  let flakes = null;
  // Each failure a report was declined for, because it passed at the same commit or a cause check found it failing without
  // its culprit: a flake to fix (cfg.flakeIssue).
  const declined = [];
  // Set when judge() logged a workflow or culprit it couldn't judge (their branches aren't in `keep`).
  let judgeFailed = false;
  // Set when a write was held because a list it reads couldn't be told (Unlisted): the tick prunes nothing either. Nor while
  // a workflow that may be red is still to be read (readHistory's readBeyond): it may own a verify branch.
  let unsure = runs.unread > 0;
  const held = (e, what) => {
    if (!(e instanceof Unlisted)) return false;
    log(`  ${e.message}: ${what} waits for a tick that can tell`);
    unsure = true;
    return true;
  };
  const flakesNow = async (sha) => (flakes ??= cfg.knownFlakes ? openFlakes((await (await getSrc()).read(sha, cfg.knownFlakes)) ?? "") : new Map());
  const causeRuns = cfg.causeRuns ?? CONFIG.causeRuns ?? 5;
  // Cause checks seen in flight this tick, the most at once (#625), and the next runs they want (byCause, issueCauses).
  let causeFlying = 0;
  const causePairs = cfg.causePairs ?? CONFIG.causePairs ?? 1;
  const causeQueue = [];
  // Each cause check byCause read this tick ({ shas, pr, wf }): its own reads hold its branches (recent, missing, flying).
  const reached = [];
  // A cause branch with a fresh witness (made: cache.causeSent, held: cache.causeHeld, or first seen with no run:
  // cache.unlisted, within LIST_FRESH_MS) whose check no red judged this tick (main went green, or its workflow or culprit
  // wasn't judged) may still carry a run on its way: no check's `recent` holds it then. Its own runs tell (the runs on its
  // branch, every page): settled only when the list is whole (allRuns: every page gives the same total_count, and the pages
  // hold that many runs, none twice), every row is placed on this branch (its head_branch and a workflow_id, with a path),
  // and the runs of the branch's own workflow (its name's workflow part, ranAs) are listed and every one finished. Settled,
  // it is neither kept nor counted, and pruned as before. Else (none listed yet, one going, only another workflow's runs, a
  // list that isn't whole or a row it can't place, or a read that can't tell) it is in flight, kept until its window ends
  // and counted against causePairs, one per check, so another check waits its turn. Before, a list that wasn't whole read
  // as settled once the rows it could place had finished, and so did another workflow's finished run there (a consuming
  // app's review). cache.causeSent stays for KEPT_COMMENTED_MS, long past the window, so the window alone never counts a
  // branch; past it the existing grounds prune it (lost, or kept by no check).
  let witnessed = false;
  const holdWitnessed = async () => {
    if (witnessed || asOf || !cache) return;
    witnessed = true;
    const fresh = new Map();
    for (const rec of [cache.causeSent, cache.causeHeld, cache.unlisted]) {
      for (const [k, t] of Object.entries(rec ?? {})) {
        const b = k.slice(repo.length + 1);
        if (k.startsWith(`${repo}|`) && b.includes(CAUSE) && Number.isFinite(t) && now - t < LIST_FRESH_MS) fresh.set(b, Math.max(fresh.get(b) ?? t, t));
      }
    }
    const checks = new Set();
    for (const [b, t] of fresh) {
      if (reached.some((x) => x.shas.some((s) => causeOf(b, s, x.pr, x.wf)))) continue;
      const m = /-cause-(\d+)-\d+-(?:\d{13}-)?(.+)$/.exec(b);
      if (!m) continue;
      let state = "unknown", why = "";
      try {
        const listed = await allRuns((p) => a.get(p), `/repos/${repo}/actions/runs?branch=${encodeURIComponent(b)}&event=workflow_dispatch&per_page=100`);
        const stray = listed.find((r) => !placed(r) || r.head_branch !== b || !stem(r));
        const own = listed.filter((r) => ranAs(r, m[2]));
        if (stray) why = `: run ${stray.id} can't be placed on it`;
        else if (!listed.length) state = "unlisted";
        else if (!own.length) why = `: only another workflow's runs are listed`;
        else state = own.every((r) => r.status === "completed") ? "settled" : "running";
      } catch (e) {
        if (isRateLimit(e)) throw e;
        why = `: ${e.message}`;
      }
      if (state === "settled") continue;
      keep.add(b);
      checks.add(`${m[1]}|${m[2]}`);
      log(`${repo}: ${b}, dispatched or first seen ${Math.round((now - t) / 60000)}m ago, ${state === "running" ? "has its run going" : state === "unlisted" ? "has no run listed yet" : `has runs that can't be read${why}`} and no red judged its check: in flight, kept`);
    }
    causeFlying += checks.size;
  };
  // A red tick may make a branch: only a read that ends it (below) says again that there is none.
  if (red.length) delete cache?.noVerifyRefs?.[repo];
  try {
    let closed = true;
    if (!asOf) await closeGreen(repo, vs.filter((v) => v.state === "green"), { apply, a, log, lists: issueLists, cache }).catch((e) => {
      if (isRateLimit(e)) throw e;
      closed = false;
      return held(e, "closing its green workflows' issues") || log(`  could not close its green workflows' issues: ${e.message}`);
    });
    if (!asOf && red.length) await closeReports(repo, { runs, order, apply, a, log, lists: issueLists, cache }).catch((e) => {
      if (isRateLimit(e)) throw e;
      closed = false;
      return held(e, "closing reports whose failures passed") || log(`  could not close reports whose failures passed: ${e.message}`);
    });
    if (!asOf) await closeUnknown(repo, vs.filter((v) => v.state === "green"), { runs, order, apply, a, log, lists: issueLists, cache, now }).catch((e) => {
      if (isRateLimit(e)) throw e;
      closed = false;
      return held(e, "closing an issue of unknown cause") || log(`  could not close an issue of unknown cause: ${e.message}`);
    });
    if (closed && apply) runs.settle();
    if (red.length) await judge();
    else log(`${repo}: main is not red`);
    await filePassed().catch((e) => {
      if (isRateLimit(e)) throw e;
      return held(e, "an issue for a run that passed its third try") || log(`  could not file a run that passed its third try: ${e.message}`);
    });
  } finally {
    // Even when a later write failed.
    if (declined.length && cfg.flakeIssue) await flakeIssue(repo, cfg.flakeIssue, declined, { apply: apply && !asOf, a, log, lists: issueLists }).catch((e) => held(e, "the flake issue") || log(`  could not update the flake issue: ${e.message}`));
    src?.close?.();
  }
  // A workflow or culprit judge() couldn't judge kept no branches: pruning now would delete its verify and cause runs.
  // A green main makes no branch, so while the last read found none (cache.noVerifyRefs, by repository: the central cron
  // shares one cache, within LIST_FRESH_MS) there is none to delete.
  const noRefs = now - (cache?.noVerifyRefs?.[repo] ?? -Infinity) < LIST_FRESH_MS;
  if (apply && !asOf && !judgeFailed && !unsure && (red.length || !noRefs)) {
    await holdWitnessed();
    const names = await pruneVerify(repo, keep, { apply, stop: !red.length, a, log, cache });
    if (cache && names) {
      if (names.length) delete cache.noVerifyRefs?.[repo];
      else (cache.noVerifyRefs ??= {})[repo] = now;
    }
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
      if (apply) await openPrsNow();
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
      const free = await probeRoom(r.newest);
      if (!free) {
        log(`  not scanning yet: ${atCap(r.newest)}`);
        continue;
      }
      const at = due.length > free ? scanAt([...due].reverse(), free) : due;
      at.forEach((c) => sent.add(`${c.sha}|${range(x)}`));
      took(r.newest, at.length);
      const group = r.results.filter((y) => range(y) === range(x) && !y.blame && y.confirmed).map((y) => y.failure);
      await dispatchScan(repo, r.newest, at, { apply, a, log, named: namedJobs(cfg, r.newest, group), files: namedFiles(cfg, group, r.newest.status === "completed"), alone: takesFiles(cfg, r.newest) });
    }
  }

  // A culprit with a failure a later main run passed (laterPass), one that passed when its workflow ran again at the red
  // commit, or one it is blamed for only as the range's one pull request (nothing it changed reaches it: reproducing at the
  // culprit says nothing of its cause), is decided by a cause check: { action: "report" | "wait" | "race" | "inconclusive",
  // reason }. Null for any other. `picked`: why a reproduced culprit picked from several pull requests (revertOnlyNamed) is
  // one; it runs once at each side, as its failure already reproduced.
  async function byCause(c, redRun, picked = null) {
    const what = (f) => (f.test ? `\`${f.test}\` (${f.file ?? f.job})` : `job \`${f.job}\``);
    const flaky = c.failures.find((x) => x.passedVerify || x.flake);
    // Only when it reaches none of them: a failure it does reach reports it as before.
    const lone = c.failures.length && c.failures.every((x) => x.lone || x.blame?.distance === Infinity) ? c.failures[0] : null;
    let why = flaky ? `${what(flaky.failure)} passed when its workflow ran again at ${short(redRun.head_sha)}`
      : lone ? `#${c.pr} is blamed for ${what(lone.failure)} only as the range's one pull request: nothing it changed reaches it`
      : null;
    for (const x of why ? [] : c.failures) {
      const p = await laterPass(repo, runs, redRun, x.failure, { a, order, contains: c.sha, asOf, cache, also: c.failures.map((y) => y.failure) });
      if (p) {
        why = `${what(x.failure)} passed in ${p.html_url} at ${short(p.head_sha)} on main since, which contains #${c.pr}`;
        break;
      }
    }
    // Those of its failures main hasn't passed since: only they are reported without a cause check.
    const unpassed = async (failures = c.failures) => {
      const left = [];
      for (const x of failures) {
        if (!(await laterPass(repo, runs, redRun, x.failure, { a, order, contains: c.sha, max: PASS_LOOK, asOf, cache, also: c.failures.map((y) => y.failure) }))) left.push(x);
      }
      return left;
    };
    const n = why || !picked ? causeRuns : 1;
    why ??= picked;
    if (!why) return null;
    if (!c.parent) return { action: "inconclusive", reason: `${why}; #${c.pr}'s parent commit is unknown, so no cause check ran` };
    const shas = [c.parent, c.sha];
    const sides = [];
    const named = namedJobs(cfg, redRun, c.failures.map((x) => x.failure));
    const probeFiles = named || takesFiles(cfg, redRun) ? namedFiles(cfg, c.failures.map((x) => x.failure)) : null;
    const wf = causeWf(redRun, probeFiles);
    const bases = c.failures.map((x) => x.base?.created_at).filter(Boolean).map(ms);
    const sinceMs = bases.length === c.failures.length ? Math.min(...bases) - 3600_000 : null;
    // A branch's { k, gen } when it is this check's at `sha` (its culprit and its workflow), or null (causeOf). Everything
    // below that is a branch's own (its run, its creation, its first sight, whether it is kept) goes by its whole name, its
    // generation with it; only what a side needs next goes by index.
    const parse = (sha, name) => causeOf(name, sha, c.pr, wf);
    const kOf = (i, name) => parse(shas[i], name).k;
    // This check's branches at `sha` that this path made (cache.causeSent), found there after a fault (cache.causeHeld,
    // dispatchCause) or a tick first saw (cache.unlisted) within LIST_FRESH_MS, from the latest. GitHub lists a ref a moment
    // after it is made (read-after-write), so a list that reads well but omits one is no proof it is gone (#671): it is in
    // flight and kept until that window ends, so the next pair waits and a list that has it again never prunes it. Past
    // that it is lost, as one listed is. A held branch is only held here: nothing deletes it on that record.
    const recent = (sha) => {
      if (asOf || !cache) return [];
      const seen = new Map();
      for (const rec of [cache.causeSent, cache.causeHeld, cache.unlisted]) {
        for (const [k, t] of Object.entries(rec ?? {})) if (k.startsWith(`${repo}|`) && Number.isFinite(t)) seen.set(k, Math.max(seen.get(k) ?? t, t));
      }
      return [...seen].filter(([k, t]) => now - t < LIST_FRESH_MS && parse(sha, k.slice(repo.length + 1))).map(([k]) => k.slice(repo.length + 1));
    };
    // Its runs unread (a probe row that can't be placed, Unlisted, or a failed read): its state is unknown and a run of it may
    // be in flight, so it counts against causePairs and keeps its branches, as one in flight does, and no other check goes in
    // its place this tick. The error goes on to its culprit.
    reached.push({ shas, pr: c.pr, wf });
    try {
      const s = await getSrc();
      const files = await s.files(redRun.head_sha);
      for (const sha of shas) sides.push(await causeSide(repo, redRun, sha, c.pr, { a, files, cache, src: s, asOf, wf, history: asOf ? null : runs, sinceMs, now }));
    } catch (e) {
      if (!isRateLimit(e)) {
        causeFlying++;
        for (const x of (await verifyRefs(a, repo)) ?? []) if (shas.some((sha) => parse(sha, x))) keep.add(x);
        for (const x of shas.flatMap(recent)) keep.add(x);
      }
      throw e;
    }
    const repeat = causeRepeats(cfg, c.failures.map((x) => x.failure));
    // Each side's cause branches; null when the repository's branches can't be read: unknown, so a run there may be
    // in flight (#625), and nothing is dispatched or pruned this tick.
    const names = await verifyRefs(a, repo);
    if (!names) unsure = true;
    const refs = shas.map((sha) => (names ? names.filter((x) => parse(sha, x)) : null));
    // The branches each side's listed runs ran on, judged or not (one per run: a branch the legacy path ran again is there
    // twice).
    const ran = shas.map((sha, i) => sides[i].branches.filter((x) => parse(sha, x)));
    // The indices that have run. The legacy path sent a cause check's runs on branches 1 to n at each side and, once every run
    // listed at both sides judged nothing (each cancelled, or failed on infrastructure only), sent both sides again on the same
    // branches, once. An index whose one listed run judged nothing may so have its replacement on the way: its old run says
    // nothing of that one, which is in flight until it is listed, or lost (below). An index that judged, or whose replacement
    // is listed (judged, running or cancelled too), has run.
    // - A replacement listed at either side (an index with two runs) shows the retry went at both: each index of either side
    //   whose one run was made by the first replacement was sent again, though none of its own is listed yet.
    // - With none listed, a check that has judged nothing at either side can't be told by its runs, nor by its branches (the
    //   legacy path sent on a branch already there without moving it), nor by when this tool last dispatched at the commit
    //   (cache.probeHold): the legacy path sent its retry with no delay after the cancellations, and a cache saved before the
    //   retry (a later save failed) comes back with the originals' own probeHold (#665). Only a branch this path made itself
    //   (cache.causeSent, dispatchCause) has its one run listed and nothing else on the way. Any other such index is possibly
    //   pending: it waits from its first sight until it is lost, which holds the repository's cause slot and the check's next
    //   pair for LIST_FRESH_MS at most, once. Without a cache nothing bounds that wait: not held.
    const unlisted = !asOf && cache ? (cache.unlisted ??= {}) : null;
    const told = shas.map((_, i) => new Set(sides[i].map((x) => x.run.head_branch)));
    const made = shas.map((sha, i) => sides[i].branches.map((x, j) => ({ b: x, at: ms(sides[i].made[j]) })).filter((x) => parse(sha, x.b)));
    const count = (i, b) => ran[i].filter((x) => x === b).length;
    const again = made.flatMap((m, i) => m.filter((x) => count(i, x.b) > 1).map((x) => Math.max(...m.filter((y) => y.b === x.b).map((y) => y.at))));
    const retried = again.length ? Math.min(...again) : null;
    const quiet = told.every((t) => !t.size);
    const key = (b) => `${repo}|${b}`;
    // A branch with a generation was made by this path, which sends one run per branch it makes: never sent again, though a
    // restored cache lost its record (cache.causeSent). A held one (cache.causeHeld) is no proof this path made it.
    const ours = (i, b) => parse(shas[i], b).gen != null || cache?.causeSent?.[key(b)] != null;
    // An unreadable time reads as possibly sent again (NaN compares false).
    const resent = (i, x) => (parse(shas[i], x.b).gen != null ? false : retried != null ? !(x.at > retried) : Boolean(quiet && unlisted && kOf(i, x.b) <= n && !ours(i, x.b)));
    const settled = shas.map((_, i) => [...new Set(ran[i].filter((b) => told[i].has(b) || count(i, b) > 1 || !made[i].some((x) => x.b === b && resent(i, x))))]);
    // With repeatInput, a side needs one run only while it has no branch past the first within n: a side of single tries (a
    // commit that refused the repeats, or an earlier tick without them) needs all n, by its branches (#558's review) and its
    // runs' branches, so one whose branches were pruned on a tick that skipped the check stays one (#625's review). Unread
    // branches: all n.
    const single = (i) => !refs[i] || [...refs[i], ...ran[i]].map((b) => kOf(i, b)).some((k) => k > 1 && k <= n);
    const expected = shas.map((_, i) => (repeat && !single(i) ? 1 : n));
    const repeated = expected.map((e) => e === 1 && n > 1);
    // A side's newest branch, and the next: a single try's goes on the branch after it, and a run of repeats' past the n a
    // side of single tries takes, so a run of repeats tried again never reads as a single try.
    const top = (i) => Math.max(0, ...[...(refs[i] ?? []), ...ran[i]].map((b) => kOf(i, b)));
    const next = (i) => (!top(i) ? 1 : repeat && !single(i) ? Math.max(n, top(i)) + 1 : top(i) + 1);
    // A side's branches with no listed run, at any index (one below a listed run too, and one beside an earlier generation's
    // at its index): dispatched, their runs not listed yet (GitHub lists a run a moment after).
    // Each is waiting for LIST_FRESH_MS from when a tick first saw it so (cache.unlisted); past that it is lost (a dispatch
    // that never made its run, or a job stopped between the branch and the dispatch): not kept, so the tick prunes it, and the
    // check goes on past it, rather than holding the repository's one cause check in flight for good (#625's review). Without
    // a cache there is no first sight to count from: waiting.
    // A first sight kept for a branch of this check's that is gone and was lost already (pruned, its deletion's reply lost) is
    // forgotten: no branch is made again under its name, as each new one has its own generation. Seen again, it would wait a
    // fresh window: longer, never shorter. A first sight still within its window is kept, so a list that missed its branch
    // for a tick never restarts it.
    const lostAt = shas.map((sha, i) => {
      for (const b of settled[i]) delete unlisted?.[key(b)];
      if (unlisted && refs[i]) {
        for (const k of Object.keys(unlisted)) {
          const b = k.slice(repo.length + 1);
          if (k.startsWith(`${repo}|`) && parse(sha, b) && !refs[i].includes(b) && now - unlisted[k] >= LIST_FRESH_MS) delete unlisted[k];
        }
      }
      return (refs[i] ?? []).filter((b) => !settled[i].includes(b)).filter((b) => unlisted && now - (unlisted[key(b)] ??= now) >= LIST_FRESH_MS);
    });
    // Each side's recent branches (above) with no listed run that a list which read well omits: in flight, and kept.
    const missing = shas.map((sha, i) => (refs[i] ? recent(sha).filter((b) => !refs[i].includes(b) && !settled[i].includes(b)) : []));
    // In flight (#625): a run of it going, a branch of it waiting for its run, or its branches unknown.
    const flying = shas.map((_, i) => !refs[i] || missing[i].length > 0 || sides[i].some((x) => x.running) || refs[i].some((b) => !settled[i].includes(b) && !lostAt[i].includes(b)));
    const own = () => shas.forEach((_, i) => [...(refs[i] ?? []).filter((b) => !lostAt[i].includes(b)), ...missing[i], ...settled[i]].forEach((b) => keep.add(b)));
    const at = `at #${c.pr}'s parent (${short(c.parent)}) and at #${c.pr} (${short(c.sha)})`;
    const keys = c.failures.map((x) => x.failure.key);
    // Each side's runs that judged (one cancelled, or failed on infrastructure only, judged nothing and is no pass).
    const judged = sides.map((side) => side.filter((x) => x.keys));
    // `before`: the failures that failed at the parent too, so they are older than the culprit.
    const found = (v) => ({ ...verdict(v), before: keys.filter((k) => judged[0].some((x) => x.keys.has(k))) });
    const verdict = (v) => {
      // No failure of the culprit's matches the verdict's key (no keys at all: causeVerdict falls back to keys[0]): nothing to
      // name, so no cause is found, rather than a throw that ends the repository's whole check (2026-12-03).
      const f = c.failures.find((x) => x.failure?.key === v.key)?.failure;
      if (!f) return { action: "inconclusive", reason: `${why}; its cause check named no failure of #${c.pr}'s` };
      const of = (k, i) => `${k} of ${v.runs[i]} run${v.runs[i] === 1 ? "" : "s"}${repeated[i] ? ` of ${n} repeats` : ""}`;
      const failed = [...v.parent, ...v.culprit].map((r) => r.html_url);
      const said = `${what(f)} failed in ${of(v.parent.length, 0)} at #${c.pr}'s parent (${short(c.parent)}) and in ${of(v.culprit.length, 1)} at #${c.pr} (${short(c.sha)})${failed.length ? ` (${failed.join(", ")})` : ""}`;
      if (v.verdict === "caused") return { action: "report", reason: `${why}; ${said}, so #${c.pr} caused it`, caused: v.key };
      if (v.verdict === "race") return { action: "race", reason: `${why}; ${said}: a race on main, not #${c.pr}'s` };
      // Neither cleared nor blamed: no report, no suspect issue and no flake line, as nothing about the cause is known.
      if (v.verdict === "unknown") return { action: "unknown", reason: `${why}; ${said}; cause unknown: it isn't shown passing at #${c.pr}'s parent in ${v.unproven.length} of ${v.runs[0]} run${v.runs[0] === 1 ? "" : "s"} (${v.unproven.map((r) => r.html_url).join(", ")})` };
      return { action: "inconclusive", reason: `${why}; ${said}: no cause found${v.runs.some((r, i) => r < expected[i]) ? ` (runs missing: ${expected.join(" and ")} needed)` : ""}` };
    };
    // The parent failed every failure: attribution is disproved, and no more runs are sent at either side (#625), even while
    // one still goes. One still in flight (a run going, or a branch waiting for its run) counts against causePairs and keeps
    // its branches until its run is listed or it is lost.
    if (keys.length && keys.every((k) => judged[0].some((x) => x.keys.has(k)))) {
      if (flying.some(Boolean)) {
        causeFlying++;
        own();
      }
      return found(causeVerdict(keys, ...judged, expected));
    }
    if (flying.some(Boolean)) {
      causeFlying++;
      own();
      return { action: "wait", reason: `${why}; ${names ? "its cause check is running" : "its cause check waits: its branches can't be read, so a run there may be in flight"}` };
    }
    // The failures no cause run tried (a job that runs only on a push). Once a run at each side failed nothing and still tried
    // none of them, no more runs can say who caused them; a run that failed something may have skipped them for that.
    const untried = [];
    const unproven = "no run started to check ran what failed";
    if (lone && !flaky && !picked && judged.every((side) => side.length)) {
      const vi = verifyOf(cfg, redRun);
      const same = vi?.same ? (j) => sameJob(vi, j) : undefined;
      for (const f of c.failures) {
        let tried = false;
        for (const x of judged.flat()) tried ||= x.keys.has(f.failure.key) || (await triedThere(repo, x.run, f.failure, redRun, { a, cache, same }));
        if (!tried) untried.push(f);
      }
      if (untried.length === c.failures.length && judged.every((side) => side.some((x) => !x.keys.size))) {
        const left = await unpassed();
        if (!left.length) return { action: "inconclusive", reason: `${why}; no cause check run ran what failed, and main passed it since` };
        return { action: "report", reason: `${why}; no cause check run ran what failed, so its cause isn't proven`, unproven, only: left };
      }
    }
    // One pair at a time (#625): one run at each side that still needs one, sent once every culprit is judged (issueCauses).
    // A run listed before counts, from any earlier tick; twice the runs a side needs is its share, so a check whose runs
    // keep being cancelled ends.
    const need = shas.map((_, i) => judged[i].length < expected[i]);
    const spent = shas.some((_, i) => need[i] && sides[i].listed >= 2 * expected[i]);
    if (need.some(Boolean) && !spent) {
      own();
      const samples = shas.flatMap((sha, i) => (need[i] ? [{ sha, i: next(i), repeat: repeat && !single(i) }] : []));
      const started = sides.some((side) => side.listed);
      const said = !started ? `a cause check ${asOf ? "would run" : "runs"} it ${at}`
        : judged.every((j) => !j.length) ? `its cause check ${at} judged nothing (each run cancelled or failed on infrastructure only), so it ${asOf ? "would run" : "runs"} again`
        : `its cause check ${at} has ${judged[0].length} of ${expected[0]} runs at #${c.pr}'s parent and ${judged[1].length} of ${expected[1]} at #${c.pr}: one more ${samples.length > 1 ? "pair" : `run at ${need[0] ? "its parent" : `#${c.pr}`}`} ${asOf ? "would go" : "goes"}`;
      if (asOf) return { action: "wait", reason: `${why}; ${said}` };
      if (!(await fits(redRun, samples.length))) return { action: "wait", reason: `${why}; ${said} when there is room: ${atCap(redRun)}` };
      causeQueue.push({ c, redRun, samples, started, wf, opts: { n, cfg, tests: [...new Set(c.failures.map((x) => x.failure.file).filter(Boolean))], named, files: probeFiles, apply, a, log, cache, gen: causeGen(now) }, lone: lone && !flaky && !picked ? () => unpassed() : null });
      return { action: "wait", reason: `${why}; ${said}` };
    }
    // Every run it needs has finished, or a side has had its share: the parent's runs are read for each key a culprit run
    // failed (provePasses). A verifyInput's `same` makes a retry's job and its first try one job, as for a verify run.
    const vi = verifyOf(cfg, redRun);
    await provePasses(repo, judged[0], c.failures.map((x) => x.failure).filter((f) => judged[1].some((x) => x.keys.has(f.key))), { a, cache, same: vi?.same ? (j) => sameJob(vi, j) : undefined });
    const v = causeVerdict(keys, ...judged, expected);
    // Every cause run listed ended without judging (each cancelled, or failed on infrastructure only). It has no key, and
    // reading one threw on every check for six hours (2026-12-03).
    if (v.state === "none") return { action: "inconclusive", reason: `${why}; its cause check ${at} judged nothing in ${sides[0].listed} and ${sides[1].listed} runs (each cancelled or failed on infrastructure only)` };
    const d = found(v);
    // The check cleared, or couldn't judge, what its runs tried: what none of them tried is still nobody's.
    const left = untried.length && d.action !== "report" ? await unpassed(untried) : [];
    if (left.length) return { action: "report", reason: `${d.reason}; no cause check run ran ${left.map((x) => what(x.failure)).join(", ")}, so its cause isn't proven`, unproven, only: left };
    return d;
  }
  // The cause checks' next runs (byCause's causeQueue), once every culprit is judged: none while `causePairs` checks (1 by
  // default) are in flight in the repository, so ten red workflows' checks never go out at once (#625). A check already
  // started goes first, nearer a verdict; the rest in the order they were judged.
  async function issueCauses() {
    for (const q of [...causeQueue.filter((x) => x.started), ...causeQueue.filter((x) => !x.started)]) {
      const name = `#${q.c.pr}'s cause check for ${stem(q.redRun)}`;
      if (causeFlying >= causePairs) {
        log(`${repo}: ${name} waits: ${causeFlying} cause check${causeFlying === 1 ? "" : "s"} of the repository's ${causeFlying === 1 ? "is" : "are"} in flight, the cap (causePairs ${causePairs})`);
        continue;
      }
      if (!(await fits(q.redRun, q.samples.length))) {
        log(`${repo}: ${name} waits for room: ${atCap(q.redRun)}`);
        continue;
      }
      // Sent, or thrown with its outcome unknown: in flight either way (one refused outright gives its place back, below).
      causeFlying++;
      took(q.redRun, q.samples.length);
      for (const x of q.samples) for (const k of x.repeat ? [x.i, x.i + 1] : [x.i]) keep.add(causeBranch(x.sha, q.c.pr, k, q.wf, q.opts.gen));
      try {
        await dispatchCause(repo, q.redRun, q.samples, q.c.pr, q.opts);
      } catch (e) {
        const none = !e.sent && !e.held && !/outcome unknown/.test(e.message);
        const reporting = none && refusal(e) && q.refused;
        const filing = none && refusal(e) && !q.refused && q.unchecked;
        log(`  could not dispatch ${name} (${e.message.slice(0, 120)}); ${reporting ? "no run will check its cause, so it is reported as unproven" : filing ? "no run will check its cause, so what failed again is filed with none" : "the next tick tries again"}`);
        // Refused before any run went: nothing is in flight, so its place goes to the next check (#625's review). A branch
        // held, not deleted (dispatchCause), may carry a run on its way: its place stays taken.
        if (none) {
          causeFlying--;
          took(q.redRun, -q.samples.length);
        }
        if (reporting) await q.refused();
        if (filing) await q.unchecked().catch((err) => {
          if (isRateLimit(err)) throw err;
          if (held(err, `the issue for ${name}`)) return;
          log(`::error::${repo}: ${name}: its failures could not be filed: ${err.stack ?? err.message}`);
          judgeFailed = true;
          process.exitCode = 1;
        });
      }
    }
  }
  // The issue for those of `nobodys` (each with why no pull request is named) that failed again (unknownIssue). One that failed
  // again when its jobs were re-run at the same commit is filed at once, unless infrastructure stopped both: its next try may pass, and then main reads green with
  // nobody told (#1086). One red at two commits, never re-run, waits minRedMinutes, and so does any whose range is still being
  // bisected. A flake the repository's table lists, one a newer run passed, and one an open fix links or names is somebody's.
  async function fileUnknown(r, s, nobodys) {
    if (!nobodys.size) return;
    const again = await failedTwice(repo, r.newest, { a, cache, files: await s.files(r.newest.head_sha), read: (p) => s.read(r.newest.head_sha, p) });
    const known = await flakesNow(r.newest.head_sha);
    const later = (await s.later?.(r.newest.head_sha)) ?? [];
    const due = [];
    for (const [x, why] of nobodys) {
      const twice = again(x.failure);
      if (!twice && !x.confirmed) continue;
      // It failed once, beside a try that infrastructure stopped, and its run is green.
      if (twice === "infra" && x.passedNow) continue;
      const age = Math.round((now - ms(x.first.failedAt ?? x.first.updated_at)) / 60000);
      if ((!twice || x.failure.infra || (bisects(r.newest) && !x.passedNow)) && age < minRedMinutes) {
        log(`  no issue yet for ${x.failure.key}: red ${age}m of ${minRedMinutes}`);
        continue;
      }
      if (x.failure.file && known.has(x.failure.file)) continue;
      if (!x.passedNow && (await laterPass(repo, runs, r.newest, x.failure, { a, order, max: PASS_LOOK, asOf, cache }))) continue;
      if (asOf) openPrs ??= [];
      else await openPrsNow();
      const { file, job, jobs = [job] } = x.failure;
      const fix = fixForRuns(openPrs, x.failedIn ?? []) ?? (file ? fixForFailure(openPrs, [{ file }]) : openPrs.find((o) => (o.labels ?? []).some((l) => l.name === "fixes-main") && jobs.some((n) => namesJob(`${o.title}\n${o.body ?? ""}`, n))));
      const landed = later.find((c) => (x.failedIn ?? []).some((id) => linksRun(`${c.subject}\n${c.body ?? ""}`, id)) && covers(`${c.subject}\n${c.body ?? ""}`, x, r.results));
      if (landed) {
        log(`  no issue for ${x.failure.key}: ${short(landed.sha)} on main since fixes it`);
        continue;
      }
      if (fix) {
        log(`  no issue for ${x.failure.key}: a fix PR is already open (#${fix.number})`);
        continue;
      }
      due.push({ ...x, twice, unnamed: why });
    }
    if (due.length) await unknownIssue(repo, due, { run: r.newest, all: r.results, apply: apply && !asOf, a, log, src: s, lists: issueLists, cache, order, now });
  }
  // A run that failed twice and then passed before any tick saw it red reads as green (#1086: a consuming app's test did that
  // at one commit), so main's recent runs that took a third try are read for what failed in the two before.
  async function filePassed() {
    if (asOf) return;
    for (const run of runs.filter((r) => r.status === "completed" && r.conclusion === "success" && (r.run_attempt ?? 1) >= 3 && !r.bisect && now - ms(r.updated_at) < KNOWN_HOURS * 3600_000)) {
      const seen = `${repo}|passed|${run.id}|${run.run_attempt}`;
      if (cache?.handled?.[seen]) continue;
      const attempt = run.run_attempt - 1;
      const past = { ...run, conclusion: "failure", run_attempt: attempt, jobs: await allJobs(a, cache, repo, run, { attempt }) };
      const s = await getSrc();
      const { failures = [] } = await runFailures(repo, past, { a, files: await s.files(run.head_sha), cache, read: (p) => s.read(run.head_sha, p) });
      const results = failures.map((failure) => ({ failure, first: past, base: null, runs: 1, failedIn: [run.id], passedNow: true }));
      await fileUnknown({ newest: past, results }, s, new Map(results.map((x) => [x, "it passed when it ran again at the same commit"])));
      if (apply && cache) (cache.handled ??= {})[seen] = now;
    }
  }
  async function judge() {
    // Bisect runs go after every verify run and cause check (each nearer a verdict), the oldest red's first (scan).
    const scans = [];
    for (const v of red) {
      try {
        const s = await getSrc();
        const r = await analyse(repo, v, { a, src: s, cache, asOf, cfg, history: asOf ? null : runs, now });
        if (r.infra) {
          log(`${repo}: ${v.workflow} failed at ${short(v.reds[0].head_sha)} on infrastructure only (${r.infra}); not red, the next run decides`);
          // What infrastructure stopped (a cancelled job, a lost runner) measured nothing: its jobs run again once, so main gets a
          // verdict without waiting for the next push (Tandem's rollup says a cancelled job "cancelled, not judged", 2026-11-26).
          if (!asOf && mayRerun(cfg, v.reds[0])) await rerunFailed(repo, v.reds[0], { apply, a, log, runs, cache, cancelled: true });
          // Stopped again when it ran again, it is a red main nobody has yet, whoever's infrastructure it is.
          const results = (r.stopped ?? []).map((f) => ({ failure: { key: `job ${f.job} :: ${f.step ?? ""}`, test: null, file: null, jobs: [f.job], infra: true, ...f }, first: v.reds[0], base: null, runs: 1, failedIn: [v.reds[0].id] }));
          await fileUnknown({ newest: v.reds[0], results }, s, new Map(results.map((x) => [x, `nothing in it points at the code (${r.infra})`])));
          continue;
        }
        const since = Math.min(...r.results.map((x) => ms(x.first.failedAt ?? x.first.updated_at)));
        const minutes = Math.round((now - since) / 60000);
        log(`${repo}: ${v.workflow} red at ${short(r.newest.head_sha)} (run ${r.newest.id}, ${r.newest.status === "completed" ? "finished" : "failed"} ${hhmm(r.newest.failedAt ?? r.newest.updated_at)}), red ${minutes}m, ${r.results.length} failure${r.results.length > 1 ? "s" : ""}:`);
        for (const x of r.results) log(describe(x));
        const pending = r.results.some((x) => !x.confirmed && !x.flake && !x.outside);
        const reran = pending && !asOf && mayRerun(cfg, r.newest) ? await rerunFailed(repo, r.newest, { apply, a, log, runs, cache }) : false;
        let unproven = null;
        // A failure seen only once (x.once) is reported no sooner than UNPROVEN_MINUTES, whatever minRedMinutes says. One the
        // attempt before didn't fail (its job was skipped there, or failed another test) was seen once too.
        let before = null;
        const seen = async (x) => {
          const again = (r.newest.conclusion === "failure" || r.newest.failedAgain) && !(await firstTry(a, cache, repo, r.newest));
          if (again) before ??= (await runFailures(repo, { ...r.newest, jobs: await allJobs(a, cache, repo, r.newest, { attempt: r.newest.run_attempt - 1 }) }, { a, files: await s.files(r.newest.head_sha), cache, read: (p) => s.read(r.newest.head_sha, p) })).failures ?? [];
          // A job whose log there can't be read failed there, with a test nobody can name: taken as this one.
          const twice = again && before.some((f) => f.key === x.failure.key || (f.unread && (x.failure.jobs ?? [x.failure.job]).includes(f.job)));
          x.once = !twice;
          return twice ? "failed again when its jobs were re-run" : again ? "failed once, when other jobs were re-run" : "failed once, its re-run was cancelled";
        };
        // A first attempt cancelled after a job had failed is not re-run above (the next push usually replaces it). Once no
        // verify run can say (refused, or finished without running what failed), it gets that one re-run here (#1027).
        const cut = r.newest.status === "completed" && r.newest.conclusion === "cancelled" && r.newest.partial;
        const rerunCut = async () => (mayRerun(cfg, r.newest) ? rerunFailed(repo, r.newest, { apply, a, log, runs, cache, cancelled: true }) : { refused: "this repository re-runs it itself, or never" });
        // A run is left to a newer push's. Once one of those ended without a verdict (cancelled), what none of them passed is
        // reported (#1027): a busy main always has another run going, and each may be cancelled in turn.
        const newer = r.newest.status === "completed" ? runs.filter((x) => newerPush(r.newest, [x])) : [];
        const overtaken = newer.some((x) => x.status === "completed");
        const passedSince = async (x) => newer.length > 0 && Boolean(await laterPass(repo, runs, r.newest, x.failure, { a, order, max: PASS_LOOK, asOf, cache }));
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
          if (!(await probeRoom(r.newest))) log(`  not verifying yet: ${atCap(r.newest)}`);
          else {
            const sent = await dispatchVerify(repo, r.newest, { apply, a, log, runs, input: vi && !vi.full ? vi.input : null, jobs, files, alone: takesFiles(cfg, r.newest), sha: verifyShaOf(cfg, r.newest), cache });
            if (sent === true) took(r.newest, 1);
            // Neither way to run it again is open (#770), or its re-run has failed too: nothing more will confirm it.
            else if (sent?.refused && r.newest.status === "completed" && !(await firstTry(a, cache, repo, r.newest))) {
              for (const x of unverified) {
                const how = await seen(x);
                x.untried = x.once ? `${how} and GitHub refused another, so it could be a flake` : how;
              }
            } else if (sent?.refused) {
              if (reran?.refused) unproven = "failed once, and GitHub refused to run it again, so it could be a flake";
              else if (cut && !asOf && (await rerunCut()).refused) unproven = "failed once, its run was cancelled and it could not be run again, so it could be a flake";
              // The repository re-runs its own, or never (mayRerun), and by now it hasn't.
              else if (!cut && r.newest.status === "completed" && !mayRerun(cfg, r.newest)) unproven = "failed once and was not run again, so it could be a flake";
              if (unproven) for (const x of unverified) x.once = true;
            }
            else if (sent === false && overtaken) {
              const first = await firstTry(a, cache, repo, r.newest);
              for (const x of unverified) {
                if (await passedSince(x)) continue;
                const how = first ? "failed once" : await seen(x);
                x.once ||= first;
                x.untried = `${how}, and no newer run judged it${x.once ? ", so it could be a flake" : ""}`;
              }
            }
          }
        }
        // A finished verify run that never ran the failed job and step says nothing of it (triedThere), and nor does one whose
        // step passed with no sign that the test ran (passedUnseen). Once the re-run has failed too, or none is to come, no run will confirm it: reported after its hour all the same, as unproven (#1027).
        if (r.check.state === "done" && !again && r.newest.status === "completed") {
          const missed = [];
          for (const x of unverified) {
            let tried = Boolean(x.rerunning);
            for (const vr of r.check.done) tried ||= await triedThere(repo, vr, x.failure, r.newest, { a, cache, same: r.check.same });
            const unseen = tried && !x.rerunning && (await passedUnseen(repo, r.check.done, x.failure, r.newest, { a, cache, same: r.check.same }));
            if ((!tried || unseen) && !(await passedSince(x))) missed.push({ x, unseen });
          }
          const first = missed.length ? await firstTry(a, cache, repo, r.newest) : false;
          const spent = reran?.refused || overtaken || (missed.length && first && cut && !asOf && (await rerunCut()).refused);
          if (missed.length && (!first || !mayRerun(cfg, r.newest) || spent)) {
            for (const { x, unseen } of missed) {
              const none = unseen ? "a verify run at the same commit passed without showing that this test ran" : "no verify run at the same commit ran what failed";
              const how = first ? "failed once" : await seen(x);
              x.once ||= first;
              x.untried = `${how}${!first && x.once ? " and" : ", and"} ${none}${x.once ? ", so it could be a flake" : ""}`;
            }
          }
        }
        if (again) keep.add(verifyBranch(r.newest.head_sha));
        if (r.check.state === "running") log(`  verifying at ${short(r.newest.head_sha)}: run ${r.check.run.id} on ${r.check.run.own_sha ? `${r.newest.head_branch ?? "main"} ("${verifyTitle(r.newest.head_sha)}")` : r.check.run.head_branch}`);
        if (pending || r.check.state === "running") keep.add(verifyBranch(r.newest.head_sha));
        scans.push(r);
        // Failures with no culprit to report: those with none, and those whose culprit is cleared below.
        const nobodys = new Map(r.results.filter((x) => !x.blame && !x.outside).map((x) => [x, x.why]));
        // One that cfg.flakeIssue lists is tracked there.
        const clear = (x, why) => cfg.flakeIssue || nobodys.set(x, why);
        const cs = culprits(r.results);
        if (!cs.length) {
          log(`  no culprit to report`);
          await fileUnknown(r, s, nobodys);
          continue;
        }
        if (asOf) openPrs ??= [];
        else await openPrsNow();
        const later = await s.later(r.newest.head_sha);
        const after = new Set(later.map((c) => c.sha));
        const changedLater = later.length && s.commits ? (await s.commits(r.newest.head_sha, "refs/remotes/origin/main")).filter((c) => after.has(c.sha)) : [];
        for (const whole of cs.slice(0, 5)) {
          const { c, openPrs: others, held: fixing } = unfixed(whole, openPrs);
          for (const x of changedLater.length ? c.failures : []) x.spared = await otherTestsOnly(s, x.failure, changedLater, x.failedAt ?? r.newest.head_sha, [x.blame, ...(x.blame?.ties ?? [])].map((b) => b?.file).concat(x.blame?.setup ? x.failure.setup ?? [] : []));
          for (const { x, fix } of fixing) log(`  not judging #${c.pr} for ${x.failure.key}: a fix PR is already open (#${fix.number})`);
          try {
            const untried = c.confirmed ? null : c.failures.find((x) => x.untried)?.untried ?? null;
            // Unproven, each failure waits its own time, not that of an older failure of the workflow.
            const least = (x) => (x.once ? Math.max(minRedMinutes, UNPROVEN_MINUTES) : minRedMinutes);
            const age = (x) => Math.round((now - ms(x.first.failedAt ?? x.first.updated_at)) / 60000);
            const waited = (x) => age(x) >= least(x);
            const waiting = c.failures.filter((x) => !x.flake && (unproven || x.untried));
            const stuck = c.confirmed || !waiting.length ? null : unproven ?? untried;
            const due = stuck ? waiting.reduce((x, y) => (age(y) - least(y) > age(x) - least(x) ? y : x)) : null;
            let d = decide(c, { later, openPrs: others, minutes: due ? age(due) : minutes, minRedMinutes: due ? least(due) : minRedMinutes, changedLater, namedOnly: cfg.revertOnlyNamed === true, unproven: stuck });
            if (stuck && d.action === "report") {
              for (const x of waiting.filter(waited)) x.unproven = x.untried ?? unproven;
              d = { ...d, reason: stuck };
            }
            // A reproduced pick from several (revertOnlyNamed) is judged as a culprit is, and its cause check decides; only one
            // that check doesn't prove gets the issue. A consuming app, 2026-11-29: a merge broke three window tests on every run,
            // was picked from five pull requests, got an issue, and main stayed red until a person reverted it.
            const picked = d.action === "issue" ? d.reason.replace(/, not named alone$/, "") : null;
            if (picked) d = { action: "report", reason: "reproduced" };
            let culpritNow = c;
            let ci = [];
            if (d.action === "report") {
              const reasons = [];
              for (const x of c.failures) {
                const before = x.base?.created_at ?? x.first.created_at;
                const key = `${wfKey(r.newest)}|${before}|${c.parent ?? ""}`;
                if (!earlier.has(key) && !x.touched && !x.cleared) earlier.set(key, await earlierReds(repo, r.newest, before, { a, files: await s.files(r.newest.head_sha), cache, src: s, until: now, bisect: bisects(r.newest), keep: beforeTree(order, c.parent, before), history: asOf ? null : runs }).catch(unlessLimited([])));
                earlierOf.set(x, earlier.get(key) ?? []);
                reasons.push(knownBefore(x, { pr: c.pr, earlier: earlierOf.get(x), flakes: await flakesNow(r.newest.head_sha), flakeDoc: cfg.knownFlakes }));
                const seen = reasons.at(-1) && !x.touched && !x.cleared ? seenBefore(x.failure, earlierOf.get(x)) : null;
                if (seen) declined.push(earlierLine(c.pr, x.failure, seen));
                if (seen) clear(x, reasons.at(-1));
                else if (reasons.at(-1)) nobodys.set(x, reasons.at(-1));
              }
              if (reasons.every(Boolean)) {
                d = { action: "known", reason: [...new Set(reasons)].join("; ") };
              } else if (reasons.some(Boolean)) {
                for (const [i, x] of c.failures.entries()) if (reasons[i]) log(`  not blaming #${c.pr} for ${x.failure.key}: ${reasons[i]}`);
                culpritNow = { ...c, failures: c.failures.filter((_, i) => !reasons[i]) };
              }
              ci = d.action === "report" ? culpritNow.failures.filter((x) => x.ciOnly) : [];
              if (ci.length && ci.length === culpritNow.failures.length) d = { action: "ci-only", reason: ci[0].ciOnly };
              else if (ci.length) {
                for (const x of ci) {
                  log(`  not blaming #${c.pr} for ${x.failure.key}: ${x.ciOnly}`);
                  nobodys.set(x, x.ciOnly);
                }
                culpritNow = { ...culpritNow, failures: culpritNow.failures.filter((x) => !x.ciOnly) };
              }
              // An unproven one has no cause check: GitHub refuses those runs too.
              const proven = !culpritNow.failures.some((x) => x.unproven);
              if (d.action === "report" && proven) d = reproducedNow(culpritNow) ?? d;
              if (d.action === "report" && proven) d = (await byCause(culpritNow, r.newest, picked)) ?? d;
              if (picked && (d.action === "race" || d.action === "inconclusive")) d = { action: "issue", reason: d.reason, before: d.before };
            }
            log(`  culprit #${c.pr} "${c.subject.slice(0, 90)}": ${d.action === "report" ? (d.reason === "reproduced" ? "report" : `report: ${d.reason}`) : `${d.action === "wait" ? "report pending" : d.action === "issue" ? "a suspect issue" : "not reporting"}: ${d.reason}`}`);
            if (d.action === "flake") {
              for (const x of culpritNow.failures) {
                const line = flakeLine(c.pr, x, r.newest);
                log(`  not reported, a flake to fix: ${line}`);
                declined.push(line);
                clear(x, "it passed when its workflow ran again at the same commit");
              }
              continue;
            }
            if (d.action === "ci-only") {
              for (const x of ci) {
                const line = ciOnlyLine(c.pr, x, r.newest);
                log(`  not reported, not its cause: ${line}`);
                declined.push(line);
                clear(x, x.ciOnly);
              }
              continue;
            }
            if (d.action === "race" || d.action === "inconclusive") {
              log(`  not reported, ${d.action === "race" ? "a race on main" : "no cause found"}: #${c.pr}`);
              declined.push(`#${c.pr}: ${d.reason}`);
              for (const x of culpritNow.failures) clear(x, d.action === "race" ? "it looks like a race on main" : "its cause check found no cause");
              continue;
            }
            if (d.action === "known") {
              // Its comment says none of the failures is the culprit's, which nobody knows of one left to its open fix.
              if (!fixing.length) await postKnown(repo, c, c.failures.map((x) => knownBefore(x, { pr: c.pr, earlier: earlierOf.get(x) ?? [], flakes: flakes ?? new Map(), flakeDoc: cfg.knownFlakes })), { run: r.newest, apply: apply && !asOf, a, log }).catch((e) => held(e, `the evidence on #${c.pr}`) || log(`  could not post the evidence on #${c.pr}: ${e.message}`));
              continue;
            }
            if (d.action === "issue") {
              await suspectIssue(repo, c, d.reason, { run: r.newest, before: d.before, judged: culpritNow, apply: apply && !asOf, a, log, lists: issueLists }).catch((e) => held(e, `the issue for #${c.pr}`) || log(`  could not open the issue for #${c.pr}: ${e.message}`));
              continue;
            }
            const publish = async (caused) => {
              // Beside a confirmed one, a failure no verify run tried is named too, as unproven.
              for (const x of culpritNow.failures) if (x.untried && waited(x)) x.unproven = x.untried;
              const { earned, flaky, once } = earnedOf(culpritNow.failures, caused);
              for (const x of flaky) {
                const line = flakeLine(c.pr, x, r.newest);
                log(`  not in #${c.pr}'s report, a flake to fix: ${line}`);
                declined.push(line);
                clear(x, "it passed when its workflow ran again at the same commit");
              }
              for (const x of once) log(`  not in #${c.pr}'s report, failed once so far: ${x.failure.key}`);
              if (earned.length) await report(repo, { ...culpritNow, failures: earned }, { run: r.newest, minutes, apply: apply && !asOf, a, log, src: s, lists: issueLists, cache, all: r.results, now });
            };
            // A cause check that only asks whether a failure nothing #N changed reaches is its own, refused (issueCauses): two
            // red runs confirm the failure, not who caused it, so it is reported as unproven rather than never (#1027).
            const causeUnproven = (none) => {
              for (const x of culpritNow.failures) if (x.confirmed) x.unproven = `${x.runs >= 2 ? `failed in ${x.runs} main runs` : "failed again at the same commit"}, but nothing #${c.pr} changed reaches it and ${none}, so its cause isn't proven`;
            };
            // Its hour is its own, not an older failure's of the same workflow.
            const young = () => {
              const x = culpritNow.failures.find((y) => age(y) < minRedMinutes);
              if (x) log(`  report pending: ${x.failure.key} has been red ${age(x)}m of ${minRedMinutes}`);
              return Boolean(x);
            };
            const queued = causeQueue.find((q) => q.c === culpritNow);
            // No run can check whether it is this culprit's, so what failed again is filed with no cause rather than never.
            if (queued) queued.unchecked = () => fileUnknown(r, s, new Map(queued.c.failures.map((x) => [x, `#${c.pr} is only the likeliest cause, and no run could be started to check it`])));
            if (queued?.lone) {
              queued.refused = async () => {
                if (young()) return;
                try {
                  const left = await queued.lone();
                  if (!left.length) return void log(`  not reporting #${c.pr}: main passed the failure since`);
                  culpritNow = { ...culpritNow, failures: left };
                  causeUnproven("no run could be started to check");
                  const asked = new Set(nobodys.keys());
                  await publish(null);
                  await fileUnknown(r, s, new Map([...nobodys].filter(([x]) => !asked.has(x))));
                } catch (err) {
                  if (isRateLimit(err)) throw err;
                  if (held(err, `#${c.pr}'s report`)) return;
                  log(`::error::${repo}: ${v.workflow}: culprit #${c.pr} could not be reported: ${err.stack ?? err.message}`);
                  judgeFailed = true;
                  process.exitCode = 1;
                }
              };
            }
            if (d.only) culpritNow = { ...culpritNow, failures: d.only };
            if (d.unproven && young()) continue;
            if (d.unproven) causeUnproven(d.unproven);
            if (d.action === "report") await publish(d.unproven ? null : d.caused);
          } catch (err) {
            if (isRateLimit(err)) throw err;
            if (held(err, `#${c.pr}'s report`)) continue;
            // One culprit's error is its own: said with its stack, and the other culprits are still judged.
            log(`::error::${repo}: ${v.workflow}: culprit #${c.pr} could not be judged: ${err.stack ?? err.message}`);
            judgeFailed = true;
            process.exitCode = 1;
          }
        }
        await fileUnknown(r, s, nobodys);
      } catch (err) {
        if (isRateLimit(err)) throw err;
        if (held(err, `${v.workflow}'s reports`)) continue;
        // One workflow's error is its own: said with its stack, and the rest are still judged (2026-12-03: one undefined read
        // in a cause check stopped every check of a consuming app for six hours).
        log(`::error::${repo}: ${v.workflow} could not be judged: ${err.stack ?? err.message}`);
        judgeFailed = true;
        process.exitCode = 1;
      }
    }
    try {
      await holdWitnessed();
      await issueCauses();
    } catch (err) {
      if (isRateLimit(err)) throw err;
      if (!held(err, "its cause checks")) {
        log(`::error::${repo}: cause checks could not be dispatched: ${err.stack ?? err.message}`);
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
        if (held(err, "its scan")) continue;
        log(`::error::${repo}: ${r.newest.name ?? "a workflow"} could not be scanned: ${err.stack ?? err.message}`);
        judgeFailed = true;
        process.exitCode = 1;
      }
    }
  }
}

// GitHub's quota running out says nothing about main: a tick that hits it waits for the next one, with a warning, and never fails.
// GitHub says "rate limit exceeded", and for a quota already spent "rate limit already exceeded" (GraphQL's HTTP 403 as gh
// gives it): missed, a consuming app's judging run read 222 runs' jobs by REST in its place (2026-12-09).
const RATE_LIMIT = /rate limit (?:already )?exceeded|secondary rate limit/i;
export const isRateLimit = (e) => RATE_LIMIT.test(e?.message ?? "");
// A catch that stands in `fallback` for a failed read, but not for one the quota refused: that ends the tick (main).
const unlessLimited = (fallback) => (e) => {
  if (isRateLimit(e)) throw e;
  return fallback;
};
// How long a report's comment, once posted or seen, is kept as said (report): past it, an issue still open is read for again.
const KEPT_COMMENTED_MS = 7 * 86400_000;
const ghOutput = (k, v) => process.env.GITHUB_OUTPUT && appendFileSync(process.env.GITHUB_OUTPUT, `${k}=${v}\n`);

export async function main(argv = process.argv.slice(2), now = Date.now(), base = api, { source = gitSource, output = ghOutput } = {}) {
  const counter = counted(base);
  const opt = (name) => (argv.includes(name) ? argv[argv.indexOf(name) + 1] : null);
  const apply = argv.includes("--apply");
  const asOf = opt("--as-of");
  const self = opt("--self");
  const only = self ?? opt("--repo");
  const cachePath = opt("--cache");
  // While a repository's row is still on, the central cron makes its reports, so its own caller only re-runs: nothing is
  // reported twice, and the change that takes the row out hands the reports to the caller at once (#997).
  const central = self !== null && CONFIG.repos[self]?.enabled === true;
  const rerunOnly = argv.includes("--rerun-only") || central;
  const cache = cachePath ? (existsSync(cachePath) ? JSON.parse(readFileSync(cachePath, "utf8")) : {}) : null;
  // This run's own reads of a run still going, so none is sent twice (not saved: the run's jobs change).
  if (cache) Object.defineProperty(cache, "live", { value: new Map() });
  const a = conditional(counter, cache, now);
  if (asOf && apply) throw new Error("--as-of replays the past: it never acts (drop --apply)");
  console.log(apply ? "auto-revert: applying" : `auto-revert: dry run${asOf ? ` as of ${asOf}` : ""} (pass --apply to act)`);
  if (central) console.log(`${self}: the central cron still reports here, so this only re-runs`);
  const repos = self ? { [self]: { ...CONFIG.repos[self], enabled: true } } : CONFIG.repos;
  for (const [repo, cfg] of Object.entries(repos)) {
    if (only && only !== repo) continue;
    if (!cfg.enabled && !only) {
      console.log(`${repo}: disabled in auto-revert.json`);
      continue;
    }
    try {
      await check(repo, cfg, { a, now: asOf ? ms(asOf) : now, apply: apply && cfg.enabled, asOf, gitDir: opt("--git"), cache, source, rerunOnly });
      // Only from a repository's own caller: the central job's app may not re-run anything.
      if (self && !asOf) await rerunReleases(repo, cfg, { a, now, apply: apply && cfg.enabled, cache });
    } catch (err) {
      // GitHub's answer, not a fault here: a later tick reads again, and the run stays green.
      if (err instanceof OutOfDate) {
        console.log(`::warning::${repo}: judged nothing: ${err.message}`);
        continue;
      }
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
    for (const [k, v] of Object.entries(cache.lists ?? {})) if (now - v.at >= (v.judged ? HIDDEN_KEPT_MS : LIST_FRESH_MS)) delete cache.lists[k];
    for (const [k, v] of Object.entries(cache.probes ?? {})) if (now - v.at >= LIST_FRESH_MS) delete cache.probes[k];
    for (const [k, at] of Object.entries(cache.probeHold ?? {})) if (now - at >= LIST_FRESH_MS) delete cache.probeHold[k];
    for (const [k, at] of Object.entries(cache.unlisted ?? {})) if (now - at >= KEPT_COMMENTED_MS) delete cache.unlisted[k];
    for (const [k, at] of Object.entries(cache.causeSent ?? {})) if (now - at >= KEPT_COMMENTED_MS) delete cache.causeSent[k];
    for (const [k, at] of Object.entries(cache.causeHeld ?? {})) if (now - at >= KEPT_COMMENTED_MS) delete cache.causeHeld[k];
    for (const [k, at] of Object.entries(cache.commented ?? {})) if (now - at >= KEPT_COMMENTED_MS) delete cache.commented[k];
    for (const [k, at] of Object.entries(cache.handled ?? {})) if (now - at >= KEPT_COMMENTED_MS) delete cache.handled[k];
    a.prune?.();
    mkdirSync(dirname(cachePath), { recursive: true });
    writeFileSync(cachePath, JSON.stringify(cache));
  }
  const { GET, POST, graphql, query, by, free = 0 } = a.calls;
  const top = Object.entries(by).sort((x, y) => y[1] - x[1]).slice(0, 6).map(([p, n]) => `${n} ${p}`).join(", ");
  console.log(`auto-revert: ${GET + query + POST + graphql} API calls (${GET + query} read, ${POST + graphql} write)${query ? `; ${GET} REST reads, ${query} GraphQL` : ""}${free ? `; ${free} REST reads free (304, unchanged)` : ""}${top ? `; most read: ${top}` : ""}`);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) await main();
