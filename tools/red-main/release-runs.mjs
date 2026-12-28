#!/usr/bin/env node
// Opens one issue in an app's repository when its release workflow fails in a step of its own, and closes it when a later
// release gets that step right. red-main.mjs and auto-revert.mjs read main's push runs only, so a release that starts when
// main's checks finish (a workflow_run run) reached nobody (#908). release-report-reusable.yml runs this for each finished
// release; README.md has the caller. By hand, a dry run on any past run:
//   node tools/red-main/release-runs.mjs --repo owner/repo --workflow testflight.yml --run-id 123 --name-prefix "TestFlight "
//
// - The commit is read from the run's name. A workflow_run run's own head_sha is main's head when the run was made, which can
//   be newer than what it built.
// - Only a failed step counts. A run replaced by a newer commit is cancelled, and a job that never got a Mac has no failed step.
// - A pass counts only if the step that failed ran and passed. A release that finds main has moved on passes with every build
//   job skipped, so its run's conclusion proves nothing. A release whose steps all passed but where another job never got a Mac
//   is red, and still proves the step works.
import { pathToFileURL } from "node:url";
import { api, isIssue, openIssue, runJobs, runList, wholeList } from "./auto-revert.mjs";

const EVENTS = ["workflow_run", "workflow_dispatch"];
const FINISHED = ["success", "failure"];
// Only an issue this job opened is its own: the repository is public, so anyone can write the marker in one.
const REPORTER = "github-actions[bot]";
const markerOf = (repo, workflow) => `<!-- red-main release ${repo} ${workflow} -->`;

export function releaseSha(name, prefix) {
  if (typeof name !== "string" || !name.startsWith(prefix)) return null;
  const sha = name.slice(prefix.length);
  return /^[0-9a-f]{40}$/.test(sha) ? sha : null;
}

// A job's name can carry the commit it built ("Spoonjoy on iPhone Duo at <sha>"), so the same job is named differently in each run.
const sameJob = (name) => String(name).replace(/[0-9a-f]{40}/g, "<commit>");

export const failedSteps = (jobs) => jobs.filter((job) => job.conclusion === "failure")
  .flatMap((job) => (job.steps ?? []).filter((step) => step.conclusion === "failure").map((step) => ({ job: sameJob(job.name), step: step.name })));

// Whether each step that failed passed in these jobs. A step its job no longer has counts as passed when that job did.
export const fixedIn = (jobs, failures) => failures.every(({ job, step }) => jobs.some((j) => {
  if (sameJob(j.name) !== job || j.conclusion !== "success") return false;
  const same = (j.steps ?? []).filter((s) => s.name === step);
  return same.every((s) => s.conclusion === "success");
}));

// What the issue records about its failure, for the runs that come later. "<" is escaped so no name can end the comment.
const record = (failure) => `<!-- release-failure ${JSON.stringify(failure).replace(/[<>]/g, (c) => (c === "<" ? "\\u003c" : "\\u003e"))} -->`;
export function recorded(body) {
  try {
    const failure = JSON.parse(/<!-- release-failure (\{.*\}) -->/.exec(String(body ?? ""))[1]);
    return /^[0-9a-f]{40}$/.test(failure.sha) && Number.isFinite(Date.parse(failure.started)) && failure.steps.length ? failure : null;
  } catch {
    return null;
  }
}

const code = (value) => `\`${String(value).replace(/`/g, "'").replace(/\s+/g, " ")}\``;

export function issueBody(repo, workflow, runId, failure) {
  return [
    `The release of ${failure.sha} failed in a step of its own, so that build may not have reached anyone.`,
    "",
    ...failure.steps.map(({ job, step }) => `- ${code(step)} failed in ${code(job)}`),
    "",
    `The run: https://github.com/${repo}/actions/runs/${runId}`,
    "",
    "This issue closes by itself when a later release gets past what failed. A newer failure replaces what it says.",
    "",
    markerOf(repo, workflow),
    record(failure),
  ].join("\n");
}

