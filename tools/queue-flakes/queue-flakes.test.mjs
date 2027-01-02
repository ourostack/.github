import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import { failedIn, failedJobs, issueFor, laterBuilds, lookAt, main, raise, recorded, runsFor, testsIn, verdict } from "./queue-flakes.mjs";
import { saysChance, testId } from "../rearm-merges/own-tests.mjs";

const recordedData = JSON.parse(readFileSync(new URL("fixtures/recorded.json", import.meta.url), "utf8"));
const { repo, mac, rerun, repaired } = recordedData;
const clone = (value) => JSON.parse(JSON.stringify(value));
const SINCE = Date.parse("2026-12-30T07:10:00Z");
const NOW = Date.parse("2026-12-30T11:00:00Z");
const TEST = "events::a_pattern_covering_multiple_repositories_does_not_ask_for_a_list";
const BARE = TEST.split("::")[1];
const baseOf = (run) => run.head_branch.slice(-40);
const files = (list) => list.map((filename) => ({ filename, status: "modified", patch: `@@ -1 +1 @@\n+${filename}` }));
const person = { __typename: "User" }, bot = { __typename: "Bot" };
const issue = ({ comment, ...rest }, comments = comment ? [{ body: comment, author: person }] : []) =>
  ({ state: "OPEN", closedAt: null, author: person, body: "", ...rest, comments: { nodes: comments } });

// GitHub, answering from the recorded data. `issues` keeps what is posted, as GitHub does.
function github({ runs, jobs, logs = {}, compares = {}, issues = [], required = ["rust-v2", "rust-v2-sim"] }) {
  const posts = [], read = [];
  return {
    posts, read, issues,
    get(path) {
      if (path.includes("/actions/runs?")) {
        const found = runs.filter((r) => (r.event ?? "merge_group") === /event=(\w+)/.exec(path)[1]);
        return { total_count: found.length, workflow_runs: path.endsWith("page=1") ? found : [] };
      }
      const run = /actions\/runs\/(\d+)\/jobs/.exec(path)?.[1];
      if (run) return { total_count: (jobs[run] ?? []).length, jobs: jobs[run] ?? [] };
      const job = /actions\/jobs\/(\d+)$/.exec(path)?.[1];
      if (job) return Object.values(jobs).flat().find((j) => j.id === Number(job));
      if (path.includes("/rules/branches/")) return [{ type: "required_status_checks", parameters: { required_status_checks: required.map((context) => ({ context })) } }];
      const range = /compare\/(\w+\.\.\.\w+)/.exec(path)[1];
      return compares[range] ?? { status: "diverged", files: [] };
    },
    graphql(query, { states, ids }) {
      if (ids) return { nodes: ids.map((id) => {
        const run = runs.find((r) => r.node_id === id);
        return { checkSuite: { checkRuns: { pageInfo: { hasNextPage: false },
          nodes: (jobs[run.id] ?? []).map((j) => ({ databaseId: j.id, name: j.name, conclusion: j.conclusion.toUpperCase(),
            completedAt: j.completed_at, detailsUrl: j.html_url })) } } };
      }) };
      if (query.includes("organization")) return { organization: { repositories: { pageInfo: { hasNextPage: false }, nodes: [{ nameWithOwner: repo, isPrivate: false, hasIssuesEnabled: true, mergeQueue: { id: "q" } }] } } };
      return { repository: { issues: { pageInfo: { hasNextPage: false }, nodes: clone(issues.filter((i) => states === i.state)) } } };
    },
    post(path, body) {
      posts.push({ path, ...body });
      const number = /issues\/(\d+)\/comments$/.exec(path)?.[1];
      if (number) issues.find((i) => i.number === Number(number)).comments.nodes.push({ body: body.body, author: bot });
      else issues.push(issue({ number: 9000 + posts.length, ...body, author: bot }));
      return { number: issues.at(-1).number };
    },
    log(url) {
      read.push(url);
      return logs[/job\/(\d+)/.exec(url)[1]] ?? "";
    },
  };
}

const macData = () => ({
  runs: clone([mac.failed, ...mac.later]),
  jobs: mac.jobs,
  logs: { 163068869873: mac.log.join("\n") },
  compares: { [`${mac.failed.head_sha}...${mac.later.at(-1).head_sha}`]: { status: mac.status, files: files(mac.files) } },
  issues: [issue(mac.issue)],
});
const look = (api, options = {}) => lookAt(api, repo, { since: SINCE, now: NOW, log: () => {}, ...options });

