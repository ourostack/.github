import { test } from "node:test";
import assert from "node:assert/strict";
import { BODY, run } from "./see-it-working.mjs";

const at = (hour) => new Date(Date.UTC(2026, 11, 25, hour)).toISOString();
const release = (tag_name, hour, over = {}) => ({ tag_name, created_at: at(hour), published_at: at(hour), draft: false, ...over });
const pr = (number, over = {}) => ({ number, mergedAt: at(8), repository: { nameWithOwner: "o/r" }, mergeCommit: { oid: `c${number}` }, ...over });
const issue = (number, prs, over = {}) => ({ number, stateReason: "COMPLETED", createdAt: at(6), closedAt: at(9), labels: { nodes: [] },
  timelineItems: { nodes: prs.map((p, i) => (i % 2 ? { closer: p } : { source: p })) }, ...over });
const list = (number, body, over = {}) => ({ number, state: "OPEN", createdAt: at(10), body, assignees: { totalCount: 0 }, labels: { nodes: [] }, comments: { nodes: [] }, ...over });

/** A made-up repository. `inside` says which commits each release holds; `files` which files each pull request changed; `out` what else went out, by how. */
function repo({ releases = [release("v2", 12), release("v1", 8)], issues = [], lists = [], inside = {}, files = {}, ships, from, out = {} }) {
  const wrote = [], logged = [], asked = [];
  const call = (args) => {
    const all = args.join(" ");
    asked.push(all);
    if (args[0] !== "api") return wrote.push(args), "";
    if (all.includes("/releases?")) return JSON.stringify(releases.slice((Number(all.match(/page=(\d+)$/)[1]) - 1) * 100).slice(0, 100));
    const way = Object.keys(out).find((k) => all.includes({ tags: "refs(", deployments: "deployments(", branch: "/commits/release ", runs: "/actions/workflows/deploy.yml/runs?" }[k]));
    if (way) return out[way].map((r) => JSON.stringify(r)).join("\n");
    const changed = all.match(/(?:pulls|commits)\/(\w+)/);
    if (changed) return (files[changed[1]] ?? []).join("\n");
    if (all.includes("/compare/")) {
      const [, tag, oid] = all.match(/compare\/(.+)\.\.\.(\w+)/);
      return (inside[tag] ?? []).includes(oid) ? "0\n" : "3\n";
    }
    return (all.includes("states:CLOSED") ? issues : lists).map((i) => JSON.stringify(i)).join("\n");
  };
  run({ repo: "o/r", ships, from, call, log: (l) => logged.push(l) });
  const text = (w) => w[w.indexOf("--body") + 1];
  return { asked, logged, wrote: wrote.filter((w) => w[0] === "issue").map((w) => ({ what: w[1], on: w[2], fixes: text(w).match(/^- #.*/gm) })) };
}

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
  assert.deepEqual(repo({ ...more, lists: [list(50, "- #9 in v1")] }).wrote, [{ what: "comment", on: "50", fixes: ["- #1 in v2"] }]);
  for (const over of [{ assignees: { totalCount: 1 } }, { labels: { nodes: [{ name: "waiting" }] } }, { state: "CLOSED" }])
    assert.equal(repo({ ...more, lists: [list(50, "- #9 in v1", over)] }).wrote[0].what, "create");
});

test("a second run lists nothing twice, and a fix that was reopened and fixed again is listed again", () => {
  const more = { issues: [issue(1, [pr(11)])], inside: { v2: ["c11"] } };
  assert.deepEqual(repo({ ...more, lists: [list(50, "- #1 in v2", { state: "CLOSED" })] }).wrote, []);
  assert.deepEqual(repo({ ...more, lists: [list(50, "- #9 in v1", { comments: { nodes: [{ createdAt: at(10), body: "More fixes are released:\n\n- #1 in v2" }] } })] }).wrote, []);
  const tried = { comments: { nodes: [{ createdAt: at(10), body: "- #1 in v1 still goes wrong, reopened" }] } };
  assert.equal(repo({ ...more, lists: [list(50, "- #1 in v1", { createdAt: at(7), ...tried })] }).wrote.length, 1);
  assert.equal(repo({ ...more, lists: [list(50, "- #1 in v1", { createdAt: at(7) })] }).wrote.length, 1);
  for (const other of ["- #12 in v2", "This looks the same as #1."]) assert.equal(repo({ ...more, lists: [list(50, other)] }).wrote.length, 1);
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
    assert.deepEqual(repo({ releases: [], issues, ships, out, inside: { "v0.9": ["c11"] } }).wrote, [{ what: "create", on: "-R", fixes: [`- #1 in ${name}`] }]);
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
