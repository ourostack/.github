import assert from "node:assert/strict";
import { test } from "node:test";
import { GOES_LIVE, goLiveQuery, readAllGoLive, readGoLive, renderGoLive } from "./go-live.mjs";

const at = (time) => `2026-12-31T${time}:00Z`;
const NOW = at("12:00");
const HOW = { repo: "ourostack/x", what: "server", environment: "production", paths: ["api/"] };
const pull = (number, { opened, ready, merged, path = "api/a.ts", ...more }) => ({ number, title: `Change ${number}`, url: `https://github.com/ourostack/x/pull/${number}`, createdAt: at(opened), mergedAt: merged && at(merged), mergeCommit: merged ? { oid: `c${number}` } : null, files: { nodes: [{ path: "README.md" }, { path }] }, timelineItems: { nodes: ready ? [{ createdAt: at(ready) }] : [] }, ...more });
const deploy = (number, live) => ({ createdAt: at("09:00"), commitOid: `c${number}`, environment: "production", statuses: { nodes: [{ state: "IN_PROGRESS", createdAt: at("09:00") }, ...(live ? [{ state: "SUCCESS", createdAt: at(live) }, { state: "INACTIVE", createdAt: at("11:59") }] : [])] } });
// main's commits are c5, c4, ... c1, newest first.
const repository = (merged, deployments, open = []) => ({ merged: { nodes: merged }, open: { nodes: open }, deployments: { nodes: deployments }, defaultBranchRef: { target: { oid: "c5", history: { nodes: [5, 4, 3, 2, 1].map((n) => ({ oid: `c${n}`, parents: { nodes: [{ oid: `c${n - 1}` }] } })) } } } });

test("the time runs from ready to live, and the merge splits it", () => {
  const { changes } = readGoLive(HOW, repository([pull(2, { opened: "09:00", ready: "10:00", merged: "10:04" })], [deploy(2, "10:07")]), NOW);
  assert.deepEqual(changes.map(({ number, toMerge, toLive, total, live }) => ({ number, toMerge, toLive, total, live })), [{ number: 2, toMerge: 4, toLive: 3, total: 7, live: true }]);
});

test("a later deploy takes an earlier change with it, and one that isn't live yet counts at its age", () => {
  const { changes } = readGoLive(HOW, repository([pull(3, { opened: "10:00", merged: "10:05" }), pull(5, { opened: "11:00", merged: "11:10" }), pull(2, { opened: "09:00", merged: "09:05" })], [deploy(5, null), deploy(4, "10:20"), deploy(2, "09:08")]), NOW);
  assert.deepEqual(changes.map((c) => [c.number, c.total, c.live]), [[5, 60, false], [3, 20, true], [2, 8, true]]);
});

test("only changes the deploy ships count, and none from before GitHub kept deployments", () => {
  const repo = repository([pull(4, { opened: "10:00", merged: "10:05", path: "App/a.swift" }), pull(1, { opened: "08:00", merged: "08:05" })], [deploy(4, "10:08"), deploy(2, "09:08")]);
  assert.deepEqual(readGoLive(HOW, repo, NOW).changes, []);
  assert.deepEqual(readGoLive(HOW, repository([pull(1, { opened: "08:00", merged: "08:05" })], []), NOW).changes, []);
});

test("Poopalz's web app isn't timed by the deploy of its server and sites, which leaves it out", () => {
  const poopalz = GOES_LIVE.find((one) => one.repo === "ourostack/poopalz");
  const counts = (...paths) => readGoLive(poopalz, repository([{ ...pull(2, { opened: "10:00", merged: "10:04" }), files: { nodes: paths.map((path) => ({ path })) } }], [deploy(2, "10:07")]), NOW).changes.length;
  assert.equal(counts("sites/app/src/main.tsx", "sites/README.md"), 0);
  for (const path of ["sites/com/a.astro", "sites/tsconfig.json", "sites/new/a.ts", "api/a.ts"]) assert.equal(counts(path), 1, path);
  assert.equal(counts("sites/app/src/main.tsx", "sites/com/a.astro"), 1);
});

