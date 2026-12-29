#!/usr/bin/env node
// Names every workflow in our public repositories whose runs all end in `startup_failure` (#1071). GitHub starts no job in such
// a run, so no check goes red, no step can report it, and red-main counts it as GitHub's own fault. That is right for one run
// and wrong for every run: since 2 December 2026 GitHub blocks `pull_request_target` in public repositories, and one of ours
// never ran again after 1 December and nobody was told until the 29th.
//
// Each event a workflow runs for is judged alone, because a workflow can pass for `pull_request` while GitHub blocks its every
// `pull_request_target` run. One is listed when its newest runs are all startup failures, and one of these holds:
// - it runs for `pull_request_target`, which GitHub's own policy refuses, and hasn't started since that began;
// - there are three or more, over six hours or more;
// - it has never had any other kind of run. GitHub failing to start anything for a few minutes looks the same (17 workflows on
//   7 December), so it isn't listed when it starts for another event, or when another workflow failed to start at the same time
//   and then started with its file unchanged.
// A run of a branch's own edited copy says nothing about the workflow, so it isn't counted, whether it started or not.
// It leaves the list when a run starts, or when its file on the default branch is changed, removed or turned off, never because
// time passed. A change that didn't fix it brings it back at the next run.
// It can't see private repositories.
//
//   node tools/red-main/never-starts.mjs                 # print them
//   node tools/red-main/never-starts.mjs --update-issue  # keep one open issue in $GITHUB_REPOSITORY, closed when all start
import { pathToFileURL } from "node:url";
import { ORGS, call, updateIssue } from "./watched.mjs";

const MARKER = "<!-- never-starts -->";
const IN_A_ROW = 3;
const HOUR = 3600_000;
const SPREAD_MS = 6 * HOUR; // longer than GitHub has failed to start our runs
const SAME_TIME_MS = HOUR / 2;
const PAGE = 100;
const BLOCKED = "pull_request_target";
const BLOCKED_SINCE = Date.parse("2026-12-02T00:00:00Z"); // a repository can still allow it, so a later start means it may run

// These run the file as the branch has it, so a branch can break its own copy. Every other event runs the default branch's.
// The pull request ones run it as merged into its base.
const MERGED = new Set(["pull_request", "pull_request_review", "pull_request_review_comment"]);
const OWN_COPY = new Set([...MERGED, "push", "merge_group", "workflow_dispatch", "create"]);
const SCRATCH = /^(probe|diag|jank-hunt)\//;
const SAYS_NOTHING = new Set(["action_required", "stale"]); // held for approval, or given up on: neither started nor refused

const ms = Date.parse;
const counts = (r, event) => !SAYS_NOTHING.has(r.conclusion) && !(OWN_COPY.has(event) && SCRATCH.test(r.head_branch ?? ""));
const didStart = (r) => r.conclusion !== "startup_failure" && !SAYS_NOTHING.has(r.conclusion);

/** The newest runs in a row that never started, and whether there are enough to be sure; null when they show nothing. */
export function streak(runs, event, now = Date.now()) {
  const said = runs.filter((r) => counts(r, event));
  const started = said.findIndex(didStart);
  const failed = started < 0 ? said : said.slice(0, started);
  if (!failed.length || now - ms(failed.at(-1).created_at) < HOUR) return null;
  const sure = failed.length >= IN_A_ROW && ms(failed[0].created_at) - ms(failed.at(-1).created_at) >= SPREAD_MS;
  const refused = event === BLOCKED && started >= 0 && ms(said[started].created_at) < BLOCKED_SINCE;
  return sure || started < 0 || refused ? { failed, sure, only: said.length === 1 } : null;
}

async function publicRepos(get, orgs) {
  const all = [];
  for (const org of orgs) {
    for (let page = 1; ; page++) {
      const repos = await get(`/orgs/${org}/repos?type=public&per_page=${PAGE}&page=${page}`);
      all.push(...repos.filter((r) => !r.archived && !r.fork));
      if (repos.length < PAGE) break;
    }
  }
  return all;
}

