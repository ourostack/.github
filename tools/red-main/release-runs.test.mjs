import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { asked, granted, missing } from "./callers.mjs";
import { issueBody, recorded, reportReleaseRun } from "./release-runs.mjs";

const [OLD, MID, NEW] = ["a", "b", "c"].map((c) => c.repeat(40));
const ORDER = [OLD, MID, NEW];
const REPO = "example/app";
const WORKFLOW = "release.yml";
const at = (minute) => `2026-12-28T11:${String(minute).padStart(2, "0")}:00Z`;
const run = (id, sha, conclusion, extra = {}) => ({
  id, name: `Release ${sha}`, event: "workflow_run", head_branch: "main", head_sha: "f".repeat(40), path: `.github/workflows/${WORKFLOW}`,
  status: "completed", conclusion, created_at: at(id), run_started_at: at(id), ...extra,
});
const step = (name, conclusion) => ({ name, status: "completed", conclusion });
// A job named after the commit it builds, as spoonjoy-apple's is.
const archive = (sha, conclusion, steps = [step("Build", conclusion)]) => ({ name: `Archive at ${sha}`, conclusion, steps });
const noMac = { name: "Launch smoke", conclusion: "cancelled", steps: [] };
const skipped = { name: `Archive`, conclusion: "skipped", steps: [] };
const failure = (sha, { minute = 1, job = "Archive at <commit>", step = "Build" } = {}) => ({ job, step, sha, run: 1, started: at(minute) });
const tracked = (number, ...failures) => ({ number, title: `Release failed: ${WORKFLOW}`, body: issueBody(REPO, WORKFLOW, failures) });
const feel = (sha, conclusion) => ({ name: `Feel at ${sha}`, conclusion, steps: [step("Tests", conclusion)] });
const publish = { name: "Publish", conclusion: "success", steps: [step("Publish it", "success")] };

// Reports `it`, given each run's jobs, and returns what it wrote.
async function report(it, { jobs = {}, issues = [], others = [], notes = {}, apply = true, branch = "main" } = {}) {
  const writes = [];
  const a = {
    get: async (path) => {
      if (path === `/repos/${REPO}`) return { default_branch: branch };
      const jobsRun = /\/actions\/runs\/(\d+)\/jobs/.exec(path)?.[1];
      if (jobsRun) return { jobs: jobs[jobsRun] ?? [] };
      const noted = /\/check-runs\/(\d+)\/annotations/.exec(path)?.[1];
      if (noted) return notes[noted] ?? [];
      if (path.endsWith(`/actions/runs/${it.id}`)) return it;
      if (path.includes(`/workflows/${WORKFLOW}/runs?`)) {
        const runs = [it, ...others].filter((r) => r.head_branch === new URLSearchParams(path.split("?")[1]).get("branch"));
        return { total_count: runs.length, workflow_runs: runs };
      }
      if (path.includes("/issues?")) return path.includes("creator=github-actions%5Bbot%5D") ? issues : [];
      const [, from, to] = /\/compare\/(\w+)\.\.\.(\w+)$/.exec(path) ?? [];
      if (from) return { status: ORDER.indexOf(to) > ORDER.indexOf(from) ? "ahead" : "behind" };
      throw new Error(`unexpected GET ${path}`);
    },
    post: async (path, body) => void writes.push({ opened: body }),
    patch: async (path, body) => void writes.push({ number: Number(path.split("/").at(-1)), ...body }),
  };
  await reportReleaseRun(REPO, WORKFLOW, it.id, "Release ", "Publish it", { a, apply, log: () => {} });
  return writes;
}

test("a release that fails in its own step opens one issue, naming the commit it built and the step", async () => {
  const [{ opened }, ...rest] = await report(run(5, OLD, "failure"), { jobs: { 5: [archive(OLD, "failure"), noMac] } });
  assert.deepEqual(rest, []);
  assert.match(opened.body, new RegExp(`building ${OLD}: `));
  assert.match(opened.body, /`Build` failed in `Archive at <commit>`, building/);
  assert.match(opened.body, /actions\/runs\/5/);
  assert.deepEqual(recorded(opened.body), [{ ...failure(OLD, { minute: 5 }), run: 5 }]);
});

