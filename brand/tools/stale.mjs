#!/usr/bin/env node
// Staleness check for public surfaces. brand/tells.json says what each surface tells (which repository paths or releases
// its text describes); a surface is stale when a material change landed in those sources after the surface's own text was
// last touched. No model decides anything: a change is material when it is a commit on a mapped path (or a published
// release) that brand/tells.json does not skip, and a surface is stale at its threshold of them, or at one commit that
// says feat:. With --issue it keeps ONE issue in ourostack/.github: opens it, rewrites its body when the list changes,
// closes it when every surface is current. The brand-audit workflow runs it each morning.
//
//   GH_TOKEN=... node brand/tools/stale.mjs [--format text|json] [--only <id prefix>] [--issue] [--dry-run]
//
// Exits 0 whether surfaces are current or stale (stale is a to-do, not a failure). A surface it cannot read is a warning, and never blocks the issue.

import { InfraError, callWithInfraRetry, exitInfra } from "../../tools/infra/infra.mjs";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
export const TITLE = "Public surfaces have not caught up with the products";
export const LABEL = "surface-staleness";
const HEADLINE = /^feat(\(.+\))?!?:/i;
const SAMPLES = 4;

// Commit messages can contain words infra.mjs reads as a transient failure, so only a failed response is shown to it.
export async function gh(path, { method = "GET", body, token, doFetch = fetch, sleep } = {}) {
  const { res, payload, text } = await callWithInfraRetry(async () => {
    const res = await doFetch(`https://api.github.com${path}`, { method, headers: { authorization: `Bearer ${token}`, accept: "application/vnd.github+json", "content-type": "application/json" }, body: body ? JSON.stringify(body) : undefined });
    const text = res.status === 204 ? "" : await res.text();
    return { res, payload: res.ok ? "" : text, text };
  }, { sleep });
  if (!res.ok) throw new Error(`${method} ${path}: ${res.status} ${String(payload).slice(0, 200)}`);
  return text ? JSON.parse(text) : null;
}

export const subjectOf = (message) => String(message ?? "").split("\n")[0];
const clean = (p) => p.replace(/\/$/, "");

export function skipper(patterns) {
  const res = patterns.map((p) => new RegExp(p));
  return (subject) => res.some((r) => r.test(subject));
}

// commits: GitHub commit objects (newest first). Keeps those after `since` (not the commit `exceptSha`) that are not skipped.
export function material(commits, { since, exceptSha, skip }) {
  const seen = new Set();
  const out = [];
  for (const c of commits) {
    const date = c.commit?.committer?.date ?? c.commit?.author?.date;
    const title = subjectOf(c.commit?.message);
    if (seen.has(c.sha) || c.sha === exceptSha || (since && !(new Date(date) > new Date(since))) || skip(title)) continue;
    seen.add(c.sha);
    out.push({ title, url: c.html_url, date, headline: HEADLINE.test(title) });
  }
  return out;
}

export const releasesAfter = (releases, since) =>
  releases
    .filter((r) => !r.draft && !r.prerelease && r.published_at && new Date(r.published_at) > new Date(since))
    .map((r) => ({ title: r.name || r.tag_name, url: r.html_url, date: r.published_at, headline: false }));

// The readmeDefault entry for every github-readme the registry lists and tells.json does not name.
export function expand(tells, surfaces) {
  const named = new Set(tells.tells.map((t) => t.id));
  const d = tells.readmeDefault;
  const extra = surfaces
    .filter((s) => s.kind === "github-readme" && !named.has(s.id) && !d.except.includes(s.repo.split("/")[1]))
    .map((s) => ({
      id: s.id,
      url: `https://github.com/${s.repo}#readme`,
      text: { repo: s.repo, paths: [s.path ?? "README.md"] },
      sources: [{ repo: s.repo, paths: d.paths, threshold: d.threshold }]
    }));
  return [...tells.tells, ...extra];
}

export function problems(tells, surfaces) {
  const out = [];
  const ids = new Set(surfaces.map((s) => s.id));
  const seen = new Set();
  for (const t of tells.tells) {
    if (seen.has(t.id)) out.push(`${t.id}: listed twice`);
    seen.add(t.id);
    if (t.registry ? !ids.has(t.registry) : !ids.has(t.id)) out.push(`${t.id}: not in surfaces.json (${t.registry ?? t.id})`);
    if (!t.text?.repo || !t.text.paths?.length) out.push(`${t.id}: needs text.repo and text.paths`);
    if (!t.sources?.length) out.push(`${t.id}: needs at least one source`);
    for (const s of t.sources ?? []) if (!s.repo || !(s.releases || s.paths?.length) || !(s.threshold >= 1)) out.push(`${t.id}: source ${s.repo} needs paths or releases, and a threshold of 1 or more`);
  }
  return out;
}

