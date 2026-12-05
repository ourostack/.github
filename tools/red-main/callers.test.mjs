import assert from "node:assert/strict";
import { test } from "node:test";
import { asked, granted, main, missing, permissionBlocks } from "./callers.mjs";

const reusable = `on:
  workflow_call:
jobs:
  auto-revert:
    runs-on: ubuntu-latest
    permissions:
      contents: write
      checks: read
      issues: write   # the report issue
    steps:
      - run: true
`;
const caller = (perms) => `name: Auto-revert red main
on:
  workflow_dispatch:
permissions:
${perms}
jobs:
  auto-revert:
    uses: ourostack/.github/.github/workflows/auto-revert-reusable.yml@main
`;

test("the shared job's asks are read, comments and all", () => {
  assert.deepEqual(asked(reusable), { contents: "write", checks: "read", issues: "write" });
});

test("a caller without issues: write lacks it (#578's break)", () => {
  assert.deepEqual(missing(asked(reusable), granted(caller("  contents: write\n  checks: read"))), ["issues: write"]);
});

test("write covers read, and read never covers write", () => {
  assert.deepEqual(missing({ checks: "read" }, { checks: "write" }), []);
  assert.deepEqual(missing({ issues: "write" }, { issues: "read" }), ["issues: write"]);
});

test("write-all grants every scope", () => {
  assert.deepEqual(missing(asked(reusable), granted(caller("").replace("permissions:\n", "permissions: write-all\n"))), []);
});

test("a caller's job-level permissions are the ones its job gets", () => {
  const text = caller("  contents: read") + "    permissions:\n      contents: write\n      checks: read\n      issues: write\n";
  assert.deepEqual(missing(asked(reusable), granted(text)), []);
  assert.equal(permissionBlocks(text, 0).length, 1);
});

test("main fails on a caller that lacks a grant or is gone, and warns on one it can't read", async () => {
  const lines = [];
  const log = console.log;
  console.log = (l) => lines.push(l);
  try {
    const short = async () => ({ status: 200, text: caller("  contents: write") });
    assert.equal(await main(short, ""), 1);
    assert.match(lines.join("\n"), /add .*issues: write/);
    lines.length = 0;
    assert.equal(await main(async () => ({ status: 404, text: "" }), ""), 1);
    lines.length = 0;
    assert.equal(await main(async () => ({ status: 502, text: "" }), ""), 0);
    assert.match(lines.join("\n"), /::warning::/);
  } finally {
    console.log = log;
  }
});