test("a replaced run, a job that never got a Mac, a run off main and a dry run write nothing", async () => {
  assert.deepEqual(await report(run(5, OLD, "cancelled"), { jobs: { 5: [archive(OLD, "failure")] } }), []);
  assert.deepEqual(await report(run(5, OLD, "failure"), { jobs: { 5: [archive(OLD, "success"), noMac] } }), []);
  assert.deepEqual(await report(run(5, OLD, "failure", { head_branch: "fix" }), { jobs: { 5: [archive(OLD, "failure")] } }), []);
  assert.deepEqual(await report(run(5, OLD, "failure"), { jobs: { 5: [archive(OLD, "failure")] }, apply: false }), []);
});

test("a later release that gets past the failed step closes the issue, even when another job never got a Mac", async () => {
  const closed = [{ number: 9, state: "closed", state_reason: "completed" }];
  assert.deepEqual(await report(run(5, MID, "success"), { jobs: { 5: [archive(MID, "success")] }, issues: [tracked(9, failure(OLD))] }), closed);
  assert.deepEqual(await report(run(5, MID, "failure"), { jobs: { 5: [archive(MID, "success"), noMac] }, issues: [tracked(9, failure(OLD))] }), closed);
});

test("in a repository that lands on another branch, that branch's releases are main's (#1283)", async () => {
  const ours = (id, sha, conclusion) => run(id, sha, conclusion, { head_branch: "ouro" });
  const failed = { jobs: { 5: [archive(OLD, "failure")], 6: [archive(MID, "success")] }, branch: "ouro" };
  assert.equal((await report(ours(5, OLD, "failure"), failed)).length, 1);
  assert.deepEqual(await report(ours(5, OLD, "failure"), { ...failed, others: [ours(6, MID, "success")] }), [], "a later one got past it");
  assert.equal((await report(ours(5, OLD, "failure"), { ...failed, others: [run(6, MID, "success")] })).length, 1, "one on a side branch doesn't count");
  assert.deepEqual(await report(run(5, OLD, "failure"), failed), []);
});

test("a run that passed without doing the failed step closes nothing", async () => {
  for (const jobs of [[skipped], [archive(MID, "success", [step("Build", "skipped")])], []]) {
    assert.deepEqual(await report(run(5, MID, "success"), { jobs: { 5: jobs }, issues: [tracked(9, failure(OLD))] }), []);
  }
});

test("an older commit's pass closes nothing", async () => {
  assert.deepEqual(await report(run(5, OLD, "success"), { jobs: { 5: [archive(OLD, "success")] }, issues: [tracked(9, failure(MID))] }), []);
});

test("the same run, run again and passing, closes the issue its first try opened", async () => {
  const again = run(5, OLD, "success", { run_attempt: 2, run_started_at: at(40) });
  assert.equal((await report(again, { jobs: { 5: [archive(OLD, "success")] }, issues: [tracked(9, failure(OLD, { minute: 5 }))] }))[0].state, "closed");
});

test("a newer failure updates the open issue, and an older one leaves it", async () => {
  const [update, ...rest] = await report(run(5, MID, "failure"), { jobs: { 5: [archive(MID, "failure")] }, issues: [tracked(9, failure(OLD))] });
  assert.deepEqual(rest, []);
  assert.equal(update.number, 9);
  assert.equal(recorded(update.body)[0].sha, MID);
  assert.deepEqual(await report(run(5, OLD, "failure"), { jobs: { 5: [archive(OLD, "failure")] }, issues: [tracked(9, failure(MID))] }), []);
});

