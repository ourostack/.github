import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { bodyFor, decide, evaluate, evaluatePolicy, expand, expandPolicy, gh, lineOf, policyProblems, material, parseArgs, problems, releasesAfter, skipper, syncIssue } from "./stale.mjs";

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

test("a surface re-read since its text changed is measured from the re-read, and a change waits a week", async () => {
  const read = { ...tell(2), reviewed: "2026-11-30" };
  const day = (d) => new Date(d).getTime();
  const api = fakeApi({ "/o/site/commits": textCommits, "/o/prod/commits": [...prodCommits, commit("p0", "2026-11-28T00:00:00Z", "feat: before the re-read"), commit("p3", "2026-11-30T18:00:00Z", "feat: later on the day of the re-read")] });
  assert.equal((await evaluate(read, { api, skip, now: day("2026-12-03") })).status, "current");
  const later = await evaluate(read, { api, skip, now: day("2026-12-07") });
  assert.equal(later.status, "stale");
  assert.equal(later.sources[0].count, 3);
  assert.match(lineOf(later), /last touched 2026-11-24 .*, last read 2026-11-30; since then 3 changes/);
});

test("a text edit after the re-read is what changes are counted from", async () => {
  const api = fakeApi({ "/o/site/commits": textCommits, "/o/prod/commits": prodCommits });
  const r = await evaluate({ ...tell(2), reviewed: "2026-11-20" }, { api, skip, now: new Date("2026-12-03").getTime() });
  assert.equal(r.status, "stale");
  assert.equal(r.reviewed, undefined);
});

