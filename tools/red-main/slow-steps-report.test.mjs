import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeGet } from "./red-main.mjs";
import { budgets, every, groupIncidents, limited, main, overdue, readLines, reconcile, runMonitor, saveLines, searchRelated, searcher, updateSection } from "./slow-steps-report.mjs";

const NOW = Date.parse("2026-12-28T12:00:00Z");
const event = (run, options = {}) => ({
  step: "Install dependencies", job: "test", run, url: `https://github.com/ourostack/example/actions/runs/${run}`,
  at: new Date(NOW - (options.age ?? 60) * 1000).toISOString(), timeout: options.timeout ?? false,
  kinds: [options.kind ?? "stall"], seconds: 300, median: 6,
});
const noSearch = async () => ({ total_count: 0, items: [] });

test("requires two distinct incidents unless a job timed out", () => {
  assert.equal(groupIncidents("ourostack/example", [event(1), event(1)] )[0].qualifies, false);
  assert.equal(groupIncidents("ourostack/example", [event(1), event(2)])[0].qualifies, true);
  assert.equal(groupIncidents("ourostack/example", [event(1, { timeout: true })])[0].qualifies, true);
});

test("updates only its managed section and preserves human notes", () => {
  const first = updateSection("Human notes remain.", "ourostack/example", "Install dependencies", [event(1)], [], NOW);
  const second = updateSection(first, "ourostack/example", "Install dependencies", [event(1), event(2)], [], NOW + 1);
  assert.ok(second.startsWith("Human notes remain."));
  assert.equal((second.match(/red-main-slow:.*:start/g) ?? []).length, 1);
  assert.ok(second.includes("/runs/2"));
});

test("opens after two distinct runs, and reuses an issue already linking a run", async () => {
  const calls = [];
  const issues = [{ number: 9, title: "Existing report", body: "Observed here https://github.com/ourostack/example/actions/runs/1", html_url: "https://github.com/ourostack/example/issues/9" }];
  const get = async (path) => { calls.push(["GET", path]); return issues; };
  const send = async (method, path, body) => {
    calls.push([method, path, body]);
    if (method === "PATCH" && body.body) issues[0].body = body.body;
    return { ...issues[0], body: body.body ?? issues[0].body };
  };
  const result = await reconcile("ourostack/example", [event(1), event(2)], { get, send, search: noSearch, now: NOW });
  assert.deepEqual(result.openedOrUpdated, [issues[0].html_url]);
  assert.ok(issues[0].body.includes("/runs/2"));
  assert.equal(calls.filter((c) => c[0] === "POST").length, 0);
});

test("keeps multiple step sections when they reuse one issue", async () => {
  const runs = [event(1), event(2)];
  const secondStep = runs.map((e) => ({ ...e, step: "Checkout" }));
  const issue = { number: 9, title: "Existing report", body: `Observed ${runs[0].url}`, html_url: "https://github.com/ourostack/example/issues/9" };
  let writes = 0;
  const result = await reconcile("ourostack/example", [...runs, ...secondStep], {
    get: async () => [issue],
    send: async (method, _path, body) => {
      writes++;
      issue.body = body.body;
      return issue;
    },
    search: noSearch, now: NOW,
  });
  assert.deepEqual(result.openedOrUpdated, [issue.html_url]);
  assert.equal(writes, 1);
  assert.equal((issue.body.match(/red-main-slow:.*:start/g) ?? []).length, 2);
});

test("does not open an issue for one non-timeout incident", async () => {
  const calls = [];
  const result = await reconcile("ourostack/example", [event(1)], {
    get: async () => [],
    send: async (...args) => { calls.push(args); },
    search: noSearch, now: NOW,
  });
  assert.deepEqual(result.openedOrUpdated, []);
  assert.equal(calls.length, 0);
});

