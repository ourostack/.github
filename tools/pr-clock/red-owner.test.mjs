import { readFileSync } from "node:fs";
import assert from "node:assert/strict";
import { test } from "node:test";
import { STRICT_FROM, aboutRedMain, claimOn, findOwners, inOrder, keptClaims, waitOn, whoHas } from "./red-owner.mjs";

const NOW = "2026-12-27T04:00:00Z";
const said = (body, createdAt = "2026-12-26T03:18:04Z", edits = []) => ({ body, createdAt, authorAssociation: "MEMBER", author: { login: "alice" }, userContentEdits: { nodes: edits.map((diff) => ({ diff })) } });
// As GitHub does, an answer about edits says how many there are.
const counted = (c) => (c.userContentEdits ? { ...c, userContentEdits: { totalCount: c.userContentEdits.nodes.length, ...c.userContentEdits } } : c);
const issue = (comments = [], over = {}) => ({ number: 26, title: "main is red: the deploy needs a secret", url: "https://github.com/ourostack/x/issues/26", labels: { nodes: [] }, ...said("What fails"), comments: { nodes: comments.map(counted) }, ...over });
const claim = (session, at) => said(`Claimed by ${session}: building this now.\n\n<!-- ouro-claim: ${session} -->`, at);
const wait = (until) => `**This one is mine.** From Slugger, an agent.\n\nUntil then, no merge goes live.\n\nLook again by: ${until}\nWhat it waits for: a token for this Worker only. Making one needs a dashboard.\nWho looks: Slugger. It ends when a deploy on main is green.\n\nMore words.`;
const LINK = "[#26](https://github.com/ourostack/x/issues/26)";

test("a live claim names the agent by its marker, never by the account", () => {
  assert.equal(whoHas([issue([claim("drain-1", "2026-12-27T03:00:00Z")])], NOW), `\`drain-1\` has it: ${LINK}`);
});

