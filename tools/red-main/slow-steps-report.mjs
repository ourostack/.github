#!/usr/bin/env node
// Reconcile reports for completed slow-step scans. A failed or partial scan never closes anything.
import { createHash } from "node:crypto";
import { appendFileSync, closeSync, mkdirSync, openSync, readFileSync, renameSync, writeSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { makeGet, QuotaFloor } from "./red-main.mjs";
import { readRecords } from "./slow-steps-read.mjs";
import { detect } from "./slow-steps.mjs";
import { saveCache } from "./slow-steps-scan.mjs";
import { reportAll } from "./slow-checks.mjs";
import { ORGS, call, updateIssue, watched } from "./watched.mjs";

const DAY = 86400000;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const sha = (s) => createHash("sha256").update(s).digest("hex").slice(0, 16);
const markerFor = (repo, step) => sha(`${repo}\n${step}`);
const titleFor = (step) => `CI step needs attention: ${step.replace(/[\u0000-\u001f\u007f]/g, " ").trim()}`.slice(0, 256);

export function groupIncidents(repo, events) {
  const groups = new Map();
  for (const event of events) {
    if (!groups.has(event.step)) groups.set(event.step, []);
    groups.get(event.step).push(event);
  }
  return [...groups].map(([step, incidents]) => ({
    repo, step, incidents: incidents.sort((a, b) => a.at.localeCompare(b.at)),
    qualifies: new Set(incidents.map((x) => x.run)).size >= 2 || incidents.some((x) => x.timeout),
  }));
}

function sectionId(repo, step) {
  return markerFor(repo, step);
}

export function updateSection(body, repo, step, events, related, now = Date.now()) {
  const id = sectionId(repo, step);
  const start = `<!-- red-main-slow:${id}:start -->`;
  const end = `<!-- red-main-slow:${id}:end -->`;
  const lastSeen = events.reduce((latest, e) => Math.max(latest, Date.parse(e.at)), 0);
  const rows = [
    start,
    `Last seen: ${new Date(lastSeen).toISOString()}`,
    `Checked: ${new Date(now).toISOString()}`,
    ...(events.at(-1)?.kinds.includes("near-limit") ? [
      `Job limit: ${events.at(-1).limit}s; median successful job time: ${Math.round(events.at(-1).jobMedian)}s across ${events.at(-1).successfulRuns} sampled runs in one day; stopped at this limit in ${events.at(-1).timeoutRuns} distinct runs in seven days.`,
    ] : []),
    ...events.slice(-30).map((e) => `- ${e.kinds.join(", ")} in [${e.job} / ${e.step}](${e.url})${e.seconds ? `; ${Math.round(e.seconds)}s vs ${Math.round(e.median)}s median` : ""}${e.timeout ? "; job timed out" : ""}`),
    ...(related === null ? ["", "GitHub's search didn't answer this time, so reports from other repositories aren't listed."] : []),
    ...(related?.length ? ["", "Related reports for this step in other repositories:", ...related.map((i) => `- [${i.title}](${i.html_url})`)] : []),
    end,
  ];
  const text = rows.join("\n");
  const startAt = body.indexOf(start);
  const endAt = startAt < 0 ? -1 : body.indexOf(end, startAt + start.length);
  const prefix = body.trimEnd();
  return endAt < 0 ? `${prefix ? `${prefix}\n\n` : ""}${text}\n` : `${body.slice(0, startAt)}${text}${body.slice(endAt + end.length)}`;
}

function sectionInfos(body) {
  return [...(body ?? "").matchAll(/<!-- red-main-slow:([a-f0-9]{16}):start -->\nLast seen: ([^\n]+)/g)]
    .map((m) => ({ id: m[1], lastSeen: Date.parse(m[2]) }));
}

export async function wholeIssues(get, repo, state = "open") {
  const all = [];
  const seen = new Set();
  for (let page = 1; ; page++) {
    const result = await get(`/repos/${repo}/issues?state=${state}&sort=created&direction=asc&per_page=100&page=${page}`);
    if (!Array.isArray(result) || result.some((item) => !Number.isSafeInteger(item.number))) {
      throw new Error(`Issue list for ${repo} is incomplete`);
    }
    for (const issue of result) {
      if (seen.has(issue.number)) continue;
      seen.add(issue.number);
      all.push(issue);
    }
    if (result.length < 100) break;
  }
  return all.filter((i) => !i.pull_request).map((i) => ({ ...i, body: String(i.body ?? "") }));
}

// The other reports of this step, or null when GitHub couldn't be asked. They help whoever fixes it, so they never hold up a report.
export async function searchRelated(step, currentRepo, search, publicRepos) {
  const phrase = step.replace(/"/g, "").trim().slice(0, 120);
  const q = `${ORGS.map((org) => `org:${org}`).join(" ")} is:issue "${phrase}"`;
  const result = await search(`/search/issues?q=${encodeURIComponent(q)}&per_page=100`);
  if (!Array.isArray(result?.items) || !Number.isInteger(result.total_count)) return null;
  if (result.total_count > 1000) return []; // a name like "Test" is in everything, so its matches say nothing
  return result.items
    .map((item) => ({ ...item, repo: item.repository_url?.split("/").slice(-2).join("/") }))
    .filter((item) => item.repo !== currentRepo && publicRepos.has(item.repo) && `${item.title ?? ""}\n${item.body ?? ""}`.toLowerCase().includes(phrase.toLowerCase()))
    .slice(0, 15)
    .map(({ title, html_url }) => ({ title, html_url }))
    .sort((a, b) => a.title.localeCompare(b.title) || a.html_url.localeCompare(b.html_url));
}

export async function reconcile(repo, events, { get, send, search, publicRepos = new Set(), now = Date.now() }) {
  const issues = await wholeIssues(get, repo, "open");
  const groups = groupIncidents(repo, events);
  const updates = new Map();
  const relatedCache = new Map();

  for (const group of groups) {
    const id = sectionId(repo, group.step);
    const has = (issue) => String(issue.body).includes(`<!-- red-main-slow:${id}:start -->`);
    const linked = (issue) => !String(issue.body).includes("<!-- slow-checks:") && group.incidents.some((event) => String(issue.body).includes(event.url));
    const existing = issues.find(has) ?? issues.find(linked);
    if (!group.qualifies && !existing) continue;
    let related = relatedCache.get(group.step);
    if (related === undefined) {
      related = await searchRelated(group.step, repo, search, publicRepos);
      relatedCache.set(group.step, related);
    }
    if (existing) {
      const previous = updates.get(existing.number);
      updates.set(existing.number, {
        issue: existing,
        body: updateSection(previous?.body ?? existing.body, repo, group.step, group.incidents, related, now),
      });
    } else {
      const title = titleFor(group.step);
      const body = updateSection("", repo, group.step, group.incidents, related, now);
      const created = await send("POST", `/repos/${repo}/issues`, { title, body });
      if (!Number.isSafeInteger(created.number) || typeof created.body !== "string") throw new Error(`Issue creation in ${repo} returned an incomplete record`);
      issues.push(created);
      updates.set(created.number, { issue: created, body });
    }
  }

  for (const { issue, body } of updates.values()) {
    if (issue.body !== body) {
      const updated = await send("PATCH", `/repos/${repo}/issues/${issue.number}`, { body });
      issue.body = updated.body ?? body;
    }
  }

  const currentIds = new Set(groups.map((g) => sectionId(repo, g.step)));
  const closed = [];
  for (const issue of issues) {
    const infos = sectionInfos(issue.body);
    const lastSeen = infos.reduce((latest, info) => Math.max(latest, info.lastSeen), 0);
    if (!infos.length || infos.some((info) => currentIds.has(info.id)) || now - lastSeen < 7 * DAY) continue;
    const result = await send("PATCH", `/repos/${repo}/issues/${issue.number}`, { state: "closed", state_reason: "completed" });
    closed.push(result.html_url ?? issue.html_url);
  }
  return { openedOrUpdated: [...updates.values()].map((x) => x.issue.html_url), closed };
}

async function listPublicRepos(get) {
  const publicRepos = new Set();
  const watchedRepos = new Set();
  for (const org of ORGS) {
    for (let page = 1; ; page++) {
      const result = await get(`/orgs/${org}/repos?type=public&per_page=100&page=${page}`);
      if (!Array.isArray(result)) throw new Error(`Public repository list for ${org} is malformed`);
      for (const repo of result) {
        if (repo.private === false && typeof repo.full_name === "string") {
          publicRepos.add(repo.full_name);
          if (repo.archived === false && repo.fork === false && watched.has(repo.full_name)) {
            watchedRepos.add(repo.full_name);
          }
        }
      }
      if (result.length < 100) break;
    }
  }
  return { publicRepos, watchedRepos: [...watchedRepos].sort() };
}

// `state` says where to start and when each repository was last read in full. What was read of each is kept apart from it, and
// only one repository's is in memory at a time.
export async function runMonitor({ get, send, search, state = {}, open = () => ({}), keep = () => {}, now = Date.now(), maxReads = 6000, log = console.log, canWrite = () => true }) {
  let lists;
  try { lists = await listPublicRepos(get); } catch (error) {
    if (!(error instanceof QuotaFloor || /Stopped at/.test(error.message))) throw error;
    log(`PARTIAL: ${error.message}; no repository was read`);
    return { partial: true, completed: 0, failed: 0, repos: 0 };
  }
  const { publicRepos, watchedRepos: all } = lists;
  const watchedRepos = all.filter(canWrite);
  if (watchedRepos.length < all.length) log(`Not read, because the issue reporter can't write there: ${all.filter((repo) => !canWrite(repo)).join(", ")}`);
  // Start where the last scan stopped, or the last repositories would never be read on busy days.
  const at = Math.max(0, watchedRepos.indexOf(state.next));
  const repos = [...watchedRepos.slice(at), ...watchedRepos.slice(0, at)];
  delete state.next;
  // One seen for the first time counts from now, so a new repository has time to be read.
  state.finished = Object.fromEntries(watchedRepos.map((repo) => [repo, state.finished?.[repo] ?? now]));
  let failed = 0;
  let completed = 0;
  for (const repo of repos) {
    if (get.calls?.total >= maxReads) {
      state.next = repo;
      log(`PARTIAL: read cap reached after ${completed}/${repos.length} repositories; no incomplete repository was reconciled`);
      return { partial: true, completed, failed, repos: repos.length };
    }
    const cache = open(repo);
    try {
      const records = await readRecords(repo, now, get, cache, every(120000, () => keep(repo, cache)));
      const events = detect(records, now);
      const result = await reconcile(repo, events, { get, send, search, publicRepos, now });
      completed++;
      state.finished[repo] = now;
      log(`${repo}: ${events.length} finding(s); ${result.openedOrUpdated.length} issue(s) updated; ${result.closed.length} closed`);
    } catch (error) {
      if (error instanceof QuotaFloor || /Stopped at/.test(error.message)) {
        state.next = repo;
        log(`PARTIAL: ${error.message}; no issue reconciliation for incomplete repository ${repo}`);
        return { partial: true, completed, failed, repos: repos.length };
      }
      failed++;
      log(`${repo}: not reconciled (${error.message})`);
    } finally {
      keep(repo, cache);
    }
  }
  return { partial: failed > 0, completed, failed, repos: repos.length };
}

const OVERDUE = 5 * DAY; // a first pass over every repository takes about three days
const utcDay = (t) => new Date(t).toISOString().slice(0, 10);

/** The repositories no scan has read to the end for five days. A scan that stops early is green, so nothing else says so. */
export const overdue = (state, now = Date.now()) => Object.entries(state.finished ?? {})
  .filter(([, at]) => now - at > OVERDUE)
  .map(([repo, at]) => ({ repo, since: utcDay(at) }));

export const OVERDUE_ISSUE = {
  title: "Nobody is looking for stalled CI steps in these repositories",
  marker: "<!-- slow-steps-overdue -->",
  none: "every repository was read in full in the last five days",
  body: (found) => [
    "The scan that reports CI steps that stall hasn't read these to the end for over five days, so a step that stalls there goes unreported:",
    "",
    ...found.map((f) => `- [ ] ${f.repo}, since ${f.since} or earlier`),
    "",
    "**To fix it,** open [the newest scans](https://github.com/ourostack/.github/actions/workflows/slow-steps.yml). Each one says which repositories it finished, why it stopped, and where the next one starts. When each starts where the last one did, what they read isn't being kept.",
    "",
    "Each scan rewrites this issue, and closes it when the list is empty.",
    "",
    "<!-- slow-steps-overdue -->",
  ].join("\n"),
};

// Stop reading at the read cap or the time budget, so a long scan ends in order and its cache is kept for the next one.
// `spare` is what it leaves of this hour's allowance, which every job of this repository shares: when it's gone, required checks fail (#1364).
// It leaves `spare` reads, or what the repository's other jobs spend at `othersPerMinute` until the allowance refills and `margin`
// more, if that's more.
// GitHub can keep two counts for one token, and which it enforces isn't known, so each count it told us of must have that left.
export function limited(read, { maxReads, until, spare = 0, othersPerMinute = 0, margin = 0 }, clock = Date.now, wait = sleep) {
  const keep = (reset) => Math.max(spare, Math.ceil(othersPerMinute * (reset ? Math.max(0, (reset * 1000 - clock()) / 60000) : 60)) + margin);
  const short = () => (read.calls.counts?.length ? read.calls.counts : read.calls.remaining != null ? [read.calls] : []).find((c) => c.remaining < keep(c.reset));
  const get = async (path) => {
    for (let tries = 1; ; tries++) {
      if (read.calls.total >= maxReads) throw new Error(`Stopped at read cap (${maxReads})`);
      if (clock() >= until) throw new Error("Stopped at the time budget");
      const low = short();
      if (low) throw new Error(`Stopped at ${low.remaining} reads left this hour, kept for this repository's other jobs`);
      try {
        return await read(path);
      } catch (error) {
        // Among thousands of reads a few get a server error or a dropped connection.
        if (tries === 3 || !/^5\d\d |fetch failed|terminated/.test(error.message)) throw error;
        await wait(2000 * tries);
      }
    }
  };
  get.calls = read.calls;
  return get;
}

// GitHub allows 30 searches a minute, counted apart from other reads, so the shared floor doesn't apply here. The same step
// name comes up in several repositories: ask once. Answers null when GitHub doesn't.
export function searcher(ask = fetch, wait = sleep) {
  const answers = new Map();
  let ready = Promise.resolve();
  return (path) => {
    if (!answers.has(path)) {
      const turn = ready;
      const answer = turn.then(async () => {
        const response = await ask(`https://api.github.com${path}`, { headers: { authorization: `Bearer ${process.env.GH_TOKEN}`, accept: "application/vnd.github+json" } });
        return response.ok ? response.json() : null;
      }).catch(() => null);
      ready = answer.then(() => wait(2100));
      answers.set(path, answer);
    }
    return answers.get(path);
  };
}

// One entry to a line: a busy repository's eleven days are over 500 MB, more than the longest text Node can hold.
export function saveLines(file, cache) {
  const out = openSync(`${file}.new`, "w", 0o600);
  try {
    let lines = "";
    for (const entry of Object.entries(cache)) {
      lines += `${JSON.stringify(entry)}\n`;
      if (lines.length > 1e7) { writeSync(out, lines); lines = ""; }
    }
    writeSync(out, lines);
  } finally {
    closeSync(out);
  }
  renameSync(`${file}.new`, file);
}

export function readLines(file) {
  const cache = {};
  let bytes;
  try { bytes = readFileSync(file); }
  catch (error) { if (error.code !== "ENOENT") throw error; return cache; }
  for (let at = 0, end; (end = bytes.indexOf(10, at)) >= 0; at = end + 1) {
    const [key, value] = JSON.parse(bytes.toString("utf8", at, end));
    cache[key] = value;
  }
  return cache;
}

// Each save writes everything read of that repository, so saving after every run read would take longer than the reads.
export function every(ms, save, clock = Date.now) {
  let last = clock();
  return () => {
    if (clock() - last < ms) return;
    save();
    last = clock();
  };
}

const writeToken = (owner) => process.env[`WRITE_TOKEN_${owner?.toUpperCase()}`];

async function issueRequest(method, path, data) {
  const repo = /^\/repos\/([^/]+)\//.exec(path)?.[1];
  const token = writeToken(repo);
  if (!token) throw new Error(`No issue-write token is configured for ${repo ?? "this repository"}`);
  const response = await fetch(`https://api.github.com${path}`, {
    method,
    headers: {
      authorization: "Bearer " + token,
      accept: "application/vnd.github+json",
      "content-type": "application/json",
    },
    body: data ? JSON.stringify(data) : undefined,
  });
  if (!response.ok) throw new Error(`${method} ${path}: HTTP ${response.status}`);
  return response.json();
}

const SPARE = 3000; // a fifth of the 15,000 an hour, as tools/orphan-runs leaves
// What this repository's other workflows spend of that allowance a minute in a busy hour, about 10,000 an hour once pull requests
// stopped dry-running PR clock and Waiting too long (#1364). Leaving only SPARE, a scan early in the hour took 7,500 and the others
// ran out before it refilled, failing their checks.
const OTHERS_PER_MINUTE = 170;

// What the stall scan and the slow-check finder may read. The finder keeps 1,500 more, so that it stops first. It used to keep half as
// much again of the rate, over 15,000 in a new hour, so on 1 January it read nothing at 12:28 UTC with 14,999 left.
export function budgets(maxReads, until) {
  const stall = { maxReads, until, spare: SPARE, othersPerMinute: OTHERS_PER_MINUTE };
  return { stall, finder: { ...stall, maxReads: maxReads / 4, spare: SPARE * 1.5, margin: SPARE / 2 } };
}

export async function main() {
  const dir = process.env.SLOW_STEPS_CACHE ?? ".slow-steps-cache";
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const stateFile = join(dir, "state.json");
  let state = {};
  try { state = JSON.parse(readFileSync(stateFile, "utf8")); }
  catch (error) { if (error.code !== "ENOENT") throw error; }
  const fileFor = (repo) => join(dir, `${repo.replace("/", "__")}.jsonl`);
  const read = makeGet();
  const maxReads = Number(process.env.SLOW_STEPS_READ_LIMIT) || 6000;
  const minutes = Number(process.env.SLOW_STEPS_MINUTES) || 18;
  const budget = () => budgets(maxReads, Date.now() + minutes * 60000); // each scan gets its own minutes
  const search = searcher();
  const canWrite = (repo) => Boolean(writeToken(repo.split("/")[0]));
  const log = (line) => { console.log(line); if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${line}\n`); };
  // First, because the stall scan below often uses up the reads, and with at most a quarter of them. Twice a day is enough for what is slow
  // every time; in between it goes on with what the last one didn't get to the end of.
  const { at = 0, left = [], failed = [] } = state.slowChecks ?? {};
  const due = process.env.GITHUB_EVENT_NAME === "workflow_dispatch" || Date.now() - at >= 11 * 3600000;
  let failedAgain = false;
  if (due || left.length) {
    const slowGet = limited(read, budget().finder);
    const place = (repo) => (left.includes(repo) ? left.indexOf(repo) : left.length);
    const list = async () => (await listPublicRepos(slowGet)).watchedRepos.filter((repo) => canWrite(repo) && (due || left.includes(repo)));
    const slow = await reportAll(async () => (await list()).sort((a, b) => place(a) - place(b)), { get: slowGet, search, send: issueRequest, log });
    failedAgain = slow.failed.some((repo) => failed.includes(repo)); // once is often GitHub's own trouble
    if (slow.left) state.slowChecks = { at: due ? Date.now() : at, left: slow.left, failed: [...new Set([...failed, ...slow.failed])].filter((repo) => slow.left.includes(repo)) };
    saveCache(stateFile, state);
  }
  const stall = budget().stall;
  const get = limited(read, stall);
  const result = await runMonitor({
    get, search, state, send: issueRequest, canWrite, log, maxReads: stall.maxReads,
    open: (repo) => readLines(fileFor(repo)),
    keep: (repo, cache) => saveLines(fileFor(repo), cache),
  });
  saveCache(stateFile, state);
  console.log(`Slow-step monitor: ${get.calls.total} read(s), ${result.completed}/${result.repos} repositories reconciled${state.next ? `, next scan starts with ${state.next}` : ""}`);
  // With the workflow's own token, past the scan's limits: it matters most when those stopped the scan.
  if (process.env.GITHUB_REPOSITORY) console.log(`Overdue: ${await updateIssue(overdue(state), process.env.GITHUB_REPOSITORY, { get: (path) => call("GET", path), send: call }, OVERDUE_ISSUE)}`);
  if (result.failed || failedAgain) process.exitCode = 1;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  main().catch((error) => { console.error(error.message); process.exitCode = 1; });
}
