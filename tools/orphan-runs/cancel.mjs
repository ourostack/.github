#!/usr/bin/env node
// Cancels this repository's merge_group runs whose merge group is no longer in the queue. A reformed queue
// leaves the old groups' runs going, and they hold runners (macOS ones above all) that the live groups wait for.
// It runs with the repository's own GITHUB_TOKEN (actions: write), so no personal token is involved.
// Usage: GH_TOKEN=... GITHUB_REPOSITORY=owner/name node cancel.mjs [--dry-run]
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";

// The ways a run can be unfinished and still take a machine later. A pending one waits for its concurrency group.
const UNFINISHED = ["in_progress", "queued", "pending"];
const QUEUE = "gh-readonly-queue/";
// An entry in one of these states has no group of its own.
const NO_GROUP = ["QUEUED", "UNMERGEABLE"];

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
// How many cleanups to allow for before the first list says how many there are. A queue here builds up to 15 groups at once.
const PROBABLY = 25;

export function gh(args, options) {
  return execFileSync("gh", args, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024, ...options });
}
const inTime = (args) => gh(args, { timeout: 20 * SECOND });

const refusal = (err) => String(err.stderr || err.message).trim().split("\n")[0];
const spent = (err) => /rate limit/i.test(refusal(err));
const finished = (err) => /run that is completed/.test(refusal(err));
const stopping = (err) => /run that is not in progress/.test(refusal(err));
const passing = (err) => /HTTP 5\d\d|something went wrong|stream error|timed? ?out|connection|connecting|connect:|TLS|\bEOF\b|no such host/i.test(refusal(err));
const saved = (err) => err.message === SAVED;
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
const pullOf = (r) => Number(/\/pr-(\d+)-[^/]*$/.exec(r.head_branch ?? "")?.[1]);
const age = (r, now) => now - Date.parse(r.created_at);

// The runs whose group is gone. GitHub makes a branch for each group before its runs and deletes it when the group leaves, but
// now and then it never does. So a settled run also counts once its pull request's place in the queue shows that this group isn't
// its group. `entries` has that place for each pull request that could be asked about: null when it isn't in the queue.
export function orphanRuns(runs, branches, entries = new Map(), now = Date.now()) {
  const live = new Set(branches.map((b) => `${b.ref} ${b.object.sha}`));
  return runs.filter((r) => {
    if (!r.head_branch?.startsWith(QUEUE)) return false;
    if (!live.has(`refs/heads/${r.head_branch} ${r.head_sha}`)) return true;
    const entry = entries.get(pullOf(r));
    if (entry === undefined || age(r, now) <= SETTLED) return false;
    if (!entry || NO_GROUP.includes(entry.state)) return entry?.headCommit?.oid !== r.head_sha;
    if (entry.headCommit) return entry.headCommit.oid !== r.head_sha;
    // It has a group whose commit GitHub doesn't name yet. A pull request has one group at a time, so only an older one is gone.
    return runs.some((o) => pullOf(o) === pullOf(r) && o.head_sha !== r.head_sha && age(r, now) - age(o, now) > SETTLED);
  });
}

// Which of the cleanups running now take a run: each ranks them the same way without asking the others, and a wider look lets the
// next in line take over from one that died.
const rank = (helper, run) => createHash("sha256").update(`${helper} ${run}`).digest("hex");
export function mine(runs, { self, helpers, width }) {
  const first = (r) => helpers.map((h) => [rank(h, r.id), h]).sort(([a], [b]) => (a < b ? -1 : 1)).slice(0, width).some(([, h]) => h === self);
  return runs.filter(first).map((r) => [rank(self, r.id), r]).sort(([a], [b]) => (a < b ? -1 : 1)).map(([, r]) => r);
}

const SAVED = "the rest of this hour's API allowance is left for other workflows";

const pause = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

