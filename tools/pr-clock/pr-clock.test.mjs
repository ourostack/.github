import assert from "node:assert/strict";
import { test } from "node:test";
import { InfraError } from "../infra/infra.mjs";
import { gh, autoMergeOff, fetchRetry, fetchState, readGroup, blocker, everyWait, fmtAge, late, listRepos, owner, readRestOfChecks, redMains, render, stalledQueues, standingWaits, tooOld } from "./pr-clock.mjs";

const NOW = "2026-11-07T20:00:00Z";
const run = (name, status, conclusion = null, startedAt = "2026-11-07T19:40:00Z") => ({ __typename: "CheckRun", name, status, conclusion, startedAt });
const pr = (over = {}, checks = []) => ({
  number: 1,
  title: "A change",
  url: "https://github.com/ourostack/x/pull/1",
  createdAt: "2026-11-07T19:00:00Z",
  isDraft: false,
  body: "",
  headRefName: "fix/thing",
  author: { login: "arimendelow" },
  repository: { nameWithOwner: "ourostack/x", autoMergeAllowed: true },
  mergeable: "MERGEABLE",
  mergeStateStatus: "BLOCKED",
  reviewDecision: null,
  autoMergeRequest: null,
  mergeQueueEntry: null,
  assignees: { nodes: [] },
  labels: { nodes: [] },
  reviewRequests: { nodes: [] },
  commits: { nodes: [{ commit: { message: "x", statusCheckRollup: { contexts: { nodes: checks } } } }] },
  ...over,
});

test("ages read at a glance", () => {
  assert.equal(fmtAge(45), "45m");
  assert.equal(fmtAge(125), "2h 05m");
  assert.equal(fmtAge(60 * 24 * 3 + 60), "3d 1h");
});

test("a red check names itself", () => {
  const b = blocker(pr({}, [run("lint", "COMPLETED", "SUCCESS"), run("browser (1/6)", "COMPLETED", "FAILURE")]), NOW);
  assert.deepEqual(b, { kind: "red", text: "red: `browser (1/6)`" });
});

test("pending checks say how long, and queued ones say they wait for a runner", () => {
  assert.equal(blocker(pr({}, [run("build", "IN_PROGRESS")]), NOW).text, "checks running: `build` for 20m");
  assert.equal(blocker(pr({}, [run("iPad", "QUEUED")]), NOW).text, "waiting for a runner: `iPad` for 20m");
});

test("mergeable now means merge it, even with an advisory red", () => {
  const b = blocker(pr({ mergeStateStatus: "UNSTABLE" }, [run("contract", "COMPLETED", "FAILURE")]), NOW);
  assert.equal(b.kind, "green");
  assert.match(b.text, /merge now.*advisory red: `contract`/);
  assert.match(blocker(pr({ mergeStateStatus: "CLEAN", autoMergeRequest: { enabledAt: NOW } }), NOW).text, /auto-merge has not fired/);
});

test("an Ouro Current update with a red check nothing requires is red, and its auto-merge is off on purpose (ouro-ui#7772)", () => {
  const update = pr({ mergeStateStatus: "UNSTABLE", author: { login: "ouro-current" } }, [run("contract", "COMPLETED", "FAILURE")]);
  assert.deepEqual(blocker(update, NOW), { kind: "red", text: "red: `contract`" });
  assert.equal(autoMergeOff(update), false);
});

