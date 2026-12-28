import assert from "node:assert/strict";
import { test } from "node:test";
import { reportReleaseRun, releaseFailureSteps, releaseSha } from "./release-runs.mjs";

const SHA_A = "a".repeat(40);
const SHA_B = "b".repeat(40);
const REPO = "example/app";
const WORKFLOW = "release.yml";
const PREFIX = "Release ";
const marker = `<!-- red-main release ${REPO} ${WORKFLOW} -->`;
const run = (id, sha, conclusion, extra = {}) => ({
  id,
  name: `${PREFIX}${sha}`,
  event: "workflow_run",
  head_branch: "main",
  head_sha: "f".repeat(40),
  path: `.github/workflows/${WORKFLOW}`,
  status: "completed",
  conclusion,
  created_at: `2026-12-28T11:${String(id).padStart(2, "0")}:00Z`,
  html_url: `https://github.com/${REPO}/actions/runs/${id}`,
  ...extra,
});
const failedJobs = [{ name: "Archive", conclusion: "failure", steps: [
  { name: "Build Release", conclusion: "failure" },
  { name: "Upload", conclusion: "cancelled" },
] }];
const issue = (number, sha, extra = {}) => ({
  number,
  title: `Release build failed: ${WORKFLOW}`,
  body: `Built commit: \`${sha}\`\n${marker}`,
  created_at: "2026-12-28T10:00:00Z",
  ...extra,
});
const apiFor = (runInfo, { jobs = [], issues = [], successes = [], comparisons = {} } = {}) => {
  const calls = [];
  const a = {
    calls,
    get: async (path) => {
      calls.push(["get", path]);
      if (path === `/repos/${REPO}/actions/runs/${runInfo.id}`) return runInfo;
      if (path.includes("/actions/workflows/")) return { total_count: successes.length, workflow_runs: successes };
      if (path.includes("/issues?")) return issues;
      const compare = /\/compare\/([0-9a-f]{40})\.\.\.([0-9a-f]{40})/.exec(path);
      if (compare) return { status: comparisons[`${compare[1]}...${compare[2]}`] ?? "behind" };
      throw new Error(`unexpected GET ${path}`);
    },
    post: async (path, body) => {
      calls.push(["post", path, body]);
      const made = { number: 9, title: body.title, body: body.body };
      issues.push(made);
      return made;
    },
    patch: async (path, body) => {
      calls.push(["patch", path, body]);
      const existing = issues.find((entry) => path.endsWith(`/${entry.number}`));
      Object.assign(existing, body);
      return existing;
    },
  };
  return { a, calls, getJobs: async () => jobs };
};
const inspect = (runInfo, options = {}) => {
  const fake = apiFor(runInfo, options);
  return reportReleaseRun(REPO, WORKFLOW, runInfo.id, PREFIX, { a: fake.a, getJobs: fake.getJobs }).then(() => fake);
};

test("releaseSha reads the built commit from the run name, not head_sha", () => {
  assert.equal(releaseSha(`${PREFIX}${SHA_A}`, PREFIX), SHA_A);
  assert.equal(releaseSha(`${PREFIX}main`, PREFIX), null);
  assert.equal(releaseSha(`Other ${SHA_A}`, PREFIX), null);
});

test("releaseFailureSteps reports only actual failed steps", () => {
  assert.deepEqual(releaseFailureSteps(failedJobs), [{ job: "Archive", step: "Build Release" }]);
  assert.deepEqual(releaseFailureSteps([{ name: "Mac build", conclusion: "cancelled", steps: [] }]), []);
});

test("a failed release build opens one issue naming its built commit and failing step", async () => {
  const { calls } = await inspect(run(1, SHA_A, "failure"), { jobs: failedJobs });
  const created = calls.find(([method]) => method === "post");
  assert.equal(created[1], `/repos/${REPO}/issues`);
  assert.match(created[2].body, new RegExp(`Built commit: \`${SHA_A}\``));
  assert.match(created[2].body, /step `Build Release`/);
  assert.match(created[2].body, /Workflow run: https:\/\/github\.com\/example\/app\/actions\/runs\/1/);
});

