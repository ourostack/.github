import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { check, elsewhere } from "../check.mjs";
import { fix } from "../fix.mjs";
import { scan } from "../scan.mjs";

const PUBLIC = "https://registry.npmjs.org/a/-/a-1.0.0.tgz";
const FEED = "https://feed.example.com/_packaging/x/npm/registry/a/-/a-1.0.0.tgz";
const npm = (resolved, more = {}) => JSON.stringify({ lockfileVersion: 3, packages: { "": { dependencies: { a: "^1.0.0" } }, "node_modules/b/node_modules/a": { version: "1.0.0", resolved, ...more } } }, null, 2) + "\n";
const names = (file, text) => elsewhere(file, text).map(({ name }) => name);

function folder(files) {
  const root = mkdtempSync(join(tmpdir(), "lockfiles-test-"));
  put(root, files);
  return root;
}
function put(root, files) {
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  execFileSync("git", ["-C", root, "init", "-q"]);
  execFileSync("git", ["-C", root, "add", "-A"]);
}

test("npm: only the public registry and GitHub pass", () => {
  for (const good of [PUBLIC, "git+https://github.com/o/a.git#abc", "git+ssh://git@github.com/o/a.git#abc", "https://codeload.github.com/o/a/tar.gz/abc", "file:vendor/a.tgz"]) assert.deepEqual(names("package-lock.json", npm(good)), [], good);
  for (const bad of [
    FEED,
    "http://registry.npmjs.org/a/-/a-1.0.0.tgz",
    "https://registry.npmjs.org.example.com/a/-/a-1.0.0.tgz",
    "https://registry.npmjs.org@example.com/a/-/a-1.0.0.tgz",
    "https://registry.npmjs.org:8443/a/-/a-1.0.0.tgz",
    "https://registry.yarnpkg.com/a/-/a-1.0.0.tgz",
    "https://npm.pkg.github.com/download/@o/a/1.0.0/abc",
    "git+https://git.example.com/o/a.git#abc",
    "http://github.com/o/a/archive/abc.tar.gz",
  ]) assert.deepEqual(names("package-lock.json", npm(bad)), ["a"], bad);
  assert.deepEqual(names("package-lock.json", npm("packages/a", { link: true })), []);
});

test("npm: the older nested form is read too", () => {
  const old = JSON.stringify({ lockfileVersion: 1, dependencies: { b: { version: "1.0.0", resolved: PUBLIC, requires: { a: "1" }, dependencies: { a: { version: "1.0.0", resolved: FEED } } } } });
  assert.deepEqual(names("npm-shrinkwrap.json", old), ["a"]);
  const asVersion = (version) => JSON.stringify({ lockfileVersion: 1, dependencies: { a: { version, from: version } } });
  for (const bad of [FEED, "git+https://git.example.com/o/a.git#abc", "gitlab:o/a#abc", "git@git.example.com:o/a.git#abc"]) assert.deepEqual(names("package-lock.json", asVersion(bad)), ["a"], bad);
  for (const good of ["git+https://github.com/o/a.git#abc", "github:o/a#abc", "npm:c@1.0.0", "1.0.0"]) assert.deepEqual(names("package-lock.json", asVersion(good)), [], good);
});

test("pnpm: a tarball or repository from somewhere else fails", () => {
  const lock = (resolution) => `lockfileVersion: '9.0'\n\npackages:\n\n  '@o/a@1.0.0':\n    resolution: {${resolution}}\n    deprecated: 'see https://example.com'\n\nsnapshots:\n\n  '@o/a@1.0.0': {}\n`;
  for (const good of ["integrity: sha512-x", `integrity: sha512-x, tarball: ${PUBLIC}`, "tarball: https://codeload.github.com/o/a/tar.gz/abc", "commit: abc, repo: git@github.com:o/a.git, type: git", "directory: ../a, type: directory", "integrity: sha512-x, tarball: file:a.tgz"]) assert.deepEqual(names("pnpm-lock.yaml", lock(good)), [], good);
  for (const bad of [`integrity: sha512-x, tarball: ${FEED}`, "commit: abc, repo: git@git.example.com:o/a.git, type: git"]) assert.deepEqual(names("pnpm-lock.yaml", lock(bad)), [bad.includes("repo") ? "a.git" : "a-1.0.0.tgz"], bad);
  const block = `lockfileVersion: 5.3\n\npackages:\n\n  /a/1.0.0:\n    resolution:\n      integrity: sha512-x\n      tarball: ${FEED}\n    dev: true\n`;
  const longKey = `lockfileVersion: '9.0'\n\npackages:\n\n  ? a@1.0.0\n  : resolution: {integrity: sha512-x, tarball: ${FEED}}\n`;
  assert.deepEqual(names("pnpm-lock.yaml", lock("commit: abc, repo: git@git.example.com:a.git, type: git")), ["a.git"]);
  assert.deepEqual(names("pnpm-lock.yaml", lock("registry: https://feed.example.com")), ["one with no name"]);
  assert.deepEqual(names("pnpm-lock.yaml", "lockfileVersion: '9.0'\nsnapshots:\n  b@1.0.0:\n    dependencies:\n      registry: 1.0.0(react@18.0.0)\n"), []);
  for (const text of [block, longKey]) assert.deepEqual(names("pnpm-lock.yaml", text), ["a-1.0.0.tgz"]);
});

