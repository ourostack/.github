import assert from "node:assert/strict";
import { test } from "node:test";
import { claimFrom, judge, look, LOOK, OFF, refsToRead, sweep, times, waitsIn } from "./waiting-label.mjs";

const NOW = "2027-01-01T01:00:00Z";
const REPO = "ourostack/app";
const issue = (body, more = {}) => ({ repo: REPO, number: 7, state: "open", title: "A fix", body, labels: [{ name: "waiting" }], assignees: [], created_at: "2026-12-30T08:00:00Z", updated_at: "2026-12-31T12:00:00Z", ...more });
const said = (body, at = "2026-12-31T09:00:00Z", more = {}) => ({ body, created_at: at, user: { login: "writer" }, author_association: "MEMBER", ...more });
const released = (why, at = "2026-12-31T11:33:00Z") => said(`Released by mac-7: ${why}\n\n<!-- ouro-claim-release: mac-7 -->`, at);
const free = { state: "free", at: "2026-12-31T11:33:00Z", says: "nothing was started: no Mac had memory for a new agent. It can wait in line again", url: "https://github.com/ourostack/app/issues/7#issuecomment-1" };
const merged = { done: true, ended: true, at: "2026-12-31T20:00:00Z" }, open = { done: false }, shut = { done: false, ended: true, at: "2026-12-31T20:00:00Z" };
const judged = (body, comments = [], { claim = { state: "free" }, refs = {}, labelled = "2026-12-31T08:12:00Z", ...more } = {}) =>
  judge({ issue: issue(body, more), comments, labelled, claim, refs: new Map(Object.entries(refs)), now: NOW });

test("an issue given back after the label went on, with no wait named anywhere, is freed", () => {
  const body = "Every unfinished turn waits for the next reconnect, and it can't tell whether an approval card is unresolved.\n\n**Tests:** hold the save for a day, then let it work once the chat's app is back.";
  const { act, why } = judged(body, [released(free.says)], { claim: free });
  assert.equal(act, OFF);
  assert.equal(why, "given back");
});

test("it isn't freed when the label went on after it was given back, or nobody ever had it", () => {
  assert.equal(judged("A bug.", [], { claim: free, labelled: "2026-12-31T12:00:00Z" }).act, LOOK);
  assert.equal(judged("A bug.").act, LOOK, "the label may be all that says it needs somebody's yes");
});

test("what the release itself says it waits for counts, also when it's kept in git", () => {
  assert.equal(judged("A bug.", [], { claim: { ...free, says: "nothing was started: it waits, as the comment above says" } }).act, LOOK);
});

test("a release that only repeats the label, or an order of work in the issue, isn't nothing to wait for", () => {
  const says = "Released by mac-7: nothing was started: it's labelled waiting";
  assert.equal(judged("A bug.", [], { claim: { ...free, says } }).act, LOOK);
  const got = judged("Install the check after the source change lands, and pin it.", [], { claim: free });
  assert.equal(got.act, LOOK);
  assert.match(look(got), /> Install the check after the source change lands/);
});

test("a wait that's half over keeps its label and asks for a look (ourostack/ouro-ui#7871)", () => {
  const body = "Core adds `Screen.Empty` (https://github.com/ourostack/core/pull/393). Start once that pull request is in a core release and this kit draws `Screen.ItemGroup`.";
  const got = judged(body, [released(free.says)], { claim: free, refs: { "ourostack/core#393": merged } });
  assert.equal(got.act, LOOK);
  assert.match(look(got), /> Start once that pull request is in a core release and this kit draws/);
  assert.match(look(got), /Nobody has checked whether that has happened/);
  assert.equal(judged("Waits for ourostack/core#393 to merge and this kit to draw the list.", [], { refs: { "ourostack/core#393": merged } }).act, LOOK);
  assert.equal(judged("The wait ends when #12 merges.\n\nIt also waits for a reader.", [], { refs: { "ourostack/app#12": merged } }).act, LOOK);
});

test("a date that has passed never frees an issue", () => {
  for (const at of ["2026-12-31T23:00Z", "2026-12-31 23:00Z"]) {
    const { act, why } = judged(`It waits for the count.\nLook again by: ${at}`, [released(free.says)], { claim: free });
    assert.equal(act, "leave");
    assert.match(why, /time has passed/);
  }
});

