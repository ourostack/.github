import assert from "node:assert/strict";
import { test } from "node:test";
import { hoursToClear, isSlow, issueText, keepIssues, nextStep, readPace } from "./queue-pace.mjs";
import { render } from "./pr-clock.mjs";

const at = (hours) => new Date(Date.parse("2026-12-30T00:00:00Z") + hours * 3600000).toISOString();
const REPO = "ourostack/ouroboros";
const entry = (number) => ({ position: number, state: "AWAITING_CHECKS", enqueuedAt: at(-9), pullRequest: { number, title: "A `fix` | for\nsomebody <!-- @ari", url: `https://github.com/${REPO}/pull/${number}` } });
const pace = (queued, landed, waited = 9) => ({ queued, landed, waited, front: [entry(1), entry(2)] });

// Every three hours, from the pull requests' own queue events: how many were queued, how many had landed in the three hours before, and hours since the last merge.
const OUROBOROS = [[179, 6, 0.7], [190, 8, 0.6], [198, 18, 0], [180, 22, 0], [141, 16, 1.1], [137, 5, 1.1], [158, 10, 1.6], [144, 24, 0.5], [179, 9, 0.2], [140, 33, 1], [157, 2, 1.4], [177, 11, 0.1], [169, 6, 0.9], [163, 25, 0.3], [163, 13, 1.1], [168, 16, 0.1], [176, 8, 0.8], [161, 23, 0], [169, 2, 3], [182, 8, 0.1], [164, 15, 0.7], [157, 15, 0.4], [139, 17, 0.4]];
const ANYHOO = [[2, 7], [2, 5], [3, 5], [0, 6], [1, 2], [2, 4], [2, 2], [0, 4], [1, 4], [0, 3], [3, 8], [1, 6], [2, 6], [3, 5], [0, 8], [1, 0], [0, 3], [1, 2]];

test("the jam of 28 to 31 December shows from the first look, though something merged every few hours", () => {
  assert.ok(OUROBOROS.every(([queued, landed]) => isSlow({ queued, landed, waited: 9 })));
  assert.ok(OUROBOROS.every(([, , gap]) => gap < 4), "which is why the stall check, whose limit there is four hours, stayed quiet");
  assert.ok(!isSlow({ queued: 5, landed: 0, waited: 0.2 }), "one that just filled up has had no time to land anything");
  assert.ok(!ANYHOO.some(([queued, landed]) => isSlow({ queued, landed, waited: 9 })), "a queue that keeps up says nothing, even when nothing has landed for three hours");
});

test("one issue opens, keeps its own history, asks for help when nothing gets better, and closes when the queue is short", () => {
  let issue, asked = [], closed;
  OUROBOROS.forEach(([queued, landed], i) => {
    const step = nextStep(REPO, pace(queued, landed), issue, at(i * 3));
    assert.equal(Boolean(step.open), i === 0);
    issue = { body: (step.open ?? step.edit).body };
    if (step.ask) asked.push(i * 3);
  });
  assert.deepEqual(asked.slice(0, 2), [12, 24], "whoever has claimed it, and at most twice a day");
  assert.match(issue.body, /\| 31\/12|\| 01\/01/);
  assert.ok(issue.body.length < 6000);
  const hour = OUROBOROS.length * 3;
  issue = { body: nextStep(REPO, pace(6, 20), issue, at(hour)).edit.body };
  closed = nextStep(REPO, pace(30, 12), issue, at(hour + 1));
  assert.equal(closed.close, undefined, "one good moment isn't the end");
  issue = { body: closed.edit.body };
  issue = { body: nextStep(REPO, pace(6, 20), issue, at(hour + 2)).edit.body };
  assert.match(nextStep(REPO, pace(3, 0), issue, at(hour + 3)).close, /3 queued/);
});

test("a day of looks, one every ten minutes, stays small", () => {
  let issue;
  for (let i = 0; i <= 150; i++) issue = { body: (({ open, edit }) => open ?? edit)(nextStep(REPO, pace(150, 10 + i), issue, at(i / 6))).body };
  assert.ok(issue.body.length < 7000, issue.body.length);
  assert.equal(issue.body.match(/^\| \d\d\/\d\d /gm).length, 8);
});

