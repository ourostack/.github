import assert from "node:assert/strict";
import { test } from "node:test";
import { line } from "./mac-line.mjs";

const names = (...all) => ({ nodes: all.map((name) => ({ name })) });
const issue = (state, ...labels) => ({ state, labels: names(...labels) });
const pr = (labels = [], issues = [], isCrossRepository = false) => ({ isCrossRepository, labels: names(...labels), closingIssuesReferences: { nodes: issues } });
const asked = [];
const ask = (ref, ...prs) => line("macos-26", { GITHUB_REPOSITORY: "o/r", GITHUB_REF: ref }, async (query, variables) => {
  asked.push(variables);
  return { repository: query.includes("pullRequest(") ? { pullRequest: prs[0] } : { pullRequests: { nodes: prs } } };
}, () => {});

test("a fix for a red main gets main's line, on its pull request and when its branch is run by hand", async () => {
  const fix = pr([], [issue("OPEN", "bug"), issue("OPEN", "fixes-main")]);
  assert.equal(await ask("refs/pull/971/merge", fix), "macos-26");
  assert.equal(await ask("refs/heads/someone/a-fix", pr(), fix), "macos-26");
  assert.deepEqual(asked.splice(0), [{ owner: "o", name: "r", number: 971 }, { owner: "o", name: "r", branch: "someone/a-fix" }]);
  assert.equal(await ask("refs/pull/1/merge", pr(["fixes-main"])), "macos-26");
});

test("anything else stays in the usual line", async () => {
  assert.equal(await ask("refs/pull/1/merge", pr(["bug"], [issue("OPEN", "bug")])), "");
  assert.equal(await ask("refs/pull/1/merge", pr([], [issue("CLOSED", "fixes-main")])), "", "main is green again");
  assert.equal(await ask("refs/heads/patch-1", pr(["fixes-main"], [], true)), "", "a fork's branch of the same name");
  assert.equal(await ask("refs/heads/no-pull-request"), "");
  assert.equal(await ask("refs/tags/v1", pr(["fixes-main"])), "");
});

test("when GitHub can't answer, the run waits in the usual line and doesn't fail", async () => {
  const said = [];
  const env = { GITHUB_REPOSITORY: "o/r", GITHUB_REF: "refs/heads/x" };
  assert.equal(await line("macos-26", env, async () => { throw new Error("HTTP 502"); }, (text) => said.push(text)), "");
  assert.match(said[0], /HTTP 502/);
  assert.equal(await line("macos-26", env, async () => ({ repository: null }), () => {}), "");
});
