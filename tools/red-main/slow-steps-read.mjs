// Read all events, not just pushes to the default branch. Completed jobs are immutable within an attempt.
const DAY = 86400000;
const iso = (t) => new Date(t).toISOString().replace(/\.\d{3}Z$/, "Z");

export async function runsInRange(repo, from, to, get) {
  const found = new Map();
  async function read(start, end) {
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
    // runs and its count grows. Only a shorter list can hide one.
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

// Keep every failure, cancellation and rerun; a skipped run has no steps to read. Sample successful first attempts across each workflow/day.
export function sampleRuns(runs, limit = 50) {
  const selected = [];
  const buckets = new Map();
  for (const run of runs) {
    if (run.status !== "completed" || (run.conclusion === "skipped" && !(run.run_attempt > 1))) continue;
    if (run.conclusion !== "success" || run.run_attempt > 1) {
      selected.push(run);
      continue;
    }
    const k = `${run.path}\n${run.created_at.slice(0, 10)}`;
    if (!buckets.has(k)) buckets.set(k, []);
    buckets.get(k).push(run);
  }
  for (const bucket of buckets.values()) {
    bucket.sort((a, b) => a.created_at.localeCompare(b.created_at) || a.id - b.id);
    if (bucket.length <= limit) selected.push(...bucket);
    else for (let i = 0; i < limit; i++) selected.push(bucket[Math.floor((i + 0.5) * bucket.length / limit)]);
  }
  return selected;
}

// GitHub ends a job at its time limit as cancelled, and only its annotation says why.
async function ranOutOfTime(repo, job, get) {
  if (job.conclusion !== "cancelled" || !job.steps?.some((s) => s.conclusion === "cancelled" || s.status !== "completed")) return false;
  const notes = await get(`/repos/${repo}/check-runs/${job.id}/annotations?per_page=100`);
  if (!Array.isArray(notes)) throw new Error("Annotation list is malformed");
  return notes.some((n) => /exceeded the maximum execution time/.test(n.message));
}

// Only what detect() reads: whole run objects, repeated for every job, would outgrow the cache file.
function record({ id, path, created_at, html_url }, job, attempt, conclusion) {
  const steps = job.steps?.map(({ name, status, conclusion, started_at, completed_at }) => ({ name, status, conclusion, started_at, completed_at }));
  return { run: { id, path, created_at, html_url }, job: { name: job.name, conclusion, completed_at: job.completed_at, steps }, attempt };
}

export async function readRecords(repo, now, get, cache = {}, onCache = () => {}) {
  const runs = await runsInRange(repo, now - 11 * DAY, now, get);
  const present = new Set(runs.map((run) => String(run.id)));
  for (const key of Object.keys(cache)) {
    if (!key.startsWith(`${repo}/`)) continue;
    const runId = key.slice(repo.length + 1).split("/")[0];
    if (!present.has(runId)) delete cache[key];
  }
  const records = [];
  for (const run of sampleRuns(runs)) {
    const cacheKey = `${repo}/${run.id}/${run.run_attempt}`;
    if (!cache[cacheKey]) {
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
          if (result.jobs.some((job) => job.status !== "completed")) throw new Error("An attempt has unfinished jobs; retry");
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
          attempts.push(record(run, job, attempt, await ranOutOfTime(repo, job, get) ? "timed_out" : job.conclusion));
        }
      }
      cache[cacheKey] = attempts;
      onCache(cache);
    }
    records.push(...cache[cacheKey]);
  }
  return records;
}
