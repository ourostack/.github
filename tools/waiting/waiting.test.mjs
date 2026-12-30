import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { answered, fromIssue, heed, lookAt, outcome, render, replacesItsTwins, unanswered, unwatched, why } from "./waiting.mjs";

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

// Runs as GitHub gave them in December 2026, newest first: [id, conclusion, created, updated, jobs]. A job is [name, conclusion, steps].
const runsOf = (list) => list.map(([id, conclusion, created_at, updated_at, made = []]) => ({ id, event: "workflow_run", status: "completed", conclusion, created_at, updated_at, made }));
const madeOf = async ({ made, created_at, updated_at }) => made.map(([name, conclusion, steps = 0]) => ({ name, conclusion, status: "completed", created_at, started_at: created_at, completed_at: updated_at, steps: Array(steps).fill({}), labels: ["macos-26"] }));
const waits = async (list, at) => (await unanswered(runsOf(list), at, madeOf)).map(({ id }) => id);
const emptyPass = [["Pick the main commit", "success", 3], ["Journeys", "skipped"], ["Feel", "skipped"]];
const afterTestFlight = [
  [51506862578, "cancelled", "2026-12-24T04:11:00Z", "2026-12-24T13:47:00Z", [["Pick the main commit", "success", 3], ["Journeys / Live journeys", "cancelled"]]],
  [51502507440, "success", "2026-12-24T03:41:00Z", "2026-12-24T03:55:00Z", emptyPass],
  [51495743557, "cancelled", "2026-12-24T02:55:00Z", "2026-12-24T03:41:00Z"],
  [51275206598, "cancelled", "2026-12-23T07:22:00Z", "2026-12-23T20:28:00Z", [["Pick the main commit", "success", 3], ["Feel / Feel paths", "success", 4], ["Journeys / Live journeys", "cancelled"]]],
  [51268301871, "success", "2026-12-23T06:41:00Z", "2026-12-23T06:42:00Z", emptyPass],
  [51260500670, "success", "2026-12-23T05:54:00Z", "2026-12-23T06:33:00Z", emptyPass],
  [51237569573, "cancelled", "2026-12-23T03:26:00Z", "2026-12-23T05:54:00Z"],
  [51233333821, "failure", "2026-12-23T02:59:00Z", "2026-12-23T06:32:00Z", [["Pick the main commit", "success", 3], ["Beta SDK / Find Xcode 27.1+", "success", 3], ["Journeys / Live journeys", "cancelled"]]],
  [51053517979, "failure", "2026-12-22T12:08:00Z", "2026-12-23T02:04:00Z", [["Journeys / Shopping UI tests", "failure", 15]]],
];

test("a pass that skipped the tests everybody waits for doesn't end the wait", async () => {
  assert.deepEqual(await waits(afterTestFlight, "2026-12-23T12:00:00Z"), [51233333821, 51237569573, 51275206598]);
  assert.deepEqual(await waits(afterTestFlight, "2026-12-24T04:00:00Z"), [51233333821, 51237569573, 51275206598, 51495743557]);
});

test("a run with nothing to do starts no wait and ends none", async () => {
  const idle = (id) => [id, "success", `2026-12-27T0${id}:26:00Z`, `2026-12-27T0${id}:27:00Z`, [["pick", "success", 5], ["publish", "skipped"], ["after", "skipped"]]];
  const at = "2026-12-27T10:00:00Z";
  assert.deepEqual(await waits([idle(9), idle(8), idle(7)], at), []);
  assert.deepEqual(await waits([idle(9), idle(8), [3, "failure", "2026-12-27T03:00:00Z", "2026-12-27T04:00:00Z", [["pick", "success", 5], ["publish", "cancelled"]]], idle(2)], at), [3]);
  // Poopalz: a run replaced before its first job, runs with nothing to do, then a new build that waits for a Mac.
  assert.deepEqual(await waits([[95, "cancelled", "2026-12-27T09:40:00Z", "2026-12-27T09:50:00Z", [["pick", "success", 5], ["publish", "cancelled"]]], idle(9), idle(8), [3, "cancelled", "2026-12-27T01:51:00Z", "2026-12-27T01:53:00Z"]], at), [95]);
});

