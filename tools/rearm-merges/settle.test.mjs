import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { after, test } from "node:test";
import { settleHunk, settleImports, settleTree, wrongNames } from "./merge-words.mjs";
import { mayTryToSettle, offerDropped, setTransport } from "./rearm-merges.mjs";
import { REPO, SESSION, claimText, finish, make, pick, readClaims, releaseText, repository, triedBefore, writeClaim } from "./settle.mjs";

const top = mkdtempSync(join(tmpdir(), "settle-test-"));
after(() => rmSync(top, { recursive: true, force: true }));
// mergiraf isn't on every machine, and what it does is its own to test. This one merges as git does.
const mergiraf = join(top, "mergiraf");
writeFileSync(mergiraf, `#!/bin/sh\nexec git merge-file -p --diff3 -L main -L base -L "pull request" "$3" "$2" "$4"\n`);
chmodSync(mergiraf, 0o755);
const settle = (dir, base, head) => settleTree(dir, base, head, { mergiraf });

const HOUR = 3600_000;
const now = Date.now(); // The claims these tests write in git get the real time, so a fixed one here turns old.
const ago = (hours) => new Date(now - hours * HOUR).toISOString();

// A repository on "GitHub" with a pull request, and a clone of it. `pr` and `main` say what each makes of engine/a.rs, or of more files.
let count = 0;
function setUp({ start = "one\ntwo\nthree\n", main, pr }) {
  const github = join(top, `github-${++count}`), dir = join(top, `clone-${count}`);
  const git = (at, ...args) => execFileSync("git", ["-C", at, "-c", "user.name=A Person", "-c", "user.email=person@example.com", ...args], { encoding: "utf8", stdio: ["pipe", "pipe", "pipe"] }).trim();
  const write = (files, message) => {
    for (const [path, text] of Object.entries(typeof files === "string" ? { "engine/a.rs": files } : files)) {
      mkdirSync(join(github, path, ".."), { recursive: true });
      writeFileSync(join(github, path), text);
    }
    git(github, "add", "-A");
    git(github, "commit", "-qm", message);
  };
  execFileSync("git", ["init", "-q", "-b", "main", github]);
  git(github, "config", "uploadpack.allowAnySHA1InWant", "true");
  write(start, "Start");
  git(github, "switch", "-qc", "fix");
  for (const [i, files] of [pr].flat().entries()) write(files, `Fix it, part ${i + 1}`);
  const head = git(github, "rev-parse", "HEAD");
  git(github, "switch", "-q", "main");
  write(main, "Main moves");
  execFileSync("git", ["clone", "-q", github, dir]);
  const repo = repository(dir, { token: "", url: github });
  return { repo, github, head, base: git(github, "rev-parse", "main"), git: (...args) => git(github, ...args) };
}

const pull = (head, more = {}) => ({
  number: 7, title: "Fix it", headRefName: "fix", baseRefName: "main", body: "", mergeable: "CONFLICTING", isDraft: false, isInMergeQueue: false, autoMergeRequest: null,
  repository: { nameWithOwner: REPO }, mergeQueue: { configuration: { mergeMethod: "REBASE" } }, comments: { totalCount: 0, nodes: [] }, labels: { nodes: [] },
  commits: { nodes: [{ commit: { oid: head, committedDate: ago(9) } }] },
  lastMove: { nodes: [{ __typename: "RemovedFromMergeQueueEvent", createdAt: ago(0.1), actor: { login: "ouro-merge-keeper" } }] },
  timelineItems: { nodes: [{ createdAt: ago(0.1) }] }, ...more,
});
const look = (at, pr, more) => {
  const said = [];
  const picked = pick(at.repo, [pr].flat(), { now, settle, elsewhere: () => null, log: (line) => said.push(line), ...more });
  return { picked, said: said.join("\n") };
};
const apart = { start: "let a = one(x, y);\n", main: "let a = two(x, y);\n", pr: "let a = one(x, z);\n" };

// What try-settled.sh leaves for finish.
function tried(at, verdict, bundle) {
  const results = join(top, `results-${count}`);
  mkdirSync(join(results, "settled-7"), { recursive: true });
  if (bundle) at.repo.must(["bundle", "create", "-q", join(results, "settled-7", "settled.bundle"), `${at.base}..HEAD`]);
  writeFileSync(join(results, "settled-7", "verdict"), `${verdict}\n`);
  return results;
}

const noClaims = () => { throw Object.assign(new Error("x"), { stderr: "gh: Not Found (HTTP 404)" }); }; // as GitHub answers where nobody has claimed