test("the recorded logs name their failed test, and compile and lint errors aren't tests", () => {
  assert.deepEqual(testsIn(mac.log.join("\n")), [TEST]);
  assert.deepEqual(testsIn("error[E0034]: multiple applicable items in scope\n  --> crates/a.rs:1:1\nerror: unused\n  --> crates/b.rs:1:1\nsrc/a.ts(1,2): error TS2304: x\n/w/src/a.ts\n  1:2  error  nope  no-undef\n"), []);
});

test("the jobs of an attempt count when a required check failed in it", () => {
  const jobs = mac.jobs[mac.failed.id];
  assert.deepEqual(failedJobs(jobs, new Set(["rust-v2"])).map((j) => j.name), ["rust (macos-latest)", "rust-v2"]);
  assert.deepEqual(failedJobs(jobs, new Set(["something else"])), []);
});

test("#4921's Mac failure reaches #4821 as not known, with what else was in the build that passed", () => {
  const api = github(macData());
  const done = look(api);
  assert.deepEqual(done.map((d) => [d.test, d.issue, d.verdict]), [[TEST, 4821, "not known"]]);
  assert.equal(api.posts.length, 1);
  assert.equal(api.posts[0].path, `repos/${repo}/issues/4821/comments`);
  const { body } = api.posts[0];
  for (const part of [TEST, "actions/runs/52689683988/job/163068869873", "actions/runs/52689690201/job/163069297927", "building #4921", "#4942", "**not known**", "cargo-off-host.yml", "and "])
    assert.ok(body.includes(part), part);
  assert.doesNotMatch(body, /\*\*chance\*\*/);
});

test("a later build's job counts only if it ran the step that failed", () => {
  const verdicts = (conclusion) => {
    const data = macData();
    data.jobs = clone(data.jobs);
    for (const j of Object.values(data.jobs).flat()) {
      if (j.name === "rust (macos-latest)") j.steps = [{ name: "See whether the engine changed", conclusion: "success" },
        { name: "Test", conclusion: j.conclusion === "success" ? conclusion : j.conclusion }];
    }
    return look(github(data)).map((d) => d.verdict);
  };
  assert.deepEqual(verdicts("success"), ["not known"]);
  assert.deepEqual(verdicts("skipped"), []);
});

test("a failed run that no later build could show passing is not read", () => {
  const data = macData();
  // Without the intermediate builds, nothing shows #4942's holds the failed commit.
  data.runs = [data.runs[0], data.runs.at(-1)];
  const api = github(data);
  const get = api.get.bind(api);
  const asked = [];
  api.get = (path) => (asked.push(path), get(path));
  assert.deepEqual([...look(api)], []);
  assert.deepEqual(asked.filter((path) => !path.includes("/actions/runs?")), []);
});

test("a required check failure is recorded even if the workflow was later cancelled", () => {
  const data = macData();
  data.runs[0].conclusion = "cancelled";
  data.runs[0].node_id = "failed";
  assert.deepEqual(look(github(data)).map((d) => [d.issue, d.verdict]), [[4821, "not known"]]);
});

test("cancelled builds without failed required checks are screened in batches, not read one at a time", () => {
  const data = macData();
  for (let i = 0; i < 120; i++) data.runs.push({ ...data.runs[0], id: 1000 + i, node_id: `cancelled-${i}`, conclusion: "cancelled" });
  const api = github(data), batches = [], paths = [];
  const graphql = api.graphql.bind(api), get = api.get.bind(api);
  api.graphql = (query, variables) => {
    if (variables.ids) batches.push(variables.ids.length);
    return graphql(query, variables);
  };
  api.get = (path) => (paths.push(path), get(path));
  assert.deepEqual(look(api).map((d) => [d.issue, d.verdict]), [[4821, "not known"]]);
  assert.deepEqual(batches, [50, 50, 20]);
  assert.equal(paths.some((path) => /runs\/10\d\d\/jobs/.test(path)), false);
});