test("a claim lapses two hours after its last push", () => {
  const old = issue([claim("drain-1", "2026-12-27T01:00:00Z")]);
  assert.equal(whoHas([old], NOW), `**Nobody has it**. \`drain-1\` stopped: ${LINK}`);
  assert.equal(whoHas([old], NOW, () => [{ at: Date.parse("2026-12-27T02:30:00Z") }, { at: Date.parse("2026-12-27T03:30:00Z") }]), `\`drain-1\` has it: ${LINK}`);
  const at = (time) => ({ at: Date.parse(`2026-12-27T${time}:00Z`) }), line = (pushes) => whoHas([old], NOW, () => pushes);
  assert.match(line([at("03:30")]), /stopped/, "a push after it ran out doesn't bring it back");
  assert.match(line([at("03:00"), at("03:30")]), /^`[\w-]+` has it/);
  assert.match(line([at("03:01"), at("03:30")]), /stopped/);
  assert.match(line([{ ...at("01:50"), more: true }]), /stopped/, "a full page whose oldest entry is over two hours old leaves nothing open");
  assert.doesNotMatch(line([at("03:30"), { ...at("03:10"), more: true }]), /stopped/, "older pushes that weren't listed may fill the gap");
  const dead = issue([claim("drain-1", "2026-12-25T01:00:00Z")]);
  assert.match(whoHas([dead], NOW, () => [at("01:30"), { ...at("01:10"), more: true }]), /stopped/, "but not when the newest is too old anyway");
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

test("whoever has one fault doesn't have the others: the issue nobody has comes first, whatever the order", () => {
  const TWO = "[#27](https://github.com/ourostack/x/issues/27)";
  const other = (...comments) => issue(comments, { number: 27, url: "https://github.com/ourostack/x/issues/27" });
  const [live, old] = ["2026-12-27T03:00:00Z", "2026-12-27T01:00:00Z"];
  const taken = other(claim("a", live));
  for (const both of [[taken, issue()], [issue(), taken]]) assert.equal(whoHas(both, NOW), `**Nobody has it**: ${LINK}. Another fault: \`a\` has it: ${TWO}`);
  assert.equal(whoHas([taken, issue([claim("b", old)])], NOW), `**Nobody has it**. \`b\` stopped: ${LINK}. Another fault: \`a\` has it: ${TWO}`);
  assert.match(whoHas([other(said(wait("2026-12-30T19:00Z"))), issue()], NOW), /^\*\*Nobody has it\*\*: \[#26\].*Another fault: Waiting until 2026-12-30/u);
  assert.equal(whoHas([issue([claim("a", old)]), taken], NOW), `\`a\` has it: ${TWO}`, "its last holder is still on this main");
  assert.equal(whoHas([taken, issue([claim("b", live)])], NOW), `\`a\` has it: ${TWO}`);
});

test("only somebody who can write to the repository can claim or hold it", () => {
  assert.equal(whoHas([issue([{ ...claim("stranger", "2026-12-27T03:00:00Z"), authorAssociation: "NONE" }])], NOW), `**Nobody has it**: ${LINK}`);
});

// Commits in a claims ref, newest first as GitHub gives them, from [sha, message, date] oldest first.
const commits = (...list) => list.map(([sha, message, date]) => ({ sha: sha.repeat(40), commit: { message, committer: { date }, author: { name: "Alice" } }, author: { login: "alice" } })).reverse();
const noRef = async (path) => { throw new Error(`GET ${path}: 404 "Not Found"`); };
// Answers the pages of a ref that holds these commits, and anything else with `other`.
const inRef = (list, other = noRef) => async (path) => {
  const page = /^\/repos\/ourostack\/(?:x|example)\/commits\?sha=refs\/ouro-claims\/26&per_page=100&page=(\d+)$/.exec(path)?.[1];
  if (page && !list.length) throw new Error(`GET ${path}: 404 Not Found`);
  if (page) return list.slice((page - 1) * 100, page * 100);
  if (/\/collaborators\/(?:alice|mallory|arimendelow)\/permission$/.test(path)) return { permission: path.includes("/mallory/") ? "read" : "write" };
  if (path.includes("/pulls?state=closed") && !other.closed) return [];
  if (path.includes("/timeline?") && !other.timeline) return [];
  const got = await other(path);
  // With the fields GitHub always gives.
  if (path.includes("/activity?")) return got.map((push) => ({ activity_type: "push", ...push }));
  return /\/pulls\/\d+$/.test(path) ? { closed_at: null, ...got } : got;
};

test("claims kept as commits count beside the comments, in the order they were made (#963)", () => {
  const first = ["a", claim("a").body, "2026-12-27T01:00:00Z"];
  const standing = (kept, comments = []) => claimOn(inOrder([...comments, ...keptClaims(kept)]))?.session;
  assert.equal(standing([]), undefined);
  assert.equal(standing(commits(first)), "a");
  assert.equal(standing(commits(first), [claim("b", "2026-12-27T01:10:00Z")]), "a");
  assert.equal(standing(commits(first), [claim("b", "2026-12-27T00:50:00Z")]), "b");
  assert.equal(standing(commits(first, ["b", "Released by a.\n\n<!-- ouro-claim-release: a -->", "2026-12-27T01:10:00Z"])), undefined);
  assert.equal(standing(commits(first, ["b", `ouro-claim withdraws ${"a".repeat(40)}`, "2026-12-27T01:10:00Z"])), undefined);
  assert.equal(standing(commits(["c", "Quoted:\nouro-claim withdraws x", "2026-12-27T00:10:00Z"], first)), "a");
});

test("new text for a claim keeps the claim's own time, and the text before it is an edit", () => {
  const text = `${claim("a").body}\n\nLook again by: 2026-12-28T04:00Z`;
  const [kept] = keptClaims(commits(["a", claim("a").body, "2026-12-27T01:00:00Z"], ["b", `ouro-claim says ${"a".repeat(40)}\n${text}`, "2026-12-27T03:00:00Z"]));
  assert.equal(kept.body, text);
  assert.equal(kept.createdAt, "2026-12-27T01:00:00Z");
  assert.equal(kept.updatedAt, "2026-12-27T03:00:00Z");
  assert.deepEqual(kept.userContentEdits.nodes, [{ diff: claim("a").body }]);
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
  const rest = inRef([], async (path) => { asked.push(path); return [{ timestamp: "2026-12-27T03:30:00Z" }, { timestamp: "2026-12-27T02:30:00Z" }]; });
  await findOwners([m], [{ repository: { nameWithOwner: "ourostack/x" }, headRepository: { nameWithOwner: "ourostack/x" }, headRefName: "fix/a", body: "Fixes #26" }, { repository: { nameWithOwner: "ourostack/x" }, headRepository: { nameWithOwner: "ourostack/x" }, headRefName: "b", body: "Fixes #267" }], NOW, answers, rest);
  assert.equal(m.who, `\`drain-1\` has it: ${LINK}`);
  assert.deepEqual(asked, ["/repos/ourostack/x/activity?ref=refs%2Fheads%2Ffix%2Fa&per_page=100"]);
});

test("a wait keeps a claim only while it names one thing that can happen, and moves only with something new", async () => {
  const at = (hour) => new Date(Date.parse("2027-01-04T00:00:00Z") + hour * 3600e3).toISOString().replace(".000", "");
  const sha = "a".repeat(40);
  const waits = (first, until, more = "") => `\n\n${first}\nLook again by: ${at(until).slice(0, 16)}Z${more}`;
  const who = async (texts, things = {}, now = at(20)) => {
    const first = claim("drain-1").body;
    const list = [[sha, first, at(0)], ...texts.map(([hour, text], i) => [String(i + 1).repeat(40), `ouro-claim says ${sha}\n${first}${text}`, at(hour)])];
    const rest = async (path) => {
      if (path.includes("refs/ouro-claims")) return path.endsWith("page=1") ? list.toReversed().map(([id, message, date]) => ({ sha: id, commit: { message, committer: { date } }, author: { login: "arimendelow" } })) : [];
      if (path.includes("/pulls?state=closed") || path.includes("/timeline?")) return [];
      const key = path.replace("/repos/ourostack/x/", "");
      if (!(key in things)) throw new Error("not read");
      return things[key];
    };
    const m = main(), read = async (query) => (query.includes("issue(number:26)") ? { repository: { issue: issue([]) } } : answers(query));
    await findOwners([m], [], now, read, rest, () => {});
    return m.who;
  };
  for (const real of ["a release: the first one with #12 in it", "a person: the owner, see the question", "a date: the week ends then", "something outside GitHub: access to the host"]) {
    const line = `Waiting for ${real}`;
    assert.match(await who([[1, waits(line, 24)]]), /has it, waiting until/, real);
    assert.match(await who([[1, waits(line, 24)]], {}, at(24)), /^`[\w-]+` has it/, `${real}, to the minute`);
    assert.match(await who([[1, waits(line, 24)]], {}, at(24 + 1 / 60)), /stopped/, `${real}, over`);
    assert.match(await who([[1, waits(line, 10)], [9, waits(line, 24)]]), /stopped/, `${real}, moved with nothing new`);
    assert.match(await who([[1, waits(line, 10)], [9, waits(line, 24, "\nChecked: it still isn't there.")]]), /has it, waiting until/, `${real}, moved with what was checked`);
    assert.match(await who([[1, waits(line, 5, "\nChecked: no.")], [4, waits(line, 24, "\nChecked: no.")]]), /stopped/, `${real}, the same words again`);
  }
  const date = "Waiting for a date: x";
  assert.match(await who([[1, waits("Waiting on a date: x", 24)]]), /has it, waiting until/, "on, not for");
  assert.match(await who([[1, waits("Waiting on #12", 24)]], { "issues/12": { state: "open" } }), /has it, waiting until/);
  assert.match(await who([[1, waits("Waiting on the author.", 24)]]), /stopped/);
  assert.match(await who([[1, waits(date, 24)], [2, waits(date, 5)], [3, waits(date, 24)]]), /stopped/, "made earlier, then later with nothing new");
  assert.match(await who([[1, waits("Waiting for #26", 5)], [2, waits(date, 24)]]), /has it, waiting until/, "a wait that never counted");
  for (const [line, key, open, over] of [
    ["Waiting for #12", "issues/12", { state: "open" }, { state: "closed", closed_at: at(10) }],
    ["Waiting for https://github.com/ourostack/x/pull/12 to merge", "issues/12", { state: "open" }, { state: "closed", closed_at: at(10) }],
    ["Waiting for https://github.com/ourostack/x/actions/runs/77", "actions/runs/77", { status: "in_progress" }, { status: "completed", updated_at: at(10) }],
  ]) {
    assert.match(await who([[1, waits(line, 24)]], { [key]: open }), /has it, waiting until/, line);
    assert.match(await who([[1, waits(line, 24)]], { [key]: over }), /stopped/, `${line}, ended`);
    assert.equal(await who([[1, waits(line, 24)]]), "could not read its issues", `${line}, unread`);
  }
  for (const line of ["Blocked by #12", "Blocked: #12", "Waiting for PR #12", "Waiting for issue #12", "- Waiting for #12", "Waiting for #12's merge", "Waiting for https://github.com/ourostack/x/pull/12/files", "Waiting for https://github.com/ourostack/x/pull/12/changes", "Waiting for [ourostack/x#12](https://github.com/ourostack/x/pull/12/checks)", "Blocked: see below.\nWaiting for #12"]) {
    assert.match(await who([[1, waits(line, 24)]], { "issues/12": { state: "open" } }), /has it, waiting until/, line);
  }
  const closed = (hour) => ({ "issues/12": { state: "closed", closed_at: at(hour) }, "issues/13": { state: "open" } });
  assert.match(await who([[1, waits("Waiting for #12", 24)]], closed(18.1)), /^`[\w-]+` has it/, "ended less than two hours ago");
  assert.match(await who([[1, waits("Waiting for #12", 24)]], closed(17.9)), /stopped/);
  assert.match(await who([[1, waits("Waiting for #12", 4)], [2, waits("Waiting for #13", 24)]], closed(3)), /stopped/, "a later wait for something else needs a new Checked line");
  assert.match(await who([[1, waits("Waiting for #12", 4)], [2, `${waits("Waiting for #13", 24)}\nChecked: #12 is in, and #13 is open.`]], closed(3)), /has it, waiting until/, "and counts with one");
  assert.match(await who([[1, waits("Waiting for #13", 24)], [2, waits("Waiting for a date: x", 4)]], closed(3)), /stopped/, "one claim has one wait");
  for (const line of ["Waiting for the author.", "Blocked: the queue.", "Waiting for a release", "Waiting for #26", "Waiting for https://github.com/ourostack/x/issues/12#issuecomment-5"]) {
    assert.match(await who([[1, waits(line, 24)]], { "issues/12": { state: "open" } }), /stopped/, line);
  }
});

test("a pull request that has closed since may have kept the claim", async () => {
  const push = (time) => ({ timestamp: `2026-12-27T${time}:00Z`, activity_type: "push", actor: { login: "alice" } });
  const who = async (body, { closed = "03:10", gone = ["02:30"], open = ["03:30"] } = {}) => {
    const m = main(), at = `2026-12-27T${closed}:00Z`;
    const held = async (query) => (query.includes("issue(number:26)") ? { repository: { issue: issue([claim("drain-1", "2026-12-27T01:00:00Z")]) } } : answers(query));
    const rest = async (path) => (path.includes("state=closed") ? [{ body, closed_at: at, updated_at: at, head: { ref: "fix/a", repo: { full_name: "ourostack/x" } } }] : (path.includes("fix%2Fa") ? gone : open).map(push));
    await findOwners([m], [{ repository: { nameWithOwner: "ourostack/x" }, headRepository: { nameWithOwner: "ourostack/x" }, headRefName: "fix/b", body: "Part of #26" }], NOW, held, inRef([], Object.assign(rest, { closed: true })), () => {});
    return m.who;
  };
  assert.match(await who("Part of #26"), /^`[\w-]+` has it/, "until a later push");
  assert.match(await who("Part of #26", { open: [] }), /^`[\w-]+` has it/, "or by itself");
  assert.match(await who("Part of #26", { closed: "02:20", gone: ["03:30"], open: [] }), /stopped/, "what came after it closed isn't its own");
  assert.match(await who("Part of #27"), /stopped/);
  assert.match(await who("Part of #26", { closed: "00:30" }), /stopped/, "one that closed before the claim is somebody else's");
});

test("a branch linked in a claim or a comment still counts once the link is replaced or edited away", async () => {
  const link = (ref) => `https://github.com/ourostack/x/tree/${ref}`, at = (time) => `2026-12-27T${time}:00Z`;
  const edited = (before, after) => ({ ...said(after, at("01:00")), updatedAt: at("02:45"), userContentEdits: { totalCount: 2, nodes: [{ diff: after, editedAt: at("02:45") }, { diff: before, editedAt: at("01:00") }] } });
  const mark = claim("drain-1").body;
  const who = async (comments, { kept = [], edits } = {}) => {
    const m = main(), list = edits ? comments.map((c) => ({ ...c, userContentEdits: edits })) : comments;
    const held = async (query) => (query.includes("issue(number:26)") ? { repository: { issue: issue(list) } } : answers(query));
    await findOwners([m], [], NOW, held, inRef(commits(...kept), async (path) => (path.includes("lane%2Fold") ? [{ timestamp: at("02:30"), activity_type: "push", actor: { login: "alice" } }] : [])), () => {});
    return m.who;
  };
  assert.match(await who([edited(`${mark}\n\n${link("lane/old")}`, `${mark}\n\n${link("lane/new")}`)]), /^`drain-1` has it/, "replaced in the claim");
  assert.match(await who([edited(`${mark}\n\n${link("lane/old")}`, mark)]), /^`drain-1` has it/, "taken out of the claim");
  assert.match(await who([said(mark, at("01:00")), edited(`Its branch: ${link("lane/old")}`, "Halfway.")]), /^`drain-1` has it/, "taken out of a comment");
  const sha = "a".repeat(40);
  assert.match(await who([], { kept: [[sha, `${mark}\n\n${link("lane/old")}`, at("01:00")], ["b".repeat(40), `ouro-claim says ${sha}\n${mark}\n\n${link("lane/new")}`, at("02:45")]] }), /^`drain-1` has it/, "replaced in git");
  assert.match(await who([edited(`${mark}\n\n${link("lane/else")}`, mark)]), /stopped/);
  assert.equal(await who([edited(mark, mark)], { edits: { totalCount: 0, nodes: [] } }), "could not read its issues", "nobody can tell what the earlier text linked");
});

test("a claim older than the last hundred comments still counts", async () => {
  const at = (minute) => new Date(Date.parse("2026-12-27T03:00:00Z") + minute * 1000).toISOString();
  const all = [claim("drain-1", "2026-12-27T02:30:00Z"), ...Array.from({ length: 150 }, (_, i) => said("More.", at(i)))];
  const who = async (pages) => {
    const m = main();
    const held = async (query) => {
      if (!query.includes("issue(number:26)")) return answers(query);
      const end = Number(/before:"(\d+)"/.exec(query)?.[1] ?? all.length), start = Math.max(0, end - 100);
      return { repository: { issue: { ...issue(), comments: { totalCount: all.length, pageInfo: { hasPreviousPage: pages && start > 0, startCursor: String(start) }, nodes: all.slice(start, end) } } } };
    };
    await findOwners([m], [], NOW, held, inRef([]), () => {});
    return m.who;
  };
  assert.match(await who(true), /^`drain-1` has it/);
  assert.equal(await who(false), "could not read its issues", "fewer came than there are");
});

test("a pull request the claim named counts though its description doesn't name the issue", async () => {
  const at = (time) => `2026-12-27T${time}:00Z`;
  const who = async (line, { pull = { closed_at: null }, pushed = "02:30", fails, also } = {}) => {
    const m = main(), asked = [];
    const held = async (query) => (query.includes("issue(number:26)") ? { repository: { issue: issue([said(`${claim("drain-1").body}\n\n${line}`, at("01:00")), ...[also ?? []].flat()]) } } : answers(query));
    await findOwners([m], [], NOW, held, inRef([], async (path) => {
      if (path.includes("/activity")) return [{ timestamp: at(pushed), activity_type: "push", actor: { login: "alice" } }];
      asked.push(path);
      if (fails) throw new Error(`GET ${path}: ${fails}`);
      return { head: { ref: "fix/a", repo: { full_name: "ourostack/x" } }, ...pull };
    }), () => {});
    return m.who;
  };
  const named = "Pull request: https://github.com/ourostack/x/pull/12";
  assert.match(await who(named), /^`drain-1` has it/);
  assert.match(await who("PR: #12 for #26"), /^`drain-1` has it/);
  assert.match(await who(named, { pull: { closed_at: at("02:40") } }), /^`drain-1` has it/, "closed since");
  assert.match(await who(named, { pull: { closed_at: at("02:20") } }), /stopped/, "pushed to only after it closed");
  assert.match(await who(named, { pull: { closed_at: at("00:30") }, pushed: "00:20" }), /stopped/, "closed before the claim");
  assert.match(await who(named, { pull: { head: { ref: "fix/a", repo: { full_name: "visitor/x" } } } }), /stopped/, "a fork's");
  assert.match(await who("See https://github.com/ourostack/x/pull/12"), /stopped/, "only mentioned");
  assert.match(await who("", { also: said("PR #12 fails too", at("01:30")) }), /stopped/, "named by another comment");
  assert.match(await who("Pull request: https://github.com/ourostack/y/pull/12"), /stopped/, "another repository's");
  assert.match(await who(named, { fails: "404 no" }), /stopped/, "an issue's number");
  assert.equal(await who(named, { fails: "502 no" }), "could not read its issues");
  assert.equal(await who(named.replace("/12", "/404"), { fails: "502 no" }), "could not read its issues", "whatever its number");
});

test("a pull request whose description stopped naming the issue counts until then", async () => {
  const at = (time) => `2026-12-27T${time}:00Z`;
  const who = async (was, stopped, { repo = "ourostack/x", texts = true, updated = "03:00", edits = (all) => all } = {}) => {
    const m = main();
    const held = async (query) => {
      if (query.includes("textEdits")) return texts ? { nodes: [null, ...(texts === "none" ? [] : [{ id: "PR_9", body: "Else", closedAt: null, headRefName: "fix/a", headRepository: { nameWithOwner: repo }, textEdits: edits({ totalCount: 2, nodes: [{ editedAt: at(stopped), diff: "Else" }, { editedAt: at("01:00"), diff: was }] }) }])] } : null;
      return query.includes("issue(number:26)") ? { repository: { issue: issue([claim("drain-1", at("01:00"))]) } } : answers(query);
    };
    const rest = async (path) => (path.includes("/timeline?") ? [{ event: "labeled" }, { event: "cross-referenced", source: { issue: { node_id: "PR_9", pull_request: {}, updated_at: at(updated), repository: { full_name: "ourostack/x" } } } }]
      : [{ timestamp: at("02:30"), activity_type: "push", actor: { login: "alice" } }]);
    await findOwners([m], [], NOW, held, inRef([], Object.assign(rest, { timeline: true })), () => {});
    return m.who;
  };
  assert.match(await who("Part of #26", "02:40"), /^`drain-1` has it/);
  assert.match(await who("Part of #26", "02:20"), /stopped/, "pushed to only after it stopped");
  assert.match(await who("Part of #27", "02:40"), /stopped/, "never named it");
  assert.match(await who("Part of #26", "02:40", { repo: "visitor/x" }), /stopped/, "a fork's");
  assert.match(await who("Part of #26", "02:40", { updated: "00:30" }), /stopped/, "not touched since the claim");
  assert.equal(await who("Part of #26", "02:40", { texts: false }), "could not read its issues");
  assert.equal(await who("Part of #26", "02:40", { texts: "none" }), "could not read its issues", "it may have named it until it last changed");
  assert.match(await who("Part of #26", "02:40", { texts: "none", updated: "01:50" }), /stopped/, "which was over two hours ago");
  for (const [what, edits] of [["without the edits", () => undefined], ["without the words of one", (all) => ({ ...all, nodes: [all.nodes[0], { ...all.nodes[1], diff: null }] })], ["with only some of them", (all) => ({ ...all, totalCount: 130 })]]) {
    assert.equal(await who("Part of #27", "02:40", { edits }), "could not read its issues", what);
  }
});

test("both readers here start the rule at the same time", () => {
  const [, seconds] = /^waits_strict_from=(\d+) /m.exec(readFileSync(new URL("../ouro-pr/ouro-pr.sh", import.meta.url), "utf8"));
  assert.equal(Number(seconds) * 1000, STRICT_FROM);
});

test("a wait from before the rule keeps its time when something else in the text changes", () => {
  const text = (until, more = "") => `Claimed by a: building this now.\n\nWaiting for the author.\nLook again by: ${until}${more}\n\n<!-- ouro-claim: a -->`;
  const first = text("2027-01-04T12:00Z");
  const line = (now, edit) => whoHas([issue([{ ...said(edit, "2027-01-03T09:00:00Z"), updatedAt: "2027-01-03T19:00:00Z", userContentEdits: { totalCount: 2, nodes: [{ diff: edit, editedAt: "2027-01-03T19:00:00Z" }, { diff: first, editedAt: "2027-01-03T09:00:00Z" }] } }])], now);
  assert.match(line("2027-01-04T13:59:00Z", text("2027-01-04T12:00Z", "\n\nCI is green.")), /^`a` has it/);
  assert.match(line("2027-01-04T14:01:00Z", text("2027-01-04T12:00Z", "\n\nCI is green.")), /stopped/);
  assert.match(line("2027-01-04T12:30:00Z", text("2027-01-05T12:00Z")), /^`a` has it/, "a new time leaves the old one its two hours");
  assert.match(line("2027-01-04T14:01:00Z", text("2027-01-05T12:00Z")), /stopped/);
  assert.match(line("2027-01-04T12:30:00Z", first.replace("the author", "the owner")), /^`a` has it/, "so does a new reason");
  const unread = { ...said(text("2027-01-04T12:00Z", "\n\nCI is green."), "2027-01-03T09:00:00Z"), updatedAt: "2027-01-03T19:00:00Z", userContentEdits: { totalCount: 0, nodes: [] } };
  assert.equal(whoHas([issue([unread])], "2027-01-04T13:59:00Z"), "could not read its issues", "its earlier text may have had the same wait");
  assert.match(whoHas([issue([unread])], "2027-01-04T14:01:00Z"), /stopped/);
  const added = said(text("2027-01-04T12:00Z", "\n\nCI is green."), "2027-01-03T19:00:00Z");
  assert.match(whoHas([issue([said(first, "2027-01-03T09:00:00Z"), said("Claimed by a: building this now.\n\n<!-- ouro-claim: a -->", "2027-01-03T17:30:00Z"), added])], "2027-01-04T13:59:00Z"), /^`a` has it/, "also in a newer claim of its holder's");
  const shorter = said("Claimed by a: building this now.\n\nWaiting for a date: x\nLook again by: 2027-01-04T05:00Z\n\n<!-- ouro-claim: a -->", "2027-01-03T19:00:00Z");
  assert.match(whoHas([issue([said(first, "2027-01-03T09:00:00Z"), shorter])], "2027-01-04T13:59:00Z"), /^`a` has it/, "a shorter new wait doesn't cut it short");
  const gone = said("Released by a: done here.\n\n<!-- ouro-claim-release: a -->", "2027-01-03T20:00:00Z"), other = said("Claimed by b: building this now.\n\n<!-- ouro-claim: b -->", "2027-01-03T20:00:00Z");
  assert.doesNotMatch(whoHas([issue([said(first, "2027-01-03T09:00:00Z"), shorter, gone])], "2027-01-03T21:00:00Z"), /`a` has it/, "a release ends it");
  assert.match(whoHas([issue([said(first, "2027-01-03T09:00:00Z"), shorter, gone, { ...other, createdAt: "2027-01-03T20:30:00Z", updatedAt: "2027-01-03T20:30:00Z" }])], "2027-01-03T21:00:00Z"), /^`b` has it/, "and the next holder has it");
  for (const time of ["2027-01-04 12:00Z", "2027-01-04 12:00 UTC"]) assert.match(whoHas([issue([said(text(time), "2027-01-03T09:00:00Z")])], "2027-01-04T13:59:00Z"), /^`a` has it/, time);
});

test("a wait written after a claim ran out doesn't bring it back", () => {
  const body = claim("drain-1").body, late = "2027-01-27T04:00:00Z", checked = "\nChecked: not yet.";
  const waits = (until, more = "", month = "2027-01") => `${body}\nWaiting for a date: x\nLook again by: ${month}-${until}Z${more}`;
  // The newest edit is the comment's body, and GitHub lists the first text too.
  const edited = (texts, month = "2027-01") => {
    const at = (time) => `${month}-${time}:00Z`;
    return { ...said(texts.at(-1)[1], at(texts[0][0])), updatedAt: at(texts.at(-1)[0]), userContentEdits: { nodes: texts.map(([time, diff]) => ({ diff, editedAt: at(time) })).reverse() } };
  };
  const line = (...texts) => whoHas([issue([edited(texts)])], late), has = /^`drain-1` has it/;
  assert.match(line(["26T10:00", body], ["26T11:00", waits("26T13:00")], ["26T18:00", waits("27T08:00")]), /stopped/);
  assert.match(line(["26T10:00", body], ["26T11:00", waits("26T13:00")], ["26T18:00", waits("27T08:00", checked)]), /stopped/, "whatever is new beside the new time");
  assert.match(line(["26T10:00", body], ["26T11:00", waits("26T19:00")], ["26T18:00", waits("27T08:00", checked)]), has, "moved while the one before still kept it");
  assert.match(line(["26T10:00", body], ["26T18:00", waits("27T08:00")]), /stopped/);
  const quiet = { ...edited([["26T10:00", body], ["26T18:00", `${body}\nOn it.`]]), userContentEdits: { nodes: [] } };
  assert.match(whoHas([issue([quiet])], late), /stopped/, "missing texts matter no longer than the last edit");
  const hidden = { ...edited([["26T10:00", body], ["26T18:00", waits("27T08:00")]]), userContentEdits: { nodes: [] } };
  assert.equal(whoHas([issue([hidden])], late), "could not read its issues", "without its earlier texts nobody can tell");
  assert.match(whoHas([issue([{ ...hidden, body }])], late), /stopped/, "but one that waits for nothing now has lapsed all the same");
  // A later Checked doesn't make an earlier moved time count, which would lift the claim up by itself.
  const first = edited([["26T08:00", body], ["26T09:00", waits("26T11:00")], ["26T09:54", waits("26T14:54")]]);
  const renewed = edited([["26T10:00", body], ["26T14:00", waits("26T18:00", checked)]]);
  assert.match(whoHas([issue([first, renewed])], "2027-01-26T15:00:00Z"), /stopped/);
  // Before the rule, a wait counted even when the claim had run out by then.
  const old = issue([edited([["26T10:00", body], ["26T18:00", waits("27T08:00", "", "2026-12")]], "2026-12")]);
  assert.match(whoHas([old], "2026-12-27T09:59:00Z"), has);
  assert.match(whoHas([old], "2026-12-27T10:01:00Z"), /stopped/);
});

test("a push by the merge keeper is no sign of life", async () => {
  const keeper = { timestamp: "2026-12-27T03:45:00Z", activity_type: "push", actor: { login: "ouro-merge-keeper[bot]" } };
  const worker = (timestamp) => ({ timestamp, activity_type: "push", actor: { login: "arimendelow" } });
  const who = async (pushes) => {
    const m = main();
    await findOwners([m], [{ repository: { nameWithOwner: "ourostack/x" }, headRepository: { nameWithOwner: "ourostack/x" }, headRefName: "fix/a", body: "Fixes #26" }], NOW, answers, inRef([], async () => pushes), () => {});
    return m.who;
  };
  assert.match(await who([keeper, worker("2026-12-27T01:10:00Z")]), /stopped/);
  assert.match(await who([keeper, worker("2026-12-27T03:30:00Z"), worker("2026-12-27T02:30:00Z")]), /^`[\w-]+` has it/);
  assert.match(await who([keeper]), /stopped/);
  assert.doesNotMatch(await who(Array(100).fill(keeper)), /stopped/);
  // A branch linked on the issue counts the same way.
  const linked = async (query) => (query.includes("issue(number:26)") ? { repository: { issue: issue([said(`${claim("drain-1").body}\n\nhttps://github.com/ourostack/x/tree/fix/b`, "2026-12-27T01:00:00Z")]) } } : answers(query));
  const by = async (pushes) => {
    const m = main();
    await findOwners([m], [], NOW, linked, inRef([], async () => pushes), () => {});
    return m.who;
  };
  assert.match(await by([keeper, worker("2026-12-27T01:10:00Z")]), /stopped/);
  assert.match(await by([keeper, worker("2026-12-27T03:30:00Z"), worker("2026-12-27T02:30:00Z")]), /^`[\w-]+` has it/);
});

const unclaimed = async (query) => (query.includes("issue(number:26)") ? { repository: { issue: issue() } } : answers(query));
const whoIn = async (rest) => {
  const m = main();
  await findOwners([m], [], NOW, unclaimed, rest, () => {});
  return m.who;
};

test("it reads the claim that is kept as a commit, however many commits came after it", async () => {
  const text = `${claim("drain-1").body}\n\nWaiting for: a token.\nLook again by: 2026-12-30T00:00Z`;
  for (const count of [1, 100, 101, 250]) {
    const list = [["a", claim("drain-1").body, "2026-12-27T00:00:00Z"], ...Array.from({ length: count - 1 }, (_, i) => ["b", `ouro-claim says ${"a".repeat(40)}\n${i === count - 2 ? text : claim("drain-1").body}`, "2026-12-27T01:00:00Z"])];
    assert.equal(await whoIn(inRef(commits(...list))), count === 1 ? `**Nobody has it**. \`drain-1\` stopped: ${LINK}` : `\`drain-1\` has it, waiting until 2026-12-30 00:00 UTC: ${LINK}. Waiting for: a token.`, `${count}`);
    assert.equal(await whoIn(inRef(commits(...list, ["c", `ouro-claim withdraws ${"a".repeat(40)}`, "2026-12-27T01:00:00Z"]))), `**Nobody has it**: ${LINK}`, `${count}, then withdrawn`);
  }
});

test("only a 404 or a 409 on the first page means no claim is kept as a commit", async () => {
  const fails = (status, onPage) => async (path) => {
    if (path.endsWith(`&page=${onPage}`)) throw new Error(`GET ${path}: ${status} "No"`);
    return commits(...Array.from({ length: 100 }, () => ["a", claim("drain-1").body, "2026-12-27T03:00:00Z"]));
  };
  for (const status of [404, 409]) assert.equal(await whoIn(fails(status, 1)), `**Nobody has it**: ${LINK}`);
  for (const [status, page] of [[403, 1], [500, 1], [404, 2], [409, 2], [502, 2]]) assert.equal(await whoIn(fails(status, page)), "could not read its issues", `${status} on page ${page}`);
});

test("a push to a pull request that is part of the issue, or relates to it, in any form, keeps the claim", async () => {
  const rest = inRef([], async () => [{ timestamp: "2026-12-27T03:30:00Z" }, { timestamp: "2026-12-27T02:30:00Z" }]);
  const who = async (body) => {
    const m = main();
    await findOwners([m], [{ repository: { nameWithOwner: "ourostack/x" }, headRepository: { nameWithOwner: "ourostack/x" }, headRefName: "b", body }], NOW, answers, rest);
    return m.who;
  };
  for (const body of ["Part of #26.", "Part of:#26", "Part\tof #26", "part of: ourostack/x#26", "Part of https://github.com/ourostack/x/issues/26", "Relates to ourostack/x#26"]) assert.equal(await who(body), `\`drain-1\` has it: ${LINK}`, body);
  for (const body of ["Part of #260", "Apart of #26", "Part of ourostack/y#26"]) assert.match(await who(body), /stopped/, body);
});

test("a passer-by's fork push does not keep a claim", async () => {
  const m = main(), asked = [];
  await findOwners([m], [{ repository: { nameWithOwner: "ourostack/x" }, headRepository: { nameWithOwner: "visitor/x" }, headRefName: "b", body: "Fixes #26" }],
    NOW, answers, inRef([], async (path) => { asked.push(path); return [{ timestamp: "2026-12-27T03:30:00Z" }, { timestamp: "2026-12-27T02:30:00Z" }]; }));
  assert.match(m.who, /stopped/);
  assert.deepEqual(asked, []);
});

test("a push to a branch linked since the claim keeps it, as gh ouro-pr reads it", async () => {
  const tree = "https://github.com/ourostack/x/tree";
  const old = claim("drain-1", "2026-12-27T01:00:00Z");
  const note = (body, over = {}) => ({ ...said(body, "2026-12-27T01:30:00Z"), ...over });
  const has = `\`drain-1\` has it: ${LINK}`;
  const who = async (comments, kept = []) => {
    const m = main(), asked = [];
    const read = async (query) => (query.includes("issue(number:26)") ? { repository: { issue: issue(comments) } } : answers(query));
    await findOwners([m], [], NOW, read, inRef(kept, async (path) => { asked.push(path); return [{ activity_type: "push", timestamp: "2026-12-27T03:30:00Z" }, { activity_type: "push", timestamp: "2026-12-27T02:30:00Z" }]; }));
    return { who: m.who, asked: asked.length };
  };
  const stopped = async (comments) => assert.match((await who(comments)).who, /stopped/);
  await stopped([old, note(`${tree}/lane/a`, { authorAssociation: "NONE", author: { login: "mallory" } })]);
  await stopped([old, note(`${tree}/lane/a`, { authorAssociation: "COLLABORATOR", author: { login: "mallory" } })]);
  assert.equal((await who([old, note(`${tree}/lane/a`, { authorAssociation: "CONTRIBUTOR", author: { login: "arimendelow" } })])).who, has, "the shared account counts when association hides its access");
  await stopped([note(`${tree}/lane/a`, { createdAt: "2026-12-27T00:30:00Z" }), old]);
  const renewed = [claim("drain-1", "2026-12-27T00:00:00Z"), note(`${tree}/lane/a`, { createdAt: "2026-12-27T00:30:00Z" }), claim("drain-1", "2026-12-27T01:45:00Z")];
  assert.equal((await who(renewed)).who, has, "a renewal keeps the link");
  assert.deepEqual(await who([claim("drain-1", "2026-12-27T03:00:00Z"), note(`${tree}/lane/a`, { createdAt: "2026-12-27T03:10:00Z" })]), { who: has, asked: 0 }, "a fresh claim costs no request");
  const kept = (text) => commits(["a", text, "2026-12-27T01:00:00Z"]);
  assert.equal((await who([note(`${tree}/lane/a`)], kept(old.body))).who, has, "a claim kept as a commit");
  const waits = await who([note(`${tree}/lane/a`)], kept(`Waiting for: a token.\nLook again by: 2026-12-27T05:00Z\n\n${old.body}`));
  assert.match(waits.who, /has it, waiting until 2026-12-27 05:00 UTC/);
  assert.equal(waits.asked, 0, "a claim that waits costs no request");
});

// tools/ouro-pr/test/run.sh makes the same hand-ons with gh ouro-pr.
test("a branch named in a hand-on's reason is the new holder's, whether it edits the claim or posts one", async () => {
  const tree = "https://github.com/ourostack/x/tree", at = "2026-12-27T01:00:00Z", again = "2026-12-27T01:05:00Z";
  const who = async (comments, pushed) => {
    const m = main(), read = async (query) => (query.includes("issue(number:26)") ? { repository: { issue: issue(comments) } } : answers(query));
    await findOwners([m], [], NOW, read, inRef([], async (path) => (path.includes(encodeURIComponent(`refs/heads/${pushed}`)) ? [{ activity_type: "push", timestamp: "2026-12-27T03:30:00Z" }, { activity_type: "push", timestamp: "2026-12-27T02:30:00Z" }] : [])));
    return /`(\S+)` (has it|stopped)/.exec(m.who).slice(1).join(" ");
  };
  const edited = (to, lines, last, first = "building this now.") => ({ ...said(`Claimed by ${to}: ${first}\n\n${lines.join("\n\n")}\n\n<!-- ouro-claim: ${to} -->`, "2026-12-27T00:30:00Z"), updatedAt: last });
  const toB = `Handed on by a at ${at}: the work is on ${tree}/lane/a`, toC = `Handed on by b at ${again}: now on ${tree}/lane/c`;
  const taken = said(`Taken over by b from a: the work is on ${tree}/lane/a\n\n<!-- ouro-claim: b -->`, at);
  for (const handed of [[edited("b", [toB], at)], [claim("a", "2026-12-26T23:50:00Z"), taken]]) {
    assert.equal(await who(handed, "lane/a"), "b has it");
    assert.equal(await who(handed, "lane/x"), "b stopped");
    assert.equal(await who([...handed, claim("b", "2026-12-27T01:50:00Z")], "lane/a"), "b has it", "after b renews");
  }
  assert.equal(await who([edited("c", [toB, toC], again)], "lane/c"), "c has it");
  assert.equal(await who([edited("c", [toB, toC], again)], "lane/a"), "c stopped", "an earlier hand-on's branch");
  assert.equal(await who([edited("b", [`Handed on by a at ${at}: yours`], at, `on ${tree}/lane/a`)], "lane/a"), "b stopped", "a link in the earlier holder's words");
});

// gh ouro-pr's tests run the same cases (tools/ouro-pr/test/run.sh).
const { cases } = JSON.parse(readFileSync(new URL("../ouro-pr/test/linked-branches.json", import.meta.url), "utf8"));
for (const { says, comments, pushed, fails = [], asks, is, main: name = "main" } of cases) test(`a linked branch, ${says}`, async () => {
  const old = "2026-12-27T01:00:00Z", recent = "2026-12-27T03:30:00Z";
  const pushes = { recent: [{ activity_type: "push", timestamp: recent }, { activity_type: "push", timestamp: "2026-12-27T02:30:00Z" }], old: [{ activity_type: "push", timestamp: old }], deleted: [{ activity_type: "branch_deletion", timestamp: recent }, { activity_type: "push", timestamp: old }] };
  const m = { repository: { nameWithOwner: "ourostack/example" }, name }, asked = [];
  const thread = [claim("drain-1", old), ...comments.map((body) => said(body, "2026-12-27T01:30:00Z"))];
  const read = async (query) => (query.includes("issue(number:26)") ? { repository: { issue: issue(thread) } } : answers(query));
  await findOwners([m], [], NOW, read, inRef([], async (path) => {
    const ref = new URL(path, "https://api.github.com").searchParams.get("ref").replace("refs/heads/", "");
    asked.push(ref);
    if (fails.includes(ref)) throw new Error("502");
    return pushes[pushed[ref]] ?? [];
  }), () => {});
  assert.match(m.who, { live: /has it/, lapsed: /stopped/, unknown: /^could not read its issues$/ }[is]);
  if (asks) assert.deepEqual(asked.sort(), [...asks].sort());
});

test("a \"Main red: ...\" issue counts without the label, and its claim is read", async () => {
  const titled = { title: "Main red: the soak lost the reader's place" };
  const other = "A one-off failure keeps main red in most repositories, because the central reporter isn't allowed to rerun it";
  const m = main();
  await findOwners([m], [], NOW, async (query) => ({ repository: query.includes("issue(number:26)")
    ? { issue: issue([claim("drain-1", "2026-12-27T03:00:00Z")], titled) }
    : { labelled: { nodes: [] }, recent: { nodes: [{ number: 25, title: other }, { number: 26, ...titled }] } } }), inRef([]));
  assert.equal(m.who, `\`drain-1\` has it: ${LINK}`);
  assert.ok(!aboutRedMain({ title: other }));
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

test("a claim that waits is its holder's until two hours after its time, however often that moved, and says why", () => {
  const waits = (until) => `Claimed by drain-1: building this now.\n\nWaiting for its coordinator to hand it on. It isn't free to take.\nLook again by: ${until}\n\n<!-- ouro-claim: drain-1 -->`;
  const claimed = { ...said(waits("2026-12-30T19:00Z"), "2026-12-25T03:00:00Z"), updatedAt: "2026-12-28T00:00:00Z",
    userContentEdits: { nodes: [{ diff: waits("2026-12-30T19:00Z"), editedAt: "2026-12-28T00:00:00Z" }, { diff: waits("2026-12-28T00:00Z"), editedAt: "2026-12-25T03:00:00Z" }] } };
  const at = (now) => whoHas([issue([claimed])], now);
  assert.match(at("2026-12-29T03:00:00Z"), /^`drain-1` has it, waiting until 2026-12-30 19:00 UTC: .*Waiting for its coordinator to hand it on\. It isn't free to take\.$/u);
  assert.match(at("2026-12-30T20:00:00Z"), /^`drain-1` has it, and was to look again by 2026-12-30 19:00 UTC: /u);
  assert.match(at("2026-12-30T22:00:00Z"), /Nobody has it/u);
  assert.equal(claimOn([said(waits("2027-02-30T10:00Z"), "2026-12-25T03:00:00Z")]).wait, null);
  assert.match(whoHas([issue([claim("drain-1", "2026-12-25T03:00:00Z")])], "2026-12-29T03:00:00Z"), /Nobody has it/u);
});

test("a wait counts on any claim its holder made since it took the issue, and brings nothing back once another claim replaced a lapsed one", () => {
  const text = (until) => `Claimed by a: building this now.\n\nBlocked: Sam has to renew it.\nLook again by: ${until}\n\n<!-- ouro-claim: a -->`;
  const waits = { ...said(text("2026-12-30T19:00Z"), "2026-12-25T03:00:00Z"), updatedAt: "2026-12-29T00:00:00Z",
    userContentEdits: { nodes: [{ diff: text("2026-12-30T19:00Z"), editedAt: "2026-12-29T00:00:00Z" }, { diff: text("2026-12-29T00:00Z"), editedAt: "2026-12-25T03:00:00Z" }] } };
  const at = (...comments) => whoHas([issue([waits, ...comments])], "2026-12-29T03:00:00Z");
  const post = (body, when) => said(`${body}\n\n<!-- ouro-${body.startsWith("Released") ? "claim-release" : "claim"}: ${/by (\w)/.exec(body)[1]} -->`, when);
  assert.match(at(post("Claim renewed by a: still working on this.", "2026-12-25T04:30:00Z")), /^`a` has it, waiting until/u);
  assert.doesNotMatch(at(post("Claimed by b: building this now.", "2026-12-25T09:00:00Z")), /`[ab]` has it/u);
  assert.match(at(post("Claimed by b: building this now.", "2026-12-29T02:00:00Z")), /^`b` has it/u, "a claim written by hand takes it");
  assert.doesNotMatch(at(post("Released by a.", "2026-12-25T04:00:00Z"), post("Claimed by a: building this now.", "2026-12-25T05:00:00Z")), /`a` has it/u);
});

test("A fault whose claim can't be checked hides no other fault, and isn't hidden by one", () => {
  const at = (minutes) => new Date(Date.parse("2026-12-31T12:00:00Z") + minutes * 60_000).toISOString();
  const issue = (number, session, minutes) => ({ number, url: `https://github.com/o/r/issues/${number}`, body: "", createdAt: at(0), authorAssociation: "OWNER",
    comments: { nodes: session ? [{ body: `<!-- ouro-claim: ${session} -->`, createdAt: at(minutes), authorAssociation: "OWNER" }] : [] } });
  const board = (...issues) => whoHas(issues, at(300), () => null, (i) => i.number === 1);
  const unsure = issue(1, "a", 1);
  assert.equal(board(unsure), "could not read its issues");
  assert.match(board(unsure, issue(2)), /^\*\*Nobody has it\*\*: \[#2\].*Another fault: could not read its issues$/);
  assert.match(board(unsure, issue(3, "b", 290)), /^`b` has it: \[#3\].*Another fault: could not read its issues$/);
  assert.match(board(unsure, issue(3, "a", 290)), /^`a` has it: \[#3\]\([^)]*\)$/);
});
