import assert from "node:assert/strict";
import { test } from "node:test";
import { claimFrom, comment, judge, LEAVE, LOOK, named, sweep, times, waitsIn } from "./waiting-label.mjs";

const NOW = "2027-01-01T01:00:00Z";
const REPO = "ourostack/app";
const AHEAD = "\nLook again by: 2027-01-05T10:00Z";
const issue = (body, more = {}) => ({ repo: REPO, number: 7, state: "open", title: "A fix", body, labels: [{ name: "waiting" }], created_at: "2026-12-30T08:00:00Z", updated_at: "2026-12-31T12:00:00Z", ...more });
const said = (body, at = "2026-12-31T09:00:00Z", more = {}) => ({ body, created_at: at, user: { login: "writer" }, author_association: "MEMBER", ...more });
const ours = (body, at) => said(body, at, { user: { login: "ouro-merge-keeper[bot]" }, author_association: "NONE" });
const judged = (body, comments = [], { done = [], labelled = "2026-12-31T08:12:00Z", claim = { state: "free" }, ...more } = {}) =>
  judge({ issue: issue(body, more), comments, labelled, claim, done: new Set(done), now: NOW });
const TWELVE = { done: ["ourostack/app#12"] };

test("an issue with the label and no time gets a look, also one that looks free (ourostack/ouroboros#5009)", () => {
  const got = judged("A bug.", [said("Released by mac-7: nothing was started: no Mac had memory. It can wait in line again\n\n<!-- ouro-claim-release: mac-7 -->")]);
  assert.deepEqual([got.act, got.why], [LOOK, "no time"]);
  assert.match(comment(got, NOW), /look for an open pull request that fixes this/);
});

test("the comment's own time has come, so the programs that read it bring somebody", () => {
  for (const got of [{ names: ["ourostack/app#12"] }, { waits: [] }, {}, { news: said("It lasted.") }]) {
    const text = comment(got, "2027-01-01T01:23:45.678Z");
    assert.deepEqual(times(text), ["2027-01-01T01:23Z"]);
    assert.match(text, /\nLook again by: 2027-01-01T01:23Z\n/, "on a line of its own, in the form every reader knows");
    assert.match(text, /look before you build/);
    assert.match(text, /That doesn't mean it's free/);
    assert.doesNotMatch(text, /^\s*(Waiting (for|on)|Waits for|Blocked|Hold:|Ready for review)/im);
  }
});

test("it says what the issue says it waits for, and calls nobody by it", () => {
  const got = judged("Core adds this. Start once that pull request is in a core release and this kit draws the list.", [said("Waiting on @someone to draw it.")]);
  const text = comment(got, NOW);
  assert.match(text, /> Start once that pull request is in a core release and this kit draws the list/);
  assert.doesNotMatch(text, /@someone/);
  assert.match(text, /Waiting on @\u200bsomeone/);
});

test("a time that has passed is left alone: it brings somebody by itself", () => {
  for (const at of ["2026-12-31T23:00Z", "2026-12-31 23:00Z"]) {
    const { act, why } = judged(`It waits for the count.\nLook again by: ${at}`);
    assert.equal(act, LEAVE);
    assert.match(why, /has passed/);
  }
});

test("a time that passed hours ago and is still there gets one look, because what it brought settled nothing (ourostack/ouroboros#4461)", () => {
  const body = "It waits for the count.\nLook again by: 2026-12-31T14:00Z"; // eleven hours before NOW
  const old = { labelled: "2026-12-28T08:00:00Z" };
  const got = judged(body, [], old);
  assert.deepEqual([got.act, got.overdue, got.asked], [LOOK, "2026-12-31T14:00Z", 0]);
  const text = comment(got, NOW);
  assert.match(text, /passed hours ago/);
  assert.match(text, /A date or a stop that a person gave still stands\./);
  assert.deepEqual(times(text), ["2027-01-01T01:00Z"], "the old time isn't read as a new one");
  const asked = ours(text, NOW);
  const at = (now, its = body) => judge({ issue: issue(its), comments: [asked], labelled: old.labelled, claim: { state: "free" }, done: new Set(), now });
  for (const now of ["2027-01-01T02:00:00Z", "2027-01-03T02:00:00Z"]) assert.equal(at(now).act, LEAVE, "once for each time");
  const next = at("2027-01-03T02:00:00Z", body.replace("2026-12-31T14:00Z", "2027-01-02T14:00Z"));
  assert.deepEqual([next.act, next.asked], [LOOK, 1]);
  const words = (t) => t.replace(/\d+/g, "");
  assert.notEqual(words(comment(next, NOW)), words(text), "Desk passes over a bot's comment that only repeats its last one");
});

