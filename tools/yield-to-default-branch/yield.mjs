#!/usr/bin/env node
// Pull-request fan-out yields to the default branch: waits while a default-branch run (push to the default branch,
// merge_group, release) in a busy repository has a job queued without a runner. It may delay, never skip or fail:
// any API error, 403 or 429 proceeds at once, and the cap proceeds too, except that a merge-group job queued over 10
// minutes extends the wait up to a hard cap, for a caller that sets one (YIELD_HARD_CAP_MINUTES, below its job's own
// timeout: GitHub cancels a job past that, and everything behind it, .github#513).
// With YIELD_TO=releases it waits only for a release (RELEASES) with a job queued without a runner (.github#740).
// Usage: GH_TOKEN=... GITHUB_REPOSITORY=owner/name [YIELD_REPOS="a,b"] [YIELD_CAP_MINUTES=20] [YIELD_RUNNER=ubuntu-latest] node yield.mjs
import { execFileSync } from "node:child_process";
import { appendFileSync } from "node:fs";

export const DEFAULT_REPOS = ["ouroboros", "ouro-ui", "desk", ".github", "ouroboros-website"];
// The workflows whose Mac jobs put a build in front of people. Public repositories only: another repository's
// GITHUB_TOKEN can't read a private one. One API call each, so a look costs about ten.
export const RELEASES = [
  "anyhoo/testflight.yml",
  "hackamore/release.yml",
  "housesitter/testflight.yml",
  "ouro-md/app-store-upload.yml",
  "ouro-md/release.yml",
  "ouro-ui-core/release.yml",
  "ouroboros/rust-v2-release.yml",
  "poopalz/testflight.yml",
];
// A release workflow that a pull request or a rehearsal started releases nothing.
const isRelease = (r) => !["pull_request", "merge_group"].includes(r.event) && !/^(probe|diag|rehearse)\//.test(r.head_branch ?? "");
const MIN_QUEUED_AGE_MS = 30_000;
const MAX_JOB_PAGES = 20;
const STARVED_MS = 10 * 60_000;

// Runner pools are separate (macOS and Windows have their own caps), so a job only waits on its own family. xcode-27 is
// one of the Macs too; GitHub doesn't say whether it shares the macos-* cap, so we count it as shared.
export function runnerFamily(label) {
  const l = String(label).toLowerCase();
  if (l.startsWith("ubuntu") || l.includes("linux")) return "linux";
  if (l.startsWith("macos") || l.startsWith("xcode")) return "macos";
  if (l.startsWith("windows")) return "windows";
  return l;
}

export function repoList(own, owner, names) {
  const full = names.map((n) => (n.includes("/") ? n : `${owner}/${n}`));
  return [...new Set([own, ...full])];
}

function firstWaiting(call, repo, r, { family, now }) {
  for (let page = 1; page <= MAX_JOB_PAGES; page++) {
    const body = call(`repos/${repo}/actions/runs/${r.id}/jobs?filter=latest&per_page=100&page=${page}`);
    const got = body.jobs ?? [];
    for (const j of got) {
      const sharesPool = !j.labels?.length || j.labels.some((l) => runnerFamily(l) === family);
      if (j.status === "queued" && sharesPool && now - Date.parse(j.created_at) >= MIN_QUEUED_AGE_MS) {
        return { repo, run: r.id, job: j.name, event: r.event, since: j.created_at };
      }
    }
    if (got.length < 100 || (body.total_count !== undefined && page * 100 >= body.total_count)) return null;
  }
  return null;
}

// Returns the jobs that make a pull request wait, [] when it may go. Throws on any API failure; the caller treats
// a throw as "go".
export function waitingOn({ repos, call, now = Date.now(), runner = "ubuntu-latest" }) {
  const family = runnerFamily(runner);
  const found = [];
  for (const repo of repos) {
    const def = call(`repos/${repo}`).default_branch;
    // One read per event, merge groups first, so a burst of pull_request runs cannot push a merge group off the first
    // page and a merge group that already says wait spares the other listings. One waiting job is enough to hold.
    for (const event of ["merge_group", "release", "push"]) {
      const filter = event === "push" ? `event=push&branch=${encodeURIComponent(def)}` : `event=${event}`;
      for (const status of ["queued", "in_progress"]) {
        for (const r of call(`repos/${repo}/actions/runs?status=${status}&${filter}&per_page=100`).workflow_runs ?? []) {
          const hit = firstWaiting(call, repo, r, { family, now });
          if (hit) return [hit];
        }
      }
    }
  }
  return found;
}

// The same for releases, whatever started them: a TestFlight run usually starts from another run (workflow_run).
// `first` is the workflow that waited at the last look, read first so that a look during a wait costs two calls.
export function releaseWaiting({ releases, owner, call, now = Date.now(), runner = "macos-26", first }) {
  const family = runnerFamily(runner);
  for (const release of [...releases].sort((a, b) => (b === first) - (a === first))) {
    const at = release.lastIndexOf("/");
    const repo = `${owner}/${release.slice(0, at)}`;
    let runs;
    try {
      runs = call(`repos/${repo}/actions/workflows/${release.slice(at + 1)}/runs?per_page=20`).workflow_runs ?? [];
    } catch (err) {
      if (!/HTTP 404/.test(err.message)) throw err;
      continue; // renamed, or private: the others still count
    }
    for (const r of runs) {
      const hit = r.status !== "completed" && isRelease(r) && firstWaiting(call, repo, r, { family, now });
      if (hit) return [{ ...hit, release }];
    }
  }
  return [];
}

