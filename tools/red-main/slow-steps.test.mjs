import { test } from "node:test";
import assert from "node:assert/strict";
import { detect } from "./slow-steps.mjs";

const now = Date.parse("2026-12-28T12:00:00Z");
function record(id, offset, seconds, options = {}) {
  const start = now + offset * 1000;
  return {
    run: { id, path: ".github/workflows/ci.yml", created_at: new Date(start).toISOString(), html_url: `https://github.com/example/project/actions/runs/${id}` },
    attempt: options.attempt ?? 1,
    job: { name: "test", conclusion: options.job ?? "success", steps: [{
      name: options.name ?? "Checkout", conclusion: options.step ?? "success",
      started_at: new Date(start).toISOString(), completed_at: new Date(start + seconds * 1000).toISOString(),
    }] },
  };
}
const baseline = () => Array.from({ length: 10 }, (_, i) => record(i + 1, -86400 + i * 60, 6));

test("names a stall even when its job succeeds, at both thresholds", () => {
  const found = detect([...baseline(), record(20, -600, 186)], now);
  assert.equal(found.length, 1);
  assert.deepEqual(found[0].kinds, ["stall"]);
  assert.equal(found[0].median, 6);
  assert.equal(detect([...baseline(), record(20, -600, 185)], now).length, 0);
});

test("needs ten earlier samples from the same workflow and job", () => {
  assert.equal(detect([...baseline().slice(1), record(20, -600, 500)], now).length, 0);
  const other = baseline();
  other[0].job.name = "other";
  assert.equal(detect([...other, record(20, -600, 500)], now).length, 0);
  const duplicates = baseline().slice(1);
  duplicates.push({ ...duplicates[0], attempt: 2 });
  assert.equal(detect([...duplicates, record(20, -600, 500)], now).length, 0);
});

test("includes completed unsuccessful steps in the baseline", () => {
  const varied = baseline();
  for (const r of varied.slice(-2)) {
    r.job.steps[0].conclusion = "failure";
    r.job.steps[0].completed_at = new Date(Date.parse(r.job.steps[0].started_at) + 70000).toISOString();
  }
  assert.equal(detect([...varied, record(20, -600, 500)], now).length, 0);
});

test("does not use a step still running when the incident began", () => {
  const normal = baseline();
  const overlapping = record(30, -310, 250);
  const found = detect([...normal, overlapping, record(20, -300, 186)], now);
  assert.ok(found.some((event) => event.run === 20));
  const laterAttempt = record(normal[0].run.id, -310, 250, { attempt: 2 });
  assert.ok(detect([...normal, laterAttempt, record(20, -300, 186)], now).some((event) => event.run === 20));
});

test("measures the in-progress step at a timed-out job's end, but never uses it as baseline", () => {
  const failed = record(20, -300, 0, { job: "timed_out", step: "in_progress" });
  failed.job.completed_at = new Date(Date.parse(failed.job.steps[0].started_at) + 186000).toISOString();
  failed.job.steps[0].status = "in_progress";
  failed.job.steps[0].completed_at = null;
  const findings = detect([...baseline(), failed], now);
  assert.equal(findings.length, 1);
  assert.equal(findings[0].seconds, 186);
  assert.equal(findings[0].timeout, true);
});

test("does not name steps with a variable baseline", () => {
  const varied = baseline();
  varied[8].job.steps[0].completed_at = new Date(Date.parse(varied[8].job.steps[0].started_at) + 70000).toISOString();
  varied[9].job.steps[0].completed_at = new Date(Date.parse(varied[9].job.steps[0].started_at) + 70000).toISOString();
  assert.equal(detect([...varied, record(20, -600, 500)], now).length, 0);
});

test("finds a failed step on an earlier attempt which later passed", () => {
  const failed = record(20, -120, 10, { step: "failure", job: "failure" });
  const passed = record(20, -120, 10, { attempt: 2 });
  assert.deepEqual(detect([failed, passed], now)[0].kinds, ["recovered"]);
  assert.equal(detect([failed, record(21, -120, 10, { attempt: 2 })], now).length, 0);
  const future = record(20, 10, 10, { attempt: 2 });
  assert.equal(detect([failed, future], now).length, 0);
});

test("reports a recovered timeout without blaming the step marked at timeout", () => {
  const timedOut = record(20, -120, 10, { step: "failure", job: "timed_out" });
  const passed = record(20, -120, 10, { attempt: 2 });
  const found = detect([timedOut, passed], now);
  assert.equal(found.length, 1);
  assert.equal(found[0].step, "(unknown step in test)");
  assert.equal(found[0].timeout, true);
});

