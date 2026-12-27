#!/usr/bin/env node
// Brand audit: checks every surface in brand/surfaces.json against the bytes in brand/provenance.json.
//
//   node brand/tools/audit.mjs                 # text on a terminal, JSON otherwise
//   node brand/tools/audit.mjs --format text   # force text (CI uses this)
//   node brand/tools/audit.mjs --only site:    # only surfaces whose id starts with "site:"
//   node brand/tools/audit.mjs --only site:ouroboros.bot --origin http://localhost:4321
//                                              # audit one website's build served elsewhere (a PR's CI build
//                                              # or preview): its origin, sitemap and absolute same-site URLs
//                                              # are read from --origin instead of the registered origin
//   ... --origin http://localhost:4321 --dist dist
//                                              # also hash every file the build ships under the site's brand
//                                              # folder, so a copied file no page links to is checked too
//
// Without --origin a website is read lightly: its repository's copy of the art by git hash, and its live home page. Its
// own CI audits every page of the build with --origin.
//
// Exit codes: 0 every surface is current (held, waiting, pending, after-merge, unregistered-pending and manual surfaces are listed, not failed),
// 1 at least one surface is stale or unregistered, 2 usage, 3 environment not ready (no GitHub token, network).
// A website or social preview that is stale only on bytes within a window after the newest brand art commit on main is "pending"
// (listed, not failed): its sync is in flight (brand/tools/pending.mjs). After the window it is stale. Pull requests (BRAND_REF)
// and --origin audits never wait: on a pull request (BRAND_REF) the audit checks only what the pull request can make true
// (canonical bytes, masters, derived files, registration), and a website or social preview that is stale only on bytes
// is "after-merge" (listed, not failed), since only the merge starts its sync. After the merge, brand/tools/converge.mjs
// (the brand-audit workflow's converge job) runs this audit on main and files or updates one issue if a surface has not
// converged within its window, and closes it once the audit is green.
// A repository missing from brand/surfaces.json is likewise an organization-wide gap: on a pull request that does not change
// its registration it is "unregistered-pending" (listed, not failed), and on main (push, schedule, converge) it is
// "unregistered" and fails, so converge.mjs files the same one issue for it. A pull request that edits a repository's
// registration still fails on its own mistake.
// BRAND_COMMIT=<commit> reads canonical bytes at that commit but still audits production (CI sets it on every run but a pull request's).
// BRAND_BASE=<commit> is the base the pull request was built on, where its registry is compared from (CI sets it; empty means main).
// BRAND_REF=<commit> checks that commit's canonical bytes instead of main's (CI sets it on pull requests).
// Needs Node 20+ and a GitHub token in GH_TOKEN or GITHUB_TOKEN (or a signed-in `gh`) for READMEs and social previews.

import { createHash } from "node:crypto";
import { exitAfterFlush } from "./exit-after-flush.mjs";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { fetchWithRetry, postJson, settledFetch } from "./fetch-retry.mjs";
import { NEW_REPO_WINDOW_HOURS, afterMergeFor, needsUploadFor, pendingFor, unregisteredFor } from "./pending.mjs";
import { canonicalUrl } from "./canonical.mjs";

const BRAND = join(dirname(fileURLToPath(import.meta.url)), "..");
const args = process.argv.slice(2);
const opt = (name) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};
const format = opt("--format") ?? (process.stdout.isTTY ? "text" : "json");
const only = opt("--only") ?? "";
const originOverride = opt("--origin");
const distDir = opt("--dist");
if (distDir !== undefined && originOverride === undefined) usage("--dist needs --origin (it audits a build, not production)");
if (originOverride !== undefined) {
  if (!/^https?:\/\/[^/]+$/.test(originOverride)) usage(`--origin must be a bare origin like http://localhost:4321, not ${originOverride}`);
  if (!only.startsWith("site:") || only === "site:") usage("--origin needs --only <one website id>, for example --only site:ouroboros.bot");
}
if (!["text", "json"].includes(format)) usage(`--format must be text or json, not ${format}`);
if (args.includes("--help") || args.includes("-h")) usage();

function usage(message) {
  if (message) process.stderr.write(`${message}\n`);
  process.stderr.write("usage: node brand/tools/audit.mjs [--format text|json] [--only <id prefix>] [--origin <url> with --only <website id> [--dist <build dir>]]\n");
  process.exit(message ? 2 : 0);
}

const registry = JSON.parse(readFileSync(join(BRAND, "surfaces.json"), "utf8"));
const provenance = new Map(JSON.parse(readFileSync(join(BRAND, "provenance.json"), "utf8")).map((e) => [e.file, e]));
if (originOverride !== undefined && !registry.surfaces.some((x) => x.id === only && x.kind === "website")) usage(`--origin needs --only to name one registered website exactly; ${only} is not one`);
const sha = (buf) => createHash("sha256").update(buf).digest("hex");

