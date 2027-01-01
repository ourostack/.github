// Two kinds of required check are slow where no job is (#1367): one whose short jobs wait for a machine again and again, and one that
// a job posts itself, for a build another run tests. Both show on the commit of a merge queue build, so slow-checks.mjs reads those here.
const time = (s) => Date.parse(s);
const LIMIT = 600;
const WAITED = 60; // a shorter wait is GitHub starting the job
const DAYS = 14;
const BUILDS = 20;
const FURTHER = 80; // commits asked for one posted check that most builds skip, as ouroboros's do its Mac tests
const A_DAY = 4; // so that they span several days, because GitHub is often short of machines for a whole one
const SLOW_DAYS = 3; // one that waits is reported when it was slow on this many
const WAITS = "waits included";
const POSTED = "posted by a job";
const QUEUE = "gh-readonly-queue/main/";
const PASSED = new Set(["success", "skipped", "neutral"]); // a merge goes on after any of them
const median = (of) => [...of].sort((a, b) => a - b)[Math.floor(of.length / 2)];
const jobIn = (check) => /\/actions\/runs\/(\d+)\/job\/(\d+)/.exec(check.details_url ?? "");
const took = (x) => (time(x.completed_at) - time(x.started_at)) / 1000;
/** Whether `text` has `words` as words of their own. */
export const literal = (words) => new RegExp(`(?<![\\w-])${words.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\w-])`, "i");

/**
 * The newest merge queue builds of the last two weeks that merged, newest first, a few a day: [{ sha, asked, runs }], and `rest`, those days' other commits. The queue moves main
 * to the commit it built, so they're main's own commits. A repository without a queue costs one read.
 */
async function newestBuilds(repo, now, get) {
  const builds = [];
  const rest = [];
  const from = new Date(now - DAYS * 86400000).toISOString();
  const { workflow_runs: any } = await get(`/repos/${repo}/actions/runs?event=merge_group&created=${encodeURIComponent(`>=${from.slice(0, 10)}`)}&per_page=1`);
  if (!Array.isArray(any)) throw new Error("Run list is malformed");
  if (!any.length) return { builds, rest };
  let to = new Date(now).toISOString();
  for (let none = 0; builds.length < BUILDS && none < 3;) { // nothing merges through a queue that only tries things out
    const commits = await get(`/repos/${repo}/commits?sha=main&since=${from}&until=${to}&per_page=100`);
    if (!Array.isArray(commits)) throw new Error("Commit list is malformed");
    if (!commits.length) break;
    const dayOf = (commit) => commit.commit.committer.date.slice(0, 10);
    const day = dayOf(commits[0]);
    for (let page = 2; commits.length === (page - 1) * 100 && dayOf(commits.at(-1)) === day; page++) commits.push(...await get(`/repos/${repo}/commits?sha=main&since=${from}&until=${to}&per_page=100&page=${page}`));
    const its = commits.filter((commit) => dayOf(commit) === day);
    const some = its.filter((_, i) => i % Math.ceil(its.length / A_DAY) === 0); // from the whole day, not its last hour
    rest.push(...its.filter((commit) => !some.includes(commit)).map((commit) => ({ sha: commit.sha, at: time(commit.commit.committer.date) })));
    builds.push(...(await Promise.all(some.map(async ({ sha }) => {
      const runs = (await pages(get, `/repos/${repo}/actions/runs?event=merge_group&head_sha=${sha}&`, "workflow_runs")).filter((run) => run.head_branch?.startsWith(QUEUE));
      return { sha, runs, asked: Math.min(...runs.map((run) => time(run.created_at))) };
    }))).filter(({ runs }) => runs.length && !runs.some((run) => run.run_attempt > 1))); // a rerun hides when it first ran
    if (!builds.length) none++;
    to = new Date(time(`${day}T00:00:00Z`) - 1000).toISOString();
    if (to < from) break;
  }
  return { builds: builds.sort((x, y) => y.asked - x.asked).slice(0, BUILDS), rest };
}

async function pages(get, path, key) {
  const all = [];
  for (let page = 1; ; page++) {
    const found = (await get(`${path}per_page=100&page=${page}`))?.[key];
    if (!Array.isArray(found)) throw new Error(`The list of ${key} is malformed`);
    all.push(...found);
    if (found.length < 100) return all;
  }
}

