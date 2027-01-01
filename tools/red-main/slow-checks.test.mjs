import { test } from "node:test";
import assert from "node:assert/strict";
import { REPORTER, markerFor, reportAll, reportSlowChecks, titleFor } from "./slow-checks.mjs";

const NOW = Date.parse("2026-12-31T12:00:00Z");
const PATH = ".github/workflows/rust-v2.yml";
const MAC = "rust (macos-latest)";
let id = 0;
const iso = (t) => new Date(t).toISOString();
// Passed runs, the first `ago` hours ago and then ten minutes apart. `jobs` is minutes by name; null is a skipped job.
const runs = (n, jobs, { event = "merge_group", ago = 40, path = PATH, branch } = {}) => Array.from({ length: n }, (_, i) => {
  const began = NOW - ago * 3600000 + i * 600000;
  id += 1;
  const longest = Math.max(0, ...Object.values(jobs));
  return { id, path, event, head_branch: branch ?? `b${id}`, head_repository: { id: 1 }, repository: { id: 1 }, run_attempt: 1, created_at: iso(began), run_started_at: iso(began), updated_at: iso(began + longest * 60000), html_url: `https://github.com/o/r/actions/runs/${id}`,
    jobs: Object.entries(jobs).map(([name, m]) => ({ name, conclusion: m === null ? "skipped" : "success", completed_at: iso(began + m * 60000), steps: m === null ? [] : [{ started_at: iso(began) }] })) };
});

// A repository with its runs and issues, answering as GitHub does.
function github(...issues) {
  const g = { issues, writes: [], reads: [], searches: 0, runs: [], required: [], events: [], files: [PATH] };
  g.get = async (path) => {
    g.reads.push(path);
    const url = new URL(path, "https://x");
    const page = Number(url.searchParams.get("page") ?? 1);
    const size = Number(url.searchParams.get("per_page") ?? 100);
    const cut = (all) => all.slice((page - 1) * size, page * size);
    if (url.pathname.endsWith("/actions/runs")) return { workflow_runs: cut(g.runs.filter((r) => r.event === url.searchParams.get("event")).sort((a, b) => b.id - a.id)) };
    const run = /\/actions\/runs\/(\d+)\/jobs$/.exec(url.pathname);
    if (run) return { jobs: cut(g.runs.find((r) => r.id === Number(run[1])).jobs) };
    if (url.pathname.endsWith("/issues")) return cut(g.issues.filter((i) => i.user.login === url.searchParams.get("creator")));
    const events = /\/issues\/(\d+)\/events$/.exec(url.pathname);
    if (events) return cut(g.events.filter((e) => e.number === Number(events[1])));
    if (url.pathname.endsWith("/rules/branches/main")) return [{ type: "deletion" }, { type: "required_status_checks", parameters: { required_status_checks: g.required.map((context) => ({ context })) } }];
    if (url.pathname.endsWith("/branches/main")) return { protection: { required_status_checks: { contexts: g.classic ?? [] } } };
    const one = /\/issues\/(\d+)(\/comments)?$/.exec(url.pathname);
    if (one) {
      const issue = g.issues.find((i) => i.number === Number(one[1]));
      return one[2] ? issue.talk.slice((page - 1) * 100, page * 100) : issue;
    }
    const file = /\/contents\/(.+)$/.exec(url.pathname)?.[1];
    if (g.files.includes(file)) return {};
    throw new Error("404 ");
  };
  // GitHub's search: by words in an open issue's title, or by what a comment says.
  g.search = async (path) => {
    g.searches++;
    const q = decodeURIComponent(path);
    const words = /in:comments "([^"]+)"/.exec(q)?.[1];
    return { items: structuredClone(g.issues.filter((i) => (words ? i.talk?.some((c) => c.body.includes(words)) : i.state === "open" && /minutes|hour/i.test(i.title)))) };
  };
  const label = (issue, names) => {
    issue.labels.push(...names.map((name) => ({ name })));
    g.events.push(...names.map((name) => ({ number: issue.number, event: "labeled", label: { name } })));
  };
  g.send = async (method, path, data) => {
    g.writes.push(method);
    const more = /\/issues\/(\d+)\/(comments|labels)$/.exec(path);
    if (more) {
      const issue = g.issues.find((i) => i.number === Number(more[1]));
      if (more[2] === "labels") label(issue, data.labels);
      else issue.comments = issue.talk.push({ body: data.body, user: { login: REPORTER }, author_association: "NONE" });
      return {};
    }
    if (method === "POST") {
      g.issues.push({ number: g.issues.length + 1, state: "open", user: { login: REPORTER }, html_url: `https://github.com/o/r/issues/${g.issues.length + 1}`, ...data, labels: [] });
      label(g.issues.at(-1), data.labels ?? []);
      return g.issues.at(-1);
    }
    return Object.assign(g.issues.find((i) => path.endsWith(`/${i.number}`)), data);
  };
  g.scan = (...groups) => { g.runs = groups.flat(); return reportSlowChecks("o/r", { get: g.get, send: g.send, search: g.search, now: NOW }); };
  return g;
}
const shut = (g, reason, hoursAgo) => Object.assign(g.issues[0], { state: "closed", state_reason: reason, closed_at: iso(NOW - hoursAgo * 3600000) });
const labels = (issue) => issue.labels.map((l) => l.name);
const named = (issue) => [...issue.body.matchAll(/^- `(.+?)`/gm)].map((m) => m[1]);

