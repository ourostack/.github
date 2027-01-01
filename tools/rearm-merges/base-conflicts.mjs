import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const REPO_BUDGET_MS = 60_000;
const RUN_BUDGET_MS = 90_000;
const COMMAND_BUDGET_MS = 15_000;
const WARM_JOBS = 8;
const WARM_RESERVE_MS = 10_000;
// GitHub has built these on top of the entries ahead, so they apply cleanly there, and removing one restarts every
// build behind it. An entry with no build of its own (QUEUED or UNMERGEABLE) restarts nothing: ouroboros#4329 to #4331
// left on 28 December and the builds behind them carried on.
export const BUILDING = new Set(["AWAITING_CHECKS", "MERGEABLE", "LOCKED"]);
export const OID = /^[0-9a-f]{40,64}$/;

export const gitEnv = (token) => ({ ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_COMMITTER_NAME: "Merge keeper",
  GIT_COMMITTER_EMAIL: "merge-keeper@users.noreply.github.com", GIT_CONFIG_COUNT: "2",
  GIT_CONFIG_KEY_0: "http.https://github.com/.extraheader",
  GIT_CONFIG_VALUE_0: token ? `AUTHORIZATION: basic ${Buffer.from(`x-access-token:${token}`).toString("base64")}` : "",
  // Maintenance runs detached and could still be writing when the clone is deleted.
  GIT_CONFIG_KEY_1: "maintenance.auto", GIT_CONFIG_VALUE_1: "false" });

function git(dir, args, timeout, env) {
  if (timeout <= 0) return null;
  const result = spawnSync("timeout", ["-k", "1s", `${timeout / 1000}s`, "git", "-C", dir, ...args], {
    env, stdio: "ignore",
  });
  return result.status;
}

// Exit 1 is Git's conflict result; errors, missing objects and timeouts are not conflicts. Most PRs merge cleanly, so
// that one command comes first and only a conflict is confirmed with git replay, which moves the commits as a REBASE
// queue does. Replay can't move a merge commit (exit 128). That leaves a REBASE queue's PR alone, but a MERGE or SQUASH
// queue merges such a branch as it is, so there only a clean replay contradicts the conflict.
export function checkBaseConflict(dir, base, head, { queueMethod, deadline = Date.now() + COMMAND_BUDGET_MS, env = process.env, now = Date.now, runGit = git } = {}) {
  if (!OID.test(base ?? "") || !OID.test(head ?? "")) return "missing commit IDs";
  if (now() >= deadline) return "repository time budget exhausted";
  const run = (args) => runGit(dir, args, Math.min(COMMAND_BUDGET_MS, deadline - now()), env);
  const merge = run(["merge-tree", "--write-tree", base, head]);
  if (merge === 0) return "clean";
  if (merge !== 1) return `merge-tree=${merge} (check failed)`;
  if (run(["merge-base", base, head]) !== 0) return "merge base unavailable";
  if (![0, 129].includes(run(["replay", "-h"]))) return "git replay unavailable";
  const replay = run(["replay", `--onto=${base}`, `${base}..${head}`]);
  if (replay === 1 || (replay === 128 && ["MERGE", "SQUASH"].includes(queueMethod))) return "conflict";
  return `merge-tree=${merge}, replay=${replay} (disagreement or check failed)`;
}

const read = (dir, args, timeout, env) => timeout <= 0 ? { status: null, stdout: "" }
  : spawnSync("timeout", ["-k", "1s", `${timeout / 1000}s`, "git", "-C", dir, ...args], { env, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });

