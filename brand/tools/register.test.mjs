import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { BRANCH, familyOf, missingKinds, plan, register, run } from "./register.mjs";

const real = JSON.parse(readFileSync(new URL("../surfaces.json", import.meta.url), "utf8"));
const repo = (name, over = {}) => ({ name, created_at: "2026-12-01T00:00:00Z", archived: false, private: false, fork: false, homepage: null, custom_properties: {}, ...over });
const NOW = new Date("2026-12-27T00:00:00Z");
const NEW = "brand-new-repository";

test("a repository the registry lacks gets all three entries, held, and then lacks nothing", () => {
  const { names, text } = register(real, [repo(NEW, { homepage: "https://example.com/" })]);
  assert.deepEqual(names, [NEW]);
  const after = JSON.parse(text);
  const added = after.surfaces.filter((s) => s.repo === `ourostack/${NEW}`);
  assert.deepEqual(added.map((s) => s.id), [`about:${NEW}`, `readme:${NEW}`, `social:${NEW}`]);
  assert.ok(added.every((s) => s.held));
  assert.equal(added[0].homepage, "https://example.com/");
  assert.equal(after.surfaces.length, real.surfaces.length + 3);
  assert.equal(register(after, [repo(NEW)]), null);
});

test("nothing else in the file changes, so the pull request shows only the new entries", () => {
  const before = readFileSync(new URL("../surfaces.json", import.meta.url), "utf8").split("\n");
  const after = register(real, [repo(NEW)]).text.split("\n");
  let i = 0;
  for (const line of after) if (line === before[i]) i++;
  assert.equal(i, before.length);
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

test("what to do with the branch and its newest pull request", () => {
  const want = { names: [NEW], text: "new" };
  assert.equal(plan({ want: null }), "none");
  assert.equal(plan({ want: null, pr: { state: "open" } }), "close");
  assert.equal(plan({ want }), "open");
  assert.equal(plan({ want, branchText: "new", pr: { state: "open" } }), "arm");
  assert.equal(plan({ want, branchText: "old", pr: { state: "open" } }), "update");
  assert.equal(plan({ want, branchText: "old", pr: { state: "closed", merged_at: "2026-12-01T00:00:00Z" } }), "open");
  assert.equal(plan({ want, branchText: "new", pr: { state: "closed", merged_at: null } }), "refused");
  assert.equal(plan({ want, branchText: "old", pr: { state: "closed", merged_at: null } }), "open");
});

// GitHub, as far as run() uses it.
function fake({ repos, branchText, pr, comments = [], refuse }) {
  const did = [];
  const file = (text) => ({ content: Buffer.from(text).toString("base64") });
  const call = async (path, { method = "GET", body } = {}) => {
    if (method !== "GET") did.push(`${method} ${path.replace("/repos/ourostack/.github", "")}`);
    if (path.includes("/contents/")) return file(path.endsWith(`ref=${BRANCH}`) ? branchText : JSON.stringify(real));
    if (path.includes("/git/ref/")) return { object: { sha: "main1" } };
    if (path.startsWith("/orgs/")) return repos;
    if (path.includes("/matching-refs/")) return branchText === undefined ? [] : [{ ref: `refs/heads/${BRANCH}` }];
    if (path.includes("/pulls?")) return pr ? [pr] : [];
    if (path.includes("/comments?")) return comments;
    if (path.includes("/pulls")) return { number: 9, node_id: "PR9", html_url: "u", auto_merge: pr?.auto_merge ?? null, head: { sha: "c1" }, title: body?.title };
    if (path.includes("/git/")) return { sha: "x", tree: { sha: "t" } };
    return repos.find((r) => path.endsWith(`/${r.name}`));
  };
  const graphql = async (query) => {
    const name = /\{(\w+)\(input/.exec(query)[1];
    did.push(name);
    if (name === refuse) throw new Error("Pull request is in clean status");
  };
  return { did, go: (over) => run({ repo: "ourostack/.github", call, graphql, now: NOW, log: () => {}, ...over }) };
}
const wanted = register(real, [repo(NEW)]).text;
const open = { state: "open", merged_at: null, number: 9, node_id: "PR9", head: { sha: "c1" }, auto_merge: { merge_method: "squash" } };

test("a missing repository gets a branch, a pull request and auto-merge", async () => {
  const { did, go } = fake({ repos: [repo(NEW)] });
  assert.equal(await go(), "open");
  assert.deepEqual(did.slice(-3), ["POST /git/refs", "POST /pulls", "enablePullRequestAutoMerge"]);
});

test("a dry run, a repository under 12 hours old and a pull request already armed write nothing", async () => {
  for (const [state, over] of [
    [{ repos: [repo(NEW)] }, { dry: true }],
    [{ repos: [repo(NEW, { created_at: "2026-12-26T13:00:00Z" })] }, {}],
    [{ repos: [repo(NEW)], branchText: wanted, pr: open }, {}],
  ]) {
    const { did, go } = fake(state);
    await go(over);
    assert.deepEqual(did, []);
  }
});

test("a pull request somebody commented on keeps its merge as they left it, even when its entries are brought up to date", async () => {
  for (const branchText of [wanted, "old"]) {
    const { did, go } = fake({ repos: [repo(NEW)], branchText, pr: { ...open, auto_merge: null }, comments: [{ body: "Waiting on a family" }] });
    await go();
    assert.ok(!did.some((d) => /AutoMerge|mergePull/.test(d)), did.join());
  }
});

test("an update replaces the merge message, and one that is already green is merged", async () => {
  const update = fake({ repos: [repo(NEW)], branchText: "old", pr: open });
  await update.go();
  assert.deepEqual(update.did.slice(-2), ["disablePullRequestAutoMerge", "enablePullRequestAutoMerge"]);
  const green = fake({ repos: [repo(NEW)], branchText: wanted, pr: { ...open, auto_merge: null }, refuse: "enablePullRequestAutoMerge" });
  await green.go();
  assert.deepEqual(green.did, ["enablePullRequestAutoMerge", "mergePullRequest"]);
});
