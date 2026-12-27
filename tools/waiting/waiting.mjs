#!/usr/bin/env node
// What has waited too long for an answer, in every public repository of ours, as one list: ourostack/.github#767.
// A run can pass, fail or be cancelled without testing or shipping anything. So this never goes by one run's colour: a
// workflow's wait starts at its oldest run with no answer, and carries over when a newer run replaces that one.
//
//   node tools/waiting/waiting.mjs                                            print the list
//   node tools/waiting/waiting.mjs --at 2026-12-26T01:45:00Z owner/repo ...   the same as it was then, for those repositories
//   node tools/waiting/waiting.mjs --update-issue                             write the list's issue in $GITHUB_REPOSITORY
//
// Merged app changes that no TestFlight build carries come from each app's own `testers-wait` issue, which Slugger's
// hourly look keeps, because reading App Store Connect needs Apple's key.
// It only shows. It stops, holds and cancels nothing, and no check depends on it.
import { pathToFileURL } from "node:url";
import { fmtAge, gh, minutesBetween } from "../pr-clock/pr-clock.mjs";
import { InfraError, exitInfra } from "../infra/infra.mjs";

export const LATE_MIN = 8 * 60;
const DAYS = 14; // a wait older than this has other problems, and each day costs reads
const OWNERS = ["ourostack", "spoonjoy"];
const TITLE = "Waiting too long for an answer";
const LABEL = "waiting-too-long";
const iso = (ms) => new Date(ms).toISOString().replace(/\.\d+Z$/, "Z");
const stamp = (time) => iso(Date.parse(time)).slice(0, 16).replace("T", " ");

const noMachine = (job) => job.conclusion === "cancelled" && !job.steps?.length;
export const isMac = (job) => (job.labels ?? []).some((label) => /mac|xcode/i.test(label));

/** A failed run answered if one of its jobs really failed. A job made after one that got no machine only passes that on. */
export function answered(jobs) {
  const lost = jobs.filter(noMachine).map((job) => job.completed_at).sort()[0];
  return jobs.some((job) => ["failure", "timed_out"].includes(job.conclusion) && job.steps?.length && !(lost && job.created_at >= lost));
}

/** What a run came to at `at`: "answer", "nothing to do", "open", "no answer", or "failed", which only its jobs can settle. */
export function outcome(run, at) {
  if (run.status !== "completed" || run.updated_at > at) return "open";
  if (run.conclusion === "success") return "answer";
  if (run.conclusion === "failure" || run.conclusion === "timed_out") return "failed";
  return run.conclusion === "cancelled" ? "no answer" : "nothing to do";
}

/** One workflow's runs with no answer since its last one, oldest first. `runs` is newest first; `jobsOf` reads a run's jobs. */
export async function unanswered(runs, at, jobsOf) {
  const waiting = [];
  for await (const run of runs) {
    if (run.created_at > at || run.event === "workflow_dispatch" || run.event.startsWith("pull_request")) continue;
    const came = outcome(run, at);
    if (came === "nothing to do") continue;
    if (came === "answer" || (came === "failed" && answered(await jobsOf(run)))) break;
    waiting.unshift(run);
  }
  return waiting;
}

/** What its runs waited for, from the ones that lasted longest: a machine, or their turn behind other jobs. */
export async function why(waiting, at, jobsOf) {
  const lasted = (run) => Date.parse(outcome(run, at) === "open" ? at : run.updated_at) - Date.parse(run.created_at);
  let turn;
  for (const run of [...waiting].sort((a, b) => lasted(b) - lasted(a)).slice(0, 5)) {
    // GitHub gives a job a start time while it's still queued, so its steps say whether it began.
    const stuck = (await jobsOf(run)).filter((job) => job.created_at <= at && (noMachine(job) || (job.status !== "completed" && !job.steps?.length) || (job.steps?.length && job.started_at > at)));
    // A job that hasn't asked for a machine yet has no labels: it waits behind others in its concurrency group.
    const job = stuck.find((job) => job.labels?.length);
    if (job) return { mac: isMac(job), job: job.name, run };
    if (stuck.length) turn ??= { turn: true, job: stuck[0].name, run };
  }
  return turn ?? {};
}

const url = (repo, run) => `https://github.com/${repo}/actions/runs/${run.id}`;
const text = (words) => words.replace(/[|\r\n]+/g, " ").replace(/@/g, "@\u200b").replace(/\s+/g, " ").trim();

