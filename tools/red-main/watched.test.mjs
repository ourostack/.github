import assert from "node:assert/strict";
import { test } from "node:test";
import { CONFIG } from "./auto-revert.mjs";
import { CALLERS } from "./callers.mjs";
import { brokenCallers, repoOf, unwatched, updateIssue } from "./watched.mjs";

const NOW = Date.parse("2026-12-27T05:00:00Z");
const repo = (name, over = {}) => ({ full_name: name, default_branch: "main", pushed_at: "2026-12-26T00:00:00Z", archived: false, fork: false, ...over });
const reads = (repos, runs) => async (path) => {
  if (path.startsWith("/orgs/ourostack/")) return repos;
  if (path.startsWith("/orgs/")) return [];
  return { workflow_runs: runs[/^\/repos\/([^/]+\/[^/]+)\//.exec(path)[1]] ?? [] };
};
const ci = (created_at = "2026-12-26T00:00:00Z") => ({ name: "CI", created_at });

test("a new repository that runs checks on main and is watched by nothing is named", async () => {
  const get = reads([repo("ourostack/new-app"), repo("ourostack/desk"), repo("ourostack/drift-remote"), repo("ourostack/friends-relay"), repo("ourostack/words"), repo("ourostack/old", { pushed_at: "2026-10-01T00:00:00Z" }), repo("ourostack/gone", { archived: true })],
    { "ourostack/new-app": [ci(), ci()], "ourostack/desk": [ci()], "ourostack/drift-remote": [ci()], "ourostack/friends-relay": [ci()], "ourostack/old": [ci()], "ourostack/gone": [ci()] });
  assert.deepEqual(await unwatched(get, NOW), [{ repo: "ourostack/new-app", checks: ["CI"] }]);
});

test("forks with recent default-branch push runs are named, but quiet forks aren't", async () => {
  const paths = [];
  const getRuns = reads([
    repo("ourostack/active-fork", { fork: true, default_branch: "our/branch" }),
    repo("ourostack/quiet-fork", { fork: true }),
  ], { "ourostack/active-fork": [ci()], "ourostack/quiet-fork": [] });
  const get = async (path) => { paths.push(path); return getRuns(path); };
  assert.deepEqual(await unwatched(get, NOW), [{ repo: "ourostack/active-fork", checks: ["CI"] }]);
  assert.ok(paths.includes("/repos/ourostack/active-fork/actions/runs?event=push&branch=our%2Fbranch&per_page=30"));
  assert.ok(paths.includes("/repos/ourostack/quiet-fork/actions/runs?event=push&branch=main&per_page=30"));
});

test("one issue is opened, rewritten when the list changes, and closed when it's empty", async () => {
  const sent = [];
  const send = async (...a) => { sent.push(a); return { html_url: "https://x/1" }; };
  const found = [{ repo: "ourostack/new-app", checks: ["CI"] }];
  assert.equal(await updateIssue(found, "o/r", { get: async () => [], send }), "opened https://x/1");
  const issue = { number: 1, html_url: "https://x/1", body: sent[0][2].body };
  assert.match(issue.body, /- \[ \] \[ourostack\/new-app\]\(https:\/\/github\.com\/ourostack\/new-app\): nothing watches CI/);
  await updateIssue(found, "o/r", { get: async () => [issue], send });
  assert.equal(sent.length, 1, "an unchanged list writes nothing");
  await updateIssue([...found, { repo: "ourostack/b", checks: ["CI"] }], "o/r", { get: async () => [issue], send });
  assert.equal(sent[1][0], "PATCH");
  await updateIssue([], "o/r", { get: async () => [issue], send });
  assert.deepEqual(sent[2], ["PATCH", "/repos/o/r/issues/1", { state: "closed", state_reason: "completed" }]);
});

test("a caller that can't report is named with why, and one that works or that the central job covers isn't", async () => {
  const file = (name) => `ourostack/${name}/.github/workflows/auto-revert.yml`;
  const text = "jobs:\n  report:\n    uses: ourostack/.github/.github/workflows/auto-revert-reusable.yml@main\n";
  const world = {
    works: { text, state: "active", passed: 40 },
    off: { text, state: "disabled_inactivity", passed: 0 },
    quiet: { text, state: "active", passed: 0 },
    half: { text: `${text}    with:\n      rerun-only: true\n`, state: "active", passed: 40 },
    dry: { text: `${text}    with:\n      apply: false\n`, state: "active", passed: 40 },
    other: { text: "jobs:\n  report:\n    runs-on: ubuntu-latest # auto-revert-reusable.yml\n", state: "active", passed: 40 },
    covered: { text: `${text}    with:\n      rerun-only: true\n`, state: "active", passed: 0 },
  };
  const asked = [];
  const get = async (path) => {
    asked.push(path);
    const w = world[path.split("/")[3]];
    if (!w) throw new Error(`GET ${path}: HTTP 404`);
    if (path.includes("/contents/")) return { content: Buffer.from(w.text).toString("base64") };
    return path.includes("/runs?") ? { total_count: w.passed } : { state: w.state };
  };
  const found = await brokenCallers(get, NOW, [...Object.keys(world), "gone"].map(file), (r) => r === "ourostack/covered");
  assert.deepEqual(found.map((f) => f.repo.split("/")[1]), ["off", "quiet", "half", "dry", "other", "gone"]);
  assert.match(found[0].why, /disabled_inactivity/);
  assert.match(found[1].why, /passed in the last day/);
  assert.match(found[2].why, /rerun-only/);
  assert.match(found[3].why, /dry run/);
  assert.match(found[4].why, /doesn't call/);
  assert.match(found[5].why, /isn't there/);
  assert.ok(asked.some((p) => p.includes(`created=${encodeURIComponent(">=2026-12-26T05:00:00Z")}`)));
  await assert.rejects(brokenCallers(async () => { throw new Error("HTTP 502"); }, NOW, [file("works")], () => false), /502/, "a fault is no finding");
});

test("no repository is reported on twice: one in CALLERS has no row that is on", () => {
  const both = CALLERS.map(repoOf).filter((r) => CONFIG.repos[r]?.enabled === true);
  assert.deepEqual(both, []);
});
