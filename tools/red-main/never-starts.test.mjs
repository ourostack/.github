import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { body, neverStarts } from "./never-starts.mjs";
import { call } from "./watched.mjs";

const recorded = JSON.parse(readFileSync(new URL("./never-starts-runs.json", import.meta.url)));
const M365 = "ourostack/m365crawl", APPLE = "ourostack/ouro-ui-apple";
const NOW = Date.parse("2026-12-29T17:05:00Z");

const runsOf = (repo, { id, path, runs }) => runs.map(([event, conclusion, head_branch, created_at, run]) => ({
  workflow_id: id, path, event, conclusion, head_branch, created_at, head_repository: { full_name: repo }, html_url: `https://github.com/${repo}/actions/runs/${run}`,
}));

/** GitHub, holding these repositories: name to { id, path, runs, changed, state, gone, copies }. `copies` is blob by commit. */
const github = (repos) => async (path) => {
  const url = new URL(path, "https://api.github.com");
  const asked = (name) => url.searchParams.get(name);
  if (url.pathname.startsWith("/orgs/")) return Object.keys(repos).map((full_name) => ({ full_name, default_branch: "main", archived: false, fork: false, ...repos[full_name].repo }));
  const [, repo, rest] = /^\/repos\/([^/]+\/[^/]+)\/(.+)$/.exec(url.pathname);
  const has = repos[repo];
  const runs = (Array.isArray(has.runs[0]) ? runsOf(repo, has) : has.runs.map((r) => ({ workflow_id: has.id, path: has.path, head_repository: { full_name: repo }, ...r })));
  const [from, to] = (asked("created") ?? "2000-01-01..2100-01-01").split("..").map(Date.parse);
  if (rest === "actions/runs") return { workflow_runs: runs.filter((r) => r.conclusion === asked("status") && Date.parse(r.created_at) >= from) };
  if (rest === "actions/workflows") return { workflows: [{ id: has.id, path: has.path, state: has.state ?? "active" }] };
  if (rest === `actions/workflows/${has.id}/runs`) return { workflow_runs: runs.filter((r) => (!asked("event") || r.event === asked("event")) && Date.parse(r.created_at) >= from && Date.parse(r.created_at) <= to).slice(0, 100) };
  if (rest.startsWith("contents/")) {
    if (has.gone) throw new Error(`GET ${path}: HTTP 404`);
    const file = rest.slice("contents/".length);
    return { sha: has.copies?.[asked("ref")]?.[file] ?? "same", content: Buffer.from((file === has.path ? has.text : has.called) ?? "").toString("base64") };
  }
  if (rest.startsWith("compare/")) return { merge_base_commit: { sha: "parted" } };
  if (rest === "commits") return [{ commit: { committer: { date: has.changed ?? "2026-09-01T00:00:00Z" } } }];
  throw new Error(`unexpected ${path}`);
};
const scan = (repos, now = NOW) => neverStarts(github(repos), now, ["ourostack"]);

test("names both workflows GitHub really blocked, one of them passing for another event at the same time", async () => {
  const found = await scan({ [M365]: recorded[M365], [APPLE]: { ...recorded[APPLE], changed: "2026-12-28T22:59:34Z" } });
  assert.deepEqual(found.map((f) => [f.repo, f.event, f.count, f.since]), [
    [M365, "pull_request_target", 34, "2026-12-05T11:14:27Z"],
    [APPLE, "pull_request_target", 7, "2026-12-29T07:53:10Z"],
  ]);
  const text = body(found);
  assert.match(text, /m365crawl, \.github\/workflows\/dependabot-automerge\.yml\].*its last 34 runs never started/);
  assert.match(text, /agents\/eng-system\.md#adding-or-changing-a-workflow/);
});

test("lets go once the file is changed after the last failure, removed or turned off", async () => {
  for (const over of [{ changed: "2026-12-29T17:10:20Z" }, { gone: true }, { state: "disabled_manually" }]) {
    assert.deepEqual(await scan({ [APPLE]: { ...recorded[APPLE], ...over } }), [], JSON.stringify(over));
  }
});