function token() {
  if (process.env.GH_TOKEN) return process.env.GH_TOKEN;
  if (process.env.GITHUB_TOKEN) return process.env.GITHUB_TOKEN;
  try {
    return execFileSync("gh", ["auth", "token"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch {
    return "";
  }
}
const GH = token();

// ---------- fetching, with a small cache and bounded concurrency ----------
const cache = new Map();
let active = 0;
const queue = [];
async function slot(fn) {
  if (active >= 8) await new Promise((r) => queue.push(r));
  active++;
  try {
    return await fn();
  } finally {
    active--;
    queue.shift()?.();
  }
}
function get(url, headers = {}) {
  const key = url + JSON.stringify(headers);
  if (!cache.has(key)) {
    cache.set(
      key,
      slot(() => fetchWithRetry(url, { headers: { "user-agent": "ourostack-brand-audit", ...headers }, redirect: "follow" })),
    );
  }
  return cache.get(key);
}
const ghHeaders = () => (GH ? { authorization: `Bearer ${GH}`, accept: "application/vnd.github+json" } : { accept: "application/vnd.github+json" });
async function ghJson(path) {
  const res = await get(`https://api.github.com${path}`, ghHeaders());
  if (res.status !== 200) throw new EnvError(`GitHub API ${path} answered ${res.status || res.error}`);
  return JSON.parse(res.body.toString("utf8"));
}
async function ghGraphql(query) {
  const res = await slot(() => postJson("https://api.github.com/graphql", { query }, { ...ghHeaders(), "user-agent": "ourostack-brand-audit" }));
  if (res.status !== 200 || res.json.errors) throw new EnvError(`GitHub GraphQL answered ${res.status || res.error}: ${JSON.stringify(res.json.errors ?? res.json).slice(0, 200)}`);
  return res.json.data;
}
class EnvError extends Error {}

// ---------- asset helpers ----------
function asset(path) {
  const entry = provenance.get(path);
  if (!entry) throw new Error(`brand/surfaces.json names ${path}, which brand/provenance.json does not list`);
  return entry;
}
const raw = (path) => registry.canonicalRaw + path;
function imageSize(buf) {
  if (buf.subarray(1, 4).toString() === "PNG") return [buf.readUInt32BE(16), buf.readUInt32BE(20)];
  if (buf[0] === 0xff && buf[1] === 0xd8) {
    for (let i = 2; i < buf.length - 9; ) {
      if (buf[i] !== 0xff) return null;
      const m = buf[i + 1];
      if (m >= 0xc0 && m <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(m)) return [buf.readUInt16BE(i + 7), buf.readUInt16BE(i + 5)];
      i += 2 + buf.readUInt16BE(i + 2);
    }
  }
  if (buf.subarray(0, 4).toString() === "RIFF" && buf.subarray(12, 16).toString() === "VP8X")
    return [1 + buf.readUIntLE(24, 3), 1 + buf.readUIntLE(27, 3)];
  return null;
}
async function sameBytes(url, path, { settle = true } = {}) {
  const want = asset(path).sha256;
  let res = await get(url);
  // A mismatch may be the site mid-deploy: read it again, past the caches, before calling it stale. An --origin build never changes,
  // and neither does an uploaded social preview (settle: false): each upload gets a new URL, so rereading one only costs 60 s.
  if (settle && !originOverride && (res.status !== 200 || sha(res.body) !== want)) res = await slot(() => settledFetch(url, (body) => sha(body) === want));
  if (res.status !== 200) return `${url} answered ${res.status || res.error}`;
  const have = sha(res.body);
  return have === want ? null : `${url} is not brand/${path} (sha256 ${have.slice(0, 12)}, want ${want.slice(0, 12)})`;
}

// ---------- checks, one per kind; each returns a list of problems ----------
const checks = {
  async "github-readme"(s) {
    let text;
    if (s.path) {
      const data = await ghJson(`/repos/${s.repo}/contents/${s.path}`);
      text = Buffer.from(data.content, "base64").toString("utf8");
    } else {
      // A repository with no README yet is a problem to report (or hold), not a failure to check. A repository that can't be
      // read at all still fails: ghJson throws for it.
      const res = await get(`https://api.github.com/repos/${s.repo}/readme`, ghHeaders());
      if (res.status === 404) await ghJson(`/repos/${s.repo}`);
      text = res.status === 404 ? "" : Buffer.from((await ghJson(`/repos/${s.repo}/readme`)).content, "base64").toString("utf8");
    }
    const head = text.split("\n").slice(0, 25).join("\n");
    const url = raw(s.header);
    const problems = [];
    if (!head.includes(url)) {
      const found = head.match(/https:\/\/raw\.githubusercontent\.com\/ourostack\/\.github\/main\/brand\/[^"' )]+/);
      problems.push(found ? `README header is ${found[0].replace(registry.canonicalRaw, "brand/")}, want brand/${s.header}` : `README has no brand/${s.header} header in its first 25 lines`);
    }
    for (const extra of s.uses ?? []) if (!text.includes(raw(extra))) problems.push(`README does not show brand/${extra}`);
    return { problems, fix: `Open a README-only PR in ${s.repo} whose first lines are the header block in brand/AGENTS.md with brand/${s.header}${s.uses ? ` and that shows ${s.uses.map((u) => `brand/${u}`).join(", ")}` : ""}; merge it when green.` };
  },
  // The About sidebar: a description, the registered homepage, the ourostack topic (and labs for labs), and the family property.
  async "github-about"(s) {
    const repo = await ghJson(`/repos/${s.repo}`);
    const problems = [];
    if (!repo.description?.trim()) problems.push("no About description");
    if (s.homepage !== undefined && (repo.homepage ?? "") !== s.homepage) problems.push(`homepage is ${JSON.stringify(repo.homepage ?? "")}, want ${JSON.stringify(s.homepage)}`);
    const topics = repo.topics ?? [];
    for (const t of ["ourostack", ...(s.family === "labs" ? ["labs"] : [])]) if (!topics.includes(t)) problems.push(`topics lack ${t}`);
    if (s.family === "labs" && !/^Labs\b/.test(repo.description ?? "")) problems.push('a labs description starts with "Labs"');
    let manual;
    const props = await get(`https://api.github.com/repos/${s.repo}/properties/values`, ghHeaders());
    const family = props.status === 200 ? JSON.parse(props.body.toString("utf8")).find((p) => p.property_name === "family")?.value : undefined;
    if (family === undefined) manual = "the org has no family custom property yet: an org owner creates it at https://github.com/organizations/ourostack/settings/custom-properties (it asks for sudo)";
    else if (family !== s.family) problems.push(`custom property family is ${family}, want ${s.family}`);
    return { problems, manual, fix: `Set the About fields with gh api -X PATCH repos/${s.repo} (description, homepage) and gh api -X PUT repos/${s.repo}/topics; set family=${s.family} at https://github.com/organizations/ourostack/settings/custom-properties?tab=set-values.` };
  },
  // The organization page: display name, description, URL and pinned repositories.
  async "github-org-profile"(s) {
    const org = await ghJson(`/orgs/${s.org}`);
    const problems = [];
    for (const [k, want] of Object.entries({ name: s.name, description: s.description, blog: s.blog })) if (want !== undefined && (org[k] ?? "") !== want) problems.push(`${k} is ${JSON.stringify(org[k] ?? "")}, want ${JSON.stringify(want)}`);
    const data = await ghGraphql(`{organization(login:"${s.org}"){pinnedItems(first:6){nodes{... on Repository{name}}}}}`);
    const pins = data.organization.pinnedItems.nodes.map((n) => n.name).sort();
    const want = [...(s.pins ?? [])].sort();
    if (s.pins && pins.join() !== want.join()) problems.push(`pins are ${pins.join(", ") || "none"}, want ${want.join(", ")}`);
    return { problems, fix: `Set name, description and URL at https://github.com/organizations/${s.org}/settings/profile and the pins on https://github.com/${s.org} (Customize pins); both need a signed-in owner.` };
  },
  async "github-social-preview"(s) {
    const [owner, name] = s.repo.split("/");
    const data = await ghGraphql(`{repository(owner:"${owner}",name:"${name}"){usesCustomOpenGraphImage openGraphImageUrl}}`);
    const r = data.repository;
    const problems = [];
    if (!r.usesCustomOpenGraphImage) problems.push("no custom social preview");
    else {
      const p = await sameBytes(r.openGraphImageUrl, s.image, { settle: false });
      if (p) problems.push(`social preview ${p.replace(r.openGraphImageUrl, "image")}`);
    }
    return {
      problems,
      fix: `Upload brand/${s.image} at https://github.com/${s.repo}/settings (General > Social preview > Edit > Upload an image). GitHub has no API for this; a signed-in browser does it.`,
    };
  },
  async "github-avatar"(s) {
    asset(s.mark);
    const res = await get(s.url);
    if (res.status !== 200) throw new EnvError(`${s.url} answered ${res.status || res.error}`);
    const have = sha(res.body);
    return {
      problems: have === s.servedSha256 ? [] : [`avatar is not GitHub's re-encode of brand/${s.mark} (sha256 ${have.slice(0, 12)}, want ${s.servedSha256.slice(0, 12)})`],
      fix: `Upload brand/${s.mark} as the profile picture (${s.note?.match(/https:\/\/github\.com\/\S+?(?=\))/)?.[0] ?? "its settings page"}), then set servedSha256 in brand/surfaces.json to the sha256 of ${s.url}.`,
    };
  },
  async "github-enterprise-readme"(s) {
    const fix = `Edit the README at https://github.com/enterprises/${s.enterprise} (Overview > README > Edit) so its first lines are the header block in brand/AGENTS.md with brand/${s.header}.`;
    const res = await slot(() =>
      postJson("https://api.github.com/graphql", { query: `{enterprise(slug:"${s.enterprise}"){readme}}` }, { ...ghHeaders(), "user-agent": "ourostack-brand-audit" }),
    );
    // Only enterprise members with read:enterprise can read it; CI's token cannot, so say so instead of failing.
    if (res.json.errors?.some((e) => e.type === "INSUFFICIENT_SCOPES" || e.type === "FORBIDDEN" || e.type === "NOT_FOUND"))
      return { problems: [], manual: "needs a token with read:enterprise (gh auth refresh -s read:enterprise)", fix };
    if (res.status !== 200 || res.json.errors) throw new EnvError(`GitHub GraphQL answered ${res.status || res.error}: ${JSON.stringify(res.json.errors ?? res.json).slice(0, 200)}`);
    const head = (res.json.data.enterprise?.readme ?? "").split("\n").slice(0, 25).join("\n");
    return { problems: head.includes(raw(s.header)) ? [] : [`enterprise README has no brand/${s.header} header in its first 25 lines`], fix };
  },
  async "npm-readme"(s) {
    const res = await get(`https://registry.npmjs.org/${s.package.replace("/", "%2f")}`);
    if (res.status !== 200) throw new EnvError(`npm registry answered ${res.status || res.error} for ${s.package}`);
    const readme = JSON.parse(res.body.toString("utf8")).readme ?? "";
    const ok = readme.split("\n").slice(0, 25).join("\n").includes(raw(s.header));
    return { problems: ok ? [] : [`npm README lacks brand/${s.header}`], waiting: ok ? undefined : s.updatesWith, fix: `Ships with ${s.updatesWith}.` };
  },
  async note(s) {
    const problems = [];
    for (const url of s.check ?? []) {
      const res = await get(url);
      if (res.status !== 200) problems.push(`${url} answered ${res.status || res.error}`);
    }
    return { problems, fix: "Restore the file; a brand update must never break what a surface serves." };
  },
  async website(s) {
    const problems = [];
    // --origin: read this site from another host (a PR build), mapping the registered origin onto it.
    const registered = s.origin;
    const rehost = (u) => (originOverride && u.startsWith(registered) ? originOverride + u.slice(registered.length) : u);
    if (originOverride) s = { ...s, origin: originOverride, sitemap: s.sitemap && rehost(s.sitemap), base: s.base.startsWith("http") ? rehost(s.base) : s.base };
    // Every page is checked on a build (--origin), in the site's own CI. Production is read at its home page only, which
    // shows the deploy landed; the art its repository ships is compared by git hash, so no picture is downloaded for it.
    const pages = new Set(originOverride ? Object.keys(s.pages ?? {}) : ["/"]);
    if (!originOverride && s.copies) problems.push(...(await copiedArt(s)));
    if (originOverride && s.sitemap) {
      const locs = await sitemapLocs(s.sitemap, problems);
      for (const loc of locs) pages.add(new URL(loc).pathname);
    }
    const base = s.base.startsWith("http") ? s.base : s.origin + s.base;
    const checked = new Map();
    const check = (url, path) => {
      if (!checked.has(url)) checked.set(url, sameBytes(url, path));
      return checked.get(url);
    };
    await Promise.all(
      [...pages].sort().map(async (path) => {
        const res = await get(s.origin + path);
        const where = path;
        if (res.status !== 200) return problems.push(`${where}: answered ${res.status || res.error}`);
        if (new URL(res.url).origin !== new URL(s.origin).origin) return problems.push(`${where}: redirects off-site to ${res.url}`);
        const html = res.body.toString("utf8");
        const abs = (href) => rehost(new URL(href.replace(/&amp;/g, "&"), res.url).href);
        const tags = [...html.matchAll(/<(link|meta)\b[^>]*>/gi)].map((m) => m[0]);
        const attr = (tag, a) => tag.match(new RegExp(`\\b${a}\\s*=\\s*["']([^"']*)["']`, "i"))?.[1];
        const links = tags.filter((t) => /^<link/i.test(t));
        const metas = tags.filter((t) => /^<meta/i.test(t));
        const rel = (r) => links.filter((t) => (attr(t, "rel") ?? "").toLowerCase().split(/\s+/).includes(r)).map((t) => attr(t, "href"));
        const meta = (k) => metas.find((t) => attr(t, "property") === k || attr(t, "name") === k);

        if (s.icon) {
          const icons = rel("icon");
          const svg = links.find((t) => /\bicon\b/i.test(attr(t, "rel") ?? "") && /svg/.test(attr(t, "type") ?? attr(t, "href") ?? ""));
          const href = svg ? attr(svg, "href") : icons[0];
          if (!href) problems.push(`${where}: no rel=icon`);
          else {
            const p = await check(abs(href), s.icon);
            if (p) problems.push(`${where}: icon ${p}`);
          }
        }
        if (s.appleTouchIcon) {
          const href = rel("apple-touch-icon")[0];
          if (!href) problems.push(`${where}: no apple-touch-icon`);
          else {
            const p = await check(abs(href), s.appleTouchIcon);
            if (p) problems.push(`${where}: apple-touch-icon ${p}`);
          }
        }
        const og = meta("og:image") && attr(meta("og:image"), "content");
        const tw = meta("twitter:image") && attr(meta("twitter:image"), "content");
        const ogMode = s.pages?.[path]?.og ?? s.og;
        if (!og) problems.push(`${where}: no og:image`);
        else {
          if (tw && abs(tw) !== abs(og)) problems.push(`${where}: twitter:image differs from og:image`);
          if (!tw) problems.push(`${where}: no twitter:image`);
          if (ogMode === "composed") {
            const img = await get(abs(og));
            const size = img.status === 200 ? imageSize(img.body) : null;
            if (img.status !== 200) problems.push(`${where}: og:image answered ${img.status || img.error}`);
            else if (!size || size[0] !== 1200 || size[1] !== 630) problems.push(`${where}: og:image is ${size ? size.join("x") : "not an image"}, want 1200x630`);
            else if (s.legacyOg && s.legacyOg.includes(sha(img.body))) problems.push(`${where}: og:image is a pre-storybook card`);
          } else if (ogMode) {
            const p = await check(abs(og), ogMode);
            if (p) problems.push(`${where}: og:image ${p}`);
          }
        }
        const scene = s.pages?.[path]?.hero;
        if (scene) {
          if (!html.includes(`data-brand-scene="${scene}"`)) problems.push(`${where}: no hero marked data-brand-scene="${scene}"`);
          for (const want of [`scenes/${scene}-1536.avif`, `phone/${scene}-768.avif`]) {
            if (!html.includes(base + want) && !html.includes(new URL(base + want).pathname)) problems.push(`${where}: hero does not use brand/${want}`);
          }
        }
        // Every storybook file the page references must be the canonical bytes: all of them on a build, the hero's two live.
        const basePath = new URL(base).pathname.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        const refs = new Set([...html.matchAll(new RegExp(`(?:https?://[^"'\\s,)]+)?${basePath}[^"'\\s,)?#]+`, "g"))].map((m) => m[0]));
        for (const ref of refs) {
          const url = abs(ref);
          if (new URL(url).pathname.startsWith(new URL(base).pathname) && new URL(url).origin === new URL(base).origin) {
            const rel = new URL(url).pathname.slice(new URL(base).pathname.length);
            if (!provenance.has(rel)) problems.push(`${where}: references ${url}, which is not a brand file`);
            else if (originOverride || rel === `scenes/${scene}-1536.avif` || rel === `phone/${scene}-768.avif`) {
              const p = await check(url, rel);
              if (p) problems.push(`${where}: ${p}`);
            }
          }
        }
      }),
    );
    // --dist: every file the build ships under the brand folder must be a canonical brand file, byte for byte,
    // whether or not a page links to it.
    let shipped;
    if (distDir) {
      const root = join(distDir, new URL(base).pathname);
      const walk = (dir) => readdirSync(dir).flatMap((n) => (statSync(join(dir, n)).isDirectory() ? walk(join(dir, n)) : [join(dir, n)]));
      let files = [];
      try {
        files = walk(root);
      } catch {
        problems.push(`--dist: ${root} does not exist`);
      }
      shipped = files.length;
      for (const f of files) {
        const rel = f.slice(root.length).replace(/^\/+/, "");
        if (rel === "provenance.json") continue; // a site may publish the provenance record beside the art
        if (!provenance.has(rel)) problems.push(`build ships ${new URL(base).pathname}${rel}, which is not a brand file`);
        else {
          const have = sha(readFileSync(f));
          const want = asset(rel).sha256;
          if (have !== want) problems.push(`build ships ${new URL(base).pathname}${rel} that is not brand/${rel} (sha256 ${have.slice(0, 12)}, want ${want.slice(0, 12)})`);
        }
      }
    }
    return {
      problems: [...new Set(problems)].sort(),
      pages: pages.size,
      ...(shipped === undefined ? {} : { shipped }),
      fix: `In ${s.repo}, copy each named brand/ file byte-for-byte to ${base}<same path>, reference it as brand/AGENTS.md describes, and deploy.`,
    };
  },
};

// The art a website's repository carries on its default branch, against brand/, by git blob hash: one API request.
async function copiedArt(s) {
  const { tree, truncated } = await ghJson(`/repos/${s.repo}/git/trees/HEAD:${s.copies}?recursive=1`);
  if (truncated) throw new EnvError(`GitHub cut short the file list of ${s.repo} ${s.copies}`);
  const files = tree.filter((f) => f.type === "blob" && f.path !== "provenance.json");
  if (!files.length) return [`${s.repo} ${s.copies} has no brand files`];
  return files.flatMap((f) => {
    if (!provenance.has(f.path)) return [`${s.repo} ships ${s.copies}/${f.path}, which is not a brand file`];
    const body = readFileSync(join(BRAND, f.path));
    const want = createHash("sha1").update(`blob ${body.length}\0`).update(body).digest("hex");
    return f.sha === want ? [] : [`${s.repo} ${s.copies}/${f.path} is not brand/${f.path} (git blob ${f.sha.slice(0, 12)}, want ${want.slice(0, 12)})`];
  });
}

async function sitemapLocs(url, problems, depth = 0) {
  const res = await get(url);
  if (res.status !== 200) {
    problems.push(`sitemap ${url} answered ${res.status || res.error}`);
    return [];
  }
  const xml = res.body.toString("utf8");
  const locs = [...xml.matchAll(/<loc>\s*([^<\s]+)\s*<\/loc>/g)].map((m) => m[1]);
  const here = new URL(url).origin;
  const child = (l) => (originOverride ? here + new URL(l).pathname : l);
  if (/<sitemapindex/.test(xml) && depth < 2) return (await Promise.all(locs.map((l) => sitemapLocs(child(l), problems, depth + 1)))).flat();
  return locs;
}

// ---------- organization coverage: every repository is registered or excluded ----------
async function coverage() {
  const repos = [];
  for (let page = 1; page < 10; page++) {
    const batch = await ghJson(`/orgs/${registry.org}/repos?per_page=100&page=${page}`);
    repos.push(...batch);
    if (batch.length < 100) break;
  }
  const readmes = new Set(registry.surfaces.filter((s) => s.kind === "github-readme" && !s.path).map((s) => s.repo.split("/")[1]));
  const socials = new Set(registry.surfaces.filter((s) => s.kind === "github-social-preview").map((s) => s.repo.split("/")[1]));
  const abouts = new Set(registry.surfaces.filter((s) => s.kind === "github-about").map((s) => s.repo.split("/")[1]));
  const pr = !originOverride && !!process.env.BRAND_REF;
  const main = pr ? await get(canonicalUrl(registry.canonicalRaw, "surfaces.json", process.env.BRAND_BASE)).then((res) => (res.status === 200 ? JSON.parse(res.body.toString("utf8")) : null), () => null) : null;
  const created = new Map(repos.map((r) => [r.name, r.created_at]));
  const status = (name) => unregisteredFor({ pr, registry, main, name, createdAt: created.get(name) });
  const creatorOf = async (name) => {
    const commits = await ghJson(`/repos/${registry.org}/${name}/commits?per_page=100`).catch(() => []);
    const first = commits.at(-1);
    return first?.author?.login ?? first?.commit?.author?.name ?? "unknown";
  };
  const pendingNote = (name) => (status(name) === "unregistered-pending" ? { reason: pr ? "an organization-wide gap this pull request does not touch: the post-merge audit files an issue for it" : `created ${created.get(name)}, inside its ${NEW_REPO_WINDOW_HOURS} hour grace window: red after it`, createdAt: created.get(name) } : {});
  const out = [];
  for (const r of repos) {
    if (r.archived || abouts.has(r.name)) continue;
    out.push({ id: `unregistered:about:${r.name}`, status: status(r.name), ...pendingNote(r.name), ...(status(r.name) === "unregistered-pending" && !pr ? { creator: await creatorOf(r.name) } : {}), problems: [`ourostack/${r.name} has no github-about entry in brand/surfaces.json`], fix: "Add an about:<repo> entry with its family (home, ouroboros, desk, ouro-ui, apps, tools or labs) and homepage." });
  }
  for (const r of repos) {
    if (r.name in (registry.excluded ?? {}) || r.archived) continue;
    const missing = [!readmes.has(r.name) && "README", !socials.has(r.name) && "social preview"].filter(Boolean);
    if (missing.length)
      out.push({
        id: `unregistered:${r.name}`,
        status: status(r.name),
        ...pendingNote(r.name),
        ...(status(r.name) === "unregistered-pending" && !pr ? { creator: await creatorOf(r.name) } : {}),
        problems: [`ourostack/${r.name} has no ${missing.join(" or ")} entry in brand/surfaces.json`],
        fix: "Add it to brand/surfaces.json (draw its header with the prompt chain in brand/provenance.json), or list it under excluded with the reason.",
      });
  }
  return out;
}

// ---------- canonical bytes: main serves what provenance records ----------
async function canonical() {
  const used = new Set();
  for (const s of registry.surfaces) {
    for (const k of ["header", "image", "mark"]) if (s[k]) used.add(s[k]);
    for (const u of s.uses ?? []) used.add(u);
  }
  const problems = [];
  await Promise.all(
    [...used].map(async (p) => {
      const local = sha(readFileSync(join(BRAND, p)));
      if (local !== asset(p).sha256) problems.push(`brand/${p} on disk does not match provenance.json`);
      // BRAND_REF lets a pull request check its own commit instead of main; BRAND_COMMIT pins a push's audit to its
      // commit, because main's raw URL is CDN-cached for minutes after the merge (brand/tools/canonical.mjs).
      const ref = process.env.BRAND_REF || process.env.BRAND_COMMIT;
      const live = await sameBytes(canonicalUrl(registry.canonicalRaw, p, ref), p);
      if (live) problems.push(live);
    }),
  );
  return { id: "canonical:brand", kind: "canonical", status: problems.length ? "stale" : "current", problems, fix: "Commit the file and its provenance entry together, then let main serve them (python3 brand/tools/derive.py --check)." };
}

// ---------- masters: every derived file comes from its source's current bytes ----------
// A redrawn header needs a new master (upscale.py), and everything cut from a header or a master needs cutting
// again, or it shows the old drawing. A site width wider than the header (scenes/ above 1536 px, phone/ above 768 px)
// must come from the scene's 4x master: stretched from the header, it is blurry. A file made from two sources
// (alsoFrom: a sky, the day master a nightFromDay night master is built on, or the flattened day a nightFromFlatDay
// night master is built on; lightsFrom: a night-light mask; figuresFrom: a figure registry used by
// nightFigureCorrection) is stale when any of them changes.
function masters() {
  const problems = [];
  const fixes = new Set();
  const shaOf = new Map();
  const current = (file) => {
    if (!shaOf.has(file)) {
      try {
        shaOf.set(file, sha(readFileSync(join(BRAND, file))));
      } catch {
        shaOf.set(file, "missing");
      }
    }
    return shaOf.get(file);
  };
  const sceneOf = (file) => file.replace(/^[^/]+\//, "").replace(/(-\d+)?\.\w+$/, "");
  for (const e of provenance.values()) {
    const from = e.derivedFrom;
    if (!from?.file) continue;
    for (const src of [from, e.alsoFrom, e.lightsFrom, e.figuresFrom].filter((s) => s?.file)) {
      const have = current(src.file);
      if (have === src.sha256) continue;
      problems.push(
        have === "missing"
          ? `brand/${e.file} was cut from brand/${src.file}, which is not in brand/`
          : `brand/${e.file} was cut from an older brand/${src.file} (sha256 ${src.sha256.slice(0, 12)}, now ${have.slice(0, 12)})`,
      );
      fixes.add(src.file.startsWith("upscaled/") || e.file.startsWith("upscaled/") ? `master:${sceneOf(e.file)}` : `cut:${sceneOf(e.file)}`);
    }
    const width = Number(e.file.match(/-(\d+)\.\w+$/)?.[1]);
    const wide = (e.file.startsWith("scenes/") && width > 1536) || (e.file.startsWith("phone/") && width > 768);
    if (wide && !from.file.startsWith("upscaled/")) {
      problems.push(`brand/${e.file} is wider than its header but was cut from brand/${from.file}, not the scene's 4x master`);
      fixes.add(`master:${sceneOf(e.file)}`);
    }
  }
  // A night built from its day's flattened copy (nightFromFlatDay in crops.json) must name that copy as its master's
  // second source, the copy must be recorded, and a night is built one way only. A night with nightFigureCorrection
  // must also have a figure registry in brand/figures/<day>.json and record it under figuresFrom. A night with a
  // night-light mask (nightLights, on nightFromFlatDay or nightFromDay) must have been built with that mask and mode.
  // A scene's own master must have been built with the esrganMix crops.json sets (default 1, Real-ESRGAN alone).
  const crops = JSON.parse(readFileSync(join(BRAND, "tools", "crops.json"), "utf8"));
  for (const [day, c] of Object.entries(crops)) {
    if (day.startsWith("_") || !c || typeof c !== "object") continue;
    const night = `upscaled/${day}-dark.webp`;
    const m = provenance.get(night);
    if (c.nightFigureCorrection !== undefined && typeof c.nightFigureCorrection !== "boolean") {
      problems.push(`brand/tools/crops.json nightFigureCorrection for ${day} must be a boolean`);
    } else if (c.nightFigureCorrection === true) {
      if (!c.nightFromDay && !c.nightFromFlatDay) {
        problems.push(`brand/tools/crops.json sets nightFigureCorrection without nightFromDay or nightFromFlatDay for ${day}`);
      }
      const reg = `figures/${day}.json`;
      if (current(reg) === "missing") {
        problems.push(`brand/${reg} (${day}'s figure registry, nightFigureCorrection) is missing`);
      }
      if (m && m.figuresFrom?.file !== reg) {
        problems.push(`brand/${night} was not built with brand/${reg} (nightFigureCorrection for ${day})`);
        fixes.add(`master:${day}-dark`);
      }
    } else if (m?.figuresFrom) {
      problems.push(`brand/${night} was built with nightFigureCorrection, which crops.json does not set for ${day}`);
      fixes.add(`master:${day}-dark`);
    }
    const master = `upscaled/${day}.webp`;
    if (provenance.get(master) && (provenance.get(master).esrganMix ?? 1) !== (c.esrganMix ?? 1)) {
      problems.push(`brand/${master} was not built with esrganMix ${c.esrganMix ?? 1} (crops.json for ${day})`);
      fixes.add(`master:${day}`);
    }
    if (!c.nightFromFlatDay && !(c.nightFromDay && c.nightLights)) continue;
    const flat = c.nightFromFlatDay;
    if (flat && c.nightFromDay) problems.push(`brand/tools/crops.json sets both nightFromDay and nightFromFlatDay for ${day}`);
    if (flat && !provenance.has(flat)) problems.push(`brand/${flat} (${day}'s flattened day, nightFromFlatDay) has no provenance entry`);
    if (c.nightLights && !provenance.has(c.nightLights)) problems.push(`brand/${c.nightLights} (${day}'s night-light mask) has no provenance entry`);
    if (c.nightLights && provenance.get(night) && provenance.get(night).lightsFrom?.file !== c.nightLights) {
      problems.push(`brand/${night} was not built with brand/${c.nightLights} (nightLights for ${day})`);
      fixes.add(`master:${day}-dark`);
    }
    if (c.nightLights && provenance.get(night)?.lightsFrom && (provenance.get(night).lightsFrom.mode ?? "header") !== (c.nightLightsMode ?? "header")) {
      problems.push(`brand/${night} was not built with nightLightsMode ${c.nightLightsMode ?? "header"} (crops.json for ${day})`);
      fixes.add(`master:${day}-dark`);
    }
    if (flat && m && m.alsoFrom?.file !== flat) {
      problems.push(`brand/${night} was not built from brand/${flat} (nightFromFlatDay for ${day}); it names ${m.alsoFrom?.file ? `brand/${m.alsoFrom.file}` : "no second source"}`);
      fixes.add(`master:${day}-dark`);
    }
  }
  // A night scene (<scene>-dark) carries every width its day twin has, so a site never falls back to a blurrier
  // night file, or to the day art, where the day art is sharp.
  for (const folder of ["phone", "scenes"]) {
    const widths = new Map();
    for (const name of readdirSync(join(BRAND, folder))) {
      const m = name.match(/^(.+)-(\d+)\.\w+$/);
      if (!m) continue;
      if (!widths.has(m[1])) widths.set(m[1], new Set());
      widths.get(m[1]).add(Number(m[2]));
    }
    for (const [scene, have] of widths) {
      if (!scene.endsWith("-dark")) continue;
      const day = widths.get(scene.slice(0, -"-dark".length));
      const missing = [...(day ?? [])].filter((w) => !have.has(w)).sort((x, y) => x - y);
      if (!missing.length) continue;
      problems.push(`brand/${folder}/${scene} has no ${missing.join(", ")} px file, which its day twin has`);
      fixes.add(`night:${scene}`);
    }
  }
  const named = (kind) => [...fixes].filter((f) => f.startsWith(kind)).map((f) => f.slice(kind.length));
  const steps = [];
  if (named("master:").length) steps.push(`for ${named("master:").join(" ")}: run python3 brand/tools/upscale.py <scene> when its master is missing or older than its header, then cut what comes from it again (derive.py <scene> for a scene in crops.json, derive_wide.py and derive_night_phone.py <scene> for a night scene)`);
  if (named("night:").length) steps.push(`for ${named("night:").join(" ")}: cut the missing widths from the night master (python3 brand/tools/derive.py <scene> --only 'phone/<scene>-<width>.*', or derive_wide.py <scene> for scenes/)`);
  if (named("cut:").length) steps.push(`for ${named("cut:").join(" ")}: cut the named files again from the current header (python3 brand/tools/derive.py <scene> --only '<file glob>')`);
  return {
    id: "masters:brand",
    kind: "masters",
    status: problems.length ? "stale" : "current",
    problems,
    fix: steps.length ? `${steps.join("; ")}. Then sync the sites that copy them.` : "",
  };
}

// ---------- run ----------
// When the newest brand art reached main: every art change updates provenance.json in the same commit.
let lastMerge;
function lastBrandMerge() {
  lastMerge ??= ghJson(`/repos/${registry.org}/.github/commits?sha=main&path=brand/provenance.json&per_page=1`)
    .then((c) => (c[0]?.commit.committer.date ? new Date(c[0].commit.committer.date) : null))
    .catch(() => null);
  return lastMerge;
}
const results = [];
let envError = null;
async function run(s) {
  if (!s.id.startsWith(only)) return;
  if (originOverride && s.id !== only) return;
  try {
    const r = await checks[s.kind](s);
    let status = r.problems.length ? "stale" : "current";
    if (status === "stale" && s.held) status = "held";
    if (status === "stale" && r.waiting) status = "waiting";
    let pending;
    if (status === "stale") {
      pending = pendingFor({ id: s.id, autoSync: registry.autoSync, kind: s.kind, problems: r.problems, mergedAt: await lastBrandMerge(), live: !originOverride && !process.env.BRAND_REF });
      if (pending) status = "pending";
    }
    let afterMerge;
    if (status === "stale") {
      afterMerge = afterMergeFor({ id: s.id, autoSync: registry.autoSync, kind: s.kind, problems: r.problems, pr: !originOverride && !!process.env.BRAND_REF });
      if (afterMerge) status = "after-merge";
    }
    if (status === "stale" && needsUploadFor({ id: s.id, autoSync: registry.autoSync, kind: s.kind, problems: r.problems, live: !originOverride && !process.env.BRAND_REF })) status = "needs-upload";
    if (status === "current" && r.manual) status = "manual";
    results.push({ id: s.id, kind: s.kind, status, problems: r.problems, ...(r.pages ? { pages: r.pages } : {}), ...(r.shipped !== undefined ? { shipped: r.shipped } : {}), ...(status === "held" ? { reason: s.held } : {}), ...(status === "pending" ? { reason: `brand art merged ${pending.ageMinutes} min ago; stale after ${pending.minutes} min if its sync has not landed` } : {}), ...(status === "after-merge" ? { reason: `only the merge can update it: its sync starts after this lands; the post-merge audit files an issue if it has not converged ${afterMerge.minutes} min later` } : {}), ...(status === "needs-upload" ? { reason: "Shepherd's brand social previews job has not uploaded it: run node brand/tools/upload-social-previews.mjs from a machine with a signed-in browser (the convergence issue carries it)" } : {}), ...(status === "manual" ? { reason: r.manual } : {}), ...(status === "current" ? {} : { fix: r.fix }) });
  } catch (err) {
    if (!(err instanceof EnvError)) throw err;
    envError ??= err.message;
    results.push({ id: s.id, kind: s.kind, status: "unchecked", problems: [err.message], fix: GH ? "Retry; check network access to the named host." : "Set GH_TOKEN (or sign in with `gh auth login`) and rerun." });
  }
}
await Promise.all(registry.surfaces.map(run));
if ("canonical:brand".startsWith(only) || only === "") results.push(await canonical().catch((e) => ({ id: "canonical:brand", kind: "canonical", status: "unchecked", problems: [e.message] })));
if ("masters:brand".startsWith(only) || only === "") results.push(masters());
if (only === "" || "unregistered:".startsWith(only)) results.push(...(await coverage().catch((e) => [{ id: "unregistered:?", status: "unchecked", problems: [e.message], fix: "Set GH_TOKEN and rerun." }])));
results.sort((a, b) => a.id.localeCompare(b.id));

const count = (st) => results.filter((r) => r.status === st).length;
const summary = { current: count("current"), stale: count("stale"), unregistered: count("unregistered"), "unregistered-pending": count("unregistered-pending"), held: count("held"), waiting: count("waiting"), pending: count("pending"), "after-merge": count("after-merge"), "needs-upload": count("needs-upload"), manual: count("manual"), unchecked: count("unchecked") };
const failed = summary.stale + summary.unregistered > 0;
const exit = failed ? 1 : summary.unchecked ? 3 : 0;

if (format === "json") {
  process.stdout.write(JSON.stringify({ ok: exit === 0, summary, items: results, count: results.length }, null, 2) + "\n");
} else {
  const color = process.stdout.isTTY && !process.env.NO_COLOR;
  const c = (code, t) => (color ? `\x1b[${code}m${t}\x1b[0m` : t);
  const mark = { current: c(32, "●"), stale: c(31, "✖"), unregistered: c(31, "✖"), "unregistered-pending": c(33, "▲"), held: c(33, "▲"), waiting: c(33, "▲"), pending: c(33, "▲"), "after-merge": c(33, "▲"), "needs-upload": c(33, "▲"), manual: c(33, "▲"), unchecked: c(31, "?") };
  process.stdout.write(`BRAND AUDIT  ${registry.surfaces.length} surfaces in brand/surfaces.json\n\n`);
  for (const r of results) {
    const extra = r.pages ? c(2, ` (${r.pages} pages)`) : "";
    process.stdout.write(`${mark[r.status]} ${r.status.padEnd(12)} ${r.id}${extra}\n`);
    if (r.status !== "current") {
      for (const p of r.problems.slice(0, 12)) process.stdout.write(`    ${p}\n`);
      if (r.problems.length > 12) process.stdout.write(`    … ${r.problems.length - 12} more (--format json lists all)\n`);
      if (r.reason) process.stdout.write(c(2, `    ${r.status}: ${r.reason}\n`));
      if (r.fix) process.stdout.write(c(2, `    fix: ${r.fix}\n`));
    }
  }
  process.stdout.write(`\n${Object.entries(summary).filter(([, n]) => n).map(([k, n]) => `${n} ${k}`).join(", ")}\n`);
  process.stdout.write(exit === 0 ? c(32, "Every surface carries the brand.\n") : exit === 1 ? c(31, "Stale surfaces above. A branding update is done only when this is green.\n") : c(31, `Some surfaces could not be checked: ${envError}\n`));
}
exitAfterFlush(exit);