test("whichever comes first: what it names has finished, and the date is still ahead", () => {
  for (const line of ["The wait ends when #12 merges. Whoever looks builds it then.", "What ends the wait: ourostack/app#12 merging.", "Ends when https://github.com/ourostack/app/pull/12 has merged.",
    "Waiting for [the change](https://github.com/ourostack/app/pull/12).", "- **Waits for:** #12", "Depends on: #12.", "This waits for #12 to merge."]) {
    const text = `${line}\nLook again by: 2027-01-05T10:00Z`;
    assert.equal(judged("A fix.", [said(text)], { refs: { "ourostack/app#12": merged } }).act, OFF, line);
    assert.equal(judged("A fix.", [said(text)], { refs: { "ourostack/app#12": open } }).act, "leave", line);
    assert.equal(judged("A fix.", [said(text)], { refs: { "ourostack/app#12": shut } }).act, "leave", `closed without merging: ${line}`);
  }
  const both = "The wait ends when #12 and #13 have both merged.\nLook again by: 2027-01-05T10:00Z";
  assert.equal(judged(both, [], { refs: { "ourostack/app#12": merged, "ourostack/app#13": open } }).act, "leave");
  assert.equal(judged(both, [], { refs: { "ourostack/app#12": merged, "ourostack/app#13": merged } }).act, OFF);
});

test("a release, a check or a replacement is more than the merge, so the date holds", () => {
  for (const line of ["#12 merging and being released ends the wait.", "The wait ends when a release has #12.", "Ends when #12 or what replaces it merges.", "What ends the wait: #12 merging, then a release that has it.",
    "The wait ends when #12 merges and somebody has tried it."])
    assert.equal(judged(`${line}\nLook again by: 2027-01-05T10:00Z`, [], { refs: { "ourostack/app#12": merged } }).act, "leave", line);
});

test("a number that's only mentioned isn't what it waits for (ourostack/desk#4322)", () => {
  const text = "I tried it on #4335.\n\nThis is waiting for [evaluation group 18](https://github.com/ourostack/app/issues/3761#issuecomment-8). It isn't merged yet.\n\nLook again by: 2027-01-05 15:00Z";
  assert.deepEqual(refsToRead({ issue: issue("See #4335."), comments: [said(text)], claim: free }), [], "a comment in an issue isn't the issue");
  assert.equal(judged("See #4335.", [said(text)], { refs: { "ourostack/app#4335": merged, "ourostack/app#3761": merged } }).act, "leave");
});

test("every date that's ahead has to be over", () => {
  const one = said("The wait ends when #12 merges.\nLook again by: 2027-01-05T10:00Z");
  const other = said("The private count is due then.\nLook again by: 2027-01-06T10:00Z");
  assert.equal(judged("A fix.", [one, other], { refs: { "ourostack/app#12": merged } }).act, "leave");
});

test("a date or a stop a person gave stays, whatever merges", () => {
  for (const line of ["A person set this date.", "Sam said the 5th.", "Please don't start before the owner has said yes.", "Hold: release:publish", "Do not publish."])
    assert.equal(judged(`The wait ends when #12 merges.\nLook again by: 2027-01-05T10:00Z\n${line}`, [], { refs: { "ourostack/app#12": merged } }).act, "leave", line);
  for (const line of ["Sam asked us to stop here.", "This needs the owner's decision.", "Left for now, pending approval.", "Don't build this yet."])
    assert.notEqual(judged(`A bug.\n\n${line}`, [released(free.says)], { claim: free }).act, OFF, line);
});

test("somebody's claim, an assignee, another hold or a fact that couldn't be read keeps the label", () => {
  const text = "Ends when #12 merges.";
  const over = { refs: { "ourostack/app#12": merged } };
  assert.equal(judged(text, [], over).act, OFF);
  for (const state of ["claimed", "unknown", "lapsed"]) assert.notEqual(judged(text, [], { ...over, claim: { state } }).act, OFF, state);
  assert.equal(judged("A bug.", [], { claim: { state: "claimed" } }).act, "leave");
  assert.notEqual(judged(text, [], { ...over, assignees: [{ login: "writer" }] }).act, OFF);
  for (const name of ["hold", "on-hold", "blocked", "drain: blocked", "drain: needs someone", "needs-human", "on hold", "paused", "do not start", "question", "waiting on a person"])
    assert.equal(judged(text, [], { ...over, labels: [{ name: "waiting" }, { name }] }).act, "leave", name);
  assert.equal(judged(text).act, "leave", "#12 couldn't be read");
});

test("a stranger's comment can't free an issue, and can't hide what a writer said", () => {
  const stranger = { author_association: "NONE", user: { login: "someone" } };
  assert.notEqual(judged("A bug.", [said("Ends when #12 merges.", undefined, stranger)], { refs: { "ourostack/app#12": merged } }).act, OFF);
});