test("a conflict with one sensible answer gets it, and any other gets none", () => {
  assert.equal(settleHunk(["new\n", "old\n", "old\n"]), "new\n");
  assert.equal(settleHunk(["old\n", "old\n", "new\n"]), "new\n");
  assert.equal(settleHunk(["a\n", "", "b\n"]), "a\nb\n");
  assert.equal(settleHunk(["a\nb\n", "", "b\n"]), "a\nb\n", "main has it already");
  assert.equal(settleHunk(["pub use a;\n", "", "use a;\n"]), "pub use a;\nuse a;\n", "a part of a line isn't the line");
  assert.equal(settleHunk(["f(a, B)\n", "f(a, b)\n", "f(A, b)\n"]), "f(A, B)\n");
  assert.equal(settleHunk(["say \"é\\n\" two\n", "say \"é\\n\" one\n", "tell \"é\\n\" one\n"]), "tell \"é\\n\" two\n");
  assert.equal(settleHunk(["x = 2;\n", "x = 1;\n", "x = 3;\n"]), null);
  assert.equal(settleHunk(["a c\n", "a b\n", "a\n"]), null, "changes that touch");
});

test("an import list both sides changed keeps what either added, without what either took out", () => {
  const merged = (...texts) => { const made = settleImports(texts); assert.equal(new Set(made).size, 1, "no conflict is left"); return made[0]; };
  assert.equal(merged("use a::{b, c};\n", "use a::{b, c, d};\n", "use a::{\n    c, e::{x, y},\n};\n"), "use a::{c, d, e::{x, y}};\n");
  assert.equal(merged("pub(crate) use a::b::{c};\n", "pub(crate) use a::b::{c, d as e};\n", "pub(crate) use a::b::{c, self};\n"), "pub(crate) use a::b::{c, d as e, self};\n");
  for (const [why, ...texts] of [
    ["only one side changed it", "use a::{b};\n", "use a::{b, c};\n", "use a::{b};\n"],
    ["a comment in it", "use a::{b};\n", "use a::{b, /* why */ c};\n", "use a::{b, d};\n"],
    ["the same path twice", "use a::{b};\nuse a::{c};\n", "use a::{b, x};\nuse a::{c};\n", "use a::{b, y};\nuse a::{c};\n"],
    ["nothing left of it", "use a::{b, c};\n", "use a::{b};\n", "use a::{c};\n"],
    ["main put it under a condition", "use a::{b};\n", "\nfn f() {}\n\n#[cfg(unix)]\nuse a::{b, c};\n", "use a::{b, d};\n"],
    ["one is public", "use a::{b};\n", "pub use a::{b, c};\n", "use a::{b, d};\n"],
  ]) assert.deepEqual(settleImports(texts), texts, why);
});

test("nothing is settled when one file's conflict has no answer, or the two sides added a file each", () => {
  const two = setUp({ start: { "engine/a.rs": "a b\n", "engine/b.rs": "1\n" }, main: { "engine/a.rs": "A b\n", "engine/b.rs": "2\n" }, pr: { "engine/a.rs": "a B\n", "engine/b.rs": "3\n" } });
  two.repo.must(["fetch", "-q", "origin", two.head]);
  assert.equal(settle(two.repo.dir, two.base, two.head).why, "a conflict in engine/b.rs has no one answer");
  const added = setUp({ main: { "engine/new.rs": "1\n" }, pr: { "engine/new.rs": "2\n" } });
  added.repo.must(["fetch", "-q", "origin", added.head]);
  assert.equal(settle(added.repo.dir, added.base, added.head).why, "only one side has engine/new.rs");
});

test("a dropped pull request nobody has is claimed, tried, pushed on its own branch and released", () => {
  const at = setUp({ ...apart, pr: ["let a = one(x, w);\n", "let a = one(x, z);\n"] });
  const { picked } = look(at, pull(at.head));
  assert.deepEqual(picked, [{ number: 7, head: at.head, base: at.base, branch: "fix", title: "Fix it" }]);
  assert.match(at.git("log", "-1", "--format=%B", "refs/ouro-claims/7"), /<!-- ouro-claim: conflict-script -->/);

  const settled = make(at.repo, picked[0], { settle });
  assert.equal(at.repo.must(["show", `${settled}:engine/a.rs`]), "let a = two(x, z);");
  assert.equal(at.repo.must(["log", "-1", "--format=%P|%an|%B", settled]), `${at.base}|A Person|Fix it`);
  const results = relative(process.cwd(), tried(at, "yes", true)); // as the workflow names it, while git runs in the clone
  const wrote = [];
  setTransport((query, vars) => query.startsWith("mutation") ? void wrote.push(vars.b) : { repository: { pullRequest: { id: "P", state: "OPEN", isInMergeQueue: false, headRefOid: at.head } } });
  assert.deepEqual(finish(at.repo, picked, results, { elsewhere: () => null, log() {} }), { failed: 0 });
  assert.equal(at.git("rev-parse", "fix"), settled);
  assert.match(at.git("log", "-1", "--format=%B", "refs/ouro-claims/7"), /<!-- ouro-claim-release: conflict-script -->/);
  assert.equal(wrote.length, 1);
  assert.ok(wrote[0].includes(at.head), "says where the branch was");
  assert.ok(wrote[0].includes(`<!-- ouro-settled: ${settled} -->`), "and what the script made");
});

