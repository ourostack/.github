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
const step = (name, conclusion) => ({ name, conclusion });
// A job named after the commit it builds, as spoonjoy-apple's is.
const archive = (sha, conclusion, steps = [step("Build", conclusion)]) => ({ name: `Archive at ${sha}`, conclusion, steps });
const noMac = { name: "Launch smoke", conclusion: "cancelled", steps: [] };
const skipped = { name: `Archive`, conclusion: "skipped", steps: [] };
const tracked = (number, sha, { minute = 1, steps = [{ job: "Archive at <commit>", step: "Build" }] } = {}) =>
  ({ number, title: `Release failed: ${WORKFLOW}`, body: issueBody(REPO, WORKFLOW, 1, { sha, started: at(minute), steps }) });

// Reports `it`, given each run's jobs, and returns what it wrote.
async function report(it, { jobs = {}, issues = [], others = [], apply = true } = {}) {
  const writes = [];
  const a = {
    get: async (path) => {
      const jobsRun = /\/actions\/runs\/(\d+)\/jobs/.exec(path)?.[1];
      if (jobsRun) return { jobs: jobs[jobsRun] ?? [] };
      if (path.endsWith(`/actions/runs/${it.id}`)) return it;
      if (path.includes(`/workflows/${WORKFLOW}/runs?`)) return { total_count: others.length + 1, workflow_runs: [it, ...others] };
      if (path.includes("/issues?")) return path.includes("creator=github-actions%5Bbot%5D") ? issues : [];
      const [, from, to] = /\/compare\/(\w+)\.\.\.(\w+)$/.exec(path) ?? [];
      if (from) return { status: ORDER.indexOf(to) > ORDER.indexOf(from) ? "ahead" : "behind" };
      throw new Error(`unexpected GET ${path}`);
    },
    post: async (path, body) => void writes.push({ opened: body }),
    patch: async (path, body) => void writes.push({ number: Number(path.split("/").at(-1)), ...body }),
  };
  await reportReleaseRun(REPO, WORKFLOW, it.id, "Release ", { a, apply, log: () => {} });
  return writes;
}

test("a release that fails in its own step opens one issue, naming the commit it built and the step", async () => {
  const [{ opened }, ...rest] = await report(run(5, OLD, "failure"), { jobs: { 5: [archive(OLD, "failure"), noMac] } });
  assert.deepEqual(rest, []);
  assert.match(opened.body, new RegExp(`release of ${OLD} failed`));
  assert.match(opened.body, /`Build` failed in `Archive at <commit>`/);
  assert.match(opened.body, /actions\/runs\/5/);
  assert.deepEqual(recorded(opened.body), { sha: OLD, started: at(5), steps: [{ job: "Archive at <commit>", step: "Build" }] });
});

test("a replaced run, a job that never got a Mac, a run off main and a dry run write nothing", async () => {
  assert.deepEqual(await report(run(5, OLD, "cancelled"), { jobs: { 5: [archive(OLD, "failure")] } }), []);
  assert.deepEqual(await report(run(5, OLD, "failure"), { jobs: { 5: [archive(OLD, "success"), noMac] } }), []);
  assert.deepEqual(await report(run(5, OLD, "failure", { head_branch: "fix" }), { jobs: { 5: [archive(OLD, "failure")] } }), []);
  assert.deepEqual(await report(run(5, OLD, "failure"), { jobs: { 5: [archive(OLD, "failure")] }, apply: false }), []);
});

test("a later release that gets past the failed step closes the issue, even when another job never got a Mac", async () => {
  const closed = [{ number: 9, state: "closed", state_reason: "completed" }];
  assert.deepEqual(await report(run(5, MID, "success"), { jobs: { 5: [archive(MID, "success")] }, issues: [tracked(9, OLD)] }), closed);
  assert.deepEqual(await report(run(5, MID, "failure"), { jobs: { 5: [archive(MID, "success"), noMac] }, issues: [tracked(9, OLD)] }), closed);
});

test("a run that passed without doing the failed step closes nothing", async () => {
  for (const jobs of [[skipped], [archive(MID, "success", [step("Build", "skipped")])], []]) {
    assert.deepEqual(await report(run(5, MID, "success"), { jobs: { 5: jobs }, issues: [tracked(9, OLD)] }), []);
  }
});

test("an older commit's pass closes nothing", async () => {
  assert.deepEqual(await report(run(5, OLD, "success"), { jobs: { 5: [archive(OLD, "success")] }, issues: [tracked(9, MID)] }), []);
});

test("the same run, run again and passing, closes the issue its first try opened", async () => {
  const again = run(5, OLD, "success", { run_attempt: 2, run_started_at: at(40) });
  assert.equal((await report(again, { jobs: { 5: [archive(OLD, "success")] }, issues: [tracked(9, OLD, { minute: 5 })] }))[0].state, "closed");
});

test("a newer failure updates the open issue, and an older one leaves it", async () => {
  const [update, ...rest] = await report(run(5, MID, "failure"), { jobs: { 5: [archive(MID, "failure")] }, issues: [tracked(9, OLD)] });
  assert.deepEqual(rest, []);
  assert.equal(update.number, 9);
  assert.equal(recorded(update.body).sha, MID);
  assert.deepEqual(await report(run(5, OLD, "failure"), { jobs: { 5: [archive(OLD, "failure")] }, issues: [tracked(9, MID)] }), []);
});

test("an old release that fails again after a newer one passed opens nothing, unless that one skipped the build", async () => {
  const others = [run(8, NEW, "success")];
  const again = run(5, OLD, "failure", { run_attempt: 2, run_started_at: at(40) });
  const failed = [archive(OLD, "failure")];
  assert.deepEqual(await report(again, { jobs: { 5: failed, 8: [archive(NEW, "success")] }, others }), []);
  assert.equal((await report(again, { jobs: { 5: failed, 8: [skipped] }, others })).length, 1);
});

test("a step's name can't end the comment that records it", () => {
  const failure = { sha: OLD, started: at(1), steps: [{ job: "x --> y", step: "`<b>`" }] };
  assert.deepEqual(recorded(issueBody(REPO, WORKFLOW, 1, failure)), failure);
});

// GitHub refuses a caller at startup when it grants less than the called file's jobs ask for, and no log says why.
test("the caller README.md gives grants what the shared job asks for", () => {
  const read = (path) => readFileSync(new URL(path, import.meta.url), "utf8");
  const example = /```yaml\n(name: Report a failed release\n[\s\S]*?)```/.exec(read("./README.md"))[1];
  assert.match(example, /release-report-reusable\.yml@main/);
  assert.deepEqual(missing(asked(read("../../.github/workflows/release-report-reusable.yml")), granted(example)), []);
});
