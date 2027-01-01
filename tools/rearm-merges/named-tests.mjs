// Which failing tests a pull request brought itself, from its diff and the job logs that name their tests. For fixed-on-main.mjs.

import { errorText, QUOTA_OUT, TRANSIENT } from "./rearm-merges.mjs";

// Only formats that name the tests that passed too. Vitest and `xcodebuild -quiet` don't, so a test missing there says nothing.
// Each `source` is how a diff writes that test.
const FORMATS = [
  { test: /Test Case '(.+)' (?:passed|failed|skipped) \(/, failed: /' failed \(/, source: (name) => `\\bfunc ${quoted(/(\w+)\]?$/.exec(name)?.[1] ?? name)}\\b` }, // XCTest
  // A doc test has spaces in its name and isn't read: only its line number tells it from the next one.
  { test: /^test (\S+)(?: - should panic)? \.\.\. (?:ok|FAILED|ignored)/, failed: /\.\.\. FAILED/, source: (name) => `\\bfn ${quoted(name.split("::").at(-1))}\\b` }, // Rust
  { test: /^\s*[✔✖﹣] (.+) \([\d.]+ms\)/, failed: /^\s*✖(?!.*# TODO)/, source: title }, // node:test
  { test: /^\s*(?:not )?ok \d+ - (.+?)(?: # .*)?$/, failed: /^\s*not ok(?!.*# TODO)/, source: title }, // TAP
];
function quoted(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
function title(name) {
  return `["'\`]${quoted(name)}["'\`]`;
}
// node:test names the file when it couldn't load it. No log names one that loaded.
const A_FILE = /\.[cm]?[jt]sx?$/;

export function namedTests(log) {
  const found = FORMATS.map(() => ({ all: new Set(), failed: new Set() }));
  for (const raw of log.split("\n")) {
    const line = raw.replace(/^\uFEFF?\d{4}-\d\d-\d\dT[\d:.]+Z ?/, "").replace(/\x1b\[[0-9;]*[A-Za-z]/g, "").trimEnd();
    FORMATS.forEach(({ test, failed }, i) => {
      const name = test.exec(line)?.[1];
      if (!name || A_FILE.test(name)) return;
      found[i].all.add(name);
      if (failed.test(line)) found[i].failed.add(name);
    });
  }
  return found;
}

// Whether a diff adds this test. One it also takes away somewhere was only moved or changed.
function adds(diff, source) {
  const on = (sign) => new RegExp(`^\\${sign}(?!\\${sign}\\${sign} ).*${source}`, "m").test(diff);
  return on("+") && !on("-");
}

// The tests that failed in one job, that the pull request's diff adds, and that main's passing job doesn't name, although it names
// others of their kind. The diff is what tells a new test from one that main has since removed or renamed.
export function notOnMain(failedUrl, passedUrl, { testsIn, readDiff, log }) {
  if (!failedUrl || !passedUrl) return [];
  try {
    const here = testsIn(failedUrl);
    if (!here.some(({ failed }) => failed.size)) return [];
    const main = testsIn(passedUrl);
    const missing = here.flatMap(({ failed }, i) => (main[i].all.size ? [...failed].filter((name) => !main[i].all.has(name)).map((name) => ({ name, source: FORMATS[i].source(name) })) : []));
    if (!missing.length) return [];
    const diff = readDiff();
    return missing.filter(({ source }) => adds(diff, source)).map(({ name }) => name);
  } catch (err) {
    const why = errorText(err).trim().split("\n")[0];
    if (TRANSIENT.test(why) || QUOTA_OUT.test(why)) throw Object.assign(err, { onlyReading: true });
    log(`can't compare ${failedUrl} with ${passedUrl}: ${why}`);
    return [];
  }
}
