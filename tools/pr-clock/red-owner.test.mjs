import { readFileSync } from "node:fs";
import assert from "node:assert/strict";
import { test } from "node:test";
import { aboutRedMain, claimOn, findOwners, waitOn, whoHas } from "./red-owner.mjs";

const NOW = "2026-12-27T04:00:00Z";
const said = (body, createdAt = "2026-12-26T03:18:04Z", edits = []) => ({ body, createdAt, authorAssociation: "MEMBER", userContentEdits: { nodes: edits.map((diff) => ({ diff })) } });
const issue = (comments = [], over = {}) => ({ number: 26, title: "main is red: the deploy needs a secret", url: "https://github.com/ourostack/x/issues/26", labels: { nodes: [] }, ...said("What fails"), comments: { nodes: comments }, ...over });
const claim = (session, at) => said(`Claimed by ${session}: building this now.\n\n<!-- ouro-claim: ${session} -->`, at);
const wait = (until) => `**This one is mine.** From Slugger, an agent.\n\nUntil then, no merge goes live.\n\nLook again by: ${until}\nWhat it waits for: a token for this Worker only. Making one needs a dashboard.\nWho looks: Slugger. It ends when a deploy on main is green.\n\nMore words.`;
const LINK = "[#26](https://github.com/ourostack/x/issues/26)";

test("a live claim names the agent by its marker, never by the account", () => {
  assert.equal(whoHas([issue([claim("drain-1", "2026-12-27T03:00:00Z")])], NOW), `\`drain-1\` has it: ${LINK}`);
});

test("a claim lapses two hours after its last push", () => {
  const old = issue([claim("drain-1", "2026-12-27T01:00:00Z")]);
  assert.equal(whoHas([old], NOW), `**Nobody has it**. \`drain-1\` stopped: ${LINK}`);
  assert.equal(whoHas([old], NOW, () => "2026-12-27T03:30:00Z"), `\`drain-1\` has it: ${LINK}`);
});

test("a claim is released by its own session, and taken over only by name or after it lapses", () => {
  const a = claim("a", "2026-12-27T03:00:00Z"), b = claim("b", "2026-12-27T03:01:00Z");
  assert.equal(claimOn([a, b]).session, "a");
  assert.equal(claimOn([a, said("Released by b.\n\n<!-- ouro-claim-release: b -->")]).session, "a");
  assert.equal(claimOn([a, said("Released by a.\n\n<!-- ouro-claim-release: a -->", "2026-12-27T03:05:00Z")]), null);
  assert.equal(claimOn([a, said("Taken over by b from a: stopped\n\n<!-- ouro-claim: b -->", "2026-12-27T03:02:00Z")]).session, "b");
  assert.equal(claimOn([a, claim("b", "2026-12-27T05:30:00Z")]).session, "b");
  const handedOn = { ...said("Claimed by c: building this now.\n\nHanded on by a at 2026-12-27T03:50:00Z: it has room\n\n<!-- ouro-claim: c -->", "2026-12-27T03:00:00Z"), updatedAt: "2026-12-27T03:50:01Z" };
  assert.equal(claimOn([{ ...handedOn, updatedAt: "2026-12-27T03:30:00Z" }]).at, Date.parse("2026-12-27T03:30:00Z"), "a hand-on is never after the edit that made it");
  assert.equal(claimOn([handedOn, claim("b", "2026-12-27T05:30:00Z")]).session, "c", "its two hours count from the hand-on");
  assert.equal(claimOn([handedOn, said("Taken over by d from a: stopped\n\n<!-- ouro-claim: d -->", "2026-12-27T03:40:00Z")]).session, "d", "a takeover before the hand-on stands");
});

test("a current wait says until when, what for and who looks", () => {
  assert.equal(whoHas([issue([said(wait("2026-12-30T19:00Z")), said("Slugger owns this.")])], NOW),
    `Waiting until 2026-12-30 19:00 UTC: ${LINK}. What it waits for: a token for this Worker only. Who looks: Slugger.`);
});

