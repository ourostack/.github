import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { bodyFor, decide, evaluate, expand, gh, material, parseArgs, problems, releasesAfter, skipper, syncIssue } from "./stale.mjs";

const skip = skipper(["^Update to Ouro UI", "^Release "]);
const commit = (sha, date, message) => ({ sha, html_url: `https://x/${sha}`, commit: { message, committer: { date } } });
const tells = JSON.parse(readFileSync(new URL("../tells.json", import.meta.url), "utf8"));
const registry = JSON.parse(readFileSync(new URL("../surfaces.json", import.meta.url), "utf8")).surfaces;

test("material keeps commits after the text, drops skipped subjects, the text's own commit and repeats", () => {
  const list = [
    commit("a", "2026-12-03T00:00:00Z", "Update to Ouro UI v1.3.9 (#1)"),
    commit("b", "2026-12-02T00:00:00Z", "feat: voice calls (#2)\n\nbody"),
    commit("b", "2026-12-02T00:00:00Z", "feat: voice calls (#2)"),
    commit("c", "2026-12-01T00:00:00Z", "Fix a typo (#3)"),
    commit("d", "2026-11-20T00:00:00Z", "Older (#4)")
  ];
  const got = material(list, { since: "2026-11-25T00:00:00Z", exceptSha: "c", skip });
  assert.deepEqual(got.map((c) => [c.title, c.headline]), [["feat: voice calls (#2)", true]]);
});

test("releasesAfter ignores drafts and releases before the text", () => {
  const got = releasesAfter([{ tag_name: "v2", published_at: "2026-12-02T00:00:00Z", html_url: "u2" }, { tag_name: "v3", draft: true, published_at: "2026-12-03T00:00:00Z" }, { tag_name: "v1", published_at: "2026-11-01T00:00:00Z" }], "2026-11-25T00:00:00Z");
  assert.deepEqual(got.map((r) => r.title), ["v2"]);
});

const fakeApi = (routes) => async (path) => {
  const hit = Object.entries(routes).find(([k]) => path.includes(k));
  if (!hit) throw new Error(`no route for ${path}`);
  return hit[1];
};
const tell = (threshold) => ({ id: "t", url: "u", text: { repo: "o/site", paths: ["page.astro"] }, sources: [{ repo: "o/prod", paths: ["src/"], threshold }] });
const textCommits = [commit("t1", "2026-11-25T00:00:00Z", "Release 1"), commit("t2", "2026-11-24T00:00:00Z", "Page copy")];
const prodCommits = [commit("p2", "2026-12-02T00:00:00Z", "Add a thing (#2)"), commit("p1", "2026-12-01T00:00:00Z", "Another (#1)")];

test("a surface is stale at its threshold, measured from its last non-skipped text commit", async () => {
  const api = fakeApi({ "/o/site/commits": textCommits, "/o/prod/commits": prodCommits });
  const stale = await evaluate(tell(2), { api, skip });
  assert.equal(stale.status, "stale");
  assert.equal(stale.text.title, "Page copy");
  assert.equal(stale.sources[0].count, 2);
  assert.equal((await evaluate(tell(3), { api, skip })).status, "current");
});

test("one feat: commit makes a surface stale below its threshold", async () => {
  const api = fakeApi({ "/o/site/commits": textCommits, "/o/prod/commits": [commit("p3", "2026-12-03T00:00:00Z", "feat(x): a new door")] });
  assert.equal((await evaluate(tell(50), { api, skip })).status, "stale");
});

test("a surface whose text has no commit cannot be checked", async () => {
  const api = fakeApi({ "/o/site/commits": [], "/o/prod/commits": [] });
  assert.equal((await evaluate(tell(1), { api, skip })).status, "unchecked");
});

test("tells.json agrees with surfaces.json and every default readme gets an entry", () => {
  assert.deepEqual(problems(tells, registry), []);
  const all = expand(tells, registry);
  assert.ok(all.some((t) => t.id === "readme:flow-review"));
  assert.ok(!all.some((t) => t.id === "readme:cmux"));
  assert.equal(new Set(all.map((t) => t.id)).size, all.length);
});

test("problems names an unregistered surface and a source with no threshold", () => {
  const bad = { tells: [{ id: "page:nope", text: { repo: "o/r", paths: ["a"] }, sources: [{ repo: "o/s", paths: ["b"] }] }] };
  const got = problems(bad, registry);
  assert.equal(got.length, 2);
});