test("an old release that fails again after a newer one passed opens nothing, unless that one skipped the build", async () => {
  const others = [run(8, NEW, "success")];
  const again = run(5, OLD, "failure", { run_attempt: 2, run_started_at: at(40) });
  const failed = [archive(OLD, "failure")];
  assert.deepEqual(await report(again, { jobs: { 5: failed, 8: [archive(NEW, "success")] }, others }), []);
  assert.equal((await report(again, { jobs: { 5: failed, 8: [skipped] }, others })).length, 1);
});

test("a failed step stays on the issue through a newer, different failure, until a release passes it", async () => {
  const [update] = await report(run(5, MID, "failure"), { jobs: { 5: [feel(MID, "failure")] }, issues: [tracked(9, failure(OLD))] });
  const both = recorded(update.body);
  assert.deepEqual(both.map((f) => f.step), ["Build", "Tests"]);
  // Feel passes and the archive never gets a Mac: the build is still broken.
  const [half] = await report(run(6, NEW, "failure"), { jobs: { 6: [feel(NEW, "success"), noMac] }, issues: [tracked(9, ...both)] });
  assert.deepEqual(recorded(half.body).map((f) => f.step), ["Build"]);
});

test("a release that passed and published closes a failure in a job that runs only as a second try", async () => {
  const issues = [tracked(9, failure(OLD, { job: "Feel, on a fresh runner", step: "Tests" }))];
  assert.equal((await report(run(5, MID, "success"), { jobs: { 5: [publish] }, issues }))[0].state, "closed");
  assert.deepEqual(await report(run(5, MID, "failure"), { jobs: { 5: [publish, noMac] }, issues }), []);
});

test("a job that may fail in a release that passed, and a release started by hand, open nothing", async () => {
  assert.deepEqual(await report(run(5, OLD, "success"), { jobs: { 5: [archive(OLD, "failure"), publish] } }), []);
  assert.deepEqual(await report(run(5, OLD, "failure", { event: "workflow_dispatch" }), { jobs: { 5: [archive(OLD, "failure")] } }), []);
});

test("a build that ran until its time limit opens an issue, and one that was stopped or whose Mac died doesn't", async () => {
  const ended = (last) => ({ 5: [{ ...archive(OLD, "cancelled", [step("Setup", "success"), last]), id: 70, runner_name: "Mac" }] });
  const closed = ended(step("Build", "cancelled"));
  const notes = { 70: [{ message: "The job has exceeded the maximum execution time of 1h0m0s" }] };
  // GitHub ends the run as cancelled when the time limit is all that went wrong.
  for (const conclusion of ["cancelled", "failure"]) {
    const [{ opened }] = await report(run(5, OLD, conclusion), { jobs: closed, notes });
    assert.deepEqual(recorded(opened.body).map((f) => f.step), ["Build"]);
    assert.deepEqual(await report(run(5, OLD, conclusion), { jobs: closed, notes: { 70: [{ message: "The operation was canceled." }] } }), []);
    assert.deepEqual(await report(run(5, OLD, conclusion), { jobs: ended({ name: "Build", status: "in_progress", conclusion: null }), notes }), []);
  }
});

test("a step's name can't end the comment that records it", () => {
  const failures = [failure(OLD, { job: "x --> y", step: "`<b>`" })];
  assert.deepEqual(recorded(issueBody(REPO, WORKFLOW, failures)), failures);
});

// GitHub refuses a caller at startup when it grants less than the called file's jobs ask for, and no log says why.
test("the caller README.md gives grants what the shared job asks for", () => {
  const read = (path) => readFileSync(new URL(path, import.meta.url), "utf8");
  const example = /```yaml\n(name: Report a failed release\n[\s\S]*?)```/.exec(read("./README.md"))[1];
  assert.match(example, /release-report-reusable\.yml@main/);
  assert.deepEqual(missing(asked(read("../../.github/workflows/release-report-reusable.yml")), granted(example)), []);
});
