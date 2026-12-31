// Checks that every repository calling the shared auto-revert workflow grants what its job asks for. GitHub fails a
// caller that grants less at startup, before any step runs, so nothing in its runs says why: #578 added issues: write to
// the job, and anyhoo's, flow-review's and m365crawl's callers ended every run in startup_failure from then on.
// Run on every pull request (brand-audit.yml's red-main-tests), so a change that asks for more can't merge before its
// callers grant it. A new caller adds its file to CALLERS.
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

export const CALLERS = [
  "ourostack/anyhoo/.github/workflows/auto-revert.yml",
  "ourostack/flow-review/.github/workflows/auto-revert.yml",
  "ourostack/m365crawl/.github/workflows/auto-revert-rerun.yml",
  "ourostack/drift-remote/.github/workflows/auto-revert.yml",
  "ourostack/poopalz/.github/workflows/auto-revert.yml",
  "ourostack/ouro-md/.github/workflows/auto-revert.yml",
  "ourostack/butler/.github/workflows/auto-revert.yml",
  "ourostack/friends/.github/workflows/auto-revert.yml",
  "ourostack/apple-distribution-kit/.github/workflows/auto-revert.yml",
  "ourostack/get-the-app/.github/workflows/auto-revert.yml",
  "ourostack/app-services/.github/workflows/auto-revert.yml",
  "ourostack/drift/.github/workflows/auto-revert.yml",
  "ourostack/homebrew-tap/.github/workflows/auto-revert.yml",
  "ourostack/hackamore/.github/workflows/auto-revert.yml",
  "ourostack/.github/.github/workflows/auto-revert-own.yml",
  "ourostack/shepherd/.github/workflows/auto-revert.yml",
  "ourostack/housesitter/.github/workflows/auto-revert.yml",
  "ourostack/ouro-ui-core/.github/workflows/auto-revert.yml",
  "ourostack/ouro-work-substrate/.github/workflows/auto-revert.yml",
  "ourostack/factory/.github/workflows/auto-revert.yml",
  "ourostack/ouro-apps-site/.github/workflows/auto-revert.yml",
  "ourostack/ouro-native-apple-app-shell/.github/workflows/auto-revert.yml",
  "ourostack/ouro-ui-android/.github/workflows/auto-revert.yml",
  "ourostack/ouro-ui-windows/.github/workflows/auto-revert.yml",
  "ourostack/theonlywaytocook/.github/workflows/auto-revert.yml",
  "ourostack/ouroboros-website/.github/workflows/auto-revert.yml",
  "ourostack/ourostack.github.io/.github/workflows/auto-revert.yml",
  "ourostack/desk/.github/workflows/auto-revert.yml",
  "ourostack/brand/.github/workflows/auto-revert.yml",
  "ourostack/ouro-ui/.github/workflows/auto-revert.yml",
  "ourostack/ouroboros/.github/workflows/auto-revert.yml",
  "ourostack/ouro-ui-apple/.github/workflows/auto-revert.yml",
  "spoonjoy/spoonjoy-apple/.github/workflows/auto-revert.yml",
  "spoonjoy/spoonjoy-v2/.github/workflows/auto-revert.yml",
];

const LEVEL = { none: 0, read: 1, write: 2 };
const SCOPES = ["actions", "attestations", "checks", "contents", "deployments", "discussions", "id-token", "issues", "models", "packages", "pages", "pull-requests", "repository-projects", "security-events", "statuses"];

const strip = (line) => line.replace(/\s+#.*$/, "").trimEnd();
const indentOf = (line) => line.length - line.trimStart().length;

// Each `permissions:` block at `indent` spaces, as { scope: level }; `read-all` and `write-all` name every scope.
export function permissionBlocks(text, indent) {
  const lines = text.split("\n").map(strip);
  const blocks = [];
  lines.forEach((line, i) => {
    if (indentOf(line) !== indent || !line.trimStart().startsWith("permissions:")) return;
    const inline = line.split("permissions:")[1].trim();
    if (inline) {
      const level = inline === "write-all" ? "write" : inline === "read-all" ? "read" : null;
      blocks.push({ line: i, grants: Object.fromEntries(level ? SCOPES.map((s) => [s, level]) : []) });
      return;
    }
    const grants = {};
    for (const next of lines.slice(i + 1)) {
      if (!next.trim()) continue;
      if (indentOf(next) <= indent) break;
      const m = next.trim().match(/^([\w-]+):\s*(\w+)$/);
      if (m) grants[m[1]] = m[2];
    }
    blocks.push({ line: i, grants });
  });
  return blocks;
}

// What the shared workflow's jobs ask for, every job's grants together.
export function asked(reusable) {
  const all = {};
  for (const { grants } of permissionBlocks(reusable, 4)) {
    for (const [scope, level] of Object.entries(grants)) if ((LEVEL[level] ?? 0) > (LEVEL[all[scope]] ?? 0)) all[scope] = level;
  }
  return all;
}

// What a caller grants the job that uses the shared workflow: that job's own permissions, else the file's.
export function granted(caller) {
  const job = permissionBlocks(caller, 4);
  if (job.length) return job[0].grants;
  return permissionBlocks(caller, 0)[0]?.grants ?? {};
}

// The grants a caller lacks, as `scope: level`.
export function missing(want, have) {
  return Object.entries(want).filter(([scope, level]) => (LEVEL[have[scope]] ?? 0) < LEVEL[level]).map(([s, l]) => `${s}: ${l}`);
}

async function fetchCaller(path, token) {
  const [owner, repo, ...file] = path.split("/");
  const res = await fetch(`https://api.github.com/repos/${owner}/${repo}/contents/${file.join("/")}`, {
    headers: { Accept: "application/vnd.github.raw", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
  });
  return { status: res.status, text: res.ok ? await res.text() : "" };
}

export async function main(get = fetchCaller, token = process.env.GITHUB_TOKEN) {
  const reusable = readFileSync(new URL("../../.github/workflows/auto-revert-reusable.yml", import.meta.url), "utf8");
  const want = asked(reusable);
  let failed = false;
  for (const path of CALLERS) {
    const { status, text } = await get(path, token);
    if (status === 404) {
      console.log(`::error::${path}: no such file; remove it from CALLERS or name its new path.`);
      failed = true;
      continue;
    }
    if (!text) {
      console.log(`::warning::${path}: could not read it (HTTP ${status}); not checked.`);
      continue;
    }
    const lacks = missing(want, granted(text));
    if (lacks.length) {
      console.log(`::error::${path} grants less than the shared job asks for, so every run fails at startup: add ${lacks.join(", ")} to its permissions.`);
      failed = true;
    } else console.log(`${path}: grants all of ${Object.entries(want).map(([s, l]) => `${s}: ${l}`).join(", ")}`);
  }
  return failed ? 1 : 0;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) process.exitCode = await main();