test("an open change past the limit is named, unless it's a draft or still young", () => {
  const open = [pull(7, { opened: "10:00" }), pull(8, { opened: "10:00", isDraft: true }), pull(9, { opened: "11:55" }), pull(10, { opened: "10:00", path: "App/a.swift" })];
  const read = readGoLive(HOW, repository([], [deploy(2, "09:08")], open), NOW);
  assert.deepEqual(read.open.map((p) => [p.number, p.total]), [[7, 120]]);
  assert.match(renderGoLive([{ ...HOW, ...read }]).join("\n"), /nothing has gone live since this clock started\. Still open past 10 minutes: \[#7\]\(\S+\) \(2\.0 h\)\./);
});

test("the clock says how many made it, and which step took the time", () => {
  const read = readGoLive(HOW, repository([pull(2, { opened: "09:00", merged: "09:04", title: "A | b" }), pull(3, { opened: "09:00", merged: "11:00" })], [deploy(3, "11:02"), deploy(2, "09:07")]), NOW);
  const text = renderGoLive([{ ...HOW, ...read }]).join("\n");
  assert.match(text, /\*\*ourostack\/x, server:\*\* 1 of the last 2 within 10 minutes\. Of the 2 live, half within 7 min\./);
  assert.match(text, /\| 🟢 7 min \| \[#2\]\(\S+\) A {3}b \| 4 min \| 3 min \|/);
  assert.match(text, /\| 🔴 2\.0 h \| \[#3\]\(\S+\) Change 3 \| 2\.0 h \| 2 min \|/);
});

test("a repository that can't be read says so, and the others are still read", async () => {
  const run = async (query) => { if (query.includes('"broken"')) throw new Error("502"); return { repository: repository([], []) }; };
  const read = await readAllGoLive(run, NOW, [{ ...HOW, repo: "ourostack/broken" }, HOW]);
  assert.deepEqual(read.map((r) => r.error ?? false), [true, false]);
  assert.match(renderGoLive(read).join("\n"), /A repository couldn't be read this time/);
});

test("where releases are published, a change is live once one with it is out", () => {
  const how = { repo: "ourostack/x", what: "releases", releases: "v2-", paths: ["engine/"] };
  // Oldest first would read releases from months ago.
  assert.ok(goLiveQuery(how).includes("releases(first:100,orderBy:{field:CREATED_AT,direction:DESC}){nodes{tagName isDraft publishedAt tagCommit{oid}}}"));
  assert.doesNotMatch(goLiveQuery(how), /deployments/);
  const release = (number, tagName, published, more = {}) => ({ tagName, isDraft: false, publishedAt: published && at(published), tagCommit: { oid: `c${number}` }, ...more });
  const repo = repository([pull(2, { opened: "10:00", merged: "10:05", path: "engine/a.rs" }), pull(4, { opened: "11:00", merged: "11:05", path: "engine/b.rs" }), pull(3, { opened: "10:00", merged: "10:06", path: "docs/a.md" })], []);
  // Another program's release, a draft and one whose tag is gone say nothing about these.
  repo.releases = { nodes: [release(5, "v0.1.0", "11:10"), release(5, "v2-9", null, { isDraft: true }), release(5, "v2-8", "11:12", { tagCommit: null }), release(1, "v2-6", "09:00"), release(3, "v2-7", "10:30")] };
  assert.deepEqual(readGoLive(how, repo, NOW).changes.map((c) => [c.number, c.toMerge, c.toLive, c.live]), [[4, 5, 55, false], [2, 5, 25, true]]);
});

test("an unfinished change isn't a green row or part of the median, and a private repository is not named", async () => {
  const read = readGoLive(HOW, repository([pull(2, { opened: "11:58", merged: "11:59" })], [deploy(2, null)]), NOW);
  const text = renderGoLive([{ ...HOW, ...read }]).join("\n");
  assert.match(text, /None is live yet\. 1 not live yet/);
  assert.match(text, /⏳ 2 min so far/);
  assert.doesNotMatch(text, /🟢|half within/);
  const hidden = await readAllGoLive(async () => ({ repository: { isPrivate: true } }), NOW, [HOW]);
  const line = renderGoLive(hidden).join("\n");
  assert.match(line, /is private/);
  assert.doesNotMatch(line, /ourostack\/x/);
});

test("a change past the first hundred files counts, rather than being missed", () => {
  const p = pull(2, { opened: "10:00", merged: "10:04", path: "App/a.swift" });
  p.files.totalCount = 120;
  assert.equal(readGoLive(HOW, repository([p], [deploy(2, "10:07")]), NOW).changes.length, 1);
});

test("it asks for the newest deployments, or a change drops off as soon as another goes live", () => {
  assert.match(goLiveQuery(HOW), /deployments\([^)]*direction:DESC/);
});