// A REBASE queue replays each commit on the base by itself, so it can't merge a branch that merges cleanly as a whole if one of them
// doesn't apply there. GitHub still calls that one mergeable, and its queue dropped ourostack/ouroboros#5613 seven times (#1433).
// Returns the first such commit and the files it conflicts in, null, or undefined when it couldn't try them all. A branch of one commit
// replays exactly when it merges, and one with a merge commit isn't judged, because the queue leaves merge commits out. `gh ouro-pr`
// tests each commit the same way in replay_conflict, but there it tries such a branch too, and only warns.
export function replayConflict(dir, base, head, { deadline = Date.now() + COMMAND_BUDGET_MS, env = process.env, now = Date.now, readGit = read } = {}) {
  const run = (args) => readGit(dir, args, Math.min(COMMAND_BUDGET_MS, deadline - now()), env);
  const list = run(["rev-list", "--reverse", "--topo-order", "--parents", `${base}..${head}`]);
  if (list.status !== 0) return undefined;
  const commits = list.stdout.trim().split("\n").map((line) => line.split(" "));
  if (commits.length < 2 || commits.some((ids) => ids.length !== 2)) return null;
  let onto = base;
  for (const [commit, parent] of commits) {
    const { status, stdout } = run(["merge-tree", "--write-tree", "-z", "--name-only", "--no-messages", `--merge-base=${parent}`, onto, commit]);
    const [tree, ...files] = (stdout ?? "").split("\0").filter(Boolean);
    if (status === 1 && files.length) return { commit, files };
    if (status !== 0 || !tree) return undefined;
    onto = tree;
  }
  return null;
}

// queue-clashes.mjs has just found it clean on its base, and GitHub hasn't tried to build it yet, so there's nothing to look into.
export const isKnownClean = (entry, onBase) => entry.state !== "UNMERGEABLE" && onBase.has(entry.pullRequest?.id);

