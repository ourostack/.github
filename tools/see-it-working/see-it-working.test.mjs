import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ALONE, BODY, FIXES, PULLS, main, names, pin, run } from "./see-it-working.mjs";

const at = (hour) => new Date(Date.UTC(2026, 11, 25, hour)).toISOString();
const release = (tag_name, hour, over = {}) => ({ tag_name, created_at: at(hour), published_at: at(hour), draft: false, ...over });
const pr = (number, over = {}) => ({ number, title: "", body: "", mergedAt: at(8), repository: { nameWithOwner: "o/r" }, mergeCommit: { oid: `c${number}` }, ...over });
const issue = (number, prs, over = {}) => ({ number, stateReason: "COMPLETED", createdAt: at(6), closedAt: at(9), labels: { nodes: [] },
  timelineItems: { nodes: prs.map((p, i) => (i % 2 ? { closer: p } : { source: p })) }, ...over });
const list = (number, body, over = {}) => ({ number, state: "OPEN", createdAt: at(10), body, assignees: { totalCount: 0 }, labels: { nodes: [] }, comments: { nodes: [] }, ...over });

/** A made-up repository. `inside` says which commits each release holds; `files` which files each pull request changed; `out` what else went out, by how. */
function repo({ releases = [release("v2", 12), release("v1", 8)], issues = [], lists = [], history = [], oldPulls = [], failBatch = false, inside = {}, files = {}, ships, from, out = {}, open = [], merged = [], pins = {}, pullsFrom = at(0), tagNames = [], sourceIssues = [], dryRun = false, failTags = false, failSource = false }) {
  const wrote = [], logged = [], asked = [];
  const call = (args) => {
    const all = args.join(" ");
    asked.push(all);
    if (args[0] === "issue" && args[1] === "create" && all.includes("see-it-working-source") && failSource) throw new Error("cannot create warning");
    if (args[0] !== "api") return wrote.push(args), "";
    if (all.includes("/issues?state=all&labels=see-it-working-source")) return sourceIssues.map((i) => i.number).join("\n");
    if (all.includes("/tags?")) {
      if (failTags) throw new Error("unavailable");
      return tagNames.join("\n");
    }
    if (all.includes("search(")) {
      // As GitHub does: a page of 100, never past the first 1,000, and the count of all of them.
      const [from, to] = all.match(/merged:(\S+)\.\.(\S+)/).slice(1).map(Date.parse), first = Number(all.match(/endCursor=(\d+)/)?.[1] ?? 0);
      const found = merged.filter((p) => Date.parse(p.mergedAt) >= from && Date.parse(p.mergedAt) <= to);
      return JSON.stringify({ issueCount: found.length, pageInfo: { hasNextPage: first + 100 < Math.min(found.length, 1000), endCursor: `${first + 100}` }, nodes: found.slice(first, Math.min(first + 100, 1000)) });
    }
    if (all.includes("/releases?")) return args.includes("--paginate") ? releases.filter((r) => !r.draft).map((r) => r.tag_name).join("\n") :
      JSON.stringify(releases.slice((Number(all.match(/page=(\d+)$/)[1]) - 1) * 100).slice(0, 100));
    const way = Object.keys(out).find((k) => all.includes({ tags: "refs(", deployments: "deployments(", branch: "/commits/release ", runs: "/actions/workflows/deploy.yml/runs?" }[k]));
    if (way) return out[way].map((r) => JSON.stringify(r)).join("\n");
    const changed = all.match(/(?:pulls|commits)\/(\w+)/);
    if (changed) return (files[changed[1]] ?? []).join("\n");
    if (all.includes("/compare/")) {
      const [, tag, oid] = all.match(/compare\/(.+)\.\.\.(\w+)/);
      if (oid === "undefined") throw new Error("gh: Not Found (HTTP 404)");
      return (inside[tag] ?? []).includes(oid) ? "0\n" : "3\n";
    }
    if (all.includes("object(")) return JSON.stringify(Object.fromEntries(args.flatMap((a) => a.match(/^f\d=.*/) ?? []).map((a) => [a.slice(0, 2), { text: pins[a.slice(3)] }])));
    const batch = [...all.matchAll(/n\d+:(issue|pullRequest)\(number:(\d+)\)/g)];
    if (batch.length) {
      if (failBatch) throw new Error("gh: HTTP 502");
      const found = batch.map(([, kind, n]) => [Number(n), (kind === "issue" ? [...history, ...issues, ...open] : [...merged, ...oldPulls]).find((i) => i.number === Number(n))]);
      // As gh does: one that's gone fails the whole request.
      const gone = found.filter(([, i]) => !i).map(([n]) => `Could not resolve to an Issue with the number of ${n}.`);
      if (gone.length) throw new Error(`Command failed: gh api graphql\ngh: ${gone.join("\n")}`);
      return found.map(([, i]) => JSON.stringify(i.timelineItems ? page(i, "timelineItems") : i)).join("\n");
    }
    if (all.includes("issue(number:$number)")) {
      const number = Number(args.find((a) => a.startsWith("number=")).split("=")[1]);
      const field = all.includes("timelineItems(") ? "timelineItems" : "comments";
      const found = [...lists, ...history, ...issues, ...open].find((i) => i.number === number);
      return found[field].nodes.slice(100).map((n) => JSON.stringify(n)).join("\n");
    }
    // GitHub gives one page of lists unless every page is asked for.
    const everyPage = args.includes("--paginate") && all.includes("after:$endCursor") && all.includes("pageInfo{hasNextPage endCursor}");
    return (all.includes("states:CLOSED") ? issues : all.includes("states:OPEN") ? open : everyPage ? lists : lists.slice(-50)).map((i) => JSON.stringify(page(i, i.timelineItems ? "timelineItems" : "comments", all.includes("last:100")))).join("\n");
  };
  run({ repo: "o/r", ships, from, pullsFrom, dryRun, call, log: (l) => logged.push(l), now: () => Date.parse(at(14)) });
  const text = (w) => w[w.indexOf("--body") + 1];
  return { asked, logged, texts: wrote.filter((w) => w[0] === "issue").map(text), wrote: wrote.filter((w) => w[0] === "issue").map((w) => ({ what: w[1], on: w[2], explained: text(w).includes(PULLS), fixes: text(w).match(/^- (?:pull request #\d+|\S*commit\/\w+ for #\d+|\S*#\d+(?: for #\d+)?) in .*/gm) })) };
}

function page(item, field, last = false) {
  const nodes = item[field].nodes;
  return { ...item, [field]: { nodes: last ? nodes.slice(-100) : nodes.slice(0, 100), pageInfo: { hasNextPage: nodes.length > 100, endCursor: "first100" } } };
}

test("stable version tags ahead of Releases open one actionable issue, never another on later runs", () => {
  const more = { releases: [release("v1.2.9", 12)], tagNames: ["v1.2.10", "v1.2.9", "v9.0.0-rc.1", "other"] };
  const first = repo(more);
  assert.equal(first.wrote.length, 1);
  assert.ok(first.asked.some((a) => a.includes("--title See-it-working may be missing tagged releases") && a.includes("`v1.2.10`") && a.includes("`v1.2.9`")));
  assert.ok(first.asked.some((a) => a.includes("--paginate repos/o/r/tags?per_page=100")));
  const again = repo({ ...more, sourceIssues: [{ number: 50, title: "Renamed warning" }] });
  assert.deepEqual(again.wrote, []);
  assert.match(again.logged.join("\n"), /v1\.2\.10/);
  assert.deepEqual(repo({ ...more, dryRun: true }).wrote, []);
});

test("matching versions, prereleases, and tag-based shipping do not report a Release gap", () => {
  for (const options of [
    { releases: [release("v1.2.10", 12)], tagNames: ["v1.2.9", "v1.2.10", "v2.0.0-rc.1"] },
    { releases: [release("v1.2.10", 12)], tagNames: ["v1.2.10"], ships: "tags:v", out: { tags: [] } },
  ]) assert.deepEqual(repo(options).wrote, []);
});

test("the comparison includes Releases beyond the pages needed for listing fixes", () => {
  const recent = Array.from({ length: 100 }, (_, i) => release(`other-${i}`, 12));
  const r = repo({ releases: [...recent, release("v1.2.10", 8)], tagNames: ["v1.2.10"] });
  assert.deepEqual(r.wrote, []);
});

test("a missing Release is reported, and a failed check never prevents listing fixes", () => {
  const missing = repo({ releases: [], tagNames: ["v1.0.0"] });
  assert.equal(missing.wrote.length, 1);
  assert.ok(missing.asked.some((a) => a.includes("newest version Release: none")));
  const failed = repo({ failTags: true, issues: [issue(1, [pr(11)])], inside: { v2: ["c11"] } });
  assert.deepEqual(failed.wrote[0].fixes, ["- #1 in v2"]);
  assert.match(failed.logged.join("\n"), /Could not check.*unavailable/);
  const noWrite = repo({ failSource: true, tagNames: ["v3.0.0"], issues: [issue(1, [pr(11)])], inside: { v2: ["c11"] } });
  assert.deepEqual(noWrite.wrote[0].fixes, ["- #1 in v2"]);
  assert.match(noWrite.logged.join("\n"), /Could not check.*cannot create warning/);
});

test("a release opens one list of the fixes it holds, however each issue was closed", () => {
  const r = repo({ issues: [issue(1, [pr(11)]), issue(2, [pr(12)]), issue(3, [pr(13)])], inside: { v2: ["c11", "c12"] } });
  assert.deepEqual(r.wrote.map((w) => [w.what, w.fixes]), [["create", ["- #1 in v2", "- #2 in v2"]]]);
});

test("nothing to see: not fixed, no merged change here, or one of our own lists", () => {
  const r = repo({ inside: { v2: ["c11"] }, issues: [issue(1, [pr(11)], { stateReason: "NOT_PLANNED" }), issue(2, []), issue(3, [pr(11, { mergedAt: null })]),
    issue(4, [pr(11, { repository: { nameWithOwner: "o/other" } })]), issue(5, [pr(11)], { labels: { nodes: [{ name: "see-it-working" }] } }), issue(6, [pr(11)], { closedAt: "2026-12-01T00:00:00Z" })] });
  assert.deepEqual(r.wrote, []);
  assert.match(r.logged.join("\n"), /no merged pull request.*#2, #3, #4/);
});

test("a pull request merged before the issue was opened is what broke it, never its fix", () => {
  const r = repo({ issues: [issue(1, [pr(11, { mergedAt: at(5) })])], inside: { v2: ["c11"] } });
  assert.deepEqual(r.wrote, []);
  assert.match(r.logged.join("\n"), /#1/);
});

test("a commit that closed the issue counts as its fix", () => {
  const commit = { oid: "abc", committedDate: at(8), repository: { nameWithOwner: "o/r" } };
  const closed = { issues: [issue(1, [], { timelineItems: { nodes: [{ closer: commit }] } })], inside: { v2: ["abc"] } };
  assert.deepEqual(repo(closed).wrote[0].fixes, ["- #1 in v2"]);
  assert.deepEqual(repo({ ...closed, ships: "v src/", files: { abc: ["src/a.ts"] } }).wrote[0].fixes, ["- #1 in v2"]);
});

test("a fix in several parts waits until the release holds them all", () => {
  const issues = [issue(1, [pr(11), pr(12)])];
  assert.deepEqual(repo({ issues, inside: { v2: ["c11"] } }).wrote, []);
  assert.equal(repo({ issues, inside: { v2: ["c11", "c12"] } }).wrote.length, 1);
});

test("what names or closes an issue says whether it's listed and where, whatever else is linked to it", () => {
  const link = (p) => ({ source: p }), close = (p) => ({ closer: p });
  const two = { ships: "app- app/\napi- api/", releases: [release("app-1", 12), release("api-1", 12)], inside: { "app-1": ["c11", "c12", "c14"], "api-1": ["c13"] },
    files: { 11: ["app/a.ts"], 12: ["test/a.ts"], 13: ["api/a.ts"], 14: ["app/b.ts"], abc: ["test/b.ts"] } };
  const lists = (more, ...nodes) => repo({ ...two, ...more, issues: [issue(1, [], { timelineItems: { nodes } })] });
  const mention = link(pr(11)), testOnly = pr(12, { body: "Fixes #1" }), commit = { oid: "abc", committedDate: at(8), repository: { nameWithOwner: "o/r" } };
  for (const nodes of [[mention, link(testOnly)], [link(testOnly), mention], [mention, close(pr(12))], [mention, close(commit)]]) {
    const r = lists({}, ...nodes);
    assert.deepEqual(r.wrote, []);
    assert.match(r.logged.join("\n"), /nothing that ships: #1$/m);
  }
  const stillOpen = repo({ ...two, open: [{ ...issue(1, [], { timelineItems: { nodes: [mention, link(testOnly)] } }), state: "OPEN" }] });
  assert.deepEqual(stillOpen.wrote, []);
  assert.doesNotMatch(stillOpen.logged.join("\n"), /Closed as fixed/);
  // Two parts name it, and one ships.
  assert.deepEqual(lists({}, mention, link(testOnly), link(pr(13, { title: "Fix #1" }))).wrote[0].fixes, ["- #1 in api-1"]);
  assert.deepEqual(lists({}, mention, link(pr(13, { body: "Relates to #1" }))).wrote[0].fixes, ["- #1 in api-1"]);
  assert.deepEqual(lists({}, mention, link(pr(12))).wrote[0].fixes, ["- #1 in app-1"]);
  // One listed alone before the issue closed doesn't bring in the others.
  const alone = { lists: [list(50, "- pull request #14 in app-1")] };
  assert.deepEqual(lists(alone, link(pr(14)), mention, link(testOnly)).wrote, []);
  assert.deepEqual(lists(alone, link(pr(14, { body: "Relates to #1" })), mention, link(testOnly)).wrote[0].fixes, ["- #11 for #1 in app-1"]);
  // One that's only linked is never waited for, even when what it changes has never been released.
  const late = (more) => lists({ inside: { "api-1": ["c13"] }, ...more }, mention, link(pr(13, { body: "Fixes #1" }))).wrote[0]?.fixes;
  assert.deepEqual(late({}), ["- #1 in api-1"]);
  assert.deepEqual(late({ releases: [release("api-1", 12)] }), ["- #1 in api-1"]);
  // A fix elsewhere whose version nothing here says can't name a release, so what's linked here does.
  const there = link(pr(21, { repository: { nameWithOwner: "o/pkg" }, body: "Fixes o/r#1" }));
  assert.deepEqual(lists({}, mention, there).wrote[0].fixes, ["- #1 in app-1"]);
});

test("a change that ships nothing never hides a released fix from another repository", () => {
  const closer = { oid: "abc", committedDate: at(8), repository: { nameWithOwner: "o/pkg" } };
  const i = issue(1, [], { timelineItems: { nodes: [{ source: pr(12, { body: "Fixes #1" }) }, { closer }] } });
  const more = { ships: "v src/ Package.resolved", files: { 12: ["test/a.ts"] }, inside: { v2: ["c12"], "v1.2.0": ["abc"], p1: ["abc"] },
    pins: { "v2:Package.resolved": '"location" : "https://github.com/o/pkg", "state" : { "revision" : "p1", "version" : "1.2.0" }' } };
  for (const r of [repo({ ...more, open: [{ ...i, state: "OPEN" }] }), repo({ ...more, issues: [i], lists: [list(50, "- #1 in v1", { createdAt: at(7) })] })]) {
    assert.deepEqual(r.wrote[0]?.fixes, ["- o/pkg/commit/abc for #1 in v2"]);
    assert.doesNotMatch(r.logged.join("\n"), /nothing that ships/);
  }
});

test("an untried pull request that's only linked to an issue is asked about once, by itself", () => {
  const untried = pr(11, { body: "Nobody has tried it on a real phone." }), fix = pr(13, { body: "Fixes #1" }), second = pr(14, { body: "Fixes #1" });
  const two = { ships: "app- app/\napi- api/", releases: [release("app-1", 12), release("api-1", 12)], files: { 11: ["app/a.ts"], 12: ["test/a.ts"], 13: ["api/a.ts"], 14: ["api/b.ts"] } };
  /** Runs once for each release, with the lists of the runs before, and gives what each run asked for. */
  const runs = (linked, ...insides) => {
    const lists = [];
    return insides.map((inside) => {
      const r = repo({ ...two, inside, merged: linked, lists, issues: [issue(1, [], { timelineItems: { nodes: linked.map((source) => ({ source })) } })] });
      if (r.texts[0]) lists.push(list(50 + lists.length, r.texts[0], { assignees: { totalCount: 1 } }));
      return r.wrote.flatMap((w) => w.fixes).sort();
    });
  };
  const app = { "app-1": ["c11"] }, api = { "api-1": ["c13", "c14"] }, alone = "- pull request #11 in app-1", whole = "- #1 in api-1";
  assert.deepEqual(runs([untried, fix], { ...app, ...api }, { ...app, ...api }), [[whole, alone], []]);
  assert.deepEqual(runs([untried, fix], api, { ...app, ...api }, { ...app, ...api }), [[whole], [alone], []]);
  assert.deepEqual(runs([untried, fix, second], { ...app, "api-1": ["c13"] }, { ...app, ...api }, { ...app, ...api }), [[alone], ["- #13 for #1 in api-1", "- #14 for #1 in api-1"], []]);
  assert.deepEqual(runs([untried, pr(12, { body: "Fixes #1" })], { "app-1": ["c11", "c12"] }, { "app-1": ["c11", "c12"] }), [[alone], []]);
  assert.deepEqual(runs([untried], app, app), [["- #1 in app-1"], []]);
  // A list from before issues stood for their fix alone asked about everything linked.
  assert.deepEqual(repo({ ...two, inside: { ...app, ...api }, merged: [untried, fix], lists: [list(50, "- #1 in app-1 and api-1")], issues: [issue(1, [], { timelineItems: { nodes: [untried, fix].map((source) => ({ source })) } })] }).wrote, []);
});

test("another repository's fix is still listed when a pull request linked to the issue was listed alone before", () => {
  const untried = pr(11, { body: "Nobody has tried it on a real phone." }), closer = { oid: "abc", committedDate: at(8), repository: { nameWithOwner: "o/pkg" } };
  const more = { ships: "v src/ Package.resolved", files: { 11: ["src/a.ts"], 12: ["test/a.ts"], 13: ["src/b.ts"] }, inside: { v2: ["c11", "c12", "c13"], "v1.2.0": ["abc"], p1: ["abc"] },
    pins: { "v2:Package.resolved": '"location" : "https://github.com/o/pkg", "state" : { "revision" : "p1", "version" : "1.2.0" }' }, merged: [untried], lists: [list(50, "- pull request #11 in v2")] };
  for (const [n, here] of [[12, []], [13, ["- #13 for #1 in v2"]]]) {
    const r = repo({ ...more, issues: [issue(1, [], { timelineItems: { nodes: [{ source: untried }, { source: pr(n, { body: "Fixes #1" }) }, { closer }] } })] });
    assert.deepEqual(r.wrote[0]?.fixes, [...here, "- o/pkg/commit/abc for #1 in v2"]);
    assert.doesNotMatch(r.logged.join("\n"), /nothing that ships/);
  }
});

test("a pull request listed alone after its issue closed doesn't let half of the fix out", () => {
  const untried = pr(11, { body: "Nobody has tried it on a real phone." }), lists = [];
  const issues = [issue(1, [], { timelineItems: { nodes: [untried, pr(13, { body: "Fixes #1" }), pr(14, { body: "Fixes #1" })].map((source) => ({ source })) } })];
  const next = (...held) => {
    const r = repo({ merged: [untried], issues, lists, inside: { v2: held } });
    if (r.texts[0]) lists.push(list(50 + lists.length, r.texts[0], { assignees: { totalCount: 1 } }));
    return r.wrote.flatMap((w) => w.fixes);
  };
  assert.deepEqual(next("c11", "c13"), ["- pull request #11 in v2"]);
  assert.deepEqual(next("c11", "c13"), []);
  assert.deepEqual(next("c11", "c13", "c14"), ["- #13 for #1 in v2", "- #14 for #1 in v2"]);
  assert.deepEqual(next("c11", "c13", "c14"), []);
  // Listed alone while the issue was still open, each part goes out by itself.
  const early = { merged: [untried], issues, inside: { v2: ["c11", "c13"] } }, closed = Date.parse(issues[0].closedAt);
  assert.deepEqual(repo({ ...early, lists: [list(50, "- pull request #11 in v2", { createdAt: new Date(closed - 1000).toISOString() })] }).wrote[0]?.fixes, ["- #13 for #1 in v2"]);
});

test("after one was listed alone, a fix waits for its other parts and for nothing that's only linked", () => {
  const linked = (...nodes) => [issue(1, [], { timelineItems: { nodes } })], link = (source) => ({ source }), pkg = { nameWithOwner: "o/pkg" };
  const pins = { "v2:Package.resolved": '"location" : "https://github.com/o/pkg", "state" : { "revision" : "p1", "version" : "1.2.0" }' };
  const fixes = (...nodes) => repo({ lists: [list(50, "- pull request #11 in v2")], pins, issues: linked(...nodes, link(pr(13, { body: "Fixes #1" }))), inside: { v2: ["c11", "c13"] } }).wrote[0]?.fixes;
  assert.deepEqual(fixes(link(pr(11, { body: "Part of #1" })), link(pr(12))), ["- #13 for #1 in v2"]);
  assert.equal(fixes(link(pr(11)), link(pr(21, { repository: pkg, body: "Fixes o/r#1" }))), undefined);
  assert.deepEqual(fixes(link(pr(11)), { closer: { oid: "abc", committedDate: at(8), repository: pkg } }), ["- #13 for #1 in v2"]);
});

test("after a pull request linked to an issue was listed alone, the rest is still asked about", () => {
  const untried = pr(11, { body: "Nobody has tried it on a real phone." }), linked = (...prs) => issue(1, [], { timelineItems: { nodes: prs.map((source) => ({ source })) } });
  const there = (over) => pr(21, { repository: { nameWithOwner: "o/pkg" }, body: "Fixes o/r#1", ...over });
  const pins = { "v2:Package.resolved": '"location" : "https://github.com/o/pkg", "state" : { "revision" : "p1", "version" : "1.2.0" }' };
  const inside = { v2: ["c11", "c12", "c13"], "v1.2.0": ["c21"], p1: ["c21"] };
  const fixes = (more, ...prs) => repo({ merged: [untried], lists: [list(50, "- pull request #11 in v2")], inside, issues: [{ ...linked(untried, ...prs), createdAt: "2026-12-09T00:00:00Z" }], ...more }).wrote[0]?.fixes;
  assert.deepEqual(fixes({ pins, pullsFrom: "2026-12-01T00:00Z" }, there({ mergedAt: "2026-12-10T00:00:00Z" }), pr(12)), ["- #12 for #1 in v2"], "one elsewhere is too old to count");
  assert.deepEqual(fixes({}, there(), pr(12)), ["- #12 for #1 in v2"], "one elsewhere has an unknown version");
  assert.deepEqual(fixes({ pullsFrom: at(10) }, pr(13, { body: "Fixes #1" })), ["- #13 for #1 in v2"], "it merged before pull requests were listed by themselves");
  const r = repo({ ships: "v src/", files: { 12: ["src/a.ts"] }, pins, issues: [linked(pr(12), there())], inside });
  assert.deepEqual(r.wrote, []);
  assert.match(r.logged.join("\n"), /nothing that ships: #1$/m);
});

test("what a whole issue stood for is settled when its list is written", () => {
  const untried = pr(11, { body: "Nobody has tried it on a real phone." }), link = (...prs) => [issue(1, [], { timelineItems: { nodes: prs.map((source) => ({ source })) } })];
  const there = (over) => pr(21, { repository: { nameWithOwner: "o/pkg" }, body: "Fixes o/r#1", ...over }), fix = pr(13, { body: "Fixes #1" });
  const pins = { "v2:Package.resolved": '"location" : "https://github.com/o/pkg", "state" : { "revision" : "p1", "version" : "1.2.0" }' };
  const inside = { v2: ["c11", "c13"], "v1.2.0": ["c21"], p1: ["c21"] };
  /** Two runs, the second with the first one's list. */
  const then = (first, second) => {
    const one = repo({ merged: [untried], inside, ...first });
    return [one, repo({ merged: [untried], inside, ...second, lists: [list(50, one.texts[0], { assignees: { totalCount: 1 } })] })].map((r) => r.wrote.flatMap((w) => w.fixes));
  };
  const once = [["- #1 in v2"], []], unknown = link(untried, there());
  assert.deepEqual(then({ issues: unknown }, { issues: unknown }), once);
  assert.deepEqual(then({ issues: unknown }, { issues: unknown, pins }), once, "a version becomes known");
  const old = { pins, pullsFrom: "2026-12-01T00:00Z", issues: link(untried, there({ mergedAt: "2026-12-10T00:00:00Z" })).map((i) => ({ ...i, createdAt: "2026-12-09T00:00:00Z" })) };
  assert.deepEqual(then(old, old), once, "one elsewhere is too old to count");
  assert.deepEqual(then({ issues: link(untried, pr(13)) }, { issues: link(untried, fix) }), once, "a description starts to name it");
  assert.deepEqual(then({ issues: link(untried) }, { issues: link(untried, pr(13, { body: "Fixes #1", mergedAt: at(15) })) }), once, "a fix merges later");
  assert.deepEqual(then({ inside: { v2: ["c13"] }, issues: link(untried, fix) }, { issues: link(untried, pr(13)) }), [["- #1 in v2"], ["- pull request #11 in v2"]], "a description stops naming it");
  const names = pr(11, { body: `${untried.body} Fixes #1` });
  assert.deepEqual(then({ inside: { v2: ["c13"] }, issues: link(untried, fix) }, { merged: [names], issues: link(names, fix) }), [["- #1 in v2"], ["- pull request #11 in v2"]], "one left out starts to name it");
});

test("later fixes join the list nobody has taken; a taken or waiting one is left alone", () => {
  const more = { issues: [issue(1, [pr(11)])], inside: { v2: ["c11"] } };
  assert.deepEqual(repo({ ...more, lists: [list(50, "- #9 in v1")] }).wrote, [{ what: "comment", on: "50", explained: false, fixes: ["- #1 in v2"] }]);
  for (const over of [{ assignees: { totalCount: 1 } }, { labels: { nodes: [{ name: "waiting" }] } }, { state: "CLOSED" }])
    assert.equal(repo({ ...more, lists: [list(50, "- #9 in v1", over)] }).wrote[0].what, "create");
});

test("a pull request whose merge commit closed the issue is listed once, by its number", () => {
  const commit = { oid: "c12", committedDate: at(10), repository: { nameWithOwner: "o/r" } };
  const fix = pr(12, { body: "Fixes #9.", mergedAt: at(10) });
  const tried = (body, hour) => list(50, body, { createdAt: at(hour), state: "CLOSED" });
  for (const both of [[fix, commit], [commit, fix]]) {
    const more = { issues: [issue(9, [pr(11), ...both], { closedAt: at(11) })], inside: { v2: ["c11", "c12"] } };
    for (const before of ["- #9 in v1", "- #11 for #9 in v1"]) {
      assert.deepEqual(repo({ ...more, lists: [tried(before, 9)] }).wrote[0].fixes, ["- #12 for #9 in v2"]);
      assert.deepEqual(repo({ ...more, lists: [tried(before, 9), tried("- #12 for #9 in v2", 12)] }).wrote, []);
    }
    assert.deepEqual(repo({ ...more, issues: [issue(9, both, { closedAt: at(12) })], lists: [tried("- #12 for #9 in v2", 11)] }).wrote, []);
  }
});

test("a second run lists nothing twice, and a fix that was reopened and fixed again is listed again", () => {
  const more = { issues: [issue(1, [pr(11)])], inside: { v2: ["c11"] } };
  assert.deepEqual(repo({ ...more, lists: [list(50, "- #1 in v2", { state: "CLOSED" })] }).wrote, []);
  assert.deepEqual(repo({ ...more, lists: [list(50, "- #9 in v1", { comments: { nodes: [{ createdAt: at(10), body: "More fixes are released:\n\n- #1 in v2" }] } })] }).wrote, []);
  const tried = { comments: { nodes: [{ createdAt: at(10), body: "- #1 in v1 still goes wrong, reopened" }] } };
  const refix = { ...more, issues: [issue(1, [pr(11, { body: "Fixes #1." })])] };
  assert.equal(repo({ ...refix, lists: [list(50, "- #1 in v1", { createdAt: at(7), ...tried })] }).wrote.length, 1);
  assert.equal(repo({ ...refix, lists: [list(50, "- #1 in v1", { createdAt: at(7) })] }).wrote.length, 1);
  for (const other of ["- #12 in v2", "This looks the same as #1."]) assert.equal(repo({ ...more, lists: [list(50, other)] }).wrote.length, 1);
});

test("a fix on an old list isn't listed again once more than 50 newer lists exist", () => {
  const newer = Array.from({ length: 51 }, (_, i) => list(51 + i, "- #9 in v2", { state: "CLOSED" }));
  const r = repo({ issues: [issue(1, [pr(11)])], inside: { v2: ["c11"] }, lists: [list(50, "- #1 in v2", { state: "CLOSED" }), ...newer] });
  assert.deepEqual(r.wrote, []);
});

test("a repository that ships two things: each fix waits for the one it's in", () => {
  const two = { ships: "engine- engine/\n cli. src/ skills/\n", releases: [release("cli.2", 12), release("engine-1", 9), release("cli.1", 8), release("engine-0", 7), release("other-5", 13)],
    issues: [1, 2, 3, 4].map((n) => issue(n, [pr(10 + n)])), files: { 11: ["engine/a.rs", "README.md"], 12: ["src/a.ts"], 13: [".github/x.yml"], 14: ["engine/b.rs", "src/b.ts"] } };
  const r = repo({ ...two, inside: { "cli.2": ["c11", "c12", "c13", "c14"], "engine-1": [] } });
  assert.deepEqual(r.wrote[0].fixes, ["- #2 in cli.2"]);
  assert.match(r.logged.join("\n"), /nothing that ships.*#3$/m);
  assert.deepEqual(repo({ ...two, inside: { "cli.2": ["c12", "c14"], "engine-1": ["c11", "c14"] } }).wrote[0].fixes, ["- #1 in engine-1", "- #2 in cli.2", "- #4 in engine-1 and cli.2"]);
});

test("it looks back far enough to list what a failed run missed, past a page of the other thing's releases, and skips drafts", () => {
  const busy = Array.from({ length: 100 }, (_, i) => release(`cli.${i}`, 10));
  const r = repo({ ships: "engine- engine/\ncli. src/", releases: [release("engine-9", 23, { draft: true }), ...busy, release("engine-3", 9), release("engine-2", 7), release("engine-1", 5)] });
  assert.ok(r.asked.some((a) => a.includes("since=2026-12-24T05:00:00.000Z")));
  assert.equal(repo({ releases: [] }).wrote.length, 0);
});

test("the text asks for a time a script can read, and isn't itself read as one", () => {
  assert.match(BODY, /`Look again by: YYYY-MM-DDTHH:MMZ`/);
  assert.doesNotMatch(BODY, /^\W*look again by/im);
});

const went = (name, hour, oid = name) => ({ name, oid, date: at(hour) });

test("a repository with no GitHub Release: a tag, a recorded build, a release branch or a deploy says what's out", () => {
  const issues = [issue(1, [pr(11)]), issue(2, [pr(12)])];
  for (const [ships, out, name] of [["tags:v", { tags: [went("v0.9", 12), went("other-1", 13)] }, "v0.9"], ["deployments:builds", { deployments: [went("Build 7", 12, "v0.9")] }, "Build 7"],
    ["branch:release", { branch: [went("Release 3", 12, "v0.9")] }, "Release 3"], ["runs:deploy.yml", { runs: [went("the deploy of abc", 12, "v0.9")] }, "the deploy of abc"]])
    assert.deepEqual(repo({ releases: [], issues, ships, out, inside: { "v0.9": ["c11"] } }).wrote, [{ what: "create", on: "-R", explained: false, fixes: [`- #1 in ${name}`] }]);
});

test("the highest tag is the newest, even one built from an older commit", () => {
  const r = repo({ issues: [issue(1, [pr(11)])], ships: "tags:build/", out: { tags: [went("build/9", 12), went("build/10", 10)] }, inside: { "build/9": ["c11"] } });
  assert.deepEqual(r.wrote, []);
});

test("one commit sent out twice is one release with both names", () => {
  const r = repo({ issues: [issue(1, [pr(11)])], ships: "deployments:builds", out: { deployments: [went("Mac build 2", 12, "x"), went("iPhone build 5", 12, "x"), went("Mac build 1", 9, "y")] }, inside: { x: ["c11"] } });
  assert.deepEqual(r.wrote[0].fixes, ["- #1 in Mac build 2 and iPhone build 5"]);
});

test("nothing closed before the start time is listed", () => {
  const more = { issues: [issue(1, [pr(11)]), issue(2, [pr(12)], { closedAt: at(11) })], inside: { v2: ["c11", "c12"] } };
  assert.deepEqual(repo({ ...more, from: at(10) }).wrote[0].fixes, ["- #2 in v2"]);
});

test("a way of shipping nobody knows is refused, not read as a tag", () => {
  assert.throws(() => repo({ ships: "tag:v" }), /tag:v/);
});

const running = (prs, over = {}) => issue(9, prs, { state: "OPEN", stateReason: null, ...over });
const part = (number, over) => pr(number, { body: "Part of #9.", ...over });

test("a released fix for an issue that's still open is listed by its pull request, once", () => {
  const more = { open: [running([part(11), part(12)])], inside: { v2: ["c11"] } };
  assert.deepEqual(repo(more).wrote, [{ what: "create", on: "-R", explained: true, fixes: ["- #11 for #9 in v2"] }]);
  const later = { ...more, inside: { v3: ["c11", "c12"] }, releases: [release("v3", 13), release("v2", 12)], lists: [list(50, "- #11 for #9 in v2", { state: "CLOSED" })] };
  assert.deepEqual(repo(later).wrote[0].fixes, ["- #12 for #9 in v3"]);
});

test("closing or reopening an issue doesn't list the same pull request again", () => {
  const inside = { v2: ["c11"] };
  assert.deepEqual(repo({ inside, issues: [issue(9, [part(11)], { closedAt: at(11) })], lists: [list(50, "- #11 for #9 in v2")] }).wrote, []);
  assert.deepEqual(repo({ inside, open: [running([part(11)])], lists: [list(50, "- #9 in v2")] }).wrote, []);
});

test("an issue listed by its pull requests stays that way once it's closed, so nobody tries all of it again", () => {
  const old = part(10, { mergedAt: at(7) }), closed = issue(9, [old, part(11), part(12)], { closedAt: at(11) });
  const more = { issues: [closed], pullsFrom: "2026-12-25T07:30:00Z", lists: [list(50, "- #11 for #9 in v1")] };
  assert.deepEqual(repo({ ...more, inside: { v2: ["c10", "c11"] } }).wrote, []);
  assert.deepEqual(repo({ ...more, inside: { v2: ["c10", "c11", "c12"] } }).wrote[0].fixes, ["- #12 for #9 in v2"]);
});

test("an open issue lists only what names it, merged after the start", () => {
  const inside = { v2: ["c11"] };
  for (const [over, more] of [[{ body: "Update to v2" }], [{}, { pullsFrom: at(9) }], [{}, { ships: "v src/", files: { 11: ["docs/a.md"] } }]])
    assert.deepEqual(repo({ inside, open: [running([part(11, over)])], ...more }).wrote, []);
});

test("another repository's fix is listed once what's out was built with a version that has it", () => {
  const there = pr(71, { body: "Reported in o/r#9", repository: { nameWithOwner: "o/kit" } });
  const swift = (version) => `url: https://github.com/o/kit\n    minorVersion: ${version}`;
  const more = { open: [running([there])], inside: { "v1.5.0": ["c71"] } };
  assert.deepEqual(repo({ ...more, pins: { "v2:project.yml": swift("1.4.0") } }).wrote, []);
  assert.deepEqual(repo({ ...more, pins: { "v2:project.yml": swift("1.5.0") } }).wrote[0].fixes, ["- o/kit#71 for #9 in v2"]);
  assert.deepEqual(repo({ ...more, open: [], issues: [issue(9, [there])], pins: { "v2:project.yml": swift("1.5.0") } }).wrote[0].fixes, ["- #9 in v2"]);
  const unknown = repo(more);
  assert.deepEqual(unknown.wrote, []);
  assert.match(unknown.logged.join("\n"), /another repository.*o\/kit#71 for #9/);
});

test("an app's own files say which version of a shared package it has", () => {
  const record = JSON.stringify({ tag: "v1.3.1", tagCommit: "abc", files: { "sites/a.css": "x" } });
  assert.deepEqual(pin("ourostack/ouro-ui", [record]), { oid: "abc", files: ["sites/a.css"] });
  assert.equal(pin("ourostack/ouro-ui-apple", [record]), undefined);
  const resolved = '"location" : "https://github.com/o/kit.git",\n "state" : {\n "branch" : "main",\n "revision" : "14100e0c"';
  assert.equal(pin("o/kit", [null, resolved]).oid, "14100e0c");
  assert.equal(pin("o/kit", [null, null, '.package(url: "https://github.com/o/kit.git", revision: "e352be71")']).oid, "e352be71");
  assert.equal(pin("o/ki", [null, resolved]), undefined);
});

test("a released fix that no issue asked for is listed once, when its description says nobody tried it for real", () => {
  const untried = pr(11, { body: "Sheets stay clear of the clock.\n\nNobody has tried it on a real phone." });
  const more = { merged: [untried, pr(12, { body: "Update a dependency to v2.\n\nCaught by: CI" }), pr(13, { body: "Not tried by hand on a real phone." }), pr(14, { body: "CI can't receive a push, so the check is run by hand." })], ships: "v src/", files: { 11: ["src/a.ts"], 12: ["src/b.ts"], 13: ["docs/a.md"], 14: ["src/d.ts"] }, inside: { v2: ["c11", "c12", "c13", "c14"] } };
  const r = repo(more);
  assert.deepEqual(r.wrote, [{ what: "create", on: "-R", explained: false, fixes: ["- pull request #11 in v2"] }]);
  assert.ok(r.asked.some((a) => a.includes(ALONE)));
  assert.deepEqual(repo({ ...more, lists: [list(50, "- pull request #11 in v2", { state: "CLOSED" })] }).wrote, []);
  assert.deepEqual(repo({ ...more, inside: {} }).wrote, []);
});

test("an untried fix isn't passed over for naming an issue on a list made before it merged", () => {
  const later = { merged: [pr(15, { body: "Relates to #1. Nobody has tried it on a real phone." })], inside: { v2: ["c15"] } };
  assert.deepEqual(repo({ ...later, lists: [list(50, "- #1 in v1", { state: "CLOSED", createdAt: at(7) })] }).wrote[0].fixes, ["- pull request #15 in v2"]);
  assert.deepEqual(repo({ ...later, lists: [list(50, "- #1 in v2", { state: "CLOSED" })] }).wrote, []);
});

test("an untried fix with an issue is listed only for that issue", () => {
  const fix = part(11, { body: "Fixes #9. Not tried on a real phone." }), more = { merged: [fix], inside: { v2: ["c11"] } };
  assert.deepEqual(repo({ ...more, issues: [issue(9, [fix])] }).wrote[0].fixes, ["- #9 in v2"]);
  assert.deepEqual(repo({ ...more, open: [running([fix])] }).wrote[0].fixes, ["- #11 for #9 in v2"]);
  assert.deepEqual(repo({ ...more, lists: [list(50, "- #9 in v1", { state: "CLOSED" })] }).wrote, []);
});

test("a whole issue already listed covers its linked untried pull even when the issue is old", () => {
  const fix = pr(11, { body: "Nobody has tried it on a real phone." });
  const more = { merged: [fix], inside: { v2: ["c11"] }, history: [issue(9, [fix])], lists: [list(50, "- #9 in v2", { state: "CLOSED" })] };
  assert.deepEqual(repo(more).wrote, []);
  assert.deepEqual(repo({ ...more, history: [] }).wrote[0].fixes, ["- pull request #11 in v2"]);
  const manyLinks = issue(9, [], { timelineItems: { nodes: [...Array.from({ length: 101 }, () => ({})), { source: fix }] } });
  const paged = repo({ ...more, history: [manyLinks] });
  assert.deepEqual(paged.wrote, []);
  assert.equal(paged.asked.filter((a) => a.includes("issue(number:$number)") && a.includes("--paginate") && a.includes("endCursor=first100")).length, 1);
  const mergeCommit = { oid: "c11", committedDate: at(8), repository: { nameWithOwner: "o/r" } };
  assert.deepEqual(repo({ ...more, history: [issue(9, [], { timelineItems: { nodes: [{ closer: mergeCommit }] } })] }).wrote, []);
});

test("old issue histories are fetched only for candidate pulls, in batches", () => {
  const lists = [list(50, Array.from({ length: 101 }, (_, i) => `- #${i + 1} in v2`).join("\n"))];
  assert.equal(repo({ lists }).asked.filter((a) => /n\d+:issue\(number:/.test(a)).length, 0);
  const r = repo({ lists, merged: [pr(111, { body: "Nobody has tried it on a real phone." })], inside: { v2: ["c111"] } });
  assert.equal(r.asked.filter((a) => /n\d+:issue\(number:/.test(a)).length, 3);
  assert.deepEqual(r.wrote[0].fixes, ["- pull request #111 in v2"]);
});

test("a standalone pull is not listed again on closing or reopening its issue, but another fix is", () => {
  const old = part(11), newer = part(12);
  const more = { inside: { v2: ["c11", "c12"] }, lists: [list(50, "- pull request #11 in v2")], issues: [issue(9, [old, newer], { closedAt: at(11) })] };
  assert.deepEqual(repo(more).wrote[0].fixes, ["- #12 for #9 in v2"]);
  assert.deepEqual(repo({ ...more, issues: [], open: [running([old])], lists: [list(50, "- #9 in v1", { createdAt: at(7) }), ...more.lists] }).wrote, []);
});

test("every list comment counts but a tester's quotation does not", () => {
  const comments = [{ createdAt: at(10), body: "More fixes are released:\n\n- #11 for #9 in v2" }, ...Array.from({ length: 101 }, () => ({ createdAt: at(11), body: "I tried it." }))];
  const more = { open: [running([part(11)])], inside: { v2: ["c11"] }, lists: [list(50, "", { comments: { nodes: comments } })] };
  const paged = repo(more);
  assert.deepEqual(paged.wrote, []);
  assert.equal(paged.asked.filter((a) => a.includes("comments(first:100,after:$endCursor)") && a.includes("--paginate") && a.includes("endCursor=first100")).length, 1);
  comments[0].body = "I saw:\n- #11 for #9 in v2";
  assert.deepEqual(repo(more).wrote[0].fixes, ["- #11 for #9 in v2"]);
});

test("old links and prior per-pull entries prevent listing a closed issue whole", () => {
  const nodes = [{ source: part(11) }, ...Array.from({ length: 101 }, () => ({})), { source: part(12) }];
  const more = { issues: [issue(9, [], { closedAt: at(11), timelineItems: { nodes } })], inside: { v2: ["c11", "c12"] }, lists: [list(50, "- #11 for #9 in v1")] };
  assert.deepEqual(repo(more).wrote[0].fixes, ["- #12 for #9 in v2"]);
  assert.deepEqual(repo({ ...more, issues: [issue(9, [part(12)], { closedAt: at(11) })] }).wrote[0].fixes, ["- #12 for #9 in v2"]);
});

const UNTRIED = "Nobody has tried it on a real phone.";
const moment = (hour, seconds) => new Date(Date.parse(at(hour)) + seconds * 1000).toISOString();
const linked = (source, hour) => ({ source, createdAt: at(hour) });
const closed = (closer, hour, seconds = 0) => ({ closer, createdAt: moment(hour, seconds) });
const commit = (oid, hour) => ({ oid, committedDate: at(hour), repository: { nameWithOwner: "o/r" } });
const nine = (nodes, over = {}) => issue(9, [], { timelineItems: { nodes }, ...over });
const reopened = { state: "OPEN", stateReason: null };

/** What the first run lists, and that a second one, with the first one's list made at 14:00, lists nothing. */
function listsOnce(name, more, expected) {
  const all = { inside: { v2: ["abc", "c11", "c12", "c15"] }, ...more };
  assert.deepEqual(repo(all).wrote.flatMap((w) => w.fixes), expected, name);
  assert.deepEqual(repo({ ...all, lists: [...(all.lists ?? []), list(60, expected.join("\n"), { createdAt: at(14) })] }).wrote, [], `${name}, again`);
}

test("what GitHub records as closing an issue again is listed once, whether or not it names the issue", () => {
  const lists = [list(50, "- #9 in v1")], first = [linked(pr(11), 8), closed(pr(11), 9)];
  // GitHub often records the closure a second or two after the issue's own closing time.
  for (const late of [0, 1, 2]) listsOnce(`${late} s late`, { lists, issues: [nine([...first, closed(commit("abc", 11), 12, late)], { closedAt: at(12) })] }, ["- commit/abc for #9 in v2"]);
  listsOnce("a pull request", { lists, issues: [nine([...first, closed(pr(12, { mergedAt: at(11) }), 12, 1)], { closedAt: at(12) })] }, ["- #12 for #9 in v2"]);
  listsOnce("reopened, then closed by hand", { lists, issues: [nine([...first, closed(commit("abc", 11), 11)], { closedAt: at(13) })] }, ["- commit/abc for #9 in v2"]);
  listsOnce("reopened and still open", { lists, open: [nine([...first, closed(commit("abc", 11), 11)], reopened)] }, ["- commit/abc for #9 in v2"]);
  listsOnce("written before the list, pushed after it", { lists, issues: [nine([...first, closed(commit("abc", 9), 12)], { closedAt: at(12) })] }, ["- commit/abc for #9 in v2"]);
  const second = pr(12, { mergedAt: at(11) });
  listsOnce("a merge commit and its pull request", { lists, merged: [second], issues: [nine([...first, linked(second, 11), closed(commit("c12", 11), 11, 1)], { closedAt: at(11) })] }, ["- #12 for #9 in v2"]);
  const unmerged = part(12, { mergedAt: null, mergeCommit: null });
  listsOnce("a pull request that isn't merged", { lists, issues: [nine([...first, linked(unmerged, 11)], { closedAt: at(12) })] }, []);
  listsOnce("only linked", { lists, issues: [nine([...first, linked(second, 11)], { closedAt: at(12) })] }, []);
  listsOnce("merged before it was closed by hand", { lists, issues: [nine([...first, closed(null, 12)], { closedAt: at(12) })] }, []);
});

test("once part of a fix was listed alone, the rest is still listed when its issue closes by hand", () => {
  const lists = [list(50, "- pull request #11 in v2")], old = linked(part(11), 8);
  const closing = (...nodes) => ({ lists, issues: [nine([old, ...nodes], { closedAt: at(13) })] });
  listsOnce("nothing else", closing(), []);
  listsOnce("one that names it", closing(linked(part(12, { mergedAt: at(11) }), 11)), ["- #12 for #9 in v2"]);
  listsOnce("one that's only linked", closing(linked(pr(12, { mergedAt: at(11) }), 11)), ["- #12 for #9 in v2"]);
  listsOnce("a commit that closed it earlier", closing(closed(commit("abc", 11), 11)), ["- commit/abc for #9 in v2"]);
  // GitHub may record only the merge commit of the one listed alone, however old it is by now.
  for (const more of [{ merged: [pr(11)] }, { oldPulls: [pr(11)] }]) listsOnce("its merge commit", { ...more, lists, issues: [nine([closed(commit("c11", 8), 9)])] }, []);
});

test("an untried fix is passed over only for an issue's list that could have included it", () => {
  const lists = [list(50, "- #9 in v1")], untried = (number, hour) => pr(number, { body: UNTRIED, mergedAt: at(hour) });
  listsOnce("linked after the list", { lists, merged: [untried(15, 8)], issues: [nine([linked(untried(15, 8), 12)], { closedAt: at(9) })] }, ["- pull request #15 in v2"]);
  listsOnce("merged before the issue was opened", { lists, merged: [untried(15, 5)], issues: [nine([linked(untried(15, 5), 7)])] }, ["- pull request #15 in v2"]);
  listsOnce("only linked, merged after the list", { lists, merged: [untried(12, 11)], issues: [nine([linked(untried(12, 11), 11)], { closedAt: at(12) })] }, ["- pull request #12 in v2"]);
  listsOnce("in the list", { lists, merged: [untried(11, 8)], issues: [nine([linked(untried(11, 8), 8)])] }, []);
});

test("a pull request listed for its issue is never listed alone after that", () => {
  const fix = pr(12, { body: UNTRIED, mergedAt: at(11) });
  for (const line of ["- #12 for #9 in v2", "- commit/c12 for #9 in v2"]) {
    const more = { merged: [fix], lists: [list(50, line, { createdAt: at(12) })] };
    listsOnce("too old to be read", more, []);
    listsOnce("reopened", { ...more, open: [nine([closed(fix, 11)], reopened)] }, []);
  }
});

test("a fix listed by its number stays listed once it's old and only its merge commit is linked", () => {
  const fix = pr(12, { mergedAt: "2026-12-10T00:00:00Z", body: UNTRIED });
  for (const line of ["- #12 for #9 in v2", "- commit/c12 for #9 in v2", "- pull request #12 in v2"]) for (const nodes of [[closed(commit("c12", 1), 7)], [closed(fix, 7)], [linked(fix, 7), closed(commit("c12", 1), 7)]]) {
    const more = { pullsFrom: "2026-12-01T00:00Z", merged: [fix], oldPulls: [fix], lists: [list(49, "- #9 in v1", { createdAt: "2026-12-08T00:00:00Z" }), list(50, line)] };
    const old = { createdAt: "2026-12-07T00:00:00Z" };
    listsOnce(`${line}, closed`, { ...more, issues: [nine(nodes, { ...old, closedAt: at(13) })] }, []);
    listsOnce(`${line}, open`, { ...more, open: [nine(nodes, { ...old, ...reopened })] }, []);
  }
});

test("what merges while a run reads the issues isn't taken for part of the list it opens", () => {
  const during = (body) => pr(12, { body, mergedAt: moment(9, 3480) });
  const read = (hour, seconds) => [list(50, `- #9 in v1\n\n<!-- issues read ${moment(hour, seconds)} -->`)];
  const more = (body, lists) => ({ merged: [during(body)], lists, issues: [nine([linked(pr(11), 8), linked(during(body), 9)])] });
  listsOnce("only linked", more(UNTRIED, read(9, 3400)), ["- pull request #12 in v2"]);
  listsOnce("names the issue", more(`Fixes #9. ${UNTRIED}`, read(9, 3400)), ["- pull request #12 in v2"]);
  listsOnce("names the issue, reopened since", { ...more("Fixes #9.", read(9, 3400)), issues: [], open: [nine([linked(during("Fixes #9."), 9)], reopened)] }, ["- #12 for #9 in v2"]);
  assert.ok(repo({ issues: [issue(1, [pr(11)])], inside: { v2: ["c11"] } }).texts[0].endsWith(`<!-- issues read ${at(14)} -->`));
  listsOnce("merged before the issues were read", more(UNTRIED, read(9, 3500)), []);
});

test("another repository's change that GitHub records as closing an issue again is listed once", () => {
  const kit = { nameWithOwner: "o/kit" }, lists = [list(50, "- #9 in v1")];
  const swift = (v) => ({ "v2:project.yml": `url: https://github.com/o/kit\n    exactVersion: ${v}\n` });
  for (const [change, ref] of [[{ ...commit("k1", 11), repository: kit }, "o/kit/commit/k1"], [pr(71, { mergedAt: at(11), repository: kit, mergeCommit: { oid: "k1" } }), "o/kit#71"]]) {
    const more = { lists, issues: [nine([linked(pr(11), 8), closed(change, 12)], { closedAt: at(12) })], pins: swift("1.2.0") };
    listsOnce(ref, { ...more, inside: { "1.2.0": ["k1"], "v1.2.0": ["k1"] } }, [`- ${ref} for #9 in v2`]);
    listsOnce(`${ref}, not in what's out`, { ...more, inside: {} }, []);
    assert.match(repo({ ...more, pins: {} }).logged.join("\n"), new RegExp(`Fixed in another repository.*${ref} for #9`));
    const alone = { ...more, lists: [list(50, "- pull request #11 in v1")] };
    listsOnce(`${ref}, after #11 alone`, { ...alone, inside: { "1.2.0": ["k1"], "v1.2.0": ["k1"] } }, [`- ${ref} for #9 in v2`]);
    listsOnce(`${ref}, after #11 alone, not in what's out`, { ...alone, inside: {} }, []);
    assert.match(repo({ ...alone, pins: {} }).logged.join("\n"), new RegExp(`Fixed in another repository.*${ref} for #9`));
    // The fix made here doesn't wait for a version of the kit that may never come.
    listsOnce(`${ref}, on an issue never listed`, { ...more, lists: [], inside: { v2: ["c11"] }, issues: [nine([linked(pr(11), 8), closed(change, 12)], { closedAt: at(12) })] }, ["- #9 in v2"]);
    listsOnce(`${ref}, only linked`, { ...more, inside: { "1.2.0": ["k1"], "v1.2.0": ["k1"] }, issues: [nine([linked(pr(11), 8), linked(change, 11)], { closedAt: at(12) })] }, []);
  }
});

test("a listed issue that's gone doesn't stop the run, but GitHub failing does", () => {
  const fix = pr(11, { body: UNTRIED });
  const more = { merged: [fix], lists: [list(50, "- #8 in v2\n- #9 in v2")], inside: { v2: ["c11"] } };
  listsOnce("one gone", more, ["- pull request #11 in v2"]);
  listsOnce("one gone, the other holds it", { ...more, history: [issue(9, [fix])] }, []);
  assert.throws(() => repo({ ...more, failBatch: true }), /502/);
});

test("the start of listing pull requests one by one never drops a fix an earlier list missed", () => {
  const more = { lists: [list(50, "- #9 in v1", { createdAt: at(7) })], pullsFrom: at(10) };
  listsOnce("merged before the start", { ...more, issues: [issue(9, [part(11)])] }, ["- #11 for #9 in v2"]);
  listsOnce("merged after it", { ...more, issues: [issue(9, [part(11, { mergedAt: at(11) })], { closedAt: at(12) })] }, ["- #11 for #9 in v2"]);
  listsOnce("on an open issue", { ...more, lists: [], open: [running([part(11)])] }, []);
  listsOnce("on one listed one by one", { ...more, lists: [list(50, "- #12 for #9 in v1")], issues: [issue(9, [part(11)], { closedAt: at(11) })] }, []);
});

test("what counts as naming an issue", () => {
  const says = (body, home = "o/r") => names(pr(1, { body, repository: { nameWithOwner: home } }), "o/r", 9);
  for (const body of ["Relates to #9.", "the kitchen in #9", "Fixes o/r#9", "Fixes https://github.com/o/r/issues/9"]) assert.ok(says(body), body);
  for (const body of ["#90", "other/repo#9", "[a run](https://github.com/o/r/issues/9#issuecomment-1)"]) assert.ok(!says(body), body);
  assert.ok(!says("#9", "o/kit"));
});

test("an open list gets today's wording and keeps its fixes, whoever has it", () => {
  const old = (text, over) => repo({ lists: [list(50, `${text}${FIXES}- #9 in v1`, over)] });
  for (const over of [{}, { assignees: { totalCount: 1 } }, { labels: { nodes: [{ name: "waiting" }] } }]) {
    const r = old("Try each one.", over);
    assert.deepEqual(r.wrote.map((w) => [w.what, w.on]), [["edit", "50"]]);
    assert.ok(r.asked.some((a) => a.endsWith(`--body ${BODY}${FIXES}- #9 in v1`)));
  }
  assert.deepEqual(old(BODY).wrote, []);
  assert.deepEqual(old("Try each one.", { state: "CLOSED" }).wrote, []);
});

test("a pull request past the first 1,000 of GitHub's search is still listed", () => {
  const busy = (count) => [...Array.from({ length: count }, (_, i) => pr(1000 + i, { mergedAt: moment(1, i * 20) })), pr(11, { body: UNTRIED, mergedAt: at(9) })];
  const searches = (got) => got.asked.filter((a) => a.includes("search(")).length;
  const few = repo({ merged: busy(999), inside: { v2: ["c11"] } }), many = repo({ merged: busy(1000), inside: { v2: ["c11"] } });
  for (const got of [few, many]) assert.deepEqual(got.wrote.flatMap((w) => w.fixes), ["- pull request #11 in v2"]);
  assert.equal(searches(few), 10);
  assert.equal(searches(many), 12);
});

test("CLI help and unknown arguments stop before running; supported invocations keep their behavior", () => {
  const calls = [], output = [], errors = [];
  const options = { run: (values) => calls.push(values), log: (line) => output.push(line), error: (line) => errors.push(line), env: { GITHUB_REPOSITORY: "o/r", SHIPS: "tags:v", FROM: "2026-12-25" } };

  assert.equal(main(["--help"], options), 0);
  assert.equal(output[0], "Usage: node tools/see-it-working/see-it-working.mjs [--dry-run] [--help]");
  assert.equal(main(["--dry-rnu"], options), 2);
  assert.match(errors[0], /--dry-rnu/);
  assert.deepEqual(calls, []);

  assert.equal(main(["--dry-run"], options), 0);
  assert.equal(main([], options), 0);
  assert.deepEqual(calls, [
    { repo: "o/r", ships: "tags:v", from: "2026-12-25", dryRun: true },
    { repo: "o/r", ships: "tags:v", from: "2026-12-25", dryRun: false },
  ]);
});

test("the command runs from a path containing URL special characters", () => {
  const dir = mkdtempSync(join(tmpdir(), "see-it-working-#"));
  try {
    const script = join(dir, "see-it-working.mjs");
    copyFileSync(new URL("./see-it-working.mjs", import.meta.url), script);
    const cli = (...args) => spawnSync(process.execPath, [script, ...args], {
      encoding: "utf8", env: { ...process.env, GITHUB_REPOSITORY: "o/r", FROM: "not-a-time" },
    });

    const help = cli("--help");
    assert.equal(help.status, 0);
    assert.match(help.stdout, /Usage:/);
    const unknown = cli("--dry-rnu");
    assert.equal(unknown.status, 2);
    assert.match(unknown.stderr, /--dry-rnu/);
    for (const args of [[], ["--dry-run"]]) {
      const run = cli(...args);
      assert.notEqual(run.status, 0);
      assert.match(run.stderr, /not-a-time/);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the command runs through a symbolic link", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "see-it-working-"));
  try {
    const script = join(dir, "see-it-working.mjs"), link = join(dir, "link.mjs");
    copyFileSync(new URL("./see-it-working.mjs", import.meta.url), script);
    try {
      symlinkSync(script, link, "file");
    } catch (error) {
      if (["EPERM", "EACCES", "ENOTSUP"].includes(error.code)) return t.skip("symbolic links are unavailable");
      throw error;
    }
    const help = spawnSync(process.execPath, [link, "--help"], { encoding: "utf8" });
    assert.equal(help.status, 0);
    assert.match(help.stdout, /Usage:/);
    const unknown = spawnSync(process.execPath, [link, "--dry-rnu"], { encoding: "utf8" });
    assert.equal(unknown.status, 2);
    assert.match(unknown.stderr, /--dry-rnu/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
