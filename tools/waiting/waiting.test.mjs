import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { answered, fromIssue, lookAt, outcome, render, unanswered, why } from "./waiting.mjs";

// Spoonjoy's "Feel of each build" runs of 25 and 26 December 2026, newest first, as GitHub gave them.
const feel = JSON.parse(readFileSync(new URL("./spoonjoy-feel-runs.json", import.meta.url), "utf8"))
  .map(([id, event, conclusion, created_at, updated_at, build]) => ({ id, event, conclusion, status: "completed", created_at, updated_at, display_title: `Feel of TestFlight ${build}`, workflow_id: 7, path: ".github/workflows/feel-each-build.yml" }));
const job = (name, conclusion, made, ended, steps = 0, labels = ["xcode-27"]) => ({ name, conclusion, status: conclusion ? "completed" : "queued", created_at: made, started_at: made, completed_at: ended, steps: Array(steps).fill({}), labels });
const lost = job("Feel / Build Spoonjoy for the phones", "cancelled", "2026-12-25T22:05:24Z", "2026-12-26T01:39:37Z");
const jobs = {
  // Two phones failed their tests, and two others got no Mac.
  51729235464: [job("Feel / iPhone Air", "cancelled", "2026-12-25T07:15:16Z", "2026-12-25T08:06:29Z"), job("Feel / iPhone 17", "failure", "2026-12-25T07:15:16Z", "2026-12-25T08:30:46Z", 20)],
  // Every phone that got a Mac passed, and one never got one.
  51874374890: [job("Feel / iPhone 17", "success", "2026-12-26T01:53:38Z", "2026-12-26T03:11:22Z", 20), job("Feel / iPhone 13 mini", "cancelled", "2026-12-26T01:53:38Z", "2026-12-26T04:59:54Z")],
};
const jobsOf = async ({ id }) => jobs[id] ?? [lost];
const fake = (runs, state = "active") => async (path) => {
  if (/\/workflows\/7$/.test(path)) return { name: "Feel of each build", state };
  const run = path.match(/runs\/(\d+)\/jobs/)?.[1];
  if (run) return { jobs: await jobsOf({ id: run }) };
  return { workflow_runs: runs };
};
const spoonjoy = { full_name: "spoonjoy/spoonjoy-apple", default_branch: "main" };
const listed = async (at, runs = feel, state) => render({ workflows: await lookAt(spoonjoy, at, fake(runs, state)), apps: [], repos: 1 }, at);

test("Spoonjoy's untested builds of 25 and 26 December are one line, from the oldest", async () => {
  const at = "2026-12-26T01:45:00Z";
  const { title, rows } = await listed(at);
  assert.equal(title, "Waiting too long for an answer: 1");
  assert.equal(rows[0].since, "2026-12-25T05:06:17Z");
  assert.match(rows[0].what, /^Not enough Macs: \[Feel of each build\]/);
});

test("nothing waits once all six phones have tested a build", async () => {
  assert.match((await listed("2026-12-26T09:00:00Z", feel)).title, /nothing/);
});

test("a quiet repository has no line, however old its last answer is", async () => {
  const old = [{ ...feel[0], conclusion: "success", created_at: "2026-12-13T00:00:00Z", updated_at: "2026-12-13T01:00:00Z" }];
  assert.match((await listed("2026-12-26T09:00:00Z", old)).title, /nothing/);
});

test("a workflow that was switched off has no line", async () => {
  assert.match((await listed("2026-12-26T01:45:00Z", feel, "disabled_manually")).title, /nothing/);
});

test("a test that failed is an answer, and no machine isn't", () => {
  assert.equal(answered(jobs[51729235464]), true);
  assert.equal(answered(jobs[51874374890]), false);
  assert.equal(answered([lost]), false);
});

test("a last job that only passes on that no machine came isn't an answer", () => {
  assert.equal(answered([lost, job("Required checks", "failure", "2026-12-26T01:39:38Z", "2026-12-26T01:40:00Z", 3, ["ubuntu-latest"])]), false);
});