// One blobless fetch per repository, with a separate deadline so a slow remote cannot hold the next one.
export function baseConflictChecker(entries, { now = Date.now, token = process.env.GH_TOKEN, runGit = git, readGit = read, budget = RUN_BUDGET_MS, onBase = new Set(), fits = new Set() } = {}) {
  const started = now();
  const repos = new Map();
  // dropped: out of the queue, and about to be put back (rearm-merges.mjs).
  // GitHub can call a PR MERGEABLE, which is about its base, while it can't build it in the queue (ourostack/ouroboros#5510).
  const candidates = entries.filter((e) => (e.dropped || e.state === "UNMERGEABLE" || ["UNKNOWN", "CONFLICTING"].includes(e.pullRequest?.mergeable)) && !BUILDING.has(e.state) && !isKnownClean(e, onBase));
  // What an entry GitHub couldn't build may clash with. One that can't be built either is in nobody's way, because GitHub
  // builds without it, unless nothing but GitHub's mark says so (queue-clashes.mjs, fits): that mark can pass, and then it merges.
  const aheadOf = (entry) => entry.state !== "UNMERGEABLE" ? [] : entries.slice(0, entries.indexOf(entry))
    .filter((e) => e.repo === entry.repo && e.base === entry.base && (e.state !== "UNMERGEABLE" || fits.has(e.pullRequest?.id)) && OID.test(e.pullRequest?.headRefOid ?? ""));
  const repoCount = new Set(candidates.map((e) => e.repo)).size || 1;
  const repoBudget = Math.min(REPO_BUDGET_MS, Math.floor(budget / repoCount));
  const dirs = [];
  const culprits = new Map();
  const env = gitEnv(token);
  return {
    check(entry) {
      const { repo, base, baseOid, pullRequest: pr } = entry;
      if (!OID.test(baseOid ?? "") || !OID.test(pr.headRefOid ?? "")) return "missing commit IDs";
      if (now() - started >= budget) return "run time budget exhausted";
      let state = repos.get(repo);
      if (!state) {
        const deadline = Math.min(started + budget, now() + repoBudget);
        state = { deadline, error: "fetch failed or timed out" };
        repos.set(repo, state);
        if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo) ||
            !base || base.startsWith("-") || runGit(process.cwd(), ["check-ref-format", `refs/heads/${base}`], 1000, env) !== 0) return state.error;
        const dir = mkdtempSync(join(tmpdir(), "merge-keeper-"));
        dirs.push(dir);
        const run = (args) => runGit(dir, args, Math.min(deadline - now(), COMMAND_BUDGET_MS), env);
        if (run(["init", "-q"]) !== 0 ||
            run(["remote", "add", "origin", `https://github.com/${repo}.git`]) !== 0) return state.error;
        const heads = candidates.filter((e) => e.repo === repo && e.base === base && Number.isSafeInteger(e.pullRequest?.number) && e.pullRequest.number > 0);
        const ahead = heads.map((e) => [e, aheadOf(e)]);
        const refs = [...new Set([...heads, ...ahead.flatMap(([, them]) => them)])].map((e) => `+refs/pull/${e.pullRequest.number}/head:refs/keeper/${e.pullRequest.number}`);
        const status = runGit(dir, ["fetch", "--filter=blob:none", "--no-tags", "origin",
          `+refs/heads/${base}:refs/keeper/base`, ...refs], deadline - now(), env);
        if (status !== 0) return state.error;
        // Each merge downloads the few files it needs, about a second a PR one at a time, so a long queue's back was
        // never reached. Try them all side by side first, front first; the checks below then find the files here.
        const oids = heads.map((e) => e.pullRequest.headRefOid).filter((oid) => OID.test(oid ?? ""));
        runGit(dir, ["-c", `alias.warm=!printf '%s\\n' ${oids.join(" ")} | xargs -P ${WARM_JOBS} -n 1 git merge-tree --write-tree ${baseOid} >/dev/null 2>&1`, "warm"],
          deadline - now() - WARM_RESERVE_MS, env);
        const pairs = ahead.filter(([e]) => OID.test(e.pullRequest.headRefOid ?? "")).flatMap(([e, them]) => them.map((a) => `${a.pullRequest.headRefOid} ${e.pullRequest.headRefOid}`));
        if (pairs.length) {
          runGit(dir, ["-c", `alias.warm-ahead=!printf '%s\\n' ${pairs.slice(0, 1000).join(" ")} | xargs -P ${WARM_JOBS} -n 2 git merge-tree --write-tree >/dev/null 2>&1`, "warm-ahead"],
            deadline - now() - WARM_RESERVE_MS, env);
        }
        state = { dir, deadline };
        repos.set(repo, state);
      }
      if (state.error) return state.error;
      const verdict = checkBaseConflict(state.dir, baseOid, pr.headRefOid, { queueMethod: entry.queueMethod, deadline: state.deadline, env, now, runGit });
      if (verdict !== "clean" || entry.queueMethod !== "REBASE") return verdict;
      // So that a queued one can't use up the time of all those behind it. One this leaves is tested again once GitHub has dropped it.
      const deadline = entry.dropped ? state.deadline : Math.min(state.deadline, now() + COMMAND_BUDGET_MS);
      const culprit = replayConflict(state.dir, baseOid, pr.headRefOid, { deadline, env, now, readGit });
      if (!culprit) return culprit === undefined && entry.dropped ? "couldn't replay every commit" : verdict;
      culprits.set(entry, culprit);
      return "conflict";
    },
    // The commit that doesn't apply, when that is the only conflict check() found: the branch as a whole is clean.
    culprit: (entry) => culprits.get(entry),
    // The PRs ahead that an entry which is clean on its base conflicts with, by number, front first: GitHub can't build it on top
    // of them. Ask check() first. unread counts those that couldn't be tested.
    ahead(entry) {
      const state = repos.get(entry.repo);
      const them = aheadOf(entry);
      const numbers = [];
      let unread = 0;
      for (const { pullRequest: { number, headRefOid } } of them) {
        const left = state?.dir ? state.deadline - now() : 0;
        const merge = left > 0 ? runGit(state.dir, ["merge-tree", "--write-tree", headRefOid, entry.pullRequest.headRefOid], Math.min(COMMAND_BUDGET_MS, left), env) : null;
        // Exit 1 also means there is no commit both come from.
        if (merge === 1 && runGit(state.dir, ["merge-base", headRefOid, entry.pullRequest.headRefOid], COMMAND_BUDGET_MS, env) === 0) numbers.push(number);
        else if (merge !== 0) unread++;
      }
      return { numbers, unread };
    },
    close() {
      for (const dir of dirs) {
        try {
          rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
        } catch {
          // A leftover clone goes with the runner; it must not stop the rest of the keeper's run.
        }
      }
    },
  };
}