async function activeWorkflows(get, repo) {
  const all = new Map();
  for (let page = 1; ; page++) {
    const { workflows } = await get(`/repos/${repo}/actions/workflows?per_page=${PAGE}&page=${page}`);
    // GitHub writes the workflows under dynamic/ itself: there is no file to fix.
    for (const w of workflows) if (w.state === "active" && !w.path.startsWith("dynamic/")) all.set(w.id, w.path);
    if (workflows.length < PAGE) return all;
  }
}

/** Each workflow and event that ever failed to start, with those failures and its newest runs. */
async function suspects(get, repo) {
  const failures = [];
  for (let page = 1; page <= 10; page++) { // GitHub lists 1000 runs at most, newest first
    const { workflow_runs: runs } = await get(`/repos/${repo}/actions/runs?status=startup_failure&per_page=${PAGE}&page=${page}`);
    for (const r of runs) if (r.conclusion !== "startup_failure") throw new Error(`${repo}: asked for startup failures and got a run that ended ${r.conclusion}`);
    failures.push(...runs);
    if (runs.length < PAGE) break;
  }
  if (!failures.length) return [];
  const active = await activeWorkflows(get, repo);
  const found = new Map();
  for (const run of failures.filter((r) => active.has(r.workflow_id))) {
    const { workflow_id: id, event } = run;
    const key = `${id} ${event}`;
    if (!found.has(key)) found.set(key, { id, event, path: active.get(id), failures: [] });
    found.get(key).failures.push(run);
  }
  for (const s of found.values()) s.runs = (await get(`/repos/${repo}/actions/workflows/${s.id}/runs?event=${s.event}&status=completed&per_page=${PAGE}`)).workflow_runs;
  return [...found.values()];
}

