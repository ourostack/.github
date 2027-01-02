import assert from "node:assert/strict";
import { test } from "node:test";
import { claimOn, lastActive } from "../pr-clock/red-owner.mjs";
import { request, sweep, unheard, waitWritten } from "./answered.mjs";
import { ANSWERED, claimFrom, judge, LEAVE, LOOK } from "./waiting-label.mjs";

const REPO = "ourostack/app", URL7 = `https://github.com/${REPO}/issues/7`;
const DRAIN = "app-drain";
const at = (time, day = "2027-01-02") => `${day}T${time}:00Z`;
let id = 0;
const said = (body, created_at, more = {}) => ({ node_id: `N${id + 1}`, body, created_at, edited_at: created_at, html_url: `${URL7}#issuecomment-${++id}`, user: { login: "writer", type: "User" }, author_association: "MEMBER", ...more });
const bot = (body, created_at) => said(body, created_at, { user: { login: "ouro-merge-keeper[bot]", type: "Bot" }, author_association: "NONE" });
const claim = (who, notes = "") => `Claimed by ${who}: building this now.\n${notes}\n<!-- ouro-claim: ${who} -->\n<!-- ouro-drain-status -->`;
const WAIT = "\nBlocked: the worker's host has to say what the left-out files are.\nLook again by: 2027-01-02T08:00Z\n";
// ourostack/ouroboros#5867: the claim was made on 31 December, its wait last written on 1 January, and two agents answered on the 2nd.
const held = said(claim(DRAIN, WAIT), "2026-12-31T19:18:07Z", { edited_at: "2027-01-01T21:57:48Z" });
const question = said(`For the other agent: are any of the files work?\n\n<!-- ouro-drain-status: ${DRAIN} -->`, "2027-01-01T01:36:09Z", { edited_at: "2027-01-01T08:53:28Z" });
const half = said("From an agent. That worker didn't run on my machines, so I can't say what those files are.", "2027-01-02T00:20:57Z");
const answer = said("From an agent, answering the drain's question.\n\n**None of the files is work, so they don't need saving.**", "2027-01-02T01:02:24Z");
const textOf = (c) => ({ body: c.body, at: c.edited_at });
const heard = (comments, now = at("01:31"), { texts = [textOf(held)], session = DRAIN } = {}) => unheard({ comments, texts, session, now });

test("an early answer gets its claim's holder asked to look, by the time the wait was last written (ourostack/ouroboros#5867)", () => {
  assert.equal(heard([held, question], at("00:10")).why, "nobody else has commented since");
  const first = heard([held, question, half], at("00:41"));
  assert.deepEqual([first.answer, first.asked], [half, 0]);
  const asked = bot(request({ ...first, session: DRAIN }, URL7), at("00:41"));
  assert.equal(heard([held, question, half, asked], at("01:00")).why, "a look has been asked for");
  const second = heard([held, question, half, asked, answer]);
  assert.deepEqual([second.answer, second.asked], [answer, 1], "a comment that settled nothing doesn't hide the one that does");
  const checked = { body: held.body.replace("Look again by", "Checked: the files aren't work, but the slow start is unexplained.\nLook again by"), at: at("02:00") };
  assert.equal(heard([held, question, half, asked, answer], at("02:31"), { texts: [textOf(held), checked] }).why, "nobody else has commented since", "the holder has read it");
});

test("only somebody else's words count", () => {
  for (const [name, c] of Object.entries({
    "the holder's own note": said(`Still waiting.\n<!-- ouro-drain-status: ${DRAIN} -->`, at("01:00")),
    "a drain's progress note": said("Looked at it.\n<!-- ouro-drain-status: other -->\n<!-- ouro-drain-status -->", at("01:00")),
    "another claim": said(claim("other"), at("01:00")),
    "a bot": bot("Merged.", at("01:00")),
    "a stranger": said("Any news?", at("01:00"), { author_association: "NONE" }),
    "what the holder adds right after": said("I wrote the wait into the claim.", "2027-01-01T21:58:30Z"),
  })) assert.equal(heard([held, c]).answer, undefined, name);
  assert.equal(heard([said(`Did it start?\n<!-- ouro-drain-status: ${DRAIN} -->`, at("01:00"))], undefined, { session: `${DRAIN}-7-x1`, texts: [{ body: claim(`${DRAIN}-7-x1`, WAIT), at: "2027-01-01T21:57:48Z" }] }).answer, undefined, "the drain that started this worker");
  for (const shown of [`> <!-- ouro-drain-status -->\nNone of it is work.`, "None of it is work.\n```\n<!-- ouro-claim: app-drain -->\n```"]) assert.ok(heard([said(shown, at("01:00"))]).answer, "a marker that is only quoted");
  assert.ok(heard([answer, said(`<!-- ouro-drain-status: ${DRAIN} -->`, at("01:10"), { author_association: "NONE" })]).answer, "a stranger can't speak for the holder");
  assert.ok(heard([held, said("For app-drain: review findings.\n<!-- ouro-drain-status: other-drain -->", at("01:00"))]).answer, "another drain's message to this one");
});

