// Runs deploy.sh on made-up sites with a stand-in for wrangler that keeps a copy of what each deploy put live.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

const script = new URL("deploy.sh", import.meta.url).pathname;

// `deploy` puts dist live as the next version, then exits as the file `exits` says for that version (0 without one).
const WRANGLER = `case "$1" in
  deploy) n=$(($(cat now 2>/dev/null || echo 0) + 1)); cp -Rp dist "live-$n"; echo "$n" > now; exit "$(sed -n "s/^$n //p" exits 2>/dev/null | grep . || echo 0)" ;;
  deployments) [ -e now ] && printf '{"versions":[{"version_id":"%s","percentage":100}]}' "$(cat now)" ;;
esac
`;

function workspace(t) {
  const dir = mkdtempSync(join(tmpdir(), "deploy-site-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, "wrangler.sh"), WRANGLER);
  const seen = new Set();
  /** Builds a site whose page asks for `files`, deploys it, and returns what each deploy put live, in order. */
  const deploy = (page, files, env = {}) => {
    const hashed = env.HASHED ?? "assets";
    rmSync(join(dir, "dist"), { recursive: true, force: true });
    mkdirSync(join(dir, "dist", hashed), { recursive: true });
    writeFileSync(join(dir, "dist/index.html"), JSON.stringify({ page, files }));
    for (const file of files) {
      mkdirSync(dirname(join(dir, "dist", file)), { recursive: true });
      writeFileSync(join(dir, "dist", file), page);
    }
    const run = spawnSync("bash", [script], { cwd: dir, encoding: "utf8", env: { ...process.env, SITE: "dist", HASHED: hashed, WRANGLER: "bash wrangler.sh", WAIT: "0", ...env } });
    const versions = readdirSync(dir).filter((name) => name.startsWith("live-") && !seen.has(name)).sort();
    const live = versions.map((name) => {
      seen.add(name);
      const at = join(dir, name);
      return { ...JSON.parse(readFileSync(join(at, "index.html"), "utf8")), has: readdirSync(at, { recursive: true }) };
    });
    return { run, live, pages: live.map((v) => v.page) };
  };
  return { dir, deploy };
}

test("while one version replaces another, each has every file the other's pages ask for", (t) => {
  const { dir, deploy } = workspace(t);
  const versions = [["one", ["assets/a1.js", "assets/same.css"]], ["two", ["assets/a2.js", "assets/same.css", "photo.webp"]], ["three", ["assets/a3.js"]]].flatMap(([page, files]) => deploy(page, files).live);
  assert.deepEqual(versions.map((v) => v.page), ["one", "one", "two", "two", "three"]);
  for (const [i, version] of versions.entries())
    for (const beside of versions.slice(Math.max(0, i - 1), i + 2))
      assert.deepEqual(version.files.filter((f) => f.startsWith("assets/") || beside === versions[i - 1]).filter((f) => !beside.has.includes(f)), [], `${version.page}'s files, asked of ${beside.page}`);
  assert.ok(versions.at(-1).has.includes("assets/a1.js"), "a page left open since the first version still finds its script");
  assert.ok(!existsSync(join(dir, ".new-site")));
});

test("the earlier files kept are the newest, and the new build keeps all its own", (t) => {
  const { dir, deploy } = workspace(t);
  deploy("one", ["assets/old.js", "assets/older.js", "assets/oldest.js"]);
  for (const [i, file] of ["old.js", "older.js", "oldest.js"].entries()) utimesSync(join(dir, ".live-site/assets", file), 1e9 - i, 1e9 - i);
  const last = deploy("two", ["assets/b1.js", "assets/b2.js", "assets/b3.js"], { KEEP: "2" }).live.at(-1);
  assert.deepEqual(last.has.filter((f) => f.startsWith("assets/")).sort(), ["assets/b1.js", "assets/b2.js", "assets/b3.js", "assets/old.js", "assets/older.js"]);
  assert.equal(statSync(join(dir, ".live-site/assets/old.js")).mtimeMs, 1e12, "a file's age lasts from run to run");
});

test("pages that are no longer live never come back", (t) => {
  const { dir, deploy } = workspace(t);
  deploy("one", ["assets/a1.js"]);
  // Someone rolled back, or deployed by hand.
  writeFileSync(join(dir, "now"), "9");
  const { live, pages } = deploy("two", ["assets/a2.js"]);
  assert.deepEqual(pages, ["two"]);
  assert.ok(live[0].has.includes("assets/a1.js"), "the earlier files are still kept");
});

test("old pages stay down when Cloudflare can't say which one version is live, even with nothing on record", (t) => {
  for (const answer of ['{"versions":[{"version_id":"1"},{"version_id":"2"}]}', "", "not json"]) {
    const { dir, deploy } = workspace(t);
    deploy("one", ["assets/a1.js"]);
    rmSync(join(dir, ".live-site-version"));
    writeFileSync(join(dir, "wrangler.sh"), WRANGLER.replace("[ -e now ] && printf", `printf '%s' '${answer}'; false && printf`));
    const { run, pages } = deploy("two", ["assets/a2.js"]);
    assert.equal(run.status, 0, run.stderr);
    assert.deepEqual(pages, ["two"]);
    assert.ok(!existsSync(join(dir, ".live-site-version")));
  }
});

test("a file that becomes a folder is an ordinary deploy, and undoing a deploy names the version before it", (t) => {
  const { deploy } = workspace(t);
  deploy("one", ["assets/x"]);
  const undo = deploy("two", ["assets/a2.js"]);
  assert.match(undo.run.stdout, /: bash wrangler\.sh rollback 1\./);
  assert.deepEqual(deploy("three", ["assets/a2.js/y.js"]).pages, ["three"]);
});

test("a deploy that fails stops there, whichever it is, and the next one is ordinary", (t) => {
  for (const [failing, during] of [[2, ["one"]], [3, ["one", "two"]]]) {
    const { dir, deploy } = workspace(t);
    deploy("one", ["assets/a1.js"]);
    writeFileSync(join(dir, "exits"), `${failing} 1\n`);
    const { run, pages } = deploy("two", ["assets/a2.js"]);
    assert.notEqual(run.status, 0);
    assert.deepEqual(pages, during);
    // What action.yml restores next time: the kept folder is saved only after a run that worked.
    rmSync(join(dir, ".new-site"), { recursive: true, force: true });
    assert.deepEqual(deploy("three", ["assets/a3.js"]).pages, ["three"]);
  }
});

test("a site can move its hashed files to another folder", (t) => {
  const { deploy } = workspace(t);
  deploy("one", ["assets/a1.js"]);
  const { run, pages } = deploy("two", ["_astro/a2.js"], { HASHED: "_astro" });
  assert.equal(run.status, 0, run.stderr);
  assert.deepEqual(pages, ["one", "two"]);
});

test("a wrong folder stops before anything deploys", (t) => {
  const { deploy } = workspace(t);
  const { run, pages } = deploy("one", ["index.js"]);
  assert.equal(run.status, 1);
  assert.match(run.stdout, /check the site and hashed inputs/);
  assert.deepEqual(pages, []);
});