test("any other way of saying not now keeps the label of an issue that was given back", () => {
  for (const line of ["Look again by: Saturday", "Look again by: 2027-01-05 10:00 PT", "Build this after #12 lands.", "Needs #12 first.", "Requires the 2.0 release.", "Hold off until Monday.", "Please leave this one for me.",
    "Leave it until the 4th.", "Park this.", "Not now.", "Let's not do this yet.", "Stop work on this.", "I want to see the design first.", "Nobody should start this yet.", "No building until the 4th.", "Sam's call.", "Needs sign-off.",
    "Sam has to choose between A and B.", "Sam: not before the 4th", "Question for Sam: A or B?", "Waiting on Sam", "**Blocked:** the signing key", "Status: waiting for the key", "Awaiting the store's review.", "Don't touch this.",
    "Won't start until the vendor answers.", "We're waiting for the vendor.", "Everything here waits for the vendor.", "The fix waits for the vendor.", "This issue has to wait for the vendor."]) {
    assert.notEqual(judged(`A bug.\n\n${line}`, [], { claim: free }).act, OFF, `in the issue: ${line}`);
    assert.notEqual(judged("A bug.", [said(line, "2026-12-20T09:00:00Z")], { claim: free }).act, OFF, `in an old comment: ${line}`);
  }
  assert.notEqual(judged("A bug.", [said("The sheet looks wrong on a small phone.", "2026-12-31T08:10:00Z")], { claim: free }).act, OFF, "said beside the label, whatever it says");
  assert.equal(judged("A bug.", [said("The sheet looks wrong on a small phone.", "2026-12-20T08:10:00Z")], { claim: free }).act, OFF);
  assert.notEqual(judged("A bug.", [], { claim: free, title: "Blocked: a new icon" }).act, OFF);
});

test("only a release that offers the issue frees it", () => {
  for (const why of ["nothing was started", "blocked on #12", "needs a Mac, and none has it. Anyone can take it then", "parked until the 4th", "paused for Sam", "anyone can take it once the key is here", "stopped, because a person asked for that"])
    assert.notEqual(judged("A bug.", [], { claim: { ...free, says: `Released by mac-7: ${why}` } }).act, OFF, why);
  assert.equal(judged("A bug.", [], { claim: { ...free, says: "Released by mac-7: nothing was started. Anyone can take it" } }).act, OFF);
});

test("a wait with more beside it than who looks isn't over", () => {
  const over = { refs: { "ourostack/app#12": merged } };
  const time = "\nLook again by: 2027-01-05T10:00Z";
  for (const line of ["Waits for #12\nand the 2.0 release.", "Waits for #12. Also needs the 2.0 release.", "Ends when #12 merges.\nThen the kit has to be released.", "Waits for #12. Then check it on a real phone before building.",
    "Waits for #12. Sam wanted it on the 4th.", "Waits for #12. I'll say when.", "Depends on #12\nRequires #13", "The wait ends when #12 merges. Sam looks then.", "Waits for #12.\n\nThe private count is due on the 5th."])
    assert.notEqual(judged("A bug.", [said(line + time)], over).act, OFF, line);
  for (const line of ["The wait ends when #12 merges.\nWhoever finds this due builds it.", "The wait ends when #12 merges. `mac-7-app-12` checks."]) assert.equal(judged("A bug.", [said(line + time)], over).act, OFF, line);
  const wait = said(`Waits for #12.${time}`);
  for (const other of ["It also waits for the 2.0 release.", "Sam asked us to stop here.", "Hold: release:publish", "Look again by: 2026-12-31T20:00Z", "Look again by: 2027-01-05"]) {
    assert.notEqual(judged("A bug.", [wait, said(other, "2026-12-31T10:00:00Z")], over).act, OFF, `after it: ${other}`);
    assert.notEqual(judged("A bug.", [said(other, "2026-12-31T07:00:00Z"), wait], over).act, OFF, `before it: ${other}`);
  }
  assert.notEqual(judged("A bug.", [wait, said("The sheet is still wrong.", "2026-12-31T10:00:00Z")], over).act, OFF, "whatever was said after it");
  assert.notEqual(judged("Don't start before the owner has said yes.", [wait], over).act, OFF);
});

test("what had finished before the label went on isn't why it went on", () => {
  assert.notEqual(judged("Depends on #12.", [], { refs: { "ourostack/app#12": { ...merged, at: "2026-12-30T20:00:00Z" } } }).act, OFF);
});

