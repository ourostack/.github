#!/usr/bin/env node
// Names every public repository that pins one of our shared tools at something older than its newest tag. A tag
// `<tool>/v<n>` releases `<tool>-reusable.yml` and `tools/<tool>`. A repository pins it by calling that workflow, checking this
// repository out, or fetching a raw file at a commit or tag. A caller on a branch such as main already gets each change.
// Nobody was told when a tag came out, so Spoonjoy kept a version whose lists asked people to try fixes that weren't in the
// release (spoonjoy/spoonjoy-v2#1749).
//
//   node tools/pins/pins.mjs                 # print them
//   node tools/pins/pins.mjs --update-issue  # keep one open issue in $GITHUB_REPOSITORY, closed when every pin is current
import { pathToFileURL } from "node:url";
import { ORGS, call, updateIssue } from "../red-main/watched.mjs";

const HOME = "ourostack/.github";
const MARKER = "<!-- pins-behind-tags -->";

/** Each tool's newest tag: Map of tool to { version, sha }. */
export function newestTags(refs) {
  const newest = new Map();
  for (const { name, target } of refs) {
    const [, tool, n] = /^([\w.-]+)\/v(\d+)$/.exec(name) ?? [];
    if (tool && !(newest.get(tool)?.version > Number(n))) newest.set(tool, { version: Number(n), sha: target.target?.oid ?? target.oid });
  }
  return newest;
}

const HOME_RE = String.raw`ourostack\/\.github`;
const CALL = new RegExp(String.raw`^\s*(?:-\s*)?uses:\s*["']?${HOME_RE}\/\.github\/workflows\/([\w.-]+)-reusable\.ya?ml@([^\s"'#]+)`, "i");
const RAW = new RegExp(String.raw`raw\.githubusercontent\.com\/${HOME_RE}\/([0-9a-f]{40}|refs\/tags\/[\w.-]+\/v\d+)\/tools\/([\w.-]+)\/`, "gi");