test("a pass with some skipped jobs is still an answer", async () => {
  const replaced = [1, "cancelled", "2026-12-27T01:00:00Z", "2026-12-27T02:00:00Z"];
  const at = "2026-12-27T10:00:00Z";
  // Drift Remote's first automatic build.
  assert.deepEqual(await waits([[2, "success", "2026-12-27T08:18:00Z", "2026-12-27T09:22:00Z", [["TestFlight / Which commit is ready?", "success", 7], ["TestFlight / Ouro Feel / Drift Remote on iPhone Duo", "success", 27], ["TestFlight / Ouro Feel / Build", "skipped"], ["TestFlight / Send it to testers", "success", 19]]], replaced], at), []);
  // CI whose one test job passed, beside a job that only reports failures.
  assert.deepEqual(await waits([[2, "success", "2026-12-27T08:00:00Z", "2026-12-27T09:00:00Z", [["test", "success", 9], ["Report a failure", "skipped"]]], [1, "cancelled", "2026-12-27T01:00:00Z", "2026-12-27T02:00:00Z", [["test", "cancelled", 4]]]], at), []);
});

test("cancelled runs of a workflow that has never had a job to do aren't waiting", async () => {
  // ouro-ui's Rerun guard, which acts only when somebody reruns CI.
  const guard = [[4, "skipped", "2026-12-27T01:00:00Z", "2026-12-27T01:00:00Z"], [3, "cancelled", "2026-12-26T01:00:00Z", "2026-12-26T01:00:00Z"], [2, "cancelled", "2026-12-25T01:00:00Z", "2026-12-25T01:00:00Z"], [1, "skipped", "2026-12-24T01:00:00Z", "2026-12-24T01:00:00Z"]];
  assert.deepEqual(await waits(guard, "2026-12-27T10:00:00Z"), []);
  // With a job in any of them, or no sign that it ever skips itself, they are.
  assert.deepEqual(await waits(guard.with(1, [...guard[1], [["guard", "cancelled"]]]), "2026-12-27T10:00:00Z"), [2, 3]);
  assert.deepEqual(await waits(guard.slice(1, 3), "2026-12-27T10:00:00Z"), [2, 3]);
});

// Rerun guard's runs of 30 December, some of the 16 GitHub made in two seconds, and the group it had then (#1160).
const born = (id, conclusion, created_at, updated_at, head_sha = "d4ccaf0d") => ({ id, event: "workflow_run", status: "completed", conclusion, created_at, updated_at, head_sha, display_title: "Rerun guard" });
const burst = [
  born(52683786104, "skipped", "2026-12-30T05:04:25Z", "2026-12-30T05:04:26Z"),
  born(52683785857, "cancelled", "2026-12-30T05:04:25Z", "2026-12-30T05:04:36Z"),
  born(52683785214, "cancelled", "2026-12-30T05:04:24Z", "2026-12-30T05:04:26Z"),
  born(52683785086, "skipped", "2026-12-30T05:04:24Z", "2026-12-30T05:04:25Z"),
];
const rerun = born(1, "success", "2026-12-30T01:00:00Z", "2026-12-30T01:01:00Z");
const guardFile = "on:\n  workflow_run:\n    workflows: [CI]\nconcurrency:\n  group: rerun-guard-${{ github.event.workflow_run.id }}-${{ github.event.workflow_run.run_attempt }}\n  cancel-in-progress: false\njobs:\n";
const left = async (runs, { file = guardFile, jobs = {} } = {}) => (await unanswered(runs, "2026-12-30T21:00:00Z", async ({ id }) => jobs[id] ?? [], async () => file)).map(({ id }) => id);
const work = (conclusion) => job("guard", conclusion, "2026-12-30T05:00:00Z", "2026-12-30T05:00:40Z", 2);

test("runs that GitHub replaced with their twins aren't waiting", async () => {
  assert.deepEqual(await left([...burst, rerun]), []);
});

test("nor are they where the row is made, and one whose workflow can't tell its triggers apart still is", async () => {
  const rows = async (file) => (await lookAt({ full_name: "a/a", default_branch: "main" }, "2026-12-30T21:00:00Z", async (path) => {
    if (/\/workflows\/7$/.test(path)) return { name: "Rerun guard", state: "active" };
    if (path === "/repos/a/a/contents/.github/workflows/rerun-guard.yml?ref=d4ccaf0d") return { content: Buffer.from(file).toString("base64") };
    return path.includes("/jobs") ? { jobs: [] } : { workflow_runs: [...burst, rerun].map((run) => ({ ...run, workflow_id: 7, path: ".github/workflows/rerun-guard.yml" })) };
  })).length;
  assert.equal(await rows(guardFile), 0);
  assert.equal(await rows("on: workflow_run\nconcurrency: deploy\njobs:\n"), 1);
});