test("screening a cancelled build does not hide its successful jobs as recovery evidence", () => {
  const data = macData();
  for (const run of [data.runs[0], data.runs.at(-1)]) run.head_commit = { tree_id: "t" };
  const recovered = data.runs.at(-1);
  recovered.conclusion = "cancelled";
  recovered.node_id = "recovered";
  data.runs.push({ ...recovered, id: 99, node_id: "tail" });
  assert.deepEqual(look(github(data)).map((d) => [d.issue, d.verdict]), [[4821, "chance"]]);
});

test("first-attempt failures and recovery jobs are read together without individual REST job requests", () => {
  const data = macData();
  for (const run of data.runs) run.node_id = `run-${run.id}`;
  const api = github(data), get = api.get.bind(api), paths = [];
  api.get = (path) => (paths.push(path), get(path));
  assert.deepEqual(look(api).map((d) => [d.issue, d.verdict]), [[4821, "not known"]]);
  assert.equal(paths.some((path) => /runs\/\d+\/jobs/.test(path)), false);
});

for (const checks of [null, { pageInfo: { hasNextPage: true }, nodes: [] }]) {
  test(`a cancelled build with ${checks ? "incomplete" : "missing"} checks still reads its jobs`, () => {
    const data = macData();
    data.runs[0].conclusion = "cancelled";
    data.runs[0].node_id = "failed";
    const api = github(data), graphql = api.graphql.bind(api);
    api.graphql = (query, variables) => variables.ids
      ? { nodes: [{ checkSuite: { checkRuns: checks } }] } : graphql(query, variables);
    assert.deepEqual(look(api).map((d) => [d.issue, d.verdict]), [[4821, "not known"]]);
  });
}

for (const conclusion of ["failure", "cancelled"]) {
  test(`a recovered job counts even when the later workflow ends in ${conclusion}`, () => {
    const data = macData();
    data.runs.at(-1).conclusion = conclusion;
    for (const run of [data.runs[0], data.runs.at(-1)]) run.head_commit = { tree_id: "t" };
    assert.deepEqual(look(github(data)).map((d) => [d.issue, d.verdict]), [[4821, "chance"]]);
  });
}

test("looking again writes nothing, and reads no recorded job's log", () => {
  const api = github(macData());
  look(api);
  api.read.length = 0;
  assert.deepEqual([...look(api)], []);
  assert.equal(api.posts.length, 1);
  // The gate names no test, so it has no record and is read again.
  assert.deepEqual(api.read.map((url) => url.split("/").at(-1)), ["163100166765"]);
});

test("only a bot's record counts", () => {
  const marker = "<!-- ourostack:queue-flakes job=1 test=abc of=1 -->";
  assert.equal(recorded([issue({ number: 1, body: marker })]).size, 0);
  assert.equal(recorded([issue({ number: 1 }, [{ body: marker, author: bot }])]).size, 1);
});

test("a failure from before the time asked for is left alone", () => {
  assert.deepEqual([...look(github(macData()), { since: Date.parse("2026-12-30T07:13:00Z") })].map((d) => d.test), []);
});

test("the same test failing again adds to the issue the first failure opened, and opens no second one", () => {
  const data = macData();
  data.issues = [];
  // #4956's build, cancelled that day, stood on the failed one, and #4942's stands on it. Here it fails the same way.
  const again = { ...data.runs.find((r) => r.id === mac.later[0].id), id: 2, conclusion: "failure" };
  data.runs.push(again);
  const [failed] = mac.jobs[mac.failed.id].filter((j) => j.name === "rust (macos-latest)");
  data.jobs = { ...data.jobs, 2: mac.jobs[mac.failed.id].map((j) => ({ ...j, id: j.id + 1 })) };
  data.logs[failed.id + 1] = data.logs[failed.id];
  data.compares[`${again.head_sha}...${mac.later.at(-1).head_sha}`] = { status: "ahead", files: files(["a.rs"]) };
  const api = github(data);
  look(api);
  assert.deepEqual(api.posts.map((p) => p.path), [`repos/${repo}/issues`, `repos/${repo}/issues/9001/comments`]);
  assert.equal(api.posts[0].title, `Failed in the merge queue and passed later: ${TEST}`);
  assert.ok(api.posts[0].body.includes("actions/runs/52689683988"));

  // And in a later look, when the issue is the one an earlier look opened.
  data.issues = api.issues.map((i) => ({ ...i, comments: { nodes: i.comments.nodes.slice(0, 0) } }));
  const next = github(data);
  look(next);
  assert.deepEqual(next.posts.map((p) => p.path), [`repos/${repo}/issues/9001/comments`]);
});