test("ouroboros's Mac tests, slow in every run, are found and named with their time, in one issue for the workflow", async () => {
  const g = github();
  const slow = runs(12, { [MAC]: 38, "rust (windows-latest, daemon)": 24, lint: 3 });
  await g.scan(slow);
  await g.scan(slow);
  assert.equal(g.issues.length, 1);
  assert.equal(g.issues[0].title, titleFor(PATH));
  assert.deepEqual(named(g.issues[0]), [MAC, "rust (windows-latest, daemon)"]);
  assert.match(g.issues[0].body, /`rust \(macos-latest\)` in the merge queue: usually 38\.0 min\. 12 of its newest 12 passed runs took ten minutes or more, the slowest 38\.0 min/);
});

test("hundreds of quick pull request runs don't hide the merge queue's, and cost no job reads", async () => {
  const g = github();
  await g.scan(runs(250, { [MAC]: 2 }, { event: "pull_request" }), runs(12, { [MAC]: 38 }));
  assert.match(g.issues[0].body, /`rust \(macos-latest\)` in the merge queue/);
  assert.equal(g.reads.filter((p) => p.includes("/jobs")).length, 12);
  // Read together when another job is slow on pull requests, they still count apart.
  const both = github();
  await both.scan(runs(20, { [MAC]: 2, lint: 11 }, { event: "pull_request" }), runs(12, { [MAC]: 38 }));
  assert.deepEqual(both.issues[0].body.match(/^- `.+?` [\w ]+/gm), ["- `rust (macos-latest)` in the merge queue", "- `lint` on pull requests"]);
});

test("it takes more than one run in ten, from ten branches, and nothing said about fewer", async () => {
  const count = async (...groups) => { const g = github(); await g.scan(...groups); return g.issues.length; };
  assert.equal(await count(runs(17, { [MAC]: 5 }), runs(3, { [MAC]: 12 }, { ago: 20 })), 1);
  assert.equal(await count(runs(18, { [MAC]: 5 }), runs(2, { [MAC]: 90 }, { ago: 20 })), 0);
  assert.equal(await count(runs(12, { [MAC]: 9.9 })), 0);
  assert.equal(await count(runs(9, { [MAC]: 38 })), 0);
  assert.equal(await count(runs(12, { [MAC]: 38 }, { event: "push" })), 0);
  assert.equal(await count(runs(12, { [MAC]: 5 }, { event: "pull_request" }), runs(12, { [MAC]: 40 }, { event: "pull_request", branch: "experiment", ago: 20 })), 0, "one branch, again and again");
});

