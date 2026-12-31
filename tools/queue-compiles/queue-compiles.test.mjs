import assert from "node:assert/strict";
import { test } from "node:test";
import { removals } from "../rearm-merges/own-tests.mjs";
import { findBreakers, firstError, isCertain } from "./queue-compiles.mjs";
import { takeOutBreakers } from "./take-out.mjs";

const queue = (...numbers) => numbers.map((number) => ({ number, head: `h${number}` }));

// A commit is the list of what's in it. `broken` says whether that compiles; `clash` holds pairs that conflict, where 0 is the base.
function look(numbers, { broken = () => false, clash = [], compiles = Infinity, error = "broken" }) {
  const tried = [];
  const found = findBreakers(queue(...numbers), {
    base: "0",
    merge: (at, { number }) => (at.split(" ").some((n) => clash.some((pair) => pair.includes(Number(n)) && pair.includes(number))) ? null : `${at} ${number}`),
    compile: (at) => {
      if (tried.length === compiles) return null;
      tried.push(at);
      return broken(at.split(" ").map(Number)) ? { ok: false, error } : { ok: true };
    },
  });
  return { ...found, breakers: found.breakers.map((b) => [b.number, b.onBase]), tried };
}
const upTo = (n) => Array.from({ length: n }, (_, i) => i + 1);

test("it finds each one that doesn't compile, wherever it stands, and tests the rest without it", () => {
  for (const bad of [[1], [8], [9], [4, 5], [1, 8, 20]]) {
    const found = look(upTo(20), { broken: (at) => at.some((n) => bad.includes(n)) });
    assert.deepEqual(found.breakers, bad.map((n) => [n, true]));
    assert.deepEqual(found.compiled, upTo(20).filter((n) => !bad.includes(n)));
    assert.deepEqual(found.unread, []);
  }
  assert.equal(look(upTo(120), {}).tried.length, 16, "a queue that compiles costs one compile for every eight, and one for main");
});

test("one that has to go from the front goes before the rest is read", () => {
  const error = "a.rs:3:1: error: no `x`";
  const found = look(upTo(60), { broken: (at) => at.some((n) => [1, 15, 40].includes(n)), error });
  assert.deepEqual(found.breakers, [[1, true], [15, true]], "both of those in the first 15");
  assert.deepEqual([...found.compiled, ...found.unread], upTo(60).filter((n) => ![1, 15].includes(n)));
  assert.ok(found.unread.includes(40));
  const whole = (numbers, broken) => assert.deepEqual(look(numbers, { broken, error }).unread, []);
  whole(upTo(60), (at) => at.includes(16));
  whole(upTo(60), (at) => at.includes(2) && at.includes(4));
});

test("one that only fails on top of another isn't said to fail on the base", () => {
  assert.deepEqual(look(upTo(5), { broken: (at) => at.includes(2) && at.includes(4) }).breakers, [[4, false]]);
});

test("one that conflicts with another ahead is still compiled, from the base", () => {
  const found = look(upTo(6), { clash: [[1, 3], [1, 4], [3, 4], [0, 6]], broken: (at) => at.includes(4) });
  assert.deepEqual([found.breakers, found.compiled, found.conflicts], [[[4, true]], [1, 2, 5, 3], [6]]);
  assert.deepEqual(look([1, 2], { clash: [[1, 2]], broken: (at) => at.includes(1) }).compiled, [2], "also behind one that doesn't compile");
});

test("it blames nobody when the base doesn't compile, or for those it had no time to try", () => {
  const all = look(upTo(3), { broken: () => true });
  assert.deepEqual([all.breakers, all.unread], [[], [1, 2, 3]]);
  const cut = look(upTo(20), { broken: (at) => at.includes(12), compiles: 4 });
  assert.deepEqual([cut.breakers, cut.compiled], [[], upTo(8)]);
  assert.deepEqual(cut.unread, upTo(20).slice(8));
});

