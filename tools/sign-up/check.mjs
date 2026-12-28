#!/usr/bin/env node
// Fails when a repository that makes accounts doesn't say how it protects sign-up (agents/sign-up-protections.md).
//
//   node check.mjs [folder]     the repository there, or here
//
// It looks for code that makes accounts. A repository that has some keeps .github/sign-up.json, which names the test
// that proves each protection, or the open issue for a missing one. It checks that the test is there and the issue is
// open; the repository's own CI runs the tests. What a file says isn't needed is for the reviewer to judge.
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

export const FILE = ".github/sign-up.json";
/** What each protection is, and whether an app can do without it. */
export const PROTECTIONS = {
  proof: { what: "The server makes no account without a proved Apple account, email or phone number." },
  limits: { what: "One address or network can make only so many accounts and ask for so many codes." },
  "daily-limit": { what: "Whatever costs money, such as texts, stops at a daily limit.", optional: true },
  "old-builds": { what: "A build that can't prove who it is gets told in plain words to update.", optional: true },
  "real-app": { what: "On Apple platforms, App Attest shows the server that a request comes from our app.", optional: true },
  "nobody-locked-out": { what: "When App Attest can't run, the person still gets in, and it's counted.", with: "real-app" },
};

const CODE = /\.(?:[cm]?[jt]sx?|sql|prisma|py|rb|go|cs|kt|swift|php|ex|rs)$/i;
const NOT_THE_APP = /(?:^|\/)(?:node_modules|vendor|dist|build|docs?|examples?|samples?|sample-[^/]*|testdata|fixtures?|evals|__tests__|tests?|spec|e2e|[^/]*Tests)\/|_test\.[^/]+$|(?:^|\/)test_[^/]+$|\.(?:test|spec|stories|d)\.[^/]+$/i;
const TABLE = "(?:users?|accounts?|members?|customers?|profiles?|people|persons?)";
// Postgres can name the schema first: public.users, "public"."users".
const SCHEMA = "(?:[\"'`]?\\w+[\"'`]?\\.)?";
const MAKES_ACCOUNTS = [
  new RegExp(`\\bcreate\\s+table\\s+(?:if\\s+not\\s+exists\\s+)?${SCHEMA}["'\`]?${TABLE}["'\`]?\\s*\\(`, "i"),
  new RegExp(`\\binsert\\s+(?:or\\s+\\w+\\s+)?into\\s+${SCHEMA}["'\`]?${TABLE}["'\`]?[\\s(]`, "i"),
  /^\s*model\s+(?:User|Account|Member|Customer|Profile|Person)\s*\{/m,
  /\.(?:user|account|member|customer)\.(?:create|upsert)\s*\(/,
  /\b(?:pgTable|sqliteTable|mysqlTable)\(\s*["'](?:users?|accounts?|members?|customers?)["']/,
];

export const makesAccounts = (text) => MAKES_ACCOUNTS.some((sign) => sign.test(text));

/** The tracked files whose code makes accounts. */
export function accountFiles(root) {
  const files = execFileSync("git", ["-C", root, "ls-files", "-z"], { encoding: "utf8", maxBuffer: 1 << 28 }).split("\0");
  return files.filter((file) => CODE.test(file) && !NOT_THE_APP.test(file) && existsSync(join(root, file)) && makesAccounts(readFileSync(join(root, file), "utf8")));
}

const words = (value) => typeof value === "string" && value.trim().length > 0;
const escaped = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const CALLED = /(?:\b(?:it|test)(?:\.each\([^]*?\))?|@Test|\bt\.Run)\(\s*(["'`])((?:\\.|(?!\1)[^\\])*)\1([^\n]*)/g;
const OFF = /\b(?:skip|todo|skipif)\b|\.disabled\b|@(?:Disabled|Ignore)\b/i;

/**
 * Whether `source` has a test of that name that isn't switched off where it's written: it("name"), test("name"),
 * t.Run("name"), @Test("name"), or a function called that. A whole suite switched off around it isn't noticed.
 */
export function hasTest(source, name) {
  const live = source.replace(/^\s*\/\*[^]*?\*\//gm, "").replace(/^\s*(?:\/\/|#(?!\[)).*$/gm, "");
  for (const [, , said, rest] of live.matchAll(CALLED)) {
    // What follows the name, up to the test's own body.
    if (said.replace(/\\(.)/g, "$1") === name && !OFF.test(rest.split(/=>|\bfunction\b|\bfunc\b/)[0])) return true;
  }
  // The attributes above it, and before it on its line.
  const written = new RegExp(`((?:^[ \\t]*@.*\\n)*)^(.*)\\b(?:func|def|fun|function)\\s+${escaped(name)}\\s*\\(`, "gm");
  return [...live.matchAll(written)].some(([, above, before]) => !OFF.test(above + before));
}

/** "open", "closed", or "missing" when GitHub has no such issue. Throws when it can't tell. */
async function issueState(url) {
  const [, repo, number] = /^https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/issues\/(\d+)$/.exec(url) ?? [];
  if (!repo) return "missing";
  const token = process.env.GH_TOKEN;
  const ask = () => fetch(`https://api.github.com/repos/${repo}/issues/${number}`, { headers: token ? { authorization: `Bearer ${token}` } : {}, signal: AbortSignal.timeout(15_000) });
  const answer = await ask().then((r) => (r.status >= 500 ? ask() : r), ask);
  if (answer.status === 404 || answer.status === 410) return "missing";
  if (!answer.ok) throw new Error(`GitHub answered ${answer.status} for ${url}`);
  return (await answer.json()).state;
}

/** What's wrong with the repository at `root`, one line each. */
export async function check(root, state = issueState) {
  const makers = accountFiles(root);
  const path = join(root, FILE);
  if (!existsSync(path)) {
    if (!makers.length) return [];
    return [`This makes accounts (${makers.slice(0, 3).join(", ")}${makers.length > 3 ? ", ..." : ""}) and has no ${FILE}, which says how sign-up is protected.`];
  }
  let said;
  try { said = JSON.parse(readFileSync(path, "utf8")); } catch (error) { return [`${FILE} isn't JSON: ${error.message}`]; }
  if (typeof said !== "object" || said === null || Array.isArray(said)) return [`${FILE} isn't an object.`];
  if ("no-accounts" in said) {
    return words(said["no-accounts"]) && Object.keys(said).length === 1 ? [] : [`${FILE}: "no-accounts" says why the code only looks like it makes accounts, and stands alone.`];
  }
  const wrong = Object.keys(said).filter((key) => !(key in PROTECTIONS)).map((key) => `${FILE}: there's no protection called "${key}".`);
  for (const [name, { what, optional: can, with: needs }] of Object.entries(PROTECTIONS)) {
    const optional = can || (needs !== undefined && words(said[needs]?.["not-needed"]));
    const entry = said[name];
    const say = (text) => wrong.push(`${name}: ${text} (${what})`);
    if (entry === undefined) { say("missing."); continue; }
    const kinds = ["test", "issue", "not-needed"].filter((kind) => words(entry?.[kind]));
    if (kinds.length !== 1) { say(`give one of "test" with "named", "issue"${optional ? ', or "not-needed" with why' : ""}.`); continue; }
    if (kinds[0] === "not-needed") {
      if (!optional) say("every app with accounts needs this one.");
    } else if (kinds[0] === "issue") {
      const is = await state(entry.issue);
      if (is === "missing") say(`there's no issue at ${entry.issue}.`);
      else if (is !== "open") say(`${entry.issue} is closed. Name the test that proves it now.`);
    } else if (!existsSync(join(root, entry.test))) say(`there's no ${entry.test}.`);
    else if (!words(entry.named) || !hasTest(readFileSync(join(root, entry.test), "utf8"), entry.named)) say(`${entry.test} has no test that runs named "${entry.named ?? ""}".`);
  }
  return wrong;
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const root = process.argv[2] ?? ".";
  const wrong = await check(root);
  for (const line of wrong) console.log(process.env.GITHUB_ACTIONS ? `::error::${line}` : line);
  if (wrong.length) {
    console.log("What each one means and how to add it: https://github.com/ourostack/.github/blob/main/agents/sign-up-protections.md");
    process.exit(1);
  }
  console.log(existsSync(join(root, FILE)) ? `${FILE} covers every sign-up protection.` : "Nothing here makes accounts.");
}