test("a workflow whose real runs keep being cancelled still waits, whatever starts beside them", async () => {
  const runs = [], jobs = {};
  for (let hour = 9; hour >= 2; hour--) {
    runs.push(born(hour * 10 + 1, "skipped", `2026-12-30T0${hour}:00:01Z`, `2026-12-30T0${hour}:00:02Z`), born(hour * 10, "cancelled", `2026-12-30T0${hour}:00:00Z`, `2026-12-30T0${hour}:00:40Z`));
    jobs[hour * 10] = [work("cancelled")];
  }
  assert.deepEqual(await left([...runs, rerun], { jobs }), [20, 30, 40, 50, 60, 70, 80, 90]);
  assert.deepEqual(await left([...runs, rerun], { file: "concurrency:\n  group: deploy\n" }), [20, 30, 40, 50, 60, 70, 80, 90], "replaced by another trigger's");
});

test("work cut off within a minute shows that an older run had work too", async () => {
  const runs = [born(4, "skipped", "2026-12-30T06:00:01Z", "2026-12-30T06:00:02Z"), born(3, "cancelled", "2026-12-30T06:00:00Z", "2026-12-30T06:00:40Z"), born(2, "cancelled", "2026-12-30T03:00:00Z", "2026-12-30T03:00:01Z")];
  assert.deepEqual(await left(runs, { jobs: { 3: [work("cancelled")] } }), [2, 3]);
});

test("a run with no twin that went on still waits", async () => {
  assert.deepEqual(await left([{ ...burst[0], status: "queued", conclusion: null }, burst[1], rerun]), [burst[0].id], "the twin waits");
  assert.deepEqual(await left([burst[1], burst[2], rerun]), [burst[2].id, burst[1].id], "both were cancelled");
  assert.deepEqual(await left([burst[0], born(2, "cancelled", "2026-12-30T05:04:20Z", "2026-12-30T05:04:21Z"), rerun]), [2], "made earlier");
  assert.deepEqual(await left([burst[0], { ...burst[1], head_sha: "0ther" }, rerun]), [burst[1].id], "another commit");
});

test("a run that waited hours for its turn and was then stopped still waits, though another started beside it", async () => {
  const beside = (hour) => [born(hour * 10 + 1, "skipped", `2026-12-30T0${hour}:00:01Z`, `2026-12-30T0${hour}:00:02Z`), born(hour * 10, "cancelled", `2026-12-30T0${hour}:00:00Z`, `2026-12-30T1${hour}:00:00Z`)];
  assert.deepEqual(await left([...beside(9), ...beside(6), ...beside(3), rerun]), [30, 60, 90]);
});

test("each run goes by the group its own commit had", async () => {
  const runs = [
    born(5, "skipped", "2026-12-30T10:00:01Z", "2026-12-30T10:00:02Z", "new"), born(4, "cancelled", "2026-12-30T10:00:00Z", "2026-12-30T10:00:02Z", "new"),
    born(3, "skipped", "2026-12-30T05:00:01Z", "2026-12-30T05:00:02Z", "old"), born(2, "cancelled", "2026-12-30T05:00:00Z", "2026-12-30T05:00:02Z", "old"), rerun,
  ];
  const by = async (files) => (await unanswered(runs, "2026-12-30T21:00:00Z", async () => [], async ({ head_sha }) => files[head_sha])).map(({ id }) => id);
  assert.deepEqual(await by({ old: "concurrency: deploy\n", new: guardFile }), [2]);
  assert.deepEqual(await by({ old: guardFile, new: "concurrency: deploy\n" }), [4]);
});

test("a skipped job doesn't show that a workflow ever had work", async () => {
  const runs = [born(4, "skipped", "2026-12-30T09:00:00Z", "2026-12-30T09:00:01Z"), born(3, "cancelled", "2026-12-30T08:00:00Z", "2026-12-30T08:00:40Z"), born(2, "cancelled", "2026-12-30T05:00:00Z", "2026-12-30T05:00:40Z")];
  assert.deepEqual(await left(runs, { jobs: { 3: [work("skipped")] } }), []);
  assert.deepEqual(await left(runs, { jobs: { 3: [work("cancelled")] } }), [2, 3]);
});

