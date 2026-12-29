import assert from "node:assert/strict";
import { test } from "node:test";
import { pullRequestText, willMerge } from "../npm-advisories/npm-advisories.mjs";
import { advisoriesOf, cargo, lockedCrates, vulnerableIn } from "./cargo-advisories.mjs";

const found = (name, version, id) => ({ advisory: { id, title: "Header injection" }, package: { name, version } });
const http = { name: "http", title: "Header injection", url: "https://rustsec.org/advisories/RUSTSEC-1" };

test("an audit gives each advisory once, and a failed fetch is not a clean audit", () => {
  const list = [found("http", "0.11.0", "RUSTSEC-1"), found("http", "0.12.0", "RUSTSEC-1")];
  assert.deepEqual(advisoriesOf(vulnerableIn(JSON.stringify({ vulnerabilities: { list } }))), [http]);
  assert.deepEqual(vulnerableIn('{"vulnerabilities":{"list":[]}}'), []);
  assert.equal(vulnerableIn(""), null);
  assert.equal(vulnerableIn("{}"), null);
});

test("a crate's locked versions leave out what only depends on it, and longer names", () => {
  const lock = '[[package]]\nname = "http"\nversion = "0.11.0"\n\n[[package]]\nname = "http-body"\nversion = "1.0.0"\ndependencies = [\n "http 0.12.0",\n]\n\n[[package]]\nname = "http"\nversion = "0.12.0"\n';
  assert.deepEqual(lockedCrates(lock, "http"), ["0.11.0", "0.12.0"]);
});

test("the pull request and its branches are the cargo job's own", () => {
  const { title, body } = pullRequestText([http], [], ["http 0.12.2"], [], cargo);
  assert.equal(title, "Fix RustSec advisories: install http 0.12.2");
  assert.match(body, /- `http`: \[Header injection\]/);
  assert.match(body, /engine\/\.cargo\/audit\.toml/);
  const failed = { mergeable: "MERGEABLE", commits: { nodes: [{ commit: { statusCheckRollup: { state: "FAILURE" } } }] } };
  assert.equal(willMerge({ ...failed, headRefName: "cargo-advisories/1-2" }, cargo), true);
  assert.equal(willMerge({ ...failed, headRefName: "npm-advisories/1-2" }, cargo), false);
});
