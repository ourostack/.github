#!/usr/bin/env node
// Keeps one issue in an app's repository on the steps its releases fail at, and closes it once each has passed again.
// red-main.mjs and auto-revert.mjs read main's push runs only, so a release that starts when main's checks finish (a
// workflow_run run) reached nobody (#908). release-report-reusable.yml runs this for each finished release; README.md has
// the caller. By hand, a dry run on any past run:
//   node tools/red-main/release-runs.mjs --repo owner/repo --workflow testflight.yml --run-id 123 --name-prefix "TestFlight " --publish-step "Publish"
//
// - The commit is read from the run's name. A workflow_run run's own head_sha is main's head when the run was made, which can
//   be newer than what it built.
// - A failure is a step that failed in a run that failed, or a step that ran until its job's time limit, which alone ends the
//   run as cancelled. A run replaced by a newer commit, and a job that never got a Mac or lost it, have neither. A job marked
//   continue-on-error counts only when its run failed for another reason, such as a job that never got a Mac.
// - Only runs that follow main's checks open or add to the issue. A release started by hand has someone watching it, and can
//   name a commit that main never had. One that passes can still close the issue.
// - Each failed step stays on the issue until a later release passes that step. A run's conclusion alone proves nothing: a
//   release that finds main has moved on passes with every build job skipped, and one whose steps all passed is red when
//   another job never got a Mac. A release that passed and did its publish step clears everything, because the step that
//   failed can be in a job that runs only as a second try.
import { pathToFileURL } from "node:url";
import { defaultBranch } from "./red-main.mjs";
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

const steps = (jobs, wanted) => jobs.flatMap((job) => (job.steps ?? []).filter((step) => wanted(job, step)).map((step) => ({ job: sameJob(job.name), step: step.name })));
const sameStep = (f, g) => f.job === g.job && f.step === g.step;

export const passedStep = (jobs, { job, step }) => jobs.some((j) => {
  if (sameJob(j.name) !== job || j.conclusion !== "success") return false;
  // A step its job no longer has counts as passed when the job did.
  return (j.steps ?? []).filter((s) => s.name === step).every((s) => s.conclusion === "success");
});

// What the issue records for the runs that come later. "<" and ">" are escaped, so no name can end the comment.
const record = (failures) => `<!-- release-failures ${JSON.stringify(failures).replace(/</g, "\\u003c").replace(/>/g, "\\u003e")} -->`;
export function recorded(body) {
  try {
    const failures = JSON.parse(/<!-- release-failures (\[.*\]) -->/.exec(String(body ?? ""))[1]);
    const valid = (f) => typeof f.job === "string" && typeof f.step === "string" && /^[0-9a-f]{40}$/.test(f.sha) && Number.isInteger(f.run) && Number.isFinite(Date.parse(f.started));
    return failures.length && failures.every(valid) ? failures : null;
  } catch {
    return null;
  }
}

const code = (value) => `\`${String(value).replace(/`/g, "'").replace(/\s+/g, " ")}\``;

export function issueBody(repo, workflow, failures) {
  return [
    "A release failed in a step of its own, so that build may not have reached anyone.",
    "",
    ...failures.map((f) => `- ${code(f.step)} failed in ${code(f.job)}, building ${f.sha}: https://github.com/${repo}/actions/runs/${f.run}`),
    "",
    "Each line goes when a later release gets past that step, and the issue closes with the last one.",
    "",
    markerOf(repo, workflow),
    record(failures),
  ].join("\n");
}

