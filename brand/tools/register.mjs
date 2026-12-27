#!/usr/bin/env node
// Registers new public repositories. A repository nobody had added to brand/surfaces.json turned main red on somebody
// else's push a day after it was made, or at once when an older private one went public (ourostack/.github#723). This opens
// one pull request that adds each missing entry, held with the profile's art as a placeholder, and turns auto-merge on.
// It draws nothing and leaves the audit's rules alone: the audit lists every hold until someone settles it.
// The brand-audit workflow's register job runs it on every push to main and every 30 minutes, as the Ouro Merge Keeper app
// (checks don't start on a pull request the workflow's own token opens).
//
//   GH_TOKEN=... node brand/tools/register.mjs [--dry-run]

import { InfraError, exitInfra } from "../../tools/infra/infra.mjs";
import { gh } from "./converge.mjs";
import { pathToFileURL } from "node:url";

export const BRANCH = "register-new-repositories";
export const FILE = "brand/surfaces.json";
// Its owner has this long to register it, or to delete a throwaway; the audit goes red at 24 hours (pending.mjs).
export const OWNER_HOURS = 12;
const KINDS = ["github-about", "github-readme", "github-social-preview"];

// The entry kinds a repository still lacks: the audit's own rule (coverage in audit.mjs).
export function missingKinds(registry, repo) {
  if (repo.archived || repo.private) return [];
  const has = (kind) => registry.surfaces.some((s) => s.kind === kind && !s.path && s.repo?.split("/")[1] === repo.name);
  return KINDS.filter((kind) => !has(kind) && (kind === "github-about" || !(repo.name in (registry.excluded ?? {}))));
}

// The family is the repository's own custom property, else labs for a fork, else a guess the hold says to check.
export function familyOf(repo, values) {
  const set = repo.custom_properties?.family;
  if (values.includes(set)) return { family: set, guessed: false };
  return repo.fork ? { family: "labs", guessed: false } : { family: "apps", guessed: true };
}

export function entriesFor(repo, kinds, registry) {
  const { name } = repo;
  const full = `${registry.org}/${name}`;
  const since = `Registered by brand/tools/register.mjs (repository created ${repo.created_at.slice(0, 10)})`;
  const scene = `${since} with no scene of its own yet, so this entry carries the profile's`;
  const draw = `If it needs no art, list it under excluded with the reason instead. Otherwise its scene is drawn with the prompt chain in brand/provenance.json and approved by Ari`;
  const { family, guessed } = familyOf(repo, registry.families.values);
  const topics = family === "labs" ? "ourostack and labs topics" : "ourostack topic";
  const make = {
    "github-about": () => ({
      id: `about:${name}`,
      kind: "github-about",
      repo: full,
      family,
      ...(repo.homepage ? { homepage: repo.homepage } : {}),
      held: `${since}: ${guessed ? `the family is a guess, so its owner checks it, ` : "its owner "}adds the ${topics} to the ones it has and sets family=${family}${guessed ? " or the right one" : ""}, then drops this hold.`,
    }),
    "github-readme": () => ({
      id: `readme:${name}`,
      kind: "github-readme",
      repo: full,
      header: "headers/ourostack.webp",
      held: `${scene} header as a placeholder. ${draw}; the pull request that ships it points header at it, and a README-only pull request in ${full} adds the header block, then this hold goes.`,
    }),
    "github-social-preview": () => ({
      id: `social:${name}`,
      kind: "github-social-preview",
      repo: full,
      image: "social/ourostack.jpg",
      held: `${scene} card as a placeholder. ${draw}; the pull request that ships it points image at social/${name}.jpg and drops this hold, and Shepherd's brand social previews job uploads it.`,
    }),
  };
  return kinds.map((kind) => make[kind]());
}

// The registry with every missing entry added after the last one of its kind, or null when nothing is missing.
export function register(registry, repos) {
  const surfaces = [...registry.surfaces];
  const names = [];
  for (const repo of [...repos].sort((a, b) => a.name.localeCompare(b.name))) {
    const kinds = missingKinds(registry, repo);
    if (!kinds.length) continue;
    names.push(repo.name);
    for (const entry of entriesFor(repo, kinds, registry)) {
      const last = surfaces.findLastIndex((s) => s.kind === entry.kind);
      surfaces.splice(last < 0 ? surfaces.length : last + 1, 0, entry);
    }
  }
  return names.length ? { names, text: `${JSON.stringify({ ...registry, surfaces }, null, 2)}\n` } : null;
}

export function messageFor(names, org) {
  const list = names.map((n) => `${org}/${n}`).join(", ");
  return {
    title: names.length === 1 ? `Register ${list} with held placeholders` : `Register ${names.length} new repositories with held placeholders`,
    body: `These public repositories had no entry in brand/surfaces.json, which turns main's brand audit red: ${list}.

Each missing About, README and social preview entry is added with a hold that says what is still to do. They carry the profile's art as a placeholder; new art still needs Ari's approval. A repository that needs no art belongs under \`excluded\` with the reason instead.

Surface: none, the registry only
Read by: nobody, brand/tools/register.mjs wrote it from the repositories' own settings`,
  };
}

// What to do, from what main lacks and the state of this tool's branch and its newest pull request.
export function plan({ want, branchText, pr }) {
  if (!want) return pr?.state === "open" ? "close" : "none";
  const same = branchText === want.text;
  if (pr?.state === "open") return same ? "arm" : "update";
  // Closed by someone, unmerged, with these very entries: that was a no, so don't open it again.
  if (pr && !pr.merged_at && same) return "refused";
  return "open";
}