test("a wait whose time has passed is nobody's", () => {
  assert.equal(whoHas([issue([said(wait("2026-12-27T03:00Z"))])], NOW), `**Nobody has it**. Its wait ran out: ${LINK}`);
});

test("a wait can be moved once, by an edit or a new comment, unless taking the change out wouldn't help", () => {
  const [one, two, three] = ["2026-12-28T00:00Z", "2026-12-29T00:00Z", "2026-12-30T00:00Z"].map(wait);
  assert.match(whoHas([issue([said(two, undefined, [two, one])])], NOW), /^Waiting until 2026-12-29/);
  const byEdits = [said(three, undefined, [three, two, one])];
  assert.equal(whoHas([issue(byEdits)], NOW), `**Nobody has it**. Its wait was moved 2 times: ${LINK}`);
  assert.equal(waitOn([said(one), said(two), said(three)]).moves, 2);
  assert.match(whoHas([issue([...byEdits, said("Taking the change out wouldn't turn main green: the secret was never set.")])], NOW), /^Waiting until 2026-12-30/);
});

test("no issue is nobody's, and an issue without a claim or a wait is linked", () => {
  assert.equal(whoHas([], NOW), "**Nobody has it**");
  assert.equal(whoHas([issue()], NOW), `**Nobody has it**: ${LINK}`);
});

test("only somebody who can write to the repository can claim or hold it", () => {
  assert.equal(whoHas([issue([{ ...claim("stranger", "2026-12-27T03:00:00Z"), authorAssociation: "NONE" }])], NOW), `**Nobody has it**: ${LINK}`);
});

test("the issue is found by its title or its label", () => {
  assert.ok(aboutRedMain({ title: "main is red: no secret" }));
  assert.ok(aboutRedMain({ title: "CI fails", labels: { nodes: [{ name: "fixes-main" }] } }));
  assert.ok(!aboutRedMain({ title: "Show who has a red main", labels: { nodes: [{ name: "bug" }] } }));
});

const main = () => ({ repository: { nameWithOwner: "ourostack/x" }, name: "main" });
const answers = async (query) => ({ repository: query.includes("issue(number:26)")
  ? { issue: issue([claim("drain-1", "2026-12-27T01:00:00Z")]) }
  : { labelled: { nodes: [] }, recent: { nodes: [{ number: 26, title: "main is red" }, { number: 27, title: "Other" }] } } });

test("it reads the issue and the pushes to its pull requests", async () => {
  const m = main();
  const asked = [];
  const rest = async (path) => { asked.push(path); return [{ timestamp: "2026-12-27T03:30:00Z" }]; };
  await findOwners([m], [{ repository: { nameWithOwner: "ourostack/x" }, headRefName: "fix/a", body: "Fixes #26" }, { repository: { nameWithOwner: "ourostack/x" }, headRefName: "b", body: "Fixes #267" }], NOW, answers, rest);
  assert.equal(m.who, `\`drain-1\` has it: ${LINK}`);
  assert.deepEqual(asked, ["/repos/ourostack/x/activity?ref=refs%2Fheads%2Ffix%2Fa&per_page=1"]);
});

test("a push to a pull request that is part of the issue, or relates to it, in any form, keeps the claim", async () => {
  const rest = async () => [{ timestamp: "2026-12-27T03:30:00Z" }];
  const who = async (body) => {
    const m = main();
    await findOwners([m], [{ repository: { nameWithOwner: "ourostack/x" }, headRefName: "b", body }], NOW, answers, rest);
    return m.who;
  };
  for (const body of ["Part of #26.", "Part of:#26", "Part\tof #26", "part of: ourostack/x#26", "Part of https://github.com/ourostack/x/issues/26", "Relates to ourostack/x#26"]) assert.equal(await who(body), `\`drain-1\` has it: ${LINK}`, body);
  for (const body of ["Part of #260", "Apart of #26", "Part of ourostack/y#26"]) assert.match(await who(body), /stopped/, body);
});