test("it closes only when every newest run is under ten minutes, and never because there were too few", async () => {
  const g = github();
  await g.scan(runs(12, { [MAC]: 38 }));
  const line = /^- .*$/m.exec(g.issues[0].body)[0];
  for (const few of [[], runs(9, { [MAC]: 4 }), runs(12, { [MAC]: null, other: 3 })]) {
    await g.scan(few);
    assert.equal(g.issues[0].state, "open");
    assert.ok(g.issues[0].body.includes(line), "and it keeps its line");
  }
  await g.scan(runs(19, { [MAC]: 4 }), runs(1, { [MAC]: 11 }));
  assert.equal(g.issues[0].state, "open");
  assert.match(g.issues[0].body, /1 of its newest 20/);
  await g.scan(runs(1, { [MAC]: 11 }), runs(20, { [MAC]: 4 }));
  assert.deepEqual([g.issues[0].state, g.issues[0].state_reason], ["closed", "completed"]);
});

test("a fix that closed it isn't undone by the runs from before it, and the same issue opens again on later ones", async () => {
  const g = github();
  const old = runs(12, { [MAC]: 38 });
  await g.scan(old);
  shut(g, "completed", 5);
  await g.scan(old, runs(9, { [MAC]: 38 }, { ago: 4 }));
  assert.deepEqual([g.issues.length, g.issues[0].state], [1, "closed"]);
  await g.scan(old, runs(10, { [MAC]: 38 }, { ago: 4 }));
  assert.deepEqual([g.issues.length, g.issues[0].state], [1, "open"]);
});

test("one closed as not planned or a duplicate stays quiet, also in a later issue for another check", async () => {
  for (const reason of ["not_planned", "duplicate"]) {
    const g = github();
    await g.scan(runs(12, { lint: 11 }));
    shut(g, reason, 30);
    await g.scan(runs(12, { lint: 11 }, { ago: 20 }));
    assert.deepEqual([g.issues.length, g.issues[0].state], [1, "closed"]);
    const both = runs(12, { lint: 11, [MAC]: 60 }, { ago: 10 });
    await g.scan(both);
    await g.scan(both);
    assert.equal(g.issues.length, 2);
    assert.deepEqual(named(g.issues[1]), [MAC]);
  }
});

test("a new title doesn't lead to a second issue, open or closed, and what people wrote around it stays", async () => {
  const g = github();
  await g.scan(runs(12, { [MAC]: 38 }));
  Object.assign(g.issues[0], { title: "Mac tests are slow", body: `My note first.\n\n${g.issues[0].body}\nAnd one after.` });
  await g.scan(runs(12, { [MAC]: 30 }));
  assert.match(g.issues[0].body, /^My note first\.[^]*usually 30\.0 min[^]*And one after\.$/);
  assert.equal(g.issues[0].body.split(markerFor(PATH)).length, 2);
  shut(g, "completed", 35);
  await g.scan(runs(12, { [MAC]: 38 }, { ago: 30 }));
  assert.deepEqual([g.issues.length, g.issues[0].state], [1, "open"]);
});

// What somebody here opened before the finder looked. `talk` is what members said there.
const theirs = (number, title, body, { talk = [], ...rest } = {}) => ({ number, state: "open", title, body, user: { login: "someone" }, author_association: "CONTRIBUTOR", labels: [], comments: talk.length, talk: talk.map((said) => ({ body: said, user: { login: "someone" }, author_association: "MEMBER" })), html_url: `https://github.com/o/r/issues/${number}`, ...rest });
const WAITS = "Pull requests wait two hours for a Mac before the checks start";
const APP = "App tests (simulator)";

test("an issue that's already about a slow check gets one comment and its text stays, and no second one is opened, now or later", async () => {
  const g = github(
    theirs(6, "The app tests take hours", "`App tests`", { author_association: "NONE" }), // a stranger's
    theirs(7, "The app opens after minutes", "App tests"), // not about a check
    theirs(8, "The queue's checks take hours", "The snapshot tests", { talk: ["newapp tests"] }), // another check
    theirs(9, WAITS, "Written by hand.", { talk: ["App tests take 74 minutes."] }));
  await g.scan(runs(12, { [APP]: 84 }));
  assert.deepEqual([g.issues.length, g.issues[3].body, labels(g.issues[3])], [4, "Written by hand.", ["bug"]]);
  assert.match(g.issues[3].talk[1].body, /`App tests \(simulator\)` in the merge queue: usually 84\.0 min/);
  g.issues[3].title = "Macs"; // nothing in the new title says it's about this
  g.issues[3].labels = [];
  await g.scan(runs(12, { [APP]: 60 }));
  assert.deepEqual([g.issues.length, g.issues[3].talk.length, g.issues[3].labels], [4, 2, []]);
  // Another check in that workflow goes there too.
  await g.scan(runs(12, { [APP]: 60, lint: 11 }));
  assert.deepEqual([g.issues.length, g.issues[3].talk.length], [4, 3]);
  assert.match(g.issues[3].talk[2].body, /^- `lint`/m);
  assert.doesNotMatch(g.issues[3].talk[2].body, /App tests/);
});