// self: the ID of the workflow run this is in, which it must not stop. path: its workflow's file, by which it knows the others.
// keep: the workflow files whose push uses what their merge-group run built, such as rust-v2-release.yml.
export async function run({ repo, keep = [], dryRun = false, call = inTime, log = console.log, self, path, now = Date.now, sleep = pause }) {
  const [owner, name] = repo.split("/");
  const me = Number(self) || 0;
  const tried = new Set([me]);
  const sum = { cancelled: 0, failed: 0 };
  const until = now() + TIME;
  const late = () => now() >= until;
  const warned = new Set();
  const once = (line) => { if (!warned.has(line)) warned.add(line), log(line); };
  const read = async (args) => JSON.parse(await call(["api", ...args]));

  // Every request that counts is paid for here. Asking what is left costs nothing, so each cleanup asks again every few requests, and
  // sooner the less there is, so that all of them together can't use what the last answer left them.
  let cleanups = PROBABLY;
  let paid = 0;
  const pay = async () => {
    if (paid === 0) {
      paid = 5;
      try {
        const { limit, remaining } = (await read(["rate_limit"])).resources.core;
        paid = Math.min(paid, Math.floor((remaining - limit * RESERVE) / (2 * cleanups)));
      } catch {
        // No answer is no reason to stop.
      }
      if (paid < 1) {
        paid = 0;
        throw new Error(SAVED);
      }
    }
    paid--;
  };
  const list = async (path) => (await pay(), read([path]));
  const post = async (path) => (await pay(), call(["api", "-X", "POST", path]));

  // GitHub lists the newest first. A run that starts meanwhile pushes others onto the next page, so one can turn up twice. One
  // that ends pulls others onto a page already read, and looking again finds those.
  const unfinished = async () => {
    const found = new Map();
    for (const status of UNFINISHED) {
      if (status !== UNFINISHED[0]) cleanups = helpers([...found.values()]).length;
      for (let page = 1; !late(); page++) {
        const { workflow_runs: runs = [], total_count: total = 0 } = await list(`repos/${repo}/actions/runs?event=merge_group&status=${status}&per_page=100&page=${page}`);
        for (const r of runs) found.set(r.id, { ...r, status });
        if (runs.length === 0 || page * 100 >= total) break;
      }
    }
    return [...found.values()];
  };

  // Each pull request's place in the queue, asked for by its number: a list of the queue moves while it is read.
  const places = async (numbers) => {
    const entries = new Map();
    for (let i = 0; i < numbers.length; i += 50) {
      const some = numbers.slice(i, i + 50);
      const asked = some.map((n) => `p${n}: pullRequest(number: ${n}) { mergeQueueEntry { state headCommit { oid } } }`).join(" ");
      try {
        const { data } = await read(["graphql", "-f", `query={ repository(owner: "${owner}", name: "${name}") { ${asked} } }`]);
        for (const n of some) if (data?.repository?.[`p${n}`]) entries.set(n, data.repository[`p${n}`].mergeQueueEntry);
      } catch (err) {
        // GraphQL has an allowance of its own, so runs whose branch is gone can still be stopped once it is spent.
        once(`::warning title=queue not read::${repo}: ${refusal(err)}. Runs of a group whose branch is still there are left alone.`);
      }
    }
    return entries;
  };

  // The cleanups running now, this one among them.
  const helpers = (runs) => {
    const file = path ?? runs.find((r) => r.id === me)?.path;
    return [...new Set([me, ...runs.filter((r) => file && r.status === "in_progress" && r.path === file).map((r) => r.id)])];
  };

  // A group that landed is gone from the queue as well, and then its commit's push may wait for what the group's run still builds:
  // ouroboros publishes a release from it. So a run stays when its workflow also ran for that commit as a push. That run can take
  // a moment to be there, so it stays as well while the commit is the branch's newest. Not every landed commit: of several that land
  // together only the last has a push, and the others would hold machines for nothing.
  const kept = new Set();
  const landed = async (r) => {
    if (kept.has(r.id)) return true;
    if (!keep.includes(r.path?.split("/").at(-1))) return false;
    try {
      const { workflow_runs: pushes = [] } = await list(`repos/${repo}/actions/workflows/${r.workflow_id}/runs?event=push&head_sha=${r.head_sha}&per_page=1`);
      const branch = r.head_branch.slice(QUEUE.length).replace(/\/pr-\d+-[^/]*$/, "");
      if (pushes.length === 0 && (await list(`repos/${repo}/git/ref/heads/${branch}`)).object?.sha !== r.head_sha) return false;
      log(`left ${described(r, repo)}: its commit landed, and its push may use what this builds`);
    } catch (err) {
      if (saved(err) || spent(err)) throw err;
      log(`::warning title=run left alone::${described(r, repo)}: ${refusal(err)}. The next cleanup asks again.`);
    }
    kept.add(r.id);
    return true;
  };

  const look = async () => {
    // Runs first, groups second: read the other way round, a group made in between has a run but no branch and no place.
    const runs = await unfinished();
    const branches = await list(`repos/${repo}/git/matching-refs/heads/${QUEUE}`);
    const gone = new Set(orphanRuns(runs, branches, new Map(), now()));
    const unsure = runs.filter((r) => r.head_branch?.startsWith(QUEUE) && !gone.has(r) && age(r, now()) > SETTLED);
    const entries = await places([...new Set(unsure.map(pullOf).filter(Boolean))]);
    const left = [];
    for (const r of orphanRuns(runs, branches, entries, now())) if (!tried.has(r.id) && !late() && !await landed(r)) left.push(r);
    return { left, all: helpers(runs) };
  };

  // A cancelled run still runs its `if: always()` jobs, so it waits for a machine to run them on. Force-cancel skips those.
  // Where GitHub refuses to force it, the ordinary cancel does what it can.
  const stop = async (id) => {
    let refused;
    try {
      return await post(`repos/${repo}/actions/runs/${id}/force-cancel`);
    } catch (err) {
      if (saved(err) || spent(err) || finished(err) || passing(err)) throw err;
      refused = err;
    }
    try {
      return await post(`repos/${repo}/actions/runs/${id}/cancel`);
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
      if (saved(err) || spent(err)) throw err;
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

  const clear = async () => {
    for (let width = 1; ;) {
      const { left, all } = await look();
      if (dryRun) {
        for (const r of left) log(`would cancel ${described(r, repo)}: its merge group is gone`);
        return "";
      }
      if (left.length === 0) return late() ? "its time was up before it had read every run" : "";
      const share = mine(left, { self: me, helpers: all, width });
      for (const [i, r] of share.slice(0, AT_ONCE).entries()) {
        if (late()) return `its time was up, with ${left.length - i} dropped run${left.length - i === 1 ? "" : "s"} to go`;
        tried.add(r.id);
        await cancel(r);
      }
      if (share.length <= AT_ONCE) width *= 2;
      if (all.length > 1) await sleep(STILL_LISTED);
      if (late()) return "its time was up";
    }
  };

  // The next cleanup does the same work, so a spent API allowance or GitHub's own trouble only warns: a red check here reads as
  // the queued pull request's own failure. What was refused before that still fails it.
  let why;
  try {
    why = await clear();
  } catch (err) {
    if (!saved(err) && !spent(err) && !passing(err)) throw err;
    why = refusal(err);
  }
  if (why) log(`::warning title=stopped early::The next cleanup goes on from here: ${why}`);
  log(`${sum.cancelled} orphaned merge-group run${sum.cancelled === 1 ? "" : "s"} cancelled.`);
  return sum;
}

if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href) {
  const { GITHUB_REPOSITORY: repo, GITHUB_RUN_ID: self, GITHUB_WORKFLOW_REF: ref, KEEP_LANDED = "" } = process.env;
  const keep = KEEP_LANDED.split(/[\s,]+/).filter(Boolean);
  if (!repo) throw new Error("GITHUB_REPOSITORY is not set");
  const path = ref?.split("@")[0].slice(repo.length + 1);
  if ((await run({ repo, self, path, keep, dryRun: process.argv.includes("--dry-run") })).failed > 0) process.exitCode = 1;
}