export async function neverStarts(get, now = Date.now(), orgs = ORGS) {
  const missing = (e) => { if (/HTTP 404/.test(e.message)) return null; throw e; };
  const kept = new Map();
  const once = (path) => { if (!kept.has(path)) kept.set(path, get(path).catch(missing)); return kept.get(path); };
  /** A workflow as a commit has it, with the workflows in the same repository it calls: the same text when they're the same. */
  const copy = async (repo, path, ref, seen = new Set()) => {
    if (seen.has(path)) return "";
    seen.add(path);
    const file = await once(`/repos/${repo}/contents/${path}?ref=${encodeURIComponent(ref)}`);
    if (!file) return `no ${path}`;
    let all = `${path} ${file.sha}`;
    const text = Buffer.from(file.content ?? "", "base64").toString("utf8");
    for (const [, called] of text.matchAll(/^\s*uses:\s*["']?\.\/(\.github\/workflows\/[\w.-]+)/gm)) all += `\n${await copy(repo, called, ref, seen)}`;
    return all;
  };
  /** Whether a run used the default branch's copy of its workflow, not one its branch edited. */
  const ranOurs = async (r, { repo, branch, event, path }) => {
    if (!OWN_COPY.has(event) || (!MERGED.has(event) && r.head_branch === branch && r.head_repository?.full_name === repo)) return true;
    const its = await copy(repo, path, r.head_sha);
    if (its === (await copy(repo, path, branch))) return true;
    // A branch behind the default one still runs the default branch's file, unless it changed the file since they parted.
    return MERGED.has(event) && unedited(r, { repo, branch, path });
  };
  /** Whether a run's branch left the workflow as it was when it parted from the default branch, however old that is. */
  const unedited = async (r, { repo, branch, path }) => {
    const parted = await once(`/repos/${repo}/compare/${encodeURIComponent(branch)}...${r.head_sha}?per_page=1`);
    return Boolean(parted) && (await copy(repo, path, r.head_sha)) === (await copy(repo, path, parted.merge_base_commit.sha));
  };

  const all = [];
  for (const { full_name: repo, default_branch: branch } of await publicRepos(get, orgs)) {
    for (const s of await suspects(get, repo)) all.push({ ...s, repo, branch });
  }
  /** Whether another workflow failed to start at the same time and then started with its file unchanged: GitHub was at fault. */
  const githubsFault = async (at) => {
    for (const s of all.filter((x) => x.event !== BLOCKED && !MERGED.has(x.event))) { // those don't say which file they ran
      for (const r of s.failures.filter((x) => Math.abs(ms(x.created_at) - at) <= SAME_TIME_MS)) {
        const day = [r.created_at, new Date(ms(r.created_at) + 24 * HOUR).toISOString().replace(/\.\d+Z$/, "Z")].join("..");
        const { workflow_runs: next } = await get(`/repos/${s.repo}/actions/workflows/${s.id}/runs?event=${s.event}&status=completed&created=${encodeURIComponent(day)}&per_page=${PAGE}`);
        const start = next.filter((x) => didStart(x) && ms(x.created_at) > ms(r.created_at)).at(-1);
        if (start && (await copy(s.repo, s.path, r.head_sha)) === (await copy(s.repo, s.path, start.head_sha))) return true;
      }
    }
    return false;
  };

  const found = [];
  for (const s of all) {
    const { repo, branch, id, event, path } = s;
    if (!(await once(`/repos/${repo}/contents/${path}?ref=${encodeURIComponent(branch)}`))) continue;
    const runs = [];
    for (const r of s.runs) {
      if (!counts(r, event) || !(await ranOurs(r, s))) continue;
      runs.push(r);
      if (didStart(r)) break; // older runs change nothing
    }
    const bad = streak(runs, event, now);
    if (!bad) continue;
    const { failed } = bad;
    const [changed] = await get(`/repos/${repo}/commits?path=${encodeURIComponent(path)}&sha=${encodeURIComponent(branch)}&per_page=1`);
    if (changed && ms(changed.commit.committer.date) > ms(failed[0].created_at)) continue;
    if (!bad.sure && event !== BLOCKED) {
      const { workflow_runs: any } = await get(`/repos/${repo}/actions/workflows/${id}/runs?status=completed&per_page=${PAGE}`);
      let startedOnce = false;
      for (const r of any.filter(didStart)) if ((startedOnce = (await ranOurs(r, { ...s, event: r.event })) || (await unedited(r, s)))) break;
      if (startedOnce) continue;
      const explained = [];
      for (const r of failed) explained.push(await githubsFault(ms(r.created_at)));
      if (explained.every(Boolean)) continue;
    }
    found.push({ repo, branch, path, event, count: failed.length, only: bad.only, more: s.runs.length === PAGE && failed.length === runs.length, since: failed.at(-1).created_at, url: failed[0].html_url });
  }
  return found.sort((a, b) => `${a.repo} ${a.path} ${a.event}`.localeCompare(`${b.repo} ${b.path} ${b.event}`));
}

const minute = (iso) => iso.slice(0, 16).replace("T", " ") + "Z";
const howMany = (f) => (f.count === 1 ? `its ${f.only ? "only" : "newest"} run, at ${minute(f.since)}, never started` : `its last ${f.count}${f.more ? " or more" : ""} runs never started, since ${minute(f.since)}`);

export const body = (found) => [
  "GitHub refuses to start these workflows, so they do nothing, and no check goes red to say so:",
  "",
  ...found.map((f) => `- [ ] [${f.repo}, ${f.path}](https://github.com/${f.repo}/blob/${f.branch}/${f.path}) for \`${f.event}\`: ${howMany(f)} ([newest](${f.url}))`),
  "",
  "**To fix one,** look in its repository for an open issue or pull request about it first. Then open the newest run: its page says why GitHub refused it.",
  ...(found.some((f) => f.event === "pull_request_target")
    ? ["", "**For `pull_request_target`,** GitHub has blocked it in public repositories since 2 December 2026. Use another event: [what to use instead](https://github.com/ourostack/.github/blob/main/agents/eng-system.md#adding-or-changing-a-workflow)."]
    : []),
  "",
  "This issue is rewritten each day. A workflow leaves the list when it starts again, or when its file is changed, removed or turned off. The issue closes itself when the list is empty.",
  "",
  MARKER,
].join("\n");

export const ISSUE = { title: "GitHub never starts these workflows", marker: MARKER, none: "every workflow starts", body };

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const api = { get: (path) => call("GET", path), send: call };
  const found = await neverStarts(api.get);
  console.log(found.map((f) => `${f.repo} ${f.path} (${f.event}): ${howMany(f)} ${f.url}`).join("\n") || ISSUE.none);
  if (process.argv.includes("--update-issue")) console.log(await updateIssue(found, process.env.GITHUB_REPOSITORY, api, ISSUE));
}
