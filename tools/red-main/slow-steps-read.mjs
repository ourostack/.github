// Read all events, not just pushes to the default branch. Completed jobs are immutable within an attempt.
const DAY = 86400000;
const SHORT = 180000; // detect() names a stall only when a step took at least this much longer than usual
const iso = (t) => new Date(t).toISOString().replace(/\.\d{3}Z$/, "Z");

export async function runsInRange(repo, from, to, get) {
  const found = new Map();
  async function read(start, end) {
    for (let tries = 1; ; tries++) {
      try {
        return await list(start, end);
      } catch (error) {
        if (tries === 3 || !/Run list changed/.test(error.message)) throw error;
      }
    }
  }
  async function list(start, end) {
    const query = `/repos/${repo}/actions/runs?created=${encodeURIComponent(`${iso(start)}..${iso(end)}`)}&status=completed&per_page=100`;
    const first = await get(`${query}&page=1`);
    if (!Number.isInteger(first?.total_count) || !Array.isArray(first.workflow_runs)) throw new Error("Run list is malformed");
    if (first.total_count > 1000) {
      if (end - start < 2000) throw new Error("Too many runs in one second; the scan is incomplete");
      const mid = Math.floor((start + end) / 2000) * 1000;
      await read(start, mid);
      await read(mid, end);
      return;
    }
    let page = 1;
    let data = first;
    const seen = new Set();
    // A run that finishes mid-read joins the list and pushes older ones onto the next page, so a busy repository repeats
    // runs and its count grows. A rerun leaves the list and shortens it, which can hide another run, so read that again.
    while (true) {
      for (const run of data.workflow_runs) {
        if (!Number.isSafeInteger(run.id)) throw new Error("Run list is malformed");
        seen.add(run.id);
        found.set(run.id, run);
      }
      if (data.workflow_runs.length < 100) break;
      data = await get(`${query}&page=${++page}`);
      if (!Array.isArray(data?.workflow_runs) || !(data.total_count >= first.total_count)) throw new Error("Run list changed during the scan; retry");
    }
    if (seen.size < first.total_count) throw new Error("Run list changed during the scan; retry");
  }
  const firstDay = Math.floor(from / DAY) * DAY;
  const lastDay = Math.floor(to / DAY) * DAY;
  for (let day = firstDay; day <= lastDay; day += DAY) await read(day, day + DAY - 1000);
  return [...found.values()].filter((run) => {
    const created = Date.parse(run.created_at);
    return created >= from && created <= to;
  });
}

// Keep every rerun, and every failure or cancellation long enough to hold a stall: one that was never rerun can only be a
// stall, never a recovered failure. A skipped run has no steps to read, and a scratch branch's run
// (agents/scratch-runs-end-green.md) may hang on code that never reaches main (#1018). Sample successful first attempts across each
// workflow/day, in an order that doesn't shift as the day grows, so the next scan picks mostly the runs it already has.
const spread = (id) => Math.imul(id | 0, 0x9e3779b1) >>> 0;
const tooShort = (run) => Date.parse(run.updated_at) - Date.parse(run.run_started_at) < SHORT;
const SCRATCH = /^(probe|diag|jank-hunt)\//;
export function sampleRuns(runs, limit = 50) {
  const selected = [];
  const buckets = new Map();
  for (const run of runs) {
    if (SCRATCH.test(run.head_branch ?? "")) continue;
    if (run.status !== "completed" || (run.conclusion === "skipped" && !(run.run_attempt > 1))) continue;
    if (run.conclusion !== "success" || run.run_attempt > 1) {
      if (run.run_attempt > 1 || !tooShort(run)) selected.push(run);
      continue;
    }
    const k = `${run.path}\n${run.created_at.slice(0, 10)}`;
    if (!buckets.has(k)) buckets.set(k, []);
    buckets.get(k).push(run);
  }
  for (const bucket of buckets.values()) {
    selected.push(...bucket.sort((a, b) => spread(a.id) - spread(b.id) || a.id - b.id).slice(0, limit));
  }
  return selected;
}

// GitHub ends a job at its time limit as cancelled, and only its annotation says why.
async function ranOutOfTime(repo, job, get) {
  if (job.conclusion !== "cancelled" || !job.steps?.some((s) => s.conclusion === "cancelled" || s.status !== "completed")) return null;
  const notes = await get(`/repos/${repo}/check-runs/${job.id}/annotations?per_page=100`);
  if (!Array.isArray(notes)) throw new Error("Annotation list is malformed");
  const note = notes.find((n) => /exceeded the maximum execution time/.test(n.message));
  if (!note) return null;
  const match = /execution time of\s+(?:(\d+)\s*h)?(?:(\d+)\s*m(?:inutes?)?)?(?:(\d+)\s*s)?\b/i.exec(note.message);
  const limit = match ? Number(match[1] ?? 0) * 3600 + Number(match[2] ?? 0) * 60 + Number(match[3] ?? 0) : 0;
  return { limit: limit || null };
}

