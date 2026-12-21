import { test } from "node:test";
import assert from "node:assert/strict";
import { check, redact, run, settle, tail, title } from "./canary.mjs";

const pem = "-----BEGIN PRIVATE KEY-----\nMIGTAgEAMBMGByqGSM49AgEGCCqGSM49AwEHBHkwdwIBAQQg\n-----END PRIVATE KEY-----\n";
const secrets = { TOKEN: "cf-secret-token-123", KEY_BASE64: Buffer.from(pem).toString("base64"), github_token: "ghs_xyz123" };

test("redact cuts out every secret value and the lines of a base64-encoded key", () => {
  const text = `token cf-secret-token-123 failed\n${pem}github ghs_xyz123 ${secrets.KEY_BASE64}`;
  const out = redact(text, secrets);
  for (const leak of ["cf-secret-token-123", "MIGTAgEAMBMGByqGSM49AgEGCCqGSM49AwEHBHkwdwIBAQQg", "ghs_xyz123", secrets.KEY_BASE64]) {
    assert.ok(!out.includes(leak), `leaked ${leak}`);
  }
  assert.match(out, /^token \*\*\* failed/);
});

test("tail keeps the last lines", () => {
  assert.equal(tail("a\nb\nc\n", 2), "b\nc");
});

test("check gives the command the secrets but not the GitHub token, and redacts its output", () => {
  let seen;
  const spawn = (cmd, args, opts) => ((seen = opts.env), { status: 1, stdout: "bad token cf-secret-token-123\n", stderr: "" });
  const r = check({ command: "x", secrets, env: { GH_TOKEN: "t", GITHUB_TOKEN: "t", PATH: "/bin" }, spawn });
  assert.equal(seen.TOKEN, "cf-secret-token-123");
  assert.equal(seen.GH_TOKEN, undefined);
  assert.equal(seen.GITHUB_TOKEN, undefined);
  assert.equal(seen.github_token, undefined);
  assert.deepEqual(r, { passed: false, output: "bad token ***", status: 1 });
});

test("check runs a real command and reports its exit", () => {
  assert.equal(check({ command: 'test "$TOKEN" = cf-secret-token-123', secrets }).passed, true);
  const r = check({ command: "echo nope >&2; exit 3", secrets });
  assert.deepEqual([r.passed, r.status, r.output], [false, 3, "nope"]);
});

function fakeGh(openIssues) {
  const calls = [];
  const call = (args) => {
    calls.push(args);
    if (args[0] === "issue" && args[1] === "list") return JSON.stringify(openIssues);
    if (args[0] === "issue" && args[1] === "create") return "https://github.com/o/r/issues/9\n";
    return "";
  };
  return { call, calls };
}

test("a failure with no open issue labels and opens one", () => {
  const { call, calls } = fakeGh([{ number: 3, title: "Canary failing: something else" }]);
  assert.deepEqual(settle({ name: "Cloudflare", passed: false, runUrl: "u", output: "401", call }), { action: "opened", url: "https://github.com/o/r/issues/9" });
  assert.deepEqual(calls[0].slice(0, 4), ["issue", "list", "--label", "canary"]);
  assert.equal(calls[1][0], "label");
  const create = calls[2];
  assert.equal(create[create.indexOf("--title") + 1], title("Cloudflare"));
  assert.match(create[create.indexOf("--body") + 1], /u[\s\S]*401/);
});

test("a repeat failure comments on the open issue instead of opening another", () => {
  const { call, calls } = fakeGh([{ number: 7, title: title("Cloudflare") }]);
  assert.deepEqual(settle({ name: "Cloudflare", passed: false, runUrl: "u2", output: "403", call }), { action: "commented", issue: 7 });
  assert.deepEqual(calls[1].slice(0, 3), ["issue", "comment", "7"]);
  assert.equal(calls.length, 2);
});

test("a pass closes the open issue with a comment, and does nothing when none is open", () => {
  const open = fakeGh([{ number: 7, title: title("Cloudflare") }]);
  assert.deepEqual(settle({ name: "Cloudflare", passed: true, runUrl: "u3", output: "", call: open.call }), { action: "closed", issue: 7 });
  assert.deepEqual(open.calls[1], ["issue", "close", "7", "--comment", "Passing again: u3"]);
  const none = fakeGh([]);
  assert.deepEqual(settle({ name: "Cloudflare", passed: true, runUrl: "u3", output: "", call: none.call }), { action: "none" });
  assert.equal(none.calls.length, 1);
});

test("run exits with the check's verdict and writes the summary", () => {
  const summary = [];
  const settled = [];
  const args = { name: "ASC", command: "x", runUrl: "u", secrets: {}, log() {}, summary: (s) => summary.push(s), settle: (s) => (settled.push(s.passed), { action: "none" }) };
  assert.equal(run({ ...args, check: () => ({ passed: false, output: "agreement", status: 1 }) }), 1);
  assert.equal(run({ ...args, check: () => ({ passed: true, output: "ok", status: 0 }) }), 0);
  assert.deepEqual(settled, [false, true]);
  assert.match(summary[0], /Failing[\s\S]*agreement/);
});
