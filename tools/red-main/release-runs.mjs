#!/usr/bin/env node
import { pathToFileURL } from "node:url";
import { api, isIssue, openIssue, runJobs, runList, wholeList } from "./auto-revert.mjs";

const PER_PAGE = 100;
const marker = (repo, workflow) => `<!-- red-main release ${repo} ${workflow} -->`;

export function releaseSha(name, prefix) {
  if (typeof name !== "string" || typeof prefix !== "string" || !name.startsWith(prefix)) return null;
  const sha = name.slice(prefix.length);
  return /^[0-9a-f]{40}$/i.test(sha) ? sha.toLowerCase() : null;
}

export function releaseFailureSteps(jobs) {
  return jobs.flatMap((job) => job.conclusion === "failure"
    ? (job.steps ?? []).filter((step) => step.conclusion === "failure").map((step) => ({ job: job.name, step: step.name }))
    : []);
}

const safe = (value) => String(value ?? "unknown").replace(/[\\`]/g, "\\$&").replace(/[\r\n]+/g, " ");
const issueSha = (body) => /^Built commit: `([0-9a-f]{40})`$/m.exec(String(body ?? ""))?.[1] ?? null;
const time = (value) => typeof value === "string" && Number.isFinite(Date.parse(value)) ? Date.parse(value) : null;

async function laterSuccess(repo, failedSha, failedAt, passing, a) {
  const passedSha = releaseSha(passing.name, passing.prefix);
  if (!passedSha) return false;
  if (failedSha === passedSha) {
    const passAt = time(passing.created_at);
    return passAt !== null && failedAt !== null && passAt > failedAt;
  }
  const comparison = await a.get(`/repos/${repo}/compare/${failedSha}...${passedSha}`);
  if (!["ahead", "behind", "identical", "diverged"].includes(comparison?.status)) {
    throw new Error(`can't compare release commits ${failedSha.slice(0, 12)} and ${passedSha.slice(0, 12)}`);
  }
  return comparison.status === "ahead";
}

function validWorkflow(value) {
  return typeof value === "string" && /^[A-Za-z0-9_.-]+\.ya?ml$/.test(value);
}

function validRepo(value) {
  return typeof value === "string" && /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(value);
}

function failureBody(repo, workflow, release, markerText) {
  const failures = release.failures.map(({ job, step }) => `- Job \`${safe(job)}\`, step \`${safe(step)}\``);
  return [
    `The \`${workflow}\` release failed while building commit ${release.sha}.`,
    "",
    `Built commit: \`${release.sha}\``,
    `Workflow run: https://github.com/${repo}/actions/runs/${release.run.id}`,
    "",
    "Failing steps:",
    ...failures,
    "",
    markerText,
  ].join("\n");
}