test("asks nothing of archived repositories and forks, or about workflows GitHub writes itself", async () => {
  assert.deepEqual(await scan({ [M365]: { ...recorded[M365], repo: { archived: true } }, [APPLE]: { ...recorded[APPLE], repo: { fork: true } } }), []);
  assert.deepEqual(await scan({ [M365]: { ...recorded[M365], path: "dynamic/dependabot/dependabot-updates" } }), []);
});

test("fails, so no issue changes, when a read fails or GitHub ignores the filter", async () => {
  const get = github({ [M365]: recorded[M365] });
  await assert.rejects(neverStarts((p) => (p.includes("/contents/") ? Promise.reject(new Error("HTTP 502")) : get(p)), NOW, ["ourostack"]), /502/);
  await assert.rejects(neverStarts((p) => get(p.replace("status=startup_failure", "status=success")), NOW, ["ourostack"]), /ended success/);
});

const run = (conclusion, event, hoursAgo, head_branch = "main", from = "o/r") => ({ conclusion, event, head_branch, head_sha: `at-${head_branch}`, head_repository: { full_name: from }, created_at: new Date(NOW - hoursAgo * 3600_000).toISOString(), html_url: "u" });
const bad = (...a) => run("startup_failure", ...a);
const good = (...a) => run("success", ...a);
const wf = (runs, over = {}) => ({ id: 1, path: ".github/workflows/a.yml", runs, ...over });
const listed = async (runs, over, others = {}, now) => (await scan({ "o/r": wf(runs, over), ...others }, now)).filter((f) => f.repo === "o/r").map((f) => `${f.event} ${f.count}`);
const days = (event, ...where) => [bad(event, 2, ...where), bad(event, 26, ...where), bad(event, 50, ...where)];

test("passes over one or two failed starts after good runs, and lists three over six hours", async () => {
  assert.deepEqual(await listed([bad("schedule", 2), bad("schedule", 26), good("schedule", 50)]), []);
  assert.deepEqual(await listed([run("failure", "schedule", 1), ...days("schedule")]), []);
  assert.deepEqual(await listed([...days("schedule"), good("schedule", 74)]), ["schedule 3"]);
});

test("a workflow that has never started is listed from its first run, once that's an hour old", async () => {
  assert.deepEqual(await listed([bad("pull_request_target", 300, "mine")]), ["pull_request_target 1"]);
  assert.deepEqual(await listed([bad("pull_request_target", 24 * 24), good("pull_request_target", 24 * 28)]), ["pull_request_target 1"], "blocked since it last passed");
  assert.deepEqual(await listed([bad("pull_request_target", 2), good("pull_request_target", 26)]), [], "a repository that allows the event");
  assert.deepEqual(await listed([run("action_required", "schedule", 1), bad("schedule", 2)]), ["schedule 1"]);
  assert.deepEqual(await listed([bad("schedule", 0.5)]), []);
});

test("a few minutes in which GitHub starts nothing isn't a broken workflow", async () => {
  const burst = [2, 2.05, 2.1, 2.15, 2.2, 2.25].map((h) => bad("schedule", h));
  assert.deepEqual(await listed([...burst, good("schedule", 3)]), [], "six in a row after good runs");
  assert.deepEqual(await listed([bad("workflow_dispatch", 2), good("schedule", 3), good("schedule", 4)]), [], "started by hand once, and its schedule runs");
  const recovered = { "o/other": wf([good("push", 1), bad("push", 2.1)], { id: 2 }) };
  assert.deepEqual(await listed([bad("schedule", 2)], {}, recovered), [], "its only run, while another workflow failed and then recovered");
  const corrected = { "o/other": wf([{ ...good("push", 1), head_sha: "fixed" }, bad("push", 2.1)], { id: 2, copies: { fixed: { ".github/workflows/a.yml": "edited" } } }) };
  assert.deepEqual(await listed([bad("schedule", 2)], {}, corrected), ["schedule 1"], "the other workflow's own file was broken, and somebody corrected it");
  assert.deepEqual(await listed([bad("schedule", 20)], {}, recovered), ["schedule 1"], "its only run, at another time");
});

test("stays listed however long ago it last ran", async () => {
  const monthly = [bad("schedule", 24), bad("schedule", 24 * 31), bad("schedule", 24 * 61)];
  for (const later of [0, 31, 60, 200]) assert.deepEqual(await listed(monthly, {}, {}, NOW + later * 86400_000), ["schedule 3"], `${later} days on`);
});

