#!/usr/bin/env node
// Cancels this repository's merge_group runs whose merge group is no longer in the queue. A reformed queue
// leaves the old groups' runs going, and they hold runners (macOS ones above all) that the live groups wait for.
// It runs with the repository's own GITHUB_TOKEN (actions: write), so no personal token is involved.
// Usage: GH_TOKEN=... GITHUB_REPOSITORY=owner/name node cancel.mjs [--dry-run]
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";

// The ways a run can be unfinished and still take a machine later. A pending one waits for its concurrency group.
const UNFINISHED = ["queued", "in_progress", "pending"];
const QUEUE = "gh-readonly-queue/";
const ENTRIES = `query($o:String!,$n:String!,$b:String!,$after:String){repository(owner:$o,name:$n){mergeQueue(branch:$b){entries(first:100,after:$after){totalCount pageInfo{hasNextPage endCursor} nodes{id headCommit{oid} pullRequest{number}}}}}}`;

const SECOND = 1000;
// The job is stopped after 6 minutes, and getting ready can take two of them.
const TIME = 150 * SECOND;
// How long GitHub can go on listing a run that was just forced to stop.
const STILL_LISTED = 6 * SECOND;
// By then a group's entry names its commit. Before that, only a missing branch shows that a group left.
const SETTLED = 300 * SECOND;
// How many it stops before it looks again, so a cleanup that starts meanwhile gets a share.
const AT_ONCE = 20;
// The part of the repository's hourly API allowance this leaves for its other workflows.
const RESERVE = 0.2;

export function gh(args) {
  return execFileSync("gh", args, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024, timeout: 20 * SECOND });
}

const refusal = (err) => String(err.stderr || err.message).trim().split("\n")[0];
const spent = (err) => /rate limit/i.test(refusal(err));
const finished = (err) => /run that is completed/.test(refusal(err));
const stopping = (err) => /run that is not in progress/.test(refusal(err));
const passing = (err) => /HTTP 5\d\d|something went wrong|stream error|timed? ?out|connection|connecting|connect:|TLS|\bEOF\b|no such host/i.test(refusal(err));
const denied = (err) => /HTTP 40[13]/.test(refusal(err)) && !spent(err);

const described = (r, repo) => `${repo} run ${r.id} (${r.name}) for ${r.head_branch}`;

// The ordinary cancel, for tools/orphan-runs/closed-pr.mjs.
export function cancelRuns(runs, { repo, why, dryRun, call, log }) {
  let cancelled = 0;
  let failed = 0;
  for (const r of runs) {
    const what = described(r, repo);
    if (dryRun) {
      log(`would cancel ${what}: ${why}`);
      continue;
    }
    try {
      call(["api", "-X", "POST", `repos/${repo}/actions/runs/${r.id}/cancel`]);
      cancelled++;
      log(`cancelled ${what}: ${why}`);
    } catch (err) {
      const reason = refusal(err);
      // It finished after it was listed, or another cleanup is already cancelling it, so there is nothing left to cancel.
      if (finished(err)) {
        log(`${what} had already finished`);
        continue;
      }
      if (stopping(err)) {
        log(`${what} is already stopping`);
        continue;
      }
      failed++;
      log(`::error title=cancel failed::${what}: ${reason}`);
    }
  }
  return { cancelled, failed };
}

// gh-readonly-queue/<branch the queue is for>/pr-<number>-<commit>
const groupOf = (r) => /^gh-readonly-queue\/(.+)\/pr-(\d+)-[^/]*$/.exec(r.head_branch ?? "");