test("does not name a step that stayed as slow afterwards", () => {
  const stayed = Array.from({ length: 5 }, (_, i) => record(40 + i, -5000 + i * 400, 300));
  assert.equal(detect([...baseline(), record(20, -6000, 300), ...stayed], now).filter((e) => e.run === 20).length, 0);
  const cleared = Array.from({ length: 5 }, (_, i) => record(40 + i, -5000 + i * 400, 6));
  assert.equal(detect([...baseline(), record(20, -6000, 300), ...cleared], now).filter((e) => e.run === 20).length, 1);
});

test("does not name a job that only repeats another job's failure", () => {
  const attempt = (n, result) => {
    const suite = record(50, -900 + n * 200, 60, { attempt: n, job: result, step: result, name: "Run the tests" });
    const gate = record(50, -800 + n * 200, 0, { attempt: n, job: result, step: result, name: "Every check passed" });
    gate.job.name = "gate";
    for (const r of [suite, gate]) r.job.completed_at = r.job.steps[0].completed_at;
    return [suite, gate];
  };
  assert.deepEqual(detect([...attempt(1, "failure"), ...attempt(2, "success")], now).map((e) => e.step), ["Run the tests"]);
});

test("still names a job that only failed late, or a step that hangs every time", () => {
  const attempt = (n, result) => {
    const lint = record(50, -2000 + n * 700, 5, { attempt: n, job: result, step: result, name: "Lint" });
    const other = record(50, -1900 + n * 700, 480, { attempt: n, name: "Run the tests", job: result });
    other.job.name = "other";
    other.job.steps.push(record(50, -1420 + n * 700, 2, { name: "Upload", step: result }).job.steps[0]);
    for (const r of [lint, other]) r.job.completed_at = r.job.steps.at(-1).completed_at;
    return [lint, other];
  };
  assert.deepEqual(detect([...attempt(1, "failure"), ...attempt(2, "success")], now).map((e) => e.step), ["Lint", "Upload"]);
  const hung = Array.from({ length: 12 }, (_, i) => record(60 + i, -20000 + i * 1000, 600, { job: "timed_out", step: "cancelled" }));
  assert.equal(detect([...baseline(), ...hung], now).length, 12);
});

function wholeJob(id, offset, seconds, options = {}) {
  const r = record(id, offset, seconds, options);
  r.job.name = options.jobName ?? "build (platform, component)";
  r.job.completed_at = r.job.steps[0].completed_at;
  if (options.job === "timed_out") r.job.timeoutLimit = options.limit ?? 1800;
  return r;
}

test("reports repeated job timeouts near the limit, not a single hang or a cancellation", () => {
  const passing = Array.from({ length: 50 }, (_, i) => wholeJob(i + 1, -84000 + i * 900, 1560));
  const stopped = Array.from({ length: 10 }, (_, i) => wholeJob(100 + i, -20000 + i * 1200, 1800, { job: "timed_out", step: "cancelled" }));
  const cancelled = wholeJob(200, -3000, 1800, { job: "cancelled", step: "cancelled" });
  const hang = wholeJob(201, -3000, 1800, { job: "timed_out", step: "cancelled", jobName: "another job" });
  const findings = detect([...passing, ...stopped, cancelled, hang], now).filter((e) => e.kinds.includes("near-limit"));
  assert.equal(findings.length, 10);
  assert.ok(findings.every((e) => e.job === "build (platform, component)" && e.limit === 1800 && e.jobMedian === 1560));
  assert.ok(findings.every((e) => e.timeoutRuns === 10 && e.successfulRuns === 50));
  assert.ok(!findings.some((e) => e.run === 200 || e.run === 201));
});

test("near-limit findings need distinct runs, enough successes, matching workflow and limit, and no future data", () => {
  const passing = Array.from({ length: 10 }, (_, i) => wholeJob(i + 1, -50000 + i * 1000, 1440));
  const first = wholeJob(100, -5000, 1800, { job: "timed_out", step: "cancelled" });
  const second = wholeJob(101, -4000, 1800, { job: "timed_out", step: "cancelled" });
  const near = (records) => detect(records, now).filter((e) => e.kinds.includes("near-limit"));
  assert.equal(near([...passing, first]).length, 0);
  assert.equal(near([...passing, first, { ...second, run: first.run, attempt: 2 }]).length, 0);
  assert.equal(near([...passing.slice(1), first, second]).length, 0);
  assert.equal(near([...passing, first, { ...second, run: { ...second.run, path: "other.yml" } }]).length, 0);
  assert.equal(near([...passing, first, { ...second, job: { ...second.job, timeoutLimit: 3600 } }]).length, 0);
  assert.equal(near([...passing, first, wholeJob(102, -100, 1800, { job: "timed_out" })]).length, 0);
  assert.equal(near([...passing, first, second]).length, 2);
  const quick = passing.map((r) => ({ ...r, job: { ...r.job, completed_at: new Date(Date.parse(r.job.steps[0].started_at) + 1439000).toISOString() } }));
  assert.equal(near([...quick, first, second]).length, 0);
});