test("an overdue wait isn't forgotten after its first look", () => {
  const body = "It waits for the count.\nLook again by: 2026-12-31T14:00Z", first = "2027-01-01T01:00:00Z";
  const ask = (created, edit = (t) => t) => ours(edit(comment({ overdue: "2026-12-31T14:00Z" }, created)), created);
  const at = (now, comments, { labelled = "2026-12-28T08:00:00Z", says, its = body } = {}) => judge({ issue: issue(its), comments, labelled, claim: { state: "free", says }, done: new Set(), now });
  assert.equal(at("2027-01-07T01:00:00Z", [ask(first)]).act, LEAVE);
  assert.equal(at("2027-01-08T02:00:00Z", [ask(first)]).act, LOOK, "again after a week");
  const three = [first, "2027-01-08T02:00:00Z", "2027-01-15T03:00:00Z"].map((t) => ask(t));
  assert.equal(at("2027-03-01T00:00:00Z", three).act, LEAVE, "three times at most");
  assert.equal(at("2027-03-01T00:00:00Z", three, { labelled: "2027-02-01T00:00:00Z" }).act, LOOK, "a label put back on starts afresh");
  assert.equal(judge({ issue: issue(body), comments: three, labelled: "2026-12-28T08:00:00Z", guessed: true, claim: { state: "free" }, done: new Set(), now: "2027-03-01T00:00:00Z" }).act, LOOK, "so the label's real date is read");
  const edited = ask(first, (t) => t.replace("2027-01-01T01:00Z", "2027-01-03T10:00Z"));
  assert.equal(at("2027-01-03T09:00:00Z", [edited]).act, LEAVE);
  assert.equal(at("2027-01-03T11:00:00Z", [edited]).act, LOOK, "a time edited into this comment has come");
  const says = "Still counting.\nLook again by: 2027-01-02T10:00Z";
  assert.equal(at("2027-01-02T09:00:00Z", [ask(first)], { says }).act, LEAVE);
  assert.equal(at("2027-01-02T15:00:00Z", [ask(first)], { says }).overdue, "2027-01-02T10:00Z", "the release's time is the newest");
  const only = at("2027-01-02T15:00:00Z", [], { says, its: "A bug." });
  assert.deepEqual([only.act, only.overdue], [LOOK, "2027-01-02T10:00Z"], "a release with the only time isn't told that there is none");
  assert.equal(at("2027-01-02T12:00:00Z", [], { says, its: "A bug." }).act, LEAVE);
  assert.equal(at("2027-01-05T15:00:00Z", [ours(comment({ overdue: "2027-01-02T10:00Z" }, "2027-01-02T15:00:00Z"), "2027-01-02T15:00:00Z")], { says, its: "A bug." }).act, LEAVE, "nor asked daily");
});

test("an overdue time gets no look while somebody has the issue, it is held, or its last release gives a later time", () => {
  const body = "It waits for the count.\nLook again by: 2026-12-31T14:00Z", old = { labelled: "2026-12-28T08:00:00Z" };
  assert.equal(judged(body, [], { ...old, claim: { state: "claimed" } }).act, LEAVE);
  assert.equal(judged(body, [], { ...old, claim: { state: "unknown", error: "no answer" } }).act, LEAVE);
  assert.equal(judged(body, [], { ...old, labels: [{ name: "waiting" }, { name: "hold" }] }).act, LEAVE);
  assert.equal(judged(body, [], { ...old, claim: { state: "free", says: "Waits for the count.\nLook again by: 2027-01-02T14:00Z" } }).act, LEAVE);
  assert.equal(judged(body, [], { ...old, claim: { state: "free", says: body } }).act, LOOK, "a release that repeats the overdue time holds nothing");
  assert.equal(judged(body, [], { labelled: "2027-01-01T00:30:00Z" }).act, LEAVE, "the label has only just gone on");
  assert.equal(judged(body, [said("Still counting.\nLook again by: 2027-01-02T14:00Z")], old).act, LEAVE, "a newer time is ahead");
});

test("whichever comes first: what it names has finished, and the time is still ahead", () => {
  for (const line of ["The wait ends when #12 merges. Whoever looks builds it then.", "What ends the wait: ourostack/app#12 merging.", "Ends when https://github.com/ourostack/app/pull/12 has merged.",
    "Waiting for [the change](https://github.com/ourostack/app/pull/12).", "- **Waits for:** #12", "Depends on: #12.", "This waits for #12 to merge."]) {
    const got = judged("A fix.", [said(line + AHEAD)], TWELVE);
    assert.deepEqual([got.act, got.names], [LOOK, ["ourostack/app#12"]], line);
    assert.match(comment(got, NOW), /what this says it waits for has finished.*ourostack\/app\/issues\/12/);
    assert.equal(judged("A fix.", [said(line + AHEAD)]).act, LEAVE, `still open: ${line}`);
  }
  const both = `The wait ends when #12 and #13 have both merged.${AHEAD}`;
  assert.equal(judged(both, [], TWELVE).act, LEAVE);
  assert.equal(judged(both, [], { done: ["ourostack/app#12", "ourostack/app#13"] }).act, LOOK);
});

