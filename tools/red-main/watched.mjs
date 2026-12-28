#!/usr/bin/env node
// Names every repository that runs checks on its main but has nobody told when they fail (#772). A repository is watched when
// auto-revert.json turns it on, or its own caller is in CALLERS (callers.mjs). Drift Remote's main was red for hours on
// 2026-12-26 because it had neither, and nothing said so.
//
//   node tools/red-main/watched.mjs                 # print them
//   node tools/red-main/watched.mjs --update-issue  # keep one open issue in $GITHUB_REPOSITORY, closed when all are watched
import { pathToFileURL } from "node:url";
import { CONFIG } from "./auto-revert.mjs";
import { CALLERS } from "./callers.mjs";

export const ORGS = ["ourostack", "spoonjoy"];
export const TITLE = "Nobody is told when main breaks in these repositories";
const MARKER = "<!-- red-main-watched -->";
const DAYS = 30; // a repository with no push run on main for this long is quiet, and comes back when it has one
// Left out on purpose, with why.
export const LEFT_OUT = {
  "ourostack/friends-relay": "its deploy has no Cloudflare token yet, so every merge would be blamed for it. Slugger has it: ourostack/friends-relay#26",
  "ourostack/playwright-focus-proof": "one proof, finished",
  "spoonjoy/.github": "runs only a copy of the brand audit, which reports here",
};

export const watched = new Set([...Object.entries(CONFIG.repos).filter(([, c]) => c.enabled).map(([r]) => r), ...CALLERS.map((c) => c.split("/").slice(0, 2).join("/"))]);

export async function unwatched(get, now = Date.now(), known = (r) => watched.has(r) || r in LEFT_OUT) {
  const found = [];
  for (const org of ORGS) {
    for (let page = 1; ; page++) {
      const repos = await get(`/orgs/${org}/repos?type=public&per_page=100&page=${page}`);
      for (const r of repos.filter((x) => !x.archived && !x.fork && !known(x.full_name) && now - Date.parse(x.pushed_at) < DAYS * 86400000)) {
        const { workflow_runs: runs } = await get(`/repos/${r.full_name}/actions/runs?event=push&branch=${encodeURIComponent(r.default_branch)}&per_page=30`);
        const recent = runs.filter((x) => now - Date.parse(x.created_at) < DAYS * 86400000);
        if (recent.length) found.push({ repo: r.full_name, checks: [...new Set(recent.map((x) => x.name))].sort() });
      }
      if (repos.length < 100) break;
    }
  }
  return found;
}

export const body = (found) => [
  "These repositories run checks on main, but when one fails, no report is made:",
  "",
  ...found.map((f) => `- [ ] [${f.repo}](https://github.com/${f.repo}): ${f.checks.join(", ")}`),
  "",
  "**To fix each one,** give it its own caller, which can also re-run a failed check, or turn it on in `auto-revert.json`: [how](https://github.com/ourostack/.github/blob/main/tools/red-main/README.md#opting-a-repository-in-with-its-own-token-no-cross-repo-secret). If nobody needs to hear about it, add it to `LEFT_OUT` in `tools/red-main/watched.mjs` and say why.",
  "",
  "This issue is rewritten each day and closes itself when the list is empty.",
  "",
  MARKER,
].join("\n");

const ISSUE = { title: TITLE, marker: MARKER, none: "every main is watched", body };

/** Keeps one open issue current with what was found, and closes it when that's nothing. */
export async function updateIssue(found, repo, { get, send }, { title, marker, none, body } = ISSUE) {
  const had = (await get(`/repos/${repo}/issues?state=open&creator=${encodeURIComponent("github-actions[bot]")}&per_page=100`)).find((i) => !i.pull_request && String(i.body ?? "").includes(marker));
  if (!found.length) {
    if (!had) return none;
    await send("PATCH", `/repos/${repo}/issues/${had.number}`, { state: "closed", state_reason: "completed" });
    return `closed ${had.html_url}`;
  }
  const text = body(found);
  if (!had) return `opened ${(await send("POST", `/repos/${repo}/issues`, { title, body: text })).html_url}`;
  if (had.body !== text) await send("PATCH", `/repos/${repo}/issues/${had.number}`, { body: text });
  return `kept ${had.html_url}`;
}

export async function call(method, path, data) {
  const res = await fetch(`https://api.github.com${path}`, { method, headers: { authorization: `Bearer ${process.env.GH_TOKEN}`, accept: "application/vnd.github+json" }, body: data && JSON.stringify(data) });
  if (!res.ok) throw new Error(`${method} ${path}: HTTP ${res.status} ${(await res.text()).slice(0, 200)}`);
  return res.json();
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const get = (path) => call("GET", path);
  const found = await unwatched(get);
  console.log(found.map((f) => `${f.repo}: ${f.checks.join(", ")}`).join("\n") || "every main is watched");
  if (process.argv.includes("--update-issue")) console.log(await updateIssue(found, process.env.GITHUB_REPOSITORY, { get, send: call }));
}