// The runs whose group is gone. GitHub makes a branch for each group before its runs and deletes it when the group leaves, but
// now and then it never does. So a run also counts once its queue's whole list has no entry for it. `entries` has that list for
// each queue that could be read, and a queue it lacks proves nothing.
export function orphanRuns(runs, branches, entries = new Map(), now = Date.now()) {
  const live = new Set(branches.map((b) => `${b.ref} ${b.object.sha}`));
  return runs.filter((r) => {
    if (!r.head_branch?.startsWith(QUEUE)) return false;
    if (!live.has(`refs/heads/${r.head_branch} ${r.head_sha}`)) return true;
    const [, queue, number] = groupOf(r) ?? [];
    const listed = entries.get(queue);
    return Boolean(listed) && now - Date.parse(r.created_at) > SETTLED
      && !listed.some((e) => e.headCommit?.oid === r.head_sha || (!e.headCommit && e.pullRequest?.number === Number(number)));
  });
}

// Which of the cleanups running now take a run: each ranks them the same way without asking the others, and a wider look lets the
// next in line take over from one that died.
const rank = (helper, run) => createHash("sha256").update(`${helper} ${run}`).digest("hex");
export function mine(runs, { self, helpers, width }) {
  const first = (r) => helpers.map((h) => [rank(h, r.id), h]).sort(([a], [b]) => (a < b ? -1 : 1)).slice(0, width).some(([, h]) => h === self);
  return runs.filter(first).map((r) => [rank(self, r.id), r]).sort(([a], [b]) => (a < b ? -1 : 1)).map(([, r]) => r);
}

const pause = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

