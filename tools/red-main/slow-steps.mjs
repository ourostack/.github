#!/usr/bin/env node
// Detect unusually slow steps and failures which passed on a later attempt.
const DAY = 86400000;
const time = (s) => Date.parse(s);
const duration = (step) => (time(step.completed_at) - time(step.started_at)) / 1000;
const key = (record, step) => JSON.stringify([record.run.path, record.job.name, step.name]);
const median = (a) => {
  const sorted = [...a].sort((x, y) => x - y);
  const m = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[m] : (sorted[m - 1] + sorted[m]) / 2;
};

// Each record is one job of one attempt, with its run and attempt number.
export function detect(records, now = Date.now()) {
  const samples = new Map();
  for (const record of records) {
    const at = time(record.run.created_at);
    if (!Number.isFinite(at)) continue;
    for (const step of record.job.steps ?? []) {
      const seconds = duration(step);
      if (step.conclusion === "skipped" || !Number.isFinite(seconds) || seconds < 0) continue;
      const k = key(record, step);
      if (!samples.has(k)) samples.set(k, new Map());
      const byRun = samples.get(k);
      const previous = byRun.get(record.run.id);
      if (!previous || record.attempt > previous.attempt) byRun.set(record.run.id, { at, seconds, run: record.run.id, attempt: record.attempt });
    }
  }
  const incidents = new Map();
  function add(record, step, kind, extra = {}) {
    const at = time(record.run.created_at);
    if (at < now - 7 * DAY || at > now) return;
    const k = JSON.stringify([record.run.id, record.job.name, step.name]);
    const previous = incidents.get(k);
    const event = previous ?? {
      step: step.name, job: record.job.name, run: record.run.id, url: record.run.html_url,
      at: record.run.created_at, timeout: false, kinds: [],
    };
    event.timeout ||= record.job.conclusion === "timed_out";
    if (!event.kinds.includes(kind)) event.kinds.push(kind);
    Object.assign(event, extra);
    incidents.set(k, event);
  }

  for (const record of records) {
    const at = time(record.run.created_at);
    if (!Number.isFinite(at) || at < now - 7 * DAY || at > now) continue;
    for (const step of record.job.steps ?? []) {
      const seconds = duration(step);
      if (!Number.isFinite(seconds) || seconds < 0) continue;
      const values = [...(samples.get(key(record, step))?.values() ?? [])]
        .filter((s) => s.at >= at - 4 * DAY && s.at < at && s.run !== record.run.id)
        .map((s) => s.seconds).sort((a, b) => a - b);
      if (values.length < 10) continue;
      const typical = median(values);
      const p90 = values[Math.ceil(values.length * 0.9) - 1];
      if (p90 > 2 * typical || (typical < 30 && p90 > 60)) continue;
      if (seconds >= typical * 5 && seconds - typical >= 180) {
        add(record, step, "stall", { seconds, median: typical });
      }
    }
  }

  const jobs = new Map();
  for (const record of records) {
    const k = JSON.stringify([record.run.id, record.job.name]);
    if (!jobs.has(k)) jobs.set(k, []);
    jobs.get(k).push(record);
  }
  for (const attempts of jobs.values()) {
    attempts.sort((a, b) => a.attempt - b.attempt);
    for (const record of attempts) {
      if (!["failure", "timed_out"].includes(record.job.conclusion)) continue;
      if (!attempts.some((later) => later.attempt > record.attempt && later.job.conclusion === "success")) continue;
      if (record.job.conclusion === "timed_out") {
        const stalled = [...incidents.values()].filter((event) => event.run === record.run.id && event.job === record.job.name && event.kinds.includes("stall"));
        if (stalled.length) {
          for (const event of stalled) if (!event.kinds.includes("recovered")) event.kinds.push("recovered");
        } else {
          add(record, { name: `(unknown step in ${record.job.name})` }, "recovered");
        }
        continue;
      }
      for (const step of record.job.steps ?? []) {
        if (step.conclusion === "failure") add(record, step, "recovered");
      }
    }
  }
  return [...incidents.values()].sort((a, b) => a.at.localeCompare(b.at));
}