test("a push to a branch linked since the claim keeps it, as gh ouro-pr reads it", async () => {
  const tree = "https://github.com/ourostack/x/tree";
  const old = claim("drain-1", "2026-12-27T01:00:00Z");
  const note = (body, over = {}) => ({ ...said(body, "2026-12-27T01:30:00Z"), ...over });
  const has = `\`drain-1\` has it: ${LINK}`;
  const who = async (comments) => {
    const m = main(), asked = [];
    const read = async (query) => (query.includes("issue(number:26)") ? { repository: { issue: issue(comments) } } : answers(query));
    await findOwners([m], [], NOW, read, async (path) => { asked.push(path); return [{ activity_type: "push", timestamp: "2026-12-27T03:30:00Z" }]; });
    return { who: m.who, asked: asked.length };
  };
  const stopped = async (comments) => assert.match((await who(comments)).who, /stopped/);
  await stopped([old, note(`${tree}/lane/a`, { authorAssociation: "NONE" })]);
  await stopped([note(`${tree}/lane/a`, { createdAt: "2026-12-27T00:30:00Z" }), old]);
  const renewed = [claim("drain-1", "2026-12-27T00:00:00Z"), note(`${tree}/lane/a`, { createdAt: "2026-12-27T00:30:00Z" }), claim("drain-1", "2026-12-27T01:45:00Z")];
  assert.equal((await who(renewed)).who, has, "a renewal keeps the link");
  assert.deepEqual(await who([claim("drain-1", "2026-12-27T03:00:00Z"), note(`${tree}/lane/a`, { createdAt: "2026-12-27T03:10:00Z" })]), { who: has, asked: 0 }, "a fresh claim costs no request");
});

// gh ouro-pr's tests run the same cases (tools/ouro-pr/test/run.sh).
const { cases } = JSON.parse(readFileSync(new URL("../ouro-pr/test/linked-branches.json", import.meta.url), "utf8"));
for (const { says, comments, pushed, fails = [], asks, is } of cases) test(`a linked branch, ${says}`, async () => {
  const old = "2026-12-27T01:00:00Z", recent = "2026-12-27T03:30:00Z";
  const pushes = { recent: [{ activity_type: "push", timestamp: recent }], old: [{ activity_type: "push", timestamp: old }], deleted: [{ activity_type: "branch_deletion", timestamp: recent }, { activity_type: "push", timestamp: old }] };
  const m = { repository: { nameWithOwner: "ourostack/example" }, name: "main" }, asked = [];
  const thread = [claim("drain-1", old), ...comments.map((body) => said(body, "2026-12-27T01:30:00Z"))];
  const read = async (query) => (query.includes("issue(number:26)") ? { repository: { issue: issue(thread) } } : answers(query));
  await findOwners([m], [], NOW, read, async (path) => {
    const ref = new URL(path, "https://api.github.com").searchParams.get("ref").replace("refs/heads/", "");
    asked.push(ref);
    if (fails.includes(ref)) throw new Error("502");
    return pushes[pushed[ref]] ?? [];
  }, () => {});
  assert.match(m.who, { live: /has it/, lapsed: /stopped/, unknown: /^could not read its issues$/ }[is]);
  if (asks) assert.deepEqual(asked.sort(), [...asks].sort());
});

test("issues it can't read are said, never called nobody's", async () => {
  const m = main();
  await findOwners([m], [], NOW, async () => { throw new Error("502"); }, null, () => {});
  assert.equal(m.who, "could not read its issues");
});

// A workflow's token can't see that a private org member is one: on 2026-12-27 the board said nobody had friends-relay's
// red main, because GitHub called the account that said so a CONTRIBUTOR.
test("a wait still counts when GitHub hides that its author is a member", () => {
  const hidden = (login) => ({ ...said(wait("2026-12-30T19:00Z")), authorAssociation: "CONTRIBUTOR", author: { login } });
  assert.match(whoHas([issue([hidden("arimendelow")])], NOW), /^Waiting until 2026-12-30 19:00 UTC/);
  assert.equal(whoHas([issue([hidden("stranger")])], NOW), `**Nobody has it**: ${LINK}`);
});
