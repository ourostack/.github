#!/usr/bin/env node
// Names every public repository that pins one of our shared tools at something older than its newest tag. A tag
// `<tool>/v<n>` releases `<tool>-reusable.yml` and `tools/<tool>`. A repository pins it by calling that workflow, checking this
// repository out, or fetching a raw file at a commit or tag. A caller on a branch such as main already gets each change.
// Nobody was told when a tag came out, so Spoonjoy kept a version whose lists asked people to try fixes that weren't in the
// release (spoonjoy/spoonjoy-v2#1749).
// It reads the commit or tag where a workflow writes it, so it can't see one kept in a variable or another file, or given to
// `git clone` or `gh api`.
//
//   node tools/pins/pins.mjs                 # print them
//   node tools/pins/pins.mjs --update-issue  # keep one open issue in $GITHUB_REPOSITORY, closed when every pin is current
import { pathToFileURL } from "node:url";
import { ORGS, call, updateIssue } from "../red-main/watched.mjs";

const HOME = "ourostack/.github";
const MARKER = "<!-- pins-behind-tags -->";

// A tool whose files aren't in the folder of its own name.
const FOLDERS = { "auto-revert": "tools/red-main", "slow-checks": "tools/red-main" };
const folder = (tool) => FOLDERS[tool] ?? `tools/${tool}`;

/** Each tool's newest tag: Map of tool to { version, sha, date }. */
export function newestTags(refs) {
  const newest = new Map();
  for (const { name, target } of refs) {
    const [, tool, n] = /^([\w.-]+)\/v(\d+)$/.exec(name) ?? [];
    const commit = target.target ?? target;
    if (tool && !(newest.get(tool)?.version > Number(n))) newest.set(tool, { version: Number(n), sha: commit.oid, date: commit.committedDate });
  }
  return newest;
}

const HOME_RE = String.raw`ourostack\/\.github`;
const FIXED = String.raw`[0-9a-f]{40}|(?:refs\/tags\/)?[\w.-]+\/v\d+`; // a commit or a tool's tag; anything else is a branch
const CALL = new RegExp(String.raw`\buses:\s*["']?${HOME_RE}\/\.github\/workflows\/([\w.-]+)-reusable\.ya?ml@(${FIXED})(?=["'\s,}]|$)`, "i");
const RAW = new RegExp(String.raw`raw\.githubusercontent\.com\/${HOME_RE}\/(${FIXED})\/(tools\/[\w.-]+)\/`, "gi");
const CHECKOUT = new RegExp(String.raw`(?:^|[\s{,])repository:\s*["']?${HOME_RE}(?=["'\s,}]|$)`, "i");
const REF = new RegExp(String.raw`(?:^|[\s{,])ref:\s*["']?(${FIXED})(?=["'\s,}]|$)`, "i");

