// Settles the conflicts in one commit's merge onto another that have only one sensible answer, or says it can't. It knows nothing of what
// the code means, so what it makes has to compile and pass its tests before anybody uses it: of 42 real ones, 9 didn't compile and 2 failed
// a test (Ouroboros 1-1, ourostack/.github#1403, drops in ourostack/ouroboros since 27 December 2026; measured).
//
// Each file is merged twice, by mergiraf, which reads the code's structure, and by git. For each conflict that leaves:
// 1. one side is the other's, or unchanged: take the one that changed
// 2. both changed the same lines in different words: take both changes, unless they touch
// 3. both added lines at the same place: keep both, main's first
// Anything else, in any file, and nothing is settled.
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const HUNK = /^<<<<<<< [^\n]*\n([^]*?)^\|\|\|\|\|\|\| [^\n]*\n([^]*?)^=======\n([^]*?)^>>>>>>> [^\n]*\n/gm;
const LEFT = /^(<<<<<<<|\|\|\|\|\|\|\||>>>>>>>) /m;
const MERGE_MS = 60_000;

function run(command, args, options = {}) {
  const done = spawnSync(command, args, { encoding: "utf8", maxBuffer: 1 << 28, timeout: MERGE_MS, ...options });
  if (done.error) throw done.error;
  return done;
}

// Runs `merge` on the three texts as files.
function onFiles(texts, merge) {
  const dir = mkdtempSync(join(tmpdir(), "settle-"));
  try {
    const paths = texts.map((text, i) => join(dir, ["base", "ours", "theirs"][i]));
    paths.forEach((path, i) => writeFileSync(path, texts[i]));
    return merge(...paths);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const NAMES = ["-L", "main", "-L", "base", "-L", "pull request"];
const byGit = (texts) => onFiles(texts, (base, ours, theirs) => run("git", ["merge-file", "-p", "--diff3", "--diff-algorithm=histogram", ...NAMES, ours, base, theirs]));
const byStructure = (texts, path, mergiraf) => onFiles(texts, (base, ours, theirs) =>
  run(mergiraf, ["merge", base, ours, theirs, "-p", path, "-s", "base", "-x", "main", "-y", "pull request", "-t", String(MERGE_MS / 2)]));

// A word a line, so git merges words as it does lines. Changes that touch are a conflict there too.
const toLines = (text) => (text.match(/[\p{L}\p{N}_]+|\s+|[^\p{L}\p{N}_\s]/gu) ?? []).map((word) => `${JSON.stringify(word)}\n`).join("");
const fromLines = (lines) => lines.split("\n").filter(Boolean).map((line) => JSON.parse(line)).join("");

// The text for one conflict, or null.
export function settleHunk([ours, base, theirs]) {
  if (ours === theirs || base === theirs) return ours;
  if (base === ours) return theirs;
  if (!base.trim()) {
    // Whole lines: "use a;" is in "pub use a;" too.
    if (theirs.trim() && `\n${ours}`.includes(`\n${theirs}`)) return ours;
    if (ours.trim() && `\n${theirs}`.includes(`\n${ours}`)) return theirs;
    return ours + theirs;
  }
  const merged = byGit([base, ours, theirs].map(toLines));
  return merged.status === 0 ? fromLines(merged.stdout) : null;
}

// The whole file, or null.
export function settleFile(texts, path, { mergiraf = "mergiraf" } = {}) {
  for (const merge of [byStructure, byGit]) {
    const { status, stdout } = merge(texts, path, mergiraf);
    // Git's status is the number of conflicts, and a negative one (255 here) is an error, as is being stopped.
    if (status === null || status > 127) continue;
    let stuck = false;
    const text = stdout.replace(HUNK, (all, ...sides) => settleHunk(sides.slice(0, 3)) ?? (stuck = true, all));
    if (!stuck && text && !LEFT.test(text)) return text;
  }
  return null;
}

// The tree of `head` merged onto `base` in the repository at `dir`, with what was in conflict settled, or why not.
export function settleTree(dir, base, head, options) {
  const git = (args, more) => run("git", ["-C", dir, ...args], more);
  const must = (args, more) => {
    const done = git(args, more);
    if (done.status !== 0) throw new Error(`git ${args[0]} failed: ${done.stderr.trim()}`);
    return done.stdout;
  };
  const merged = git(["merge-tree", "--write-tree", "-z", base, head]);
  if (merged.status !== 0 && merged.status !== 1) throw new Error(`git merge-tree failed: ${merged.stderr.trim()}`);
  const parts = merged.stdout.split("\0");
  const tree = parts[0].trim();
  if (merged.status === 0) return { tree, paths: [] };
  const files = new Map();
  let i = 1;
  for (; parts[i]; i++) {
    const [, mode, oid, stage, path] = /^(\d+) ([0-9a-f]+) ([123])\t([^]*)$/.exec(parts[i]);
    files.set(path, { ...files.get(path), [stage]: { mode, oid } });
  }
  // Then, for each message: how many paths, the paths, its kind and its words.
  for (i++; parts[i]; ) {
    const kind = parts[i + 1 + Number(parts[i])];
    if (kind?.startsWith("CONFLICT") && kind !== "CONFLICT (contents)") return { why: `${kind.slice(10, -1)} conflict` };
    i += Number(parts[i]) + 3;
  }
  const entries = [];
  for (const [path, sides] of files) {
    if (!sides[1] || !sides[2] || !sides[3]) return { why: `only one side has ${path}` };
    if ([1, 2, 3].some((n) => !sides[n].mode.startsWith("100"))) return { why: `${path} isn't an ordinary file` };
    const texts = [1, 2, 3].map((n) => must(["cat-file", "blob", sides[n].oid]));
    const text = texts.some((t) => t.includes("\0") || t.includes("\uFFFD")) ? null : settleFile(texts, path, options);
    if (text === null) return { why: `a conflict in ${path} has no one answer` };
    const mode = (sides[2].mode === sides[1].mode ? sides[3] : sides[2]).mode;
    entries.push(`${mode} ${must(["hash-object", "-w", "--stdin"], { input: text }).trim()}\t${path}\0`);
  }
  const at = mkdtempSync(join(tmpdir(), "settle-index-"));
  try {
    const env = { ...process.env, GIT_INDEX_FILE: join(at, "index") };
    must(["read-tree", tree], { env });
    must(["update-index", "-z", "--index-info"], { env, input: entries.join("") });
    return { tree: must(["write-tree"], { env }).trim(), paths: [...files.keys()] };
  } finally {
    rmSync(at, { recursive: true, force: true });
  }
}