test("a rerun of the same commit that passes is chance", () => {
  const data = { runs: [clone(rerun.failed)], jobs: rerun.jobs, logs: { 162726667365: rerun.log.join("\n") }, issues: [issue(mac.issue)] };
  data.runs[0].node_id = "rerun";
  const api = github(data);
  const graphql = api.graphql.bind(api);
  api.graphql = (query, variables) => {
    assert.equal(variables.ids?.includes("rerun") ?? false, false);
    return graphql(query, variables);
  };
  const done = look(api, { since: Date.parse("2026-12-29T07:10:00Z") });
  assert.deepEqual(done.map((d) => [d.issue, d.verdict]), [[4821, "chance"]]);
  assert.ok(done[0].body.includes("actions/runs/52585578684/job/162838479803"));
});

test("a pull request's job that passes when it is run again is recorded, but not as chance", () => {
  const ours = { ...clone(rerun.failed), event: "pull_request", head_branch: "fix-it", head_repository: { full_name: repo } };
  const data = (run) => ({ runs: [run], jobs: rerun.jobs, logs: { 162726667365: rerun.log.join("\n") }, required: ["something else"] });
  const since = Date.parse("2026-12-29T07:10:00Z");
  const api = github(data(ours));
  look(api, { since, queue: false });
  const [{ title, body }] = api.posts;
  assert.ok(title.startsWith("Failed on a pull request and passed when run again: "), title);
  assert.ok(body.includes("actions/runs/52585578684/job/162838479803") && body.includes(ours.head_sha), body);
  assert.equal(saysChance(api.issues[0], testsIn(rerun.log.join("\n"))[0]), false);
  look(api, { since, queue: false });
  assert.equal(api.posts.length, 1);
  for (const other of [{ ...ours, head_repository: { full_name: "stranger/ouroboros" } }, { ...ours, head_repository: null }, { ...ours, run_attempt: 1 }]) {
    assert.deepEqual(look(github(data(other)), { since }), []);
  }
});

test("a pull request's failure is recorded once, and when it passes a day later", () => {
  const ours = { ...clone(rerun.failed), event: "pull_request", head_branch: "fix-it", head_repository: { full_name: repo }, run_attempt: 3 };
  const at = (job, run_attempt, id, day) => ({ ...clone(job), id, run_attempt, html_url: `https://github.com/${repo}/actions/runs/${ours.id}/job/${id}`,
    started_at: `2026-12-${day}T08:00:00Z`, completed_at: `2026-12-${day}T09:00:00Z` });
  const all = rerun.jobs[ours.id];
  const failed = all.find((j) => j.id === 162726667365), passed = all.find((j) => j.name === failed.name && j.conclusion === "success");
  const log = rerun.log.join("\n");
  // The second attempt ran something else again, so it has a copy of this failure.
  const api = github({ runs: [ours], jobs: { [ours.id]: [at(failed, 2, 2, 29), at(passed, 3, 3, 30), at(failed, 1, 1, 29)] }, logs: { 1: log, 2: log } });
  const since = Date.parse("2026-12-30T07:10:00Z");
  assert.deepEqual(look(api, { since, queue: false }).map((d) => d.job), [1]);
  assert.deepEqual(look(api, { since: Date.parse("2026-12-30T10:00:00Z"), queue: false }), []);
});

test("a run GitHub can't read doesn't hide the ones after it, and one nothing happened to isn't read", () => {
  const ours = { ...clone(rerun.failed), event: "pull_request", head_branch: "fix-it", head_repository: { full_name: repo } };
  const big = { ...ours, id: 1, created_at: "2026-12-28T00:00:00Z" };
  const since = Date.parse("2026-12-29T07:10:00Z");
  const reads = (updated_at) => {
    const api = github({ runs: [{ ...big, updated_at }, ours], jobs: rerun.jobs, logs: { 162726667365: rerun.log.join("\n") } });
    const { get } = api, asked = [];
    api.get = (path) => {
      if (path.includes("/runs/1/jobs")) { asked.push(path); throw new Error("gh: Server Error (HTTP 502)"); }
      return get(path);
    };
    const done = look(api, { since, queue: false });
    return [done.length, Boolean(done.failed), asked.length];
  };
  assert.deepEqual(reads("2026-12-29T09:00:00Z"), [1, false, 1]);
  assert.deepEqual(reads("2026-12-29T03:00:00Z"), [1, false, 0]);
});

