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
  for (const got of [{ names: ["ourostack/app#12"] }, { waits: [] }, {}]) {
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
  for (const line of ["Look again by: 2027-01-02T18:00Z", "Look again by: 2027-01-02 18:00Z", "Look again by: 2027-01-02 18:00 UTC. If it's open then, ask why.", "- **Look again by:** 2027-01-02T18:00Z", "Look again by: `2027-01-02T18:00Z`", "Look again by: 2027-01-02T18:00:00Z"])
    assert.deepEqual(times(line), at, line);
  for (const line of ["Look again by: Saturday", "Look again by: 2027-02-31T18:00Z", "```\nLook again by: 2027-01-02T18:00Z\n```", "> Look again by: 2027-01-02T18:00Z", "<!-- Look again by: 2027-01-02T18:00Z -->", "I'll look again by 2027-01-02T18:00Z"])
    assert.deepEqual(times(line), [], line);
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