// Only what detect() reads: whole run objects, repeated for every job, would outgrow the cache file.
function record({ id, path, created_at, html_url }, job, attempt, timeout) {
  const steps = job.steps?.filter((s) => s.conclusion !== "skipped").map(({ name, status, conclusion, started_at, completed_at }) => ({ name, status, conclusion, started_at, completed_at }));
  return { run: { id, path, created_at, html_url }, job: { name: job.name, conclusion: timeout ? "timed_out" : job.conclusion, completed_at: job.completed_at, steps, ...(timeout ? { timeoutLimit: timeout.limit } : {}) }, attempt };
}

// A Copilot agent's run lasts as long as the task it was given, so its usual time says nothing about CI (#1134). GitHub runs these
// from `dynamic/copilot-swe-agent/` and its code reviewer from `dynamic/agents/`; other `dynamic/` paths, such as Pages, are ordinary CI.
const agentRun = (run) => /^dynamic\/(agents\/|copilot-)/.test(run.path ?? "");

// The runs to read. A day that ended over a day ago is listed once and kept: a busy repository has thousands of runs a day,
// and only a rerun started later than that is missed.
async function chosenRuns(repo, now, get, cache, onCache) {
  const from = now - 11 * DAY;
  const kept = ((cache.lists ??= {})[repo] ??= {});
  const days = {};
  for (let day = Math.floor(from / DAY) * DAY; day <= now; day += DAY) {
    const key = iso(day).slice(0, 10);
    days[key] = kept[key] ?? sampleRuns(await runsInRange(repo, day, Math.min(day + DAY - 1, now), get))
      .map(({ id, path, created_at, html_url, run_attempt }) => ({ id, path, created_at, html_url, run_attempt }));
    if (day + 2 * DAY <= now && !kept[key]) {
      kept[key] = days[key];
      onCache(cache);
    }
  }
  for (const key of Object.keys(kept)) if (!days[key]) delete kept[key];
  return Object.values(days).flat().filter((run) => Date.parse(run.created_at) >= from && !agentRun(run)); // here, so the kept days are filtered too
}

export async function readRecords(repo, now, get, cache = {}, onCache = () => {}, lanes = 6) {
  const runs = await chosenRuns(repo, now, get, cache, onCache);
  const present = new Set(runs.map((run) => String(run.id)));
  for (const key of Object.keys(cache)) {
    if (!key.startsWith(`${repo}/`)) continue;
    const runId = key.slice(repo.length + 1).split("/")[0];
    if (!present.has(runId)) delete cache[key];
  }
  const records = [];
  async function readRun(run) {
    const cacheKey = `${repo}/${run.id}/${run.run_attempt}`;
    let read = cache[cacheKey];
    if (read?.some((r) => r.job.conclusion === "timed_out" && !Object.hasOwn(r.job, "timeoutLimit"))) read = null;
    if (!read) {
      let unfinished = false;
      const attempts = [];
      for (let attempt = 1; attempt <= run.run_attempt; attempt++) {
        const jobs = [];
        const seen = new Set();
        let total;
        for (let page = 1; ; page++) {
          const result = await get(`/repos/${repo}/actions/runs/${run.id}/attempts/${attempt}/jobs?per_page=100&page=${page}`);
          if (!Number.isInteger(result?.total_count) || !Array.isArray(result.jobs)) throw new Error("Job list is malformed");
          if (total !== undefined && result.total_count !== total) throw new Error("Job list changed during the scan; retry");
          total = result.total_count;
          for (const job of result.jobs) {
            if (!Number.isSafeInteger(job.id) || seen.has(job.id)) throw new Error("Job list changed during the scan; retry");
            seen.add(job.id);
          }
          jobs.push(...result.jobs);
          if (result.jobs.length < 100) {
            if (jobs.length !== result.total_count) throw new Error("Job list is incomplete; retry");
            break;
          }
        }
        for (const job of jobs) {
          // GitHub leaves a job unfinished in a few finished runs. Leave it out, or that one run stops its whole repository.
          if (job.status !== "completed") {
            unfinished = true;
            continue;
          }
          attempts.push(record(run, job, attempt, await ranOutOfTime(repo, job, get)));
        }
      }
      read = attempts;
      if (!unfinished || Date.parse(run.created_at) < now - DAY) {
        cache[cacheKey] = attempts;
        onCache(cache);
      }
    }
    records.push(...read);
  }
  const waiting = [...runs];
  let failed = false;
  await Promise.all(Array.from({ length: lanes }, async () => {
    while (waiting.length && !failed) {
      try {
        await readRun(waiting.shift());
      } catch (error) {
        failed = true;
        throw error;
      }
    }
  }));
  return records;
}