test("a record on somebody's issue doesn't make their older words about another test say this one fails by chance", () => {
  const ours = { ...clone(rerun.failed), event: "pull_request", head_branch: "fix-it", head_repository: { full_name: repo } };
  const log = rerun.log.join("\n"), [name] = testsIn(log);
  const flaky = { body: "That one is flaky: https://github.com/o/r/actions/runs/77", author: person };
  const api = github({ runs: [ours], jobs: rerun.jobs, logs: { 162726667365: log },
    issues: [issue({ number: 7, title: "Slow tests" }, [{ body: `\`${name}\` is slow`, author: person }, flaky])] });
  assert.deepEqual(look(api, { since: Date.parse("2026-12-29T07:10:00Z"), queue: false }).map((d) => d.issue), [7]);
  assert.equal(saysChance(api.issues[0], name), false);
  api.issues[0].comments.nodes.push(flaky);
  assert.equal(saysChance(api.issues[0], name), true);
});

test("another build of an identical tree that passes is chance", () => {
  const data = macData();
  for (const run of [data.runs[0], data.runs.at(-1)]) run.head_commit = { tree_id: "t" };
  assert.deepEqual(look(github(data)).map((d) => d.verdict), ["chance"]);
});

test("#4652 broke its own build and was repaired, so nothing is recorded", () => {
  const [later] = repaired.later;
  const data = {
    runs: clone([repaired.failed, later]),
    jobs: repaired.jobs,
    // Even where the failed job's log names a test.
    logs: { 162491440038: mac.log.join("\n"), 162491440158: mac.log.join("\n") },
    compares: {
      [`${repaired.failed.head_sha}...${later.head_sha}`]: { status: repaired.status, files: [] },
      [`${baseOf(repaired.failed)}...${baseOf(later)}`]: { status: "ahead", files: files(["main.rs"]) },
      [`${baseOf(repaired.failed)}...${repaired.failed.head_sha}`]: { status: "ahead", files: files(repaired.failedChange) },
      [`${baseOf(later)}...${later.head_sha}`]: { status: "ahead", files: files(repaired.laterChange) },
    },
  };
  const api = github(data);
  assert.deepEqual([...look(api, { since: Date.parse("2026-12-29T07:10:00Z") })], []);
  assert.deepEqual(api.posts, []);
  assert.deepEqual(api.read, []);
});

test("the same pull request built again with the same lines is not known, but not after something ahead was taken out", () => {
  const [later] = repaired.later;
  const job = repaired.jobs[repaired.failed.id][1];
  const of = (status, moved) => {
    const compares = {
      [`${baseOf(repaired.failed)}...${baseOf(later)}`]: { status, files: files(["main.rs"]) },
      [`${baseOf(repaired.failed)}...${repaired.failed.head_sha}`]: { files: files(repaired.failedChange) },
      // Main moving a line leaves the pull request's own lines as they were.
      [`${baseOf(later)}...${later.head_sha}`]: { files: files(repaired.failedChange).map((f) => ({ ...f, patch: f.patch.replace("-1 +1", moved) })) },
    };
    const read = { jobs: (run) => repaired.jobs[run.id], steps: () => [], compare: (a, b) => compares[`${a}...${b}`] ?? { status: "diverged" } };
    return verdict(read, laterBuilds([repaired.failed, later])(repaired.failed), repaired.failed, job);
  };
  assert.deepEqual([of("ahead", "-9 +9").kind, of("ahead", "-9 +9").changed], ["not known", ["main.rs"]]);
  assert.equal(of("diverged", "-9 +9"), null);
});