test("a reviewed date that is impossible or in the future is refused, since it would hide its text", () => {
  const at = new Date("2026-12-03T12:00:00Z").getTime();
  const surface = (reviewed) => problems({ tells: [{ ...tell(1), reviewed }] }, [{ id: "t" }], at);
  assert.deepEqual(surface("2026-02-30"), ["t: reviewed is not a date"]);
  assert.deepEqual(surface("2027-12-03"), ["t: reviewed is in the future"]);
  assert.deepEqual(surface("2026-12-04"), []);
  assert.deepEqual(policyProblems({ items: [{ ...step, reviewed: "2027-12-03" }] }, () => step.find, at), [`${step.id}: reviewed is in the future`]);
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

test("the profile lists registered repositories for people by family", () => {
  const profile = readFileSync(new URL("../../profile/README.md", import.meta.url), "utf8");
  const omitted = {
    "ouro-current-fixture-android": "test fixture",
    "ouro-current-fixture-windows": "test fixture",
    "drain-claims-probe": "throwaway probe",
    "npm-advisories-probe": "throwaway probe",
    "credit-line-probe": "throwaway probe",
    "queue-probe": "throwaway probe",
    "visual-proof-probe": "throwaway probe",
    "adoption-evidence": "data repository",
    "spoonjoy-apple-builds": "build runner",
    "ouro-ui-nav-lab": "throwaway mockups",
  };
  const sections = {
    ouroboros: "**Ouroboros**", desk: "**Desk**", "ouro-ui": "**Ouro UI**",
    apps: "**Apps**", tools: "**Tools**", home: "**Home**", labs: "## Labs",
  };
  for (const { repo, family } of registry.filter((s) => s.kind === "github-about")) {
    const name = repo.split("/")[1];
    if (Object.hasOwn(omitted, name)) continue;
    const section = profile.split(sections[family])[1]?.split(family === "labs" ? "<br clear=" : "\n")[0];
    assert.ok(section?.includes(`https://github.com/${repo})`), `${repo} is missing from ${family}`);
  }
  assert.match(profile, /\[chime-in\]\(https:\/\/github\.com\/ourostack\/chime-in\) \(archived\)/);
});

test("the documented ouro-pr alias matches its installation command", () => {
  const script = readFileSync(new URL("../../tools/ouro-pr/ouro-pr.sh", import.meta.url), "utf8");
  const guide = readFileSync(new URL("../../agents/prs-merge-within-30-minutes.md", import.meta.url), "utf8");
  const command = script.match(/^#   (gh alias set --clobber ouro-pr .+)$/m)?.[1];
  assert.ok(command && guide.includes(command));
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

const policy = JSON.parse(readFileSync(new URL("../policy.json", import.meta.url), "utf8"));
const rootRead = (f) => { try { return readFileSync(new URL(`../../${f}`, import.meta.url), "utf8"); } catch { return null; } };
const step = { id: "doc.md#10", file: "doc.md", find: "10. **Never stuck", reviewed: "2026-11-27", everyDays: 45, truth: [{ repo: "o/prod", paths: [".github/workflows/"], threshold: 2 }] };
const now = new Date("2026-12-03T00:00:00Z").getTime();

test("policy.json points at real steps with review dates, and agents/ files get the default", () => {
  assert.deepEqual(policyProblems(policy, rootRead), []);
  const all = expandPolicy(policy, ["agents/eng-system.md", "agents/one-paid-seat.md"]);
  assert.equal(all.filter((i) => i.file === "agents/eng-system.md").length, policy.items.filter((i) => i.file === "agents/eng-system.md").length);
  assert.ok(all.some((i) => i.id === "agents/one-paid-seat.md" && !i.find));
});

test("policyProblems names a step whose text moved, a missing file and a missing review date", () => {
  const bad = policyProblems({ items: [{ ...step, reviewed: undefined }, { ...step, id: "b", find: "gone" }, { ...step, id: "c", file: "nope.md" }] }, (f) => (f === "doc.md" ? "10. **Never stuck" : null));
  assert.equal(bad.length, 3);
});

test("a step is stale when its source of truth changed after it was last read, even if its file was edited since", async () => {
  const api = fakeApi({ "/o/prod/commits": [commit("w1", "2026-12-02T00:00:00Z", "Drop the merge queue (#9)"), commit("w2", "2026-12-01T00:00:00Z", "Run checks after merge (#8)")], "/.github/commits": [commit("e", "2026-12-02T12:00:00Z", "Fix a typo")] });
  assert.equal((await evaluatePolicy(step, { api, skip, now })).status, "current", "changes wait a week after a re-read");
  const r = await evaluatePolicy(step, { api, skip, now: now + 2 * 86400000 });
  assert.equal(r.status, "stale");
  assert.equal(r.sources[0].count, 2);
  assert.match(lineOf(r), /2 changes in o\/prod .*since it was read.*last read 2026-11-27/);
});

test("a step is stale after everyDays unread, and current when read recently with quiet sources", async () => {
  const quiet = fakeApi({ "/o/prod/commits": [] });
  assert.deepEqual((await evaluatePolicy({ ...step, reviewed: "2026-10-01" }, { api: quiet, skip, now })).why, ["not read for over 45 days"]);
  assert.equal((await evaluatePolicy(step, { api: quiet, skip, now })).status, "current");
});

test("a file with no find is dated by its last edit, not by a marker", async () => {
  const api = fakeApi({ "/.github/commits": [commit("e", "2026-08-01T00:00:00Z", "Edit"), ] });
  const r = await evaluatePolicy({ id: "agents/x.md", file: "agents/x.md", everyDays: 90 }, { api, skip, now });
  assert.equal(r.status, "stale");
  assert.equal(r.reviewed.slice(0, 10), "2026-08-01");
});

test("the issue body lists surfaces and policy text apart", () => {
  const surface = { id: "page:x", url: "u", kind: undefined, text: { date: "2026-11-01T00:00:00Z", title: "t", url: "tu" }, sources: [{ repo: "o/p", what: "src/", count: 1, samples: [] }] };
  const pol = { id: "policy:doc.md#10", kind: "policy", url: "pu", reviewed: "2026-11-27T00:00:00Z", why: ["not read for over 45 days"], sources: [] };
  const body = bodyFor([surface, pol]);
  assert.match(body, /### Surfaces[\s\S]*page:x[\s\S]*### Policy text[\s\S]*policy:doc.md#10/);
});

test("a truth change on the review day itself came before the review, and a body does not change as days pass", async () => {
  const api = fakeApi({ "/o/prod/commits": [commit("w", "2026-11-27T09:00:00Z", "Early change (#1)")] });
  const once = { ...step, truth: [{ ...step.truth[0], threshold: 1 }] };
  assert.equal((await evaluatePolicy(once, { api, skip, now: now + 2 * 86400000 })).status, "current");
  const old = { ...step, reviewed: "2026-10-01", truth: [] };
  const a = await evaluatePolicy(old, { api, skip, now });
  const b = await evaluatePolicy(old, { api, skip, now: now + 5 * 86400000 });
  assert.equal(bodyFor([a]), bodyFor([b]));
});