test("a run that skipped everything had nothing to do", async () => {
  const run = (conclusion, created_at) => ({ id: created_at, event: "push", status: "completed", conclusion, created_at, updated_at: created_at });
  const at = "2026-12-26T09:00:00Z";
  assert.equal(outcome(run("skipped", "2026-12-26T01:00:00Z"), at), "nothing to do");
  assert.deepEqual((await unanswered([run("skipped", "2026-12-26T03:00:00Z"), run("cancelled", "2026-12-26T02:00:00Z"), run("skipped", "2026-12-26T01:00:00Z"), run("success", "2026-12-26T00:00:00Z")], at, jobsOf)).map(({ created_at }) => created_at), ["2026-12-26T02:00:00Z"]);
});

test("a job behind others in its group waits its turn, and is not short of a Mac by itself", async () => {
  const run = { id: 1, status: "queued", created_at: "2026-12-26T01:00:00Z", updated_at: "2026-12-26T01:00:00Z" };
  assert.equal((await why([run], "2026-12-26T09:00:00Z", async () => [job("Feel", null, "2026-12-26T01:00:00Z", null, 0, [])])).turn, true);
  assert.equal((await why([run], "2026-12-26T09:00:00Z", async () => [job("Feel", null, "2026-12-26T01:00:00Z", null)])).mac, true);
});

test("a shortage of Macs is one line for every repository", () => {
  const one = (repo, name) => ({ repo, name, waiting: [feel[0]], cause: { mac: true, job: "Build", run: feel[0] } });
  const { rows, body } = render({ workflows: [one("a/a", "Native"), one("b/b", "App")], apps: [], repos: 2 }, "2026-12-27T09:00:00Z");
  assert.equal(rows.length, 1);
  assert.match(body, /2 repositories \| Not enough Macs: \[Native\].* in a\/a .*\[App\].* in b\/b/);
});

const issue = (cause) => ({ body: `These changes to the app are merged, and testers don't have them.

## What stopped them
- ${cause}

## iPhone and iPad
The newest build is 1.3.5 (270), which reached Apple at 2026-12-26 12:20 UTC. 3 app changes aren't in it, oldest first:
- Keep your place (when it folds) (0123456ab, 2026-12-26 09:34 UTC)
- Hey @\u200bchef (123456789, 2026-12-26 11:00 UTC)

## Mac
The newest build is 1.3.5 (178), which reached Apple at 2026-12-26 14:12 UTC. 1 app change isn't in it, oldest first:
- Hey (123456789, 2026-12-26 11:26 UTC)
` });

test("an app's own issue becomes a line that names the platforms and changes, unless builds are held on purpose", () => {
  const waiting = fromIssue(issue("release.yml only starts by hand, so each build waits for somebody to start it."));
  assert.deepEqual(waiting.platforms.map(({ name, count, first }) => [name, count, first.title]), [["iPhone and iPad", 3, "Keep your place (when it folds)"], ["Mac", 1, "Hey"]]);
  const at = "2026-12-26T18:00:00Z";
  assert.match(render({ workflows: [], apps: [{ repo: "a/a", url: "https://x", ...waiting }], repos: 1 }, at).body, /8h 26m \| a\/a \| Merged app changes in no TestFlight build\. iPhone and iPad: 3, the oldest “Keep your place/);
  const held = render({ workflows: [], apps: [{ repo: "a/a", url: "https://x", ...fromIssue(issue("someone is holding builds, since 2026-12-26 08:00 UTC: a redesign")) }], repos: 1 }, at);
  assert.match(held.title, /nothing/);
  assert.match(held.body, /Held on purpose, so not listed: \[a\/a\]/);
});

test("a repository that couldn't be read is named, so the list never reads as all clear", () => {
  assert.match(render({ workflows: [], apps: [], unread: ["a/a"], repos: 1 }, "2026-12-26T18:00:00Z").body, /Couldn't read.*a\/a/);
});
