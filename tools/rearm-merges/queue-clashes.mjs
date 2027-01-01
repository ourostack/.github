// Which queued pull requests conflict with one ahead of them, wherever they stand (#1156). GitHub only finds out near the front, where it
// starts to build them: on 30 December 2026 it had looked at 17 of ouroboros's 139, and #5552 and #5553 were dropped from about 150th
// without having heard anything.
//
// Every run tests the whole queue again, so one that was moved ahead later is caught too, and nothing has to be remembered. That's quick
// enough because two PRs that change no file in common are left out (1,854 of 9,591 pairs there were left), and Git tests many pairs in
// one process. What that leaves out, such as a renamed folder, still comes up when GitHub tries to build it (base-conflicts.mjs, ahead()).
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BUILDING, OID, gitEnv } from "./base-conflicts.mjs";

const BUDGET_MS = 90_000;
const PAIRS_AT_ONCE = 200;

function git(dir, args, { timeout, env, input }) {
  if (timeout <= 0) return { status: null, stdout: "" };
  return spawnSync("timeout", ["-k", "1s", `${timeout / 1000}s`, "git", "-C", dir, ...args], { env, input, encoding: "utf8", maxBuffer: 1 << 28, stdio: ["pipe", "pipe", "ignore"] });
}

// `git diff-tree --stdin -z`: a commit's ID, then ":<modes> <old blob> <new blob> <status>" and the path for each file.
function readChanges(stdout) {
  const files = new Map();
  const blobs = new Set();
  let of;
  const parts = stdout.split("\0");
  for (let i = 0; i < parts.length; i++) {
    if (!parts[i].startsWith(":")) {
      const oid = parts[i].trim();
      if (OID.test(oid)) files.set(oid, of = new Set());
      continue;
    }
    const [was, is, before, after] = parts[i].slice(1).split(" ");
    of?.add(parts[++i]);
    // A submodule's commit isn't in this repository.
    for (const [mode, oid] of [[was, before], [is, after]]) if (mode !== "160000" && !/^0+$/.test(oid)) blobs.add(oid);
  }
  return { files, blobs };
}

// `git merge-tree --stdin --name-only --no-messages`: for each pair "1" (clean) or "0" (conflict), the tree, and the files in conflict.
function readMerges(stdout) {
  const out = [];
  const parts = stdout.split("\0");
  for (let i = 0; i + 2 < parts.length; i++) {
    const conflict = parts[i] === "0";
    i += 2;
    while (i < parts.length && parts[i] !== "") i++;
    if (i >= parts.length) break;
    i++;
    if (i < parts.length) out.push(conflict);
    i--;
  }
  return out;
}