// api(path) returns parsed JSON or throws. Returns one record per tell: { id, url, status: "current"|"stale"|"unchecked", ... }.
export async function evaluate(tell, { api, skip }) {
  const touched = [];
  for (const p of tell.text.paths) {
    const list = await api(`/repos/${tell.text.repo}/commits?path=${encodeURIComponent(clean(p))}&per_page=50`);
    const last = list.find((c) => !skip(subjectOf(c.commit.message)));
    if (last) touched.push(last);
  }
  if (!touched.length) return { id: tell.id, url: tell.url, status: "unchecked", reason: `no commit touches ${tell.text.paths.join(", ")} in ${tell.text.repo}` };
  const key = (c) => new Date(c.commit.committer.date).getTime();
  const last = touched.reduce((a, b) => (key(b) > key(a) ? b : a));
  const since = last.commit.committer.date;
  const text = { date: since, url: last.html_url, title: subjectOf(last.commit.message) };
  const sources = [];
  for (const s of tell.sources) {
    let changes;
    let capped = false;
    if (s.releases) changes = releasesAfter(await api(`/repos/${s.repo}/releases?per_page=100`), since);
    else {
      const commits = [];
      for (const p of s.paths) {
        const page = await api(`/repos/${s.repo}/commits?path=${encodeURIComponent(clean(p))}&since=${encodeURIComponent(since)}&per_page=100`);
        capped ||= page.length >= 100;
        commits.push(...page);
      }
      commits.sort((a, b) => key(b) - key(a));
      changes = material(commits, { since, exceptSha: last.sha, skip });
    }
    const headline = changes.filter((c) => c.headline).length;
    sources.push({
      repo: s.repo,
      releases: Boolean(s.releases),
      what: s.releases ? "releases" : s.paths.join(", "),
      count: changes.length,
      capped,
      headline,
      threshold: s.threshold,
      stale: changes.length >= s.threshold || headline > 0,
      samples: changes.slice(0, SAMPLES)
    });
  }
  const hit = sources.filter((s) => s.stale);
  return { id: tell.id, url: tell.url, status: hit.length ? "stale" : "current", text, sources: hit.length ? hit : sources };
}

const plural = (n, w) => `${n} ${w}${n === 1 ? "" : "s"}`;

export function lineOf(r) {
  const since = r.text.date.slice(0, 10);
  const parts = r.sources.map((s) => `${plural(s.count, s.releases ? "release" : "change")} in ${s.repo} ${s.what}${s.capped ? " (and more)" : ""}`);
  return `[\`${r.id}\`](${r.url}): text last touched ${since} ([${r.text.title}](${r.text.url})); since then ${parts.join("; ")}`;
}

export function render(stale) {
  const sections = stale.map((r) => {
    const samples = r.sources.flatMap((s) => s.samples.map((c) => `  - [${c.title}](${c.url}) (${c.date.slice(0, 10)})`));
    return `- ${lineOf(r)}\n${samples.join("\n")}`;
  });
  return `These surfaces describe products that have changed since the surface's own text was last touched. Update the text, or, if the change does not alter what the product can do, say so in the pull request that touches the surface. Each line shows what changed, newest first. The mapping is brand/tells.json; this issue rewrites itself and closes when the list is empty. Close it as "not planned" to silence it until the list of surfaces changes.\n\n${sections.join("\n")}\n\n\`node brand/tools/stale.mjs\` prints the same list.`;
}

export const keyOf = (stale) => createHash("sha256").update(stale.map((r) => r.id).sort().join("\n")).digest("hex").slice(0, 12);

export const bodyFor = (stale) => `${render(stale)}\n\n<!-- surface-stale: ${keyOf(stale)} -->`;

const lf = (t) => String(t ?? "").replace(/\r\n/g, "\n");
const markerOf = (t) => /<!-- surface-stale: ([0-9a-f]{12}) -->/.exec(lf(t))?.[1];

// Decides what to do with the one tracking issue. `issue` is the newest issue carrying the label (open or closed), or null.
// Closed as "not planned" while the same surfaces are stale is answered by silence, not a new issue each morning.
export function decide({ stale, issue }) {
  const open = issue?.state !== "closed" && issue ? issue : null;
  if (!stale.length) return open ? { action: "close" } : { action: "none" };
  const body = bodyFor(stale);
  if (!issue) return { action: "open", body };
  if (issue.state === "closed") return issue.state_reason === "not_planned" && markerOf(issue.body) === keyOf(stale) ? { action: "none" } : { action: "open", body };
  return lf(issue.body) === body ? { action: "none" } : { action: "update", body };
}