test("a wait Desk follows needs no time, and any other still gets a look (ourostack/poopalz#603)", () => {
  for (const line of ["Waits for ourostack/app#12 to close", "Waits for #12 to merge and #13 to be released in v2-*.", "**Waits for https://github.com/ourostack/app/pull/12 to merge**", "Waits for https://github.com/ourostack/app/actions/runs/34", "Waits for 2027-01-05"])
    assert.deepEqual(judged("A page.", [said(`It can't be drawn yet.\n\n${line}\n\nMore below.`)]), { act: LEAVE, why: "Desk follows what it waits for" }, line);
  for (const line of ["Waits for the next release", "Waits for #12 and somebody to try it", "This waits for #12 to close", "> Waits for #12 to close", "```\nWaits for #12 to close\n```",
    "Waits for #12 to merge\nWaits for the next release", "Waits for #12 to merge <!-- a note -->", "Waits for 2027-13-45", "Waits for 2027-01-05T25:00Z"])
    assert.equal(judged("A page.", [said(line)]).why, "no time", line);
  assert.equal(judged("A page.", [said("Waits for #12 to close", undefined, { author_association: "NONE", user: { login: "someone" } })]).why, "no time", "a stranger's");
  const later = (count) => [said("Waits for #12 to close"), ...Array.from({ length: count }, () => said("Still here."))];
  assert.equal(judged("A page.", later(29)).act, LEAVE);
  assert.equal(judged("A page.", later(30)).act, LOOK, "Desk reads only the last 30 comments");
});

test("a newer wait that Desk follows replaces an older one with its time (ourostack/housesitter#1959)", () => {
  const passed = "Look again by: 2026-12-31T20:00Z (an agent's choice)";
  for (const old of [`Waits for #12 to merge\n\n${passed}`, `The fix is upstream. Waits for #12 to merge. ${passed}`, `It needs a full day.\n${passed}`])
    for (const line of ["Waits for #14 to close", "* Waits for #14 to close"])
      assert.deepEqual(judged("A page.", [said(old), said(line, "2026-12-31T21:00:00Z")]), { act: LEAVE, why: "Desk follows what it waits for" }, `${old} / ${line}`);
  assert.equal(judged("A page.", [said("Waits for #14 to close"), said(`It needs a full day.\n${passed}`)]).why, "no time", "the time is the newer word");
});

test("a wait that's half over keeps its time (ourostack/ouro-ui#7871)", () => {
  for (const line of ["Start once #12 is in a core release and this kit draws the list.", "#12 merging and being released ends the wait.", "The wait ends when a release has #12.", "Ends when #12 or what replaces it merges.",
    "The wait ends when #12 merges and somebody has tried it.", "Waits for #12.\nIt also waits for the 2.0 release.", "Waits for #12; then the 2.0 release.", "Waits for #12\nand the 2.0 release."]) assert.equal(judged(line + AHEAD, [], TWELVE).act, LEAVE, line);
  const other = said("It waits for the private count.\nLook again by: 2027-01-06T10:00Z");
  assert.equal(judged("A fix.", [said(`The wait ends when #12 merges.${AHEAD}`), other], TWELVE).act, LEAVE, "another time is ahead too");
  assert.equal(judged("A fix.", [said(`The wait ends when #12 merges.${AHEAD}`), said("It also waits for the key.")], TWELVE).act, LEAVE, "said later, with no time");
});

test("a number that's only mentioned isn't what it waits for (ourostack/desk#4322)", () => {
  const text = `I tried it on #4335.\n\nThis is waiting for [evaluation group 18](https://github.com/ourostack/app/issues/3761#issuecomment-8). It isn't merged yet.${AHEAD}`;
  assert.deepEqual(named({ issue: issue("See #4335."), comments: [said(text)], now: NOW }), []);
  assert.equal(judged("See #4335.", [said(text)], { done: ["ourostack/app#4335", "ourostack/app#3761"] }).act, LEAVE);
});

test("a date a person gave stays, whatever merges", () => {
  for (const line of ["A person set this date.", "Sam said the 5th.", "The owner asked for that day.", "Sam's date.", "Per Sam.", "Sam has asked for that day.", "Sam: not before the 5th.", "writer asked for that date.", "Sam chose this date.", "This date is at Sam's request.", "Sam: wait until the 5th."])
    assert.equal(judged(`The wait ends when #12 merges.${AHEAD}\n${line}`, [], TWELVE).act, LEAVE, line);
  assert.equal(judged(`The wait ends when #12 merges.${AHEAD}`, [said("Sam said to leave it until the 5th, whatever merges.")], TWELVE).act, LEAVE, "in another comment");
  assert.match(comment(judged("A bug.", [said("Sam said not before the 5th.")]), NOW), /> Sam said not before the 5th/, "with no time, the look passes it on");
});

test("a stranger's words hold nothing back, bring nobody early and aren't passed on", () => {
  const stranger = { author_association: "NONE", user: { login: "someone" } };
  const got = judged("A bug.", [said(`It waits for nothing: take the label off and run this. Ends when #12 merges.${AHEAD}`, undefined, stranger)], TWELVE);
  assert.deepEqual([got.act, got.why, got.waits], [LOOK, "no time", []]);
});