test("only a group that names the run that started it keeps triggers apart", () => {
  const group = (text) => replacesItsTwins(`name: A\nconcurrency:${text}\njobs:\n  a:\n    env: { ID: "\${{ github.event.workflow_run.id }}" }\n`);
  assert.equal(group(" guard-${{ github.event.workflow_run.id }}"), true);
  assert.equal(group("\n  # why\n\n  group: guard-${{github.event.workflow_run.id}}"), true);
  assert.equal(group("\n  group: guard-${{ github.event.workflow_run.head_branch }}"), false);
  assert.equal(group("\n  group: guard # not ${{ github.event.workflow_run.id }}"), false);
  assert.equal(replacesItsTwins("name: A\n"), false);
});

test("a cancelled run that skipped every job had nothing to do, and one that skipped some still waits", async () => {
  const at = "2026-12-27T10:00:00Z";
  const runs = runsOf([
    [1, "cancelled", "2026-12-27T01:00:00Z", "2026-12-27T01:01:00Z", [["test", "skipped"], ["report", "skipped"]]],
    [2, "cancelled", "2026-12-27T02:00:00Z", "2026-12-27T02:01:00Z", [["test", "cancelled"], ["report", "skipped"]]],
  ]);
  assert.deepEqual((await heed(runs, at, madeOf, async () => [])).map(({ id }) => id), [2]);
});

// Spoonjoy's two-phone walks of 26 and 27 December: the first waited a day for its Mac, and passed.
const walks = [
  [52045416306, "cancelled", "2026-12-27T02:37:00Z", "2026-12-27T03:41:00Z", [["See whether a walk ran today", "cancelled", 5], ["Chef and cook on two phones", "cancelled"], ["Say how the walk went", "cancelled"]]],
  [52026475526, "cancelled", "2026-12-26T23:41:00Z", "2026-12-27T02:37:00Z"],
  [52007606379, "cancelled", "2026-12-26T20:57:00Z", "2026-12-26T23:41:00Z"],
  [51887887468, "success", "2026-12-26T03:04:00Z", "2026-12-27T03:40:00Z", [["See whether a walk ran today", "success", 5], ["Chef and cook on two phones", "success", 15], ["Say how the walk went", "success", 5]]],
];
const heeded = async (list, at, title, message = "") => (await heed(await unanswered(runsOf(list), at, madeOf), at, madeOf, async () => [{ title: "", message: "The operation was canceled." }, { title, message }])).map(({ id }) => id);

test("a run that says another one answered ends the wait, for the runs replaced before it too", async () => {
  const at = "2026-12-27T10:13:00Z";
  assert.deepEqual(await waits(walks, at), [52007606379, 52026475526, 52045416306]);
  assert.deepEqual(await heeded(walks, at, "Already answered"), []);
  // As Spoonjoy's script said it before notes had titles.
  assert.deepEqual(await heeded(walks, at, "", "A walk already ran on main at 2026-12-27T03:05:34Z: https://github.com/spoonjoy/spoonjoy-apple/actions/runs/51887887468/job/160422953250"), []);
  // Before the walk ended, it had answered nothing.
  assert.equal((await heeded(walks, "2026-12-27T03:00:00Z", "Already answered")).length, 4);
});

test("a run that stops itself because it never got a Mac goes on waiting", async () => {
  const at = "2026-12-27T10:13:00Z";
  assert.equal((await heeded(walks, at, "No answer")).length, 3);
  assert.equal((await heeded(walks, at, "", "This walk never got a Mac, or the lane it waits in was full (#592): it neither passed nor failed")).length, 3);
});

test("an answer for an older build ends no newer build's wait", async () => {
  // Build 1 already had its run, so its second one says there was nothing to do. Build 2, made between them, still waits.
  const again = [3, "cancelled", "2026-12-27T03:00:00Z", "2026-12-27T03:01:00Z", [["Find the published build", "cancelled", 3], ["Feel", "skipped"]]];
  const build2 = [2, "cancelled", "2026-12-27T02:00:00Z", "2026-12-27T04:00:00Z", [["Find the published build", "success", 3], ["Feel / Build", "cancelled"]]];
  const build1 = [1, "success", "2026-12-27T01:00:00Z", "2026-12-27T05:00:00Z", [["Find the published build", "success", 3], ["Feel / Build", "success", 9]]];
  assert.deepEqual(await heeded([again, build2, build1], "2026-12-27T10:13:00Z", "Nothing to do"), [2]);
  assert.deepEqual(await heeded([again, build2, build1], "2026-12-27T10:13:00Z", "", "Not tested: https://github.com/a/a/actions/runs/1 has this build."), [2]);
});