/** What an app's own issue says: held on purpose or not, since when, and how many changes each platform is missing. */
export function fromIssue(issue) {
  const body = issue.body ?? "";
  const platforms = body.split(/^## /m).slice(2).map((part) => {
    const [name] = part.split("\n");
    const [first, ...rest] = [...part.matchAll(/^- (.*) \(([0-9a-f]{9}), (\S+ \S+) UTC\)$/gm)].map(([, title, , merged]) => ({ title, merged: `${merged.replace(" ", "T")}:00Z` }));
    return { name, count: Number(part.match(/(\d+) app change/)?.[1] ?? 1 + rest.length), first };
  }).filter(({ first }) => first);
  return { held: /^- .*(is holding builds, since|Builds are held by)/m.test(body), platforms, since: platforms.map(({ first }) => first.merged).sort()[0] };
}

const count = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

export function render({ workflows, apps, unread = [], repos }, at) {
  const age = (since) => minutesBetween(since, at);
  const rows = [];
  const held = apps.filter((app) => app.held);
  for (const app of apps.filter((app) => !app.held && app.since)) {
    rows.push({ since: app.since, repo: app.repo, what: `Merged app changes in no TestFlight build. ${app.platforms.map(({ name, count: n, first }) => `${name}: ${n}, the oldest “${text(first.title)}”`).join(". ")}`, reason: `[What stopped them](${app.url})` });
  }
  const late = workflows.filter(({ waiting }) => age(waiting[0].created_at) >= LATE_MIN);
  const short = late.filter(({ cause }) => cause.mac);
  for (const { repo, name, waiting, cause } of late.filter(({ cause }) => !cause.mac)) {
    rows.push({ since: waiting[0].created_at, repo, what: `${text(name)}: ${count(waiting.length, "run")} without an answer, the first for “${text(waiting[0].display_title)}”`,
      reason: cause.turn ? `[${text(cause.job)}](${url(repo, cause.run)}) waited its turn behind other jobs` : cause.job ? `No machine for [${text(cause.job)}](${url(repo, cause.run)})` : waiting.length > 1 ? `[Each run](${url(repo, waiting[0])}) was stopped or replaced before it finished` : outcome(waiting[0], at) === "open" ? `[Still running](${url(repo, waiting[0])})` : `[Stopped](${url(repo, waiting[0])}) before it finished, and nothing ran since` });
  }
  if (short.length) {
    const since = short.map(({ waiting }) => waiting[0].created_at).sort()[0];
    const each = [...short].sort((a, b) => a.waiting[0].created_at.localeCompare(b.waiting[0].created_at));
    rows.push({ since, repo: count(new Set(short.map(({ repo }) => repo)).size, "repository", "repositories"), what: `Not enough Macs: ${each.map(({ repo, name, waiting, cause }) => `[${text(name)}](${url(repo, cause.run)}) in ${repo} (${fmtAge(age(waiting[0].created_at))}, ${count(waiting.length, "run")})`).join(", ")}`, reason: "No Mac came" });
  }
  rows.sort((a, b) => a.since.localeCompare(b.since));
  const out = [rows.length ? "The oldest is first. A wait starts at the oldest thing with no answer, and goes on when a newer run replaces that one. A test that failed is an answer." : "Nothing has waited over 8 hours for an answer.", ""];
  if (rows.length) out.push("| Waiting | Where | What | Why |", "| --: | --- | --- | --- |", ...rows.map(({ since, repo, what, reason }) => `| ${fmtAge(age(since))} | ${repo} | ${what} | ${reason} |`), "");
  if (held.length) out.push(`Held on purpose, so not listed: ${held.map(({ repo, url }) => `[${repo}](${url})`).join(", ")}.`, "");
  if (unread.length) out.push(`**Couldn't read, so they may have more:** ${unread.join(", ")}.`, "");
  out.push(`<sub>Checked ${stamp(at)} UTC across ${count(repos, "public repository", "public repositories")}. This looks every hour, so if that time is over 3 hours old, it has stopped. It shows waits over 8 hours that began in the last ${DAYS} days, and it stops nothing.</sub>`);
  return { title: rows.length ? `${TITLE}: ${rows.length}` : `${TITLE}: nothing`, body: out.join("\n"), rows };
}