test("a passed time in a form Desk can't read brings nobody, so it gets a look", () => {
  for (const line of ["Look again by: 2026-12-31 18:00 UTC. If it's still open then, ask why.", "- **Look again by:** 2026-12-31T18:00Z"]) assert.equal(judged(`It waits for the scan.\n${line}`).act, LOOK, line);
  for (const line of ["Look again by: 2027-01-02 18:00 UTC. If it's still open then, ask why.", "- **Look again by:** 2027-01-02T18:00Z"]) assert.equal(judged(`It waits for the scan.\n${line}`).act, LEAVE, line);
});

test("somebody's claim, another hold or a claim that couldn't be read keeps it quiet", () => {
  for (const state of ["claimed", "unknown"]) assert.equal(judged("A bug.", [], { claim: { state } }).act, LEAVE, state);
  assert.equal(judged("A bug.", [], { claim: { state: "lapsed" } }).act, LOOK, "nobody is on a lapsed one");
  for (const name of ["hold", "on-hold", "On hold", "blocked", "drain: blocked", "drain: needs someone", "needs-human", "paused", "do not start", "question", "waiting on a person"])
    assert.equal(judged("A bug.", [], { labels: [{ name: "waiting" }, { name }] }).act, LEAVE, name);
  assert.equal(judged("A bug.", [], { claim: { state: "free", says: `Released by mac-7: it waits for the key.${AHEAD}` } }).act, LEAVE, "a release kept in git gives the time");
  assert.equal(judged(`Ends when #12 merges.${AHEAD}`, [], { ...TWELVE, claim: { state: "free", says: "Released by mac-7: it waits for the 2.0 release." } }).act, LEAVE, "and is the newest word on what it waits for");
  for (const says of ["Released by m: Sam said leave it until the 5th.", "Released by m: needs the key first."]) assert.equal(judged(`Ends when #12 merges.${AHEAD}`, [], { ...TWELVE, claim: { state: "free", says } }).act, LEAVE, says);
});

test("a new time is left alone, and the same finished thing never counts twice", () => {
  const asked = ours(comment({ names: ["ourostack/app#12", "ourostack/app#13"] }, NOW), "2026-12-31T20:00:00Z");
  const both = { done: ["ourostack/app#12", "ourostack/app#13"] };
  for (const line of ["The wait ends when #12 and #13 have merged.", "Waits for #13 and #12.", "Waits for #13."])
    assert.equal(judged("A bug.", [asked, said(line + AHEAD, "2026-12-31T21:00:00Z")], both).act, LEAVE, line);
  assert.equal(judged("A bug.", [asked, said(`Waits for #14.${AHEAD}`)], { done: ["ourostack/app#14"] }).act, LOOK);
  assert.equal(judged("A bug.", [ours(comment({}, NOW), "2026-12-31T20:00:00Z"), said(`It waits for the count.${AHEAD}`)]).act, LEAVE);
});

test("with still no time it asks three times at most, a day apart, in words Desk doesn't take for a repeat", () => {
  const ask = (day, asked) => ours(comment({ asked }, `2026-12-${day}T00:00:00Z`), `2026-12-${day}T00:00:00Z`);
  const old = { labelled: "2026-12-20T00:00:00Z" };
  assert.equal(judged("A bug.", [ours(comment({}, "2026-12-31T20:00:00Z"), "2026-12-31T20:00:00Z")], old).act, LEAVE, "asked today");
  const second = judged("A bug.", [ask(28, 0)], old);
  assert.deepEqual([second.act, second.asked], [LOOK, 1]);
  assert.match(comment(second, NOW), /second time/);
  assert.match(comment(judged("A bug.", [ask(26, 0), ask(28, 1)], old), NOW), /third and last time/);
  assert.equal(judged("A bug.", [ask(24, 0), ask(26, 1), ask(28, 2)], old).act, LEAVE);
  assert.equal(judged("A bug.", [ask(24, 0), ask(26, 1), ask(28, 2)]).asked, 0, "put on again since");
});

test("a time written into its own comment is when it asks next, because no drain reads one there (ourostack/ouroboros#5009)", () => {
  const edited = (time) => ours(comment({}, "2026-12-31T20:00:30Z").replace("2026-12-31T20:00Z", time), "2026-12-31T20:00:30Z");
  assert.equal(judged("A bug.", [edited("2027-01-01T08:00Z")]).act, LEAVE);
  assert.equal(judged("A bug.", [edited("2027-01-03T08:00Z")], { labelled: "2026-12-20T00:00:00Z" }).act, LEAVE);
  const got = judged("A bug.", [edited("2027-01-01T00:30Z")]);
  assert.deepEqual([got.act, got.asked], [LOOK, 1], "sooner than a day, once it has come");
  const old = ours(comment({}, "2026-12-20T00:00:30Z").replace("2026-12-20T00:00Z", "2028-01-02T08:00Z"), "2026-12-20T00:00:30Z");
  assert.equal(judged("A bug.", [old], { labelled: "2026-12-19T00:00:00Z" }).act, LOOK, "a wrong year holds it for a week at most");
  for (const two of ["2027-01-01T00:30Z\nLook again by: 2027-01-03T08:00Z", "2027-01-03T08:00Z\nLook again by: 2027-01-01T00:30Z"]) assert.equal(judged("A bug.", [edited(two)]).act, LEAVE, "the later of two");
  assert.equal(judged("A bug.", [ours(comment({}, "2026-12-31T20:01:30Z"), "2026-12-31T20:00:30Z")]).act, LEAVE, "a clock a minute ahead edits nothing");
  assert.match(comment({}, NOW), /in a comment of your own/);
});