export async function run({
  repo,
  repos = DEFAULT_REPOS,
  releases,
  runner = "ubuntu-latest",
  capMs = 20 * 60_000,
  hardCapMs = capMs,
  pollMs = 60_000,
  slowPollMs = 120_000,
  rate = () => "",
  call,
  sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
  clock = Date.now,
  log = console.log,
}) {
  const owner = repo.split("/")[0];
  const list = repoList(repo, owner, repos);
  const what = releases ? "release" : "default-branch";
  let first;
  const start = clock();
  let polls = 0;
  for (;;) {
    let found;
    try {
      found = releases ? releaseWaiting({ releases, owner, call, now: clock(), runner, first }) : waitingOn({ repos: list, call, now: clock(), runner });
      first = found[0]?.release;
    } catch (err) {
      log(`Go: the API said "${String(err.message).split("\n")[0]}", so nothing waits.`);
      return { outcome: "api-error", waitedMs: clock() - start, polls };
    }
    const waited = clock() - start;
    const remaining = rate();
    const next = waited >= capMs ? slowPollMs : pollMs;
    if (found.length === 0) {
      log(polls === 0 ? `Go: no ${what} job is waiting for a runner.` : `Go: the last ${what} job waiting got its runner after ${Math.round(waited / 1000)}s.`);
      return { outcome: "clear", waitedMs: waited, polls };
    }
    const top = found.slice(0, 5).map((f) => `${f.repo} run ${f.run} "${f.job}" (${f.event}, queued since ${f.since})`);
    log(`Waiting ${Math.round(waited / 1000)}s: a ${what} job has no runner yet: ${top.join("; ")}${remaining ? ` (API calls left: ${remaining})` : ""}`);
    // Past the cap, a merge-group job that has waited over 10 minutes for a runner still holds the pull request back,
    // because releasing a whole fan-out into a starved queue is what makes the merge queue time out.
    const starved = found.some((f) => f.event === "merge_group" && clock() - Date.parse(f.since) >= STARVED_MS);
    if (waited + next > capMs && !(starved && waited + next <= hardCapMs)) {
      if (waited + next > hardCapMs) log(`Go: the ${Math.round(hardCapMs / 60000)} minute hard cap is reached, so the pull request proceeds.`);
      else log(`Go: the ${Math.round(capMs / 60000)} minute cap is reached and no merge-group job is starved, so the pull request proceeds.`);
      return { outcome: "cap", waitedMs: waited, polls };
    }
    polls++;
    await sleep(next);
  }
}

// The API calls left, for the log: GitHub keeps two counts for one token and which one it enforces is not known, so the lower
// of the one /rate_limit shows and the one the last answer carried.
export function rateLeft(last, exec = execFileSync) {
  const counts = [last];
  try {
    counts.push(JSON.parse(exec("gh", ["api", "rate_limit"], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] })).resources.core.remaining);
  } catch {
    // Unread: the last answer's count stands.
  }
  const known = counts.filter(Number.isFinite);
  return known.length ? Math.min(...known) : "";
}

let lastLeft;
function gh(path) {
  try {
    const out = execFileSync("gh", ["api", "-i", path], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"] });
    const at = out.search(/\r?\n\r?\n/);
    lastLeft = Number.parseInt(/^x-ratelimit-remaining:\s*(\d+)/im.exec(out.slice(0, at))?.[1], 10);
    return JSON.parse(out.slice(at));
  } catch (err) {
    throw new Error(String(err.stderr ?? err.message).trim() || "gh api failed");
  }
}

if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href) {
  const repo = process.env.GITHUB_REPOSITORY;
  if (!repo) throw new Error("GITHUB_REPOSITORY is not set");
  const repos = (process.env.YIELD_REPOS || "").split(",").map((s) => s.trim()).filter(Boolean);
  const lines = [];
  const log = (m) => (console.log(m), lines.push(m));
  const result = await run({
    repo,
    repos: repos.length ? repos : DEFAULT_REPOS,
    releases: process.env.YIELD_TO === "releases" ? RELEASES : undefined,
    runner: process.env.YIELD_RUNNER || "ubuntu-latest",
    capMs: Number(process.env.YIELD_CAP_MINUTES || 20) * 60_000,
    hardCapMs: Number(process.env.YIELD_HARD_CAP_MINUTES || process.env.YIELD_CAP_MINUTES || 20) * 60_000,
    call: gh,
    rate: () => rateLeft(lastLeft),
    log,
  });
  if (process.env.GITHUB_STEP_SUMMARY) {
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, `### Yield to ${process.env.YIELD_TO === "releases" ? "releases" : "the default branch"}: ${result.outcome}\n\n${lines.map((l) => `- ${l}`).join("\n")}\n`);
  }
}
