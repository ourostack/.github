// Tests for rollup.mjs: the stage parser, the week, the rollup, the Markdown and main() against a fake gh.
import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { main, parseArgs, render, rollup, stageOf, weekOf } from "../rollup.mjs";

const form = (stage) => `### What broke\n\nThe wheel left its circle.\n\n### Should have been caught at\n\n${stage}\n\n### Fix\n\n_No response_`;

test("the stage comes from the form's heading or a plain line, and anything else is unset", () => {
  assert.equal(stageOf(form("ui-check")), "ui-check");
  assert.equal(stageOf("Should have been caught at: canary"), "canary");
  assert.equal(stageOf("**Should have been caught at:** `corpus`"), "corpus");
  assert.equal(stageOf(form("Review")), "review");
  assert.equal(stageOf(form("staging")), "unset");
  assert.equal(stageOf(""), "unset");
  assert.equal(stageOf(null), "unset");
});

test("a week starts on Monday, in UTC", () => {
  assert.equal(weekOf("2026-12-20T23:00:00Z"), "2026-12-14"); // a Sunday
  assert.equal(weekOf("2026-12-21T00:00:00Z"), "2026-12-21"); // a Monday
  assert.equal(weekOf("2026-12-16T12:00:00Z"), "2026-12-14");
});

test("the rollup counts each escape once, by week and stage, newest week first, and names unlabeled ones", () => {
  const issues = [
    { url: "https://github.com/o/a/issues/1", createdAt: "2026-12-15T10:00:00Z", body: form("unit"), labels: ["escape"] },
    { url: "https://github.com/o/a/issues/1", createdAt: "2026-12-15T10:00:00Z", body: form("unit"), labels: ["escape"] },
    { url: "https://github.com/o/b/issues/2", createdAt: "2026-12-16T10:00:00Z", body: form("ui-check"), labels: [] },
    { url: "https://github.com/o/a/issues/3", createdAt: "2026-12-08T10:00:00Z", body: "no stage", labels: ["escape"] },
    { url: "https://github.com/o/a/issues/4", createdAt: "2025-01-01T10:00:00Z", body: form("unit"), labels: ["escape"] },
  ];
  const { weeks, unlabeled } = rollup(issues, { now: "2026-12-20T12:00:00Z", weeks: 3 });
  assert.deepEqual(weeks.map((row) => row.week), ["2026-12-14", "2026-12-07", "2026-11-30"]);
  assert.deepEqual(weeks[0].counts, { unit: 1, corpus: 0, "ui-check": 1, canary: 0, review: 0, unset: 0 });
  assert.equal(weeks[0].total, 2);
  assert.equal(weeks[1].counts.unset, 1);
  assert.equal(weeks[2].total, 0);
  assert.deepEqual(unlabeled, ["https://github.com/o/b/issues/2"]);
});

test("the Markdown has a row per week, the totals, and the label command for an unlabeled escape", () => {
  const out = render(rollup([
    { url: "https://github.com/o/b/issues/2", createdAt: "2026-12-16T10:00:00Z", body: form("canary"), labels: [] },
  ], { now: "2026-12-20T12:00:00Z", weeks: 2 }), "o");
  assert.match(out, /## Escapes in o, by week/);
  assert.match(out, /\| Week of \| unit \| corpus \| ui-check \| canary \| review \| unset \| Total \|/);
  assert.match(out, /\| 2026-12-14 \| 0 \| 0 \| 0 \| 1 \| 0 \| 0 \| 1 \|/);
  assert.match(out, /\| \*\*All 2 weeks\*\* \| \*\*0\*\* \| \*\*0\*\* \| \*\*0\*\* \| \*\*1\*\* \|/);
  assert.match(out, /gh label create escape --repo o\/b /);
  assert.doesNotMatch(render(rollup([], { now: "2026-12-20T12:00:00Z", weeks: 1 }), "o"), /without the `escape` label/);
});

test("arguments: --org and --weeks, and a clear error for anything else", () => {
  assert.deepEqual(parseArgs([]), { org: "ourostack", weeks: 12 });
  assert.deepEqual(parseArgs(["--org", "x", "--weeks", "4"]), { org: "x", weeks: 4 });
  assert.throws(() => parseArgs(["--weeks", "0"]), /whole number/);
  assert.throws(() => parseArgs(["--bogus"]), /unknown argument --bogus/);
});

function fakeGh(script) {
  const dir = mkdtempSync(join(tmpdir(), "escape-rollup-"));
  const gh = join(dir, "gh");
  writeFileSync(gh, `#!/usr/bin/env bash\necho "$*" >>"${dir}/log"\n${script}\n`);
  chmodSync(gh, 0o755);
  return { gh, dir };
}

test("main searches the label and the form's title, drops look-alike titles, and renders", () => {
  const { gh, dir } = fakeGh(`case "$*" in
  *label:escape*) echo '{"url":"https://github.com/o/a/issues/1","title":"Escape: wheel","createdAt":"2026-12-15T10:00:00Z","body":"Should have been caught at: unit","labels":["escape"]}' ;;
  *in:title*) echo '{"url":"https://github.com/o/a/issues/1","title":"Escape: wheel","createdAt":"2026-12-15T10:00:00Z","body":"Should have been caught at: unit","labels":["escape"]}'
              echo '{"url":"https://github.com/o/a/issues/9","title":"Fix HTML escape: quotes","createdAt":"2026-12-15T10:00:00Z","body":"","labels":[]}' ;;
esac`);
  try {
    const out = main(["--org", "o", "--weeks", "2"], { gh, now: "2026-12-20T12:00:00Z" });
    assert.match(out, /\| 2026-12-14 \| 1 \| 0 \| 0 \| 0 \| 0 \| 0 \| 1 \|/);
    assert.doesNotMatch(out, /issues\/9/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("main fails when GitHub cannot be searched", () => {
  const { gh, dir } = fakeGh(`echo "HTTP 403" >&2; exit 1`);
  try {
    assert.throws(() => main([], { gh, now: "2026-12-20T12:00:00Z" }), /gh could not search .*HTTP 403/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