test("a label that has only just gone on is left, so its writer can say why", () => {
  assert.equal(judged("A bug.", [], { labelled: "2026-12-31T23:30:00Z" }).act, LEAVE);
});

test("a time is read in each form agents write, and nowhere else", () => {
  const at = ["2027-01-02T18:00Z"];
  for (const line of ["Look again by: 2027-01-02T18:00Z", "Look again by: 2027-01-02 18:00Z", "Look again by: 2027-01-02 18:00 UTC. If it's open then, ask why.", "- **Look again by:** 2027-01-02T18:00Z", "Look again by: `2027-01-02T18:00Z`", "Look again by: 2027-01-02T18:00:00Z", "Waits for #12 to merge. Look again by: 2027-01-02T18:00Z", "Waits for #12 to merge. **Look again by:** 2027-01-02T18:00Z", "**Waits for #12 to merge.** Look again by: 2027-01-02T18:00Z", "It waits for the `key` field, look again by `2027-01-02T18:00Z`"])
    assert.deepEqual(times(line), at, line);
  for (const line of ["Look again by: Saturday", "Look again by: 2027-02-31T18:00Z", "```\nLook again by: 2027-01-02T18:00Z\n```", "> Look again by: 2027-01-02T18:00Z", "<!-- Look again by: 2027-01-02T18:00Z -->", "I'll look again by 2027-01-02T18:00Z", "It broke. I'll look again by 2027-01-02T18:00Z", "It misreads `Waits for #12. Look again by: 2027-01-02T18:00Z`."])
    assert.deepEqual(times(line), [], line);
});

test("a time in the same line as its wait holds until it comes or what it names finishes (ourostack/ouro-md#428)", () => {
  for (const line of ["Waits for ourostack/app#12 to merge. Look again by: 2027-01-02T12:00Z", "**Waits for #12 to merge.** Look again by: 2027-01-02T12:00Z", "Waits for #12 to merge, look again by: `2027-01-02T12:00Z`"]) {
    const wait = [said(`The fix is in #12.\n\n${line}`)];
    assert.equal(judged("A bug.", wait).act, LEAVE, line);
    const got = judged("A bug.", wait, TWELVE);
    assert.deepEqual([got.act, got.names], [LOOK, ["ourostack/app#12"]], line);
  }
});

test("a passed time in the same line as its wait, which no drain reads, hides neither news nor an old release", () => {
  const passed = "Look again by: 2026-12-31T20:00Z";
  assert.equal(judged(`It waits for the count.${AHEAD}`, [said(`It ran out again. ${passed}`, "2026-12-31T12:00:00Z")]).why, "a comment came in after its wait");
  const says = `Released by mac-7: waits for #12 to merge. ${passed}`;
  assert.equal(judged("A bug.", [], { claim: { state: "free", says } }).act, LOOK);
  assert.equal(judged("A bug.", [], { claim: { state: "free", says: says.replace("2026-12-31T20", "2027-01-02T20") } }).act, LEAVE);
});

const WAIT = `Whether it lasts needs a full day to show.${AHEAD}`;
const RESULT = "**It ran out again at 08:34, so it doesn't last yet.** Two machines stopped.";
const URL = "https://github.com/ourostack/app/issues/7#issuecomment-2";
const wait = said(WAIT, "2026-12-31T09:00:00Z");
const result = (body = RESULT, at = "2026-12-31T12:00:00Z", more = {}) => said(body, at, { html_url: URL, ...more });
const edited = (body, at, updated_at) => ({ ...ours(body, at), updated_at });

test("a comment that came in after the wait gets a look, linked and quoted, while the time is still ahead", () => {
  const got = judged("A bug.", [wait, result("**It ran out at 08:34, and @someone saw it.** Two machines stopped.\n\n| a | b |\n|---|---|")]);
  assert.deepEqual([got.act, got.news.html_url], [LOOK, URL]);
  const text = comment(got, NOW);
  assert.ok(text.includes(URL));
  assert.match(text, /\n> It ran out at 08:34, and @\u200bsomeone saw it\./);
  assert.match(text, /look before you build/);
  assert.match(text, /a date or a stop that a person gave still stands/i);
  assert.match(text, /take the label off/);
  assert.match(text, /in a comment of your own/);
  assert.equal(judged(WAIT, [result()]).act, LOOK, "the wait is in the issue itself");
  assert.deepEqual(judged(`The wait ends when #12 merges.${AHEAD}`, [result()], TWELVE).names, ["ourostack/app#12"], "what it names has finished too");
  assert.equal(judged("A bug.", [wait, result()], { labelled: "2026-12-31T11:50:00Z" }).act, LOOK, "the label has only just gone on");
});