test("once somebody closes theirs as completed, only later slow runs get an issue of their own, and a declined one stays quiet", async () => {
  const old = runs(12, { [APP]: 84 });
  const g = github(theirs(9, WAITS, "`App tests`"));
  await g.scan(old);
  shut(g, "completed", 5);
  await g.scan(old, runs(9, { [APP]: 84 }, { ago: 4 }));
  assert.equal(g.issues.length, 1);
  await g.scan(old, runs(10, { [APP]: 84 }, { ago: 4 }));
  assert.deepEqual(g.issues.map((i) => i.state), ["closed", "open"]);
  const declined = github(theirs(9, WAITS, "`App tests`"));
  await declined.scan(old);
  shut(declined, "not_planned", 5);
  const both = runs(12, { [APP]: 84, lint: 11 }, { ago: 4 });
  await declined.scan(both);
  await declined.scan(both);
  assert.deepEqual([declined.issues.length, named(declined.issues[1])], [2, ["lint"]]);
});

test("the issue that names most of the slow checks is picked, for each workflow apart, also when ours is open for another check", async () => {
  const g = github(theirs(4, WAITS, "`walk / Two phones` and `Feel on iPhone Duo`"), theirs(5, "The unit tests take hours", "`walk / Two phones`"));
  const other = ".github/workflows/walk.yml";
  g.files.push(other);
  const both = [runs(12, { "walk / Two phones": 25, "Feel on iPhone Duo": 40 }), runs(12, { "Feel on iPhone Duo": 41 }, { path: other })];
  await g.scan(...both);
  await g.scan(...both);
  assert.deepEqual(g.issues.map((i) => i.talk.length), [2, 0]);
  const late = github();
  await late.scan(runs(12, { lint: 11 }));
  late.issues.push(theirs(9, WAITS, "`App tests`"));
  await late.scan(runs(12, { lint: 11, [APP]: 84 }));
  assert.deepEqual([late.issues.length, named(late.issues[0]), late.issues[1].talk.length], [2, ["lint"], 1]);
});

test("a kind of machine, or one word, doesn't make an issue about the check, but its workflow's name does, unless the issue waits", async () => {
  const slow = runs(12, { [MAC]: 38, test: 20, "scripts (1/2)": 12, "Gallery shard 2 (free macos-26, Xcode 26)": 25 });
  const g = github(theirs(9, "A handed-off job waits 15 minutes for CI", "On macos-latest or a free macos-26 the latest test, shard 1/2."));
  await g.scan(slow);
  assert.deepEqual([g.issues.length, g.issues[0].talk.length], [2, 0]);
  const about = ["The Linux and Windows tests take 25 minutes", "Twenty builds of `rust-v2`."];
  const workflow = github(theirs(9, ...about));
  await workflow.scan(slow);
  assert.deepEqual([workflow.issues.length, workflow.issues[0].talk.length], [1, 1]);
  const waits = github(theirs(9, ...about, { labels: [{ name: "waiting" }] }));
  await waits.scan(slow);
  assert.deepEqual([waits.issues.length, waits.issues[0].talk.length], [2, 0]);
});

test("a run whose jobs GitHub can't list at once is read in smaller parts, all of it", async () => {
  const g = github();
  const many = Object.fromEntries(Array.from({ length: 70 }, (_, i) => [`part ${i}`, 2]));
  const get = g.get;
  g.get = async (path) => { if (path.includes("/jobs?per_page=100")) throw new Error("502 Bad Gateway"); return get(path); };
  await g.scan(runs(12, { ...many, [MAC]: 38 }));
  assert.deepEqual(named(g.issues[0]), [MAC]);
});

