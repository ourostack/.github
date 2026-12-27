import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { familyOf, missingKinds, namesIn, register, run } from "./register.mjs";

const source = readFileSync(new URL("../surfaces.json", import.meta.url), "utf8");
const real = JSON.parse(source);
const NEW = "brand-new-repository";
const repo = (name, over = {}) => ({ name, created_at: "2026-12-01T00:00:00Z", archived: false, private: false, fork: false, homepage: null, custom_properties: {}, ...over });
const listed = new Set([NEW]);

test("a repository the registry lacks gets all three entries, held, and then lacks nothing", () => {
  const { names, text } = register(real, [repo(NEW, { homepage: "https://example.com/" })], listed);
  assert.deepEqual(names, [NEW]);
  const after = JSON.parse(text);
  const added = after.surfaces.filter((s) => s.repo === `ourostack/${NEW}`);
  assert.deepEqual(added.map((s) => s.id), [`about:${NEW}`, `readme:${NEW}`, `social:${NEW}`]);
  assert.ok(added.every((s) => s.held));
  assert.equal(added[0].homepage, "https://example.com/");
  assert.deepEqual(missingKinds(after, repo(NEW)), []);
});

test("its entries go again when the repository does, and the file is back as it was; nobody else's entry is touched", () => {
  const after = JSON.parse(register(real, [repo(NEW)], listed).text);
  const back = register(after, [], new Set());
  // Only this tool's entries: every other repository is missing from that empty list too.
  assert.ok(back.names.includes(NEW));
  const mine = real.surfaces.filter((s) => s.held?.startsWith("Registered by brand/tools/register.mjs"));
  assert.equal(JSON.parse(back.text).surfaces.length, real.surfaces.length - mine.length);
  if (!mine.length) assert.equal(back.text, source);
});

test("an excluded repository needs only its About entry; an archived or private one needs none", () => {
  const registry = { ...real, excluded: { ...real.excluded, [NEW]: "Builds only." } };
  assert.deepEqual(missingKinds(registry, repo(NEW)), ["github-about"]);
  assert.deepEqual(missingKinds(real, repo(NEW, { archived: true })), []);
  assert.deepEqual(missingKinds(real, repo(NEW, { private: true })), []);
});

test("the family is the repository's own property, labs for a fork, and otherwise a guess", () => {
  const values = real.families.values;
  assert.deepEqual(familyOf(repo(NEW, { custom_properties: { family: "desk" } }), values), { family: "desk", guessed: false });
  assert.deepEqual(familyOf(repo(NEW, { fork: true }), values), { family: "labs", guessed: false });
  assert.equal(familyOf(repo(NEW), values).guessed, true);
});