export async function run({ repo, dry = false, call, graphql, now = new Date(), log = console.log }) {
  const org = repo.split("/")[0];
  const read = async (ref) => {
    const file = await call(`/repos/${repo}/contents/${FILE}?ref=${ref}`);
    return Buffer.from(file.content, "base64").toString("utf8");
  };
  const head = (await call(`/repos/${repo}/git/ref/heads/main`)).object.sha;
  const registry = JSON.parse(await read(head));
  const repos = [];
  for (let page = 1; ; page++) {
    const batch = await call(`/orgs/${org}/repos?type=public&per_page=100&page=${page}`);
    repos.push(...batch);
    if (batch.length < 100) break;
  }
  // The list leaves out custom properties, so read each missing repository itself.
  const lacking = repos.filter((r) => missingKinds(registry, r).length && now - new Date(r.created_at) >= OWNER_HOURS * 3600000);
  const want = register(registry, await Promise.all(lacking.map((r) => call(`/repos/${org}/${r.name}`))));
  const pr = (await call(`/repos/${repo}/pulls?state=all&head=${org}:${BRANCH}&per_page=1`))[0];
  const refs = await call(`/repos/${repo}/git/matching-refs/heads/${BRANCH}`);
  const exists = refs.some((r) => r.ref === `refs/heads/${BRANCH}`);
  const action = plan({ want, branchText: exists ? await read(BRANCH) : undefined, pr });
  log(`${want ? want.names.join(", ") : "nothing to register"}: ${action}${pr ? ` (newest pull request #${pr.number}, ${pr.merged_at ? "merged" : pr.state})` : ""}`);
  if (dry || action === "none" || action === "refused") return action;
  if (action === "close") {
    await call(`/repos/${repo}/issues/${pr.number}/comments`, { method: "POST", body: { body: "Every public repository is registered on main now, so this has nothing left to add. Closing." } });
    await call(`/repos/${repo}/pulls/${pr.number}`, { method: "PATCH", body: { state: "closed" } });
    return action;
  }
  const { title, body } = messageFor(want.names, org);
  let made = pr;
  if (action !== "arm") {
    const blob = await call(`/repos/${repo}/git/blobs`, { method: "POST", body: { content: want.text, encoding: "utf-8" } });
    const base = await call(`/repos/${repo}/git/commits/${head}`);
    const tree = await call(`/repos/${repo}/git/trees`, { method: "POST", body: { base_tree: base.tree.sha, tree: [{ path: FILE, mode: "100644", type: "blob", sha: blob.sha }] } });
    const commit = await call(`/repos/${repo}/git/commits`, { method: "POST", body: { message: title, tree: tree.sha, parents: [head] } });
    if (exists) await call(`/repos/${repo}/git/refs/heads/${BRANCH}`, { method: "PATCH", body: { sha: commit.sha, force: true } });
    else await call(`/repos/${repo}/git/refs`, { method: "POST", body: { ref: `refs/heads/${BRANCH}`, sha: commit.sha } });
    made = action === "update"
      ? await call(`/repos/${repo}/pulls/${pr.number}`, { method: "PATCH", body: { title, body } })
      : await call(`/repos/${repo}/pulls`, { method: "POST", body: { title, body, head: BRANCH, base: "main" } });
    log(made.html_url);
  }
  // A comment means somebody has a say in this one ("Waiting on ..."), so leave its merge to them.
  if (pr?.state === "open" && (await call(`/repos/${repo}/issues/${pr.number}/comments?per_page=1`)).length) {
    log(`#${pr.number} has a comment, so its auto-merge is left as it is`);
    return action;
  }
  if (made.auto_merge && action !== "update") return action;
  if (made.auto_merge) await graphql(`mutation($id:ID!){disablePullRequestAutoMerge(input:{pullRequestId:$id}){clientMutationId}}`, { id: made.node_id });
  // An explicit message, so GitHub's default can't add a credit line the organization's rule refuses.
  const message = { id: made.node_id, h: `${title} (#${made.number})`, b: body };
  try {
    await graphql(`mutation($id:ID!,$h:String!,$b:String!){enablePullRequestAutoMerge(input:{pullRequestId:$id,mergeMethod:SQUASH,commitHeadline:$h,commitBody:$b}){clientMutationId}}`, message);
    log(`auto-merge is on for #${made.number}`);
  } catch (err) {
    // Auto-merge can't be turned on for one whose checks have all passed, so merge that very commit.
    if (!/clean status/i.test(err.message)) throw err;
    await graphql(`mutation($id:ID!,$o:GitObjectID,$h:String!,$b:String!){mergePullRequest(input:{pullRequestId:$id,expectedHeadOid:$o,mergeMethod:SQUASH,commitHeadline:$h,commitBody:$b}){clientMutationId}}`, { ...message, o: made.head.sha });
    log(`merged #${made.number}`);
  }
  return action;
}

async function main() {
  const token = process.env.GH_TOKEN;
  if (!token) {
    console.error("Set GH_TOKEN.");
    process.exit(3);
  }
  const call = (path, options = {}) => gh(path, { ...options, token });
  const graphql = async (query, variables) => {
    const out = await call("/graphql", { method: "POST", body: { query, variables } });
    if (out.errors) throw new Error(`GraphQL: ${JSON.stringify(out.errors).slice(0, 300)}`);
    return out.data;
  };
  await run({ repo: process.env.GITHUB_REPOSITORY ?? "ourostack/.github", dry: process.argv.includes("--dry-run"), call, graphql });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    await main();
  } catch (err) {
    if (err instanceof InfraError) exitInfra(err);
    throw err;
  }
}