test("an open issue is preferred, and one closed after the failure still takes it", () => {
  const at = "2026-12-30T07:12:51Z";
  const closed = issue({ number: 1, title: TEST, state: "CLOSED", closedAt: "2026-12-30T09:00:00Z" });
  assert.equal(issueFor([closed], TEST, at).number, 1);
  assert.equal(issueFor([closed, issue(mac.issue)], TEST, at).number, 4821);
  assert.equal(issueFor([{ ...closed, closedAt: "2026-12-30T01:00:00Z" }], TEST, at), null);
  // A longer name, another module's test of the same name, and a short last part are not this test.
  assert.equal(issueFor([issue({ number: 2, title: `${TEST}_twice other::${BARE}` })], TEST, at), null);
  assert.equal(issueFor([issue({ number: 3, title: "it works" })], "events::works", at), null);
});

test("a dry run writes nothing", () => {
  const api = github(macData());
  const said = [];
  assert.equal(main(["--dry-run", "--since", "2026-12-30T07:10:00Z"], api, { now: NOW, log: (line) => said.push(line) }), 0);
  assert.deepEqual(api.posts, []);
  assert.ok(said.some((line) => line.includes("would go on #4821")), said.join("\n"));
  assert.equal(said.at(-1), "1 to record");
});

test("a run that can't be read fails the command and leaves the others", () => {
  const data = macData();
  data.runs.unshift({ ...data.runs[0], id: 3 });
  const api = github(data);
  const get = api.get.bind(api);
  api.get = (path) => {
    if (path.includes("runs/3/jobs")) throw new Error("gh: Not Found (HTTP 404)");
    return get(path);
  };
  assert.equal(main(["--since", "2026-12-30T07:10:00Z"], api, { now: NOW, log: () => {} }), 1);
  assert.equal(api.posts.length, 1);
});

test("GitHub's own trouble is a warning, not a failure", () => {
  const api = github(macData());
  api.get = () => { throw new Error("gh: API rate limit exceeded (HTTP 403)"); };
  assert.equal(main([], api, { now: NOW, log: () => {} }), 0);
  api.graphql = api.get;
  assert.equal(main([], api, { now: NOW, log: () => {} }), 0);
});

test("a list past GitHub's limit is read in halves", () => {
  const api = { get: (path) => {
    const [, from, to] = /created=(.+?)\.\.(.+?)&/.exec(path);
    const whole = Date.parse(to) - Date.parse(from) > 3600000;
    return { total_count: whole ? 1001 : 1, workflow_runs: path.endsWith("page=1") ? [{ id: Date.parse(from), created_at: from }] : [] };
  } };
  assert.equal(runsFor(api, repo, "merge_group", 0, 4 * 3600000).length, 4);
});

// Issues as the labelling reads them, in order; `logs` by job.
function raising(issues, { label = { id: "L" }, logs = {}, jobs = {} } = {}) {
  const posts = [], read = [];
  const nodes = issues.map((i, at) => ({ number: at + 1, title: "", body: "", createdAt: iso(SINCE + 1), author: person, authorAssociation: "MEMBER", ...i,
    labels: { nodes: (i.labels ?? []).map((name) => ({ name })) }, timelineItems: { nodes: (i.had ?? []).map((name) => ({ label: { name } })) },
    comments: { nodes: (i.comments ?? []).map((body) => ({ body, author: bot })) } }));
  const api = {
    graphql: () => ({ repository: { label, issues: { pageInfo: { hasNextPage: false }, nodes } } }),
    get: (path) => {
      const all = jobs[/runs\/(\d+)/.exec(path)[1]] ?? [], page = Number(/&page=(\d+)/.exec(path)[1]);
      return { total_count: all.length, jobs: all.slice((page - 1) * 50, page * 50) };
    },
    log: (url) => { read.push(url); return logs[/job\/(\d+)/.exec(url)[1]] ?? ""; },
    post: (path, body) => { posts.push([path, body]); return {}; },
  };
  return { api, posts, read, raised: (options) => raise(api, repo, { since: SINCE, log: () => {}, ...options }) };
}
const iso = (ms) => new Date(ms).toISOString();
const record = (job, of, test = TEST) => `- Test: \`${test}\`\n\n<!-- ourostack:queue-flakes job=${job} test=${testId(test)} of=${of} -->`;