// self: the ID of the workflow run this is in, which it must not stop. path: its workflow's file, by which it knows the others.
export async function run({ repo, dryRun = false, call = gh, log = console.log, self, path, now = Date.now, sleep = pause }) {
  const [owner, name] = repo.split("/");
  const me = Number(self) || 0;
  const tried = new Set([me]);
  const sum = { cancelled: 0, failed: 0 };
  const until = now() + TIME;
  const late = () => now() >= until;
  const warned = new Set();
  const once = (line) => { if (!warned.has(line)) warned.add(line), log(line); };
  const read = async (args) => JSON.parse(await call(["api", ...args]));

  // GitHub lists the newest first. A run that starts meanwhile pushes others onto the next page, so one can turn up twice. One
  // that ends pulls others onto a page already read, and looking again finds those.
  const unfinished = async () => {
    const found = new Map();
    for (const status of UNFINISHED) {
      for (let page = 1; !late(); page++) {
        const { workflow_runs: runs = [], total_count: total = 0 } = await read([`repos/${repo}/actions/runs?event=merge_group&status=${status}&per_page=100&page=${page}`]);
        for (const r of runs) found.set(r.id, { ...r, status });
        if (runs.length === 0 || page * 100 >= total) break;
      }
    }
    return [...found.values()];
  };

  // Every entry of a queue, or null when the answer isn't whole.
  const entriesOf = async (queue) => {
    const found = new Map();
    for (let after; ;) {
      const { data } = await read(["graphql", "-f", `query=${ENTRIES}`, "-f", `o=${owner}`, "-f", `n=${name}`, "-f", `b=${queue}`, ...(after ? ["-f", `after=${after}`] : [])]);
      const entries = data?.repository?.mergeQueue?.entries;
      if (!Array.isArray(entries?.nodes) || entries.nodes.some((e) => !e?.id)) return null;
      for (const e of entries.nodes) found.set(e.id, e);
      if (!entries.pageInfo.hasNextPage) return found.size === entries.totalCount ? [...found.values()] : null;
      after = entries.pageInfo.endCursor;
    }
  };

  const look = async () => {
    // Runs first, groups second: read the other way round, a group made in between has a run but no branch and no entry.
    const runs = await unfinished();
    const branches = await read([`repos/${repo}/git/matching-refs/heads/${QUEUE}`]);
    const gone = new Set(orphanRuns(runs, branches, new Map(), now()));
    const entries = new Map();
    for (const queue of new Set(runs.filter((r) => !gone.has(r) && now() - Date.parse(r.created_at) > SETTLED).map((r) => groupOf(r)?.[1]).filter(Boolean))) {
      try {
        const listed = await entriesOf(queue);
        if (listed) entries.set(queue, listed);
      } catch (err) {
        if (spent(err)) throw err;
        once(`::warning title=queue not read::${repo}'s queue for ${queue}: ${refusal(err)}. Runs of a group whose branch is still there are left alone.`);
      }
    }
    const file = path ?? runs.find((r) => r.id === me)?.path;
    const helpers = [...new Set([me, ...runs.filter((r) => file && r.status === "in_progress" && r.path === file).map((r) => r.id)])];
    return { left: orphanRuns(runs, branches, entries, now()).filter((r) => !tried.has(r.id)), helpers };
  };

  // A cancelled run still runs its `if: always()` jobs, so it waits for a machine to run them on. Force-cancel skips those.
  // Where GitHub refuses to force it, the ordinary cancel does what it can.
  const stop = async (id) => {
    let refused;
    try {
      return await call(["api", "-X", "POST", `repos/${repo}/actions/runs/${id}/force-cancel`]);
    } catch (err) {
      if (spent(err) || finished(err) || passing(err)) throw err;
      refused = err;
    }
    try {
      return await call(["api", "-X", "POST", `repos/${repo}/actions/runs/${id}/cancel`]);
    } catch (err) {
      // Trouble on the second try doesn't unsay that this token may not.
      throw denied(refused) && !finished(err) ? refused : err;
    }
  };

  const cancel = async (r) => {
    const what = described(r, repo);
    try {
      await stop(r.id);
      sum.cancelled++;
      log(`cancelled ${what}: its merge group is gone`);
    } catch (err) {
      if (spent(err)) throw err;
      // It finished after it was listed, or another cleanup is already cancelling it, so there is nothing left to cancel.
      if (finished(err)) log(`${what} had already finished`);
      else if (stopping(err)) log(`${what} is already stopping`);
      else if (passing(err)) log(`::warning title=cancel failed::${what}: ${refusal(err)}. The next cleanup tries again.`);
      else {
        sum.failed++;
        log(`::error title=cancel failed::${what}: ${refusal(err)}`);
      }
    }
  };

  // Asking costs nothing. No answer is no reason to stop.
  const running = async () => {
    try {
      const { limit, remaining } = (await read(["rate_limit"])).resources.core;
      return remaining > limit * RESERVE;
    } catch {
      return true;
    }
  };

  const clear = async () => {
    for (let width = 1; ;) {
      if (!await running()) return "the rest of this hour's API allowance is left for other workflows";
      const { left, helpers } = await look();
      if (dryRun) {
        for (const r of left) log(`would cancel ${described(r, repo)}: its merge group is gone`);
        return "";
      }
      if (left.length === 0) return late() ? "its time was up before it had read every run" : "";
      const share = mine(left, { self: me, helpers, width });
      for (const [i, r] of share.slice(0, AT_ONCE).entries()) {
        if (late()) return `its time was up, with ${left.length - i} dropped run${left.length - i === 1 ? "" : "s"} to go`;
        tried.add(r.id);
        await cancel(r);
      }
      if (share.length <= AT_ONCE) width *= 2;
      if (helpers.length > 1) await sleep(STILL_LISTED);
      if (late()) return "its time was up";
    }
  };

  // The next cleanup does the same work, so a spent API allowance or GitHub's own trouble only warns: a red check here reads as
  // the queued pull request's own failure. What was refused before that still fails it.
  let why;
  try {
    why = await clear();
  } catch (err) {
    if (!spent(err) && !passing(err)) throw err;
    why = refusal(err);
  }
  if (why) log(`::warning title=stopped early::The next cleanup goes on from here: ${why}`);
  log(`${sum.cancelled} orphaned merge-group run${sum.cancelled === 1 ? "" : "s"} cancelled.`);
  return sum;
}

if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href) {
  const { GITHUB_REPOSITORY: repo, GITHUB_RUN_ID: self, GITHUB_WORKFLOW_REF: ref } = process.env;
  if (!repo) throw new Error("GITHUB_REPOSITORY is not set");
  const path = ref?.split("@")[0].slice(repo.length + 1);
  if ((await run({ repo, self, path, dryRun: process.argv.includes("--dry-run") })).failed > 0) process.exitCode = 1;
}