const PATH = /(?:^|[\s{,])path:\s*["']?(?:\.?\/)*([^\s"'#,}]+)/;

const paths = (lines) => lines.flatMap((l) => l.split(/[\s"',;=&$(){}[\]|]+/)).map((w) => w.replace(/^(?:\.?\/)+/, "").replace(/\/+$/, ""));

/** Every commit or tag at which a workflow file takes our tools: { line, ref, tools }. */
export function pins(text, tags) {
  const lines = text.split(/\r?\n/).map((l) => (/^\s*#/.test(l) ? "" : l));
  const all = [...tags.keys()];
  const found = [];
  const checkouts = [];
  lines.forEach((line, i) => {
    const [, called, at] = CALL.exec(line) ?? [];
    if (tags.has(called)) found.push({ line: i + 1, ref: at, tools: [called] });
    for (const [, ref, dir] of line.matchAll(RAW)) {
      const tools = all.filter((t) => folder(t) === dir);
      if (tools.length) found.push({ line: i + 1, ref, tools });
    }
    if (!CHECKOUT.test(line)) return;
    const indent = line.search(/\S/);
    const outside = (l) => l.trim() && l.search(/\S/) < indent;
    let from = i, to = i + 1;
    while (from > 0 && !outside(lines[from - 1])) from--;
    while (to < lines.length && !outside(lines[to])) to++;
    checkouts.push({ from, to, path: lines.slice(from, to).map((l) => PATH.exec(l)?.[1].replace(/\/+$/, "")).find(Boolean) });
  });
  const under = (word, path) => word.startsWith(`${path}/`) || word.includes(`/${path}/`);
  const others = paths(lines.filter((_, i) => !checkouts.some((c) => i >= c.from && i < c.to))).filter((w) => !/raw\.githubusercontent\.com/.test(w));
  for (const { from, to, path } of checkouts) {
    const step = lines.slice(from, to);
    const at = step.findIndex((l) => REF.test(l));
    if (at < 0) continue;
    const taken = paths(step.map((l) => l.replace(PATH, "")));
    // What the rest of the file runs from another checkout's folder isn't from this one.
    const run = others.filter((w) => (path && under(w, path)) || !checkouts.some((c) => c.path && c.path !== path && under(w, c.path)));
    const whole = !step.some((l) => /sparse-checkout:/.test(l)) || taken.includes("tools");
    const tools = all.filter((t) => {
      const has = (words) => words.some((w) => w === folder(t) || w.startsWith(`${folder(t)}/`) || w.includes(`/${folder(t)}/`) || w.endsWith(`/${folder(t)}`));
      const tagged = taken.some((w) => w.replace(/^refs\/tags\//, "").replace(/\d+$/, "") === `${t}/v`);
      return tagged || has(taken) || (whole && has(run));
    });
    if (tools.length) found.push({ line: from + at + 1, ref: REF.exec(step[at])[1], tools });
  }
  return found.sort((a, b) => a.line - b.line);
}

async function graphql(send, query, variables) {
  const { data, errors } = await send("POST", "/graphql", { query, variables });
  if (errors?.length) throw new Error(`GraphQL: ${errors.map((e) => e.message).join("; ")}`);
  return data;
}

const TAGS = `query($after: String) { repository(owner: "ourostack", name: ".github") { refs(refPrefix: "refs/tags/", first: 100, after: $after) {
  pageInfo { hasNextPage endCursor } nodes { name target { oid ... on Commit { committedDate } ... on Tag { target { oid ... on Commit { committedDate } } } } } } } }`;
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
  // What counts is whether the pinned commit has the tool's newest tag in it: a pin can be past that tag, or be another tool's tag.
  const has = async (ref, sha) => {
    if (ref.toLowerCase() === sha) return true;
    const answer = await get(`/repos/${HOME}/compare/${sha}...${encodeURIComponent(ref)}`).catch((e) => { if (/HTTP 404/.test(e.message)) return null; throw e; });
    return ["ahead", "identical"].includes(answer?.status); // no answer: the pin points at nothing
  };
  const found = [];
  for (const org of orgs) {
    for (const repo of await pages(async (after) => (await graphql(send, WORKFLOWS, { org, after })).organization.repositories)) {
      for (const file of (repo.object?.entries ?? []).filter((e) => /\.ya?ml$/.test(e.name))) {
        for (const pin of pins(file.object?.text ?? "", tags)) {
          let old = false;
          for (const tool of pin.tools) old ||= !(await has(pin.ref, tags.get(tool).sha));
          // One place can take several tools. The latest of their tags has the others in it, because main only moves forward.
          const tool = pin.tools.reduce((a, b) => (Date.parse(tags.get(b).date) > Date.parse(tags.get(a).date) ? b : a));
          if (old) found.push({ repo: repo.nameWithOwner, branch: repo.defaultBranchRef.name, path: `.github/workflows/${file.name}`, ...pin, tag: `${tool}/v${tags.get(tool).version}`, sha: tags.get(tool).sha });
        }
      }
    }
  }
  return found;
}

export const body = (found) => [
  "These repositories pin one of our shared tools at an older version, so its fixes haven't reached them:",
  "",
  ...found.map((f) => `- [ ] [${f.repo}, ${f.path} line ${f.line}](https://github.com/${f.repo}/blob/${f.branch}/${f.path}#L${f.line}) pins ${f.tools.map((t) => `\`${t}\``).join(" and ")}. Change \`${f.ref}\` to \`${f.sha}\` (\`${f.tag}\`).`),
  "",
  "Open a pull request in each repository that makes that change, and update the version in the comment beside it. Read what changed since its pin first, in case the caller has to change too. These repositories pin on purpose, so keep the pin.",
  "",
  "This issue is rewritten when a tag comes out and once a day, and closes itself when every pin is current.",
  "",
  MARKER,
].join("\n");

const ISSUE = { title: "These repositories pin an older version of our shared tools", marker: MARKER, none: "every pin is on its newest tag", body };

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const api = { get: (path) => call("GET", path), send: call };
  const found = await behind(api);
  console.log(found.map((f) => `${f.repo} ${f.path}:${f.line}: ${f.tools.join(" and ")} at ${f.ref}, newest is ${f.tag} (${f.sha})`).join("\n") || ISSUE.none);
  if (process.argv.includes("--update-issue")) console.log(await updateIssue(found, process.env.GITHUB_REPOSITORY, api, ISSUE));
}
