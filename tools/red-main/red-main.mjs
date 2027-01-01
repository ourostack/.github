#!/usr/bin/env node
// Red main, measured and routed. "Main red for minutes, not days" (Desk Epoch 3, definition of done 1).
//
//   node tools/red-main/red-main.mjs                      # table of red minutes and time to green, last 7 days
//   node tools/red-main/red-main.mjs --days 30 --json
//   node tools/red-main/red-main.mjs --route              # who to wake for each repo that is red right now
//
// Measure: per repo, over a window, the minutes main spent red and the median time from a failure to the
// head that ends it, from the Actions run history of push runs on main. A commit is red when any of its
// runs failed (cancelled and skipped runs are not failures), green when all of its runs finished and none failed,
// and pending while any run is still going. An episode runs from the first red commit's failure to the push of
// the next green commit by which every workflow that failed has passed again; it is open until then and counts up to now. The time from that
// push to its last run finishing is reported apart as waiting for runners (unverified), never as red.
//
// Route: owners.json maps each repo to the coordinator session that owns its flow, CI and gates. A red main wakes
// that owner with the failing run link; the tooling coordinator hears about it only for repos it owns, or as an
// escalation once a red main has lasted past ESCALATE_MIN.
// A `session` can be a role, "watchdog" or "drain" (README.md); the watchdog fills it in before it wakes anyone.
//
// Infrastructure: a failed job that emits `::error title=infra::<reason>` (README.md), or a run whose only failures
// are GitHub 5xx or ETIMEDOUT errors in the job log, is infrastructure. It is counted apart from code red, opens no
// episode, wakes nobody and is never auto-reverted.
//
// Needs GH_TOKEN (or `gh auth login`; then every call goes through gh, so the gh shim's budget applies). Repos the token cannot read are reported as unreadable, never as green.

import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";

export const ESCALATE_MIN = 60;
export const OWNERS = JSON.parse(readFileSync(new URL("./owners.json", import.meta.url), "utf8"));

const FAILED = new Set(["failure", "timed_out", "startup_failure", "action_required"]);
const PASSED = new Set(["success", "skipped", "neutral"]);

const ms = (t) => new Date(t).getTime();
const mins = (a, b) => Math.max(0, (b - a) / 60000);

// The workflow a run belongs to. By file, because a run's name can be its commit's (Desk's release runs).
const workflowOf = (r) => (r.path ?? r.name).replace(/@.*$/, "");

// A cancelled run with a newer push of the same workflow was cancelled by concurrency: not a failure at all.
// Any other cancel is the system's (a user's cancel leaves no trace in the API) and counts as infra.
const superseded = (r, runs) => runs.some((o) => workflowOf(o) === workflowOf(r) && o.event === "push" && o.head_sha !== r.head_sha && ms(o.created_at) > ms(r.created_at));
const infraOf = (r) => r.infra ?? (r.conclusion === "cancelled" ? "run cancelled by the system" : undefined);

// Push runs grouped by commit, oldest first: { sha, start, live }, where live leaves out runs a newer push cancelled.
// start is when it was pushed: created_at, since a re-run moves run_started_at and would put an older commit last.
function byCommit(runs) {
  const bySha = new Map();
  for (const r of runs) {
    if (r.event !== "push") continue;
    if (!bySha.has(r.head_sha)) bySha.set(r.head_sha, []);
    bySha.get(r.head_sha).push(r);
  }
  return [...bySha]
    .map(([sha, rs]) => ({
      sha,
      start: Math.min(...rs.map((r) => ms(r.created_at))),
      live: rs.filter((r) => (r.conclusion !== "cancelled" || !superseded(r, runs)) && r.conclusion !== "stale"),
    }))
    .sort((a, b) => a.start - b.start);
}

