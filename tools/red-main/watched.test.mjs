import assert from "node:assert/strict";
import { test } from "node:test";
import { unwatched, updateIssue } from "./watched.mjs";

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

test("one issue is opened, rewritten when the list changes, and closed when it's empty", async () => {
  const sent = [];
  const send = async (...a) => { sent.push(a); return { html_url: "https://x/1" }; };
  const found = [{ repo: "ourostack/new-app", checks: ["CI"] }];
  assert.equal(await updateIssue(found, "o/r", { get: async () => [], send }), "opened https://x/1");
  const issue = { number: 1, html_url: "https://x/1", body: sent[0][2].body };
  assert.match(issue.body, /- \[ \] \[ourostack\/new-app\]\(https:\/\/github\.com\/ourostack\/new-app\): CI/);
  await updateIssue(found, "o/r", { get: async () => [issue], send });
  assert.equal(sent.length, 1, "an unchanged list writes nothing");
  await updateIssue([...found, { repo: "ourostack/b", checks: ["CI"] }], "o/r", { get: async () => [issue], send });
  assert.equal(sent[1][0], "PATCH");
  await updateIssue([], "o/r", { get: async () => [issue], send });
  assert.deepEqual(sent[2], ["PATCH", "/repos/o/r/issues/1", { state: "closed", state_reason: "completed" }]);
});