test("a queue getting shorter is left alone", () => {
  const looks = [{ at: at(0), queued: 150, landed: 10 }];
  const issue = { body: issueText(REPO, pace(150, 10), looks).body };
  assert.equal(nextStep(REPO, pace(60, 20), issue, at(7)).ask, undefined);
  const none = { body: issueText(REPO, pace(150, 0), [{ at: at(0), queued: 150, landed: 0 }]).body };
  assert.match(nextStep(REPO, pace(150, 0), none, at(7)).ask, /never/, "nothing at all landing is no better either");
  assert.match(nextStep(REPO, pace(150, 11), issue, at(7)).ask, /^For Slugger: .*41 hours, and 6 hours ago it was 45 hours/);
});

test("the pace counts what landed on the default branch in the last three hours", () => {
  const merged = (hours, baseRefName = "main") => ({ mergedAt: at(hours), baseRefName });
  const read = readPace({ pullRequests: { nodes: [merged(-1), merged(-2.9), merged(-3.1), merged(-1, "release")] }, mergeQueue: { entries: { totalCount: 12, nodes: [entry(2), entry(1)] } } }, "main", at(0));
  assert.deepEqual([read.queued, read.landed, read.front.map((e) => e.position)], [12, 2, [1, 2]]);
  assert.equal(read.waited, 9);
  assert.equal(hoursToClear(read), 18);
  assert.equal(hoursToClear({ queued: 0, landed: 0 }), 0);
  assert.match(issueText(REPO, pace(9, 0), [{ at: at(0), queued: 9, landed: 0 }]).body, /never, since nothing landed.*[^]*\[#1\][^\n]*A  fix    for somebody  !-- @\u200bari: AWAITING_CHECKS/);
});

test("the issues go through GitHub once each, and only a slow queue makes one", async () => {
  const calls = [], issues = [];
  let refuses = () => false;
  const call = async (path, { method = "GET", body } = {}) => {
    if (method === "GET") return issues.filter((i) => path.includes("state=all") || i.state === "open").map((i) => ({ ...i }));
    if (refuses(path, method)) throw new Error(`${method} ${path}: 502 no`);
    calls.push([method, path.replace(/^\/repos\/o\/r/, ""), body.state ?? (body.labels ? "labelled" : undefined)]);
    if (path.endsWith("/labels")) throw new Error("POST /labels: 422 already there");
    if (method === "POST" && path.endsWith("/issues")) issues.push({ number: 7, html_url: "https://example.test/7", body: body.body, state: "open" });
    if (method === "PATCH") Object.assign(issues[0], body);
    return issues[0];
  };
  const look = (hours, ...of) => keepIssues([[REPO, pace(...of)], ["ourostack/anyhoo", pace(1, 0)]], at(hours), call, "o/r", () => {});
  assert.deepEqual(await look(0, 150, 10), []);
  assert.deepEqual(calls.splice(0), [["POST", "/labels", undefined], ["POST", "/labels", undefined], ["POST", "/issues", "labelled"]]);
  await look(7, 150, 10);
  assert.deepEqual(calls.splice(0), [["POST", "/issues/7/comments", undefined], ["PATCH", "/issues/7", undefined]]);
  await look(8, 2, 9);
  refuses = (path, method) => method === "PATCH";
  assert.match((await look(8.2, 1, 9))[0], /ourostack\/ouroboros: .*502/);
  assert.deepEqual(calls.splice(0), [["PATCH", "/issues/7", undefined]], "a close that fails says nothing");
  refuses = () => false;
  await look(8.4, 1, 9);
  assert.deepEqual(calls.splice(0), [["PATCH", "/issues/7", "closed"], ["POST", "/issues/7/comments", undefined]]);
  await look(9, 150, 10);
  assert.deepEqual(calls.splice(0), [["PATCH", "/issues/7", "open"], ["PATCH", "/issues/7", undefined]], "the same issue goes on, with its history");
  assert.match(issues[0].body, /30\/12 00:00/);
});

test("the clock's own list shows it, and a private repository isn't named", () => {
  const main = (nameWithOwner, isPrivate) => ({ repository: { nameWithOwner, isPrivate }, name: "main", pace: pace(150, 10) });
  const { body } = render([], at(0), undefined, [main(REPO, false), main("ourostack/secret", true)]);
  assert.match(body, /isn't landing in 1 repository[^]*\| 45 h \| \[ourostack\/ouroboros\][^\n]*\| 150 \| 10 \|/);
  assert.doesNotMatch(body, /secret|All clear/);
});