test("opens a single timeout and closes only after seven quiet days", async () => {
  const issues = [];
  const get = async () => issues;
  const send = async (method, path, body) => {
    if (method === "POST") {
      const issue = { number: 7, title: body.title, body: body.body, html_url: "https://github.com/ourostack/example/issues/7" };
      issues.push(issue);
      return issue;
    }
    if (body.state === "closed") return { html_url: issues[0].html_url };
    issues[0].body = body.body;
    return issues[0];
  };
  const created = await reconcile("ourostack/example", [event(1, { timeout: true })], { get, send, search: noSearch, now: NOW });
  assert.equal(created.openedOrUpdated.length, 1);
  const quietAt = NOW + 8 * 86400000;
  const closed = await reconcile("ourostack/example", [], { get, send, search: noSearch, now: quietAt });
  assert.equal(closed.closed.length, 1);
});

test("a near-limit job opens one issue with its limit, baseline and timeout count", async () => {
  const events = [1, 2].map((run) => ({
    ...event(run, { timeout: true, kind: "near-limit" }), step: "Job time limit: build (ci.yml)",
    limit: 1800, jobMedian: 1560, timeoutRuns: 2, successfulRuns: 50,
  }));
  const writes = [];
  await reconcile("ourostack/example", events, {
    get: async () => [], search: noSearch, now: NOW,
    send: async (method, path, body) => {
      writes.push({ method, body });
      return { number: 7, html_url: "https://github.com/ourostack/example/issues/7", ...body };
    },
  });
  assert.equal(writes.length, 1);
  assert.match(writes[0].body.title, /build/);
  assert.match(writes[0].body.body, /1800s.*1560s.*50 sampled runs.*2 distinct runs/);
});

test("does not close an issue until its last sighting is a week old", async () => {
  const body = updateSection("", "ourostack/example", "Install dependencies", [event(1, { age: 6 * 86400 })], [], NOW);
  const calls = [];
  await reconcile("ourostack/example", [], {
    get: async () => [{ number: 8, body, html_url: "https://github.com/ourostack/example/issues/8" }],
    send: async (...args) => { calls.push(args); return {}; },
    search: noSearch, now: NOW,
  });
  assert.equal(calls.filter((call) => call[0] === "PATCH" && call[2]?.state === "closed").length, 0);
});

test("keeps an issue open for a recent marker even when another marker is old", async () => {
  const old = updateSection("", "ourostack/example", "Old step", [event(1, { age: 9 * 86400 })], [], NOW);
  const recent = updateSection(old, "ourostack/example", "Recent step", [event(2)], [], NOW);
  const calls = [];
  await reconcile("ourostack/example", [], {
    get: async () => [{ number: 8, body: recent, html_url: "https://github.com/ourostack/example/issues/8" }],
    send: async (...args) => { calls.push(args); return {}; },
    search: noSearch, now: NOW,
  });
  assert.equal(calls.filter((call) => call[0] === "PATCH" && call[2]?.state === "closed").length, 0);
});

test("related issue search includes older closed public matches, never private repos", async () => {
  let requested;
  const calls = [];
  const related = await searchRelated("Install dependencies", "ourostack/example", async (path) => {
    requested = path;
    calls.push(path);
    return { total_count: 3, items: [
      { id: 4, title: "CI step needs attention: Install dependencies", body: "", html_url: "https://github.com/ourostack/other/issues/4", repository_url: "https://api.github.com/repos/ourostack/other", state: "closed" },
      { id: 6, title: "Checkout takes longer than usual", body: "Observed a slow Install dependencies step.", html_url: "https://github.com/spoonjoy/other/issues/6", repository_url: "https://api.github.com/repos/spoonjoy/other", state: "closed" },
      { id: 5, title: "CI step needs attention: Install dependencies", body: "", html_url: "https://github.com/ourostack/private/issues/5", repository_url: "https://api.github.com/repos/ourostack/private", state: "open" },
    ] };
  }, new Set(["ourostack/example", "ourostack/other", "spoonjoy/other"]));
  assert.ok(requested.includes("Install%20dependencies"));
  assert.equal(calls.length, 1);
  assert.deepEqual(related.map((item) => item.html_url), [
    "https://github.com/spoonjoy/other/issues/6", "https://github.com/ourostack/other/issues/4",
  ]);
});

