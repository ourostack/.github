import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { ISSUE, scan } from "../scan.mjs";

const ACCOUNTS = { "api/migrations/0001.sql": "CREATE TABLE accounts (id TEXT PRIMARY KEY);" };
const FILE = { ".github/sign-up.json": JSON.stringify({ "no-accounts": "They belong to another service." }) };
const CALL = { ".github/workflows/sign-up.yml": "jobs:\n  sign-up:\n    uses: ourostack/.github/.github/workflows/sign-up-reusable.yml@main\n" };
const REPOS = {
  "ourostack/unprotected": ACCOUNTS,
  "ourostack/unchecked": { ...ACCOUNTS, ...FILE },
  "ourostack/covered": { ...ACCOUNTS, ...FILE, ...CALL },
  "ourostack/no-accounts": { "src/index.ts": "export {};" },
};
const listed = (name, over = {}) => ({ full_name: name, archived: false, fork: false, size: 1, ...over });
const get = async (path) => (path.startsWith("/orgs/ourostack/") ? [...Object.keys(REPOS).map((name) => listed(name)), listed("ourostack/a-fork", { fork: true }), listed("ourostack/finished", { archived: true })] : []);

function fetch(name, root) {
  for (const [path, text] of Object.entries(REPOS[name])) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  execFileSync("git", ["-C", root, "init", "-q"]);
  execFileSync("git", ["-C", root, "add", "-A"]);
}

test("it names a repository with accounts and no file, and one whose CI never checks", async () => {
  const { found, unread } = await scan(get, { fetch });
  assert.deepEqual(unread, []);
  assert.deepEqual(found.map(({ repo }) => repo), ["ourostack/unchecked", "ourostack/unprotected"]);
  assert.match(ISSUE.body(found), /ourostack\/unprotected\)\n {2}- This makes accounts/);
});

test("one it can't read is reported, never passed", async () => {
  const { unread } = await scan(get, { fetch: (name, root) => { if (name.endsWith("covered")) throw new Error("no answer"); fetch(name, root); } });
  assert.deepEqual(unread, ["ourostack/covered: no answer"]);
});
