import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { main, TITLE } from "../check.mjs";

const dir = mkdtempSync(join(tmpdir(), "signing-expiry-test-"));
after(() => rmSync(dir, { recursive: true }));
const openssl = (...args) => execFileSync("openssl", args, { cwd: dir, stdio: "ignore" });
// A signing certificate that lasts 90 days, bundled with a CA that lasts 10 days, as Apple's intermediate rides along.
openssl("req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", "ca.key", "-out", "ca.pem", "-days", "10", "-subj", "/CN=Test CA");
openssl("req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", "leaf.key", "-out", "leaf.pem", "-days", "90", "-subj", "/CN=Developer ID Application: Test");
openssl("pkcs12", "-export", "-inkey", "leaf.key", "-in", "leaf.pem", "-certfile", "ca.pem", "-passout", "pass:made-up", "-out", "c.p12");
const secrets = { CERTIFICATE_BASE64: readFileSync(join(dir, "c.p12")).toString("base64"), CERTIFICATE_PASSWORD: "made-up", REPO: "o/r" };

function run({ env = secrets, inDays = 0, open = [] } = {}) {
  const calls = [], lines = [];
  const gh = (...args) => { calls.push(args); return args[1] === "list" ? JSON.stringify(open) : ""; };
  const code = main(env, { now: new Date(Date.now() + inDays * 86400000), log: (l) => lines.push(l), gh });
  return { code, out: lines.join("\n"), calls: calls.filter((c) => c[1] !== "list") };
}

test("far from expiry it passes, reads the signing certificate and not the CA, and opens nothing", () => {
  const r = run();
  assert.equal(r.code, 0);
  assert.match(r.out, /^Developer ID Application: Test, serial \w+, expires \d{4}-\d\d-\d\d \((89|90) days/);
  assert.deepEqual(r.calls, []);
});

test("near expiry it fails and opens one issue that says how to renew", () => {
  const r = run({ inDays: 40 });
  assert.equal(r.code, 1);
  assert.equal(r.calls.length, 1);
  assert.equal(r.calls[0][1], "create");
  assert.match(r.calls[0].join(" "), /README\.md#renewing/);
});

test("the next run updates that issue instead of opening another", () => {
  const r = run({ inDays: 100, open: [{ number: 7, title: TITLE }] });
  assert.equal(r.code, 1);
  assert.match(r.out, /expired/);
  assert.deepEqual(r.calls.map((c) => c.slice(1, 3)), [["edit", "7"]]);
});

test("once renewed it closes the issue, and leaves other issues alone", () => {
  assert.deepEqual(run({ open: [{ number: 7, title: TITLE }] }).calls.map((c) => c.slice(1, 3)), [["close", "7"]]);
  assert.deepEqual(run({ open: [{ number: 8, title: "Another" }] }).calls, []);
});

test("a missing secret or a password that doesn't match fails, and never prints the secret", () => {
  assert.match(run({ env: { REPO: "o/r" } }).out, /not set/);
  const r = run({ env: { ...secrets, CERTIFICATE_PASSWORD: "wrong-one" } });
  assert.equal(r.code, 1);
  assert.match(r.out, /does not open with its password/);
  assert.doesNotMatch(r.out + JSON.stringify(r.calls), /wrong-one/);
});
