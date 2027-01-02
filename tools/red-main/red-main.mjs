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

// Why a failed job is infrastructure's, or null when it is the code's. A job read with its annotations isn't asked for them again.
async function infraReason(repo, j, get) {
  if (neverStarted(j)) return "job never started (no runner assigned)";
  const notes = j.annotations ?? (await get(`/repos/${repo}/check-runs/${j.id}/annotations?per_page=100`));
  const list = Array.isArray(notes) ? notes : [];
  const tagged = list.find((n) => String(n.title ?? "").trim().toLowerCase() === "infra");
  if (tagged) return tagged.message || "infra";
  const lost = list.map((n) => infraText(n.message ?? "")).find(Boolean);
  if (lost) return lost[0];
  const hit = infraText(await get(`/repos/${repo}/actions/jobs/${j.id}/logs`).catch(() => ""));
  return hit ? hit[0] : null;
}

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
            failed.map((j) => infraReason(repo, j, get)),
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

// The failed job whose retry in the same run this job is, by its name, or null: "Retry (<shard>) / Tests" for "<any> (<shard>) /
// Tests" (anyhoo), "<job>, once more" (anyhoo) and "<job>, requeued on a fresh runner (<machine>)" (ouro-ui-apple) for "<job>".
export function firstTry(name, jobs) {
  const [, shard] = /^Retry (\(.+)$/.exec(name ?? "") ?? [];
  const plain = String(name ?? "").replace(/, (?:once more|requeued on a fresh runner)(?= \(|$)/, "");
  if (!shard && plain === name) return null;
  return jobs.find((j) => j.name !== name && (shard ? j.name?.endsWith(` ${shard}`) : j.name === plain)) ?? null;
}

// The workflows a main is red for now, longest first: { workflow, name, sha, at, url } of each one's first failed push whose
// failed job hasn't passed on main since. Each job is judged by its own newest result, not by how its run ended: GitHub ends
// a run `failure` though the job's retry passed, and `cancelled` though a job in it had failed or passed first (#1142).
// Only a push opens a red, and a later pass clears it whatever started it, such as a schedule or a person (#1328), when it ran
// the jobs that failed, on the failed commit or a later one. A pull request's or a merge queue's run clears nothing.
// It reads the failures, the cancelled runs and the last pass of each workflow instead of a whole window, because a busy
// main's last 100 runs cover a few hours. `query` (GraphQL: query, variables) reads 20 runs' jobs at a time; without it, or
// where it doesn't answer, each run's are read by REST.
export async function redNow(repo, branch, get = ghGet, query = null) {
  // Imported here because auto-revert.mjs imports this file.
  const { isGate, isJob, jobBlocks, queryJobs, softJob, softJobs, OUT_OF_TIME } = await import("./auto-revert.mjs");
  const list = async (from, q) => (await get(`/repos/${repo}/actions/${from}?branch=${encodeURIComponent(branch)}&${q}`)).workflow_runs;
  const jobLists = new Map();
  const reasons = new Map();
  const didRun = (j) => !["skipped", "cancelled"].includes(j.conclusion);
  const pushes = (from, q) => list(from, `event=push&${q}`);
  // GitHub lists only a run's newest attempt, so a failed run that somebody runs again keeps its last result until it has a new one.
  const settled = async (r) => {
    while (r.run_attempt > 1 && (r.status !== "completed" || r.conclusion === "cancelled")) r = await get(`/repos/${repo}/actions/runs/${r.id}/attempts/${r.run_attempt - 1}`).then((was) => ({ ...was, rerun: true }));
    return r;
  };
  const byId = (runs) => [...new Map(runs.map((r) => [r.id, r])).values()];
  const [failed, newest] = await Promise.all(["status=failure&", ""].map((q) => pushes("runs", `${q}per_page=100`)));
  // Fewer than a full page is every run there is, the cancelled ones included.
  const stopped = newest.length < 100 ? [] : await pushes("runs", "status=cancelled&per_page=100");
  const recent = await Promise.all(newest.map(settled));
  const older = await Promise.all(stopped.filter((r) => !newest.some((n) => n.id === r.id)).map(settled));
  const ended = byId([...failed, ...older, ...recent]).filter((r) => ["failure", "timed_out", "cancelled"].includes(r.conclusion));
  const clears = (p, r) => p.workflow_id === r.workflow_id && (ms(p.created_at) > ms(r.created_at)
    || (p.id === r.id && (p.run_attempt ?? 1) >= (r.run_attempt ?? 1)));
  const passes = recent.filter((r) => r.conclusion === "success");
  const unpassed = ended.filter((r) => !passes.some((p) => clears(p, r)));
  // An old general list can include a pass older than the failure but omit the pass that cleared it.
  passes.push(...(await Promise.all([...new Set(unpassed.map((r) => r.workflow_id))].map(async (id) =>
    (await pushes(`workflows/${id}/runs`, "status=success&per_page=1"))[0]))).filter(Boolean));
  const since = ended.filter((r) => !passes.some((p) => clears(p, r)));
  // A run still going has no verdict, but the jobs it finished do.
  const going = recent.filter((r) => !r.conclusion && since.some((f) => f.workflow_id === r.workflow_id && ms(f.created_at) < ms(r.created_at)));
  const runs = [...since, ...going].sort((a, b) => ms(a.created_at) - ms(b.created_at));
  await readJobs(runs);
  const reds = (await Promise.all([...new Set(since.map((r) => r.workflow_id))].map((id) => judge(id, runs.filter((r) => r.workflow_id === id))))).filter(Boolean);
  const gone = await cannotRun(repo, reds.map((f) => f.workflow), get);
  return reds.filter((f) => !gone.has(f.workflow)).sort((a, b) => a.at - b.at);

  // One workflow's first failed push that a job is still red from, or null. A run another way started is read only when the
  // pushes alone leave it red.
  async function judge(id, runs) {
    const text = jobsIn(runs.at(-1));
    let red = await walk(runs, text);
    if (!red.size) return null;
    const others = await otherPasses(id, runs[0]);
    if (others.length) red = await walk([...runs, ...others].sort((a, b) => ms(a.created_at) - ms(b.created_at)), text);
    return [...red.values()].map((x) => x.first).sort((a, b) => a.at - b.at)[0] ?? null;
  }

  // The jobs still red after these runs, oldest first: name -> { first: its first failure since it passed, run, job: its last }.
  async function walk(runs, text) {
    const red = new Map();
    for (const r of runs) {
      if (r.event !== "push") {
        await clearByOther(red, r);
        continue;
      }
      let jobs;
      try {
        jobs = await jobsOf(r);
      } catch (err) {
        // A failed run stays red when its jobs can't be read. What a cancelled or unfinished one says isn't known.
        if (!r.conclusion || r.conclusion === "cancelled") throw err;
        jobs = [];
      }
      for (const name of red.keys()) if (passedIn(jobs, name)) red.delete(name);
      if (!r.conclusion) continue;
      for (const j of await realFailures(r, jobs, red, text)) {
        const at = ms(j.completed_at ?? r.updated_at);
        const first = red.get(j.name)?.first ?? { workflow: workflowOf(r), name: r.name, sha: r.head_sha, at, url: r.html_url, runId: r.id, attempt: r.run_attempt ?? 1, conclusion: r.conclusion };
        red.set(j.name, { first, run: r, job: j });
      }
    }
    // A job the workflow has no more, renamed or removed since, can't pass again. One could be any job whose name is all expression.
    const now = red.size ? (await text()).jobs : [];
    if (now.length) for (const name of red.keys()) if (name && !now.some((b) => mayBe(name, b))) red.delete(name);
    return red;
  }

  function mayBe(name, b) {
    const plain = (b.name ?? b.id ?? "").replace(/\s+#.*$/, "").replace(/^(["'])(.*)\1$/, "$2");
    return isJob(name, { ...b, name: plain }) || !/[A-Za-z0-9]/.test(plain.replace(/\$\{\{.*?\}\}/g, ""));
  }

  // Whether a job of this name passed in this run, itself or as its retry.
  function passedIn(jobs, name) {
    return Boolean(name) && jobs.some((j) => j.conclusion === "success" && (j.name === name || firstTry(j.name, [{ name }])));
  }

  // The jobs that really failed in a finished run and whose retry didn't pass there, each under its first try's name. Not one
  // that is infrastructure's (a job that stopped because its run had already failed says so), report-only, or a gate that only
  // repeats what its needs did. When nothing but those two failed in a failed run, they are what failed it.
  async function realFailures(r, jobs, red, text) {
    const endedRed = r.conclusion !== "cancelled";
    const late = await Promise.all(jobs.map(outOfTime));
    const all = jobs.filter((j, i) => late[i] || (FAILED.has(j.conclusion) && j.conclusion !== "action_required"));
    if (!all.length) {
      if (!endedRed) return [];
      // GitHub cancels a job it finds no machine for, and the run still fails. A cancelled job that ran steps was stopped at work.
      const cut = jobs.filter((j) => j.conclusion === "cancelled");
      return cut.length ? cut.filter((j) => !neverStarted(j)) : [{ name: null }];
    }
    const open = all.map((j) => ({ ...j, name: firstTry(j.name, jobs)?.name ?? j.name })).filter((j) => !passedIn(jobs, j.name));
    if (!open.length) return [];
    const { yml } = await text();
    const soft = softJobs(yml);
    const beside = (j) => softJob(j.name ?? "", soft) || isGate(yml, j.name ?? "", j.steps?.find((s) => s.conclusion === "failure")?.name);
    const own = open.filter((j) => !beside(j));
    const judged = own.length || !endedRed ? own : open;
    return (await Promise.all(judged.map(async (j) => (red.has(j.name) || (await reason(j)) === null ? j : null)))).filter(Boolean);
  }

  // GitHub lists a job that ran out of time as cancelled, and only its annotation says why. One that was cancelled at no step
  // was still waiting, so REST isn't asked about it.
  async function outOfTime(j) {
    if (j.conclusion !== "cancelled") return false;
    const notes = j.annotations ?? (j.steps?.some((s) => s.conclusion === "cancelled") ? await get(`/repos/${repo}/check-runs/${j.id}/annotations?per_page=100`).catch(() => []) : []);
    return notes.some((n) => OUT_OF_TIME.test(n.message ?? ""));
  }

  function reason(j) {
    if (!reasons.has(j.id)) reasons.set(j.id, infraReason(repo, j, get).catch(() => null)); // unreadable: it counts as red
    return reasons.get(j.id);
  }

  // The workflow's file on the branch now, read once and only when it is asked for.
  function jobsIn(r) {
    let text;
    return () => (text ??= (async () => {
      const path = workflowOf(r);
      const f = path.startsWith(".github/workflows/") ? await get(`/repos/${repo}/contents/${path}?ref=${encodeURIComponent(branch)}`).catch((err) => {
        if (/\b404\b/.test(err.message)) return null;
        throw err;
      }) : null;
      const yml = typeof f?.content === "string" ? Buffer.from(f.content, "base64").toString("utf8") : "";
      return { yml, jobs: jobBlocks(yml) };
    })());
  }

  // A workflow's newest passes that no push started, since its first failure. Runs started the same way mostly skip the same
  // jobs, so of each only the newest few are read.
  async function otherPasses(id, first) {
    const read = {};
    // A run titled with a commit (auto-revert's "Verify <sha>") or "Partial:" was started on main to test that commit, or only
    // some of a job's tests, and nothing but its title says so. A fork's pull request can come from a branch also called main.
    return (await list(`workflows/${id}/runs`, "status=success&per_page=100"))
      .filter((p) => p.event !== "push" && !p.event.startsWith("pull_request") && !/\b[0-9a-f]{40}\b|^Partial:/.test(p.display_title ?? ""))
      .filter((p) => ms(p.created_at) > ms(first.created_at))
      .sort((a, b) => ms(b.created_at) - ms(a.created_at))
      .filter((p) => (read[p.event] = (read[p.event] ?? 0) + 1) <= 3);
  }

  // Clears each red job this pass did again. It is compared with the newest failure before it, because whatever contains that
  // commit contains the earlier ones. It clears only what it ran: a schedule's run can succeed with every job but one skipped.
  async function clearByOther(red, p) {
    if (!red.size) return;
    const last = [...red.values()].map((x) => x.run).sort((a, b) => ms(b.created_at) - ms(a.created_at))[0].head_sha;
    if (last !== p.head_sha && !(await contains(`${last}...${p.head_sha}`))) return;
    const jobs = await jobsOf(p);
    for (const [name, { job }] of red) if (redone(job, jobs)) red.delete(name);
  }

  // Whether a passing run's jobs did again what failed in this one. A dry run can pass a job and skip the step that failed.
  function redone(failed, jobs) {
    if (!failed.conclusion) return true;
    const again = jobs.find((j) => j.name === failed.name);
    // A job it doesn't list was renamed, split or removed by the fix, but only if it skipped none: a skipped matrix is listed
    // once, without its jobs' names.
    if (!again) return jobs.every(didRun);
    const broke = (failed.steps ?? []).filter((s) => s.conclusion === "failure").map((s) => s.name);
    return didRun(again) && !(again.steps ?? []).some((s) => s.conclusion === "skipped" && broke.includes(s.name));
  }

  // Many runs' jobs in a few GraphQL queries, with the steps and annotations of those that failed.
  async function readJobs(runs) {
    const many = query ? runs.filter((r) => r.node_id && !r.rerun) : [];
    if (!many.length) return;
    try {
      for (const [id, jobs] of await queryJobs({ query }, many)) jobLists.set(id, jobs);
    } catch (err) {
      console.error(`${repo}: jobs read by REST, GraphQL refused: ${err.message.slice(0, 200)}`);
    }
  }

  // A run's jobs. Of one that is being run again, each job's newest attempt that ended.
  async function jobsOf(r) {
    if (jobLists.has(r.id)) return jobLists.get(r.id);
    let all = [];
    for (let page = 1; ; page++) {
      const { jobs } = await get(`/repos/${repo}/actions/runs/${r.id}/${r.rerun ? "jobs?filter=all&" : `attempts/${r.run_attempt ?? 1}/jobs?`}per_page=100&page=${page}`);
      all.push(...jobs);
      if (jobs.length < 100) break;
    }
    if (r.rerun) {
      const attempt = (j) => j.run_attempt ?? 1;
      all = all.filter((j) => attempt(j) <= r.run_attempt || (j.conclusion && didRun(j)));
      all = all.filter((j) => !all.some((o) => o.name === j.name && attempt(o) > attempt(j)));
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
