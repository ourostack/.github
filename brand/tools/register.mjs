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

export const LABEL = "register-repositories";
const BRANCH = "register-repositories-";
const BY = "Registered by brand/tools/register.mjs";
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
  const since = `${BY} (repository created ${repo.created_at.slice(0, 10)})`;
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
      held: `${since}: ${guessed ? `the family is a guess, so its owner checks it, ` : "its owner "}adds the ${topics} to the ones it has and sets family=${family}${guessed ? " or the right one" : ""}, adds its line to profile/README.md, then drops this hold.`,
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

// The registry with every missing entry added after the last one of its kind, and without this tool's own held entries for
// a repository that has since been deleted or made private (the audit can't read one, and goes red). Null when nothing changes.
export function register(registry, missing, listed, refused = new Set()) {
  const gone = registry.surfaces.filter((s) => s.held?.startsWith(BY) && !listed.has(s.repo.split("/")[1]) && !refused.has(s.repo.split("/")[1]));
  const surfaces = registry.surfaces.filter((s) => !gone.includes(s));
  const names = new Set(gone.map((s) => s.repo.split("/")[1]));
  for (const repo of [...missing].sort((a, b) => a.name.localeCompare(b.name))) {
    for (const entry of entriesFor(repo, missingKinds(registry, repo), registry)) {
      names.add(repo.name);
      surfaces.splice(surfaces.findLastIndex((s) => s.kind === entry.kind) + 1, 0, entry);
    }
  }
  return names.size ? { names: [...names], text: `${JSON.stringify({ ...registry, surfaces }, null, 2)}\n` } : null;
}

const TITLE = "Register new public repositories with held placeholders";
const MESSAGE = `Each public repository missing from brand/surfaces.json gets its missing About, README and social preview entries, held with the profile's art as a placeholder: new art still needs Ari's approval. Placeholders for a repository that is gone are removed.`;
const marker = (names) => `<!-- register: ${names.join(" ")} -->`;
export const namesIn = (body) => /<!-- register: ([^>]*) -->/.exec(body ?? "")?.[1].split(" ") ?? [];

// What to do about this tool's pull requests. open: its open one with what a person did to it, or none.
export function plan({ want, open }) {
  if (!open) return want ? "open" : "none";
  if (open.touched) return "leave";
  if (!want) return "close";
  // Never rewritten: once it merges, the next run adds whatever is still missing.
  if (open.conflicts) return "replace";
  return open.armed ? "none" : "arm";
}

