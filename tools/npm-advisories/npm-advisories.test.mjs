import assert from "node:assert/strict";
import { test } from "node:test";
import { advisoriesIn, movedPackages, patchedVersion, pushedTo, pullRequestText, requireVersion, unaccepted, willMerge, withoutLocked } from "./npm-advisories.mjs";

const forge = { name: "node-forge", url: "https://github.com/advisories/GHSA-aaaa", title: "Forge", severity: "moderate" };
const report = (...via) => JSON.stringify({ vulnerabilities: { "node-forge": { via } } });

test("an audit lists each moderate or higher advisory once, and an outage is not a clean audit", () => {
  assert.deepEqual(advisoriesIn(report(forge, { ...forge, range: "<1" }, "other", { ...forge, url: "low", severity: "low" })), [forge]);
  assert.deepEqual(advisoriesIn('{"vulnerabilities":{}}'), []);
  assert.equal(advisoriesIn('{"error":{"summary":"timeout"}}'), null);
  assert.equal(advisoriesIn(""), null);
});

test("an exception accepts its own advisory until its due date", () => {
  const exceptions = [{ package: forge.name, advisory: forge.url, due: "2027-01-10" }];
  assert.deepEqual(unaccepted([forge], exceptions, "2027-01-09"), []);
  assert.deepEqual(unaccepted([forge], exceptions, "2027-01-10"), [forge]);
});

test("each installed version gets the patch for its own range", () => {
  const entry = (range, version, name = "a") => ({ package: { ecosystem: "npm", name }, vulnerable_version_range: range, first_patched_version: version });
  const record = { vulnerabilities: [entry("< 3.1.3", "3.1.3"), entry(">= 9.0.0, < 9.0.6", "9.0.6"), entry("<= 9.0.9", "9.1.0", "b"), entry("= 12.0.0", null)] };
  assert.equal(patchedVersion(record, "a", "3.1.2"), "3.1.3");
  assert.equal(patchedVersion(record, "a", "9.0.5"), "9.0.6");
  assert.equal(patchedVersion(record, "a", "9.0.7"), undefined);
  assert.equal(patchedVersion(record, "a", "12.0.0"), undefined);
});

test("a patched version goes where package.json already asks for the package, or into an override", () => {
  assert.deepEqual(requireVersion({ overrides: { a: "1.4.5", b: "1.0.0" } }, "a", "1.5.0"), { overrides: { a: "1.5.0", b: "1.0.0" } });
  assert.deepEqual(requireVersion({ overrides: { a: "^1.4.5" } }, "a", "1.5.0"), { overrides: { a: "^1.5.0" } });
  assert.deepEqual(requireVersion({}, "a", "1.5.0"), { overrides: { a: "^1.5.0" } });
  assert.deepEqual(requireVersion({ devDependencies: { a: "^1.4.5" } }, "a", "1.5.0"), { devDependencies: { a: "^1.5.0" }, overrides: { a: "$a" } });
  assert.deepEqual(requireVersion({ dependencies: { a: "1.4.5" }, overrides: { a: "1.4.5" } }, "a", "1.5.0"), { dependencies: { a: "1.5.0" }, overrides: { a: "$a" } });
  assert.deepEqual(requireVersion({ overrides: { a: { ".": "1.4.5", c: "2" } } }, "a", "1.5.0"), { overrides: { a: { ".": "1.5.0", c: "2" } } });
  assert.deepEqual(requireVersion({ overrides: { b: "1" } }, "a", "3.1.3", "3.1.2", "3.1.2"), { overrides: { b: "1", "a@3.1.2": "^3.1.3" } });
  const keyed = requireVersion({}, "a", "0.1.3", "0.1.2", "0.1.2");
  assert.deepEqual(requireVersion(keyed, "a", "0.2.0", "0.1.4", "0.1.4"), { overrides: { "a@0.1.2": "^0.2.0", "a@0.1.4": "^0.2.0" } });
  assert.deepEqual(requireVersion(keyed, "a", "0.2.0", "0.1.4"), { overrides: { "a@0.1.2": "^0.2.0", a: "^0.2.0" } });
  assert.deepEqual(requireVersion(keyed, "a", "2.0.1", "2.0.0", "2.0.0"), { overrides: { "a@0.1.2": "^0.1.3", "a@2.0.0": "^2.0.1" } });
});