function verdict({ sha, start, live }) {
  const failedAll = live.filter((r) => FAILED.has(r.conclusion) || r.conclusion === "cancelled");
  const failed = failedAll
    .filter((r) => !infraOf(r))
    .sort((a, b) => ms(a.updated_at) - ms(b.updated_at))
    .map((r) => ({ workflow: workflowOf(r), sha, at: ms(r.updated_at), url: r.html_url, name: r.name, runId: r.id, attempt: r.run_attempt ?? 1, conclusion: r.conclusion }));
  const passed = live.filter((r) => r.conclusion === "success").map(workflowOf);
  const base = { sha, start, failed, passed };
  if (failed.length) return { ...failed[0], ...base, state: "red" };
  if (live.some((r) => r.status !== "completed")) return { ...base, state: "pending", at: start };
  if (failedAll.length) {
    const first = failedAll[0];
    return { ...base, state: "infra", at: ms(first.updated_at), url: first.html_url, name: first.name, reason: infraOf(first) };
  }
  if (live.length && live.every((r) => PASSED.has(r.conclusion))) return { ...base, state: "green", at: Math.max(...live.map((r) => ms(r.updated_at))) };
  return null;
}

// runs: workflow runs of push events on main. Returns commits oldest first:
// { sha, state: "red" | "green" | "pending" | "infra", at (ms when the verdict was known), url (a failing run),
//   failed (each workflow that failed there), passed (the workflows that ran and succeeded there) }.
export function commitVerdicts(runs) {
  return byCommit(runs).map(verdict).filter(Boolean);
}

// Brings `unfixed` (workflow -> its first failing run since it last passed) up to date with the next commit. Only a
// success clears a workflow: one that didn't run, was skipped or was cancelled there says nothing about the failure.
function follow(unfixed, c) {
  for (const w of c.passed) unfixed.delete(w);
  for (const f of c.failed) if (!unfixed.has(f.workflow)) unfixed.set(f.workflow, f);
}

// Infrastructure-only failures in the window: { sha, at, url, name, reason }. They never count as red.
export function infraFailures(runs, { since, now }) {
  return commitVerdicts(runs).filter((c) => c.state === "infra" && c.at >= since && c.at <= now).map(({ sha, at, url, name, reason }) => ({ sha, at, url, name, reason }));
}

// Episodes of red: { from, to (null while open), verifiedAt, url, name }. A red ends at the first green head by which every
// workflow that failed during it has passed on a later commit, there or before (#812). It ends at that head's push time (when
// its first run was made, never before the red began); verifiedAt is when that head's last run finished. Pending, infra and no-run
// commits neither open nor close one. An open episode's url and name are those of a workflow that still hasn't passed, or of its
// first failure when all have and only the green head is missing. gone(workflow) says it can't pass again, because
// it was disabled or its file is no longer on main, so the next green head ends its red.
export function episodes(commits, gone = () => false) {
  const eps = [];
  const unfixed = new Map();
  let open = null;
  for (const c of commits) {
    follow(unfixed, c);
    if (c.state === "green") for (const w of [...unfixed.keys()].filter(gone)) unfixed.delete(w);
    if (c.state === "red" && !open) open = { ...c.failed[0], from: c.at, to: null };
    else if (c.state === "green" && open && !unfixed.size) {
      // Fixed when pushed; the time until its runs finished is waiting/unverified, not red.
      const to = Math.max(c.start, open.from);
      eps.push({ ...open, to, verifiedAt: Math.max(c.at, to) });
      open = null;
    }
  }
  if (open) eps.push({ ...open, ...unfixed.values().next().value, unfixed: [...unfixed.keys()] });
  return eps;
}