test("does not write when issue listing is malformed", async () => {
  let writes = 0;
  await assert.rejects(reconcile("ourostack/example", [event(1), event(2)], {
    get: async () => null,
    send: async () => { writes++; },
    search: noSearch, now: NOW,
  }), /incomplete/);
  assert.equal(writes, 0);
});

test("reconciles only after a complete scan of a watched public repository", async () => {
  let reads = 0;
  let issueReads = 0;
  const get = async (path) => {
    get.calls.total++;
    reads++;
    if (path.includes("/orgs/")) return [{ full_name: "ourostack/ouroboros", private: false, archived: false, fork: false }];
    if (path.includes("/actions/runs?")) return { total_count: 0, workflow_runs: [] };
    if (path.includes("/issues?")) { issueReads++; return []; }
    return { total_count: 0, workflow_runs: [] };
  };
  get.calls = { total: 0 };
  const result = await runMonitor({ get, send: async () => ({}), search: noSearch, now: NOW });
  assert.equal(result.completed, 1);
  assert.equal(result.failed, 0);
  assert.equal(issueReads, 1);
  assert.ok(reads >= 3);
});

test("does not reconcile an issue after an incomplete scan", async () => {
  let issueReads = 0;
  const get = async (path) => {
    get.calls.total++;
    if (path.includes("/orgs/")) return [{ full_name: "ourostack/ouroboros", private: false, archived: false, fork: false }];
    if (path.includes("/actions/runs?")) return {};
    if (path.includes("/issues?")) issueReads++;
    return {};
  };
  get.calls = { total: 0 };
  const result = await runMonitor({ get, send: async () => ({}), search: noSearch, now: NOW, log: () => {} });
  assert.equal(result.failed, 1);
  assert.equal(issueReads, 0);
});

test("a scan that runs out of time ends as partial, not failed, and reconciles nothing it didn't finish", async () => {
  let clock = 0;
  const read = async (path) => {
    clock += 60;
    if (path.startsWith("/orgs/ourostack/")) return [{ full_name: "ourostack/desk", private: false, archived: false, fork: false }];
    if (path.startsWith("/orgs/")) return [];
    return { total_count: 0, workflow_runs: [] };
  };
  read.calls = { total: 0 };
  const get = limited(read, { maxReads: 3000, until: 300 }, () => clock);
  const lines = [];
  const send = async () => assert.fail("wrote to an issue");
  const result = await runMonitor({ get, send, search: noSearch, now: NOW, log: (line) => lines.push(line) });
  assert.deepEqual(result, { partial: true, completed: 0, failed: 0, repos: 1 });
  assert.match(lines.join("\n"), /PARTIAL: Stopped at the time budget/);
});

test("a scan stops while the repository's other jobs still have requests left, before its first list too", async () => {
  const read = async (path) => {
    read.calls.total++;
    read.calls.remaining -= 1;
    if (path.startsWith("/orgs/ourostack/")) return [{ full_name: "ourostack/desk", private: false, archived: false, fork: false }];
    return path.startsWith("/orgs/") ? [] : { total_count: 0, workflow_runs: [] };
  };
  for (const [remaining, repos] of [[3004, 1], [2999, 0]]) {
    read.calls = { total: 0, remaining };
    const lines = [];
    const get = limited(read, { maxReads: 6000, until: Infinity, spare: 3000 });
    const result = await runMonitor({ get, send: async () => assert.fail("wrote to an issue"), search: noSearch, now: NOW, log: (line) => lines.push(line) });
    assert.deepEqual(result, { partial: true, completed: 0, failed: 0, repos });
    assert.match(lines.join("\n"), /PARTIAL: Stopped at 2999 reads left this hour/);
  }
});

