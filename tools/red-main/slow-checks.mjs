// Find checks that are slow every time. slow-steps.mjs compares a step with its own past, so a check that takes 38 minutes in
// every run never looks unusual there: ouroboros's Mac tests did for days, until a person said so (31 December 2026).
// It reads only the newest runs and keeps nothing between scans, so a lost cache can't stop it from getting through them all.
import { pathToFileURL } from "node:url";
import { makeGet, QuotaFloor } from "./red-main.mjs";
import { literal, measureQueue, queueChecks } from "./slow-queue.mjs";
import { SCRATCH } from "./slow-steps-read.mjs";

const time = (s) => Date.parse(s);
// "Keep PR gates fast and deterministic (single-digit minutes)": agents/eng-system.md, step 10.
export const LIMIT = 600;
const DAYS = 14;
const FEWEST = 10; // with fewer runs than this nothing is said, neither slow nor fast
const NEWEST = 20;
const LOOKED = 30; // runs opened at a time per workflow and event, until every check that matters was seen often enough to tell
const FURTHEST = 150; // a check that's gone, or that one fork ran once, would otherwise cost every run there is
const WHERE = { merge_group: "in the merge queue", pull_request: "on pull requests", pull_request_target: "on pull requests (target)" };
export const REPORTER = "ouro-merge-keeper[bot]";
const often = (over, of) => over > of / 10; // more than one in ten
// Job names and paths come from the runs, and a fork's pull request can name them, so they go into an issue only as plain, short text.
const plain = (name) => name.replace(/[^\p{L}\p{N} ._,:;()/&+@#=-]/gu, "").trim().slice(0, 100) || "unnamed";
const labelOf = (run, job) => `\`${plain(job.name)}\` ${WHERE[run.event]}`;
const queueLabel = (name, kind) => `\`${plain(name)}\` ${WHERE.merge_group}, ${kind}`;
const ON_MAIN = /^\.github\/workflows\/[\w.-]+\.ya?ml$/;
// A fork counts once however many branches it has, so one person can't speak for a repository.
const branchOf = (run) => (run.head_repository?.id === run.repository?.id ? `${run.head_branch ?? run.id}` : `fork:${run.head_repository?.id}`);

/**
 * The newest passed runs of each workflow and event, one a branch, with their jobs: [{ run, jobs }], newest first. Where most runs skip a
 * check, as Poopalz's app tests, which only app changes run, it goes on to older ones until it has seen that check in FEWEST. `open` is what
 * our open issues name, by workflow, so that a fix is seen too.
 */
export async function newestRuns(repo, now, get, open = new Map(), lanes = 4) {
  const read = [];
  await Promise.all(Object.keys(WHERE).map(async (event) => {
    const groups = new Map();
    const created = encodeURIComponent(`>=${new Date(now - DAYS * 86400000).toISOString().slice(0, 10)}`);
    for (let page = 1; page <= 10; page++) { // GitHub gives at most 1,000
      const { workflow_runs: runs } = await get(`/repos/${repo}/actions/runs?event=${event}&status=success&created=${created}&per_page=100&page=${page}`);
      if (!Array.isArray(runs)) throw new Error("Run list is malformed");
      for (const run of runs) {
        if (!ON_MAIN.test(run.path ?? "") || SCRATCH.test(run.head_branch ?? "") || time(run.created_at) > now) continue;
        if (!groups.has(run.path)) groups.set(run.path, new Map());
        const group = groups.get(run.path);
        if (!(group.get(branchOf(run))?.id > run.id)) group.set(branchOf(run), run);
      }
      if (runs.length < 100) break;
    }
    for (const [path, group] of groups) {
      const newest = [...group.values()].sort((a, b) => b.id - a.id);
      // A run that took under ten minutes has no check that took longer, so most workflows need no more reads. A rerun's time leaves
      // out its first try.
      const long = newest.filter((run) => run.run_attempt > 1 || time(run.updated_at) - time(run.run_started_at) >= LIMIT * 1000);
      if (long.length < 2 && !open.has(path)) continue;
      const mine = [];
      const tooFew = () => {
        const seen = measure(mine, 0, 1);
        const wanted = [...open.get(path) ?? []].filter((label) => label.endsWith(WHERE[event]) && !seen.some((c) => c.label === label));
        return wanted.length || seen.some((c) => c.runs < FEWEST && (c.over || open.get(path)?.has(c.label)));
      };
      do { mine.push(...await withJobs(repo, newest.splice(0, LOOKED), get, lanes)); }
      while (newest.length && mine.length < FURTHEST && tooFew());
      read.push(...mine);
    }
  }));
  return read.sort((a, b) => b.run.id - a.run.id);
}

const stopped = (error) => error instanceof QuotaFloor || /Stopped at/.test(error.message);

// GitHub gives up after ten seconds, on the same run every time: one of Desk's with 152 jobs did at 100 a page, and not at 50.
const allJobs = (repo, run, get) => jobsOf(repo, run, get, 100).catch((error) => {
  if (/^5\d\d /.test(error.message)) return jobsOf(repo, run, get, 30);
  throw error;
});

async function jobsOf(repo, run, get, size) {
  const jobs = [];
  for (let page = 1; ; page++) {
    const result = await get(`/repos/${repo}/actions/runs/${run.id}/jobs?per_page=${size}&page=${page}`);
    if (!Array.isArray(result?.jobs)) throw new Error("Job list is malformed");
    jobs.push(...result.jobs);
    if (result.jobs.length < size) return jobs;
  }
}

async function withJobs(repo, waiting, get, lanes) {
  const read = [];
  await Promise.all(Array.from({ length: lanes }, async () => {
    while (waiting.length) {
      const run = waiting.shift();
      const jobs = await allJobs(repo, run, get).catch((error) => { waiting.length = 0; throw error; });
      read.push({ run, jobs });
    }
  }));
  return read.sort((a, b) => b.run.id - a.run.id);
}

/**
 * What each check takes, from its newest passed runs, at most 20 and one from each branch, so one slow branch doesn't speak for main:
 * [{ path, label, usual, slowest, over, runs, url, missing }], times in seconds, `over` the runs that took ten minutes or more. The same
 * job counts apart for pull requests and for the merge queue, where it often does more. `missing` is how many of its workflow's newest
 * runs, one a branch, don't have it at all: it may have been removed, or moved to after the merge.
 */
export function measure(read, since = 0, fewest = FEWEST) {
  const checks = new Map();
  const seen = new Map();
  for (const { run, jobs } of read) {
    if (!(time(run.created_at) >= since)) continue;
    const group = `${run.path}\n${run.event}`;
    if (!seen.has(group)) seen.set(group, []);
    seen.get(group).push(new Set(jobs.map((job) => labelOf(run, job))));
    const slowest = new Map(); // of two jobs with one name, the pull request waits for the slower
    for (const job of jobs) {
      const began = Math.min(...(job.steps ?? []).map((s) => time(s.started_at)).filter(Number.isFinite));
      const seconds = (time(job.completed_at) - began) / 1000 - yielded(job);
      if (job.conclusion !== "success" || !Number.isFinite(seconds) || seconds < 0) continue;
      const label = labelOf(run, job);
      slowest.set(label, Math.max(seconds, slowest.get(label) ?? 0));
    }
    for (const [label, seconds] of slowest) {
      const key = `${run.path}\n${label}`;
      if (!checks.has(key)) checks.set(key, { path: run.path, label, group, times: [] });
      checks.get(key).times.push({ seconds, url: run.html_url });
    }
  }
  return [...checks.values()].map(({ path, label, group, times }) => {
    const newest = times.slice(0, NEWEST);
    const sorted = newest.map((x) => x.seconds).sort((a, b) => a - b);
    const before = seen.get(group).findIndex((labels) => labels.has(label));
    return { path, label, usual: sorted[Math.floor(sorted.length / 2)], slowest: sorted.at(-1), over: sorted.filter((s) => s >= LIMIT).length, runs: newest.length, url: newest.find((x) => x.seconds >= LIMIT)?.url, missing: before };
  }).filter((c) => c.runs >= fewest);
}
// A step that holds a job back while others have no machine (tools/yield-to-default-branch) is a wait for a machine too.
const yielded = (job) => (job.steps ?? []).filter((s) => /^(?:Yield to the (?:default branch|merge queue)|Wait while default-branch jobs have no runner)$/.test(s.name ?? ""))
  .reduce((sum, s) => sum + Math.max(0, (time(s.completed_at) - time(s.started_at)) / 1000 || 0), 0);
export const isSlow = (c) => often(c.over, c.runs) && (!c.queue || c.steady);
// One slow run keeps a job listed. A wait can be a bad hour at GitHub, so what slow-queue.mjs reads leaves the list as it came on it.
const stays = (c) => (c.queue ? isSlow(c) : c.over > 0);

const mins = (seconds) => `${(seconds / 60).toFixed(1)} min`;
export const markerFor = (path) => `<!-- slow-checks:${path} -->`;
export const titleFor = (path) => `Checks over ten minutes (${path})`;
const END = "<!-- slow-checks:end -->";
const LINE = /^- (`[^`\n]+` (?:in the merge queue(?:, waits included|, posted by a job)?|on pull requests(?: \(target\))?)):.*$/gm;
const line = (c, now) => `- ${c.label}: usually ${mins(c.usual)}. ${c.over} of its newest ${c.runs} passed runs took ten minutes or more, the slowest ${mins(c.slowest)} ([one of them](${c.url}), read ${new Date(now).toISOString().slice(0, 10)}).`;

const SINCE = /<!-- slow-checks:since:(\S+) -->/;
const section = (path, lines, since) => [
  markerFor(path),
  ...(since ? [`<!-- slow-checks:since:${since} -->`] : []),
  `These checks ran on pull requests or in the merge queue, and took ten minutes or more in some or all of their newest runs when last read. [The rule](https://github.com/ourostack/.github/blob/main/agents/eng-system.md) is single-digit minutes. Only passed runs of the last ${DAYS} days count, the newest one from each branch. The time is the job's own, without its wait for a machine. Where it says "waits included", it's from when the merge queue asked for the build until the check passed: its jobs wait more than once, or add up. "Posted by a job" means another run tests the build and reports the time. Those two kinds are read from the newest builds that merged, and a build where a single job or a single wait took the ten minutes doesn't count. Merges wait for them. This report can't tell whether they wait for the others. Each scan writes this part again, so write above or below it.`,
  "",
  ...lines,
  "",
  "**Done when** every run of each stays under ten minutes, and every test that decides about a merge still runs before it. Look at why it's slow before splitting it: the slowest tests, fixed waits, and anything built more than once.",
  "",
  `A check leaves this list once all of its newest runs (${FEWEST} to ${NEWEST}) are under ten minutes, and the issue closes when none is left. One with "waits included" or "posted by a job" leaves once no more than one in ten of its builds is slow, or, with waits, once fewer than three days have a slow one. One with fewer runs than that, or that was renamed or removed, stays as last read: close this by hand when that's all that's left and its tests still run before the merge. It opens again only if runs created after that are slow. Closed as not planned, the checks it names aren't reported again for this workflow file.`,
  END,
].join("\n");

const put = (body, path, text) => {
  const from = body.lastIndexOf(markerFor(path));
  const to = from < 0 ? -1 : body.indexOf(END, from);
  return to < 0 ? `${body.trimEnd()}${body.trim() ? "\n\n" : ""}${text}\n` : `${body.slice(0, from)}${text}${body.slice(to + END.length)}`;
};

const pathOf = (issue) => (issue.pull_request ? undefined : /<!-- slow-checks:(\.github\/workflows\/[\w.-]+) -->/.exec(issue.body ?? "")?.[1]);
const linesIn = (issue) => new Map([...(issue?.body ?? "").matchAll(LINE)].map(([text, label]) => [label, text]));

/**
 * Our issues there, open and closed: only what the reporter app opened, so a person who pastes a report into an issue of their own
 * keeps it. A list and not a search, which can lag or answer in part.
 */
async function ourIssues(repo, get, reporter) {
  const found = [];
  for (let page = 1; ; page++) {
    const issues = await get(`/repos/${repo}/issues?state=all&creator=${encodeURIComponent(reporter)}&per_page=100&page=${page}`);
    if (!Array.isArray(issues)) throw new Error(`Issue list for ${repo} is incomplete`);
    found.push(...issues.filter(pathOf));
    if (issues.length < 100) return found;
  }
}

const ADDED = "Checks over ten minutes, added here because this issue was already open about them";
const comment = (path, lines) => [
  markerFor(path),
  `**${ADDED}.** One in \`${path}\` counts when it took ten minutes or more in more than one in ten of its newest passed runs, without its wait for a machine unless it says so.`,
  "",
  ...lines,
  "",
  "Once this issue is closed as completed, a check that's still slow in later runs gets an issue of its own.",
].join("\n");

const TIMED = /\b(?:minutes|hours?)\b/i;
const CHECKED = /\b(?:tests?|checks?|jobs?|builds?|suite|CI)\b/i;
const TRUSTED = ["OWNER", "MEMBER", "COLLABORATOR", "CONTRIBUTOR"]; // a member whose membership is private shows as a contributor
/**
 * Whether `text` names the check, with or without what's in its brackets, or its workflow. One word could be about anything, and brackets
 * often hold a kind of machine.
 */
function names(text, { label, path }) {
  const name = /^`([^`]+)`/.exec(label)[1];
  return [name, name.replace(/ ?\([^)]*\)/g, "")].some((part) => /[a-z]{2}[^a-z]+[a-z]{2}/i.test(part) && literal(part).test(text))
    || /[a-z]-\w/.test(path) && literal(/([^/]+)\.ya?ml$/.exec(path)[1]).test(text);
}

/**
 * What people and agents here opened about slow checks: open issues whose title gives a time and is about tests, checks or builds, and
 * any issue, open or closed, where we added a report. `said` is everything a trusted person said there and `ours` our comments. Answers
 * null when GitHub's search doesn't.
 */
async function othersIssues(repo, { get, search, reporter }) {
  const found = new Map();
  for (const words of ["is:open in:title minutes OR hours OR hour", `in:comments "${ADDED}"`]) {
    const answer = await search(`/search/issues?q=${encodeURIComponent(`repo:${repo} is:issue ${words}`)}&sort=updated&per_page=100`);
    if (!Array.isArray(answer?.items) || answer.incomplete_results) return null;
    for (const issue of answer.items) if (issue.user?.login !== reporter && TRUSTED.includes(issue.author_association)) found.set(issue.number, issue);
  }
  const about = [];
  for (const issue of found.values()) {
    const titled = issue.state === "open" && TIMED.test(issue.title) && CHECKED.test(issue.title);
    const comments = [];
    for (let page = 1; issue.comments > (page - 1) * 100; page++) comments.push(...await get(`/repos/${repo}/issues/${issue.number}/comments?per_page=100&page=${page}`));
    const ours = comments.filter((c) => c.user?.login === reporter && c.body?.includes("<!-- slow-checks:"));
    const said = [issue.title, issue.body, ...comments.filter((c) => TRUSTED.includes(c.author_association)).map((c) => c.body)].join("\n");
    if (titled || ours.length) about.push({ ...issue, ours, said: titled ? said : "" });
  }
  return about;
}

/** The checks a merge into main waits for, from both ways a repository can set them. */
async function requiredChecks(repo, get) {
  const rules = await get(`/repos/${repo}/rules/branches/main?per_page=100`);
  const branch = await get(`/repos/${repo}/branches/main`).catch((error) => {
    if (/^404 /.test(error.message)) return {};
    throw error;
  });
  return new Set([...rules.flatMap((rule) => rule.parameters?.required_status_checks ?? []).map((check) => check.context), ...branch.protection?.required_status_checks?.contexts ?? []]);
}

/** Puts `labels` on an issue, each only once: whoever took one off meant it. */
async function setLabels(repo, issue, labels, { get, send }) {
  let missing = labels.filter((name) => !issue.labels?.some((label) => label.name === name));
  for (let page = 1; missing.length; page++) {
    const events = await get(`/repos/${repo}/issues/${issue.number}/events?per_page=100&page=${page}`);
    missing = missing.filter((name) => !events.some((event) => event.event === "labeled" && event.label?.name === name));
    if (events.length < 100) break;
  }
  if (missing.length) await send("POST", `/repos/${repo}/issues/${issue.number}/labels`, { labels: missing });
}

/** One issue for each workflow of `repo` with slow checks, or a comment where somebody has one about them. Answers what it wrote or left as it was. */
export async function reportSlowChecks(repo, { get, send, search, reporter = REPORTER, now = Date.now() }) {
  const issues = await ourIssues(repo, get, reporter);
  const open = issues.filter((i) => i.state === "open");
  const named = new Map();
  for (const issue of open) named.set(pathOf(issue), new Set([...named.get(pathOf(issue)) ?? [], ...linesIn(issue).keys()]));
  const read = await newestRuns(repo, now, get, named);
  let required;
  const queue = await queueChecks(repo, now, get, { required: async () => (required ??= await requiredChecks(repo, get)), jobsOf: (run) => allJobs(repo, run, get), listed: (name, kind) => [...named.values()].some((its) => its.has(queueLabel(name, kind))) }).catch((error) => {
    if (stopped(error)) throw error;
    return { checks: [], builds: [], lost: [], error }; // the jobs are still reported, and what an issue says about the queue stays
  });
  const measured = (since) => [...measure(read, since), ...measureQueue(queue, since, FEWEST, queueLabel)];
  const all = measured(0);
  const said = queue.lost.map((name) => `nothing for \`${plain(name)}\`, slow in the merge queue, because no workflow is known to post it`);
  let others;
  // Reading the runs takes minutes, so what's there now is read again: what somebody wrote meanwhile stays.
  const change = async (issue, text, how, data = {}) => {
    const at = `/repos/${repo}/issues/${issue.number}`;
    const fresh = await get(at);
    if (fresh.state !== issue.state) return;
    await send("PATCH", at, { ...data, ...(text ? { body: put(fresh.body ?? "", pathOf(issue), text) } : {}) });
    said.push(`${issue.html_url} (${how})`);
  };
  const onMain = async (path) => {
    try { await get(`/repos/${repo}/contents/${path}`); return true; }
    catch (error) { if (/^404 /.test(error.message)) return false; throw error; }
  };
  for (const path of new Set([...open.map(pathOf), ...all.filter(isSlow).map((c) => c.path)])) {
    const mine = open.filter((i) => pathOf(i) === path).sort((a, b) => a.number - b.number);
    if (!mine.length && !(await onMain(path))) continue; // only a pull request has it, or it was deleted
    const from = (at) => (at ? measured(at) : all).filter((c) => c.path === path);
    const slow = from(0).filter(isSlow);
    if (slow.some((c) => !named.get(path)?.has(c.label)) && others === undefined) others = await othersIssues(repo, { get, search, reporter });
    if (others === null) said.push(`nothing new for ${path}, because GitHub's search didn't answer`);
    // Our reports in other people's issues, and who closed which.
    const added = (others ?? []).flatMap((i) => i.ours.filter((c) => c.body.includes(markerFor(path))).map((c) => ({ issue: i, state: i.state, state_reason: i.state_reason, closed_at: i.closed_at, body: c.body })));
    const closed = [...issues.filter((i) => pathOf(i) === path), ...added].filter((i) => i.state === "closed");
    // What somebody closed as not planned or a duplicate stays that way. A check it didn't name can still be reported.
    const taken = new Set([...closed.filter((i) => i.state_reason !== "completed"), ...added.filter((a) => a.state === "open")].flatMap((i) => [...linesIn(i).keys()]));
    const done = closed.filter((i) => i.state_reason === "completed").sort((a, b) => time(b.closed_at) - time(a.closed_at));
    const before = done.find((i) => i.number);
    // Whoever fixed it closed it, and most runs are still from before that. Only later ones say it's slow again, also once it's open.
    const later = from(Math.max(time(done[0]?.closed_at) || 0, time(SINCE.exec(mine[0]?.body)?.[1]) || 0));
    const fresh = later.filter((c) => others !== null && isSlow(c) && c.missing < FEWEST && !taken.has(c.label));
    const news = fresh.filter((c) => !named.get(path)?.has(c.label));
    // `bug` is handed out early and `priority` before it (work.md in ourostack/desk), so `priority` is only for a workflow with a check a merge
    // waits for. Never `asked-for`, which says that a person asked, and never `priority` on somebody else's issue, where it would move
    // the fix to the front of the merge queue. A required check often only sums up the slow ones. One that's slow now and then gets neither.
    const urgent = new Set(later.filter((c) => c.usual >= LIMIT && c.missing < FEWEST).map((c) => c.label));
    if (urgent.size) required ??= await requiredChecks(repo, get);
    const waited = urgent.size > 0 && (later.some((c) => c.queue && urgent.has(c.label)) || required.has(/([^/]+)\.ya?ml$/.exec(path)?.[1]) // a job in rust-v2.yml posts `rust-v2`
      || read.some(({ run, jobs }) => run.path === path && jobs.some((job) => required.has(job.name))));
    const labelsFor = (names, own = true) => ([...names].some((name) => urgent.has(name)) ? ["bug", ...(waited && own ? ["priority"] : [])] : []);
    const count = (i) => (added.some((a) => a.issue === i) ? Infinity : news.filter((c) => names(i.said, c)).length);
    const held = (i) => i.labels?.some((l) => /^(?:waiting|blocked)$/.test(l.name)); // nobody is given those, so it would sit there
    const theirs = (others ?? []).filter((i) => i.state === "open" && !held(i) && count(i)).sort((a, b) => count(b) - count(a) || b.number - a.number)[0];
    if (theirs && news.length) {
      await send("POST", `/repos/${repo}/issues/${theirs.number}/comments`, { body: comment(path, news.sort((a, b) => b.usual - a.usual).map((c) => line(c, now))) });
      await setLabels(repo, theirs, labelsFor(news.map((c) => c.label), false), { get, send });
      said.push(`${theirs.html_url} (added there)`);
      for (const c of news) taken.add(c.label);
    }
    for (const a of added) if (a.state === "open" && !(a.issue === theirs && news.length)) await setLabels(repo, a.issue, labelsFor(linesIn(a).keys(), false), { get, send });
    // One issue, unless somebody opened a closed one again beside it. Then each keeps its own checks, and new ones go to the first.
    for (const issue of mine.length ? mine : [undefined]) {
      const since = issue ? SINCE.exec(issue.body)?.[1] : done[0]?.closed_at;
      const here = from(time(since) || 0);
      const its = linesIn(issue);
      const isNew = (c) => issue === mine[0] && !taken.has(c.label) && !named.get(path)?.has(c.label);
      const lines = [...here.filter((c) => its.has(c.label) && stays(c)), ...fresh.filter(isNew)].sort((a, b) => b.usual - a.usual).map((c) => line(c, now));
      for (const [label, text] of its) if (!here.some((c) => c.label === label && (stays(c) || !c.missing))) lines.push(text); // too few runs to tell, or the newest don't have it
      if (issue && !lines.length && its.size) await change(issue, undefined, "closed", { state: "closed", state_reason: "completed" });
      if (!lines.length) continue;
      const text = section(path, lines, since);
      const labels = labelsFor(linesIn({ body: text }).keys());
      if (issue) {
        await change(issue, text, "updated");
        await setLabels(repo, issue, labels, { get, send });
      } else if (before) await change(before, text, "opened again", { state: "open" });
      else said.push(`${(await send("POST", `/repos/${repo}/issues`, { title: titleFor(path), body: `${text}\n`, ...(labels.length ? { labels } : {}) })).html_url} (new)`);
    }
  }
  if (queue.error) throw new Error(`only its merge queue's builds: ${queue.error.message}. The rest: ${said.join(", ") || "none to report"}`);
  return said;
}

