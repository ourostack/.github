// The checkouts in the workflows other repositories call. A guard's hung checkout dropped a pull request from a merge
// queue (ourostack/ouroboros#3779), and each run was downloading this repository's 686 MB of art to use 2 MB of scripts.
import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync, readdirSync } from "node:fs";

const dir = new URL("../../.github/workflows/", import.meta.url);
const files = readdirSync(dir).filter((f) => f.endsWith(".yml"));
const steps = (file) => readFileSync(new URL(file, dir), "utf8").replace(/^\s*#.*\n/gm, "").split(/\n(?= {6}- )/).slice(1);
const checkouts = (file) => steps(file).map((text, i, all) => ({ text, before: all[i - 1] ?? "" })).filter((s) => s.text.includes("uses: actions/checkout@"));
const line = (text, key) => new RegExp(`^ +(?:- )?${key}: (.*)$`, "m").exec(text)?.[1];
const inputs = (text) => text.split(/\n +with:\n/)[1]?.replace(/\n(?! {10}).*/gs, "").trimEnd();

test("a workflow that fetches this repository's scripts fetches only those", () => {
  const found = files.flatMap((f) => checkouts(f).filter((s) => line(s.text, "repository") === "ourostack/.github").map((s) => [f, line(s.text, "sparse-checkout")]));
  assert.ok(found.length >= 13, `found only ${found.length}`);
  assert.deepEqual(found.filter(([, only]) => !["tools", "tools/see-it-working", "tools/ax-feel-findings"].includes(only)), []);
});

for (const file of files.filter((f) => f.endsWith("-pr.yml"))) {
  test(`${file}: a checkout that hangs is stopped and tried once more, and a second failure fails the check`, () => {
    const all = checkouts(file);
    assert.equal(all.length, 4);
    for (const [first, retry] of [all.slice(0, 2), all.slice(2)]) {
      const id = line(first.text, "id"), path = line(first.text, "path");
      assert.equal(line(first.text, "continue-on-error"), "true");
      assert.equal(line(retry.text, "if"), `steps.${id}.outcome != 'success'`);
      assert.equal(line(retry.text, "continue-on-error"), undefined);
      assert.equal(inputs(retry.text), inputs(first.text), "the second try fetches the same thing");
      assert.equal(line(retry.before, "if"), `steps.${id}.outcome != 'success'`);
      assert.equal(line(retry.before, "run"), `if [ -e ${path} ]; then mv ${path} ${path}-stalled; fi`, "the second try starts in a fresh folder");
    }
    const text = readFileSync(new URL(file, dir), "utf8");
    assert.equal(text.match(/continue-on-error/g).length, 2, "only the first tries may fail");
    const checks = steps(file).filter((s) => s.includes("/check."));
    assert.equal(checks.length, 2);
    for (const s of checks) assert.ok([undefined, "github.event_name == 'pull_request'", "${{ !cancelled() }}"].includes(line(s, "if")), "a check isn't skipped");
    const limits = all.map((s) => Number(line(s.text, "timeout-minutes")));
    const job = Number(/^ {4}timeout-minutes: (\d+)$/m.exec(text)[1]);
    assert.ok(limits.every((m) => m > 0) && limits.reduce((a, b) => a + b) + (text.includes("timeout 60") ? 2 : 0) < job, "every try fits in the job's own limit");
  });
}