test("one the script settled that conflicts again is free at once, because nobody is behind that push", () => {
  const made = "c".repeat(40), keeper = { login: "ouro-merge-keeper" };
  const note = { author: keeper, createdAt: ago(0.5), body: `Settled.\n\n<!-- ouro-settled: ${made} -->` };
  const free = (more, head = made) => mayTryToSettle(pull(head, { comments: { totalCount: 1, nodes: [note] }, commits: { nodes: [{ commit: { oid: head, committedDate: ago(0.6) } }] }, forcePushed: { nodes: [{ createdAt: ago(0.5) }] }, ...more }), now);
  assert.equal(free(), true);
  assert.equal(free({}, "d".repeat(40)), false, "somebody pushed since");
  assert.equal(free({ comments: { totalCount: 0, nodes: [] } }), false, "the push wasn't the script's");
  assert.equal(free({ lastArmed: { nodes: [{ createdAt: ago(0.3), actor: { login: "somebody" } }] } }), false, "somebody turned auto-merge on since");
  // A worker who turned it on and left is still gone after the script's push.
  const said = (body, hours) => ({ author: { login: "somebody" }, authorAssociation: "MEMBER", body, createdAt: ago(hours) });
  const left = [said("Claimed by lane-a: building this now.\n\n<!-- ouro-claim: lane-a -->", 0.9), said("Released by lane-a: pushed.\n\n<!-- ouro-claim-release: lane-a -->", 0.7)];
  assert.equal(free({ comments: { totalCount: 3, nodes: [...left, note] }, lastArmed: { nodes: [{ createdAt: ago(0.8), actor: { login: "somebody" } }] } }), true);
});