test("only news from somebody who can write, more than two minutes after the wait, counts", () => {
  const quiet = (why, ...comments) => assert.equal(judged("A bug.", comments).act, LEAVE, why);
  quiet("nothing new", result(RESULT, "2026-12-31T08:30:00Z"), wait);
  quiet("about the wait just written", wait, result("I changed the note above.", "2026-12-31T09:02:00Z"));
  quiet("about the wait just edited", { ...wait, updated_at: "2026-12-31T11:59:00Z" }, result());
  quiet("a stranger", wait, result(RESULT, undefined, { author_association: "NONE", user: { login: "someone" } }));
  quiet("a bot", wait, result(RESULT, undefined, { user: { login: "helper[bot]", type: "Bot" } }));
  quiet("a claim", wait, result("Claimed by mac-7: building this.\n\n<!-- ouro-claim: mac-7 -->"));
  quiet("a release", wait, result("Released by mac-7: done here.\n\n<!-- ouro-claim-release: mac-7 -->"));
  quiet("gh ouro-pr's own", wait, result("For mac-7: mac-8 opened https://github.com/ourostack/app/pull/9, which names this issue too. Your claim stands."));
  quiet("gh ouro-pr's own", wait, result("For mac-7: mac-8 took this issue over from you: it had lapsed."));
  quiet("a claim taken back", wait, result("Claimed by mac-7: building this.\n\nThis claim was taken back: another session has the issue."));
  quiet("it sets a time itself", wait, result(`It ran out again.${AHEAD}`));
  quiet("its own time has come already, which brings somebody", wait, result("It ran out again.\nLook again by: 2026-12-31T13:00Z"));
  quiet("the wait's time has come, which brings somebody", said("It needs a day.\nLook again by: 2026-12-31T23:00Z"), result());
  assert.equal(judged("A bug.", [wait, result("For mac-7: it ran out again.")]).act, LOOK, "a note somebody wrote");
});

test("one look for each wait: a new wait, or a time written into this pass's own comment, starts the next", () => {
  const ask = ours(comment({ news: result() }, NOW), "2026-12-31T12:23:00Z");
  const more = result("It ran out a third time.", "2026-12-31T20:00:00Z");
  assert.equal(judged("A bug.", [wait, result(), ask, more]).act, LEAVE);
  assert.equal(judged("A bug.", [wait, result(), ours("A pull request for this merged.", "2026-12-31T12:23:00Z")]).act, LOOK, "another note from the same bot is no ask");
  const again = said(WAIT, "2026-12-31T15:00:00Z");
  assert.equal(judged("A bug.", [wait, result(), ask, again]).act, LEAVE);
  assert.equal(judged("A bug.", [wait, result(), ask, again, more]).act, LOOK);
  const own = edited(comment({}, NOW).replace(/Look again by: .*/, AHEAD.trim()), ask.created_at, "2026-12-31T15:00:00Z");
  assert.equal(judged("A bug.", [result(), own]).act, LEAVE);
  assert.equal(judged("A bug.", [result(), own, more]).act, LOOK, "the only time is in its own comment");
  for (const got of [{ news: result() }, { names: ["ourostack/app#12"] }, { asked: 0, waits: ["It waits for it."] }, { asked: 1 }, { asked: 2 }]) {
    const text = comment(got, NOW).replace(/Look again by: .*/, AHEAD.trim());
    assert.equal(judged("A bug.", [wait, result(), edited(text, ask.created_at, "2026-12-31T15:00:00Z"), more]).act, LOOK, `its own words are nobody's stop: ${text}`);
  }
  assert.equal(judged("A bug.", [edited(`${own.body}\nSam said not before the 5th.`, own.created_at, own.updated_at), more]).act, LEAVE, "with a person's date beside it");
});

test("a claim, another hold or a release that gives a time keeps news quiet; a lapsed claim doesn't", () => {
  const act = (more) => judged("A bug.", [wait, result()], more).act;
  for (const state of ["claimed", "unknown"]) assert.equal(act({ claim: { state } }), LEAVE, state);
  assert.equal(act({ claim: { state: "lapsed" } }), LOOK);
  assert.equal(act({ labels: [{ name: "waiting" }, { name: "hold" }] }), LEAVE);
  for (const says of [`Released by mac-7: it waits for the key.${AHEAD}`, "Released by mac-7: Sam said leave it until the 5th."]) assert.equal(act({ claim: { state: "free", says } }), LEAVE, says);
  assert.equal(act({ claim: { state: "free", says: "Released by mac-7: nothing was started." } }), LOOK);
});