test("only an error in the code, or a lockfile that no longer fits, takes one out", () => {
  const error = firstError("warning: unused\n\x1b[1mcrates/a/src/b.rs:3:1: error[E0063]: missing field `wake`\x1b[0m\nerror: could not compile `a` (lib)");
  assert.equal(error, "crates/a/src/b.rs:3:1: error[E0063]: missing field `wake`");
  assert.equal(isCertain({ onBase: true, error }), true);
  assert.equal(isCertain({ onBase: false, error }), false);
  assert.equal(isCertain({ onBase: null, error }), false);
  assert.equal(isCertain({ onBase: true, error: firstError("error: cannot update the lock file /w/Cargo.lock because --locked was passed to prevent this") }), true);
  for (const said of ["  cargo:warning=src/x.cc:1:11: error: expected constructor before string constant\nerror: failed to run custom build command for `x v1.0.0`", "error: failed to download from `https://index.crates.io`", "error: could not compile `a` (lib)\n  process didn't exit successfully (signal: 9, SIGKILL: kill)", ""]) {
    assert.equal(isCertain({ onBase: true, error: firstError(said) }), false, said);
  }
});

function github({ pr = {}, base = "b1", stays = false } = {}) {
  const writes = [];
  const ask = (query, vars) => {
    if (query.includes("{isInMergeQueue}")) return { node: { isInMergeQueue: stays } };
    if (query.startsWith("mutation")) {
      writes.push([/\{(\w+)\(input/.exec(query)[1], vars.b ?? vars.id]);
      return { addComment: { commentEdge: { node: { id: "C1" } } } };
    }
    const at = `https://github.com/o/r/pull/${vars.number}`;
    return { repository: { defaultBranchRef: { name: "main", target: { oid: base } }, pullRequest: { id: "P5", number: 5, url: at, state: "OPEN", headRefOid: "h5", baseRefName: "main", mergeQueueEntry: { state: "QUEUED" }, ...pr } } };
  };
  const logs = [];
  const found = { baseOid: "b1", breakers: [{ number: 5, head: "h5", error: "a.rs:3:1: error: no `x`\n@somebody <!-- hi -->", onBase: true }] };
  const run = (more) => takeOutBreakers(ask, { repo: "o/r", run: "https://example.test/run", found, log: (l) => logs.push(l), sleep: () => {}, ...more });
  return { run, writes, logs };
}

test("it says why, then takes it out", () => {
  const { run, writes } = github();
  assert.equal(run(), 0);
  assert.deepEqual(writes.map(([op]) => op), ["addComment", "dequeuePullRequest"]);
  assert.match(writes[0][1], /`main` no longer compiles[^]*`a\.rs:3:1: error: no 'x' @somebody <!-- hi -->`[^]*example\.test\/run[^]*gh ouro-pr merge https:\/\/github\.com\/o\/r\/pull\/5/);
});

test("it leaves alone one that has changed since, and a dry run writes nothing", () => {
  for (const than of [{ pr: { headRefOid: "h6" } }, { pr: { mergeQueueEntry: null } }, { pr: { state: "MERGED" } }, { pr: { baseRefName: "next" } }, { base: "b2" }]) {
    const { run, writes, logs } = github(than);
    assert.equal(run(), 0);
    assert.deepEqual(writes, []);
    assert.match(logs[0], /^left o\/r#5 alone/);
  }
  const dry = github();
  dry.run({ dryRun: true });
  assert.deepEqual([dry.writes, dry.logs[0].startsWith("would dequeue o/r#5")], [[], true]);
});

test("when GitHub keeps it in the queue, the comment goes and the job fails", () => {
  const { run, writes } = github({ stays: true });
  assert.equal(run(), 1);
  assert.deepEqual(writes.at(-1), ["deleteIssueComment", "C1"]);
});

test("taking one out that had no build doesn't discount what the builds said (#954)", () => {
  const said = (state) => {
    const { run, writes } = github({ pr: { mergeQueueEntry: { state } } });
    run();
    const nodes = [{ updatedAt: "2026-12-31T03:00:00Z", timelineItems: { nodes: [{ body: writes[0][1], createdAt: "2026-12-31T03:00:00Z" }] } }];
    return removals(() => ({ repository: { pullRequests: { nodes, pageInfo: { hasNextPage: false } } } }), "o", "r")("2026-12-31T02:00:00Z");
  };
  assert.equal(said("QUEUED"), false);
  assert.equal(said("UNMERGEABLE"), false);
  assert.equal(said("AWAITING_CHECKS"), true);
});