test("only a workflow with a check that merges wait for is asked for, also when that check just sums up the slow ones", async () => {
  const slow = runs(12, { "App tests (simulator)": 84, ci: 0.1 });
  for (const [required, classic, expected] of [[["ci"], [], ["bug", "asked-for"]], [[], ["App tests (simulator)"], ["bug", "asked-for"]], [["Server"], [], ["bug"]]]) {
    const g = github();
    Object.assign(g, { required, classic });
    await g.scan(slow);
    assert.deepEqual(labels(g.issues[0]), expected);
  }
  const seldom = github();
  seldom.required = ["ci"];
  await seldom.scan(runs(15, { [MAC]: 5, ci: 1 }), runs(5, { [MAC]: 12, ci: 1 }, { ago: 20 }));
  assert.deepEqual(labels(seldom.issues[0]), []);
});

test("runs from before a fix don't make the check urgent again", async () => {
  const own = github();
  own.required = ["ci"];
  const old = runs(12, { [MAC]: 84, ci: 1 }, { ago: 60 });
  await own.scan(old);
  shut(own, "completed", 30);
  own.issues[0].labels = [];
  own.events = [];
  await own.scan(old, runs(10, { [MAC]: 5, ci: 1 }, { ago: 20 }), runs(2, { [MAC]: 12, ci: 1 }, { ago: 10 }));
  await own.scan(old, runs(10, { [MAC]: 5, ci: 1 }, { ago: 20 }), runs(2, { [MAC]: 12, ci: 1 }, { ago: 10 }));
  assert.equal(own.issues[0].state, "open");
  assert.match(own.issues[0].body, /usually 5\.0 min/);
  assert.deepEqual(labels(own.issues[0]), []);
});

test("an issue from before gets the label it lacks, ours or somebody else's, and one that was taken off stays off", async () => {
  const g = github(theirs(9, WAITS, "`App tests`"));
  const other = ".github/workflows/other.yml";
  g.files.push(other);
  const slow = [runs(12, { [APP]: 84, ci: 1 }), runs(12, { lint: 20, ci: 1 }, { path: other })];
  await g.scan(...slow);
  assert.deepEqual(g.issues.map(labels), [["bug"], ["bug"]]);
  g.required = ["ci"];
  await g.scan(...slow);
  assert.deepEqual(g.issues.map(labels), [["bug", "asked-for"], ["bug", "asked-for"]]);
  for (const issue of g.issues) issue.labels = [];
  await g.scan(...slow);
  assert.deepEqual([g.issues.map(labels), g.issues[0].talk.length], [[[], []], 1]);
});

test("what somebody writes in our issue while the runs are read stays", async () => {
  const g = github();
  await g.scan(runs(12, { [MAC]: 38 }));
  const get = g.get;
  g.get = async (path) => {
    const answer = await get(path);
    if (!path.includes("/issues?")) return answer;
    const before = structuredClone(answer);
    g.issues[0].body = `Look at the locks.\n\n${g.issues[0].body.replace(/^Look.*\n\n/, "")}`;
    return before;
  };
  await g.scan(runs(12, { [MAC]: 30 }));
  assert.match(g.issues[0].body, /^Look at the locks\.[^]*usually 30\.0 min/);
});

