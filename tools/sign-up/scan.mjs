#!/usr/bin/env node
// Once a day, names every public repository of ours that makes accounts and doesn't show how sign-up is protected, or
// shows it with no check in its own CI. A repository's own check only runs once somebody adds it; this finds the rest.
//
//   node tools/sign-up/scan.mjs                 # print them
//   node tools/sign-up/scan.mjs --update-issue  # keep one open issue in $GITHUB_REPOSITORY, closed when there are none
import { execFile } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { ORGS, call, updateIssue } from "../red-main/watched.mjs";
import { accountFiles, check } from "./check.mjs";

export const ISSUE = {
  title: "These repositories make accounts and don't show how sign-up is protected",
  marker: "<!-- sign-up-scan -->",
  none: "every repository that makes accounts shows how sign-up is protected",
  body: (found) => [
    "These repositories make accounts:",
    "",
    ...found.map(({ repo, wrong }) => `- [ ] [${repo}](https://github.com/${repo})\n${wrong.map((line) => `  - ${line}`).join("\n")}`),
    "",
    "**To fix each one,** add `.github/sign-up.json` and the check to its CI: [how](https://github.com/ourostack/.github/blob/main/agents/sign-up-protections.md).",
    "",
    "This issue is rewritten each day and closes itself when the list is empty.",
    "",
    ISSUE.marker,
  ].join("\n"),
};

const CALLS_CHECK = /^\s*(?:-\s*)?uses:\s*["']?ourostack\/\.github\/\.github\/workflows\/sign-up-reusable\.yml@/m;

function callsCheck(root) {
  const folder = join(root, ".github/workflows");
  try {
    return readdirSync(folder).some((file) => /\.ya?ml$/.test(file) && CALLS_CHECK.test(readFileSync(join(folder, file), "utf8")));
  } catch (error) {
    if (error.code === "ENOENT") return false;
    throw error;
  }
}

/** What's wrong with one repository, checked out at `root`. */
export async function problems(root, state) {
  const wrong = await check(root, state);
  if (accountFiles(root).length && !callsCheck(root)) wrong.push("Its CI doesn't run the sign-up check.");
  return wrong;
}

/** Our public repositories, without archived or empty ones, and without forks unless asked. */
export async function repositories(get, { forks = false } = {}) {
  const names = [];
  for (const org of ORGS) {
    for (let page = 1; ; page++) {
      const repos = await get(`/orgs/${org}/repos?type=public&per_page=100&page=${page}`);
      names.push(...repos.filter((r) => !r.archived && (forks || !r.fork) && r.size > 0).map((r) => r.full_name));
      if (repos.length < 100) break;
    }
  }
  return names.sort();
}

// Not execFileSync: blocked that long, Node misses GitHub closing the idle connection, and the next request fails on it.
async function clone(name, folder) {
  await promisify(execFile)("git", ["clone", "-q", "--depth", "1", `https://github.com/${name}`, folder], { env: { ...process.env, GIT_LFS_SKIP_SMUDGE: "1" }, timeout: 300_000 });
}

/** Clones with `fetch`, up to three times, because one server error or dropped connection would fail the day's scan. */
export async function fetchRepository(fetch, repo, folder, waitMs = 2000) {
  for (let tries = 3; ; tries--) {
    try {
      return await fetch(repo, folder);
    } catch (error) {
      if (tries === 1) throw error;
      console.log(`${repo}: trying again after: ${error.message.trim()}`);
    }
    // git won't clone into what a failed clone left behind.
    rmSync(folder, { recursive: true, force: true });
    mkdirSync(folder);
    await new Promise((done) => setTimeout(done, waitMs));
  }
}

/** Every repository with something wrong. One that can't be read fails the run once the others are done. */
export async function scan(get, { fetch = clone, state, waitMs } = {}) {
  const found = [], unread = [];
  for (const repo of await repositories(get)) {
    const folder = mkdtempSync(join(tmpdir(), "sign-up-scan-"));
    try {
      await fetchRepository(fetch, repo, folder, waitMs);
      const wrong = await problems(folder, state);
      if (wrong.length) found.push({ repo, wrong });
    } catch (error) {
      unread.push(`${repo}: ${error.message}`);
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  }
  return { found, unread };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const get = (path) => call("GET", path);
  const { found, unread } = await scan(get);
  console.log(found.map(({ repo, wrong }) => `${repo}\n${wrong.map((line) => `  ${line}`).join("\n")}`).join("\n") || ISSUE.none);
  if (unread.length) {
    for (const line of unread) console.log(`::error::Couldn't read ${line}`);
    process.exit(1);
  }
  if (process.argv.includes("--update-issue")) console.log(await updateIssue(found, process.env.GITHUB_REPOSITORY, { get, send: call }, ISSUE));
}