test("one that GitHub isn't sure of is tried when git finds a conflict, and left when it doesn't", () => {
  const unknown = { mergeable: "UNKNOWN" };
  const at = setUp(apart);
  const { picked, said } = look(at, pull(at.head, unknown));
  assert.deepEqual(picked.map((pr) => pr.head), [at.head]);
  assert.match(said, /^1 are out .*, if the 1 that GitHub isn't sure of do conflict$/m);
  const clean = setUp({ start: { "engine/a.rs": "1\n", "engine/b.rs": "1\n" }, main: { "engine/a.rs": "2\n" }, pr: { "engine/b.rs": "2\n" } });
  const left = look(clean, pull(clean.head, unknown));
  assert.deepEqual(left.picked, []);
  assert.match(left.said, /#7: it has no conflict/);
  assert.match(look(at, pull(at.head, { ...unknown, isInMergeQueue: true })).said, /^0 are out/m, "a queued one is left alone");
});

test("one that main has moved against while it was tested isn't pushed, and is tried once more", () => {
  const after = (path, text) => {
    const at = setUp(apart);
    const [one] = look(at, pull(at.head)).picked;
    const settled = make(at.repo, one, { settle });
    const results = tried(at, "yes", true);
    writeFileSync(join(at.github, path), text);
    at.git("add", "-A");
    at.git("commit", "-qm", "Main moves again");
    const wrote = [];
    setTransport((query, vars) => query.startsWith("mutation") ? void wrote.push(vars.b) : { repository: { pullRequest: { id: "P", state: "OPEN", isInMergeQueue: false, headRefOid: at.head } } });
    assert.deepEqual(finish(at.repo, [one], results, { elsewhere: () => null, log() {} }), { failed: 0 });
    return { at, settled, wrote, results };
  };
  const harmless = after("engine/b.rs", "new\n");
  assert.equal(harmless.at.git("rev-parse", "fix"), harmless.settled);

  const { at, wrote, results } = after("engine/a.rs", "let a = three(x, y);\n");
  assert.equal(at.git("rev-parse", "fix"), at.head, "the branch is as it was");
  assert.deepEqual(wrote, [], "and nobody is told it's settled");
  assert.match(at.git("log", "-1", "--format=%B", "refs/ouro-claims/7"), /main got a change meanwhile/);
  const again = look(at, pull(at.head)).picked;
  assert.equal(again[0]?.base, at.git("rev-parse", "main"), "the next pass starts from the new main");

  make(at.repo, again[0], { settle });
  at.repo.must(["bundle", "create", "-q", join(results, "settled-7", "settled.bundle"), `${again[0].base}..HEAD`]);
  writeFileSync(join(at.github, "engine/a.rs"), "let a = four(x, y);\n");
  at.git("commit", "-qam", "And again");
  assert.deepEqual(finish(at.repo, again, results, { elsewhere: () => null, log() {} }), { failed: 0 });
  assert.match(at.git("log", "-1", "--format=%B", "refs/ouro-claims/7"), /main got a change meanwhile/);
  assert.match(look(at, pull(at.head)).said, /trying it never finished/, "then it's left for a box");

  const unsure = setUp(apart);
  const { picked } = look(unsure, pull(unsure.head));
  make(unsure.repo, picked[0], { settle });
  const git = (args, more) => args[0] === "merge-tree" ? { status: null, stdout: "", stderr: "", error: new Error("timed out") } : unsure.repo.git(args, more);
  setTransport(() => ({ repository: { pullRequest: { id: "P", state: "OPEN", isInMergeQueue: false, headRefOid: unsure.head } } }));
  const said = [];
  assert.deepEqual(finish({ ...unsure.repo, git }, picked, tried(unsure, "yes", true), { elsewhere: () => null, log: (line) => said.push(line) }), { failed: 1 });
  assert.match(said.join("\n"), /git merge-tree failed: timed out/);
  assert.equal(unsure.git("rev-parse", "fix"), unsure.head, "nothing is pushed when git can't tell");
});

test("one the queue can't replay, though it merges, becomes one commit, and is offered to a box if that fails", () => {
  // Its first commit conflicts with main, and its second takes that back.
  const at = setUp({ start: { "engine/a.rs": "1\n", "engine/b.rs": "1\n" }, main: { "engine/a.rs": "2\n" }, pr: [{ "engine/a.rs": "3\n", "engine/b.rs": "2\n" }, { "engine/a.rs": "1\n" }] });
  const told = { mergeable: "MERGEABLE", comments: { totalCount: 1, nodes: [{ author: { login: "ouro-merge-keeper" }, createdAt: ago(0.1), body: `It can't.\n\n<!-- ourostack:rearm-merges:replay:${at.head} -->` }] } };
  const { picked } = look(at, pull(at.head, told));
  assert.equal(picked.length, 1);
  assert.equal(look(at, pull(at.head, { ...told, mergeable: "UNKNOWN" })).picked.length, 1, "also while GitHub isn't sure of it");
  const settled = make(at.repo, picked[0], { settle });
  assert.equal(at.repo.must(["show", `${settled}:engine/a.rs`, `${settled}:engine/b.rs`]), "2\n2");
  assert.equal(at.repo.must(["rev-list", "--count", `${at.base}..${settled}`]), "1");

  const fits = setUp({ start: { "engine/a.rs": "1\n", "engine/b.rs": "1\n" }, main: { "engine/c.rs": "2\n" }, pr: [{ "engine/a.rs": "3\n" }, { "engine/b.rs": "2\n" }] });
  const was = (head) => ({ ...told, comments: { totalCount: 1, nodes: [{ ...told.comments.nodes[0], body: `<!-- ourostack:rearm-merges:replay:${head} -->` }] } });
  for (const mergeable of ["MERGEABLE", "UNKNOWN"]) assert.match(look(fits, pull(fits.head, { ...was(fits.head), mergeable })).said, /the queue can replay it now/);

  const offer = (more) => {
    const wrote = [];
    setTransport((query, vars) => query.startsWith("GET") ? noClaims() : query.startsWith("mutation") ? (wrote.push(vars.b ?? query), {}) : query.includes("label(name") ? { repository: { label: { id: "L" } } } : { node: { timelineItems: { nodes: [] } } });
    offerDropped([pull(at.head, { id: "P", ...told, ...more })], { now, log() {}, repos: [REPO] });
    return wrote;
  };
  assert.match(offer()[1], /can't replay one of its commits on `main`/);
  assert.deepEqual(offer({ labels: { nodes: [{ name: "dev-box" }] }, labelled: { nodes: [{ label: { name: "dev-box" }, actor: { login: "ouro-merge-keeper" }, createdAt: ago(0.05) }] } }), [], "the offer stays");
  assert.deepEqual(offer(was("another commit")), [], "somebody pushed since");
  assert.deepEqual(offer({ lastMove: { nodes: [{ __typename: "RemovedFromMergeQueueEvent", createdAt: ago(0.1), reason: "failed_checks", actor: { login: "github-merge-queue" } }] } }), [], "it fitted after all, and failed its own checks");

  const landed = setUp({ start: { "engine/a.rs": "1\n" }, main: { "engine/a.rs": "3\n" }, pr: [{ "engine/a.rs": "2\n" }, { "engine/a.rs": "3\n" }] });
  assert.match(look(landed, pull(landed.head, was(landed.head))).said, /main has all of it already/);
});

test("one that fails its tests is left as it was, released, and not tried again until somebody pushes", () => {
  const at = setUp(apart);
  const { picked } = look(at, pull(at.head));
  setTransport(() => assert.fail("nothing to ask GitHub"));
  assert.deepEqual(finish(at.repo, picked, tried(at, "no: it doesn't compile cleanly"), { log() {} }), { failed: 0 });
  assert.equal(at.git("rev-parse", "fix"), at.head);
  const again = look(at, pull(at.head));
  assert.deepEqual(again.picked, []);
  assert.match(again.said, /a script tried it and couldn't/);
  assert.equal(triedBefore(readClaims(at.repo, 7).kept, "another commit"), null);
  const before = { body: releaseText(at.head, "no", "a script settled its conflict, but it doesn't compile cleanly.") };
  assert.equal(triedBefore([before], at.head), null, "one that failed under older rules is tried with the new ones");
});

test("a try that never finished is made once more, then no more", () => {
  const at = setUp(apart);
  for (const more of [1, 1, 0]) {
    const { picked } = look(at, pull(at.head));
    assert.equal(picked.length, more);
    assert.deepEqual(finish(at.repo, picked, join(top, "nothing"), { log() {} }), { failed: 0 });
  }
});

test("a claim left by a pass that was cut off is released, and nobody else's is", () => {
  const at = setUp(apart);
  assert.equal(look(at, pull(at.head)).picked.length, 1);
  writeClaim(at.repo, 8, null, "Claimed by box: building this now.\n\n<!-- ouro-claim: box -->");
  assert.match(look(at, []).said, /^#7: freed it from a pass that was cut off/);
  assert.match(at.git("log", "-1", "--format=%B", "refs/ouro-claims/7"), /ouro-claim-release: conflict-script/);
  assert.equal(at.git("rev-list", "--count", "refs/ouro-claims/8"), "1");
  assert.equal(look(at, pull(at.head)).picked.length, 1, "and it's tried again");
});

test("nothing is pushed over somebody's push, or once somebody else has the claim", () => {
  for (const taken of [false, true]) {
    const at = setUp(apart);
    const { picked } = look(at, pull(at.head));
    make(at.repo, picked[0], { settle });
    const results = tried(at, "yes", true);
    if (taken) writeClaim(at.repo, 7, readClaims(at.repo, 7).tip, `Taken over by box from ${SESSION}: it's mine\n\n<!-- ouro-claim: box -->`);
    else at.git("update-ref", "refs/heads/fix", at.base); // after GitHub was asked, so only the lease can see it
    setTransport(() => ({ repository: { pullRequest: { id: "P", state: "OPEN", isInMergeQueue: false, headRefOid: at.head } } }));
    assert.equal(finish(at.repo, picked, results, { elsewhere: () => null, log() {} }).failed, taken ? 0 : 1);
    assert.equal(at.git("rev-parse", "fix"), taken ? at.head : at.base);
  }
});

test("one that somebody has, or that isn't tested here, is left alone", () => {
  const at = setUp(apart);
  const claim = (session) => ({ body: `Claimed by ${session}: building this now.\n\n<!-- ouro-claim: ${session} -->`, createdAt: ago(0.5), authorAssociation: "MEMBER" });
  assert.match(look(at, pull(at.head, { comments: { totalCount: 1, nodes: [{ ...claim("box"), createdAt: ago(3) }] } })).said, /a claim nobody released/);
  const later = new Date(now + 9 * HOUR).toISOString().slice(0, 16);
  assert.match(look(at, pull(at.head), { elsewhere: () => "#3 has a live claim" }).said, /#3 has a live claim/);
  const waits = writeClaim(at.repo, 9, null, `Released by box: half done.\n\nWaiting for the release.\nLook again by: ${later}Z\n\n<!-- ouro-claim-release: box -->`);
  assert.ok(waits);
  assert.match(look(at, pull(at.head, { number: 9 })).said, /somebody was on it since/);
  writeClaim(at.repo, 7, null, claim("box").body);
  assert.match(look(at, pull(at.head)).said, /a claim nobody released/);
  assert.equal(writeClaim(at.repo, 7, null, claimText(at.head)), false, "a claim isn't pushed over one it wasn't judged against");

  const other = setUp({ ...apart, pr: { "engine/a.rs": "let a = one(x, z);\n", "src/b.ts": "1\n" } });
  assert.match(look(other, pull(other.head)).said, /it changes src\/b\.ts, which isn't tested here/);
});

test("who may be tried: out with a conflict and quiet, offered to a box or not", () => {
  const pr = pull("a".repeat(40));
  const offered = { labels: { nodes: [{ name: "dev-box" }] }, comments: { totalCount: 1, nodes: [{ author: { login: "ouro-merge-keeper" }, body: "<!-- ourostack:rearm-merges:offered -->", createdAt: ago(0.1) }] } };
  assert.equal(mayTryToSettle(pr, now), true);
  assert.equal(mayTryToSettle({ ...pr, ...offered }, now), true);
  for (const no of [{ mergeable: "MERGEABLE" }, { isDraft: true }, { isInMergeQueue: true }, { isCrossRepository: true }, { files: { totalCount: 101 } }, { mergeQueue: null }, { labels: { nodes: [{ name: "hold" }] } }, { assignees: { totalCount: 1 } },
    { commits: { nodes: [{ commit: { oid: "b", committedDate: ago(0.5) } }] } }, { author: { login: "ouro-current" } },
    { comments: { totalCount: 1, nodes: [{ body: "I'm on this", createdAt: ago(0.5), authorAssociation: "MEMBER" }] } }])
    assert.equal(mayTryToSettle({ ...pr, ...no }, now), false, JSON.stringify(no));
});

test("one just pushed is tried once its worker has released it, and not again after the script's own release (#1494)", () => {
  const at = setUp(apart);
  const pr = pull(at.head, { commits: { nodes: [{ commit: { oid: at.head, committedDate: new Date(Date.now() - 60_000).toISOString() } }] } });
  const tried = () => look(at, pr, { now: Date.now() + 5_000 });
  const say = (text) => assert.ok(writeClaim(at.repo, 7, readClaims(at.repo, 7).tip, text));
  assert.match(tried().said, /^0 are out/);
  say("Claimed by a: building this now.\n\n<!-- ouro-claim: a -->");
  assert.match(tried().said, /^0 are out/);
  say("Released by a: settled.\n\n<!-- ouro-claim-release: a -->");
  assert.equal(tried().picked.length, 1);
  say(releaseText(at.head, "no 2", "it doesn't compile."));
  assert.match(tried().said, /a script tried it and couldn't/);
  // A push after that is somebody's, and the script's own release doesn't say they left.
  const pushed = { ...pr, forcePushed: { nodes: [{ createdAt: new Date(Date.now() + 2_000).toISOString() }] } };
  assert.match(look(at, pushed, { now: Date.now() + 5_000 }).said, /^0 are out/);
});

test("what the script wrote in its claim doesn't keep a box from being offered it", () => {
  const kept = [claimText("c"), releaseText("c", "no", "a script settled its conflict, but it doesn't compile cleanly.")].map((message, i) => ({ sha: `${i}`.repeat(40), commit: { message, committer: { date: ago(0.3 - i / 10) } }, author: { login: "ouro-merge-keeper" } }));
  const wrote = [];
  setTransport((query) => {
    if (query.startsWith("GET")) return kept.toReversed();
    if (query.startsWith("mutation")) return wrote.push(query), {};
    return query.includes("label(name") ? { repository: { label: { id: "L" } } } : { node: { timelineItems: { nodes: [] } } };
  });
  assert.deepEqual(offerDropped([pull("c", { id: "P" })], { now, log() {}, repos: [REPO] }), { offered: 1, failed: 0 });
  assert.equal(wrote.length, 2);
});

test("the offer stays after the script settled it, in case its checks fail, until it's queued", () => {
  const kept = [{ sha: "1".repeat(40), commit: { message: claimText("c"), committer: { date: ago(0.3) } }, author: { login: "ouro-merge-keeper" } }];
  const wrote = [];
  setTransport((query) => query.startsWith("GET") ? kept : query.startsWith("mutation") ? (wrote.push(query), {}) : { repository: { label: { id: "L" } } });
  const offered = { labels: { nodes: [{ name: "dev-box" }] }, labelled: { nodes: [{ label: { name: "dev-box" }, actor: { login: "ouro-merge-keeper" }, createdAt: ago(1) }] } };
  for (const [isInMergeQueue, ended] of [[false, 0], [true, 1]]) {
    offerDropped([pull("c", { id: "P", mergeable: "MERGEABLE", isInMergeQueue, ...offered })], { now, log() {}, repos: [REPO] });
    assert.equal(wrote.filter((query) => query.includes("removeLabels")).length, ended);
  }
});

test("a merge that loses, doubles or brings back a test is refused, by its name", () => {
  const rust = (...names) => names.map((name) => `#[test]\nfn ${name}() {}\n`).join("");
  const js = (...names) => names.map((name) => `  it("${name}", async () => {})\n`).join("");
  for (const [make, path] of [[rust, "a.rs"], [js, "src/a.test.ts"]]) {
    const wrong = (merged) => wrongNames([make("a", "gone"), make("a", "gone", "main"), make("a", "pr")], make(...merged), path)?.replace(/"/g, "") ?? null;
    assert.equal(wrong(["a", "main", "pr"]), null);
    assert.equal(wrong(["a", "main"]), "pr", "one lost");
    assert.equal(wrong(["a", "main", "other"]), "pr", "one lost and another there, so the number is the same");
    assert.equal(wrong(["a", "a", "main", "pr"]), "a", "one doubled");
    assert.equal(wrong(["a", "gone", "main", "pr"]), "gone", "one the pull request took out");
  }
  assert.equal(wrongNames(["", "it.each([1])('says \\'hi\\' %s', { timeout: 1 }, (n) => {})", ""], "", "a.test.ts"), "'says \\'hi\\' %s'");
  assert.equal(wrongNames(["fn a", "", ""], "", "a.md"), null);
  const three = rust("new", "new", "new");
  assert.equal(wrongNames([three, rust("new"), rust("new", "new")], rust("new"), "a.rs"), null, "both took out the same one");
});

test("one the script settled is offered when a check fails after that, and not before", () => {
  const made = "c".repeat(40), other = "d".repeat(40);
  const note = (hours) => ({ author: { login: "ouro-merge-keeper" }, body: `Settled.\n\n<!-- ouro-settle: ${"b".repeat(40)} yes -->\n<!-- ouro-settled: ${made} -->`, createdAt: ago(hours) });
  const keeperSays = (body, hours) => ({ author: { login: "ouro-merge-keeper" }, body, createdAt: ago(hours) });
  const said = (...nodes) => ({ comments: { totalCount: nodes.length, nodes } });
  const checks = (...conclusions) => ({ state: conclusions.includes("FAILURE") ? "FAILURE" : conclusions.includes(null) ? "PENDING" : "SUCCESS", contexts: { pageInfo: {}, nodes: conclusions.map((conclusion, i) => ({ name: `c${i}`, isRequired: true, conclusion, startedAt: ago(1) })) } });
  const offer = (more = {}, rollup = checks("FAILURE"), head = {}, unread = false) => {
    const wrote = [];
    setTransport((query, vars) => {
      if (query.startsWith("GET")) return noClaims();
      if (query.startsWith("mutation")) return wrote.push(vars.b ?? (query.includes("removeLabels") ? "label off" : "label on")), {};
      if (query.includes("isRequired") && unread) throw new Error("Resource not accessible");
      if (query.includes("isRequired")) return { node: { commits: { nodes: [{ commit: { statusCheckRollup: rollup } }] } } };
      return query.includes("label(name") ? { repository: { label: { id: "L" } } } : { node: { timelineItems: { nodes: [] } } };
    });
    // The force push is seen a little after the note, as GitHub may date it.
    const pr = pull(made, { id: "P", mergeable: "MERGEABLE", autoMergeRequest: { mergeMethod: "REBASE" }, ...said(note(2)), forcePushed: { nodes: [{ createdAt: ago(1.99) }] },
      commits: { nodes: [{ commit: { oid: made, committedDate: ago(2.1), statusCheckRollup: { state: rollup.state }, ...head } }] },
      lastMove: { nodes: [{ __typename: "AutoMergeEnabledEvent", createdAt: ago(1.9) }] }, timelineItems: { nodes: [{ createdAt: ago(3) }] }, ...more });
    offerDropped([pr], { now, log() {}, repos: [REPO] });
    return wrote;
  };
  const [on, text] = offer();
  assert.equal(on, "label on");
  assert.match(text, /A script settled this pull request's conflict, and it still isn't back/);

  const out = (reason, login) => ({ autoMergeRequest: null, lastMove: { nodes: [{ __typename: "RemovedFromMergeQueueEvent", createdAt: ago(1.5), reason, actor: { login } }] }, timelineItems: { nodes: [{ createdAt: ago(1.5) }] } });
  assert.equal(offer(out("failed_checks", "github-merge-queue"), checks("SUCCESS")).length, 2, "the queue took it out again");
  const retry = said(note(2), keeperSays(`Retried.\n<!-- ourostack:fixed-on-main ${JSON.stringify({ outcome: "updated", from: made, commit: made })} -->`, 1.5));
  const merged = { oid: other, author: { name: "ouro-merge-keeper[bot]" }, parents: { totalCount: 2, nodes: [{ oid: made }] } };
  assert.equal(offer(retry, checks("FAILURE"), merged).length, 2, "the keeper merged main into it, and it failed again");

  const refused = said(...retry.comments.nodes, keeperSays(`Not again.\n<!-- ourostack:fixed-on-main ${JSON.stringify({ outcome: "refused", from: other, commit: made })} -->`, 1.2));
  assert.equal(offer(refused, checks("FAILURE"), merged).length, 2, "and the keeper couldn't try once more");

  for (const [why, ...args] of [
    ["its checks passed", {}, checks("SUCCESS")],
    ["one still runs", {}, checks("FAILURE", null)],
    ["it was settled less than an hour ago", { ...said(note(0.5)), forcePushed: { nodes: [{ createdAt: ago(0.5) }] } }],
    ["somebody pushed since", {}, checks("FAILURE"), { oid: other }],
    ["it's queued", { isInMergeQueue: true }],
    ["GitHub doesn't know yet whether it conflicts", { mergeable: "UNKNOWN" }],
    ["its owner took it out", out("manual", "somebody")],
    ["its owner turned auto-merge off", { autoMergeRequest: null, lastMove: { nodes: [{ __typename: "AutoMergeDisabledEvent", createdAt: ago(1.5) }] } }],
    ["the script never touched it", said()],
  ]) assert.deepEqual(offer(...args), [], why);

  const labelled = (hours) => ({ labels: { nodes: [{ name: "dev-box" }] }, labelled: { nodes: [{ label: { name: "dev-box" }, actor: { login: "ouro-merge-keeper" }, createdAt: ago(hours) }] } });
  const told = said(note(2), keeperSays("<!-- ourostack:rearm-merges:settled-failed -->\n<!-- ourostack:rearm-merges:offered -->", 0.5));
  assert.deepEqual(offer({ ...labelled(0.5), ...told }), [], "the offer stays while it's broken, and is made once");
  assert.deepEqual(offer({ ...labelled(0.5), ...told }, checks("FAILURE", null)), [], "and while a check runs again");
  assert.deepEqual(offer({ ...labelled(0.5), ...told }, checks("FAILURE"), {}, true), [], "and while its checks can't be read");
  assert.deepEqual(offer({ ...labelled(0.5), ...told }, checks("SUCCESS")), ["label off"]);
  assert.match(offer(labelled(3))[1], /A script settled/, "one that still has the offer of its conflict is told");
  const ended = { ...told, unlabelled: { nodes: [{ label: { name: "dev-box" }, actor: { login: "ouro-merge-keeper" }, createdAt: ago(0.2) }] } };
  assert.equal(offer(ended).length, 2, "one that failed again after its offer ended is offered again");
});

test("the workflow gives no token to the job that runs a pull request's code", () => {
  const text = readFileSync(new URL("../../.github/workflows/settle-conflicts.yml", import.meta.url), "utf8");
  const trying = text.slice(text.indexOf("\n  try:"), text.indexOf("\n  finish:"));
  assert.ok(trying.includes("try-settled.sh"));
  assert.doesNotMatch(trying, /secrets\.|GH_TOKEN|github\.token|create-github-app-token/);
  assert.equal(trying.match(/persist-credentials: false/g).length, trying.match(/actions\/checkout@/g).length);
  // Its code can write any file there, so a try hands over its own folder only, and each is fetched by its own name.
  assert.ok(trying.includes("path: results/settled-${{ matrix.pr.number }}\n"));
  assert.ok(text.includes('-n "settled-$n" -D "results/settled-$n"'));
  assert.ok(!text.includes("merge-multiple"));
});