/** The jobs a finished one waited for, itself first. Each starts to wait when the last one it needs is done. */
function chainOf(jobs, last) {
  const chain = [last];
  for (;;) {
    const asked = time(chain.at(-1).created_at);
    const before = jobs.filter((job) => !chain.includes(job) && time(job.completed_at) <= asked + 5000 && time(job.completed_at) >= asked - 30000)
      .sort((a, b) => (a.conclusion === "skipped") - (b.conclusion === "skipped") || time(b.completed_at) - time(a.completed_at))[0];
    if (!before) return chain;
    chain.push(before);
  }
}

/**
 * Whether a check that took `elapsed` seconds from when its build was asked for was slow by itself. Null when that can't be told: one job
 * took all the time, which slow-checks.mjs reports under that job's name, or one wait did, as on a day when GitHub is short of machines.
 */
export function slowFromWaiting(jobs, last, elapsed) {
  if (elapsed < LIMIT) return false;
  const chain = chainOf(jobs, last);
  const waits = chain.map((job) => (time(job.started_at) - time(job.created_at)) / 1000).filter((s) => s >= WAITED);
  if (chain.some((job) => took(job) >= LIMIT) || waits.some((s) => s >= LIMIT)) return null;
  return waits.length > 1 || elapsed - (waits[0] ?? 0) >= LIMIT || null;
}

/** Whether most of a build's runs got their first machine within a minute. */
function machinesAtOnce(build, checks) {
  const first = new Map();
  for (const check of checks) {
    const run = Number(jobIn(check)?.[1]);
    if (run && check.conclusion !== "skipped") first.set(run, Math.min(time(check.started_at), first.get(run) ?? Infinity));
  }
  const delays = build.runs.filter((run) => first.has(run.id)).map((run) => (first.get(run.id) - time(run.created_at)) / 1000);
  return delays.length > 0 && median(delays) < WAITED;
}

/**
 * How long the newest merge queue builds waited for each required check, and for each that a job posted whose name has a required one's in
 * it: { checks: [{ name, kind, path, times: [{ at, seconds, over, url }] }], builds: [{ at, names }], lost }. A time that says nothing about
 * the check is left out. `jobsOf` answers a run's jobs. A posted check that's slow or `listed` and that few of the builds have is looked for in more. `lost` are slow posted ones whose workflow isn't known. `required` is asked only when there are builds.
 */
export async function queueChecks(repo, now, get, { required, jobsOf, listed }) {
  const { builds, rest } = await newestBuilds(repo, now, get);
  const found = { checks: [], builds: [], lost: [] };
  if (!builds.length) return found;
  const needed = await required();
  const byName = new Map();
  for (let at = 0; at < builds.length; at += A_DAY) {
    await Promise.all(builds.slice(at, at + A_DAY).map(async (build) => {
      const passed = (await pages(get, `/repos/${repo}/commits/${build.sha}/check-runs?filter=all&`, "check_runs")).filter((c) => PASSED.has(c.conclusion));
      const first = new Map();
      // A posted check can come in pieces with one name: a merge waits for the slowest. A job with that name says more than what it posts.
      for (const c of passed.sort((a, b) => time(a.completed_at) - time(b.completed_at))) {
        const had = first.get(c.name);
        if (!had || !jobIn(had) && (jobIn(c) || took(c) > took(had))) first.set(c.name, c);
      }
      build.names = new Set(first.keys());
      const jobs = new Map(); // by run, each read once
      for (const [name, check] of first) {
        const job = jobIn(check);
        if (!needed.has(name) && (job || ![...needed].some((n) => literal(n).test(name)))) continue;
        const elapsed = (time(check.completed_at) - build.asked) / 1000;
        if (!(elapsed >= 0)) continue;
        const sample = { at: build.asked, url: check.html_url ?? check.details_url };
        let kind = WAITS;
        if (job) {
          const run = build.runs.find((r) => r.id === Number(job[1]));
          if (!run) continue;
          sample.path = run.path;
          sample.seconds = elapsed;
          sample.over = false;
          if (elapsed >= LIMIT) {
            if (!jobs.has(run.id)) jobs.set(run.id, jobsOf(run));
            const all = await jobs.get(run.id);
            const last = all.find((j) => j.id === Number(job[2]));
            sample.over = last ? slowFromWaiting(all, last, elapsed) : null;
          }
        } else if (took(check) >= WAITED) {
          kind = POSTED;
          sample.seconds = took(check);
          sample.over = sample.seconds >= LIMIT;
          sample.by = /^(\d+):/.exec(check.external_id ?? "")?.[1];
        } else { // it only sums up others, so all there is to see is when it came
          if (!needed.has(name)) continue;
          const after = (c) => (time(check.completed_at) - time(c.completed_at)) / 1000;
          const one = passed.some((c) => took(c) >= LIMIT && Math.abs(after(c)) < 120); // a slow one, reported by itself
          sample.seconds = elapsed;
          sample.over = elapsed >= LIMIT && (!one && machinesAtOnce(build, passed) || null);
        }
        if (sample.over === null) continue;
        const key = `${name}\n${kind}`;
        if (!byName.has(key)) byName.set(key, { name, kind, times: [] });
        byName.get(key).times.push(sample);
      }
    }));
  }
  found.builds = builds.map(({ asked, names }) => ({ at: asked, names }));
  for (const check of byName.values()) {
    if (check.kind === POSTED && (check.times.some((t) => t.over) || listed(check.name, POSTED))) await lookFurther(repo, get, check, rest.slice(0, FURTHER));
    check.times.sort((a, b) => b.at - a.at);
    const named = [check.name, ...[...needed].filter((n) => literal(n).test(check.name)).sort((a, b) => b.length - a.length)];
    check.path = check.times.find((t) => t.path)?.path ?? await postedFrom(repo, get, check.times, named);
    if (check.path) found.checks.push(check);
    else if (check.times.some((t) => t.over)) found.lost.push(check.name);
  }
  return found;
}