test("when GitHub's search doesn't answer, nothing is opened until it does", async () => {
  const g = github();
  const answers = g.search;
  for (const refused of [async () => null, async () => ({ incomplete_results: true, items: [] })]) {
    g.search = refused;
    assert.match((await g.scan(runs(12, { [MAC]: 38 }))).join(), /nothing new for .*search didn't answer/);
    assert.equal(g.issues.length, 0);
  }
  g.search = answers;
  await g.scan(runs(12, { [MAC]: 38 }));
  assert.equal(g.issues.length, 1);
  await g.scan(runs(12, { [MAC]: 38 }));
  assert.equal(g.searches, 2, "once everything slow is in an issue of ours, there's nothing to search for");
});

test("a check most runs skip is found further back, as Poopalz's app tests, and one that's slow every time goes first", async () => {
  const g = github();
  const often = (n, ago) => runs(n, { lint: 3, app: null }, { ago, event: "pull_request" });
  const app = (n, ago, m = 84) => runs(n, { lint: 3, app: m }, { ago, event: "pull_request" });
  await g.scan(app(6, 90), often(30, 80), app(3, 60), often(28, 50), app(2, 20));
  assert.deepEqual(named(g.issues[0]), ["app"]);
  assert.match(g.issues[0].body, /11 of its newest 11/);
  assert.deepEqual(labels(g.issues[0]), ["bug"]);
  // The fix is seen as far back, and a check that's gone doesn't cost every run there is.
  await g.scan(often(30, 80), app(3, 70, 4), often(28, 50), app(8, 20, 4));
  assert.equal(g.issues[0].state, "closed");
  const gone = github();
  await gone.scan(app(1, 300), often(400, 200), app(1, 20));
  assert.ok(gone.reads.filter((p) => p.includes("/jobs")).length <= 150);
  const sometimes = github();
  await sometimes.scan(runs(15, { [MAC]: 5 }), runs(5, { [MAC]: 12 }, { ago: 20 }));
  assert.deepEqual(labels(sometimes.issues[0]), []);
  for (let i = 0; i < 2; i++) await sometimes.scan(runs(15, { [MAC]: 5, lint: 20 }), runs(5, { [MAC]: 12, lint: 20 }, { ago: 20 }));
  assert.deepEqual(labels(sometimes.issues[0]), ["bug"]);
});

test("somebody else's issue with our report in it is neither closed nor taken for ours", async () => {
  const g = github();
  await g.scan(runs(12, { [MAC]: 38 }));
  for (const login of ["someone", "other-app[bot]"]) {
    const alone = github({ number: 9, state: "open", user: { login }, title: titleFor(PATH), body: g.issues[0].body });
    await alone.scan(runs(12, { [MAC]: 5 }));
    assert.equal(alone.issues[0].state, "open");
    await alone.scan(runs(12, { [MAC]: 38 }));
    assert.equal(alone.issues.length, 2);
  }
});

test("a check that was split before anyone was told isn't reported, and one only a pull request has isn't either", async () => {
  const g = github();
  await g.scan(runs(12, { [MAC]: 38 }), runs(10, { "rust (macos-latest, 1)": 6 }, { ago: 10 }));
  await g.scan(runs(12, { [MAC]: 38 }, { path: ".github/workflows/new.yml" }));
  assert.equal(g.issues.length, 0);
});

test("a check that moved away after a few fast runs keeps its issue open", async () => {
  const g = github();
  await g.scan(runs(12, { [MAC]: 38 }));
  for (const without of [1, 12]) {
    await g.scan(runs(20, { [MAC]: 4 }), runs(without, { other: 3 }));
    assert.deepEqual([g.issues[0].state, named(g.issues[0])], ["open", [MAC]]);
  }
});

test("a check fixed in one issue doesn't come back in another on its old runs", async () => {
  const g = github();
  const old = runs(12, { lint: 11, [MAC]: 38 });
  await g.scan(runs(12, { lint: 11 }));
  shut(g, "not_planned", 60);
  await g.scan(old);
  Object.assign(g.issues[1], { state: "closed", state_reason: "completed", closed_at: iso(NOW - 20 * 3600000) });
  g.issues[0].state = "open";
  await g.scan(old, runs(3, { lint: 11, [MAC]: 4 }, { ago: 10 }));
  assert.deepEqual(named(g.issues[0]), ["lint"]);
});

test("one fork with many branches doesn't get its own slow job reported", async () => {
  const g = github();
  await g.scan(runs(12, { mine: 38 }, { event: "pull_request" }).map((r) => ({ ...r, head_repository: { id: 2 } })));
  assert.equal(g.issues.length, 0);
});

test("deleting the workflow isn't taken for a fix: its tests may have moved to after the merge", async () => {
  const g = github();
  await g.scan(runs(12, { [MAC]: 38 }));
  g.files = [];
  await g.scan([]);
  assert.equal(g.issues[0].state, "open");
});

test("once it's open again, a check that was fixed before isn't listed on its old runs", async () => {
  const g = github();
  const old = runs(12, { [MAC]: 38, lint: 20 });
  await g.scan(old);
  shut(g, "completed", 20);
  const later = runs(12, { [MAC]: 38, lint: 2 }, { ago: 10 });
  await g.scan(old, later);
  await g.scan(old, later);
  assert.deepEqual([g.issues[0].state, named(g.issues[0])], ["open", [MAC]]);
});

test("a declined issue that somebody opens again keeps its own check, and no check is in two", async () => {
  const g = github();
  const both = runs(12, { lint: 11, [MAC]: 60 });
  await g.scan(runs(12, { lint: 11 }));
  shut(g, "not_planned", 60);
  await g.scan(both);
  g.issues[0].state = "open";
  await g.scan(both);
  assert.deepEqual(g.issues.map(named), [["lint"], [MAC]]);
  await g.scan(runs(12, { lint: 3, [MAC]: 60 }));
  assert.deepEqual(g.issues.map((i) => i.state), ["closed", "open"]);
});

test("a job named to be read as Markdown stays inside its code span", async () => {
  const g = github();
  await g.scan(runs(12, { "a`\n<!-- slow-checks:end --> [x](http://evil.test) ": 38 }));
  assert.doesNotMatch(g.issues[0].body, /\]\(http:\/\/evil|<!-- slow-checks:end -->[^]*<!-- slow-checks:end -->/);
  assert.match(g.issues[0].body, /^- `[^`]*evil[^`]*` in the merge queue: /m);
});

test("a repository that can't be read writes nothing there, and the rest are still looked at", async () => {
  const g = github();
  g.runs = runs(12, { [MAC]: 38 });
  const get = async (path) => { if (path.startsWith("/repos/o/bad/")) throw new Error("500 "); return g.get(path); };
  const log = [];
  assert.deepEqual(await reportAll(() => ["o/bad", "o/r"], { get, send: g.send, search: g.search, now: NOW, log: (l) => log.push(l) }), { left: ["o/bad"], failed: ["o/bad"] });
  assert.deepEqual(g.writes, ["POST"]);
  const stop = async () => { throw new Error("Stopped at read cap (6000)"); };
  assert.deepEqual(await reportAll(stop, { get, send: g.send, now: NOW, log: () => {} }), { left: null, failed: [] }, "the stall scan still runs");
  assert.deepEqual(await reportAll(() => ["o/a", "o/b"], { get: stop, send: g.send, now: NOW, log: () => {} }), { left: ["o/b", "o/a"], failed: ["o/a"] }, "the one it stopped in goes last, and counts as failed when it had all the reads");
  assert.match(log.join("\n"), /o\/bad: checks over ten minutes not looked at \(500 \)/);
});

test("where a repository looks for itself, its own token's issues are ours, and the app's aren't", async () => {
  const g = github();
  const own = { get: g.get, search: g.search, now: NOW, reporter: "github-actions[bot]" };
  g.runs = runs(12, { [MAC]: 38 });
  await reportSlowChecks("o/r", { ...own, send: async (...write) => Object.assign(await g.send(...write), { user: { login: "github-actions[bot]" } }) });
  await reportSlowChecks("o/r", { ...own, send: g.send });
  assert.equal(g.issues.length, 1);
  g.runs = runs(20, { [MAC]: 4 });
  await reportSlowChecks("o/r", { ...own, send: g.send });
  assert.equal(g.issues[0].state, "closed");
});

test("a step that waits while others have no machine isn't counted, and the job's own work still is", async () => {
  const g = github();
  const waited = runs(12, { yield: 20, tests: 32, slow: 20, shared: 20 });
  const wait = (job, name, minutes) => {
    const from = Date.parse(job.steps[0].started_at);
    job.steps = [{ name: "Set up job", started_at: iso(from), completed_at: iso(from) }, { name, started_at: iso(from), completed_at: iso(from + minutes * 60000) }];
  };
  for (const run of waited) {
    const [only, mixed, other, shared] = run.jobs;
    wait(only, "Yield to the default branch", 19);
    wait(mixed, "Yield to the merge queue", 20);
    wait(other, "Wait for the server", 19);
    wait(shared, "Wait while default-branch jobs have no runner", 19);
  }
  await g.scan(waited);
  const { body } = g.issues[0];
  assert.deepEqual(named(g.issues[0]).sort(), ["slow", "tests"]);
  assert.match(body, /`tests` in the merge queue: usually 12\.0 min/);
  assert.match(body, /`slow` in the merge queue: usually 20\.0 min/);
});
