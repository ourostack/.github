#!/usr/bin/env node
// Fails when text bound for a public repository holds what looks like a real phone number or a real place's coordinates.
// It needs no list of real ones: a phone number passes only if it is a made-up one (555 as the area code or exchange, or
// a range a regulator sets aside for fiction), and coordinates pass only if made-up.txt lists them.
//
//   node check.mjs --text < body.txt     a pull request's title and body, or any text on stdin
//   node check.mjs <base>...<head>       the lines that range adds, and its commit messages, in the current repository
//   node check.mjs --tree                every tracked text file in the current repository
//
// It says where each one is and never prints it, so the log repeats nothing.
import { execFileSync } from "node:child_process";
import { readFileSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));

/** The coordinate pairs in made-up.txt, as "lat,lon"; `#` starts a comment. */
export const readMadeUp = (file = join(here, "made-up.txt")) =>
  new Set(readFileSync(file, "utf8").split("\n").map((line) => line.replace(/#.*/, "").replace(/\s/g, "")).filter(Boolean));

// Ofcom's drama numbers (+44 7700 900xxx, +44 20 7946 0xxx) and ACMA's (+61 491 570 xxx) are never given to a person.
const FICTION = /^(?:447700900\d{3}|442079460\d{3}|61491570\d{3})$/;
const northAmerican = (digits) => /^1?[2-9]\d{2}[2-9]\d{6}$/.test(digits);
// The largest 32-bit numbers have ten digits and turn up in tests.
const EDGE = new Set(["2147483647", "2147483648", "4294967295", "4294967296"]);
const madeUpPhone = (digits) => /^1?(?:555\d{7}|\d{3}555\d{4})$/.test(digits) || FICTION.test(digits) || EDGE.has(digits);

// "+1 973 ...", "(973) 508-..." and "973-508-...": written as a phone number.
const WRITTEN = /(?<![\w.+-])(?:\+[1-9](?:[ .()-]{0,2}\d){9,14}|\(\d{3}\) ?\d{3}[ .-]\d{4}|(?:1[ .-])?\d{3}([.-])\d{3}\1\d{4})(?![\w-]|\.\d)/g;
// Ten bare digits are more often an id than a phone number, so they count only on a line that says what they are.
const BARE = /(?<![\w.+-])1?[2-9]\d{2}[2-9]\d{6}(?![\w-]|\.\d)/g;
const PHONE_WORDS = /phone|mobile|\bcell\b|\bsms\b|imessage|handle|caller|\bcall(?:ed|ing)?\b|\btel\b|provider.public.id/i;

const PAIR = /(?<![\w.-]|\d\s*,\s*)(-?\d{1,2}\.\d{4,})\s*,\s*(-?\d{1,3}\.\d{4,})(?![\w.]|\s*,\s*-?\d)/g;
// Four decimals is a building; two is a town, which counts only on a line that says it is a place.
const TOWN = /(?<![\w.-]|\d\s*,\s*)(-?\d{1,2}\.\d{2,})\s*,\s*(-?\d{1,3}\.\d{2,})(?![\w.]|\s*,\s*-?\d)/g;
const PLACE_WORDS = /shared location|coordinates|\bgps\b|find ?my|whereabouts|\blat(?:itude)?\b.*\blo?ng?(?:itude)?\b/i;
const LABELLED = /\b(lat|latitude|lon|lng|long|longitude)["']?\s*[:=(]\s*(-?\d{1,3}\.\d{4,})/gi;

/** What `line` holds that looks real: "phone number", "coordinates", both or neither. */
export function findIn(line, madeUp) {
  const found = new Set();
  for (const [text] of line.matchAll(WRITTEN)) {
    const digits = text.replace(/\D/g, "");
    if (((text.startsWith("+") && !digits.startsWith("1")) || northAmerican(digits)) && !madeUpPhone(digits)) found.add("phone number");
  }
  if (PHONE_WORDS.test(line)) for (const [digits] of line.matchAll(BARE)) if (!madeUpPhone(digits)) found.add("phone number");
  for (const [, lat, lon] of line.matchAll(PLACE_WORDS.test(line) ? TOWN : PAIR)) {
    if (Math.abs(lat) <= 90 && Math.abs(lon) <= 180 && !madeUp.has(`${lat},${lon}`)) found.add("coordinates");
  }
  const halves = new Set([...madeUp].flatMap((pair) => pair.split(",")));
  for (const [, , value] of line.matchAll(LABELLED)) if (!halves.has(value)) found.add("coordinates");
  return [...found];
}

/** The files and lines a unified diff with no context adds: [{ file, line, text }]. */
export function addedLines(diff) {
  const out = [];
  let file = "", line = 0, inHunk = false;
  for (const row of diff.split("\n")) {
    if (row.startsWith("diff --git ")) inHunk = false;
    else if (!inHunk && row.startsWith("+++ ")) file = row.slice(4).replace(/^b\/|\t$/g, "");
    else if (row.startsWith("@@ ")) { inHunk = true; line = Number(/\+(\d+)/.exec(row)[1]); }
    else if (inHunk && row.startsWith("+")) out.push({ file, line: line++, text: row.slice(1) });
  }
  return out;
}

// Drawings are lists of coordinates that are no place on earth, and lock files are lists of hashes.
const SKIP = /\.(?:svg|lock|map|min\.js)$|(?:^|\/)(?:package-lock\.json|Cargo\.lock)$/;
const git = (...args) => execFileSync("git", args, { encoding: "utf8", maxBuffer: 1 << 30 });

function report(hits, madeUpFile) {
  for (const { where, kinds } of hits) console.error(`::error${where.file ? ` file=${where.file},line=${where.line}` : ""}::${where.name} holds what looks like ${kinds.map((kind) => (kind === "coordinates" ? "a real place's coordinates" : "a real phone number")).join(" and ")}. This repository is public. Use a 555 number, or coordinates from ${madeUpFile}.`);
  return hits.length ? 1 : 0;
}

function main([mode]) {
  const madeUp = readMadeUp();
  const list = "https://github.com/ourostack/.github/blob/main/tools/private-details/made-up.txt";
  const scan = (rows) => rows.map(({ text, ...where }) => ({ where, kinds: findIn(text, madeUp) })).filter(({ kinds }) => kinds.length);
  const lines = (text, name) => text.split("\n").map((row, index) => ({ text: row, name: `${name} line ${index + 1}` }));
  const inFile = ({ file, line, text }) => ({ file, line, text, name: `${file} line ${line}` });
  if (mode === "--text") return report(scan(lines(readFileSync(0, "utf8"), "The text")), list);
  if (mode === "--tree") {
    const rows = git("grep", "-nIz", "-e", "[0-9][0-9][0-9]", "--", ".").split("\n").filter(Boolean).map((row) => {
      const [file, line, ...text] = row.split("\0");
      return { file, line: Number(line), text: text.join("\0") };
    });
    return report(scan(rows.filter(({ file }) => !SKIP.test(file)).map(inFile)), list);
  }
  if (mode?.includes("...")) {
    const added = addedLines(git("-c", "core.quotepath=off", "diff", "--unified=0", "--no-color", "--no-ext-diff", mode)).filter(({ file }) => !SKIP.test(file)).map(inFile);
    const messages = git("log", "--format=%H%x00%B%x01", mode.replace("...", "..")).split("\x01").map((entry) => entry.trim()).filter(Boolean).flatMap((entry) => {
      const [sha, message = ""] = entry.split("\0");
      return lines(message, `Commit ${sha.slice(0, 12)}'s message`);
    });
    return report(scan([...added, ...messages]), list);
  }
  console.error("usage: check.mjs --text < text | check.mjs <base>...<head> | check.mjs --tree");
  return 2;
}

// Through a symlink the two paths differ, and comparing them unresolved would run nothing and pass.
if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) process.exit(main(process.argv.slice(2)));
