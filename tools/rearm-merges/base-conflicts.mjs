import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const REPO_BUDGET_MS = 60_000;
const RUN_BUDGET_MS = 90_000;
const COMMAND_BUDGET_MS = 15_000;
const OID = /^[0-9a-f]{40,64}$/;

function git(dir, args, timeout, env) {
  if (timeout <= 0) return null;
  const result = spawnSync("timeout", ["-k", "1s", `${timeout / 1000}s`, "git", "-C", dir, ...args], {
    env, stdio: "ignore",
  });
  return result.status;
}

// Exit 1 is Git's conflict result; errors, missing objects and timeouts are not conflicts.
export function checkBaseConflict(dir, base, head, { deadline = Date.now() + COMMAND_BUDGET_MS, env = process.env, now = Date.now, runGit = git } = {}) {
  if (!OID.test(base ?? "") || !OID.test(head ?? "")) return "missing commit IDs";
  if (now() >= deadline) return "repository time budget exhausted";
  const run = (args) => runGit(dir, args, Math.min(COMMAND_BUDGET_MS, deadline - now()), env);
  if (![0, 129].includes(run(["replay", "-h"]))) return "git replay unavailable";
  if (run(["merge-base", base, head]) !== 0) return "merge base unavailable";
  const merge = run(["merge-tree", "--write-tree", base, head]);
  const replay = run(["replay", `--onto=${base}`, `${base}..${head}`]);
  if (merge === 1 && replay === 1) return "conflict";
  if (merge === 0 && replay === 0) return "clean";
  return `merge-tree=${merge}, replay=${replay} (disagreement or check failed)`;
}

// One blobless fetch per repository, with a separate deadline so a slow remote cannot hold the next one.
export function baseConflictChecker(entries, { now = Date.now, token = process.env.GH_TOKEN, runGit = git } = {}) {
  const started = now();
  const repos = new Map();
  const repoCount = new Set(entries.filter((e) => ["UNKNOWN", "CONFLICTING"].includes(e.pullRequest?.mergeable)).map((e) => e.repo)).size || 1;
  const repoBudget = Math.min(REPO_BUDGET_MS, Math.floor(RUN_BUDGET_MS / repoCount));
  const dirs = [];
  const env = { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_COMMITTER_NAME: "Merge keeper",
    GIT_COMMITTER_EMAIL: "merge-keeper@users.noreply.github.com", GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_KEY_0: "http.https://github.com/.extraheader",
    GIT_CONFIG_VALUE_0: token ? `AUTHORIZATION: basic ${Buffer.from(`x-access-token:${token}`).toString("base64")}` : "" };
  return {
    check(entry) {
      const { repo, base, baseOid, pullRequest: pr } = entry;
      if (!OID.test(baseOid ?? "") || !OID.test(pr.headRefOid ?? "")) return "missing commit IDs";
      if (now() - started >= RUN_BUDGET_MS) return "run time budget exhausted";
      let state = repos.get(repo);
      if (!state) {
        const deadline = Math.min(started + RUN_BUDGET_MS, now() + repoBudget);
        state = { deadline, error: "fetch failed or timed out" };
        repos.set(repo, state);
        if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo) ||
            !base || base.startsWith("-") || runGit(process.cwd(), ["check-ref-format", `refs/heads/${base}`], 1000, env) !== 0) return state.error;
        const dir = mkdtempSync(join(tmpdir(), "merge-keeper-"));
        dirs.push(dir);
        const run = (args) => runGit(dir, args, Math.min(deadline - now(), COMMAND_BUDGET_MS), env);
        if (run(["init", "-q"]) !== 0 ||
            run(["remote", "add", "origin", `https://github.com/${repo}.git`]) !== 0) return state.error;
        const heads = entries.filter((e) => e.repo === repo && e.base === base && Number.isSafeInteger(e.pullRequest?.number) && e.pullRequest.number > 0);
        const refs = heads.map((e) => `+refs/pull/${e.pullRequest.number}/head:refs/keeper/${e.pullRequest.number}`);
        const status = runGit(dir, ["fetch", "--filter=blob:none", "--no-tags", "origin",
          `+refs/heads/${base}:refs/keeper/base`, ...refs], deadline - now(), env);
        if (status !== 0) return state.error;
        state = { dir, deadline };
        repos.set(repo, state);
      }
      if (state.error) return state.error;
      return checkBaseConflict(state.dir, baseOid, pr.headRefOid, { deadline: state.deadline, env, now, runGit });
    },
    close() {
      for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
    },
  };
}