test("two pinned copies of one package each get their patch", () => {
  const first = requireVersion({}, "a", "3.1.3", "3.1.0", "3.1.0", {});
  assert.deepEqual(requireVersion(first, "a", "3.5.2", "3.5.0", "3.5.0", {}), { overrides: { "a@3.1.0": "^3.1.3", "a@3.5.0": "^3.5.2" } });
  assert.deepEqual(requireVersion({ overrides: { "a@3.1.0": "^3.1.3", "a@3.1.2": "^3.1.3" } }, "a", "4.0.0", "3.1.5"), { overrides: { "a@3.1.0": "^4.0.0", "a@3.1.2": "^4.0.0", a: "^4.0.0" } });
  assert.deepEqual(requireVersion({ dependencies: { a: "3.5.0" }, overrides: { "a@3.1.0": "^3.1.3" } }, "a", "3.5.2", "3.5.0"), { dependencies: { a: "3.5.2" }, overrides: { "a@3.1.0": "^3.5.2", a: "$a" } });
});

test("a direct dependency and a package that pins the same version both get the patch", () => {
  assert.deepEqual(requireVersion({ dependencies: { a: "2.0.11" } }, "a", "2.0.12", "2.0.11"), { dependencies: { a: "2.0.12" }, overrides: { a: "$a" } });
  for (const spec of ["^3.4.0", ">=3.4.0"]) {
    assert.deepEqual(requireVersion({ dependencies: { a: spec } }, "a", "3.5.2", "3.5.0", "3.5.0"), { dependencies: { a: "^3.5.2" }, overrides: { "a@3.5.0": "^3.5.2" } });
  }
  assert.deepEqual(requireVersion({ dependencies: { a: "^4.0.0" } }, "a", "3.5.2", "3.5.0", "3.5.0"), { dependencies: { a: "^4.0.0" }, overrides: { "a@3.5.0": "^3.5.2" } });
});

test("only the vulnerable copies leave the lockfile, with what was nested in them", () => {
  const kept = { "": {}, "node_modules/a": { version: "2.0.0" }, "node_modules/a-b": { version: "1.0.0" } };
  const lock = { lockfileVersion: 3, packages: { ...kept, "node_modules/x/node_modules/a": { version: "1.0.0" }, "node_modules/x/node_modules/a/node_modules/c": { version: "1.0.0" } } };
  assert.deepEqual(withoutLocked(lock, new Set(["a@1.0.0"])), { lockfileVersion: 3, packages: kept });
});

test("a pull request names what it installs, and what stays open", () => {
  const moved = movedPackages([forge, { ...forge, name: "gone" }], { packages: { "": {}, "node_modules/x/node_modules/node-forge": { version: "1.5.0" } } });
  assert.deepEqual(moved, ["no gone", "node-forge 1.5.0"]);
  const { body } = pullRequestText([forge], [{ ...forge, name: "stuck" }], { installs: ["node-forge 1.5.0"] });
  assert.match(body, /This leaves these open:\n\n- `stuck`/);
});

test("another pull request's fix counts only while it is on its way to merging", () => {
  const pr = { headRefName: "fix", mergeable: "MERGEABLE", isInMergeQueue: false, autoMergeRequest: null, author: { login: "ari" } };
  assert.equal(willMerge(pr), false);
  assert.equal(willMerge({ ...pr, autoMergeRequest: {} }), true);
  assert.equal(willMerge({ ...pr, isInMergeQueue: true }), true);
  assert.equal(willMerge({ ...pr, isInMergeQueue: true, mergeable: "CONFLICTING" }), false);
  const failed = { commits: { nodes: [{ commit: { statusCheckRollup: { state: "FAILURE" } } }] } };
  assert.equal(willMerge({ ...pr, ...failed, autoMergeRequest: {} }), false);
  assert.equal(willMerge({ ...pr, ...failed, headRefName: "npm-advisories/1-2" }), true);
});

test("a branch counts as pushed to after somebody's commit or an amended one, and not after our app merged main in", () => {
  const job = { author: { name: "ouro-merge-keeper[bot]" }, committer: { email: "372926578+ouro-merge-keeper[bot]@users.noreply.github.com" }, parents: { totalCount: 1 } };
  const merge = { ...job, committer: { email: "noreply@github.com" }, parents: { totalCount: 2 } };
  const person = { author: { name: "Somebody" }, committer: { email: "someone@example.com" }, parents: { totalCount: 1 } };
  const pushed = (...commits) => pushedTo({ made: { totalCount: commits.length, nodes: commits.map((commit) => ({ commit })) } });
  assert.equal(pushed(job), false);
  assert.equal(pushed(job, merge), false);
  assert.equal(pushed(job, person), true);
  assert.equal(pushed(job, { ...merge, author: person.author }), true);
  assert.equal(pushed(person), true);
});
