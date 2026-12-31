#!/usr/bin/env node
// Reconcile reports for completed slow-step scans. A failed or partial scan never closes anything.
import { createHash } from "node:crypto";
import { appendFileSync, mkdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { makeGet, QuotaFloor } from "./red-main.mjs";
import { readRecords } from "./slow-steps-read.mjs";
import { detect } from "./slow-steps.mjs";
import { saveCache } from "./slow-steps-scan.mjs";
import { ORGS, watched } from "./watched.mjs";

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
    const linked = (issue) => group.incidents.some((event) => String(issue.body).includes(event.url));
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

export async function runMonitor({ get, send, search, cache = {}, now = Date.now(), maxReads = 6000, onCache = () => {}, log = console.log, canWrite = () => true }) {
  const { publicRepos, watchedRepos: all } = await listPublicRepos(get);
  const watchedRepos = all.filter(canWrite);
  if (watchedRepos.length < all.length) log(`Not read, because the issue reporter can't write there: ${all.filter((repo) => !canWrite(repo)).join(", ")}`);
  // Start where the last scan stopped, or the last repositories would never be read on busy days.
  const at = Math.max(0, watchedRepos.indexOf(cache.next));
  const repos = [...watchedRepos.slice(at), ...watchedRepos.slice(0, at)];
  delete cache.next;
  let failed = 0;
  let completed = 0;
  for (const repo of repos) {
    if (get.calls?.total >= maxReads) {
      cache.next = repo;
      log(`PARTIAL: read cap reached after ${completed}/${repos.length} repositories; no incomplete repository was reconciled`);
      return { partial: true, completed, failed, repos: repos.length };
    }
    try {
      const records = await readRecords(repo, now, get, cache, onCache);
      const events = detect(records, now);
      const result = await reconcile(repo, events, { get, send, search, publicRepos, now });
      completed++;
      log(`${repo}: ${events.length} finding(s); ${result.openedOrUpdated.length} issue(s) updated; ${result.closed.length} closed`);
    } catch (error) {
      if (error instanceof QuotaFloor || /Stopped at/.test(error.message)) {
        cache.next = repo;
        log(`PARTIAL: ${error.message}; no issue reconciliation for incomplete repository ${repo}`);
        return { partial: true, completed, failed, repos: repos.length };
      }
      failed++;
      log(`${repo}: not reconciled (${error.message})`);
    }
  }
  return { partial: failed > 0, completed, failed, repos: repos.length };
}

// Stop reading at the read cap or the time budget, so a long scan ends in order and its cache is kept for the next one.
export function limited(read, { maxReads, until }, clock = Date.now, wait = sleep) {
  const get = async (path) => {
    for (let tries = 1; ; tries++) {
      if (read.calls.total >= maxReads) throw new Error(`Stopped at read cap (${maxReads})`);
      if (clock() >= until) throw new Error("Stopped at the time budget");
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

// Each save writes the whole cache, so saving after every run read would take longer than the reads.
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

export async function main() {
  const cacheDir = process.env.SLOW_STEPS_CACHE ?? ".slow-steps-cache";
  const cacheFile = join(cacheDir, "jobs.json");
  mkdirSync(cacheDir, { recursive: true, mode: 0o700 });
  let cache = {};
  try { cache = JSON.parse(readFileSync(cacheFile, "utf8")); }
  catch (error) { if (error.code !== "ENOENT") throw error; }
  const persist = () => saveCache(cacheFile, cache);
  const read = makeGet();
  const maxReads = Number(process.env.SLOW_STEPS_READ_LIMIT) || 6000;
  const minutes = Number(process.env.SLOW_STEPS_MINUTES) || 18;
  const get = limited(read, { maxReads, until: Date.now() + minutes * 60000 });
  const result = await runMonitor({
    get, search: searcher(), cache, send: issueRequest,
    canWrite: (repo) => Boolean(writeToken(repo.split("/")[0])),
    maxReads, onCache: every(30000, persist),
    log: (line) => { console.log(line); if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${line}\n`); },
  });
  persist();
  console.log(`Slow-step monitor: ${get.calls.total} read(s), ${result.completed}/${result.repos} repositories reconciled, cache ${Math.round(statSync(cacheFile).size / 1e6)} MB${cache.next ? `, next scan starts with ${cache.next}` : ""}`);
  if (result.failed) process.exitCode = 1;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  main().catch((error) => { console.error(error.message); process.exitCode = 1; });
}