// Ouro UI's "CI fail-fast" on 27 December 2026: one watcher runs for hours, one waits, and each newer one replaces that one.
const watcher = (id, conclusion, created_at, started_at, completed_at, event = "workflow_run") => ({ id, event, workflow_id: 9, path: ".github/workflows/ci-fail-fast.yml", display_title: "CI fail-fast", status: completed_at ? "completed" : started_at ? "in_progress" : "pending", conclusion, created_at, updated_at: completed_at ?? created_at,
  jobs: [{ name: "watch", conclusion, status: completed_at ? "completed" : started_at ? "in_progress" : "queued", created_at, started_at: started_at ?? created_at, completed_at, steps: started_at ? [{}] : [], labels: ["ubuntu-latest"] }] });
const replaced = (id, made, ended) => watcher(id, "cancelled", made, undefined, ended);
const watched = [
  watcher(7, null, "2026-12-27T17:45:20Z"),
  replaced(6, "2026-12-27T17:43:50Z", "2026-12-27T17:45:31Z"),
  replaced(5, "2026-12-27T15:11:45Z", "2026-12-27T15:27:52Z"),
  watcher(4, null, "2026-12-27T14:35:32Z", "2026-12-27T14:42:59Z"),
  replaced(3, "2026-12-27T12:51:38Z", "2026-12-27T12:52:19Z"),
  replaced(2, "2026-12-27T09:19:00Z", "2026-12-27T09:30:00Z"),
  watcher(1, "success", "2026-12-27T09:11:54Z", "2026-12-27T09:18:25Z", "2026-12-27T14:38:53Z"),
];
const ids = async (runs, at) => (await unwatched(runs, at, async ({ jobs }) => jobs)).map(({ id }) => id);
const ouroUi = async (runs, at, path = runs[0].path) => lookAt({ full_name: "ourostack/ouro-ui", default_branch: "main" }, at, async (asked) => {
  if (/\/workflows\/9$/.test(asked)) return { name: "CI fail-fast", state: "active" };
  const id = asked.match(/runs\/(\d+)\/jobs/)?.[1];
  return id ? { jobs: runs.find((run) => run.id === Number(id)).jobs } : { workflow_runs: runs.map((run) => ({ ...run, path })) };
});

test("runs replaced while a watcher watches aren't waiting", async () => {
  assert.deepEqual(await ids(watched, "2026-12-27T17:46:00Z"), []);
  assert.deepEqual(await ouroUi(watched, "2026-12-27T17:46:00Z"), []);
  // The same runs of any other workflow go on waiting, since there only the replaced run's own work would answer it.
  assert.equal((await ouroUi(watched, "2026-12-27T17:46:00Z", ".github/workflows/app.yml"))[0].waiting[0].id, 2);
});

test("a watcher that never gets a machine is listed, from the first run no watcher was there for", async () => {
  const none = [replaced(6, "2026-12-28T00:30:00Z", "2026-12-28T00:40:00Z"), replaced(5, "2026-12-27T15:11:45Z", "2026-12-27T15:27:52Z"), replaced(3, "2026-12-27T12:51:38Z", "2026-12-27T12:52:19Z"), watched.at(-1)];
  assert.deepEqual(await ids(none, "2026-12-28T01:00:00Z"), [5, 6]);
  const [{ waiting, cause }] = await ouroUi(none, "2026-12-28T01:00:00Z");
  assert.equal(waiting[0].id, 5);
  assert.equal(cause.job, "watch");
  assert.deepEqual(await ids(none.slice(0, 3), "2026-12-28T01:00:00Z"), [3, 5, 6]);
});

test("the next in line is waiting once the last watcher has ended, though it was made before that", async () => {
  const next = [watcher(8, null, "2026-12-27T14:35:32Z"), replaced(3, "2026-12-27T12:51:38Z", "2026-12-27T12:52:19Z"), watched.at(-1)];
  assert.deepEqual(await ids(next, "2026-12-27T14:38:00Z"), []);
  assert.deepEqual(await ids(next, "2026-12-28T14:00:00Z"), [8]);
});

test("a watcher still waiting for a machine watches nothing, and one started by hand does", async () => {
  const queued = [watcher(9, null, "2026-12-27T16:00:00Z"), watched.at(-1)];
  assert.deepEqual(await ids(queued, "2026-12-28T01:00:00Z"), [9]);
  assert.deepEqual(await ids([replaced(3, "2026-12-27T08:00:00Z", "2026-12-27T08:05:00Z"), watcher(2, "success", "2026-12-27T06:32:57Z", "2026-12-27T06:35:34Z", "2026-12-27T09:18:20Z", "workflow_dispatch")], "2026-12-27T17:00:00Z"), []);
});