test("a renewal, or a change beside the wait, hides no answer that came before it", () => {
  const first = { body: claim(DRAIN), at: "2026-12-31T19:18:07Z" }, waits = { body: claim(DRAIN, WAIT), at: "2027-01-01T21:57:48Z" };
  const renewed = { body: claim(DRAIN), at: at("01:20") }, more = { body: claim(DRAIN, `${WAIT}Saved work: a commit.\n`), at: at("01:25") };
  for (const texts of [[first, waits], [first, waits, renewed], [more, waits, first], [first, waits, renewed, more]]) {
    assert.equal(waitWritten(texts, DRAIN, at("01:31")), waits.at);
    assert.equal(heard([answer], undefined, { texts }).answer, answer);
  }
  for (const change of [WAIT.replace("T08:00Z", "T10:00Z"), WAIT.replace("the worker's host", "somebody"), `${WAIT}Checked: read, and it isn't enough.\n`]) assert.equal(waitWritten([waits, { body: claim(DRAIN, change), at: at("01:20") }], DRAIN, at("01:31")), at("01:20"));
  assert.match(heard([answer], undefined, { texts: [first] }).why, /couldn't be found/);
  assert.match(heard([answer], undefined, { texts: [{ ...waits, body: claim("other", WAIT) }] }).why, /couldn't be found/, "another holder's wait");
});

test("each claim of a session is compared with what it said itself, and words GitHub no longer gives may have had the wait", () => {
  const text = (id, notes, time) => ({ claim: id, body: notes === null ? null : claim(DRAIN, notes), at: at(time) }), other = WAIT.replace("the left-out files", "the log");
  const since = (...texts) => waitWritten(texts, DRAIN, at("01:31"));
  assert.equal(since(text("a", WAIT, "00:10"), text("b", other, "00:20"), text("a", `${WAIT}Saved: x\n`, "01:20")), at("00:20"));
  assert.equal(since(text("a", WAIT, "00:10"), text("b", "", "01:20"), text("b", WAIT, "01:21")), at("00:10"), "notes that move to a newer claim are no new wait");
  assert.equal(since(text("a", null, "00:10"), text("a", WAIT, "01:20")), at("00:10"));
  const two = WAIT.replace("Look again", "Look again by: 2027-01-01T08:00Z\nLook again");
  for (const same of [WAIT, WAIT.replace("Blocked:", "**Blocked:**"), WAIT.replace("are.", "are. ")]) assert.equal(since(text("a", two, "00:10"), text("a", same, "01:20")), at("00:10"));
});

test("a holder who answers each ask in a comment is asked twice a day at most, also when the claim is changed every time", () => {
  const ask = (time) => bot(`Time to look.\n\n${ANSWERED}`, at(time)), reply = (time) => said("Read it, it still waits.", at(time));
  const texts = [textOf(held), ...["01:40", "02:40"].map((time) => ({ body: claim(DRAIN, `${WAIT}Checked: at ${time}.\n`), at: at(time) }))];
  const all = [held, answer, ask("01:31"), reply("01:44"), ask("02:31"), reply("02:44")];
  assert.match(heard(all, at("03:31"), { texts }).why, /twice within a day/);
  const later = `2027-01-03T02:00:00Z`, still = texts.map((text) => ({ ...text, body: text.body.replace("2027-01-02T08:00Z", "2027-01-05T08:00Z") }));
  assert.ok(heard(all, later, { texts: still }).answer, "and about the last one the day after");
});

test("the request leaves the claim as it is: who has it, until when, and for what", () => {
  const branch = said("Done in https://github.com/ourostack/app/tree/fix-it, see [the run](https://github.com/ourostack/app/actions/runs/5). Thanks @someone, fixes #12 and GH-13 <!-**- ouro-drain-status -->.\nWaiting for #9\nLook again by: 2027-02-01T00:00Z\n<!-- ouro-claim-release: app-drain -->", at("01:02"));
  const text = request({ answer: branch, asked: 0, session: DRAIN }, URL7);
  assert.doesNotMatch(text, /\/tree\/|@someone|#12\b|GH-13|<!-- ouro-/);
  assert.doesNotMatch(text, /^\s*(Look again by|Waiting (for|on)|Waits for|Blocked|Hold:|Checked:|Ready for review|Pull request)/im);
  const inClock = (c) => ({ body: c.body, createdAt: c.created_at, updatedAt: c.edited_at, authorAssociation: "MEMBER", author: { login: "writer" }, userContentEdits: { totalCount: 1, nodes: [{ diff: c.body, editedAt: c.edited_at }] } });
  const stands = (comments) => { const it = claimOn(comments.map(inClock)); return [it, lastActive(it, [], Date.parse(at("02:00")))]; };
  const before = stands([held]);
  assert.equal(before[1].live, true);
  assert.deepEqual(stands([held, bot(text, at("01:31"))]), before, "even if GitHub called the app a member");
});

test("a second request says something new, because Desk passes over a bot that only repeats itself, numbers aside", () => {
  const words = (c, asked) => request({ answer: c, asked, session: DRAIN }, URL7).replace(/\d+/g, "");
  assert.notEqual(words(half, 0), words(answer, 1));
  assert.notEqual(words(said("Yes.", at("01:00")), 0), words(said("Yes.", at("02:00")), 1));
});

// A small GitHub: one repository, its newest comments, and what one query says of the issues.
const world = ({ comments = [held, answer], state = "OPEN", line = `claimed ${DRAIN} since x comment y last-activity 2027-01-02T08:00:00Z\n`, updated = at("01:02"), later = updated, git = [], where = "issues", errors, lostEdits } = {}) => {
  const writes = [], asked = [];
  const read = async (path) => {
    if (path.startsWith("/orgs/")) return [{ full_name: REPO }];
    if (path.includes("/issues/comments?since=")) return comments.filter((c) => c.edited_at >= path.match(/since=([^&]+)/)[1]).map((c) => ({ ...c, html_url: c.html_url.replace("/issues/", `/${where}/`), issue_url: `https://api.github.com/repos/${REPO}/issues/7` }));
    if (path === `/repos/${REPO}/issues/7`) return { state: "open", updated_at: later };
    throw new Error(`404 ${path}`);
  };
  const ask = async (query) => {
    if (query.startsWith("query{nodes(")) return { data: { nodes: comments.filter((c) => query.includes(`"${c.node_id}"`)).map((c) => ({ userContentEdits: { nodes: lostEdits ? [] : [{ editedAt: c.edited_at, diff: c.body }] } })) } };
    asked.push(query);
    const nodes = comments.map((c) => ({ id: c.node_id, body: c.body, createdAt: c.created_at, lastEditedAt: c.edited_at, url: c.html_url, authorAssociation: c.author_association, author: { __typename: c.user.type, login: c.user.login.replace("[bot]", "") } }));
    return { data: { repository: { i7: { number: 7, state, url: URL7, updatedAt: updated, comments: { totalCount: nodes.length, nodes } }, r7: git.length ? { history: { nodes: git } } : null } }, ...(errors && { errors }) };
  };
  const claims = [];
  const claimOf = async (repo, number) => { claims.push(number); return claimFrom(repo, number, async () => ({ stdout: line, stderr: "" })); };
  return { writes, asked, claims, go: (more) => sweep({ now: at("01:31"), read, ask, claimOf, write: async (path, body) => void writes.push([path, body]), log: () => {}, ...more }) };
};

test("the pass asks once in a comment, with or without the label, and with writes off it only says so", async () => {
  const it = world();
  assert.equal((await it.go({ dry: true }))[0].act, LOOK);
  assert.deepEqual(it.writes, []);
  await it.go();
  assert.deepEqual(it.writes.map(([path]) => path), [`/repos/${REPO}/issues/7/comments`]);
  assert.match(it.writes[0][1], /^\*\*Time to look, `app-drain`/);
  const again = world({ comments: [held, answer, bot(it.writes[0][1], at("01:31"))] });
  assert.deepEqual(await again.go({ now: at("02:31") }), []);
  assert.equal(again.asked.length, 0, "a comment already asked about costs no more reads");
});

test("only a claim that waits is asked about: not one being built, lapsed, released or unread", async () => {
  for (const line of [`claimed ${DRAIN} since x comment y last-activity 2027-01-02T01:00:00Z\n`, `lapsed ${DRAIN} since x comment y last-activity z\n`, "free no-release\n", "closed x\n", ""]) {
    const it = world({ line });
    assert.equal((await it.go())[0].act, LEAVE, line);
    assert.deepEqual(it.writes, []);
  }
});

test("it asks who has an issue only where a claim gives a time to come, in a comment or in git", async () => {
  const none = world({ comments: [said(claim(DRAIN), "2026-12-31T19:18:07Z"), answer] });
  assert.deepEqual([await none.go(), none.claims], [[], []]);
  const git = world({ comments: [answer], git: [{ oid: "a".repeat(40), message: claim(DRAIN, WAIT), committedDate: "2027-01-01T21:57:48Z" }] });
  assert.equal((await git.go())[0].act, LOOK);
  assert.match(git.asked[0], /object\(expression:"refs\/ouro-claims\/7"\)/, "by `ref` GitHub says there is none");
});

test("an answer isn't lost where GitHub gives none of the claim's earlier words", async () => {
  const edited = { ...held, edited_at: at("01:20") };
  assert.equal((await world({ comments: [edited, answer], lostEdits: true }).go())[0].act, LOOK);
  assert.equal((await world({ comments: [edited, answer] }).go())[0].act, LEAVE);
});

test("a closed issue, a pull request, and an issue that changed meanwhile get nothing", async () => {
  for (const more of [{ state: "CLOSED" }, { where: "pull" }, { later: at("01:30") }]) {
    const it = world(more);
    await it.go();
    assert.deepEqual(it.writes, [], JSON.stringify(more));
  }
});

test("a repository or an answer that can't be read is said, and stops nothing else", async () => {
  const cut = world();
  assert.equal((await cut.go({ ask: async () => ({ data: { repository: null } }) }))[0].failed, true);
  const partial = world({ comments: [answer], errors: [{ path: ["repository", "r7"], message: "Something went wrong" }] });
  assert.equal((await partial.go())[0].failed, true, "a claim that couldn't be read isn't none");
  const down = await world().go({ ask: async () => { throw new Error("403 rate limit"); } });
  assert.deepEqual(down.map(({ issue, failed }) => [issue, failed]), [[REPO, true]]);
});

test("every comment gets its look, hour by hour, over three days", async () => {
  const comments = [{ ...held, body: claim(DRAIN, WAIT.replace("2027-01-02T08", "2027-01-05T08")) }, said("I can't say.", at("00:20")), said("Somebody else may know.", at("01:10")), said("None of the files is work. Go on.", at("02:45"))];
  const seen = [], start = Date.parse(at("00:31"));
  for (let hour = 0; hour < 72; hour++) {
    const now = new Date(start + hour * 3_600_000).toISOString(), there = [...comments.filter((c) => c.created_at < now), ...seen];
    const it = world({ comments: there, line: `claimed ${DRAIN} since x comment y last-activity 2027-01-05T08:00:00Z\n` });
    await it.go({ now });
    for (const [, body] of it.writes) seen.push(bot(body, now));
  }
  assert.deepEqual(seen.map((c) => c.created_at.slice(0, 16)), ["2027-01-02T00:31", "2027-01-02T01:31", "2027-01-03T00:31"]);
  assert.match(seen[2].body, /None of the files is work/);
});

test("asking a claim's holder puts off no look that the label gets", () => {
  const judged = (comments) => judge({ issue: { repo: REPO, number: 7, body: "A bug.\nLook again by: 2027-01-02T08:00Z", labels: [{ name: "waiting" }], created_at: "2026-12-30T08:00:00Z" }, comments, labelled: "2026-12-30T08:00:00Z", claim: { state: "lapsed" }, done: new Set(), now: at("12:31") }).act;
  assert.deepEqual([judged([]), judged([bot(request({ answer, asked: 0, session: DRAIN }, URL7), at("01:31"))])], [LOOK, LOOK]);
});