export async function reportReleaseRun(repo, workflow, runId, prefix, { a = api, apply = false, log = console.log } = {}) {
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo ?? "") || !/^[\w.-]+\.ya?ml$/.test(workflow ?? "") || !/^[1-9]\d*$/.test(String(runId ?? "")) || !prefix) {
    throw new Error("needs a repository, the release workflow's file name, a run id and the run name's prefix");
  }
  const say = (did, would) => log(`${repo}: ${apply ? did : would}`);
  const isRelease = (r) => EVENTS.includes(r.event) && r.head_branch === "main" && r.path?.split("@")[0] === `.github/workflows/${workflow}` && releaseSha(r.name, prefix) !== null;
  const judged = (r) => r.status === "completed" && FINISHED.includes(r.conclusion);
  const started = (r) => r.run_started_at ?? r.created_at;
  const jobsOf = async (r) => {
    const all = [];
    for (let page = 1; ; page++) {
      const jobs = await runJobs((path) => a.get(path), null, repo, r, { page });
      all.push(...jobs);
      if (jobs.length < 100) return all;
    }
  };
  // Whether what failed at `failure` was built again later: a newer commit, or the same one started again.
  const isLater = async (failure, r) => {
    const sha = releaseSha(r.name, prefix);
    if (sha === failure.sha) return Date.parse(started(r)) > Date.parse(failure.started);
    const { status } = await a.get(`/repos/${repo}/compare/${failure.sha}...${sha}`);
    if (!["ahead", "behind", "diverged"].includes(status)) throw new Error(`can't tell which of ${failure.sha.slice(0, 12)} and ${sha.slice(0, 12)} is newer`);
    return status === "ahead";
  };

  const run = await a.get(`/repos/${repo}/actions/runs/${runId}`);
  if (!isRelease(run)) {
    log(`${repo}: run ${runId} ("${run.name}") isn't a release of main named "${prefix}<commit>" from ${workflow}; nothing to report`);
    return;
  }
  if (!judged(run)) {
    log(`${repo}: run ${runId} is ${run.conclusion ?? run.status}; nothing to report`);
    return;
  }
  const sha = releaseSha(run.name, prefix);
  const jobs = await jobsOf(run);
  const steps = failedSteps(jobs);
  const marker = markerOf(repo, workflow);
  const issues = await wholeList((path) => a.get(path), `/repos/${repo}/issues?state=open&creator=${encodeURIComponent(REPORTER)}&per_page=100`, isIssue);
  if (!issues) throw new Error(`can't read ${repo}'s open issues`);
  const open = issues.filter((i) => !i.pull_request && String(i.body).includes(marker));

  if (!steps.length) {
    let closed = 0;
    for (const issue of open) {
      const failure = recorded(issue.body);
      if (!failure || !fixedIn(jobs, failure.steps) || !(await isLater(failure, run))) continue;
      closed++;
      say(`closing #${issue.number}: run ${runId} got past what failed`, `would close #${issue.number}: run ${runId} got past what failed`);
      if (apply) await a.patch(`/repos/${repo}/issues/${issue.number}`, { state: "closed", state_reason: "completed" });
    }
    if (!closed) log(`${repo}: run ${runId} has no failed step, and closes nothing`);
    return;
  }

  const failure = { sha, started: started(run), steps };
  const title = `Release failed: ${workflow}`;
  const body = issueBody(repo, workflow, runId, failure);
  const [issue] = open;
  const known = issue && recorded(issue.body);
  if (known && known.sha !== sha && !(await isLater(known, run))) {
    log(`${repo}: #${issue.number} already has a failure of a commit that isn't older than ${sha.slice(0, 12)}; left as it is`);
    return;
  }
  // An old release run again can fail after a newer one has passed.
  const path = `/repos/${repo}/actions/workflows/${workflow}/runs?branch=main&status=completed&per_page=100`;
  const later = runList(await a.get(path), path, { perPage: 100 })
    .filter((r) => r.id !== run.id && isRelease(r) && judged(r) && Date.parse(r.created_at) > Date.parse(run.created_at));
  for (const r of later) {
    if ((await isLater(failure, r)) && fixedIn(await jobsOf(r), steps)) {
      log(`${repo}: ${sha.slice(0, 12)} failed, but the later release in run ${r.id} got past that; nothing to report`);
      return;
    }
  }
  const what = `${sha.slice(0, 12)} failed at ${steps.map((s) => s.step).join(", ")}`;
  if (issue) {
    say(`updating #${issue.number}: ${what}`, `would update #${issue.number}: ${what}`);
    if (apply) await a.patch(`/repos/${repo}/issues/${issue.number}`, { title, body });
    return;
  }
  say(`opening "${title}": ${what}`, `would open "${title}": ${what}`);
  if (apply) await a.post(`/repos/${repo}/issues`, { title, body }, { made: openIssue(a, repo, title, marker) });
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const args = process.argv.slice(2);
  const option = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);
  await reportReleaseRun(option("--repo"), option("--workflow"), option("--run-id"), option("--name-prefix"), { apply: args.includes("--apply") });
}