export async function reportReleaseRun(repo, workflow, runId, prefix, publishStep, { a = api, apply = false, log = console.log } = {}) {
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo ?? "") || !/^[\w.-]+\.ya?ml$/.test(workflow ?? "") || !/^[1-9]\d*$/.test(String(runId ?? "")) || !prefix || !publishStep) {
    throw new Error("needs a repository, the release workflow's file name, a run id, the run name's prefix and the publish step's name");
  }
  const say = (did, would) => log(`${repo}: ${apply ? did : would}`);
  const branch = await defaultBranch(repo, (path) => a.get(path));
  const isRelease = (r) => EVENTS.includes(r.event) && r.head_branch === branch && r.path?.split("@")[0] === `.github/workflows/${workflow}` && releaseSha(r.name, prefix) !== null;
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
  // Whether run `r` built what failed again later: a newer commit, or the same one started again.
  const compared = new Map();
  const isLater = async (failure, r) => {
    const sha = releaseSha(r.name, prefix);
    if (sha === failure.sha) return Date.parse(started(r)) > Date.parse(failure.started);
    const range = `${failure.sha}...${sha}`;
    if (!compared.has(range)) compared.set(range, (await a.get(`/repos/${repo}/compare/${range}`)).status);
    if (!["ahead", "behind", "diverged"].includes(compared.get(range))) throw new Error(`can't tell which commit of ${range} is newer`);
    return compared.get(range) === "ahead";
  };
  // Whether run `r` shows a failure is over, given its jobs.
  const published = (r, jobs) => r.conclusion === "success" && steps(jobs, (j, s) => s.name === publishStep && s.conclusion === "success").length > 0;
  const clears = async (failure, r, jobs) => (passedStep(jobs, failure) || published(r, jobs)) && isLater(failure, r);
  // GitHub ends a job at its time limit as cancelled, with an annotation. A Mac that died gets the same one, but its step is
  // never closed.
  const timedOut = async (jobs) => {
    const out = [];
    for (const job of jobs.filter((j) => j.conclusion === "cancelled" && j.runner_name && j.steps?.every((s) => s.status === "completed"))) {
      const notes = await a.get(`/repos/${repo}/check-runs/${job.id}/annotations?per_page=100`);
      if (notes.some((n) => /exceeded the maximum execution time/.test(n.message))) out.push(...steps([job], (_, s) => s.conclusion === "cancelled").slice(0, 1));
    }
    return out;
  };

  const run = await a.get(`/repos/${repo}/actions/runs/${runId}`);
  if (!isRelease(run)) {
    log(`${repo}: run ${runId} ("${run.name}") isn't a release of ${branch} named "${prefix}<commit>" from ${workflow}; nothing to report`);
    return;
  }
  if (!judged(run) && run.conclusion !== "cancelled") {
    log(`${repo}: run ${runId} is ${run.conclusion ?? run.status}; nothing to report`);
    return;
  }
  const sha = releaseSha(run.name, prefix);
  const jobs = await jobsOf(run);
  const failed = run.conclusion === "failure" ? steps(jobs, (j, step) => j.conclusion === "failure" && step.conclusion === "failure") : [];
  const failing = run.conclusion !== "success" && run.event === "workflow_run"
    ? [...failed, ...(await timedOut(jobs))]
      .filter((f, i, all) => all.findIndex((g) => sameStep(f, g)) === i).map((f) => ({ ...f, sha, run: run.id, started: started(run) }))
    : [];
  if (run.conclusion === "cancelled" && !failing.length) {
    log(`${repo}: run ${runId} was cancelled, and no step ran out of time; nothing to report`);
    return;
  }
  const marker = markerOf(repo, workflow);
  const issues = await wholeList((path) => a.get(path), `/repos/${repo}/issues?state=open&creator=${encodeURIComponent(REPORTER)}&per_page=100`, isIssue);
  if (!issues) throw new Error(`can't read ${repo}'s open issues`);
  const issue = issues.find((i) => !i.pull_request && String(i.body).includes(marker));
  const known = recorded(issue?.body) ?? [];

  const left = [];
  for (const failure of known) {
    const again = failing.findIndex((f) => sameStep(f, failure));
    if (again >= 0 && (await isLater(failure, run))) continue;
    if (again >= 0) failing.splice(again, 1);
    if (again >= 0 || !(await clears(failure, run, jobs))) left.push(failure);
  }
  // An old release run again can fail at what a newer one has already got past.
  if (failing.length) {
    const path = `/repos/${repo}/actions/workflows/${workflow}/runs?branch=${encodeURIComponent(branch)}&status=completed&per_page=100`;
    const later = runList(await a.get(path), path, { perPage: 100 })
      .filter((r) => r.id !== run.id && isRelease(r) && judged(r) && Date.parse(r.created_at) > Date.parse(run.created_at));
    for (const r of later) {
      if (!failing.length) break;
      if (!(await isLater(failing[0], r))) continue;
      const theirs = await jobsOf(r);
      for (const failure of [...failing]) {
        if (!(await clears(failure, r, theirs))) continue;
        log(`${repo}: "${failure.step}" failed at ${sha.slice(0, 12)}, but the later release in run ${r.id} got past it`);
        failing.splice(failing.indexOf(failure), 1);
      }
    }
  }

  const now = [...left, ...failing];
  const what = now.map((f) => `"${f.step}" at ${f.sha.slice(0, 12)}`).join(", ");
  if (!now.length && issue && (known.length || published(run, jobs))) {
    say(`closing #${issue.number}: run ${runId} got past what failed`, `would close #${issue.number}: run ${runId} got past what failed`);
    if (apply) await a.patch(`/repos/${repo}/issues/${issue.number}`, { state: "closed", state_reason: "completed" });
  } else if (!now.length || JSON.stringify(now) === JSON.stringify(known)) {
    log(`${repo}: run ${runId} changes nothing; ${now.length ? `#${issue.number} still has ${what}` : "no failed step to report"}`);
  } else {
    const title = `Release failed: ${workflow}`;
    const body = issueBody(repo, workflow, now);
    if (issue) {
      say(`updating #${issue.number}: ${what}`, `would update #${issue.number}: ${what}`);
      if (apply) await a.patch(`/repos/${repo}/issues/${issue.number}`, { title, body });
    } else {
      say(`opening "${title}": ${what}`, `would open "${title}": ${what}`);
      if (apply) await a.post(`/repos/${repo}/issues`, { title, body }, { made: openIssue(a, repo, title, marker) });
    }
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const args = process.argv.slice(2);
  const option = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);
  await reportReleaseRun(option("--repo"), option("--workflow"), option("--run-id"), option("--name-prefix"), option("--publish-step"), { apply: args.includes("--apply") });
}
