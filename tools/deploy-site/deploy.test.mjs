// Runs deploy.sh on made-up sites with a stand-in for wrangler that keeps a copy of what each deploy would put live.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const script = new URL("deploy.sh", import.meta.url).pathname;

function workspace(t) {
  const dir = mkdtempSync(join(tmpdir(), "deploy-site-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, "wrangler.sh"), 'n=$(ls -d live-* 2>/dev/null | wc -l); cp -R dist "live-$((n + 1))"; [ ! -e fail ]\n');
  let seen = 0;
  /** Builds a site whose page asks for `files`, deploys it, and returns what each deploy put live, in order. */
  const deploy = (page, files, env = {}) => {
    rmSync(join(dir, "dist"), { recursive: true, force: true });
    mkdirSync(join(dir, "dist/assets"), { recursive: true });
    writeFileSync(join(dir, "dist/index.html"), JSON.stringify({ page, files }));
    for (const file of files) writeFileSync(join(dir, "dist/assets", file), file);
    const run = spawnSync("bash", [script], { cwd: dir, encoding: "utf8", env: { ...process.env, SITE: "dist", HASHED: "assets", DEPLOY: "bash wrangler.sh", ...env } });
    const versions = readdirSync(dir).filter((name) => name.startsWith("live-")).length;
    const live = Array.from({ length: versions - seen }, (_, i) => {
      const at = join(dir, `live-${seen + i + 1}`);
      return { ...JSON.parse(readFileSync(join(at, "index.html"), "utf8")), has: readdirSync(join(at, "assets")).sort() };
    });
    seen = versions;
    return { run, live };
  };
  return { dir, deploy };
}

test("while one version replaces another, each has every file the other's pages ask for", (t) => {
  const { deploy } = workspace(t);
  const versions = [["one", ["a1.js", "same.css"]], ["two", ["a2.js", "same.css"]], ["three", ["a3.js", "b3.js"]]].flatMap(([page, files]) => deploy(page, files).live);
  assert.deepEqual(versions.map((v) => v.page), ["one", "one", "two", "two", "three"]);
  for (const [i, version] of versions.entries())
    for (const beside of versions.slice(Math.max(0, i - 1), i + 2)) assert.deepEqual(version.files.filter((f) => !beside.has.includes(f)), [], `${version.page}'s files, asked of ${beside.page}`);
  assert.ok(versions.at(-1).has.includes("a1.js"), "a page left open since the first version still finds its script");
});

test("the oldest files go first, and never the new build's own", (t) => {
  const { deploy } = workspace(t);
  deploy("one", ["a1.js"]);
  deploy("two", ["a2.js"]);
  assert.deepEqual(deploy("three", ["a3.js", "b3.js"], { KEEP: "2" }).live.at(-1).has, ["a3.js", "b3.js"]);
});

test("a deploy that fails stops there, and leaves the last live site as the one to keep", (t) => {
  const { dir, deploy } = workspace(t);
  deploy("one", ["a1.js"]);
  writeFileSync(join(dir, "fail"), "");
  const { run, live } = deploy("two", ["a2.js"]);
  assert.notEqual(run.status, 0);
  assert.deepEqual(live.map((v) => v.page), ["one"]);
  assert.equal(JSON.parse(readFileSync(join(dir, ".live-site/index.html"), "utf8")).page, "one");
});

test("a wrong folder stops before anything deploys", (t) => {
  const { dir, deploy } = workspace(t);
  const { run } = deploy("one", ["a1.js"], { HASHED: "nope" });
  assert.equal(run.status, 1);
  assert.match(run.stdout, /check the site and hashed inputs/);
  assert.ok(!existsSync(join(dir, "live-1")));
});
