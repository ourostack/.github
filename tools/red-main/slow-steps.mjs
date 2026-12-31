#!/usr/bin/env node
// Detect unusually slow steps and failures which passed on a later attempt.
const DAY = 86400000;
const time = (s) => Date.parse(s);
const endTime = (record, step) => {
  const ended = time(step.completed_at);
  if (Number.isFinite(ended)) return ended;
  return step.status === "in_progress" && record.job.conclusion === "timed_out" ? time(record.job.completed_at) : NaN;
};
const duration = (record, step) => (endTime(record, step) - time(step.started_at)) / 1000;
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
    for (const step of record.job.steps ?? []) {
      const seconds = duration(record, step);
      const at = endTime(record, step);
      if (step.conclusion === "skipped" || step.status === "in_progress" || !Number.isFinite(at) || !Number.isFinite(seconds) || seconds < 0) continue;
      // The step a job ran out of time in says nothing about its usual time, or one that hangs every time would come to look normal.
      if (record.job.conclusion === "timed_out" && step.conclusion === "cancelled") continue;
      const k = key(record, step);
      if (!samples.has(k)) samples.set(k, []);
      samples.get(k).push({ at, seconds, run: record.run.id, attempt: record.attempt });
    }
  }
  const incidents = new Map();
  function add(record, step, kind, extra = {}) {
    const at = time(step.started_at) || time(record.run.created_at);
    if (!Number.isFinite(at) || at < now - 7 * DAY || at > now) return;
    const k = JSON.stringify([record.run.id, record.job.name, step.name]);
    const previous = incidents.get(k);
    const event = previous ?? {
      step: step.name, job: record.job.name, run: record.run.id, url: record.run.html_url,
      at: new Date(at).toISOString(), timeout: false, kinds: [],
    };
    event.timeout ||= record.job.conclusion === "timed_out";
    if (!event.kinds.includes(kind)) event.kinds.push(kind);
    Object.assign(event, extra);
    incidents.set(k, event);
  }

  for (const record of records) {
    for (const step of record.job.steps ?? []) {
      const at = time(step.started_at);
      const finished = endTime(record, step);
      const seconds = duration(record, step);
      if (!Number.isFinite(at) || at < now - 7 * DAY || finished > now || !Number.isFinite(seconds) || seconds < 0) continue;
      const byRun = new Map();
      for (const sample of samples.get(key(record, step)) ?? []) {
        if (sample.at < at - 4 * DAY || sample.at >= at || sample.run === record.run.id) continue;
        const previous = byRun.get(sample.run);
        if (!previous || sample.attempt > previous.attempt) byRun.set(sample.run, sample);
      }
      const values = [...byRun.values()].map((s) => s.seconds).sort((a, b) => a - b);
      if (values.length < 10) continue;
      const typical = median(values);
      const p90 = values[Math.ceil(values.length * 0.9) - 1];
      if (p90 > 2 * typical || (typical < 30 && p90 > 60)) continue;
      if (seconds >= typical * 5 && seconds - typical >= 180) {
        // A step that stays slow in the runs after it has changed, not stalled.
        const after = new Map((samples.get(key(record, step)) ?? []).filter((s) => s.at > finished && s.at <= now && s.run !== record.run.id).map((s) => [s.run, s.seconds]));
        if (record.job.conclusion !== "timed_out" && after.size >= 5 && median([...after.values()]) >= typical * 5 && median([...after.values()]) > 60) continue;
        add(record, step, "stall", { seconds, median: typical });
      }
    }
  }

  // Compare whole jobs, not their last step: a job can outgrow its limit without any one step stalling.
  const jobGroups = new Map();
  for (const record of records) {
    const ended = time(record.job.completed_at);
    const began = Math.min(...(record.job.steps ?? []).map((s) => time(s.started_at)).filter(Number.isFinite));
    if (!Number.isFinite(began) || !Number.isFinite(ended) || ended < began || ended > now || began < now - 7 * DAY) continue;
    const k = JSON.stringify([record.run.path, record.job.name]);
    if (!jobGroups.has(k)) jobGroups.set(k, { successes: new Map(), timeouts: new Map() });
    const group = jobGroups.get(k);
    if (record.job.conclusion === "success" && ended >= now - DAY) {
      const previous = group.successes.get(record.run.id);
      if (!previous || record.attempt > previous.attempt) group.successes.set(record.run.id, { attempt: record.attempt, seconds: (ended - began) / 1000 });
    } else if (record.job.conclusion === "timed_out" && Number.isFinite(record.job.timeoutLimit) && record.job.timeoutLimit > 0) {
      const limit = record.job.timeoutLimit;
      if (!group.timeouts.has(limit)) group.timeouts.set(limit, new Map());
      group.timeouts.get(limit).set(record.run.id, { record, began });
    }
  }
  for (const { successes, timeouts } of jobGroups.values()) {
    if (successes.size < 10) continue;
    const typical = median([...successes.values()].map((s) => s.seconds));
    for (const [limit, stopped] of timeouts) {
      if (stopped.size < 2 || typical < limit * 0.8) continue;
      for (const { record, began } of stopped.values()) {
        add(record, { name: `Job time limit: ${record.job.name} (${record.run.path})`, started_at: new Date(began).toISOString() }, "near-limit", {
          limit, jobMedian: typical, timeoutRuns: stopped.size, successfulRuns: successes.size,
        });
      }
    }
  }

  // A job that waits for others and only repeats their failure, such as "every check passed", fails within seconds of starting, after they did.
  const attemptsOf = new Map();
  for (const record of records) {
    const k = `${record.run.id}/${record.attempt}`;
    if (!attemptsOf.has(k)) attemptsOf.set(k, []);
    attemptsOf.get(k).push(record);
  }
  const repeats = (record) => {
    const began = Math.min(...record.job.steps.map((s) => time(s.started_at)).filter(Number.isFinite));
    const ended = Math.max(...record.job.steps.map((s) => time(s.completed_at)).filter(Number.isFinite));
    return ended - began <= 30000 && attemptsOf.get(`${record.run.id}/${record.attempt}`).some((other) => other.job.name !== record.job.name
      && ["failure", "timed_out", "cancelled"].includes(other.job.conclusion) && time(other.job.completed_at) <= began);
  };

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
      if (!attempts.some((later) => {
        const ended = time(later.job.completed_at) || Math.max(...(later.job.steps ?? []).map((s) => time(s.completed_at)).filter(Number.isFinite));
        return later.attempt > record.attempt && later.job.conclusion === "success" && Number.isFinite(ended) && ended <= now;
      })) continue;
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
        if (step.conclusion === "failure" && !repeats(record)) add(record, step, "recovered");
      }
    }
  }
  return [...incidents.values()].sort((a, b) => a.at.localeCompare(b.at));
}
