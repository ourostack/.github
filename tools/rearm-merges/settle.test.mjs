import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { after, test } from "node:test";
import { settleHunk, settleImports, settleTree } from "./merge-words.mjs";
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
const now = Date.parse("2027-01-02T12:00:00Z");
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

test("the workflow gives no token to the job that runs a pull request's code", () => {
  const text = readFileSync(new URL("../../.github/workflows/settle-conflicts.yml", import.meta.url), "utf8");
  const trying = text.slice(text.indexOf("\n  try:"), text.indexOf("\n  finish:"));
  assert.ok(trying.includes("try-settled.sh"));
  assert.doesNotMatch(trying, /secrets\.|GH_TOKEN|github\.token|create-github-app-token/);
  assert.equal(trying.match(/persist-credentials: false/g).length, trying.match(/actions\/checkout@/g).length);
});