async function* pages(path, list, read) {
  for (let page = 1; page <= 10; page++) {
    const batch = (await read(`${path}&per_page=100&page=${page}`))[list];
    yield* batch;
    if (batch.length < 100) return;
  }
}

/** One repository: each workflow on its default branch that has had no answer for too long, and why. */
export async function lookAt({ full_name: repo, default_branch: branch }, at, read = gh) {
  const from = iso(Date.parse(at) - DAYS * 86_400_000);
  const runs = `/repos/${repo}/actions/runs?branch=${encodeURIComponent(branch)}&created=${from}..${at}`;
  // Only a workflow with a run that didn't pass can be waiting. In a replay, a run that passed since was still open.
  const suspects = new Map();
  const replay = Date.now() - Date.parse(at) > 3_600_000;
  for (const status of replay ? [""] : ["cancelled", "failure", "timed_out", "queued", "pending", "in_progress", "waiting"])
    for await (const run of pages(`${runs}${status && `&status=${status}`}`, "workflow_runs", read)) suspects.set(run.workflow_id, run);
  const kept = new Map();
  const jobsOf = async ({ id }) => {
    if (!kept.has(id)) kept.set(id, (await read(`/repos/${repo}/actions/runs/${id}/jobs?per_page=100`)).jobs);
    return kept.get(id);
  };
  const found = [];
  for (const [id, { path }] of suspects) {
    if (!path.startsWith(".github/")) continue; // GitHub's own, such as Pages
    const waiting = await unanswered(pages(`/repos/${repo}/actions/workflows/${id}/runs?branch=${encodeURIComponent(branch)}&created=${from}..${at}`, "workflow_runs", read), at, jobsOf);
    if (!waiting.length || minutesBetween(waiting[0].created_at, at) < LATE_MIN) continue;
    // One that was deleted or switched off will never answer.
    const { name, state } = await read(`/repos/${repo}/actions/workflows/${id}`);
    if (state !== "active") continue;
    found.push({ repo, name, waiting, cause: await why(waiting, at, jobsOf) });
  }
  return found;
}

export async function lookAtAll(at, only = [], read = gh) {
  const repos = [];
  if (only.length) for (const name of only) repos.push(await read(`/repos/${name}`));
  else for (const owner of OWNERS) for (let page = 1, more = true; more; page++) {
    const batch = await read(`/orgs/${owner}/repos?type=public&per_page=100&page=${page}`);
    repos.push(...batch.filter(({ archived }) => !archived));
    more = batch.length === 100;
  }
  if (!repos.length) throw new Error("no repository could be read");
  const workflows = [], apps = [], unread = [];
  const queue = repos.filter(({ pushed_at }) => Date.parse(at) - Date.parse(pushed_at) < DAYS * 86_400_000);
  await Promise.all(Array.from({ length: 6 }, async () => { for (let repo; (repo = queue.shift());) {
    try {
      workflows.push(...await lookAt(repo, at, read));
      for (const issue of await read(`/repos/${repo.full_name}/issues?state=open&labels=testers-wait`)) apps.push({ repo: repo.full_name, url: issue.html_url, ...fromIssue(issue) });
    } catch (error) {
      console.error(`could not read ${repo.full_name}: ${error.message}`);
      unread.push(repo.full_name);
    }
  } }));
  if (unread.length === repos.length) throw new Error("no repository could be read");
  return { workflows, apps, unread: unread.sort(), repos: repos.length };
}

async function updateIssue({ title, body }) {
  const list = `/repos/${process.env.GITHUB_REPOSITORY ?? "ourostack/.github"}/issues`;
  const [issue] = await gh(`${list}?labels=${LABEL}&state=open&per_page=1`);
  return (await gh(issue ? `${list}/${issue.number}` : list, issue ? { method: "PATCH", body: { title, body } } : { method: "POST", body: { title, body, labels: [LABEL] } })).html_url;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2);
  const at = args[0] === "--at" ? iso(Date.parse(args.splice(0, 2)[1])) : iso(Date.now());
  try {
    const view = render(await lookAtAll(at, args.filter((arg) => !arg.startsWith("--"))), at);
    console.log(`# ${view.title}\n\n${view.body}`);
    if (args.includes("--update-issue")) console.log(await updateIssue(view));
  } catch (error) {
    if (!(error instanceof InfraError)) throw error;
    exitInfra(error);
  }
}