test("put back with a new time it's left alone, and put back without one it's asked about once", () => {
  const ours = { user: { login: "ouro-merge-keeper[bot]" }, author_association: "NONE" };
  const off = said("Taken off.\n\n<!-- waiting-label: off -->", "2026-12-31T20:00:00Z", ours);
  const back = { refs: { "ourostack/app#12": merged }, labelled: "2026-12-31T20:30:00Z" };
  assert.equal(judged("Ends when #12 merges.", [off, said("Still waiting for the count.\nLook again by: 2027-01-03T10:00Z", "2026-12-31T20:31:00Z")], back).act, "leave");
  assert.equal(judged("Ends when #12 merges.", [off], back).act, LOOK, "it never comes off twice");
  assert.equal(judged("A bug.", [off], { claim: { ...free, at: "2026-12-31T22:30:00Z" }, labelled: back.labelled }).act, LOOK, "nor for the other reason");
  const asked = said("Time to look.\n\n<!-- waiting-label: look -->", "2026-12-31T22:45:00Z", ours);
  assert.equal(judged("Ends when #12 merges.", [off, asked], back).act, "leave");
  assert.equal(judged("A bug.", [said("<!-- waiting-label: look -->", "2026-12-31T22:45:00Z")]).act, LOOK, "only our own comment counts as asked");
});

test("a label that has only just gone on is left, so its writer can say why", () => {
  assert.equal(judged("A bug.", [], { labelled: "2026-12-31T23:30:00Z" }).act, "leave");
});

test("a time is read in each form agents write, and nowhere else", () => {
  const at = ["2027-01-02T18:00Z"];
  for (const line of ["Look again by: 2027-01-02T18:00Z", "Look again by: 2027-01-02 18:00Z", "Look again by: 2027-01-02 18:00 UTC. If it's open then, ask why.", "- **Look again by:** 2027-01-02T18:00Z", "Look again by: `2027-01-02T18:00Z`", "Look again by: 2027-01-02T18:00:00Z"])
    assert.deepEqual(times(line), at, line);
  for (const line of ["Look again by: Saturday", "Look again by: 2027-02-31T18:00Z", "```\nLook again by: 2027-01-02T18:00Z\n```", "> Look again by: 2027-01-02T18:00Z", "<!-- Look again by: 2027-01-02T18:00Z -->", "I'll look again by 2027-01-02T18:00Z"])
    assert.deepEqual(times(line), [], line);
});

