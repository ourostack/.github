#!/usr/bin/env node
// Read-only scan of one repository; this does not create or update issues.
import { readFileSync, writeFileSync, renameSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { makeGet } from "./red-main.mjs";
import { readRecords } from "./slow-steps-read.mjs";
import { detect } from "./slow-steps.mjs";

export async function scan(repo, now, get, cache = {}, onCache = () => {}) {
  if (!/^[A-Za-z0-9][A-Za-z0-9-]*\/[A-Za-z0-9_.-]+$/.test(repo) || [".", ".."].includes(repo.split("/")[1])) {
    throw new Error("Expected an owner/repository");
  }
  if (!Number.isFinite(now)) throw new Error("Invalid end time");
  const records = await readRecords(repo, now, get, cache, onCache);
  return detect(records, now);
}

export async function main(args = process.argv.slice(2)) {
  const usage = "Usage: node tools/red-main/slow-steps-scan.mjs owner/repository [--until ISO-DATE] [--cache FILE]";
  const repo = args.shift();
  let now = Date.now();
  let file;
  while (args.length) {
    const option = args.shift();
    const value = args.shift();
    if (!value) throw new Error(usage);
    if (option === "--until") now = Date.parse(value);
    else if (option === "--cache") file = value;
    else throw new Error(usage);
  }
  if (!repo) throw new Error(usage);
  let cache = {};
  if (file) {
    try { cache = JSON.parse(readFileSync(file, "utf8")); }
    catch (error) { if (error.code !== "ENOENT") throw error; }
  }
  const save = () => {
    if (!file) return;
    writeFileSync(`${file}.tmp`, JSON.stringify(cache));
    renameSync(`${file}.tmp`, file);
  };
  const read = makeGet();
  const get = async (path) => {
    if (read.calls.total >= 500) throw new Error("Stopped at 500 reads; resume with the same cache");
    return read(path);
  };
  try {
    const found = await scan(repo, now, get, cache, save);
    console.log(JSON.stringify({ repo, until: new Date(now).toISOString(), reads: read.calls.total, incidents: found }, null, 2));
  } finally {
    save();
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  main().catch((error) => { console.error(error.message); process.exitCode = 1; });
}