export async function run({ repo, dry = false, call, graphql, now = new Date(), log = console.log }) {
  const org = repo.split("/")[0];
  const head = (await call(`/repos/${repo}/git/ref/heads/main`)).object.sha;
  const file = await call(`/repos/${repo}/contents/${FILE}?ref=${head}`);
  const registry = JSON.parse(Buffer.from(file.content, "base64").toString("utf8"));
  const repos = [];
  for (let page = 1; ; page++) {
    const batch = await call(`/orgs/${org}/repos?type=public&per_page=100&page=${page}`);
    repos.push(...batch);
    if (batch.length < 100) break;
  }
  const mine = await call(`/repos/${repo}/issues?labels=${LABEL}&state=all&per_page=100`);
  // Closed unmerged by a person: a no for the repositories it named. The audit still says they're missing.
  const refused = new Set(mine.filter((i) => i.state === "closed" && !i.pull_request?.merged_at).flatMap((i) => namesIn(i.body)));
  const due = repos.filter((r) => missingKinds(registry, r).length && !refused.has(r.name) && now - new Date(r.created_at) >= OWNER_HOURS * 3600000);
  // The list leaves out custom properties, so read each one itself.
  const want = register(registry, await Promise.all(due.map((r) => call(`/repos/${org}/${r.name}`))), new Set(repos.map((r) => r.name)), refused);

  // By its branch, so one whose label never landed is still found and not opened twice.
  const issue = (await call(`/repos/${repo}/pulls?state=open&per_page=100`)).find((p) => p.head.ref.startsWith(BRANCH) && p.head.repo?.full_name === repo);
  let open;
  if (issue) {
    const pr = await call(`/repos/${repo}/pulls/${issue.number}`);
    const [reviews, events] = await Promise.all([call(`/repos/${repo}/pulls/${issue.number}/reviews`), call(`/repos/${repo}/issues/${issue.number}/events?per_page=100`)]);
    // A comment, a review, another commit, a draft or auto-merge turned off: somebody has it in hand.
    const touched = pr.comments + pr.review_comments + reviews.length > 0 || pr.commits > 1 || pr.draft || events.some((e) => e.event === "auto_merge_disabled" || e.event === "head_ref_force_pushed");
    open = { pr, touched, conflicts: pr.mergeable === false, armed: Boolean(pr.auto_merge) };
  }
  const action = plan({ want, open });
  log(`${want ? want.names.join(", ") : "nothing to register"}: ${action}${open ? ` (pull request #${open.pr.number})` : ""}`);
  if (dry || action === "none" || action === "leave") return action;
  let pr = open?.pr;
  if (action === "close" || action === "replace") {
    // Without the marker, so closing it here doesn't read as a person's no.
    const why = action === "close" ? "Nothing is left to register on main." : "This conflicts with main, so a fresh one replaces it.";
    await call(`/repos/${repo}/pulls/${pr.number}`, { method: "PATCH", body: { state: "closed", body: `${why}\n\n${pr.body.replace(/\n*<!-- register:[^>]*-->/, "")}` } });
  }
  if (action === "close") return action;
  if (action !== "arm") {
    const base = await call(`/repos/${repo}/git/commits/${head}`);
    const tree = await call(`/repos/${repo}/git/trees`, { method: "POST", body: { base_tree: base.tree.sha, tree: [{ path: FILE, mode: "100644", type: "blob", content: want.text }] } });
    const commit = await call(`/repos/${repo}/git/commits`, { method: "POST", body: { message: `${TITLE}\n\n${MESSAGE}`, tree: tree.sha, parents: [head] } });
    const branch = `${BRANCH}${commit.sha.slice(0, 10)}`;
    await call(`/repos/${repo}/git/refs`, { method: "POST", body: { ref: `refs/heads/${branch}`, sha: commit.sha } });
    const body = `${MESSAGE}

Changed here: ${want.names.map((n) => `${org}/${n}`).join(", ")}.

A repository that needs no art belongs under \`excluded\` with the reason instead. This merges itself once its checks pass. To stop that, run \`gh ouro-pr wait\` on it: the job leaves alone whatever a person has touched. Close it and the job won't ask again for these.

Surface: none, the registry only
Read by: nobody, brand/tools/register.mjs wrote it from the repositories' own settings

${marker(want.names)}`;
    pr = await call(`/repos/${repo}/pulls`, { method: "POST", body: { title: TITLE, body, head: branch, base: "main" } });
    await call(`/repos/${repo}/issues/${pr.number}/labels`, { method: "POST", body: { labels: [LABEL] } });
    log(pr.html_url);
  }
  // An explicit message, so GitHub's default can't add a credit line the organization's rule refuses.
  const message = { id: pr.node_id, h: `${TITLE} (#${pr.number})`, b: MESSAGE };
  try {
    await graphql(`mutation($id:ID!,$h:String!,$b:String!){enablePullRequestAutoMerge(input:{pullRequestId:$id,mergeMethod:SQUASH,commitHeadline:$h,commitBody:$b}){clientMutationId}}`, message);
    log(`auto-merge is on for #${pr.number}`);
  } catch (err) {
    // Auto-merge can't be turned on once every required check has passed, so merge that very commit.
    if (!/(clean|unstable) status/i.test(err.message)) throw err;
    await graphql(`mutation($id:ID!,$o:GitObjectID,$h:String!,$b:String!){mergePullRequest(input:{pullRequestId:$id,expectedHeadOid:$o,mergeMethod:SQUASH,commitHeadline:$h,commitBody:$b}){clientMutationId}}`, { ...message, o: pr.head.sha });
    log(`merged #${pr.number}`);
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