test("a pnpm or yarn lockfile that's empty or half merged fails", () => {
  for (const [file, start] of [["pnpm-lock.yaml", "lockfileVersion: '9.0'\n"], ["yarn.lock", "# yarn lockfile v1\n"]]) {
    assert.deepEqual(names(file, start), []);
    assert.throws(() => names(file, ""), /empty/);
    assert.throws(() => names(file, `${start}<<<<<<< HEAD\n`), /half merged/);
  }
});

test("yarn: both forms are read, and yarn's own name for the public registry passes", () => {
  const classic = (url) => `# yarn lockfile v1\n\n\na@^1.0.0:\n  version "1.0.0"\n  resolved "${url}#abc"\n  integrity sha512-x\n`;
  assert.deepEqual(names("yarn.lock", classic("https://registry.yarnpkg.com/a/-/a-1.0.0.tgz")), []);
  assert.deepEqual(names("yarn.lock", classic(FEED)), ["a-1.0.0.tgz"]);
  const berry = (from) => `__metadata:\n  version: 6\n\n"@o/a@npm:^1.0.0":\n  version: 1.0.0\n  resolution: "@o/a@${from}"\n  checksum: x\n`;
  for (const good of ["npm:1.0.0", "workspace:.", "patch:a@npm%3A1.0.0#./a.patch", "https://github.com/o/a.git#commit=abc", "git@github.com:o/a.git#commit=abc"]) assert.deepEqual(names("yarn.lock", berry(good)), [], good);
  for (const bad of [`npm:1.0.0::__archiveUrl=${encodeURIComponent(FEED)}`, "https://git.example.com/o/a.git#commit=abc"]) assert.deepEqual(names("yarn.lock", berry(bad)), ["@o/a"], bad);
});

test("a checkout: every committed lockfile is read, and one that can't be parsed fails", () => {
  const root = folder({ "package-lock.json": npm(PUBLIC), "deep/er/package-lock.json": npm(FEED), "half/package-lock.json": "<<<<<<< HEAD\n", "src/other.json": npm(FEED) });
  writeFileSync(join(root, "yarn.lock"), "not committed");
  const { files, wrong } = check(root);
  assert.deepEqual(files, ["deep/er/package-lock.json", "half/package-lock.json", "package-lock.json"]);
  assert.equal(wrong.length, 2);
  assert.match(wrong[0], /^`deep\/er\/package-lock.json` takes 1 package from a registry that isn't public: a$/);
  assert.match(wrong[1], /^`half\/package-lock.json` can't be read/);
});

test("the command reports a missing folder without a stack trace", () => {
  const root = join(mkdtempSync(join(tmpdir(), "lockfiles-test-")), "missing");
  const result = spawnSync(process.execPath, [new URL("../check.mjs", import.meta.url).pathname, root], { encoding: "utf8" });
  assert.equal(result.status, 1);
  assert.equal(result.stdout, "");
  assert.equal(result.stderr, `No such folder: ${root}\n`);
});

const DIST = { tarball: PUBLIC, shasum: "00ff", integrity: "sha512-public" };
test("the fix changes the address and checksum, keeps the rest, and stops at a different file", async () => {
  const looked = [];
  const lookUp = async (name, version) => (looked.push(`${name}@${version}`), DIST);
  const same = Buffer.from("00ff", "hex").toString("base64");
  const { fixed, text } = await fix(npm(FEED, { integrity: `sha1-${same}`, license: "MIT" }), lookUp);
  assert.equal(fixed, 1);
  assert.equal(text, npm(PUBLIC, { integrity: "sha512-public", license: "MIT" }));
  assert.deepEqual(looked, ["a@1.0.0"]);
  await assert.rejects(fix(npm(FEED, { integrity: "sha1-other" }), lookUp), /may be a different package/);
  await assert.rejects(fix(npm(FEED, { integrity: `sha1-${same} sha512-other` }), lookUp), /may be a different package/);
  await assert.rejects(fix(npm(FEED), lookUp), /may be a different package/);
});

test("the scan names a wrong lockfile, tries a failed clone again, and fails on what it can't read or install", async () => {
  const repos = { "ourostack/bad": { "package-lock.json": npm(FEED) }, "ourostack/good": { "package-lock.json": npm(PUBLIC) }, "ourostack/gone": null, "ourostack/my-agent": { "package-lock.json": npm(PUBLIC) } };
  const list = (names) => async (path) => (path.startsWith("/orgs/ourostack/") ? names.map((full_name) => ({ full_name, archived: false, fork: full_name.endsWith("/bad"), size: 1 })) : []);
  let dropped = false;
  const fetch = (name, root) => {
    if (!repos[name]) throw new Error("no answer");
    if (name === "ourostack/bad" && !dropped) { dropped = true; throw new Error("HTTP 502"); }
    put(root, repos[name]);
  };
  const { found, unread, failed } = await scan(list(Object.keys(repos)), { fetch, npmCi: async () => { throw new Error("npm ci timed out"); }, waitMs: 0 });
  assert.deepEqual(found.map(({ repo }) => repo), ["ourostack/bad"]);
  assert.deepEqual(unread, ["ourostack/gone: no answer"]);
  assert.deepEqual(failed, ["ourostack/my-agent: npm ci failed: npm ci timed out"]);
  assert.match((await scan(list(["ourostack/good"]), { fetch, npmCi: async () => {} })).failed.join(), /ourostack\/my-agent: it isn't one of our public repositories/);
});