// `first` says whose pairs are tested first, in case the time runs out. Returns, by PR ID:
// - clashes: the numbers of those ahead that it conflicts with, front first. One ahead that conflicts with another ahead of that one is
//   left out, because GitHub will build without it. If that changes, the next run names it.
// - clear: those that conflict with nothing ahead, all of it tested.
// - onBase: those that are clean on the base, whatever is ahead of them.
// - fits: those that conflict with nothing ahead that GitHub can build, as far as could be tested. One marked UNMERGEABLE needs every test
//   to have passed, and isn't one this run takes out (`leaves`). The mark alone doesn't count, because it can pass: GitHub marked eleven of
//   ouroboros's 19 at once at 05:14Z on 1 January 2027, and 25 minutes later four of those merged and five were dropped.
export function queueClashes(entries, { first = () => false, leaves = () => false, token = process.env.GH_TOKEN, now = Date.now, budget = BUDGET_MS, log = console.log, remote = (repo) => `https://github.com/${repo}.git`, runGit = git } = {}) {
  const clashes = new Map();
  const clear = new Set();
  const onBase = new Set();
  const fits = new Set();
  const queues = new Map();
  for (const e of entries) {
    const { number, headRefOid } = e.pullRequest ?? {};
    if (!Number.isSafeInteger(number) || number < 1 || !OID.test(headRefOid ?? "") || !OID.test(e.baseOid ?? "")) continue;
    if (!/^[\w.-]+\/[\w.-]+$/.test(e.repo) || !/^[\w][\w./-]*$/.test(e.base ?? "")) continue;
    queues.set(e.repo, [...(queues.get(e.repo) ?? []), e]);
  }
  const todo = [...queues].filter(([, queue]) => queue.slice(1).some((e) => !BUILDING.has(e.state)))
    .sort(([, a], [, b]) => a.length - b.length); // the longest last, so it gets the time the others leave
  const env = gitEnv(token);
  const started = now();
  todo.forEach(([repo, queue], i) => {
    // What an earlier queue didn't use is there for the next ones.
    const deadline = now() + (started + budget - now()) / (todo.length - i);
    const dir = mkdtempSync(join(tmpdir(), "merge-keeper-queue-"));
    const run = (args, input) => runGit(dir, args, { timeout: deadline - now(), env, input });
    try {
      const { base, baseOid } = queue[0];
      const refs = queue.map((e) => `+refs/pull/${e.pullRequest.number}/head:refs/keeper/${e.pullRequest.number}`);
      const ready = [["init", "-q"], ["remote", "add", "origin", remote(repo)], ["fetch", "-q", "--filter=blob:none", "--no-tags", "origin", `+refs/heads/${base}:refs/keeper/base`, ...refs]]
        .every((args) => run(args).status === 0);
      if (!ready) return log(`couldn't test ${repo}'s queue for conflicts: fetch failed or timed out`);
      const head = (e) => e.pullRequest.headRefOid;
      const from = queue.map((e) => [head(e), run(["merge-base", baseOid, head(e)]).stdout?.trim()]).filter(([, at]) => OID.test(at ?? ""));
      const { files, blobs } = readChanges(run(["diff-tree", "--stdin", "--always", "-r", "-z", "--raw", "--no-renames", "--no-abbrev"], from.map((line) => `${line.join(" ")}\n`).join("")).stdout ?? "");
      // One download instead of one for each merge. A merge fetches what's still missing.
      run(["-c", "fetch.negotiationAlgorithm=noop", "fetch", "-q", "origin", "--no-tags", "--no-write-fetch-head", "--filter=blob:none", "--stdin"], [...blobs].map((oid) => `${oid}\n`).join(""));

      const share = (a, b) => [...files.get(a)].some((path) => files.get(b).has(path));
      const asked = queue.map((e, at) => ({ e, at })).filter(({ e }) => !BUILDING.has(e.state)).sort((a, b) => first(b.e) - first(a.e) || a.at - b.at);
      const pairs = [];
      const found = queue.map(() => ({ conflicts: new Set(), unread: 0 }));
      for (const { e, at } of asked) {
        for (const [ahead, other] of [[-1, null], ...queue.slice(0, at).entries()]) {
          if (!files.has(head(e)) || (other && !files.has(head(other)))) found[at].unread++;
          else if (!other || share(head(e), head(other))) pairs.push({ at, ahead, line: `${other ? head(other) : baseOid} ${head(e)}\n` });
        }
      }
      let unread = 0;
      let batch;
      for (let i = 0; i < pairs.length; i += batch.length) {
        batch = pairs.slice(i, i + PAIRS_AT_ONCE);
        const results = readMerges(run(["merge-tree", "--write-tree", "--stdin", "--name-only", "--no-messages"], batch.map((p) => p.line).join("")).stdout ?? "");
        // Git stops at a pair it can't merge, such as two histories with nothing in common. That one is left, and the rest are tried again.
        if (results.length < batch.length && now() < deadline) batch.length = results.length + 1;
        batch.forEach(({ at, ahead }, n) => {
          if (results[n] === undefined) {
            found[at].unread++;
            unread++;
          } else if (results[n]) found[at].conflicts.add(ahead);
          else if (ahead === -1) onBase.add(asked.find((a) => a.at === at).e.pullRequest.id);
        });
      }
      if (unread) log(`couldn't test ${unread} of ${pairs.length} pairs in ${repo}'s queue for conflicts`);

      // Front to back: which ones GitHub can build on top of those before them.
      const builds = [];
      queue.forEach((e, at) => {
        const { conflicts, unread: missed } = found[at];
        const real = builds.filter((i) => conflicts.has(i));
        if (!real.length && !conflicts.has(-1) && !(e.state === "UNMERGEABLE" && (missed || leaves(e)))) {
          builds.push(at);
          fits.add(e.pullRequest.id);
        }
        if (BUILDING.has(e.state) || conflicts.has(-1)) return; // a conflict with the base is told and settled as such
        if (real.length) clashes.set(e.pullRequest.id, real.map((i) => queue[i].pullRequest.number));
        else if (!conflicts.size && !missed) clear.add(e.pullRequest.id);
      });
      log(`${repo}: ${queue.length} queued, ${pairs.length} pairs tested for conflicts in ${Math.round((now() - started) / 1000)} s, ${queue.filter((e) => clashes.has(e.pullRequest.id)).length} conflict with one ahead`);
    } finally {
      try {
        rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
      } catch {
        // A leftover clone goes with the runner.
      }
    }
  });
  return { clashes, clear, onBase, fits };
}