// GitHub, as far as run() uses it. The organization lists every registered repository plus the ones given.
async function go({ text = source, repos = [repo(NEW)], pr, closed = [], reviews = [], events = [], refuse }, over = {}) {
  const did = [];
  const everyone = [...new Set(real.surfaces.filter((s) => s.repo).map((s) => s.repo.split("/")[1]))].filter((n) => !repos.some((r) => r.name === n)).map((n) => repo(n, { archived: true }));
  const open = pr && { state: "open", number: 9, node_id: "PR9", body: `x\n\n<!-- register: ${NEW} -->`, comments: 0, review_comments: 0, commits: 1, draft: false, mergeable: true, auto_merge: {}, head: { sha: "c1" }, ...pr };
  const call = async (path, { method = "GET", body } = {}) => {
    if (method !== "GET") did.push([`${method} ${path.replace("/repos/ourostack/.github", "")}`, body]);
    if (path.includes("/contents/")) return { content: Buffer.from(text).toString("base64") };
    if (path.includes("/git/ref/")) return { object: { sha: "main1" } };
    if (path.startsWith("/orgs/")) return [...everyone, ...repos];
    if (path.includes("/issues?")) return closed;
    if (path.includes("/pulls?")) return [{ number: 8, head: { ref: "somebody-elses" } }, ...(open ? [{ ...open, head: { ref: "register-repositories-1", repo: { full_name: "ourostack/.github" } } }] : [])];
    if (path.endsWith("/reviews")) return reviews;
    if (path.includes("/events")) return events;
    if (path.includes("/pulls/")) return open;
    if (path.endsWith("/pulls")) return { number: 10, node_id: "PR10", html_url: "u", head: { sha: "c2" } };
    if (path.includes("/git/")) return { sha: "0123456789abcdef", tree: { sha: "t" } };
    return repos.find((r) => path.endsWith(`/${r.name}`));
  };
  const graphql = async (query) => {
    const name = /\{(\w+)\(input/.exec(query)[1];
    did.push([name]);
    if (name === refuse?.on) throw new Error(refuse.says);
  };
  const action = await run({ repo: "ourostack/.github", call, graphql, now: new Date("2026-12-27T00:00:00Z"), log: () => {}, ...over });
  return { action, did, steps: did.map(([d]) => d) };
}
const OPENS = ["POST /git/trees", "POST /git/commits", "POST /git/refs", "POST /pulls", "POST /issues/10/labels", "enablePullRequestAutoMerge"];

test("a missing repository gets a labelled pull request that names it, with auto-merge on", async () => {
  const { steps, did } = await go({});
  assert.deepEqual(steps, OPENS);
  assert.deepEqual(namesIn(did.find(([d]) => d === "POST /pulls")[1].body), [NEW]);
});

test("nothing is written for a dry run, a repository its owner made under 12 hours ago, or a pull request on its way", async () => {
  assert.deepEqual((await go({}, { dry: true })).steps, []);
  assert.deepEqual((await go({ repos: [repo(NEW, { created_at: "2026-12-26T13:00:00Z" })] })).steps, []);
  assert.deepEqual((await go({ pr: {} })).steps, []);
});

test("a pull request a person has in hand is left alone, whatever its state", async () => {
  for (const hand of [
    { pr: { comments: 1 } }, { pr: { review_comments: 1 } }, { pr: { commits: 2 } }, { pr: { draft: true } },
    { pr: {}, reviews: [{}] }, { pr: {}, events: [{ event: "auto_merge_disabled" }] }, { pr: {}, events: [{ event: "head_ref_force_pushed" }] },
  ]) {
    for (const state of [{ auto_merge: null }, { mergeable: false }]) {
      const { action, steps } = await go({ ...hand, pr: { ...hand.pr, ...state } });
      assert.equal(action, "leave", JSON.stringify(hand));
      assert.deepEqual(steps, []);
    }
  }
});

test("one a person closed is a no for the repositories it named, and no other", async () => {
  const no = { state: "closed", pull_request: { merged_at: null }, body: `<!-- register: ${NEW} -->` };
  assert.deepEqual((await go({ closed: [no] })).steps, []);
  const other = await go({ repos: [repo(NEW), repo("another-new-one")], closed: [no] });
  assert.deepEqual(namesIn(other.did.find(([d]) => d === "POST /pulls")[1].body), ["another-new-one"]);
  assert.deepEqual((await go({ closed: [{ ...no, pull_request: { merged_at: "2026-12-02T00:00:00Z" } }] })).steps, OPENS);
});

test("a conflicting one is replaced and one with nothing left is closed, and neither reads as a person's no", async () => {
  const replaced = await go({ pr: { mergeable: false } });
  assert.deepEqual(replaced.steps, ["PATCH /pulls/9", ...OPENS]);
  const closed = await go({ repos: [], pr: {} });
  assert.deepEqual(closed.steps, ["PATCH /pulls/9"]);
  for (const { did } of [replaced, closed]) {
    assert.equal(did[0][1].state, "closed");
    assert.deepEqual(namesIn(did[0][1].body), []);
  }
});

test("one that failed to arm is armed, or merged when it is already green; any other refusal is an error", async () => {
  const on = "enablePullRequestAutoMerge";
  assert.deepEqual((await go({ pr: { auto_merge: null } })).steps, [on]);
  for (const says of ["Pull request is in clean status", "Pull request is in unstable status"]) assert.deepEqual((await go({ pr: { auto_merge: null }, refuse: { on, says } })).steps, [on, "mergePullRequest"]);
  await assert.rejects(go({ pr: { auto_merge: null }, refuse: { on, says: "Resource not accessible" } }), /not accessible/);
});

test("a no to taking out a deleted repository's entries holds too", async () => {
  const text = register(real, [repo("gone-again")], new Set(["gone-again"])).text;
  assert.deepEqual((await go({ text, repos: [] })).steps, OPENS);
  assert.deepEqual((await go({ text, repos: [], closed: [{ state: "closed", pull_request: { merged_at: null }, body: "<!-- register: gone-again -->" }] })).steps, []);
});

test("no surface is registered twice", () => {
  const ids = real.surfaces.map((s) => s.id);
  assert.deepEqual(ids.filter((id, i) => ids.indexOf(id) !== i), []);
});