// Reads and writes the one issue. api(path, { method, body }) returns parsed JSON.
export async function syncIssue({ stale, repo, api, dry = false, log = console.error }) {
  const found = await api(`/repos/${repo}/issues?labels=${LABEL}&state=all&sort=created&direction=desc&per_page=10`);
  const issue = found.find((i) => !i.pull_request) ?? null;
  const d = decide({ stale, issue });
  log(`${stale.length} stale surfaces: ${d.action}`);
  if (dry || d.action === "none") return d;
  if (d.action === "open") {
    // GitHub silently drops a label that does not exist yet, so make sure it does.
    await api(`/repos/${repo}/labels`, { method: "POST", body: { name: LABEL, color: "fbca04", description: "A public surface describes a product that has since changed" } }).catch(() => {});
    const made = await api(`/repos/${repo}/issues`, { method: "POST", body: { title: TITLE, body: d.body, labels: [LABEL] } });
    log(made.html_url);
  } else if (d.action === "update") {
    await api(`/repos/${repo}/issues/${issue.number}`, { method: "PATCH", body: { body: d.body } });
  } else {
    await api(`/repos/${repo}/issues/${issue.number}/comments`, { method: "POST", body: { body: "Every surface has caught up with its products. Closing." } });
    await api(`/repos/${repo}/issues/${issue.number}`, { method: "PATCH", body: { state: "closed", state_reason: "completed" } });
  }
  return d;
}

export function parseArgs(argv) {
  const a = { format: "text", only: "", issue: false, dry: false };
  for (let i = 0; i < argv.length; i++) {
    const v = argv[i];
    if (v === "--format") a.format = argv[++i];
    else if (v === "--only") a.only = argv[++i] ?? "";
    else if (v === "--issue") a.issue = true;
    else if (v === "--dry-run") a.dry = true;
    else throw new Error(`unknown argument ${v}`);
  }
  if (!["text", "json"].includes(a.format)) throw new Error("--format is text or json");
  return a;
}

export function tokenFrom(env = process.env, run = spawnSync) {
  if (env.GH_TOKEN) return env.GH_TOKEN;
  const r = run("gh", ["auth", "token"], { encoding: "utf8" });
  return r.status === 0 ? r.stdout.trim() : "";
}

async function pool(items, size, fn) {
  const out = new Array(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(size, items.length) }, async () => { while (next < items.length) { const i = next++; out[i] = await fn(items[i]); } }));
  return out;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const token = tokenFrom();
  if (!token) {
    console.error("Set GH_TOKEN, or sign in with gh auth login.");
    process.exit(3);
  }
  const surfaces = JSON.parse(readFileSync(join(here, "..", "surfaces.json"), "utf8"));
  const tells = JSON.parse(readFileSync(join(here, "..", "tells.json"), "utf8"));
  const bad = problems(tells, surfaces.surfaces);
  if (bad.length) {
    console.error(`brand/tells.json is wrong:\n${bad.map((b) => `- ${b}`).join("\n")}`);
    process.exit(1);
  }
  const api = (path) => gh(path, { token });
  const skip = skipper(tells.skipSubject);
  const all = expand(tells, surfaces.surfaces).filter((t) => t.id.startsWith(args.only));
  const results = await pool(all, 6, async (t) => {
    try {
      return await evaluate(t, { api, skip });
    } catch (err) {
      if (err instanceof InfraError) throw err;
      return { id: t.id, url: t.url, status: "unchecked", reason: String(err.message).slice(0, 200) };
    }
  });
  const stale = results.filter((r) => r.status === "stale").sort((a, b) => b.sources.reduce((n, s) => n + s.count, 0) - a.sources.reduce((n, s) => n + s.count, 0));
  const unchecked = results.filter((r) => r.status === "unchecked");
  if (args.format === "json") console.log(JSON.stringify({ summary: { checked: results.length, stale: stale.length, unchecked: unchecked.length }, items: results }, null, 2));
  else {
    console.log(`${results.length} surfaces: ${stale.length} stale, ${unchecked.length} unchecked, ${results.length - stale.length - unchecked.length} current`);
    for (const r of stale) console.log(`\nSTALE ${r.id}\n  ${lineOf(r)}\n${r.sources.flatMap((s) => s.samples.map((c) => `    - ${c.title} (${c.date.slice(0, 10)}) ${c.url}`)).join("\n")}`);
    for (const r of unchecked) console.log(`\nUNCHECKED ${r.id}: ${r.reason}`);
  }
  for (const r of unchecked) console.error(`::warning title=surface-stale::${r.id} could not be checked: ${r.reason}`);
  if (args.issue) await syncIssue({ stale, repo: process.env.GITHUB_REPOSITORY ?? "ourostack/.github", api: (path, o = {}) => gh(path, { token, ...o }), dry: args.dry });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    await main();
  } catch (err) {
    if (err instanceof InfraError) exitInfra(err);
    throw err;
  }
}