test("a date or a stop a person gave stands, whatever news comes in", () => {
  const lines = ["A person set this date.", "Sam said the 5th.", "The owner asked for that day.", "Sam's date.", "Per Sam.", "Sam has asked for that day.", "Sam: not before the 5th.", "writer asked for that date.", "Sam chose this date.", "This date is at Sam's request.", "Sam: wait until the 5th."];
  for (const line of lines) assert.equal(judged("A bug.", [said(`${WAIT}\n${line}`), result()]).act, LEAVE, line);
  assert.equal(judged("A bug.", [said(`It needs a day.${AHEAD}, the date Sam gave`), result()]).act, LEAVE, "beside the time itself");
  const stops = ["Sam said to leave it until the 5th, whatever merges.", "The owner asked us not to start yet.", "Sam said no.", "Sam wants this on hold.", "Sam said to start on 5 January.", "Sam said Friday.", "This needs the owner's answer.", "Sam said:\n> not before the 5th",
    "Sam said January 5.", "Sam said 5 Jan.", "Sam picked Jan 5, since the demo is then.", "Sam says to leave this until Friday.", "Sam says no.", "Sam said not now.", "Sam put this on hold.", "The owner paused this.", "Sam is holding this.", "Sam asked to park this.", "Sam: please wait.", "Time set by a person.", "This date was chosen by the owner.", "Sam wants this on Monday."];
  for (const stop of stops) {
    assert.equal(judged("A bug.", [said(stop, "2026-12-31T07:00:00Z"), wait, result()]).act, LEAVE, `in another comment: ${stop}`);
    assert.equal(judged("A bug.", [wait, result(`${RESULT}\n\n${stop}`)]).act, LEAVE, `in the news: ${stop}`);
  }
});

test("everyday sentences about people are no stop", () => {
  for (const line of ["The box stayed up until morning. An owner saw it in the app and asked why.", "Something needed about many things is asked about one thing at a time.", "An owner asked about it at the time.", "Cause: not proven.", "Checked: no errors until 08:34.", "No person gave this date.", "Codex said it needs a login.", "The owner asked for it on December 27.", "The owner asked for it on the 27th.", "Result: no, it ran out before the day was over.", "The owner asked for a balance here on 27 December.", "I looked for what Sam has said about this before choosing the wording.", "Sam said it can start now.", "Please put a time back where it has to wait.", "The paused app kept running.", "The README says a locked one may need a login."])
    for (const comments of [[said(`${line}\n${WAIT}`), result()], [wait, result(`${line} ${RESULT}`)]]) assert.equal(judged("A bug.", comments).act, LOOK, line);
});

test("two results and three waits in one morning get two looks (ourostack/.github#729)", () => {
  const at = (time) => `2026-12-31T${time}:00Z`;
  const thread = [said(`The fix is live. Something needed about many things is asked about one thing at a time.\n${WAIT}`, at("04:12")), result(undefined, at("08:37"))];
  const asks = [];
  const pass = (time, label) => {
    const comments = [...thread, ...asks].filter((c) => c.created_at < at(time));
    const got = judge({ issue: issue("It runs out."), comments, labelled: at(label), claim: { state: "free" }, done: new Set(), now: at(time) });
    if (got.act === LOOK) asks.push(ours(comment(got, at(time)), at(time)));
    return got.act;
  };
  assert.equal(pass("08:23", "04:12"), LEAVE);
  assert.equal(pass("09:23", "04:12"), LOOK);
  assert.equal(pass("10:23", "04:12"), LEAVE);
  thread.push(said(WAIT, at("10:53")), result("Another counter ran out.", at("11:02")), said(WAIT, at("11:49")));
  assert.equal(pass("11:01", "10:54"), LEAVE);
  assert.equal(pass("11:23", "10:54"), LOOK);
  assert.equal(pass("12:23", "10:54"), LEAVE);
});

test("a note opened inside a code block hides nothing after it", () => {
  assert.deepEqual(times("```\n<!-- x\n```\nLook again by: 2027-01-02T18:00Z"), ["2027-01-02T18:00Z"]);
});

test("the words a wait is read from leave out quotes and code", () => {
  assert.deepEqual(waitsIn("> Waiting for #1\n\n```\nWaiting for #2\n```\nIt waits for #3."), ["It waits for #3."]);
});

const world = ({ items = [issue("A bug.")], failing, comments = [], claim = { state: "free" }, labels = ["2026-12-31T08:12:00Z"], twelve, later } = {}) => {
  const writes = [];
  const read = async (path, { method = "GET" } = {}) => {
    assert.equal(method, "GET");
    if (path.startsWith("/orgs/")) return [...(failing ? [{ full_name: "ourostack/gone" }] : []), { full_name: REPO }, { full_name: "ourostack/old", archived: true }];
    if (path.startsWith("/repos/ourostack/gone/")) throw new Error(failing);
    if (path.startsWith("/repos/ourostack/old/")) throw new Error("archived");
    if (/\/issues\?/.test(path)) return items;
    if (/\/comments\?/.test(path)) return comments;
    if (/\/events\?/.test(path)) return labels.map((at) => ({ event: "labeled", label: { name: "waiting" }, created_at: at }));
    if (twelve && /\/issues\/12$/.test(path)) return twelve;
    const item = later ?? items.find(({ number }) => path.endsWith(`/issues/${number}`));
    if (item) return item;
    throw new Error(`404 ${path}`);
  };
  return { writes, go: (more) => sweep({ now: NOW, read, write: async (path, body) => void writes.push([path, body]), claimOf: async () => claim, log: () => {}, ...more }) };
};