test("cancelled runs and failures with no failed build step open nothing", async () => {
  const { calls: cancelledCalls } = await inspect(run(2, SHA_A, "cancelled"));
  assert.equal(cancelledCalls.some(([method]) => method === "post"), false);

  const { calls } = await inspect(run(3, SHA_A, "failure"), {
    jobs: [{ name: "Mac build", conclusion: "cancelled", steps: [] }],
  });
  assert.equal(calls.some(([method]) => method === "post"), false);
});

test("a newer successful release prevents a late failure from opening an issue", async () => {
  const success = run(4, SHA_B, "success");
  const { calls } = await inspect(run(5, SHA_A, "failure"), {
    jobs: failedJobs,
    successes: [success],
    comparisons: { [`${SHA_A}...${SHA_B}`]: "ahead" },
  });
  assert.equal(calls.some(([method]) => method === "post"), false);
});

test("a later pass that clears a late failure does not close an issue for a newer failure", async () => {
  const issueForNewerFailure = issue(15, SHA_B);
  const success = run(12, "c".repeat(40), "success");
  const { calls } = await inspect(run(13, SHA_A, "failure"), {
    jobs: failedJobs,
    issues: [issueForNewerFailure],
    successes: [success],
    comparisons: {
      [`${SHA_A}...${"c".repeat(40)}`]: "ahead",
      [`${SHA_B}...${"c".repeat(40)}`]: "behind",
    },
  });
  assert.equal(calls.some(([method, path]) => method === "patch" && path.endsWith("/15")), false);
});

test("a successful release on a newer commit closes its tracked issue", async () => {
  const { calls } = await inspect(run(6, SHA_B, "success"), {
    issues: [issue(10, SHA_A)],
    comparisons: { [`${SHA_A}...${SHA_B}`]: "ahead" },
  });
  assert.equal(calls.some(([method, path, body]) => method === "patch" && path.endsWith("/10") && body.state === "closed"), true);
});

test("an older successful commit does not close the issue", async () => {
  const { calls } = await inspect(run(7, SHA_B, "success"), {
    issues: [issue(11, SHA_A)],
    comparisons: { [`${SHA_A}...${SHA_B}`]: "behind" },
  });
  assert.equal(calls.some(([method]) => method === "patch"), false);
});

test("a passing retry of the same commit closes the issue only when it ran later", async () => {
  const { calls } = await inspect(run(8, SHA_A, "success", { created_at: "2026-12-28T11:20:00Z" }), {
    issues: [issue(12, SHA_A)],
  });
  assert.equal(calls.some(([method, path, body]) => method === "patch" && path.endsWith("/12") && body.state === "closed"), true);

  const { calls: oldCalls } = await inspect(run(9, SHA_A, "success", { created_at: "2026-12-28T09:00:00Z" }), {
    issues: [issue(13, SHA_A)],
  });
  assert.equal(oldCalls.some(([method]) => method === "patch"), false);
});

test("a run outside the configured workflow_run on main is ignored", async () => {
  const { calls } = await inspect(run(10, SHA_A, "failure", { event: "push" }), { jobs: failedJobs });
  assert.equal(calls.some(([method]) => method === "post"), false);
});

test("repeated failure updates the existing issue instead of opening another", async () => {
  const existing = issue(14, SHA_A, { body: `Built commit: \`${"c".repeat(40)}\`\n${marker}` });
  const { calls } = await inspect(run(11, SHA_A, "failure"), { jobs: failedJobs, issues: [existing] });
  assert.equal(calls.some(([method]) => method === "post"), false);
  assert.equal(calls.some(([method, path]) => method === "patch" && path.endsWith("/14")), true);
});