test("a workflow whose every run is on one branch or tag is listed, and a branch's own broken copy isn't", async () => {
  const file = ".github/workflows/a.yml";
  const calls = { text: "jobs:\n  a:\n    uses: ./.github/workflows/shared.yml\n" };
  assert.deepEqual(await listed(days("push", "release")), ["push 3"]);
  assert.deepEqual(await listed(days("pull_request", "bot/update")), ["pull_request 3"]);
  assert.deepEqual(await listed([bad("push", 2, "v1.0.0")]), ["push 1"]);
  assert.deepEqual(await listed(days("push", "mine"), { copies: { "at-mine": { [file]: "edited" } } }), []);
  assert.deepEqual(await listed(days("push", "mine"), { ...calls, copies: { "at-mine": { ".github/workflows/shared.yml": "edited" } } }), []);
  assert.deepEqual(await listed(days("push", "mine"), calls), ["push 3"]);
  assert.deepEqual(await listed(days("pull_request", "main", "fork/r"), { copies: { "at-main": { [file]: "edited" } } }), []);
  const both = { "at-mine": { [file]: "edited" }, "at-stacked": { [file]: "edited" } };
  const stacked = [bad("push", 2, "mine"), bad("push", 6, "stacked"), bad("push", 10, "mine"), good("push", 20)];
  assert.deepEqual(await listed(stacked, { copies: both }), [], "two branches with the same broken edit");
  assert.deepEqual(await listed(stacked), ["push 3"]);
  const old = { "at-behind": { [file]: "old" }, parted: { [file]: "old" } };
  assert.deepEqual(await listed(days("pull_request", "behind"), { copies: old }), ["pull_request 3"], "a pull request behind main runs main's file");
  assert.deepEqual(await listed(days("pull_request", "behind"), { copies: { ...old, "at-behind": { [file]: "edited" } } }), []);
  assert.deepEqual(await listed([bad("push", 2, "probe/a"), bad("push", 26, "diag/b"), bad("push", 50, "jank-hunt/c")]), []);
});

test("only a run of the default branch's copy shows that a workflow starts", async () => {
  const edited = { "at-fix": { ".github/workflows/a.yml": "edited" } };
  for (const event of ["push", "pull_request"]) {
    const tried = [good(event, 1, "fix"), ...days(event)];
    assert.deepEqual(await listed(tried, { copies: edited }), [`${event} 3`], `${event}: an unmerged fix`);
    assert.deepEqual(await listed(tried), [], `${event}: the same copy`);
  }
  assert.deepEqual(await listed([good("push", 1, "fix"), bad("push", 2)], { copies: edited }), ["push 1"], "it never started, and an unmerged fix does");
  const old = { "at-old": { ".github/workflows/a.yml": "old" }, parted: { ".github/workflows/a.yml": "old" } };
  assert.deepEqual(await listed([bad("push", 2), good("push", 5, "old")], { copies: old }), [], "one failed start, after a pass on a branch behind main");
  assert.deepEqual(await listed([good("push", 1, "old"), ...days("push")], { copies: old }), ["push 3"], "main's newer copy is the broken one");
});

test("workflows that call each other don't stop the scan", async () => {
  const loop = wf(days("push", "release"), { text: "    uses: ./.github/workflows/b.yml\n", called: "    uses: ./.github/workflows/a.yml\n" });
  assert.deepEqual((await scan({ "o/loop": loop, "o/r": wf(days("schedule"), { id: 2 }) })).map((f) => f.repo), ["o/loop", "o/r"]);
});

test("a read is tried again when the connection drops or GitHub fails, and a write isn't", async (t) => {
  const answers = [new TypeError("fetch failed"), { status: 502, ok: false, text: async () => "" }, { status: 200, ok: true, json: async () => "read" }];
  const fetched = t.mock.method(globalThis, "fetch", async () => { const a = answers[fetched.mock.callCount()]; if (a instanceof Error) throw a; return a; });
  assert.equal(await call("GET", "/x", undefined, { waitMs: 0 }), "read");
  fetched.mock.resetCalls();
  await assert.rejects(call("POST", "/x", {}, { waitMs: 0 }), /fetch failed/);
  assert.equal(fetched.mock.callCount(), 1);
});