export function median(xs) {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

// Red minutes inside [since, now], the median minutes to green of the episodes that closed in it, and the open one.
export function measure(runs, { since, now, gone }) {
  const eps = episodes(commitVerdicts(runs), gone);
  let redMinutes = 0;
  let waitMinutes = 0;
  const closed = [];
  let open = null;
  for (const [i, e] of eps.entries()) {
    if (e.to !== null) {
      // A wait never overlaps the next red stretch, so the two columns never count a minute twice.
      const end = Math.min(e.verifiedAt, eps[i + 1]?.from ?? Infinity, now);
      if (end > Math.max(e.to, since)) waitMinutes += mins(Math.max(e.to, since), end);
    }
    const to = e.to ?? now;
    if (to < since || e.from > now) continue;
    redMinutes += mins(Math.max(e.from, since), Math.min(to, now));
    if (e.to === null) open = e;
    else closed.push(mins(e.from, e.to));
  }
  const mid = median(closed);
  const infra = infraFailures(runs, { since, now });
  return {
    infra: infra.length,
    infraRuns: infra,
    redMinutes: Math.round(redMinutes),
    waitMinutes: Math.round(waitMinutes),
    windowMinutes: Math.round(mins(since, now)),
    episodes: closed.length + (open ? 1 : 0),
    medianToGreen: mid === null ? null : Math.round(mid),
    open: open && { since: open.from, minutes: Math.round(mins(open.from, now)), url: open.url, name: open.name, unfixed: open.unfixed },
  };
}

// openReds: { repo -> { since, url, name } } for repos red now. Returns who to wake: a repository's fixers (its drain) first,
// then its owner, then the tooling coordinator once a red outlasts escalateMin.
export function route(openReds, { now, owners = OWNERS, escalateMin = ESCALATE_MIN } = {}) {
  const wakes = [];
  for (const [repo, red] of Object.entries(openReds)) {
    const owner = owners.repos[repo] ?? owners.fallback;
    const minutes = Math.round(mins(red.since, now));
    const link = red.url ? ` ${red.url}` : "";
    // A repository's drain fixes a red main, so it hears first and drops what it is doing; its owner still hears, to steer.
    for (const fixer of owner.fixers ?? []) {
      wakes.push({ repo, session: fixer.session, who: fixer.name, reason: "fixer", minutes, message: `main is red in ${repo} (${red.name ?? "a check"}, ${minutes}m): find the breaking commit and fix it forward before other work.${link}` });
    }
    wakes.push({ repo, session: owner.session, who: owner.name, reason: "owner", minutes, message: `main is red in ${repo} (${red.name ?? "a check"}, ${minutes}m).${link}` });
    const tooling = owners.tooling;
    if (owner.session !== tooling.session && minutes >= escalateMin) {
      wakes.push({ repo, session: tooling.session, who: tooling.name, reason: "escalation", minutes, message: `main has been red in ${repo} for ${minutes}m (past ${escalateMin}m); owner ${owner.name} has not cleared it.${link}` });
    }
  }
  return wakes;
}

export function fmtMin(m) {
  if (m === null || m === undefined) return "-";
  if (m < 60) return `${m}m`;
  if (m < 1440) return `${Math.floor(m / 60)}h ${String(m % 60).padStart(2, "0")}m`;
  return `${Math.floor(m / 1440)}d ${Math.floor((m % 1440) / 60)}h`;
}

export function table(rows) {
  const head = "| repo | red minutes | % red | waiting for runners | % wait | episodes | median to green | red now | infra |\n|---|---|---|---|---|---|---|---|---|";
  const lines = rows.map(({ repo, m, error }) => {
    if (error) return `| ${repo} | unreadable | | | | | | ${error} | |`;
    const pct = m.windowMinutes ? ((100 * m.redMinutes) / m.windowMinutes).toFixed(1) : "0.0";
    const wpct = m.windowMinutes ? ((100 * (m.waitMinutes ?? 0)) / m.windowMinutes).toFixed(1) : "0.0";
    const now = m.open ? `${fmtMin(m.open.minutes)} (${m.open.name ?? "check"}) ${m.open.url ?? ""}`.trim() : "-";
    return `| ${repo} | ${fmtMin(m.redMinutes)} | ${pct}% | ${fmtMin(m.waitMinutes ?? 0)} | ${wpct}% | ${m.episodes} | ${fmtMin(m.medianToGreen)} | ${now} | ${m.infra ?? 0} |`;
  });
  return [head, ...lines].join("\n");
}

// With GH_TOKEN set (a workflow) the call goes straight to the API. Otherwise it runs `gh api -i`, so the gh shim counts it,
// caches it and keeps the account above its quota floor; reading `gh auth token` and fetching with it spends the account's
// hourly bucket where nothing counts it (11-18: about 4,500 uncounted calls drained the work account).
const run = promisify(execFile);
async function request(path, headers) {
  if (process.env.GH_TOKEN) return fetch(`https://api.github.com${path}`, { headers: { authorization: `Bearer ${process.env.GH_TOKEN}`, ...headers } });
  const args = ["api", "-i", path.replace(/^\//, ""), "-H", `Accept: ${headers.accept}`];
  if (headers["if-none-match"]) args.push("-H", `If-None-Match: ${headers["if-none-match"]}`);
  const out = await run("gh", args, { encoding: "utf8", maxBuffer: 256 * 1024 * 1024 }).catch((e) => e);
  const m = /^HTTP\/[\d.]+ (\d+)[^\r\n]*\r?\n([\s\S]*?)\r?\n\r?\n([\s\S]*)$/.exec(out.stdout ?? "");
  if (!m) throw new Error(String(out.stderr || out.message || "gh api returned nothing").trim());
  const status = Number(m[1]);
  const seen = new Map(m[2].split(/\r?\n/).map((l) => [l.slice(0, l.indexOf(":")).toLowerCase(), l.slice(l.indexOf(":") + 1).trim()]));
  return { status, ok: status < 400, statusText: "", headers: { get: (k) => seen.get(k.toLowerCase()) ?? null }, text: async () => m[3] };
}

// A GET that counts what it spends (`calls.total` against the hourly allowance; a 304 answer is free, `calls.notModified`) and,
// for run-list pages, sends If-None-Match from `cache.etags` (url -> { etag, body }) so an unchanged page costs nothing.
// The shared floor: below this many REST calls left on the account, red-main stops and leaves the rest for other sessions.
export const QUOTA_FLOOR = Number(process.env.RED_MAIN_FLOOR) || 500;
export class QuotaFloor extends Error {
  constructor(remaining, reset) {
    super(`stopped: ${remaining} REST calls left, under the shared floor of ${QUOTA_FLOOR}; the budget resets at ${new Date(reset * 1000).toISOString().slice(11, 16)}Z (rerun then; the cache keeps what was read)`);
    this.reset = reset;
  }
}

export function makeGet(cache = null) {
  const calls = { total: 0, notModified: 0, remaining: null, reset: null };
  // GitHub keeps two core counts for one token, told apart by their resets, and answers carry one or the other. Which one it
  // enforces is not known, so `calls` holds the lower: each count's last answer is kept until its reset passes.
  let counts = [];
  const seen = new Set();
  async function get(path) {
    const tagged = cache && /\/actions\/runs\?/.test(path) ? ((cache.etags ??= {}), cache.etags[path]) : null;
    const headers = { accept: "application/vnd.github+json" };
    if (tagged) headers["if-none-match"] = tagged.etag;
    if (calls.remaining !== null && calls.remaining < QUOTA_FLOOR) throw new QuotaFloor(calls.remaining, calls.reset);
    calls.total++;
    const res = await request(path, headers);
    const left = res.headers?.get?.("x-ratelimit-remaining");
    if (left !== null && left !== undefined) {
      const told = { remaining: Number(left), reset: Number(res.headers.get("x-ratelimit-reset")) };
      counts = [...counts.filter((c) => Math.abs(c.reset - told.reset) > 5 && c.reset * 1000 > Date.now()), told];
      Object.assign(calls, counts.reduce((low, c) => (c.remaining < low.remaining ? c : low)), { counts });
    }
    if (res.status === 304 && tagged) {
      calls.notModified++;
      seen.add(path);
      return tagged.body;
    }
    if (!res.ok) throw new Error(`${res.status} ${res.statusText}`);
    const text = await res.text();
    let body;
    try {
      body = JSON.parse(text);
    } catch {
      body = text;
    }
    if (cache && /\/actions\/runs\?/.test(path) && res.headers.get("etag")) {
      // Only today's pages are worth keeping; completed days come from the day cache.
      cache.etags[path] = { etag: res.headers.get("etag"), body: { total_count: body.total_count, workflow_runs: body.workflow_runs.map(slimRun) } };
      seen.add(path);
    }
    return body;
  }
  get.calls = calls;
  get.prune = () => cache?.etags && Object.keys(cache.etags).forEach((k) => seen.has(k) || delete cache.etags[k]);
  return get;
}
const ghGet = makeGet();

// The fields measure, commitVerdicts and markInfra read.
const slimRun = (r) => ({ id: r.id, name: r.name, path: r.path, event: r.event, head_sha: r.head_sha, status: r.status, conclusion: r.conclusion, created_at: r.created_at, run_started_at: r.run_started_at, updated_at: r.updated_at, html_url: r.html_url, run_attempt: r.run_attempt });

const iso = (t) => new Date(t).toISOString().replace(/\.\d+Z$/, "Z");

// The API returns at most 1000 runs per query, so read the window in `created` ranges and halve any range that
// reports more than 1000 until each fits.
export async function fetchRange(repo, from, to, get = ghGet) {
  const runs = new Map();
  const range = async (from, to) => {
    const q = `/repos/${repo}/actions/runs?branch=main&event=push&created=${encodeURIComponent(`${iso(from)}..${iso(to)}`)}&per_page=100`;
    const first = await get(`${q}&page=1`);
    if (first.total_count > 1000 && to - from >= 2000) {
      const mid = Math.floor((from + to) / 2000) * 1000;
      await range(from, mid);
      await range(mid + 1000, to);
      return;
    }
    let body = first;
    for (let page = 1; page <= 10; page++) {
      if (page > 1) body = await get(`${q}&page=${page}`);
      for (const r of body.workflow_runs) runs.set(r.id ?? `${r.head_sha}/${r.name}/${r.run_attempt}`, r);
      if (body.workflow_runs.length < 100) break;
    }
  };
  await range(from, to);
  return [...runs.values()];
}

const DAY = 86400000;
const dayKey = (t) => new Date(t).toISOString().slice(0, 10);

// The window's runs, read a UTC day at a time. A day that ended before `now` and whose runs had all finished is kept in
// `cache.days[repo]` and never read again; only uncached days and today are fetched (today through ETag'd pages).
export async function fetchMainRuns(repo, since, get = ghGet, now = Date.now(), cache = null) {
  if (!cache) return fetchRange(repo, since, now, get);
  const days = ((cache.days ??= {})[repo] ??= {});
  const runs = [];
  for (let start = Math.floor(since / DAY) * DAY; start <= now; start += DAY) {
    const key = dayKey(start);
    if (days[key]) {
      runs.push(...days[key]);
      continue;
    }
    // The range ends at the day's end even for today, so its URL (and ETag) is the same on every run.
    const got = await fetchRange(repo, start, start + DAY - 1000, get);
    runs.push(...got);
    if (start + DAY <= now && got.every((r) => r.status === "completed")) days[key] = got.map(slimRun);
  }
  for (const key of Object.keys(days)) if (key < dayKey(since)) delete days[key];
  return runs;
}

// A failed job's annotation titled "infra" says the job failed for infrastructure, not code.
// Text a lost or killed runner leaves in a job's log or annotations.
export const RUNNER_LOST = /runner has received a shutdown signal|lost communication with the server|hosted runner .* lost|job was not acquired by runner|the operation was canceled/i;
// GitHub's artifact service timing out while a job uploads its report (shepherd's X-ray, 2026-11-28).
export const ARTIFACT_SERVICE = /Request timeout: \/twirp\/github\.actions\.results|request to https:\/\/\S+\.blob\.core\.windows\.net\/actions-results\/\S+ failed/i;
const INFRA_LOG = /\b50[0234] (Bad Gateway|Service Unavailable|Gateway Time-?out)\b|(GET|POST|PUT|PATCH|DELETE) \S+: 50[0234]\b|HTTP 50[0234]\b|ETIMEDOUT/i;
const infraText = (t) => [INFRA_LOG, RUNNER_LOST, ARTIFACT_SERVICE].map((re) => String(t).slice(-200000).match(re)).find(Boolean) ?? null;

// A job that never got a runner or ran no step.
export const neverStarted = (j) => (Array.isArray(j.steps) && j.steps.length === 0) || j.runner_id === 0 || j.runner_id === null;

// Marks each failed run `infra` (the reason) when every failed job is an annotated or GitHub 5xx/ETIMEDOUT failure.
// A failure of a workflow that is already red cannot change the measure, so it is left unread: a long red costs the reads
// of each workflow's first failure, not of every commit in it.
export async function markInfra(repo, runs, get = ghGet, memo = null) {
  const unfixed = new Map();
  for (const c of byCommit(runs)) {
    await classify(c.live.filter((r) => FAILED.has(r.conclusion) && !unfixed.has(workflowOf(r))));
    const v = verdict(c);
    if (v) follow(unfixed, v);
  }
  return runs;

  async function classify(list) {
    await Promise.all(
    list
      .map(async (r) => {
        const known = memo?.[r.id];
        if (known !== undefined) {
          if (known) r.infra = known;
          return;
        }
        try {
          await (async () => {
          if (r.conclusion === "startup_failure") {
            r.infra = "startup_failure";
            return;
          }
          const { jobs, total_count: all = jobs.length } = await get(`/repos/${repo}/actions/runs/${r.id}/attempts/${r.run_attempt ?? 1}/jobs?per_page=100`);
          let failed = jobs.filter((j) => j.conclusion === "failure" || j.conclusion === "startup_failure");
          // GitHub cancels a job it finds no machine for, and the run still fails. A cancelled job that ran steps hit its limit.
          const cancelled = jobs.filter((j) => j.conclusion === "cancelled");
          if (!failed.length && all <= jobs.length && cancelled.every(neverStarted)) failed = cancelled;
          if (!failed.length) return;
          // Each failed job is read at once; the run is infra only when every one is.
          const reasons = await Promise.all(
            failed.map(async (j) => {
              if (neverStarted(j)) return "job never started (no runner assigned)";
              const notes = await get(`/repos/${repo}/check-runs/${j.id}/annotations?per_page=100`);
              const list = Array.isArray(notes) ? notes : [];
              const tagged = list.find((n) => String(n.title ?? "").trim().toLowerCase() === "infra");
              if (tagged) return tagged.message || "infra";
              const lost = list.map((n) => infraText(n.message ?? "")).find(Boolean);
              if (lost) return lost[0];
              const hit = infraText(await get(`/repos/${repo}/actions/jobs/${j.id}/logs`).catch(() => ""));
              return hit ? hit[0] : null;
            }),
          );
          if (reasons.some((x) => x === null)) return;
          r.infra = reasons[0];
          })();
          if (memo && r.status === "completed") memo[r.id] = r.infra ?? "";
        } catch {
          // Unreadable annotations or logs leave the run counted as red.
        }
      }),
    );
  }
}

// Which of these workflows can't run on main any more: disabled, or without a file there. GitHub goes on listing a workflow
// whose file was deleted as active, so both are read.
async function cannotRun(repo, workflows, get) {
  const own = workflows.filter((w) => w.startsWith(".github/workflows/"));
  if (!own.length) return new Set();
  const listed = await get(`/repos/${repo}/contents/.github/workflows`).catch((err) => {
    if (/\b404\b/.test(err.message)) return []; // main has no workflow folder any more
    throw err;
  });
  const files = new Set(listed.map((f) => f.path));
  const off = await Promise.all(own.map(async (w) => !files.has(w) || (await get(`/repos/${repo}/actions/workflows/${w.split("/").pop()}`)).state !== "active"));
  return new Set(own.filter((_, i) => off[i]));
}

// The workflows a main is red for now, longest first: { workflow, name, sha, at, url } of each one's first failed push since it
// last passed on main. Only a push opens a red, and a later pass clears it whatever started it, such as a schedule or a person
// (#1328), when it ran the jobs that failed, on the failed commit or a later one. A pull request's or a merge queue's run clears
// nothing. It reads the failures and the last pass of each workflow that failed instead of a whole window, because a busy
// main's last 100 runs cover a few hours.
export async function redNow(repo, branch, get = ghGet) {
  const list = async (from, query) => (await get(`/repos/${repo}/actions/${from}?branch=${encodeURIComponent(branch)}&${query}`)).workflow_runs;
  const jobLists = new Map();
  const didRun = (j) => !["skipped", "cancelled"].includes(j.conclusion);
  const pushes = (from, query) => list(from, `event=push&${query}`);
  // GitHub lists only a run's newest attempt, so a failed run that somebody runs again keeps its last result until it has a new one.
  const settled = async (r) => {
    while (r.run_attempt > 1 && (r.status !== "completed" || r.conclusion === "cancelled")) r = await get(`/repos/${repo}/actions/runs/${r.id}/attempts/${r.run_attempt - 1}`);
    return r;
  };
  const [failed, recent] = await Promise.all([pushes("runs", "status=failure&per_page=100"), pushes("runs", "per_page=100").then((l) => Promise.all(l.map(settled)))]);
  const failures = [...new Map([...failed, ...recent.filter((r) => r.conclusion === "failure")].map((r) => [r.id, r])).values()];
  const clears = (p, r) => p.workflow_id === r.workflow_id && (ms(p.created_at) > ms(r.created_at)
    || (p.id === r.id && (p.run_attempt ?? 1) >= (r.run_attempt ?? 1)));
  const passes = recent.filter((r) => r.conclusion === "success");
  const unpassed = failures.filter((r) => !passes.some((p) => clears(p, r)));
  // An old general list can include a pass older than the failure but omit the pass that cleared it.
  passes.push(...(await Promise.all([...new Set(unpassed.map((r) => r.workflow_id))].map(async (id) =>
    (await pushes(`workflows/${id}/runs`, "status=success&per_page=1"))[0]))).filter(Boolean));
  const failedSince = failures.filter((r) => !passes.some((p) => clears(p, r)));
  const since = (await Promise.all([...new Set(failedSince.map((r) => r.workflow_id))].map((id) => afterOtherPass(id, failedSince.filter((r) => r.workflow_id === id))))).flat();
  const unfixed = new Map();
  for (const c of commitVerdicts(await markInfra(repo, since, get))) follow(unfixed, c);
  const gone = await cannotRun(repo, [...unfixed.keys()], get);
  return [...unfixed.values()].filter((f) => !gone.has(f.workflow));

  // One workflow's failed pushes that no pass started another way has cleared, oldest first. A pass is compared with the newest
  // failure before it, because whatever contains that commit contains the earlier ones. It clears only what it ran: a schedule's
  // run can succeed with every job but one skipped. Runs started the same way mostly skip the same jobs, so of each only the
  // newest few are read.
  async function afterOtherPass(id, failed) {
    let left = failed.sort((a, b) => ms(a.created_at) - ms(b.created_at));
    const read = {};
    // A run titled with a commit (auto-revert's "Verify <sha>") or "Partial:" was started on main to test that commit, or only
    // some of a job's tests, and nothing but its title says so. A fork's pull request can come from a branch also called main.
    const others = (await list(`workflows/${id}/runs`, "status=success&per_page=100"))
      .filter((p) => p.event !== "push" && !p.event.startsWith("pull_request") && !/\b[0-9a-f]{40}\b|^Partial:/.test(p.display_title ?? ""))
      .sort((a, b) => ms(b.created_at) - ms(a.created_at))
      .filter((p) => (read[p.event] = (read[p.event] ?? 0) + 1) <= 3);
    for (const p of others) {
      const before = left.filter((r) => ms(r.created_at) < ms(p.created_at));
      if (!before.length) break;
      const newest = before.at(-1).head_sha;
      if (newest !== p.head_sha && !(await contains(`${newest}...${p.head_sha}`))) continue;
      const jobs = await jobsOf(p);
      let cleared = 0;
      // It stops at the first failure that stands, because the workflow is red from there on whatever came later. One that was
      // infrastructure was never red.
      for (const r of before) {
        if (!(await jobsOf(r)).every((j) => redone(j, jobs))) {
          await markInfra(repo, [r], get);
          if (!r.infra) break;
        }
        cleared++;
      }
      left = left.slice(cleared);
    }
    return left;
  }

  // Whether a passing run's jobs did again what failed in this one. A dry run can pass a job and skip the step that failed.
  function redone(failed, jobs) {
    if (PASSED.has(failed.conclusion)) return true;
    const again = jobs.find((j) => j.name === failed.name);
    // A job it doesn't list was renamed, split or removed by the fix, but only if it skipped none: a skipped matrix is listed
    // once, without its jobs' names.
    if (!again) return jobs.every(didRun);
    const broke = (failed.steps ?? []).filter((s) => s.conclusion === "failure").map((s) => s.name);
    return didRun(again) && !(again.steps ?? []).some((s) => s.conclusion === "skipped" && broke.includes(s.name));
  }

  async function jobsOf(r) {
    if (jobLists.has(r.id)) return jobLists.get(r.id);
    const all = [];
    for (let page = 1; ; page++) {
      const { jobs } = await get(`/repos/${repo}/actions/runs/${r.id}/attempts/${r.run_attempt ?? 1}/jobs?per_page=100&page=${page}`);
      all.push(...jobs);
      if (jobs.length < 100) break;
    }
    jobLists.set(r.id, all);
    return all;
  }

  async function contains(pair) {
    const { status } = await get(`/repos/${repo}/compare/${pair}?per_page=1`).catch((err) => {
      if (/\b404\b/.test(err.message)) return {}; // a commit GitHub no longer has
      throw err;
    });
    return status === "ahead" || status === "identical";
  }
}

export const defaultCache = () => process.env.RED_MAIN_CACHE ?? join(homedir(), ".cache", "red-main.json");

export async function main(argv = process.argv.slice(2), now = Date.now()) {
  const days = Number(argv[argv.indexOf("--days") + 1]) || 7;
  const since = now - days * 86400000;
  const file = argv.includes("--no-cache") ? null : argv.includes("--cache") ? argv[argv.indexOf("--cache") + 1] : defaultCache();
  let cache = null;
  if (file) {
    try {
      cache = JSON.parse(readFileSync(file, "utf8"));
    } catch {
      cache = {};
    }
    // Runs kept without their path (by a copy of this from before #812) can't be matched to their workflow: read them again.
    const whole = (runs) => runs.every((r) => r.path);
    for (const days of Object.values(cache.days ?? {})) for (const [day, runs] of Object.entries(days)) if (!whole(runs)) delete days[day];
    for (const [url, { body }] of Object.entries(cache.etags ?? {})) if (!whole(body.workflow_runs)) delete cache.etags[url];
  }
  const get = makeGet(cache);
  const save = () => {
    if (!cache) return;
    get.prune();
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(`${file}.tmp`, JSON.stringify(cache));
    renameSync(`${file}.tmp`, file);
  };
  // A run that is stopped keeps what it read: the cache is saved as each repo finishes, and the run says so.
  // Every main watched.mjs knows, whether or not owners.json names who to wake. Imported here because auto-revert.mjs imports this file.
  const { watched, LEFT_OUT } = await import("./watched.mjs");
  const repos = [...new Set([...Object.keys(OWNERS.repos), ...watched, ...Object.keys(LEFT_OUT)])];
  let finished = 0;
  const rows = await Promise.all(
    repos.map(async (repo) => {
      let row;
      try {
        const memo = cache ? ((cache.infra ??= {})[repo] ??= {}) : null;
        const runs = await markInfra(repo, await fetchMainRuns(repo, since, get, now, cache), get, memo);
        row = { repo, m: measure(runs, { since, now }) };
        if (row.m.open) {
          // When this can't be read, the red stands.
          const gone = await cannotRun(repo, row.m.open.unfixed, get).catch((err) => (console.error(`red-main: ${repo}: can't tell whether a red workflow still exists (${err.message}), so its red stands`), new Set()));
          if (gone.size) row.m = measure(runs, { since, now, gone: (w) => gone.has(w) });
        }
      } catch (err) {
        row = { repo, error: err.message };
      }
      save();
      console.error(`red-main: ${++finished}/${repos.length} ${repo} ${row.error ? `unreadable (${row.error})` : "read"}, ${get.calls.total} API calls so far`);
      return row;
    }),
  );
  const skipped = rows.filter((r) => r.error?.startsWith("stopped:"));
  if (skipped.length) console.error(`red-main: PARTIAL. Not covered: ${skipped.map((r) => r.repo).join(", ")}. ${skipped[0].error}`);
  console.error(`red-main: ${get.calls.total} API calls (${get.calls.notModified} answered 304, free)${file ? `, cache ${file}` : ", no cache"}`);
  if (argv.includes("--route")) {
    const reds = Object.fromEntries(rows.filter((r) => r.m?.open).map((r) => [r.repo, r.m.open]));
    const wakes = route(reds, { now });
    console.log(argv.includes("--json") ? JSON.stringify(wakes, null, 2) : wakes.map((w) => `${w.session} ${w.who}: ${w.message}`).join("\n") || "main is green everywhere readable");
  } else if (argv.includes("--json")) {
    console.log(JSON.stringify(rows, null, 2));
  } else {
    console.log(`Main red time, last ${days} days\n\n${table(rows)}`);
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) main(); // not awaited: main imports watched.mjs, which waits for this file