test("the one issue opens, rewrites only when the list changes, and closes when clear", () => {
  const r = { id: "readme:x", url: "u", text: { date: "2026-11-01T00:00:00Z", url: "t", title: "Text" }, sources: [{ repo: "o/p", what: "src/", count: 3, releases: false, samples: [{ title: "Add (#1)", url: "c", date: "2026-12-01T00:00:00Z" }] }] };
  const open = decide({ stale: [r], issue: null });
  assert.equal(open.action, "open");
  assert.equal(decide({ stale: [r], issue: { body: bodyFor([r]) } }).action, "none");
  assert.equal(decide({ stale: [r], issue: { body: "old" } }).action, "update");
  assert.equal(decide({ stale: [], issue: { body: "old" } }).action, "close");
  assert.equal(decide({ stale: [], issue: null }).action, "none");
  assert.match(open.body, /readme:x.*3 changes in o\/p src\//);
});

test("closed as not planned stays quiet for the same surfaces; closed as completed, or a changed list, opens a new issue", () => {
  const r = { id: "readme:x", url: "u", text: { date: "2026-11-01T00:00:00Z", url: "t", title: "Text" }, sources: [{ repo: "o/p", what: "src/", count: 3, releases: false, samples: [] }] };
  const closed = (reason, body) => ({ state: "closed", state_reason: reason, body });
  assert.equal(decide({ stale: [r], issue: closed("not_planned", bodyFor([r])) }).action, "none");
  assert.equal(decide({ stale: [r], issue: closed("completed", bodyFor([r])) }).action, "open");
  assert.equal(decide({ stale: [r], issue: closed("not_planned", bodyFor([{ ...r, id: "readme:y" }])) }).action, "open");
  assert.equal(decide({ stale: [r], issue: { state: "open", body: bodyFor([r]).replace(/\n/g, "\r\n") } }).action, "none");
});

test("syncIssue makes the calls each action needs, and none on a dry run", async () => {
  const r = { id: "readme:x", url: "u", text: { date: "2026-11-01T00:00:00Z", url: "t", title: "Text" }, sources: [{ repo: "o/p", what: "src/", count: 3, releases: false, samples: [] }] };
  const run = async (stale, found, dry) => {
    const calls = [];
    const api = async (path, o = {}) => {
      calls.push(`${o.method ?? "GET"} ${path.split("?")[0]}`);
      return path.includes("/issues?") ? found : { html_url: "h" };
    };
    await syncIssue({ stale, repo: "o/.github", api, dry, log: () => {} });
    return calls;
  };
  assert.deepEqual(await run([r], [], false), ["GET /repos/o/.github/issues", "POST /repos/o/.github/labels", "POST /repos/o/.github/issues"]);
  assert.deepEqual(await run([r], [{ number: 7, state: "open", body: "old" }], false), ["GET /repos/o/.github/issues", "PATCH /repos/o/.github/issues/7"]);
  assert.deepEqual(await run([], [{ number: 7, state: "open", body: "old" }], false), ["GET /repos/o/.github/issues", "POST /repos/o/.github/issues/7/comments", "PATCH /repos/o/.github/issues/7"]);
  assert.deepEqual(await run([r], [], true), ["GET /repos/o/.github/issues"]);
});

test("a prerelease is not a release for a surface", () => {
  assert.equal(releasesAfter([{ tag_name: "v2-beta", prerelease: true, published_at: "2026-12-02T00:00:00Z" }], "2026-11-25T00:00:00Z").length, 0);
});

test("gh does not retry on a successful response whose text looks like a GitHub outage", async () => {
  let calls = 0;
  const doFetch = async () => {
    calls++;
    return { ok: true, status: 200, text: async () => JSON.stringify([{ message: "Handle HTTP 502 from the relay" }]) };
  };
  assert.deepEqual(await gh("/x", { token: "t", doFetch, sleep: async () => {} }), [{ message: "Handle HTTP 502 from the relay" }]);
  assert.equal(calls, 1);
});

test("parseArgs", () => {
  assert.deepEqual(parseArgs(["--format", "json", "--only", "page:", "--issue", "--dry-run"]), { format: "json", only: "page:", issue: true, dry: true });
  assert.throws(() => parseArgs(["--nope"]));
  assert.throws(() => parseArgs(["--format", "xml"]));
});
