import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fixedIn, mergedFile, pullRequestText, willMerge } from "../npm-advisories/npm-advisories.mjs";
import { cargo, changes, fix, fixedBy, lockedCrates, order, usesOlder, vulnerableIn } from "./cargo-advisories.mjs";
import { indexPath } from "./registry.mjs";

const CHECKSUM = "0".repeat(64);
const open = (name, version, id = "RUSTSEC-1") => ({ name, version, title: "Header injection", url: `https://rustsec.org/advisories/${id}` });

/** Runs the real cargo on made-up crates. `crates` gives each release's dependencies, and `advisories` the releases each covers. */
async function fixed({ asks, locked, crates, advisories, yanked = [], lastFirst = false }) {
  const dir = mkdtempSync(join(tmpdir(), "advisories-test-"));
  try {
    mkdirSync(join(dir, "engine", "src"), { recursive: true });
    writeFileSync(join(dir, "engine", "src", "lib.rs"), "");
    const toml = Object.entries(asks).map(([name, range]) => `${name} = "${range}"`).join("\n");
    writeFileSync(join(dir, "engine", "Cargo.toml"), `[package]\nname = "app"\nversion = "1.0.0"\nedition = "2021"\n[dependencies]\n${toml}\n`);
    const entry = (name, version, deps, source) => `\n[[package]]\nname = "${name}"\nversion = "${version}"\n${source}dependencies = [\n${deps.map((dep) => ` "${dep}",\n`).join("")}]\n`;
    const named = (name) => { const all = locked.filter((each) => each.startsWith(`${name}@`)); return (range) => (all.length > 1 ? `${name} ${all.map((each) => each.split("@")[1]).find((version) => version.startsWith(range))}` : name); };
    const lines = (deps) => Object.entries(deps).map(([name, range]) => named(name)(range));
    const registry = `source = "registry+https://github.com/rust-lang/crates.io-index"\nchecksum = "${CHECKSUM}"\n`;
    writeFileSync(join(dir, "engine", "Cargo.lock"), `version = 4\n${entry("app", "1.0.0", lines(asks), "")}${locked.map((each) => { const [name, version] = each.split("@"); return entry(name, version, lines(crates[name][version]), registry); }).join("")}`);
    const index = async (path) => {
      const name = Object.keys(crates).find((each) => indexPath(each) === path);
      return name ? Object.entries(crates[name]).map(([vers, deps]) => JSON.stringify({ name, vers, deps: Object.entries(deps).map(([dep, range]) => ({ name: dep, req: /^\d/.test(range) ? `^${range}` : range, features: [], optional: false, default_features: true, target: null, kind: "normal" })), cksum: CHECKSUM, features: {}, yanked: yanked.includes(`${name}@${vers}`) })).join("\n") : null;
    };
    const found = (folder) => lockedCrates(readFileSync(join(folder, "engine", "Cargo.lock"), "utf8")).flatMap((crate) => (
      Object.entries(advisories).filter(([, covered]) => covered.includes(crate)).map(([id]) => open(...crate.split("@"), id))
    ));
    const audit = async (folder) => (lastFirst ? found(folder).reverse() : found(folder));
    const left = await fix(dir, { audit, index });
    return { left: left.map(({ name, version, url }) => `${name}@${version} ${url.split("/").pop()}`), locked: lockedCrates(readFileSync(join(dir, "engine", "Cargo.lock"), "utf8")) };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("a compatible release fixes only the crate that needs it", async () => {
  assert.deepEqual(await fixed({
    asks: { http: "0.12", log: "1.0" }, locked: ["http@0.12.0", "log@1.0.0"],
    crates: { http: { "0.12.0": {}, "0.12.2": {} }, log: { "1.0.0": {}, "1.0.1": {} } },
    advisories: { A: ["http@0.12.0"] },
  }), { left: [], locked: ["http@0.12.2", "log@1.0.0"] });
});

test("an update that clears some of a crate's advisories is kept, and one that clears none is not", async () => {
  const crates = { webpki: { "0.101.1": {}, "0.101.7": {}, "0.103.0": {} } };
  const some = { A: ["webpki@0.101.1"], B: ["webpki@0.101.1", "webpki@0.101.7"] };
  assert.deepEqual(await fixed({ asks: { webpki: "0.101" }, locked: ["webpki@0.101.1"], crates, advisories: some }), { left: ["webpki@0.101.7 B"], locked: ["webpki@0.101.7"] });
  assert.deepEqual(await fixed({ asks: { webpki: "0.101" }, locked: ["webpki@0.101.1"], crates, advisories: { B: some.B } }), { left: ["webpki@0.101.1 B"], locked: ["webpki@0.101.1"] });
});

test("one locked version is fixed while another of the same crate is stuck", async () => {
  assert.deepEqual(await fixed({
    asks: { old: "1.0", ring: "0.17" }, locked: ["old@1.0.0", "ring@0.16.20", "ring@0.17.5"],
    crates: { old: { "1.0.0": { ring: "0.16" } }, ring: { "0.16.20": {}, "0.17.5": {}, "0.17.14": {} } },
    advisories: { A: ["ring@0.16.20", "ring@0.17.5"] },
  }), { left: ["ring@0.16.20 A"], locked: ["old@1.0.0", "ring@0.16.20", "ring@0.17.14"] });
});

test("the crates above a vulnerable one move when that is the fix, and unrelated ones stay", async () => {
  const crates = {
    tls: { "1.0.0": { sct: "0.7" }, "1.0.1": { sct: "0.8" } },
    sct: { "0.7.0": { ring: "0.16" }, "0.8.0": { ring: "0.17" } },
    ring: { "0.16.20": {}, "0.17.14": {} },
    log: { "1.0.0": {}, "1.0.1": {} },
  };
  const start = { asks: { tls: "1.0", log: "1.0" }, locked: ["log@1.0.0", "ring@0.16.20", "sct@0.7.0", "tls@1.0.0"], advisories: { A: ["ring@0.16.20"] } };
  assert.deepEqual(await fixed({ ...start, crates }), { left: [], locked: ["log@1.0.0", "ring@0.17.14", "sct@0.8.0", "tls@1.0.1"] });
  const stuck = { ...crates, tls: { "1.0.0": { sct: "0.7" }, "2.0.0": { sct: "0.8" } } };
  assert.deepEqual(await fixed({ ...start, crates: stuck }), { left: ["ring@0.16.20 A"], locked: start.locked });
});

test("a fix never adds an advisory: it takes a release that brings none, or none at all", async () => {
  const start = { asks: { sct: "0.7" }, locked: ["sct@0.7.0"], advisories: { A: ["sct@0.7.0"], B: ["untrusted@0.9.0"] } };
  const untrusted = { "0.9.0": {} };
  const only = { sct: { "0.7.0": {}, "0.7.2": { untrusted: "0.9" } }, untrusted };
  assert.deepEqual(await fixed({ ...start, crates: only }), { left: ["sct@0.7.0 A"], locked: ["sct@0.7.0"] });
  const between = { sct: { ...only.sct, "0.7.1": {} }, untrusted };
  assert.deepEqual(await fixed({ ...start, crates: between }), { left: [], locked: ["sct@0.7.1"] });
  assert.deepEqual(await fixed({ ...start, crates: only, advisories: { A: start.advisories.A } }), { left: [], locked: ["sct@0.7.2", "untrusted@0.9.0"] });
});

test("a crate that has nothing to do with it never stops a fix", async () => {
  const crates = {
    tls: { "1.0.0": { sct: "0.7" }, "1.0.1": { sct: "0.8" } },
    sct: { "0.7.0": { ring: "0.16" }, "0.8.0": { ring: "0.17" } },
    ring: { "0.16.20": {}, "0.17.14": {} },
  };
  const start = { asks: { tls: "1.0", log: "1.0" }, advisories: { A: ["ring@0.16.20"] } };
  const locked = ["log@1.0.0", "ring@0.16.20", "sct@0.7.0", "tls@1.0.0"];
  const done = ["log@1.0.0", "ring@0.17.14", "sct@0.8.0", "tls@1.0.1"];
  assert.deepEqual(await fixed({ ...start, locked, crates: { ...crates, log: { "1.0.0": {} } }, yanked: ["log@1.0.0"] }), { left: [], locked: done });
  for (const other of ["0.9.0", "2.0.0"]) {
    assert.deepEqual(await fixed({
      ...start, asks: { ...start.asks, old: "1.0" }, locked: [...locked, "old@1.0.0"],
      crates: { ...crates, log: { "1.0.0": {}, "1.0.1": { old: other.slice(0, 3) } }, old: { "1.0.0": {}, [other]: {} } },
      advisories: { ...start.advisories, B: ["old@1.0.0", `old@${other}`] },
    }), { left: ["old@1.0.0 B"], locked: ["log@1.0.0", "old@1.0.0", "ring@0.17.14", "sct@0.8.0", "tls@1.0.1"] });
  }
});

test("nor does it when what they share has another advisory, or the unrelated crate can't move at all", async () => {
  const start = { asks: { tls: "1.0", log: "1.0" }, locked: ["log@1.0.0", "ring@0.16.20", "sct@0.7.0", "tls@1.0.0"] };
  const crates = {
    tls: { "1.0.0": { sct: "0.7" }, "1.0.1": { sct: "0.8" } },
    sct: { "0.7.0": { ring: "0.16" }, "0.8.0": { ring: "0.17" } },
    ring: { "0.16.20": {}, "0.17.14": {}, "0.18.0": {} },
  };
  const done = ["log@1.0.0", "ring@0.17.14", "sct@0.8.0", "tls@1.0.1"];
  assert.deepEqual(await fixed({ ...start, crates: { ...crates, log: { "1.0.0": {}, "1.0.1": { ring: "0.18" } } }, advisories: { A: ["ring@0.16.20"], B: ["ring@0.16.20", "ring@0.17.14", "ring@0.18.0"] } }), { left: ["ring@0.17.14 B"], locked: done });
  assert.deepEqual(await fixed({
    ...start, asks: { ...start.asks, old: "1.0" }, locked: [...start.locked, "old@1.0.0"],
    crates: { ...crates, sct: { ...crates.sct, "0.8.0": { ring: "0.17", old: "1.1" } }, old: { "1.0.0": {}, "1.1.0": {}, "2.0.0": {} }, log: { "1.0.0": {}, "1.0.1": { old: "2.0" } } },
    advisories: { A: ["ring@0.16.20"], B: ["old@1.0.0", "old@1.1.0", "old@2.0.0"] },
  }), { left: ["old@1.1.0 B"], locked: ["log@1.0.0", "old@1.1.0", "ring@0.17.14", "sct@0.8.0", "tls@1.0.1"] });
  assert.deepEqual(await fixed({ ...start, crates: { ...crates, log: { "1.0.0": {}, "1.0.1": { y: "1.0" } }, y: { "1.0.0": { log: "1.0" } } }, advisories: { A: ["ring@0.16.20"] } }), { left: [], locked: done });
});

test("no crate ends up using an older version of something, whether it moved or not", async () => {
  const uses = (x, ring) => `[[package]]\nname = "x"\nversion = "${x}"\ndependencies = [\n "ring ${ring}",\n]\n`;
  assert.equal(usesOlder(uses("1.0.0", "0.17.5"), uses("1.0.0", "0.16.20")), true);
  assert.equal(usesOlder(uses("1.0.0", "0.17.5"), uses("1.0.1", "0.16.20")), true);
  assert.equal(usesOlder(uses("1.0.0", "0.17.5"), uses("2.0.0", "0.16.20")), true);
  assert.equal(usesOlder(uses("1.0.0", "0.16.20"), uses("1.0.1", "0.17.5")), false);
  const lines = `${uses("1.0.0", "0.16.20")}\n${uses("2.0.0", "0.17.5")}`;
  assert.equal(usesOlder(lines, `${uses("1.0.1", "0.16.20")}\n${uses("2.0.0", "0.17.5")}`), false);
  // A second, older copy that only a crate new to it needs sends nothing back.
  assert.deepEqual(await fixed({
    asks: { x: "1.0", r: "0.9" }, locked: ["r@0.9.0", "x@1.0.0"], advisories: { A: ["x@1.0.0"] },
    crates: { x: { "1.0.0": {}, "1.0.1": { r: "0.6" } }, r: { "0.6.0": {}, "0.9.0": {} } },
  }), { left: [], locked: ["r@0.6.0", "r@0.9.0", "x@1.0.1"] });
  // That copy usually brings older copies of what it uses itself.
  const rand = { "0.8.0": { core: "0.6" }, "0.9.0": { core: "0.9" } };
  const start = { asks: { x: "1.0", rand: "0.9" }, advisories: { A: ["x@1.0.0"] } };
  const core = { "0.6.0": {}, "0.9.0": {} };
  assert.deepEqual(await fixed({ ...start, locked: ["core@0.9.0", "rand@0.9.0", "x@1.0.0"], crates: { x: { "1.0.0": {}, "1.0.1": { rand: "0.8" } }, rand, core } }), { left: [], locked: ["core@0.6.0", "core@0.9.0", "rand@0.8.0", "rand@0.9.0", "x@1.0.1"] });
  const back = ["core@0.9.0", "rand@0.9.0", "x@1.0.0"];
  assert.deepEqual(await fixed({ ...start, locked: back, crates: { x: { "1.0.0": { rand: "0.9" }, "1.0.1": { rand: "0.8" } }, rand, core } }), { left: ["x@1.0.0 A"], locked: back });
});

test("two fixes together send nothing back that either alone wouldn't", async () => {
  const start = {
    asks: { x: "1.0", z: "1.0" }, locked: ["r@0.9.0", "x@1.0.0", "z@1.0.0"],
    crates: { x: { "1.0.0": { r: "0.9" }, "1.0.1": {}, "1.0.2": { r: "0.6" } }, z: { "1.0.0": { x: ">=1.0.0, <1.0.2" }, "1.0.1": { x: ">=1.0.2, <2" } }, r: { "0.6.0": {}, "0.9.0": {} } },
  };
  const done = { left: ["z@1.0.0 B"], locked: ["x@1.0.1", "z@1.0.0"] };
  assert.deepEqual(await fixed({ ...start, advisories: { A: ["x@1.0.0"], B: ["z@1.0.0"] } }), done);
  assert.deepEqual(await fixed({ ...start, advisories: { B: ["z@1.0.0"], A: ["x@1.0.0"] }, lastFirst: true }), done);
  assert.deepEqual(await fixed({ ...start, advisories: { B: ["z@1.0.0"] } }), { left: ["z@1.0.0 B"], locked: start.locked });
});

test("a fix never goes back to an older release", async () => {
  const web = { asks: { web: "1.0" }, locked: ["bad@1.0.0", "web@1.0.9"], advisories: { A: ["bad@1.0.0"] } };
  const crates = { web: { "1.0.0": {}, "1.0.9": { bad: "1.0" } }, bad: { "1.0.0": {} } };
  assert.deepEqual(await fixed({ ...web, crates }), { left: ["bad@1.0.0 A"], locked: web.locked });
  assert.deepEqual(await fixed({ ...web, crates: { ...crates, web: { ...crates.web, "1.0.10": {} } } }), { left: [], locked: ["web@1.0.10"] });
  assert.equal(order("1.0.0-rc.2", "1.0.0-rc.10") < 0 && order("1.0.0-rc.1", "1.0.0") < 0 && order("1.0.10", "1.0.9") > 0, true);
});

test("an advisory whose versions can't go together leaves the others their fix", async () => {
  const crates = { x: { "1.0.0": {}, "1.0.1": { y: "1.0" } }, y: { "1.0.0": { x: "1.0" } }, http: { "0.12.0": {}, "0.12.2": {} } };
  assert.deepEqual(await fixed({ asks: { x: "1.0", http: "0.12" }, locked: ["http@0.12.0", "x@1.0.0"], crates, advisories: { A: ["x@1.0.0"], B: ["http@0.12.0"] } }), { left: ["x@1.0.0 A"], locked: ["http@0.12.2", "x@1.0.0"] });
});

test("another branch counts by what main will hold once it has merged", () => {
  const lock = (...crates) => crates.map((crate) => `[[package]]\nname = "${crate.split("@")[0]}"\nversion = "${crate.split("@")[1]}"\nsource = "registry+x"\nchecksum = "${crate}"\n`).join("\n");
  const after = (...lists) => { const text = mergedFile(...lists.map((list) => lock(...list))); return text && lockedCrates(text); };
  assert.deepEqual(after(["a@1.0.0", "foo@1.2.0", "z@1.0.0"], ["a@1.0.0", "z@1.0.0"], ["a@1.0.0", "z@1.0.1"]), ["a@1.0.0", "foo@1.2.0", "z@1.0.1"]);
  assert.deepEqual(after(["a@1.0.0", "foo@1.2.0"], ["a@1.0.0", "foo@1.2.0"], ["a@1.0.0", "foo@1.2.1"]), ["a@1.0.0", "foo@1.2.1"]);
  assert.equal(after(["foo@1.2.0"], ["foo@1.1.0"], ["foo@1.1.1"]), null);
});

test("a crates.io that doesn't answer fails the run instead of calling an advisory stuck", async () => {
  const crates = new Proxy({ http: { "0.12.0": {} } }, { ownKeys: () => { throw new Error("no answer"); } });
  await assert.rejects(fixed({ asks: { http: "0.12" }, locked: ["http@0.12.0"], crates, advisories: { A: ["http@0.12.0"] } }), /no answer/);
});

test("a version that only gave way to another vulnerable one isn't fixed", () => {
  const before = [open("http", "0.11.0"), open("http", "0.12.0")];
  assert.deepEqual(fixedIn(before, [before[0]]), [before[1]]);
  assert.deepEqual(fixedIn(before, [before[0], open("http", "0.12.1")]), []);
  assert.deepEqual(fixedIn([open("http", "0.12.0", "A"), open("http", "0.12.0", "B")], [open("http", "0.12.1", "B")]), [open("http", "0.12.0", "A")]);
});

test("a failed fetch is not a clean audit", () => {
  const list = [{ advisory: { id: "RUSTSEC-1", title: "Header injection" }, package: { name: "http", version: "0.12.0" } }];
  assert.deepEqual(vulnerableIn(JSON.stringify({ vulnerabilities: { list } })), [open("http", "0.12.0")]);
  assert.deepEqual(vulnerableIn('{"vulnerabilities":{"list":[]}}'), []);
  assert.equal(vulnerableIn(""), null);
  assert.equal(vulnerableIn("{}"), null);
});

test("the pull request and its branches are the cargo job's own", () => {
  const lock = (...crates) => crates.map((crate) => `[[package]]\nname = "${crate.split("@")[0]}"\nversion = "${crate.split("@")[1]}"\nsource = "registry+x"\n`).join("\n");
  const text = (was, is, fixes, left = []) => {
    const [before, after] = [lock(...was), lock(...is)];
    return pullRequestText(fixes, left, { ...fixedBy(fixes, left, before, after), changes: changes(before, after) }, [], cargo);
  };
  const { title, body, note } = text(["ascii@1.0.0", "http@0.12.0"], ["http@0.12.2", "log@1.0.0"], [open("http", "0.12.0")]);
  assert.equal(note, "Ouroboros now builds with http 0.12.2, which fixes published security advisories.\n");
  assert.match(body, /- `ascii` 1\.0\.0 is no longer used\n- `http` 0\.12\.0 → 0\.12\.2\n- `log` 1\.0\.0 is new\n/);
  assert.equal(title, "Fix RustSec advisories: install http 0.12.2");
  assert.match(body, /- `http` 0\.12\.0: \[Header injection\]/);
  assert.match(body, /engine\/\.cargo\/audit\.toml/);

  const unused = text(["ring@0.16.20", "ring@0.17.5", "x@1.0.0"], ["ring@0.16.20", "x@1.0.1"], [open("ring", "0.17.5")]);
  assert.equal(unused.title, "Fix RustSec advisories: drop ring 0.17.5");
  assert.equal(unused.note, "Ouroboros no longer builds with ring 0.17.5, which has published security advisories.\n");
  assert.match(unused.body, /\nDrops ring 0\.17\.5\. If/);
  assert.equal(text(["ring@0.16.20"], [], [open("ring", "0.16.20")]).title, unused.title.replace("0.17.5", "0.16.20"));
  assert.equal(text(["a@1.0.0", "ring@0.16.20"], ["a@1.0.1", "ring@0.17.5"], [open("ring", "0.16.20")], [open("ring", "0.17.5")]).title, unused.title.replace("0.17.5", "0.16.20"));
  const copy = text(["r@0.9.0", "x@1.0.0"], ["r@0.6.0", "x@1.0.1"], [open("x", "1.0.0"), open("r", "0.9.0", "RUSTSEC-2")]);
  assert.equal(copy.title, "Fix RustSec advisories: install x 1.0.1; drop r 0.9.0");
  assert.equal(copy.note, "Ouroboros now builds with x 1.0.1, which fixes published security advisories, and no longer with r 0.9.0, which has published security advisories.\n");
  assert.match(copy.body, /- `r` 0\.6\.0 is new\n- `r` 0\.9\.0 is no longer used\n- `x` 1\.0\.0 → 1\.0\.1\n/);

  const failed = { mergeable: "MERGEABLE", commits: { nodes: [{ commit: { statusCheckRollup: { state: "FAILURE" } } }] } };
  assert.equal(willMerge({ ...failed, headRefName: "cargo-advisories/1-2" }, cargo), true);
  assert.equal(willMerge({ ...failed, headRefName: "npm-advisories/1-2" }, cargo), false);
});