test("a scan leaves the other jobs what they spend until the allowance refills", async () => {
  const clock = 1_800_000_000_000;
  const read = async () => (read.calls.total++, read.calls.remaining--, "ok");
  const minutes = (m) => (clock + m * 60000) / 1000;
  // 50 minutes to go at 170 a minute is 8,500 kept: a scan that left only 3,000 read on here, and the others ran out.
  for (const [remaining, reset, reads] of [[8000, minutes(50), false], [8000, minutes(30), true], [5000, minutes(30), false], [3100, minutes(5), true], [2900, minutes(5), false], [9000, null, false]]) {
    read.calls = { total: 0, remaining, reset };
    const get = limited(read, { maxReads: 6000, until: Infinity, spare: 3000, othersPerMinute: 170 }, () => clock);
    const got = await get("/x").then(() => true, (error) => (assert.match(error.message, /kept for this repository's other jobs/), false));
    assert.equal(got, reads, `${remaining} left, resetting in ${reset && (reset * 1000 - clock) / 60000} minutes`);
  }
  // The finder stops first, but still reads in a new hour: keeping 1.5 times the rate asked for 15,300, so on 1 January it read nothing.
  const { stall, finder } = budgets(6000, Infinity);
  for (const [remaining, reset, finds, scans] of [[14999, minutes(59), true, true], [11000, minutes(59), false, true], [9000, minutes(59), false, false], [4000, minutes(5), false, true]]) {
    for (const [budget, reads] of [[finder, finds], [stall, scans]]) {
      read.calls = { total: 0, remaining, reset };
      assert.equal(await limited(read, budget, () => clock)("/x").then(() => true, () => false), reads, `${budget === finder ? "finder" : "stall scan"}, ${remaining} left`);
    }
  }
  // Of two counts, the one with more left can be the one short of what the others need before it refills.
  read.calls = { total: 0, remaining: 5000, reset: minutes(5), counts: [{ remaining: 6000, reset: minutes(50) }, { remaining: 5000, reset: minutes(5) }] };
  await assert.rejects(limited(read, { maxReads: 6000, until: Infinity, spare: 3000, othersPerMinute: 170 }, () => clock)("/x"), /Stopped at 6000 reads left/);
});

test("a scan starts with the repository where the last one stopped", async () => {
  const state = { next: "ourostack/ouroboros" };
  const listed = [];
  const get = async (path) => {
    if (path.startsWith("/orgs/ourostack/")) return ["desk", "ouroboros"].map((name) => ({ full_name: `ourostack/${name}`, private: false, archived: false, fork: false }));
    if (path.startsWith("/orgs/") || path.includes("/issues?")) return [];
    const repo = path.split("/")[3];
    if (repo === "desk") throw new Error("Stopped at the time budget");
    if (!listed.includes(repo)) listed.push(repo);
    return { total_count: 0, workflow_runs: [] };
  };
  const result = await runMonitor({ get, send: async () => ({}), search: noSearch, state, now: NOW, log: () => {} });
  assert.deepEqual(listed, ["ouroboros"]);
  assert.equal(result.completed, 1);
  assert.equal(state.next, "ourostack/desk");
});

// The real reader took the search limit's "29 left" for the shared allowance and stopped every scan before its first report.
test("a search's own limit doesn't stop the scan, and a search GitHub refuses doesn't stop the report", async (t) => {
  t.mock.method(globalThis, "fetch", async (url) => {
    const searching = url.includes("/search/");
    return new Response(JSON.stringify(searching ? { message: "secondary rate limit" } : []), {
      status: searching ? 403 : 200, headers: { "x-ratelimit-remaining": searching ? "29" : "9000", "x-ratelimit-reset": "1798526163" },
    });
  });
  process.env.GH_TOKEN ??= "test";
  const get = limited(makeGet(), { maxReads: 100, until: Infinity });
  const written = [];
  const send = async (method, path, data) => { written.push(data); return { number: 9, html_url: "https://github.com/ourostack/example/issues/9", ...data }; };
  await reconcile("ourostack/example", [event(1), event(2)], { get, send, search: searcher(fetch, async () => {}), now: NOW });
  assert.match(written[0].body, /search didn't answer/);
  assert.equal((await get("/repos/ourostack/example/issues?page=2")).length, 0);
});

test("asks for the same step once, and reads again after a server error", async () => {
  let asked = 0;
  const search = searcher(async () => { asked++; return new Response("{}"); }, async () => {});
  await search("/a");
  await search("/a");
  assert.equal(asked, 1);
  const read = async () => { if (++read.calls.total < 3) throw new Error("502 Bad Gateway"); return "ok"; };
  read.calls = { total: 0 };
  assert.equal(await limited(read, { maxReads: 9, until: Infinity }, Date.now, async () => {})(""), "ok");
});

test("the cache is saved at most once per interval", () => {
  let clock = 0;
  let saves = 0;
  const save = every(30, () => saves++, () => clock);
  for (clock = 1; clock <= 90; clock++) save();
  assert.equal(saves, 3);
});

test("names, and doesn't read, a repository it couldn't write to", async () => {
  const get = async (path) => {
    const org = path.split("/")[2];
    if (path.startsWith("/orgs/")) return [{ full_name: org === "spoonjoy" ? "spoonjoy/spoonjoy-v2" : "ourostack/desk", private: false, archived: false, fork: false }];
    assert.ok(!path.includes("spoonjoy"), path);
    return path.includes("/issues?") ? [] : { total_count: 0, workflow_runs: [] };
  };
  const lines = [];
  const result = await runMonitor({ get, send: async () => ({}), search: noSearch, now: NOW, log: (line) => lines.push(line), canWrite: (repo) => repo.startsWith("ourostack/") });
  assert.equal(result.repos, 1);
  assert.match(lines[0], /can't write there: spoonjoy\/spoonjoy-v2/);
});

test("keeps what it read of each repository apart, also of the one it stopped in", async () => {
  const kept = {};
  const get = async (path) => {
    if (path.startsWith("/orgs/ourostack/")) return ["desk", "ouroboros"].map((name) => ({ full_name: `ourostack/${name}`, private: false, archived: false, fork: false }));
    if (path.startsWith("/orgs/") || path.includes("/issues?")) return [];
    if (path.includes("/ouroboros/") && path.includes("2026-12-20")) throw new Error("Stopped at the time budget");
    return { total_count: 0, workflow_runs: [] };
  };
  const old = { "ourostack/desk/1/1": [] };
  await runMonitor({
    get, send: async () => ({}), search: noSearch, now: NOW, log: () => {},
    open: (repo) => (repo === "ourostack/desk" ? old : {}), keep: (repo, cache) => { kept[repo] = structuredClone(cache); },
  });
  assert.ok(!("ourostack/desk/1/1" in kept["ourostack/desk"]), "the kept reads were opened and pruned");
  assert.ok(kept["ourostack/desk"].lists["ourostack/desk"]["2026-12-26"]);
  assert.deepEqual(Object.keys(kept["ourostack/ouroboros"].lists["ourostack/ouroboros"]), ["2026-12-17", "2026-12-18", "2026-12-19"]);
});

test("names a repository no scan finished for five days, however many scans started on it", async () => {
  const DAY = 86400000;
  const state = {};
  const get = async (path) => {
    if (path.startsWith("/orgs/ourostack/")) return ["desk", "ouroboros"].map((name) => ({ full_name: `ourostack/${name}`, private: false, archived: false, fork: false }));
    if (path.startsWith("/orgs/") || path.includes("/issues?")) return [];
    if (path.includes("/ouroboros/")) throw new Error("Stopped at read cap (6000)");
    return { total_count: 0, workflow_runs: [] };
  };
  const scan = (now) => runMonitor({ get, send: async () => ({}), search: noSearch, state, now, log: () => {} });
  await scan(NOW);
  assert.deepEqual(overdue(state, NOW + 4 * DAY), []);
  state.next = undefined; // as if the scan after it started elsewhere
  await scan(NOW + 6 * DAY);
  assert.deepEqual(overdue(state, NOW + 6 * DAY), [{ repo: "ourostack/ouroboros", since: "2026-12-28" }]);
});

test("what was read comes back the same, past one write's size and with any text in a step's name", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "slow-steps-"));
  t.after(() => rmSync(dir, { recursive: true }));
  const file = join(dir, "desk.jsonl");
  const cache = { lists: { version: 2 } };
  for (let i = 0; i < 12; i++) cache[`ourostack/desk/${i}/1`] = [{ job: { name: `build\n🐍 ${"x".repeat(1e6)}` } }];
  assert.deepEqual(readLines(file), {});
  saveLines(file, cache);
  saveLines(file, cache);
  assert.deepEqual(readLines(file), cache);
});

test("the slow-check finder goes on over several scans within its share, and only a repository that fails twice makes one red", async () => {
  const dir = mkdtempSync(join(tmpdir(), "slow-steps-"));
  const was = { fetch: globalThis.fetch, log: console.log, env: { ...process.env }, exitCode: process.exitCode };
  Object.assign(process.env, { SLOW_STEPS_CACHE: dir, SLOW_STEPS_READ_LIMIT: "100", WRITE_TOKEN_OUROSTACK: "x", GITHUB_EVENT_NAME: "schedule" });
  delete process.env.GITHUB_REPOSITORY;
  delete process.env.GITHUB_STEP_SUMMARY;
  const names = ["anyhoo", "butler", "desk", "friends", "housesitter", "poopalz", "shepherd"].map((name) => `ourostack/${name}`);
  let broken = "";
  let asked = [];
  let hourLeft = 15000;
  globalThis.fetch = async (url) => {
    const path = String(url).replace("https://api.github.com", "");
    const answer = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { "x-ratelimit-remaining": String(hourLeft), "x-ratelimit-reset": String(Math.floor(Date.now() / 1000) + 900) } });
    if (path.startsWith("/orgs/ourostack/")) return answer(names.map((full_name) => ({ full_name, private: false, archived: false, fork: false })));
    if (path.startsWith("/orgs/")) return answer([]);
    const repo = /^\/repos\/([^/]+\/[^/]+)/.exec(path)[1];
    if (path.includes("creator=")) asked.push(repo);
    if (path.includes("creator=") && repo === broken) return answer({}, 403);
    return answer(path.includes("/actions/runs") ? { total_count: 0, workflow_runs: [] } : []);
  };
  console.log = () => {};
  const scan = async () => {
    asked = [];
    process.exitCode = 0;
    await main();
    return { asked, red: process.exitCode === 1, state: JSON.parse(readFileSync(join(dir, "state.json"), "utf8")).slowChecks };
  };
  const results = [];
  try {
    // Seven repositories at 4 reads each don't fit in a quarter of 100. The last one isn't reached in the first scan, fails once in the second, then works.
    broken = "ourostack/shepherd";
    results.push(await scan(), await scan());
    broken = "";
    results.push(await scan(), await scan());
    process.env.GITHUB_EVENT_NAME = "workflow_dispatch";
    broken = "ourostack/anyhoo";
    results.push(await scan(), await scan());
    hourLeft = 4000;
    results.push(await scan());
  } finally {
    globalThis.fetch = was.fetch;
    console.log = was.log;
    for (const name of Object.keys(process.env)) if (!(name in was.env)) delete process.env[name];
    Object.assign(process.env, was.env);
    process.exitCode = was.exitCode;
    rmSync(dir, { recursive: true });
  }
  const [first, second, third, idle, once, twice, low] = results;
  assert.ok(first.state.left.length && !first.red, "it stops partway, and that's green");
  assert.ok(!first.asked.includes("ourostack/shepherd") && second.asked.includes("ourostack/shepherd") && !second.red, "waiting for its turn isn't having failed");
  assert.deepEqual([third.red, third.state.left, third.state.failed], [false, [], []]);
  assert.deepEqual(new Set([first, second, third].flatMap((r) => r.asked)), new Set(names));
  assert.deepEqual(idle.asked, [], "nothing to do until the next pass is due");
  assert.deepEqual([once.red, twice.red], [false, true]);
  assert.deepEqual([low.asked, low.red], [[], false], "it gives way when little is left of the hour");
});
