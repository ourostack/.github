#!/usr/bin/env node
// Once a day, names every public repository of ours, archived ones aside, whose lockfiles take packages from a registry that
// isn't public, whether or not its own CI runs the check.
//
//   node tools/lockfiles/scan.mjs                 # print them
//   node tools/lockfiles/scan.mjs --update-issue  # keep one open issue in $GITHUB_REPOSITORY, closed when there are none
import { execFile } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { call, updateIssue } from "../red-main/watched.mjs";
import { fetchRepository, repositories } from "../sign-up/scan.mjs";
import { LOCKFILES, check } from "./check.mjs";

const run = promisify(execFile);

// Installed here too, because they have no CI of their own to do it.
export const INSTALLED = {
  "ourostack/my-agent": "people start from a copy of it, so it carries no workflows",
};

export const ISSUE = {
  title: "These repositories' lockfiles take packages from a registry that isn't public",
  marker: "<!-- lockfiles-scan -->",
  none: "every lockfile takes its packages from the public registry or GitHub",
  body: (found) => [
    "`npm ci` can fail in these repositories for anyone the other registry refuses:",
    "",
    ...found.map(({ repo, wrong }) => `- [ ] [${repo}](https://github.com/${repo})\n${wrong.map((line) => `  - ${line}`).join("\n")}`),
    "",
    "**To fix each one:** [how](https://github.com/ourostack/.github/blob/main/tools/lockfiles/README.md#fix-a-lockfile).",
    "",
    "This issue is rewritten each day and closes itself when the list is empty.",
    "",
    ISSUE.marker,
  ].join("\n"),
};

async function clone(name, folder) {
  const git = (...args) => run("git", args, { timeout: 300_000 });
  await git("clone", "-q", "--depth", "1", "--filter=blob:none", "--no-checkout", `https://github.com/${name}`, folder);
  await git("-C", folder, "sparse-checkout", "set", "--no-cone", ...LOCKFILES, "package.json", ".npmrc");
  await git("-C", folder, "checkout", "-q");
}

const install = (folder) => run("npm", ["ci", "--ignore-scripts", "--no-audit", "--no-fund"], { cwd: folder, timeout: 300_000 });

/** Every repository with something wrong, the ones that couldn't be read, and the installs that failed. */
export async function scan(get, { fetch = clone, npmCi = install, waitMs } = {}) {
  const found = [], unread = [], failed = [];
  const repos = await repositories(get, { forks: true });
  for (const repo of Object.keys(INSTALLED)) if (!repos.includes(repo)) failed.push(`${repo}: it isn't one of our public repositories any more, so nothing installs it`);
  for (const repo of repos) {
    const folder = mkdtempSync(join(tmpdir(), "lockfiles-scan-"));
    try {
      await fetchRepository(fetch, repo, folder, waitMs);
      const { files, wrong } = check(folder);
      if (files.length) console.log(`${repo}: ${files.join(", ")}`);
      if (wrong.length) found.push({ repo, wrong });
      if (Object.hasOwn(INSTALLED, repo)) {
        await npmCi(folder).then(() => console.log(`${repo}: npm ci passed`), (error) => failed.push(`${repo}: npm ci failed: ${error.message}`));
      }
    } catch (error) {
      unread.push(`${repo}: ${error.message}`);
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  }
  return { found, unread, failed };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const get = (path) => call("GET", path);
  const { found, unread, failed } = await scan(get);
  console.log(found.map(({ repo, wrong }) => `${repo}\n${wrong.map((line) => `  ${line}`).join("\n")}`).join("\n") || ISSUE.none);
  for (const line of unread) console.log(`::error::Couldn't read ${line}`);
  for (const line of failed) console.log(`::error::${line.replaceAll("\n", " ")}`);
  if (unread.length || failed.length) process.exitCode = 1;
  // A list with a repository missing would close the issue, or drop that repository from it.
  if (!unread.length && process.argv.includes("--update-issue")) console.log(await updateIssue(found, process.env.GITHUB_REPOSITORY, { get, send: call }, ISSUE));
}