test("an issue with the recorder's record gets `priority`, and a burst in one job doesn't until the test fails in another", () => {
  const { raised, posts } = raising([
    { author: bot, body: record(1, 1) },
    { author: bot, body: record(2, 14) },
    { author: bot, body: record(3, 14), comments: [record(4, 14)] },
    { title: "Flaky: the pattern test", body: `\`${BARE}\``, comments: [record(5, 1)] },
    { title: "The sky test sometimes fails", comments: [record(6, 1)] },
    { title: "Flaky: the menu", body: "`a.test.ts > menu — closes`", comments: [record(7, 1, "a.test.ts > menu   closes")] },
    { title: "Flaky: the pattern test", body: `\`${BARE}\``, comments: [record(8, 1)], authorAssociation: "NONE" },
    { title: "Ask for a list", body: `\`${BARE}\``, comments: [record(9, 1)] },
    { title: "Stopping a job says it can't be confirmed", body: `\`${BARE}\``, comments: [record(10, 1), record(11, 1)] },
  ]);
  assert.deepEqual(raised(), [1, 3, 4, 6, 9]);
  assert.deepEqual(posts[0], [`repos/${repo}/issues/1/labels`, { labels: ["priority"] }]);
});

test("the label is given once, and not where main is already red for it", () => {
  const known = { author: bot, body: record(1, 1) };
  assert.deepEqual(raising([{ ...known, labels: ["priority"] }, { ...known, had: ["priority"] }, { ...known, labels: ["fixes-main"] }]).raised(), []);
});

test("a repository without the label gets it first, and a dry run writes nothing", () => {
  const known = { author: bot, body: record(1, 1) };
  const { raised, posts } = raising([known, known], { label: null });
  assert.deepEqual(raised({ dryRun: true }), [1, 2]);
  assert.deepEqual(posts, []);
  raised();
  assert.deepEqual(posts.map(([path]) => path), ["labels", "issues/1/labels", "issues/2/labels"].map((p) => `repos/${repo}/${p}`));
});

test("somebody's own issue counts when the run it links failed the test it names", () => {
  const run = (id) => `https://github.com/${repo}/actions/runs/${id}`;
  const fold = { title: "The Duo typing test sometimes stops", body: `\`FoldPostureTests.testTypingSurvivesTheFold\` in ${run(7)}/job/70` };
  const logs = {
    70: "2026-12-31T16:22:00.0Z Test Case '-[FeelUITests.FoldPostureTests testTypingSurvivesTheFold]' failed (35.9 seconds).",
    74: "2026-12-31T16:22:00.0Z not ok: a killed one is replaced",
    73: [1, 2, 3, 4].map((n) => `test store::tests::case_number_${n} ... FAILED`).join("\n"),
    71: "The self-hosted runner lost communication with the server.",
  };
  const jobs = { 8: [...Array.from({ length: 60 }, (_, i) => ({ id: 200 + i, conclusion: "success" })), { id: 70, conclusion: "failure", html_url: `${run(8)}/job/70` }] };
  const { raised, read } = raising([
    fold,
    { ...fold, body: fold.body.replace("/7/job/70", "/8") },
    { ...fold, body: fold.body.replace("job/70", "job/71") }, // a lost machine
    { ...fold, body: fold.body.replace("testTypingSurvivesTheFold", "testAnotherThingAltogether") },
    { ...fold, title: "Keep what was typed when the phone is folded" },
    { ...fold, authorAssociation: "NONE" },
    { ...fold, createdAt: iso(SINCE - 1) },
    { ...fold, body: `\`store::tests::case_number_3\` in ${run(7)}/job/73` }, // many at once
    { ...fold, body: `"a killed one is replaced" in ${run(7)}/job/74` },
    { ...fold, authorAssociation: "CONTRIBUTOR", author: { ...person, login: "arimendelow" } }, // as a workflow's token sees it
  ], { logs, jobs });
  assert.deepEqual(raised(), [1, 2, 9, 10]);
  assert.equal(read.length, 7);
});

test("failed tests are read from Apple's and Node's logs too", () => {
  assert.deepEqual(failedIn([
    "✘ Test \"Enter closes the menu\" recorded an issue at ReplayKitTests.swift:20:5: Expectation failed",
    "✘ Test enterClosesTheMenuForGood() failed after 0.5 seconds with 1 issue.",
    "✘ Test run with 5 tests failed after 1 second with 1 issue.",
    "✖ a killed one is replaced on the next call (12.5ms)",
  ].join("\n")).sort(), ["Enter closes the menu", "a killed one is replaced on the next call", "enterClosesTheMenuForGood"]);
});
