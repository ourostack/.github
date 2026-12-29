#!/usr/bin/env node
// Points an npm lockfile's packages back at the public registry and keeps every version. Each address
// and checksum comes from the registry's own record of that version, and a package with an old checksum that isn't
// the public one stops the whole fix.
//
//   node tools/lockfiles/fix.mjs <package-lock.json>
import { readFileSync, writeFileSync } from "node:fs";
import { basename } from "node:path";
import { pathToFileURL } from "node:url";
import { elsewhere } from "./check.mjs";

async function published(name, version) {
  const res = await fetch(`https://registry.npmjs.org/${name.replace("/", "%2f")}/${version}`);
  if (!res.ok) throw new Error(`${name}@${version}: the public registry answered HTTP ${res.status}`);
  return (await res.json()).dist;
}

export async function fix(text, lookUp = published) {
  const lock = JSON.parse(text);
  if (lock.lockfileVersion !== 3) throw new Error("this only fixes lockfile version 3; run `npm install --package-lock-only --lockfile-version 3` first");
  const bad = new Set(elsewhere("package-lock.json", text).map(({ address }) => address));
  let fixed = 0;
  for (const [path, entry] of Object.entries(lock.packages)) {
    if (!bad.has(entry.resolved)) continue;
    const name = entry.name ?? path.replace(/^.*node_modules\//, "");
    const dist = await lookUp(name, entry.version);
    const sha1 = `sha1-${Buffer.from(dist.shasum, "hex").toString("base64")}`;
    const known = [sha1, ...dist.integrity.split(" ")];
    if (!entry.integrity || !entry.integrity.split(" ").every((sum) => known.includes(sum))) throw new Error(`${name}@${entry.version}: the lockfile's checksum isn't the public registry's, so it may be a different package`);
    entry.resolved = dist.tarball;
    entry.integrity = dist.integrity;
    fixed++;
  }
  const indent = text.match(/^\{\r?\n([ \t]+)/)?.[1] ?? "  ";
  const written = JSON.stringify(lock, null, indent) + (text.endsWith("\n") ? "\n" : "");
  return { fixed, text: text.includes("\r\n") ? written.replaceAll("\n", "\r\n") : written };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const path = process.argv[2];
  if (!/^(package-lock|npm-shrinkwrap)\.json$/.test(basename(path ?? ""))) {
    console.error("usage: node tools/lockfiles/fix.mjs <package-lock.json>");
    process.exit(2);
  }
  const { fixed, text } = await fix(readFileSync(path, "utf8"));
  if (fixed) writeFileSync(path, text);
  console.log(`${path}: ${fixed} ${fixed === 1 ? "package" : "packages"} pointed at the public registry`);
}