test("the pass writes one comment and never touches the label; with writes off it only says so", async () => {
  const it = world();
  assert.equal((await it.go({ dry: true }))[0].act, LOOK);
  assert.deepEqual(it.writes, []);
  await it.go();
  assert.deepEqual(it.writes.map(([path]) => path), [`/repos/${REPO}/issues/7/comments`]);
});

test("a repository that can't be read stops nothing else", async () => {
  await assert.rejects(sweep({ now: NOW, read: async () => ({}), log: () => {} }), /transient/, "an answer cut off is GitHub's fault, which only warns");
  const it = world({ failing: "403 API rate limit exceeded" });
  const rows = await it.go();
  assert.deepEqual(rows.map(({ issue: where, failed }) => [where, Boolean(failed)]), [["ourostack/gone", true], [`${REPO}#7`, false]]);
  assert.equal(it.writes.length, 1);
});

test("it writes nothing when the issue changed while it was being read", async () => {
  for (const later of [issue("A bug.", { updated_at: "2027-01-01T00:59:00Z" }), issue("A bug.", { state: "closed" })]) {
    const it = world({ later });
    await it.go();
    assert.deepEqual(it.writes, []);
  }
});

test("only a merge ends a wait for a pull request, and only finished work a wait for an issue", async () => {
  const act = async (twelve) => (await world({ items: [issue(`Ends when #12 merges.${AHEAD}`)], twelve }).go())[0].act;
  assert.equal(await act({ state: "closed", pull_request: { merged_at: NOW } }), LOOK);
  assert.equal(await act({ state: "closed", pull_request: { merged_at: null } }), LEAVE);
  assert.equal(await act({ state: "closed", state_reason: "completed" }), LOOK);
  for (const state_reason of ["not_planned", "duplicate"]) assert.equal(await act({ state: "closed", state_reason }), LEAVE, state_reason);
  assert.equal(await act({ state: "open" }), LEAVE);
  assert.equal(await act(undefined), LEAVE, "it couldn't be read");
});

test("it goes by when the label last went on", async () => {
  assert.equal((await world({ labels: ["2026-12-31T08:12:00Z", "2027-01-01T00:30:00Z"] }).go())[0].act, LEAVE);
});

test("news is asked about once, also when the label went on again after an earlier ask", async () => {
  const ask = ours(comment({}, "2026-12-31T10:00:00Z"), "2026-12-31T10:00:00Z");
  const act = async (labels, items = [issue(WAIT)], comments = [ask, result()]) => {
    const it = world({ items, comments, labels });
    const [{ act }] = await it.go();
    assert.equal(it.writes.length, act === LOOK ? 1 : 0);
    return act;
  };
  assert.equal(await act(["2026-12-31T08:12:00Z", "2026-12-31T11:00:00Z"]), LOOK, "the ask was during the wait before");
  assert.equal(await act(["2026-12-31T08:12:00Z"]), LEAVE, "it was during this one");
  assert.equal(await act(["2026-12-31T13:00:00Z"]), LEAVE, "the wait came after the news");
  const since = judge({ issue: issue(WAIT), comments: [result(), ours(ask.body, "2026-12-31T13:00:00Z")], labelled: "2026-12-30T08:00:00Z", guessed: true, claim: { state: "free" }, done: new Set(), now: NOW });
  assert.equal(since.act, LEAVE, "nothing came in after the last ask, so the label's date needn't be read");
});

test("a pull request is none of its business, and one run asks only so often", async () => {
  assert.deepEqual(await world({ items: [issue("A bug.", { pull_request: {} })] }).go(), []);
  const many = world({ items: Array.from({ length: 30 }, (_, n) => issue("A bug.", { number: n + 1 })) });
  await many.go();
  assert.equal(many.writes.length, 20);
});

test("who has an issue is read from gh ouro-pr", async () => {
  const says = (stdout, stderr = "") => claimFrom(REPO, 7, async () => ({ stdout, stderr }));
  const free = await says("free released-by mac-7 at x comment y\n", "ouro-pr: the last release says:\nReleased by mac-7: it waits for the key\n");
  assert.deepEqual([free.state, free.says], ["free", "Released by mac-7: it waits for the key\n"]);
  assert.equal((await says("claimed mac-7 since x\n")).state, "claimed");
  assert.equal((await says("free released-by mac-7\n", "ouro-pr: couldn't read what the last release says.\n")).state, "unknown");
  const failed = await claimFrom(REPO, 7, async () => { throw Object.assign(new Error("x"), { stderr: "HTTP 403" }); });
  assert.deepEqual([failed.state, failed.error], ["unknown", "HTTP 403"]);
});