/**
 * Every repository in turn. A failure in one, or in listing them, leaves the rest of the scan alone. Answers `left`, the ones it didn't get
 * to the end of, for the next scan, and `failed`, those of them where something went wrong.
 */
export async function reportAll(list, { get, send, search, reporter, now = Date.now(), log = console.log }) {
  const failed = [];
  let repos;
  try { repos = await list(); } catch (error) {
    log(`checks over ten minutes: no repositories to look at (${error.message})`);
    return { left: null, failed };
  }
  for (const [at, repo] of repos.entries()) {
    try {
      const before = get.calls?.total ?? 0;
      const said = await reportSlowChecks(repo, { get, send, search, reporter, now });
      log(`${repo}: checks over ten minutes: ${said.join(", ") || "none to report"} (${(get.calls?.total ?? 0) - before} reads)`);
    } catch (error) {
      if (stopped(error)) {
        if (!at && /read cap/.test(error.message)) failed.push(repo); // it had the scan's reads to itself, so the next one won't do either
        log(`PARTIAL: ${error.message}; checks over ten minutes weren't looked at from ${repo} on`);
        return { left: [...failed.filter((name) => name !== repo), ...repos.slice(at + 1), repo], failed }; // last, so one too big for a scan doesn't block the rest
      }
      failed.push(repo);
      log(`${repo}: checks over ten minutes not looked at (${error.message})`);
    }
  }
  return { left: failed, failed };
}

// `node tools/red-main/slow-checks.mjs owner/repository` says what a scan would write there, and writes nothing.
if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const get = makeGet();
  const send = async (method, path, data) => (console.log(`${method} ${path}\n${JSON.stringify({ ...data, body: undefined })}\n${data.body ?? ""}`), { html_url: "not sent" });
  // Not through `get`: a search has a small allowance of its own, which would look like the shared one running out.
  const search = async (path) => {
    const response = await fetch(`https://api.github.com${path}`, { headers: { authorization: `Bearer ${process.env.GH_TOKEN}`, accept: "application/vnd.github+json" } });
    return response.ok ? response.json() : null;
  };
  if ((await reportAll(() => process.argv.slice(2), { get, send, search })).left.length) process.exitCode = 1;
}