test("our own comments say nothing another program reads as a wait, a time or a claim", () => {
  for (const got of [judged("A bug."), judged("Start once the kit draws it.\nWaiting for a reader.")]) {
    const text = look(got);
    assert.doesNotMatch(text, /^\s*(Look again by|Waiting (for|on)|Blocked|Hold:|Ready for review)/im);
    assert.match(text, /don't start building/i);
  }
});

test("the words a wait is read from leave out quotes and code", () => {
  assert.deepEqual(waitsIn("> Waiting for #1\n\n```\nWaiting for #2\n```\nIt waits for #3."), ["It waits for #3."]);
});

const world = ({ item = issue("A bug."), twelve, labels = ["2026-12-31T08:12:00Z"], comments = [released(free.says)], claim = free, now = NOW, later = item } = {}) => {
  const writes = [];
  const state = { ...item };
  const read = async (path, { method = "GET", body } = {}) => {
    if (method !== "GET") {
      writes.push([method, path, body]);
      if (method === "POST") comments.push({ body: body.body, created_at: now, user: { login: "ouro-merge-keeper[bot]" }, author_association: "NONE" });
      return {};
    }
    if (path.startsWith("/orgs/")) return [{ full_name: REPO }];
    if (/\/issues\?/.test(path)) return [{ ...state }];
    if (/\/comments\?/.test(path)) return comments;
    if (/\/events\?/.test(path)) return labels.map((at) => ({ event: "labeled", label: { name: "waiting" }, created_at: at }));
    if (twelve && /\/issues\/12$/.test(path)) return twelve;
    if (/\/issues\/7$/.test(path)) return later;
    throw new Error(`404 ${path}`);
  };
  return { writes, comments, go: (more) => sweep({ now, read, claimOf: async () => claim, log: () => {}, ...more }) };
};

test("the pass says why, then takes the label off, and with writes off only says what it would do", async () => {
  const dry = world();
  const [row] = await dry.go({ dry: true });
  assert.deepEqual([row.act, dry.writes], [OFF, []]);
  const it = world();
  await it.go();
  assert.deepEqual(it.writes.map(([method, path]) => `${method} ${path}`), [`POST /repos/${REPO}/issues/7/comments`, `DELETE /repos/${REPO}/issues/7/labels/waiting`]);
  assert.match(it.writes[0][2].body, /nothing here says what it still waits for/);
});

test("it writes nothing when the issue changed while it was being read", async () => {
  for (const later of [issue("A bug.", { updated_at: "2027-01-01T00:59:00Z" }), issue("A bug.", { state: "closed" }), issue("A bug.", { labels: [] })]) {
    const it = world({ later });
    await it.go();
    assert.deepEqual(it.writes, []);
  }
});

test("a run cut off between the comment and the label doesn't say it twice", async () => {
  const it = world({ comments: [released(free.says), { body: "x\n\n<!-- waiting-label: off -->", created_at: "2026-12-31T23:50:00Z", user: { login: "ouro-merge-keeper[bot]" } }] });
  await it.go();
  assert.deepEqual(it.writes.map(([method]) => method), ["DELETE"]);
});

test("an objection between the comment and the label keeps the label", async () => {
  const it = world({ comments: [released(free.says), { body: "x\n\n<!-- waiting-label: off -->", created_at: "2026-12-31T23:50:00Z", user: { login: "ouro-merge-keeper[bot]" } }, said("No, this is still waiting.", "2026-12-31T23:55:00Z")] });
  await it.go();
  assert.deepEqual(it.writes.map(([method]) => method), ["POST"], "it asks for a look instead");
});

test("somebody's claim, read right before, keeps the label", async () => {
  const it = world({ claim: { state: "claimed" } });
  await it.go();
  assert.deepEqual(it.writes, []);
});

test("a pull request with the label is none of its business, and one run writes only so often", async () => {
  const read = (items) => { const writes = []; return [writes, async (path, { method = "GET" } = {}) => {
    if (method !== "GET") return void writes.push(method);
    if (path.startsWith("/orgs/")) return [{ full_name: REPO }];
    if (/\/issues\?/.test(path)) return items;
    if (/\/comments\?/.test(path)) return [];
    if (/\/events\?/.test(path)) return [{ event: "labeled", label: { name: "waiting" }, created_at: "2026-12-31T08:12:00Z" }];
    return items.find(({ number }) => path.endsWith(`/${number}`));
  }]; };
  const run = async (items) => { const [writes, reads] = read(items); await sweep({ now: NOW, read: reads, claimOf: async () => free, log: () => {} }); return writes.length; };
  assert.equal(await run([issue("A bug.", { created_at: "2026-12-30T08:00:00Z", pull_request: {} })]), 0);
  assert.equal(await run(Array.from({ length: 30 }, (_, n) => issue("A bug.", { created_at: "2026-12-30T08:00:00Z", number: n + 1 }))), 40, "20 issues, two writes each");
});

test("only a merge ends a wait for a pull request, and only finished work a wait for an issue", async () => {
  const acts = async (twelve) => (await world({ item: issue("Ends when #12 merges."), comments: [], claim: { state: "free" }, twelve }).go())[0].act;
  const closed = { state: "closed", closed_at: "2026-12-31T20:00:00Z" };
  assert.equal(await acts({ ...closed, pull_request: { merged_at: closed.closed_at } }), OFF);
  assert.notEqual(await acts({ ...closed, pull_request: { merged_at: null } }), OFF);
  assert.equal(await acts({ ...closed, state_reason: "completed" }), OFF);
  for (const state_reason of ["not_planned", "duplicate"]) assert.notEqual(await acts({ ...closed, state_reason }), OFF, state_reason);
  assert.notEqual(await acts({ state: "open" }), OFF);
  assert.notEqual(await acts(undefined), OFF);
});

test("it goes by when the label last went on", async () => {
  const it = world({ labels: ["2026-12-31T08:12:00Z", "2026-12-31T20:00:00Z"] });
  assert.equal((await it.go())[0].act, LOOK, "put back after the release");
});

test("who has an issue is read from gh ouro-pr, and words it couldn't read count as unknown", async () => {
  const says = (stdout, stderr = "") => claimFrom(REPO, 7, async () => ({ stdout, stderr }));
  const line = "free released-by mac-7 at 2026-12-31T11:33:22Z comment https://example.com/1\n";
  assert.deepEqual(await says(line, "ouro-pr: the last release says:\nReleased by mac-7: anyone can take it\n"), { state: "free", at: "2026-12-31T11:33:22Z", url: "https://example.com/1", says: "Released by mac-7: anyone can take it\n", error: undefined });
  assert.equal((await says(line)).state, "unknown");
  assert.equal((await says("free\n")).state, "free");
  assert.equal((await says("claimed mac-7 since x\n")).state, "claimed");
  assert.equal((await claimFrom(REPO, 7, async () => { throw Object.assign(new Error("x"), { stderr: "HTTP 403" }); })).state, "unknown");
});
