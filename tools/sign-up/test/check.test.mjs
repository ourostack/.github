import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { FILE, check, hasTest, makesAccounts } from "../check.mjs";

const TABLE = { "api/migrations/0001.sql": "CREATE TABLE accounts (id TEXT PRIMARY KEY);" };
const TESTS = { "api/test/sign-up.test.ts": 'it("needs a proof", () => {});\nit.skip("is limited", () => {});\n// it("tells old builds", () => {});\n' };
const proven = { test: "api/test/sign-up.test.ts", named: "needs a proof" };
const full = { proof: proven, limits: proven, "daily-limit": { "not-needed": "Nothing here costs money." }, "old-builds": proven, "real-app": { issue: "https://github.com/example/app/issues/1" }, "nobody-locked-out": proven };

function repo(t, files) {
  const root = mkdtempSync(join(tmpdir(), "sign-up-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), typeof text === "string" ? text : JSON.stringify(text));
  }
  execFileSync("git", ["-C", root, "init", "-q"]);
  execFileSync("git", ["-C", root, "add", "-A"]);
  return root;
}
const open = async () => "open";
const withFile = (t, said) => repo(t, { ...TABLE, ...TESTS, [FILE]: said });

test("an app without accounts needs nothing", async (t) => {
  assert.deepEqual(await check(repo(t, { "src/index.ts": "export const users = 3;", "docs/a.sql": TABLE["api/migrations/0001.sql"], "store/people_test.go": TABLE["api/migrations/0001.sql"] }), open), []);
});

test("an app that makes accounts and says nothing fails", async (t) => {
  const wrong = await check(repo(t, TABLE), open);
  assert.equal(wrong.length, 1);
  assert.match(wrong[0], /api\/migrations\/0001\.sql/);
});

test("it passes when each protection has a test, an open issue or a reason", async (t) => {
  assert.deepEqual(await check(withFile(t, full), open), []);
});

test("it names each protection that's missing", async (t) => {
  for (const name of Object.keys(full)) {
    const { [name]: _, ...rest } = full;
    const wrong = await check(withFile(t, rest), open);
    assert.equal(wrong.length, 1);
    assert.ok(wrong[0].startsWith(`${name}: missing`), wrong[0]);
  }
});

test("a test that isn't there, is skipped or is commented out proves nothing", async (t) => {
  for (const [named, file] of [["is limited"], ["tells old builds"], ["made up"], [undefined], ["needs a proof", "api/test/gone.test.ts"]]) {
    const wrong = await check(withFile(t, { ...full, limits: { test: file ?? proven.test, named } }), open);
    assert.equal(wrong.length, 1, named);
  }
});

test("an issue has to be open", async (t) => {
  for (const state of ["closed", "missing"]) assert.equal((await check(withFile(t, full), async () => state)).length, 1);
});

test("an app can't do without proof, limits or letting people in", async (t) => {
  for (const name of ["proof", "limits", "nobody-locked-out"]) {
    assert.match((await check(withFile(t, { ...full, [name]: { "not-needed": "Later." } }), open)).join(), /needs this one/);
  }
});

test("nobody can be locked out by an App Attest that isn't there", async (t) => {
  const none = { "not-needed": "There's no Apple app." };
  assert.deepEqual(await check(withFile(t, { ...full, "real-app": none, "nobody-locked-out": none }), open), []);
});

test("a repository whose code only looks like it says so alone", async (t) => {
  assert.deepEqual(await check(withFile(t, { "no-accounts": "These are Apple's accounts, read from a file." }), open), []);
  assert.equal((await check(withFile(t, { "no-accounts": "None.", proof: proven }), open)).length, 1);
  assert.equal((await check(withFile(t, { "no-accounts": "" }), open)).length, 1);
});

test("it knows accounts made with SQL, Prisma and Drizzle", () => {
  for (const text of ['CREATE TABLE IF NOT EXISTS "users" (id)', "INSERT INTO accounts (id) VALUES (?1)", "INSERT OR IGNORE INTO users VALUES (1)", "CREATE TABLE public.users (id int)", 'INSERT INTO "public"."accounts" (id)', "model User {\n id String\n}", "await db.user.create({ data })", 'sqliteTable("users", {})']) assert.ok(makesAccounts(text), text);
  for (const text of ["CREATE TABLE user_settings (id)", "INSERT INTO accounts_seen (id)", "const users = []", "class User {}"]) assert.ok(!makesAccounts(text), text);
});

test("a test switched off where it's written proves nothing", () => {
  for (const [source, name] of [
    ['test("a b", { skip: true }, () => {})', "a b"], ['/* old\ntest("a b", () => {})\n*/', "a b"], ['@Test("a b", .disabled("x")) func c() {}', "a b"],
    ['@Test(.disabled("x")) func aB() {}', "aB"], ["@pytest.mark.skip\ndef test_a():", "test_a"],
  ]) assert.ok(!hasTest(source, name), source);
  assert.ok(hasTest('test("a b", () => { skip(); })', "a b"));
});

test("it finds tests written in Swift, Go and Python too, and names with quotes in them", () => {
  assert.ok(hasTest('@Test("a b") func c() {}', "a b"));
  assert.ok(hasTest('t.Run("a b", func(t *testing.T) {', "a b"));
  assert.ok(hasTest("it('it\\'s limited', () => {})", "it's limited"));
  assert.ok(hasTest("@Test func nobodyWithoutAProof() async {}", "nobodyWithoutAProof"));
  assert.ok(hasTest("def test_limits(client):", "test_limits"));
  assert.ok(!hasTest("// func gone() {}", "gone"));
});

test("the command fails with where to read more", (t) => {
  const run = spawnSync(process.execPath, [fileURLToPath(new URL("../check.mjs", import.meta.url)), repo(t, TABLE)], { encoding: "utf8" });
  assert.equal(run.status, 1);
  assert.match(run.stdout, /agents\/sign-up-protections\.md/);
});
