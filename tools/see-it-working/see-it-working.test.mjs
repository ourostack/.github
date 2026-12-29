import { test } from "node:test";
import assert from "node:assert/strict";
import { ALONE, BODY, FIXES, PULLS, names, pin, run } from "./see-it-working.mjs";

const at = (hour) => new Date(Date.UTC(2026, 11, 25, hour)).toISOString();
const release = (tag_name, hour, over = {}) => ({ tag_name, created_at: at(hour), published_at: at(hour), draft: false, ...over });
const pr = (number, over = {}) => ({ number, title: "", body: "", mergedAt: at(8), repository: { nameWithOwner: "o/r" }, mergeCommit: { oid: `c${number}` }, ...over });
const issue = (number, prs, over = {}) => ({ number, stateReason: "COMPLETED", createdAt: at(6), closedAt: at(9), labels: { nodes: [] },
  timelineItems: { nodes: prs.map((p, i) => (i % 2 ? { closer: p } : { source: p })) }, ...over });
const list = (number, body, over = {}) => ({ number, state: "OPEN", createdAt: at(10), body, assignees: { totalCount: 0 }, labels: { nodes: [] }, comments: { nodes: [] }, ...over });

/** A made-up repository. `inside` says which commits each release holds; `files` which files each pull request changed; `out` what else went out, by how. */
function repo({ releases = [release("v2", 12), release("v1", 8)], issues = [], lists = [], history = [], inside = {}, files = {}, ships, from, out = {}, open = [], merged = [], pins = {}, pullsFrom = at(0), tagNames = [], sourceIssues = [], dryRun = false, failTags = false, failSource = false }) {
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
    if (all.includes("search(")) return merged.map((p) => JSON.stringify(p)).join("\n");
    if (all.includes("/releases?")) return args.includes("--paginate") ? releases.filter((r) => !r.draft).map((r) => r.tag_name).join("\n") :
      JSON.stringify(releases.slice((Number(all.match(/page=(\d+)$/)[1]) - 1) * 100).slice(0, 100));
    const way = Object.keys(out).find((k) => all.includes({ tags: "refs(", deployments: "deployments(", branch: "/commits/release ", runs: "/actions/workflows/deploy.yml/runs?" }[k]));
    if (way) return out[way].map((r) => JSON.stringify(r)).join("\n");
    const changed = all.match(/(?:pulls|commits)\/(\w+)/);
    if (changed) return (files[changed[1]] ?? []).join("\n");
    if (all.includes("/compare/")) {
      const [, tag, oid] = all.match(/compare\/(.+)\.\.\.(\w+)/);
      return (inside[tag] ?? []).includes(oid) ? "0\n" : "3\n";
    }
    if (all.includes("object(")) return JSON.stringify(Object.fromEntries(args.flatMap((a) => a.match(/^f\d=.*/) ?? []).map((a) => [a.slice(0, 2), { text: pins[a.slice(3)] }])));
    if (all.includes(":issue(number:")) return [...all.matchAll(/i\d+:issue\(number:(\d+)\)/g)].map((m) => [...history, ...issues, ...open].find((i) => i.number === Number(m[1]))).filter(Boolean).map((i) => JSON.stringify(page(i, "timelineItems"))).join("\n");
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
  run({ repo: "o/r", ships, from, pullsFrom, dryRun, call, log: (l) => logged.push(l) });
  const text = (w) => w[w.indexOf("--body") + 1];
  return { asked, logged, wrote: wrote.filter((w) => w[0] === "issue").map((w) => ({ what: w[1], on: w[2], explained: text(w).includes(PULLS), fixes: text(w).match(/^- (?:pull request #\d+|commit\/\w+ for #\d+|\S*#\d+(?: for #\d+)?) in .*/gm) })) };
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
  assert.equal(repo({ lists }).asked.filter((a) => a.includes(":issue(number:")).length, 0);
  const r = repo({ lists, merged: [pr(111, { body: "Nobody has tried it on a real phone." })], inside: { v2: ["c111"] } });
  assert.equal(r.asked.filter((a) => a.includes(":issue(number:")).length, 3);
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

test("a recorded second closure counts even without a mention, but a mere link or hand closure does not", () => {
  const commit = { oid: "abc", committedDate: at(11), repository: { nameWithOwner: "o/r" } };
  const fix = pr(12, { mergedAt: at(11) });
  const previous = list(50, "- #9 in v1");
  for (const [closer, ref] of [[commit, "commit/abc"], [fix, "#12"]]) {
    const more = { issues: [issue(9, [], { closedAt: at(12), timelineItems: { nodes: [{ closer, createdAt: at(12) }] } })], lists: [previous], inside: { v2: [closer.oid ?? closer.mergeCommit.oid] } };
    assert.deepEqual(repo(more).wrote[0].fixes, [`- ${ref} for #9 in v2`]);
    assert.deepEqual(repo({ ...more, lists: [previous, list(51, `- ${ref} for #9 in v2`, { createdAt: at(13) })] }).wrote, []);
  }
  assert.deepEqual(repo({ issues: [issue(9, [fix], { closedAt: at(12) })], lists: [previous], inside: { v2: ["c12"] } }).wrote, []);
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