export async function reportReleaseRun(repo, workflow, runId, runNamePrefix, {
  a = api,
  apply = true,
  log = console.log,
  getJobs = (run) => runJobs(a, null, repo, run),
} = {}) {
  if (!validRepo(repo) || !validWorkflow(workflow) || !/^\d+$/.test(String(runId)) || Number(runId) < 1 || !runNamePrefix) {
    throw new Error("release report needs a repository, workflow file, run id, and run-name prefix");
  }

  const runPath = `/repos/${repo}/actions/runs/${runId}`;
  const run = await a.get(runPath);
  if (run?.id !== Number(runId) || run.event !== "workflow_run" || run.head_branch !== "main" ||
      run.path?.split("@")[0] !== `.github/workflows/${workflow}` || !releaseSha(run.name, runNamePrefix)) {
    log(`${repo}: run ${runId} is not a configured main release; nothing to report`);
    return null;
  }
  const sha = releaseSha(run.name, runNamePrefix);
  const markerText = marker(repo, workflow);
  const title = `Release build failed: ${workflow}`;
  const open = await wholeList((path) => a.get(path), `/repos/${repo}/issues?state=open&per_page=${PER_PAGE}`, isIssue);
  if (!open) throw new Error(`can't tell which ${repo} release issue is open`);
  const issue = open.find((entry) => !entry.pull_request && String(entry.body).includes(markerText));

  if (run.status !== "completed" || run.conclusion === "cancelled") {
    log(`${repo}: release run ${runId} is ${run.status}/${run.conclusion}; nothing to report`);
    return null;
  }

  if (run.conclusion === "success") {
    if (!issue) return null;
    const failedSha = issueSha(issue.body);
    const failedAt = time(issue.created_at);
    if (!failedSha) throw new Error(`release issue #${issue.number} has no built commit`);
    if (await laterSuccess(repo, failedSha, failedAt, { ...run, prefix: runNamePrefix }, a)) {
      log(`${apply ? "" : "would "}close #${issue.number}: a later release passed`);
      if (apply) await a.patch(`/repos/${repo}/issues/${issue.number}`, { state: "closed", state_reason: "completed" });
    }
    return null;
  }

  if (run.conclusion !== "failure") {
    log(`${repo}: release run ${runId} concluded ${run.conclusion}; nothing to report`);
    return null;
  }

  const failures = releaseFailureSteps(await getJobs(run));
  if (!failures.length) {
    log(`${repo}: release run ${runId} has no failed build step; nothing to report`);
    return null;
  }

  const successPath = `/repos/${repo}/actions/workflows/${workflow}/runs?event=workflow_run&branch=main&status=success&per_page=${PER_PAGE}`;
  const successBody = await a.get(successPath);
  const passingRuns = runList(successBody, successPath, { page: 1, perPage: PER_PAGE })
    .filter((r) => r.event === "workflow_run" && r.head_branch === "main" && r.conclusion === "success" && releaseSha(r.name, runNamePrefix));
  const failureAt = time(run.created_at);
  let failureCleared = false;
  for (const passing of passingRuns) {
    if (await laterSuccess(repo, sha, failureAt, { ...passing, prefix: runNamePrefix }, a)) {
      failureCleared = true;
      break;
    }
  }

  if (failureCleared) {
    if (!issue) {
      log(`${repo}: ${sha.slice(0, 12)} failed, but a later release already passed`);
      return null;
    }
    const failedSha = issueSha(issue.body);
    const failedAt = time(issue.created_at);
    if (!failedSha) throw new Error(`release issue #${issue.number} has no built commit`);
    for (const passing of passingRuns) {
      if (await laterSuccess(repo, failedSha, failedAt, { ...passing, prefix: runNamePrefix }, a)) {
        log(`${apply ? "" : "would "}close #${issue.number}: a later release already passed`);
        if (apply) await a.patch(`/repos/${repo}/issues/${issue.number}`, { state: "closed", state_reason: "completed" });
        return null;
      }
    }
    return issue;
  }

  const body = failureBody(repo, workflow, { run, sha, failures }, markerText);
  if (issue) {
    if (issue.title !== title || issue.body !== body) {
      log(`${apply ? "" : "would "}update #${issue.number}: ${sha.slice(0, 12)} failed at ${failures.map((f) => f.step).join(", ")}`);
      if (apply) await a.patch(`/repos/${repo}/issues/${issue.number}`, { title, body });
    } else {
      log(`${repo}: ${sha.slice(0, 12)} still fails in ${workflow}, already tracked`);
    }
    return issue;
  }

  log(`${apply ? "" : "would "}open "${title}" for ${sha.slice(0, 12)}: ${failures.map((f) => f.step).join(", ")}`);
  if (!apply) return null;
  return a.post(`/repos/${repo}/issues`, { title, body }, { made: openIssue(a, repo, title, markerText) });
}

function option(argv, name) {
  const index = argv.indexOf(name);
  return index < 0 ? null : argv[index + 1] ?? null;
}

export async function main(argv = process.argv.slice(2)) {
  await reportReleaseRun(
    option(argv, "--repo") ?? process.env.GITHUB_REPOSITORY,
    option(argv, "--workflow") ?? process.env.RELEASE_WORKFLOW,
    option(argv, "--run-id") ?? process.env.RELEASE_RUN_ID,
    option(argv, "--name-prefix") ?? process.env.RELEASE_RUN_NAME_PREFIX,
    { apply: argv.includes("--apply") },
  );
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) main();