/** Every place a workflow file takes a tool of ours from: { line, tool, ref, use }, where `use(tag)` is what to write instead. */
function pins(text, tools) {
  const lines = text.split(/\r?\n/).map((l) => (/^\s*#/.test(l) ? "" : l));
  const found = [];
  lines.forEach((line, i) => {
    const [, called, at] = CALL.exec(line) ?? [];
    if (called) found.push({ line: i + 1, tool: called, ref: at, use: (t) => `${HOME}/.github/workflows/${called}-reusable.yml@${t.sha} # v${t.version}` });
    for (const [, ref, tool] of line.matchAll(RAW)) found.push({ line: i + 1, tool, ref, use: (t) => `raw.githubusercontent.com/${HOME}/${t.sha}/tools/${tool}/` });

    // A checkout of this repository at a ref. Its step says which tool, in its folders or beside the ref, or else the whole file does.
    if (!new RegExp(String.raw`^\s*(?:-\s*)?repository:\s*["']?${HOME_RE}["']?\s*(?:#|$)`, "i").test(line)) return;
    const indent = line.search(/\S/);
    const outside = (l) => l.trim() && l.search(/\S/) < indent;
    let from = i, to = i + 1;
    while (from > 0 && !outside(lines[from - 1])) from--;
    while (to < lines.length && !outside(lines[to])) to++;
    const step = lines.slice(from, to);
    const refAt = step.findIndex((l) => /^\s*ref:\s*\S/.test(l));
    if (refAt < 0) return;
    const ref = /^\s*ref:\s*["']?([^\s"'#]+)/.exec(step[refAt])?.[1] ?? "";
    const names = (where) => tools.filter((t) => where.some((l) => l.split(/[\s"',|]+/).some((w) => w === `tools/${t}` || w.includes(`tools/${t}/`) || new RegExp(`^(?:refs/tags/)?${t.replaceAll(".", "\\.")}/v\\d+$`).test(w))));
    const here = names(step);
    for (const tool of here.length ? here : names(lines)) found.push({ line: from + refAt + 1, tool, ref, use: (t) => `ref: ${t.sha} # ${tool}/v${t.version}` });
  });
  return found;
}

/** The pins in one workflow file that aren't on their tool's newest tag. */
export function oldPins(text, tags) {
  return pins(text, [...tags.keys()]).flatMap(({ use, ...pin }) => {
    const tag = tags.get(pin.tool);
    if (!tag) return [];
    const named = /^(?:refs\/tags\/)?[\w.-]+\/v(\d+)$/.exec(pin.ref);
    const old = named ? Number(named[1]) !== tag.version : /^[0-9a-f]{40}$/i.test(pin.ref) && pin.ref.toLowerCase() !== tag.sha;
    return old ? [{ ...pin, commit: !named, ...tag, use: use(tag) }] : [];
  });
}

async function graphql(send, query, variables) {
  const { data, errors } = await send("POST", "/graphql", { query, variables });
  if (errors?.length) throw new Error(`GraphQL: ${errors.map((e) => e.message).join("; ")}`);
  return data;
}

const TAGS = `query($after: String) { repository(owner: "ourostack", name: ".github") { refs(refPrefix: "refs/tags/", first: 100, after: $after) {
  pageInfo { hasNextPage endCursor } nodes { name target { oid ... on Tag { target { oid } } } } } } }`;
const WORKFLOWS = `query($org: String!, $after: String) { organization(login: $org) { repositories(first: 10, after: $after, privacy: PUBLIC, isArchived: false) {
  pageInfo { hasNextPage endCursor } nodes { nameWithOwner defaultBranchRef { name }
    object(expression: "HEAD:.github/workflows") { ... on Tree { entries { name object { ... on Blob { text } } } } } } } } }`;

async function pages(read) {
  const all = [];
  for (let after = null; ; ) {
    const { nodes, pageInfo } = await read(after);
    all.push(...nodes);
    if (!pageInfo.hasNextPage) return all;
    after = pageInfo.endCursor;
  }
}

export async function behind({ get, send }, orgs = ORGS) {
  const tags = newestTags(await pages(async (after) => (await graphql(send, TAGS, { after })).repository.refs));
  const found = [];
  for (const org of orgs) {
    for (const repo of await pages(async (after) => (await graphql(send, WORKFLOWS, { org, after })).organization.repositories)) {
      for (const file of (repo.object?.entries ?? []).filter((e) => /\.ya?ml$/.test(e.name))) {
        for (const pin of oldPins(file.object?.text ?? "", tags)) {
          // A pin can be past the newest tag, on a later commit of main. Moving that one to the tag would take it back.
          if (pin.commit && ["ahead", "identical"].includes((await get(`/repos/${HOME}/compare/${pin.sha}...${pin.ref}`)).status)) continue;
          found.push({ repo: repo.nameWithOwner, branch: repo.defaultBranchRef.name, path: `.github/workflows/${file.name}`, ...pin });
        }
      }
    }
  }
  return found;
}

export const body = (found) => [
  "These repositories pin one of our shared tools at an older version, so its fixes haven't reached them:",
  "",
  ...found.map((f) => `- [ ] [${f.repo}, ${f.path} line ${f.line}](https://github.com/${f.repo}/blob/${f.branch}/${f.path}#L${f.line}) pins \`${f.tool}\` at \`${f.ref}\`. Use \`${f.use}\``),
  "",
  "Open a pull request in each repository that changes that line. Read what changed since its pin first, in case the caller has to change too. These repositories pin on purpose, so keep the pin.",
  "",
  "This issue is rewritten when a tag comes out and once a day, and closes itself when every pin is current.",
  "",
  MARKER,
].join("\n");

const ISSUE = { title: "These repositories pin an older version of our shared tools", marker: MARKER, none: "every pin is on its newest tag", body };

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const api = { get: (path) => call("GET", path), send: call };
  const found = await behind(api);
  console.log(found.map((f) => `${f.repo} ${f.path}:${f.line}: ${f.tool} at ${f.ref}, newest is v${f.version} (${f.sha})`).join("\n") || ISSUE.none);
  if (process.argv.includes("--update-issue")) console.log(await updateIssue(found, process.env.GITHUB_REPOSITORY, api, ISSUE));
}