test("a green PR its owner is still waiting on isn't one to merge, even after a push (housesitter#1588)", () => {
  const said = (...comments) => pr({ mergeStateStatus: "CLEAN", comments: { nodes: comments.map(([authorAssociation, body]) => ({ authorAssociation, body })) } });
  const held = said(["OWNER", "Waiting on ten runs in a row, because it failed once\n\nmore"], ["OWNER", "Pushed a fix"]);
  assert.deepEqual(blocker(held, NOW), { kind: "waiting", text: "don't merge yet: Waiting on ten runs in a row, because it failed once" });
  assert.equal(autoMergeOff(held), false);
  assert.match(render([held], NOW).body, /⏳ don't merge yet/);
  assert.equal(blocker(said(["OWNER", "**Waiting on** x, because y"], ["MEMBER", "No longer waiting: ten of ten passed"]), NOW).kind, "green");
  assert.deepEqual(standingWaits(said(["NONE", "Waiting on my own idea, because I say so"])), []);
  assert.deepEqual(standingWaits(pr()), []);
});

test("every hold on a PR shows until it ends (housesitter#1625)", () => {
  const said = (...bodies) => pr({ mergeStateStatus: "CLEAN", comments: { nodes: bodies.map((body, i) => ({ authorAssociation: "MEMBER", body, url: `https://github.com/o/r/pull/1#issuecomment-${i + 1}` })) } });
  const ended = (id) => `No longer waiting: done\n\n<!-- ouro-hold-ended: ${id} -->`;
  const [a, b] = ["Waiting on the App run, because it is new", "Waiting on #749, because nobody knows"];
  assert.equal(blocker(said(a, b), NOW).text, `don't merge yet: ${a}; ${b}`);
  assert.deepEqual(standingWaits(said(a, b, ended(1))), [b]);
  assert.deepEqual(standingWaits(said(a, b, ended(2))), [a]);
  assert.deepEqual(standingWaits(said(a, b, ended(2), ended(1))), []);
  assert.deepEqual(standingWaits(said(a, b, "No longer waiting: answered")), [a, b], "with two, an end has to say which");
  assert.deepEqual(standingWaits(said(a, "> No longer waiting: done", `> ${a}`)), [a], "a quote is neither");
  assert.deepEqual(standingWaits(said(a, ended(9))), [a]);
  assert.deepEqual(standingWaits(said(a, b, ended(2), "No longer waiting on #749: they said yes")), [a], "a second note about b leaves a");
});

test("Waiting for holds with a time to look again on a line of its own, and only then", () => {
  const said = (...bodies) => standingWaits(pr({ comments: { nodes: bodies.map((body, i) => ({ authorAssociation: "MEMBER", body, url: `https://github.com/o/r/pull/1#issuecomment-${i + 1}` })) } }));
  const [on, what, time] = ["Waiting on the App run, because it is new", "Waiting for the change in group 18", "Look again by: 2020-01-02T00:00Z"]; // long past, which ends nothing
  for (const rest of [`\n\n${time}\nWho looks: its owner`, `\n\nIts parent landed.\n${time}`, `\n\nIt met 27 of 27.\n\n${time}  \r\nThe drain checks.`, `\n\n\`\`\`\nexample\n\`\`\`\n${time}`])
    assert.deepEqual(said(on, what + rest), [on, what], rest);
  for (const rest of ["", `. ${time}`, "\n\nLook again by: tomorrow", `\n\n${time} or so`, `\n\n> ${time}`, `\n\n\`\`\`\n${time}\n\`\`\``])
    assert.deepEqual(said(what + rest), [], rest);
  assert.equal(said(`_Waiting for_ #9\n\n${time}`).length, 1);
  for (const rest of ["```npm test``` fails", "- ```\n  x\n  ```", "```\nx"]) assert.equal(said(`Waiting for #9\n\n${rest}\n${time}`).length, 1, "only a closed code block is left out");
  for (const end of ["No longer waiting for the look", "No longer waiting on the look", "No longer waiting: seen"]) for (const shown of ["\n\n```\n<!-- ouro-hold-ended: 1 -->\n```\n", ", unlike <!-- ouro-hold-ended: 1 -->\n\n"]) {
    assert.deepEqual(said(on, "Waiting on a look", `${end}${shown}<!-- ouro-hold-ended: 2 -->`), [on], "the one on a line of its own is meant");
    assert.deepEqual(said(on, end + shown), [on], "one it only shows ends nothing");
  }
  assert.deepEqual(said(`Waiting forever is no plan\n\n${time}`), []);
  assert.deepEqual(said(`${what}\n\n${time}\n\n<!-- ouro-claim: a -->`), [], "a claim's wait keeps the claim, and holds no merge");
  for (const held of [on, `${what}\n\n${time}`]) {
    assert.equal(said(held, "No longer waiting for CI").length, 1, "it names no hold, so it may mean another");
    assert.deepEqual(said(held, "No longer waiting for it\n\n<!-- ouro-hold-ended: 1 -->"), []);
    assert.equal(said(held, "No longer waiting for it\n\n```\n<!-- ouro-hold-ended: 1 -->\n```").length, 1, "an example names none");
  }
  assert.deepEqual(said(on, `${what}\n\n${time}`, "No longer waiting: done\n\n<!-- ouro-hold-ended: 2 -->"), [on]);
});

test("a wait that ended in its own comment has ended, and ends no other (#963)", () => {
  const said = (...bodies) => pr({ comments: { nodes: bodies.map((body, i) => ({ authorAssociation: "MEMBER", body, createdAt: NOW, url: `https://github.com/o/r/pull/1#issuecomment-${i + 1}` })) } });
  const [a, b] = ["Waiting on #9, because it is new", "Waiting on #749, because nobody knows"];
  const edited = (id, was) => `No longer waiting: done\n\n<!-- ouro-hold-ended: ${id} -->\n\nThis wait ended at 2026-12-31T09:41Z. It was:\n\n> ${was}\n> \n> > its log`;
  assert.deepEqual(everyWait(said(edited(1, a))), [{ id: "1", said: a, body: `${a}\n\n> its log`, createdAt: NOW, ended: true }]);
  assert.deepEqual(standingWaits(said(a, edited(2, b))), [a]);
  assert.deepEqual(standingWaits(said(edited(1, a), b)), [b]);
  assert.deepEqual(standingWaits(said(edited(1, a), b, "No longer waiting on #9: it merged")), [b], "a second note about the first leaves the other");
});

test("an end that gh ouro-pr wrote ends its wait, whatever code stands above the marker", () => {
  const said = (...bodies) => pr({ comments: { nodes: bodies.map((body, i) => ({ authorAssociation: "MEMBER", body, createdAt: NOW, url: `https://github.com/o/r/pull/1#issuecomment-${i + 1}` })) } });
  const [a, b] = ["Waiting on #9, because it is new", "Waiting on #749, because nobody knows"];
  for (const came of ["```\npassed\n```", "```\npassed", "passed\n\n> ```\n> as it said"]) {
    assert.deepEqual(standingWaits(said(a, b, `No longer waiting: ${came}\n\nThat ends [this wait](https://github.com/o/r/pull/1#issuecomment-1).\n\n<!-- ouro-hold-ended: 1 -->`)), [b], came);
    const own = said(`No longer waiting: ${came}\n\n<!-- ouro-hold-ended: 1 -->\n\nThis wait ended at 2026-12-31T09:41Z. It was:\n\n> ${a}\n> \n> \`\`\`\n> make test`, b);
    assert.deepEqual(everyWait(own).map(({ said, ended }) => [said, ended]), [[a, true], [b, false]], came);
  }
});

test("UNSTABLE with a check still running waits for it instead of saying merge now", () => {
  const b = blocker(pr({ mergeStateStatus: "UNSTABLE" }, [run("lint", "COMPLETED", "SUCCESS"), run("e2e", "IN_PROGRESS")]), NOW);
  assert.equal(b.kind, "pending");
  assert.equal(b.text, "required checks green; `e2e` still running for 20m");
});

test("a private repository's late PR is counted but never named", () => {
  const secret = pr({ title: "Secret plan", repository: { nameWithOwner: "arimendelow/desk", isPrivate: true, autoMergeAllowed: false } });
  const view = render([secret], NOW);
  assert.equal(view.title, "PRs past 30 minutes: 1");
  assert.doesNotMatch(view.body, /Secret plan|arimendelow\/desk/);
  assert.match(view.body, /🔒 1 late PR in private repositories/);
});

test("a PR published without auto-merge is a finding, except where GitHub offers none", () => {
  assert.equal(autoMergeOff(pr()), true);
  assert.equal(autoMergeOff(pr({ autoMergeRequest: { enabledAt: NOW } })), false);
  assert.equal(autoMergeOff(pr({ repository: { nameWithOwner: "arimendelow/desk", autoMergeAllowed: false } })), false);
  assert.equal(autoMergeOff(pr({ mergeQueueEntry: { state: "QUEUED" } })), false);
  const view = render([pr({ mergeStateStatus: "CLEAN" })], NOW);
  assert.match(view.body, /🟢 green: merge now · ⏸️ auto-merge off/);
  assert.match(view.body, /⏸️ 1 without auto-merge/);
});

test("queue, conflicts, behind, drafts and Ari each get their own blocker", () => {
  assert.equal(blocker(pr({ mergeQueueEntry: { state: "QUEUED", position: 2, enqueuedAt: "2026-11-07T19:15:00Z" } }), NOW).text, "in the merge queue (#2) for 45m");
  assert.equal(blocker(pr({ mergeable: "CONFLICTING", mergeStateStatus: "DIRTY" }), NOW).kind, "conflict");
  assert.match(blocker(pr({ mergeStateStatus: "BEHIND", autoMergeRequest: null }), NOW).text, /update the branch/);
  const armed = { mergeStateStatus: "BEHIND", autoMergeRequest: { enabledAt: "2026-11-07T19:00:00Z" }, repository: { nameWithOwner: "ourostack/desk" } };
  assert.match(blocker(pr(armed), NOW).text, /when its turn comes/);
  assert.equal(blocker(pr({ isDraft: true }), NOW).kind, "draft");
  assert.equal(blocker(pr({ reviewRequests: { nodes: [{ requestedReviewer: { login: "arimendelow" } }] } }), NOW).text, "waiting on Ari");
});

test("owner comes from the Desk-Task line first, then assignees, then the branch", () => {
  assert.equal(owner(pr({ body: "Fixes it.\n\nDesk-Task: agent-capacity/prs-merge" })), "desk `agent-capacity/prs-merge`");
  assert.equal(owner(pr({ assignees: { nodes: [{ login: "slugger" }] } })), "`slugger`");
  assert.equal(owner(pr({ author: { login: "dependabot[bot]" } })), "dependabot");
  assert.equal(owner(pr()), "branch `fix/thing`");
});

test("only PRs at 30 minutes or older are late; easiest wins sort first", () => {
  const young = pr({ number: 2, createdAt: "2026-11-07T19:45:00Z" });
  const red = pr({ number: 3, createdAt: "2026-11-07T10:00:00Z" }, [run("t", "COMPLETED", "FAILURE")]);
  const green = pr({ number: 4, mergeStateStatus: "CLEAN" });
  assert.deepEqual(late([young, red, green], NOW).map((r) => r.pr.number), [4, 3]);
});

test("all clear says so, and the title says so too", () => {
  const view = render([pr({ createdAt: "2026-11-07T19:35:00Z" })], NOW);
  assert.equal(view.title, "PRs past 30 minutes: all clear");
  assert.match(view.body, /^## 🟢 All clear/);
  assert.match(view.body, /1 open, the oldest at 25m; 1 will pass 30 minutes soon/);
  assert.match(render([], NOW).body, /No open PRs anywhere/);
});

test("late PRs render one line each, with a count in the title", () => {
  const view = render([pr({ title: "Pipes | in title" }, [run("t", "COMPLETED", "FAILURE")])], NOW);
  assert.equal(view.title, "PRs past 30 minutes: 1");
  const lines = view.body.split("\n").filter((l) => l.startsWith("| 1h"));
  assert.equal(lines.length, 1);
  assert.match(lines[0], /Pipes \\\| in title/);
  assert.match(lines[0], /🔴 red: `t`/);
});

const failing = (name = "App", at = "2026-11-07T18:00:00Z") => ({ name, at: Date.parse(at), sha: "dbcffdb0123456789", url: "https://github.com/o/x/actions/runs/7" });
const main = (red = [], over = {}) => ({
  repository: { nameWithOwner: "ourostack/gatefold", isPrivate: false },
  name: "main",
  commit: { oid: "dbcffdb0123456789", committedDate: "2026-11-07T18:00:00Z" },
  red,
  ...over,
});

test("a red main is reported with what fails, its age and who has it", () => {
  const reds = redMains([
    main([failing("App"), failing("Release", "2026-11-07T19:00:00Z")], { who: "`session-a` has it" }),
    main([], { repository: { nameWithOwner: "ourostack/ok" } }),
  ], NOW);
  assert.deepEqual(reds.map((r) => [r.age, r.text, r.owner]), [[120, "red: `App`, `Release`", "`session-a` has it"]]);
  assert.equal(redMains([main([failing()])], NOW)[0].owner, "**Nobody has it**");
});

test("a red main shows above the PRs and in the title, and is never all clear", () => {
  const view = render([], NOW, undefined, [main([failing()])]);
  assert.match(view.body, /## 🔴 1 red main branch\n/);
  assert.match(view.body, /\| 2h 00m \| \[ourostack\/gatefold\]\(https:\/\/github.com\/ourostack\/gatefold\) `main` \| \[dbcffdb\]/);
  assert.doesNotMatch(view.body, /All clear/);
  assert.equal(view.title, "PRs past 30 minutes: none · 1 red main");
  const late1 = render([pr({}, [run("t", "COMPLETED", "FAILURE")])], NOW, undefined, [main([failing()])]);
  assert.equal(late1.title, "PRs past 30 minutes: 1 · 1 red main");
});

test("a private repository's red main is counted but never named", () => {
  const view = render([], NOW, undefined, [main([failing()], { repository: { nameWithOwner: "arimendelow/desk", isPrivate: true } })]);
  assert.doesNotMatch(view.body, /arimendelow\/desk/);
  assert.match(view.body, /🔒 1 red main branch in private repositories/);
});

const queue = (entries, over = {}) => ({ configuration: { checkResponseTimeout: 3600 }, entries: { totalCount: entries }, ...over });

test("a queue with entries and no merge past its limit is stalled; healthy and queue-less repositories are not", () => {
  const stalled = main([], { queue: queue(42), removals: [{ createdAt: "2026-11-07T19:30:00Z", reason: "BRANCH_PROTECTION_FAILURE", actor: { login: "arimendelow" } }] });
  const healthy = main([], { repository: { nameWithOwner: "ourostack/ok" }, queue: queue(3), commit: { oid: "a", committedDate: "2026-11-07T19:30:00Z" } });
  const empty = main([], { repository: { nameWithOwner: "ourostack/empty" }, queue: queue(0) });
  const none = main([], { repository: { nameWithOwner: "ourostack/noqueue" }, queue: null });
  const found = stalledQueues([stalled, healthy, empty, none], NOW);
  assert.deepEqual(found.map((q) => [q.main.repository.nameWithOwner, q.age, q.limit, q.entries]), [["ourostack/gatefold", 120, 60, 42]]);
  assert.equal(stalledQueues([main([], { queue: queue(1, { configuration: null }) })], NOW)[0].limit, 60);
});

test("a queue is judged by when main's tip merged, not its squash commit's older date", () => {
  const merged = (mergedAt) => main([], { queue: queue(55), commit: { oid: "a", committedDate: "2026-11-07T18:00:00Z", associatedPullRequests: { nodes: [{ mergedAt }] } } });
  assert.deepEqual(stalledQueues([merged("2026-11-07T19:45:00Z")], NOW), []);
  assert.equal(stalledQueues([merged(null)], NOW)[0].age, 120);
});

test("a stalled queue shows above the PRs with its removals and in the title, and is never all clear", () => {
  const view = render([], NOW, undefined, [main([], { queue: queue(42), removals: [{ createdAt: "2026-11-07T19:30:00Z", reason: "BRANCH_PROTECTION_FAILURE", actor: { login: "arimendelow" } }] })]);
  assert.match(view.body, /## 🟣 1 stalled merge queue\n/);
  assert.match(view.body, /\| 2h 00m \(limit 1h 00m\) \| \[ourostack\/gatefold\].*\| 42 \| BRANCH_PROTECTION_FAILURE by arimendelow 30m ago \|/);
  assert.doesNotMatch(view.body, /All clear/);
  assert.equal(view.title, "PRs past 30 minutes: none · 1 stalled queue");
  assert.doesNotMatch(render([], NOW, undefined, [main([], { queue: queue(0) })]).body, /## 🟣/);
  assert.match(render([], NOW, undefined, [main([], { queue: null })]).title, /all clear/);
});

test("a private repository's stalled queue is counted but never named", () => {
  const view = render([], NOW, undefined, [main([], { repository: { nameWithOwner: "arimendelow/desk", isPrivate: true }, queue: queue(5) })]);
  assert.doesNotMatch(view.body, /arimendelow\/desk/);
  assert.match(view.body, /🔒 1 stalled merge queue in private repositories/);
});

test("a fresh merge_conflict on a MERGEABLE PR explains replay even after the queue empties", async () => {
  const removed = "2026-11-07T19:54:00Z";
  const candidate = (id, over = {}) => pr({
    id, number: +id, baseRefName: "release/stable", baseRefOid: "base", headRefOid: "tip",
    isMergeQueueEnabled: true, mergeStateStatus: "CLEAN", ...over,
  });
  const open = [candidate("1"), candidate("2"), candidate("3", { mergeable: "CONFLICTING" }),
    candidate("4", { mergeQueueEntry: { state: "QUEUED", enqueuedAt: removed } }), candidate("5", { isMergeQueueEnabled: false })];
  const commit = (oid, ...parents) => ({ commit: { oid, parents: { nodes: parents.map((oid) => ({ oid })) } } });
  const graph = [commit("edit", "start"), commit("resolution", "edit", "older-base"), commit("tip", "resolution")];
  const event = { reason: "merge_conflict", createdAt: removed };
  const read = async ({ method = "REBASE", latest = event, head = "tip", commits = graph, failed = false, stalled = false } = {}) => {
    const requests = [];
    const run = async (query) => {
      if (query.includes("configuration")) return { repository: null };
      if (query.includes("UPDATED_AT")) return { repository: { pullRequests: { nodes: [{ number: 1, timelineItems: { nodes: [event] } }] } } };
      if (query.includes("pullRequests(")) return { r0: {
        nameWithOwner: "ourostack/x", mergeQueue: queue(stalled ? 1 : 0),
        defaultBranchRef: { name: "release/stable", target: main().commit },
        pullRequests: { nodes: open.map((p) => ({ ...p, createdAt: stalled ? "2026-11-07T19:45:00Z" : p.createdAt })) },
      } };
      if (failed) throw new Error("optional read refused");
      const ids = JSON.parse(query.match(/nodes\(ids:(\[.*?\])\)/)[1]);
      assert.deepEqual(ids, ["1", "2"]);
      return { nodes: ids.map((id) => ({
        id, headRefOid: head, baseRefOid: "base", baseRefName: "release/stable",
        timelineItems: { nodes: [{ ...latest, pullRequest: { commits: { totalCount: commits.length, nodes: commits } } }] },
      })) };
    };
    const rules = async (path) => {
      if (path.includes("/actions/")) return { workflow_runs: [] };
      requests.push(path);
      if (!method) throw new Error("rule read refused");
      return [{ type: "merge_queue", parameters: { merge_method: method } }];
    };
    const { prs, mains } = await fetchState(["ourostack/x"], run, rules, NOW);
    return { ...render(prs, NOW, undefined, mains), requests };
  };
  const result = await read();
  assert.match(result.body, /merge_conflict.*MERGEABLE.*REBASE.*one commit.*release\/stable/);
  assert.equal(result.rows.filter((r) => r.block.kind === "conflict").length, 3);
  assert.deepEqual(result.requests, ["/repos/ourostack/x/rules/branches/release%2Fstable"]);
  const young = await read({ stalled: true });
  assert.equal(young.rows.length, 0);
  assert.match(young.body, /merge_conflict.*#1.*REBASE.*one commit/);
  const reversed = await read({ commits: [graph[0], commit("resolution", "older-base", "edit"), graph[2]] });
  assert.match(reversed.body, /merge_conflict.*REBASE.*release\/stable/);
  for (const input of [
    { method: "SQUASH" }, { method: "MERGE" }, { method: null }, { latest: { reason: "manual", createdAt: removed } },
    { latest: { __typename: "HeadRefForcePushedEvent" } }, { latest: { ...event, createdAt: "2026-11-07T16:00:00Z" } },
    { head: "new" }, { commits: [commit("tip", "base")] }, { commits: [commit("older-base"), ...graph] }, { failed: true },
    { commits: [...graph.slice(0, -1), { commit: { oid: "tip", committedDate: NOW } }] },
  ]) {
    const view = await read(input);
    assert.doesNotMatch(view.body, /REBASE/);
    assert.match(view.body, /green: merge now/);
  }
});

test("fetchRetry retries a 504 with backoff, then returns the good response", async () => {
  const seq = [{ status: 504 }, new Error("ETIMEDOUT"), { status: 200 }];
  const waits = [];
  const res = await fetchRetry("u", {}, { sleep: async (ms) => waits.push(ms), doFetch: async () => { const x = seq.shift(); if (x instanceof Error) throw x; return x; } });
  assert.equal(res.status, 200);
  assert.deepEqual(waits, [1000, 2000]);
  const last = await fetchRetry("u", {}, { tries: 2, sleep: async () => {}, doFetch: async () => ({ status: 503 }) });
  assert.equal(last.status, 503);
});

// A fake GraphQL that 504s on any query asking for a big page or several repositories at once.
const fakeRun = (log) => async (query) => {
  const sizes = [...query.matchAll(/pullRequests\(states:OPEN,first:(\d+)/g)].map((m) => +m[1]);
  const names = [...query.matchAll(/name:"([^"]+)"/g)].map((m) => m[1]);
  log.push({ names: names.length, size: Math.max(...sizes) });
  if (Math.max(...sizes) > 5 || names.length > 1) throw new Error("POST /graphql: 504 timeout");
  const data = {};
  for (const m of query.matchAll(/(\w+):repository\(owner:"o",name:"([^"]+)"\)\{[^]*?pullRequests\(states:OPEN,first:(\d+)(?:,after:"(\d+)")?/g)) {
    const [, alias, name, size, after] = m;
    const total = name === "big" ? 7 : 1;
    const start = +(after ?? 0), end = Math.min(total, start + +size);
    data[alias] = { nameWithOwner: `o/${name}`, isPrivate: false, defaultBranchRef: null, pullRequests: { totalCount: total, pageInfo: { hasNextPage: end < total, endCursor: String(end) }, nodes: Array.from({ length: end - start }, (_, k) => ({ number: start + k + 1, url: `${name}${start + k + 1}` })) } };
  }
  return data;
};

test("a query that 504s is split and shrunk until it fits, and every PR is still read", async () => {
  const log = [];
  const { prs } = await fetchState(["o/a", "o/big", "o/c"], fakeRun(log));
  assert.equal(prs.length, 9);
  assert.ok(log.some((l) => l.size <= 5 && l.names === 1));
});

test("a merge queue's limit is read apart, so a token refused it still reads the repository", async () => {
  const queries = [];
  const run = async (q) => {
    queries.push(q);
    if (q.includes("configuration")) {
      if (q.includes('name:"q1"')) return { repository: null };
      return { repository: { mergeQueue: { configuration: { checkResponseTimeout: 7200 } } } };
    }
    const data = {};
    for (const [, alias, name] of q.matchAll(/(\w+):repository\(owner:"o",name:"([^"]+)"\)/g)) data[alias] = { nameWithOwner: `o/${name}`, isPrivate: false, defaultBranchRef: { name: "main", target: { oid: "abc", committedDate: new Date().toISOString() } }, mergeQueue: { entries: { totalCount: name === "idle" ? 0 : 1 } }, pullRequests: { totalCount: 0, pageInfo: { hasNextPage: false }, nodes: [] } };
    return data;
  };
  const { mains } = await fetchState(["o/q1", "o/q2", "o/idle"], run, async () => ({ workflow_runs: [] }));
  assert.equal(mains.length, 3);
  assert.ok(queries.filter((q) => q.includes("pullRequests")).every((q) => !q.includes("configuration")));
  assert.equal(queries.filter((q) => q.includes("configuration")).length, 2);
  const by = Object.fromEntries(mains.map((m) => [m.repository.nameWithOwner, m.queue]));
  assert.equal(by["o/q1"].configuration, undefined);
  assert.equal(by["o/q2"].configuration.checkResponseTimeout, 7200);
});

test("an answer with no entry for a heavy group is split and shrunk like a 5xx, and every PR is still read", async () => {
  const log = [];
  const empty = async (query) => {
    const sizes = [...query.matchAll(/pullRequests\(states:OPEN,first:(\d+)/g)].map((m) => +m[1]);
    const names = [...query.matchAll(/name:"([^"]+)"/g)].length;
    if (Math.max(...sizes) > 5 || names > 1) { log.push("empty"); return undefined; }
    return fakeRun([])(query);
  };
  const { prs } = await fetchState(["o/a", "o/big", "o/c"], empty);
  assert.equal(prs.length, 9);
  assert.ok(log.length > 0);
});

test("a persistent 5xx on one repository still fails loudly", async () => {
  await assert.rejects(readGroup(["o/a"], async () => { throw new Error("POST /graphql: 504 x"); }), /504/);
});

test("pages are small and followed by cursor", async () => {
  const log = [];
  const run = async (q) => { log.push(q); return fakeRun([])(q); };
  const { prs } = await fetchState(["o/big"], run);
  assert.equal(prs.length, 7);
  assert.ok(log.length > 1 && log.every((q) => !q.includes("OPEN,first:50")));
});

const reply = (status, json, headers = {}) => ({ status, ok: status < 400, headers: { get: (k) => headers[k] ?? null }, json: async () => json });
const GQL_BLIP = [{ message: "Something went wrong while executing your query. Please include `E840:2A3B4C:5D6E7F:691D8A1C` when reporting this issue." }];

test("repository discovery includes quiet repositories, follows pages and still excludes archived ones", async (t) => {
  const archived = { full_name: "o/archived", archived: true, open_issues_count: 1 };
  const pages = {
    "/orgs/o/repos?type=all&per_page=100&page=1": [...Array(99).fill(archived), { full_name: "o/open", archived: false, open_issues_count: 1 }],
    "/orgs/o/repos?type=all&per_page=100&page=2": [{ full_name: "o/quiet", archived: false, open_issues_count: 0 }],
    "/users/arimendelow/repos?type=owner&per_page=100&page=1": [{ full_name: "arimendelow/quiet", archived: false, open_issues_count: 0, private: true }],
  };
  const paths = [];
  t.mock.method(globalThis, "fetch", async (url) => {
    const path = String(url).replace("https://api.github.com", "");
    paths.push(path);
    assert.ok(Object.hasOwn(pages, path), `unexpected request: ${path}`);
    return reply(200, pages[path]);
  });
  assert.deepEqual(await listRepos(["o", "arimendelow"]), ["o/open", "o/quiet", "arimendelow/quiet"]);
  assert.deepEqual(paths, Object.keys(pages));
});

test("a discovered repository with nothing open still reaches the red main report", async (t) => {
  t.mock.method(globalThis, "fetch", async (url) => {
    assert.equal(String(url), "https://api.github.com/orgs/o/repos?type=all&per_page=100&page=1");
    return reply(200, [{ full_name: "o/quiet", archived: false, open_issues_count: 0 }]);
  });
  const query = async (q) => {
    if (q.includes("recent:issues")) return { repository: { recent: { nodes: [] }, labelled: { nodes: [] } } };
    assert.match(q, /repository\(owner:"o",name:"quiet"\)/);
    return { r0: {
      nameWithOwner: "o/quiet", isPrivate: false, mergeQueue: null,
      defaultBranchRef: { name: "main", target: main().commit },
      pullRequests: { totalCount: 0, pageInfo: { hasNextPage: false }, nodes: [] },
    } };
  };
  const rest = async (path) => {
    if (path.includes("/jobs?")) return { jobs: [] };
    assert.match(path, /^\/repos\/o\/quiet\/actions\//);
    return { workflow_runs: path.includes("status=success") ? [] : [{
      id: 7, workflow_id: 1, name: "App", event: "push", status: "completed", conclusion: "failure",
      head_sha: main().commit.oid, created_at: "2026-11-07T17:50:00Z", updated_at: "2026-11-07T18:00:00Z",
      html_url: "https://github.com/o/quiet/actions/runs/7",
    }] };
  };
  const { prs, mains } = await fetchState(await listRepos(["o"]), query, rest, NOW);
  assert.deepEqual(prs, []);
  const view = render(prs, NOW, undefined, mains);
  assert.equal(view.title, "PRs past 30 minutes: none · 1 red main");
  assert.match(view.body, /\[o\/quiet\].*`main`.*red: `App`.*Nobody has it/);
  assert.doesNotMatch(view.body, /All clear/);
});

test("gh passes after one transient GraphQL error", async () => {
  const seq = [reply(200, { errors: GQL_BLIP }), reply(200, { data: { ok: 1 } })];
  const waits = [];
  const json = await gh("/graphql", { token: "t", doFetch: async () => seq.shift(), sleep: async (ms) => waits.push(ms) });
  assert.deepEqual(json.data, { ok: 1 });
  assert.equal(waits.length, 1);
});

test("gh throws InfraError with the request id after two transient failures", async () => {
  let calls = 0;
  await assert.rejects(
    gh("/graphql", { token: "t", doFetch: async () => (calls++, reply(200, { errors: GQL_BLIP })), sleep: async () => {} }),
    (err) => err instanceof InfraError && err.requestId === "E840:2A3B4C:5D6E7F:691D8A1C",
  );
  assert.equal(calls, 2);
  await assert.rejects(
    gh("/graphql", { token: "t", doFetch: async () => reply(503, { message: "unavailable" }, { "x-github-request-id": "ABCD:1234" }), sleep: async () => {} }),
    (err) => err instanceof InfraError && err.requestId === "ABCD:1234",
  );
});

test("gh fails normally on a real error and does not retry it", async () => {
  let calls = 0;
  await assert.rejects(
    gh("/graphql", { token: "t", doFetch: async () => (calls++, reply(200, { errors: [{ message: "Field 'nope' doesn't exist on type 'Query'" }] })), sleep: async () => {} }),
    (err) => !(err instanceof InfraError) && /doesn't exist/.test(err.message),
  );
  assert.equal(calls, 1);
});

test("a list too old to trust turns the run red; a fresh one leaves GitHub's outage a warning", async () => {
  const now = "2026-12-26T10:00:00.000Z";
  const listAt = (at) => async () => ({ html_url: "https://github.com/o/r/issues/24", body: `| <sub>x Checked 2099-01-01 00:00:00Z UTC says a title |\n${render([], at).body}` });
  await tooOld(now, listAt("2026-12-26T09:01:00.000Z"));
  await assert.rejects(tooOld(now, listAt("2026-12-25T23:28:00.000Z")), /https:\/\/github.com\/o\/r\/issues\/24 has stood still for 10h 32m/);
  const lines = [];
  for (const read of [async () => {}, async () => ({ body: "no time" }), async () => { throw new InfraError("down", "E840:1"); }, async () => { throw new TypeError("fetch failed"); }])
    await tooOld(now, read, (l) => lines.push(l));
  assert.equal(lines.length, 4);
  assert.match(lines[3], /^::warning::.*fetch failed/);
});

test("a hold counts when GitHub hides that its author is a member, and a stranger's doesn't", () => {
  const by = (login) => pr({ mergeStateStatus: "CLEAN", comments: { nodes: [{ authorAssociation: "CONTRIBUTOR", author: { login }, body: "Waiting on ourostack/x#1" }] } });
  assert.deepEqual(standingWaits(by("arimendelow")), ["Waiting on ourostack/x#1"]);
  assert.deepEqual(standingWaits(by("stranger")), []);
});

// ouro-ui#6920 on 2026-12-22: 136 checks, the two cancelled ones among the first 100, the failure after them (#694).
const paged = (nodes, endCursor) => ({ pageInfo: { hasNextPage: Boolean(endCursor), endCursor }, nodes });
const many = () => {
  const first = [run("scripts (1/3)", "COMPLETED", "CANCELLED"), run("scripts (browser 3/4)", "COMPLETED", "CANCELLED"), ...Array.from({ length: 98 }, (_, i) => run(`ok ${i}`, "COMPLETED", "SUCCESS"))];
  const p = pr({ mergeStateStatus: "BLOCKED" });
  p.commits = { nodes: [{ commit: { oid: "dc23", statusCheckRollup: { contexts: paged(first, "c100") } } }] };
  return p;
};

test("a failure past the first 100 checks is named, before the cancelled ones", async () => {
  const p = many();
  const asked = [];
  await readRestOfChecks("ourostack/ouro-ui", p.commits.nodes[0].commit, async (q) => {
    asked.push(q);
    const last = q.includes('after:"c200"');
    return { repository: { object: { statusCheckRollup: { contexts: last ? paged([run("mutation (1/4)", "COMPLETED", "FAILURE")]) : paged([run("ok 99", "COMPLETED", "SUCCESS")], "c200") } } } };
  });
  assert.ok(asked.length === 2 && asked.every((q) => q.includes('object(oid:"dc23")')), "each page is of the commit already read");
  assert.equal(blocker(p, NOW).text, "red: `mutation (1/4)`, `scripts (1/3)` +1");
});

test("a page that can't be read is said, never taken for the whole list", async () => {
  for (const answer of [async () => { throw new Error("502"); }, async () => ({ repository: { object: null } }), async () => ({ repository: { object: { statusCheckRollup: { contexts: paged([], "c100") } } } })]) {
    const p = many();
    await readRestOfChecks("ourostack/ouro-ui", p.commits.nodes[0].commit, answer);
    assert.equal(blocker(p, NOW).text, "red: `scripts (1/3)`, `scripts (browser 3/4)` (some of its checks couldn't be read)");
    assert.match(blocker({ ...p, mergeStateStatus: "CLEAN" }, NOW).text, /couldn't be read\)$/);
    assert.equal(blocker({ ...p, isDraft: true }, NOW).kind, "draft");
  }
});

test("a trial repository's made-up PRs are nobody's work", async (t) => {
  const repo = (full_name, more) => ({ full_name, archived: false, open_issues_count: 1, ...more });
  const batch = [repo("o/throwaway-queue-trial"), repo("o/bakery"), repo("o/not-throwaway-x"), repo("o/old", { archived: true }), repo("o/quiet", { open_issues_count: 0 })];
  t.mock.method(globalThis, "fetch", async () => new Response(JSON.stringify(batch), { status: 200, headers: { "content-type": "application/json" } }));
  assert.deepEqual(await listRepos(["o"]), ["o/bakery", "o/not-throwaway-x", "o/quiet"]);
});
