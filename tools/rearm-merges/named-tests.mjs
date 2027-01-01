// The tests a job's log names, and how each ended. fixed-on-main.mjs uses it to tell a test that main has from one that only the
// pull request has.

import { errorText, QUOTA_OUT, TRANSIENT } from "./rearm-merges.mjs";

// Only formats that name the tests that passed too. Vitest and `xcodebuild -quiet` don't, so a test missing there says nothing.
const FORMATS = [
  { test: /Test Case '(.+)' (?:passed|failed|skipped) \(/, failed: /' failed \(/ }, // XCTest
  { test: /^test (.+?)(?: \(line \d+\))?(?: - should panic)? \.\.\. (?:ok|FAILED|ignored)/, failed: /\.\.\. FAILED/ }, // Rust
  { test: /^\s*[✔✖﹣] (.+) \([\d.]+ms\)/, failed: /^\s*✖/ }, // node:test
  { test: /^\s*(?:not )?ok \d+ - (.+?)(?: # .*)?$/, failed: /^\s*not ok/ }, // TAP
];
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

// The tests that failed in one job and that main's passing job doesn't name, although it names others of their kind.
export function notOnMain(failedUrl, passedUrl, readLog, log) {
  if (!failedUrl || !passedUrl) return [];
  try {
    const here = namedTests(readLog(failedUrl));
    if (!here.some(({ failed }) => failed.size)) return [];
    const main = namedTests(readLog(passedUrl));
    return here.flatMap(({ failed }, i) => (main[i].all.size ? [...failed].filter((name) => !main[i].all.has(name)) : []));
  } catch (err) {
    const why = errorText(err).trim().split("\n")[0];
    if (TRANSIENT.test(why) || QUOTA_OUT.test(why)) throw err;
    log(`can't compare ${failedUrl} with ${passedUrl}: ${why}`);
    return [];
  }
}