/** Adds the times of a posted check on other commits, newest first, until it has as many as any other check. */
async function lookFurther(repo, get, { name, times }, commits) {
  while (times.length < BUILDS && commits.length) {
    await Promise.all(commits.splice(0, A_DAY).map(async ({ sha, at }) => {
      const checks = await pages(get, `/repos/${repo}/commits/${sha}/check-runs?check_name=${encodeURIComponent(name)}&filter=all&`, "check_runs");
      const slowest = checks.filter((c) => PASSED.has(c.conclusion) && !jobIn(c) && took(c) >= WAITED).sort((a, b) => took(b) - took(a))[0];
      if (slowest) times.push({ at, seconds: took(slowest), over: took(slowest) >= LIMIT, url: slowest.html_url ?? slowest.details_url });
    }));
  }
}

/** The workflow file behind a posted check: of the run its external_id starts with, or the one named as the check, or as the required one in its name. */
async function postedFrom(repo, get, times, names) {
  const gone = (error) => { if (/^404 /.test(error.message)) return undefined; throw error; };
  const by = times.find((t) => t.by)?.by;
  const path = by && (await get(`/repos/${repo}/actions/runs/${by}`).catch(gone))?.path;
  if (path) return path;
  for (const file of names.filter((name) => /^[\w.-]+$/.test(name)).flatMap((name) => [`.github/workflows/${name}.yml`, `.github/workflows/${name}.yaml`])) if (await get(`/repos/${repo}/contents/${file}`).catch(gone)) return file;
  return undefined;
}

/** What slow-checks.mjs's measure() answers, for these, with `steady`: whether it was slow on more than a bad day or two at GitHub. A job's own time doesn't depend on that. */
export function measureQueue({ checks, builds }, since, fewest, label) {
  const later = builds.filter((b) => b.at >= since);
  return checks.map(({ name, kind, path, times }) => {
    const its = times.filter((t) => t.at >= since);
    const over = its.filter((t) => t.over);
    return {
      path, label: label(name, kind), queue: true, usual: median(its.map((t) => t.seconds)), slowest: Math.max(...its.map((t) => t.seconds)),
      over: over.length, runs: its.length, url: over[0]?.url, missing: later.findIndex((b) => b.names.has(name)),
      steady: kind !== WAITS || new Set(over.map((t) => new Date(t.at).toISOString().slice(0, 10))).size >= SLOW_DAYS,
    };
  }).filter((c) => c.runs >= fewest);
}
