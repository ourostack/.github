#!/usr/bin/env node
// Takes the `waiting` label off an open issue that nothing holds any more: ourostack/.github#1350. Every program that starts
// work skips that label, so one left behind keeps the issue from everybody, and each reader thinks another one has it.
//
//   node tools/waiting-label/waiting-label.mjs --dry-run   print what it would do
//   node tools/waiting-label/waiting-label.mjs             do it, in every public repository of ourostack
//
// It takes the label off for two reasons only, and says which in one comment:
//   given back   the last release offers the issue to whoever comes, came after the label went on, and nothing says what it waits for
//   finished     all that its wait names has merged or closed since the label went on, whatever time stands beside it
// Both need words that say so. People write "stop" in more ways than any list holds, so a text that isn't clear keeps the label.
// A passed `Look again by:` time is neither. It says somebody should look, and without the label a program may start building at
// once. Desk's drains wake for that time themselves. One with no time a program can read wakes nobody, so that gets one comment
// that asks for a look, and keeps its label. When it can't tell, or can't read something, it leaves the label.
import { execFile } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { gh } from "../pr-clock/pr-clock.mjs";
import { InfraError, exitInfra } from "../infra/infra.mjs";

export const OFF = "off", LOOK = "look", LEAVE = "leave";
const ORG = "ourostack";
const LABEL = "waiting";
const GRACE_MS = 2 * 3_600_000; // whoever puts the label on may still be writing why
const MAX_WRITES = 20; // GitHub stops an account that posts too much, so the next hour gets the rest
const BOT = "ouro-merge-keeper[bot]";
const mark = (act) => `<!-- waiting-label: ${act} -->`;
// These say more than "waiting", and some are a person's.
const OTHER_HOLD = /\b(hold|blocked|paused?|parked|probe|needs?|do[- ]not|don'?t|question|decision|human|person)\b|\bwaiting\b.*\w/i;

/** The text a reader sees as the writer's own: no code, quotes or hidden notes. */
function prose(body) {
  let fence;
  return (body ?? "").replace(/<!--[\s\S]*?(-->|$)/g, "").split(/\r?\n/).filter((line) => {
    const ticks = line.match(/^ {0,3}(`{3,}|~{3,})/)?.[1];
    if (!fence && ticks) { fence = ticks; return false; }
    if (fence) { if (ticks?.startsWith(fence) && !line.trim().slice(ticks.length)) fence = undefined; return false; }
    return !/^\s*>/.test(line);
  });
}

const TIME_LINE = /^[\s*_-]*look again by\b/i;
/** Each `Look again by:` time, as `2027-01-05T10:00Z`, from the forms agents have written it in. */
export function times(body) {
  return prose(body).flatMap((line) => {
    const [, day, hour] = line.match(/^[\s*_-]*look again by[:*_\s`]+(\d{4}-\d\d-\d\d)[T ](\d\d:\d\d)(?::\d\d)?(?:Z| UTC)\b/i) ?? [];
    const at = `${day}T${hour}Z`;
    return day && !Number.isNaN(Date.parse(at)) && new Date(at).toISOString().startsWith(`${day}T${hour}`) ? [at] : [];
  });
}

const sentences = (body) => prose(body).filter((line) => !TIME_LINE.test(line)).flatMap((line) => line.split(/(?<=[.!?;])\s+/)).map((s) => s.trim()).filter(Boolean);
const bare = (sentence) => sentence.replace(/^(?:[-*+]|\d+[.)]|#+)\s+/, "").replace(/\*\*|__|`/g, "").trim();
// Words that say this issue waits. "Every turn waits for the next reconnect" describes a bug, so the subject has to be the work.
const WAITS = new RegExp([
  String.raw`^(still |now |only |finished, )?(waits?|waiting|blocked|on hold|held|paused|parked|not yet|not before|depends on)\b`,
  String.raw`\b(it|this|that|these|issue|work|rest|part|parts|left|still|now|only|and|but|which)[:,]? (still |now |only |is |are |also |both )*(waits?|waiting|blocked|on hold|held|paused|parked)\b`,
  String.raw`\b(the|this|that|each|one|first|second) (wait|hold)\b`,
  String.raw`\bends? when\b|\bends the (wait|hold)\b`,
  String.raw`\b(start|starts|begin|begins|build|take|pick)( this| it| it up| this up)? (once|when|after|only)\b`,
  String.raw`\b(can't|cannot|can not|don't|do not|mustn't|must not|nothing can|nobody can)( \w+)? (start|be started|begin|build|publish|merge|take|pick|hand|close)\b`,
  String.raw`\bdepends? on\b`,
].join("|"), "i");
// An order of work that may be all an issue says: "Install it after the source change lands".
const AFTER = /\b(after|once|until|when|as soon as|needs|requires)\b.{1,120}\b(lands?|landed|merges?|merged|ships?|shipped|releases?|released|published|(is|are|has|have) (in|out|on|done|ready|live|finished))\b/i;
/** The sentences that say what the issue waits for. */
export const waitsIn = (body) => sentences(body).filter((sentence) => WAITS.test(bare(sentence)));

// A person's stop or date. Agents post from the same account as the person, so only the words can tell.
const PERSON = /\bhold:|\bdo not publish\b|\b(person|people|owner|maintainer|human|operator)('s)?\b.*\b(set|said|says|asks?|asked|decides?|decided|decision|wants?|answers?|approv\w+|yes|stop|date)\b|\b(needs?|wait\w*|await\w*|until|pending|without|before|for)\b.{0,40}\b(decision|approval|go-ahead|permission|a yes)\b|\bsign-?off\b|\b(has|have) to (choose|decide|say)\b|\bI('ll| will) say\b|\blet me (look|see|check)\b|\bI want to\b/i;
// Where a capital tells a name.
const NAMED = /\b([Qq]uestion|[Aa]sk) for [A-Z]|\b(?!(?:Nobody|Somebody|Whoever|Anyone|Drain|It|This|That|He|She|They|What|GitHub|Desk)\b)[A-Z][a-z]+ (said|asked|decides?|decided|wants?|wanted|told|looks|has to)\b|\b[A-Z][a-z]+'s (call|yes|say|choice|decision|answer)\b/;
// Other ways to say "not now". In a comment they count anywhere. An issue's own text describes a fault in the same words ("hold the
// save for a day"), so there they count only where they're said of the work: at the start of a sentence.
const STOP = String.raw`hold off|(please )?leave (this|it|that)|park|pause|not (now|before|yet|until)|let's not|stop (work|here|this)|nobody (should|may|must)|no (building|work|more)|(please )?(don't|do not|never) (touch|work|build|start|pick|take|publish|merge|begin)|won't (start|be)|(still )?(needs?|requires?)|awaiting|pending|status:|(we|i|everything|nothing|the (fix|work|rest|build))('re|'m| are| am| is| has to| have to)? (here )?(waits?|waiting)|this (issue )?has to wait|blocked|on hold|waits? (for|on)|waiting (for|on)`;
const STOP_FIRST = new RegExp(`^(\\w+: )?(${STOP})\\b`, "i"), STOP_ANYWHERE = new RegExp(`\\b(${STOP})\\b`, "i");
const stopped = ({ body, issue }) => prose(body).some((line) => (PERSON.test(line) || NAMED.test(line))) || sentences(body).some((sentence) => (issue ? STOP_FIRST : STOP_ANYWHERE).test(bare(sentence)));
const personal = ({ body }) => prose(body).some((line) => (PERSON.test(line) || NAMED.test(line)));
// A release that offers the issue, and holds nothing back.
const OFFERS = /\b(anyone|anybody|whoever|somebody else|the next (session|agent|worker)|machines|it) can (take|start|pick|carry|wait in line)\b|\bfree to (take|start|pick)\b/i;
const HOLDS_BACK = new RegExp(String.raw`\b(${STOP}|needs?|block\w*|until|unless|once|parked|paused|can't|cannot|depends?|only)\b|\bwait(s|ing)?\b(?! in line)|\blabel|#\d`, "i");

const URL_REF = /https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/(?:issues|pull)\/(\d+)(?![\w#/?])/;
const REF = new RegExp(`\\[[^\\]]*\\]\\(${URL_REF.source}\\)|${URL_REF.source}|(?<![\\w/])([\\w.-]+/[\\w.-]+)?#(\\d+)\\b`, "g");
const refsIn = (sentence, repo) => [...sentence.matchAll(REF)].map(([, r1, n1, r2, n2, r3, n3]) => `${r1 ?? r2 ?? r3 ?? repo}#${n1 ?? n2 ?? n3}`);

const LEAD = /^(what ends (the|this) wait:|(the|this) (wait|hold) ends when|ends when|((it|this|this issue) )?(still )?(is )?(waits?|waiting) (for|on):?|waits for:|depends on:?|blocked (by|on):?)\s*/i;
const ONLY = /^(both )?R((, and|,| and) R)*( (have|has|is|are|to|be|being|both|merge|merges|merged|merging|close|closes|closed|closing|done|as))*[.;:]?$/i;
/** What a wait names, if that's all it waits for: nothing for "once #12 is released", because a program can't tell when that's so. */
function onlyRefs(sentence, repo) {
  const text = bare(sentence);
  const lead = text.match(LEAD)?.[0];
  return lead && ONLY.test(text.slice(lead.length).replace(REF, "R").trim()) ? refsIn(text, repo) : undefined;
}

// Who looks, beside what ends the wait: "Whoever finds this due builds it." More than that is another thing to wait for.
const WHO_LOOKS = /^(then )?(whoever [\w\s'-]{1,60}?|anyone|the next hand-?out|the hand-?out run|the [\w-]+ drain|`?[a-z0-9]+(-[a-z0-9]+)+`?)( then)? (looks?|checks?|can (take|start|build|carry)|takes|starts|builds|carries)( it| this| on| again| then| here)*[.!]?$/i;
/** What a text waits for, if it says so in full: each paragraph with a wait holds only that, its time and who looks. */
function saidInFull(body, repo) {
  const names = [];
  for (const paragraph of prose(body).join("\n").split(/\n\s*\n/)) {
    if (!waitsIn(paragraph).length) {
      if (times(paragraph).length) return undefined; // a time beside something that doesn't read as a wait
      continue;
    }
    for (const sentence of sentences(paragraph)) {
      const these = onlyRefs(sentence, repo);
      if (these) names.push(...these);
      else if (!WHO_LOOKS.test(bare(sentence))) return undefined;
    }
  }
  return names.length ? names : undefined;
}

const isClaim = ({ body }) => /<!-- ouro-claim(-release)?: /.test(body ?? "");
const ours = ({ user }) => user?.login === BOT;
// GitHub calls a private member of the organization NONE for some tokens, so our agents' account counts by name, as in tools/ouro-pr.
const writes = ({ user, author_association: as }) => ["OWNER", "MEMBER", "COLLABORATOR"].includes(as) || user?.login === "arimendelow";

/** Each text on the issue, oldest first. A claim's words are its session's, so only a time in it counts. */
function textsOf({ issue, comments, claim }, now) {
  const said = [{ body: `${issue.title}\n\n${issue.body ?? ""}`, issue: true, writer: true, at: "" },
    ...comments.filter((c) => !ours(c)).map((c) => ({ body: c.body, writer: writes(c), claim: isClaim(c), at: c.created_at })),
    { body: claim?.says, writer: true, claim: true, at: claim?.at ?? "" }];
  return said.filter(({ body }) => body).map((text) => {
    const due = times(text.body);
    const ahead = due.some((time) => Date.parse(time) > Date.parse(now));
    return { ...text, due, ahead, unread: prose(text.body).filter((line) => TIME_LINE.test(line)).length > due.length, waits: text.claim && !ahead ? [] : waitsIn(text.body) };
  });
}

/** What has to be read before the issue can be judged. */
export function refsToRead({ issue, comments, claim, now = new Date().toISOString() }) {
  return [...new Set(textsOf({ issue, comments, claim }, now).flatMap(({ body, waits }) => [...(saidInFull(body, issue.repo) ?? []), ...waits.flatMap((wait) => onlyRefs(wait, issue.repo) ?? [])]))];
}

const DAY_MS = 86_400_000;
/** Whether the label comes off, stays and needs a look, or is left alone. `refs` has what each named issue or pull request has come to. */
export function judge({ issue, comments, labelled, claim, refs, now }) {
  const leave = (why) => ({ act: LEAVE, why });
  const other = issue.labels.map(({ name }) => name).find((name) => OTHER_HOLD.test(name));
  if (other) return leave(`it also has the label ${other}`);
  if (Date.parse(now) - Date.parse(labelled) < GRACE_MS) return leave("the label has only just gone on");
  if (!["free", "lapsed"].includes(claim.state)) return leave(claim.state === "claimed" ? "somebody has it" : `who has it couldn't be read${claim.error ? `: ${claim.error}` : ""}`);
  const texts = textsOf({ issue, comments, claim }, now);
  const since = (act, after) => comments.some((c) => ours(c) && c.body?.includes(mark(act)) && (after ? c.created_at >= labelled : c.created_at < labelled));
  // Whoever put it back after this took it off knows something this doesn't, so it never comes off twice.
  const mayComeOff = claim.state === "free" && !issue.assignees.length && !since(OFF, false) && !texts.some(personal);

  const ahead = texts.filter((text) => text.ahead);
  const noted = texts.filter(({ waits, due, claim: claimed }) => waits.length && (!claimed || due.length));
  // The newest note says what it waits for now. The issue's own text, which has no date, has to agree.
  const newest = noted.filter((text) => !text.issue).at(-1);
  const waiting = noted.filter((text) => text.issue || text.ahead || text === newest);
  const over = (text) => text.writer && saidInFull(text.body, issue.repo)?.every((name) => refs.get(name)?.done && refs.get(name).at > labelled);
  const later = (text) => !text.issue && !text.claim && newest && text.at > newest.at;
  const due = texts.some((text) => !waiting.includes(text) && (text.due.length || text.unread));
  if (waiting.length && mayComeOff && !due && waiting.every((text) => !text.unread && over(text)) && !texts.some((text) => later(text) || (!waiting.includes(text) && !text.claim && stopped(text))))
    return { act: OFF, why: "finished", finished: [...new Set(waiting.flatMap((text) => saidInFull(text.body, issue.repo)))] };
  if (ahead.length) return leave(`its time is ahead: ${ahead.flatMap(({ due: all }) => all).sort().at(-1)}`);
  if (texts.some((text) => text.due.length)) return leave("its time has passed, so somebody has to look");

  const named = waiting.flatMap(({ waits }) => waits.map((wait) => onlyRefs(wait, issue.repo)));
  if (named.length && named.every(Boolean)) {
    if (named.flat().some((name) => !refs.get(name))) return leave("what it names couldn't be read");
    if (named.flat().some((name) => !refs.get(name).done && !refs.get(name).ended)) return leave("what it names is still open");
  }
  // A reason for the label stands near it or after it. With none there, the release's own offer is the newest word.
  const order = sentences(issue.body).filter((sentence) => AFTER.test(sentence) && !waiting.length);
  const reason = texts.some((text) => !text.issue && !text.claim && Date.parse(text.at) > Date.parse(labelled) - DAY_MS);
  if (mayComeOff && !waiting.length && !order.length && !reason && claim.at > labelled && OFFERS.test(claim.says) && !HOLDS_BACK.test(claim.says) && !texts.some((text) => text.unread || (!text.claim && stopped(text))))
    return { act: OFF, why: "given back", claim, labelled };
  if (since(LOOK, true)) return leave("a look has been asked for");
  return { act: LOOK, why: "no time a program can read", waits: [...waiting.flatMap(({ waits }) => waits), ...order] };
}

const AGAIN = "If it does still wait, put the label back, say what for, and add a line of its own such as `Look again by: 2027-01-05T10:00Z`.";
const link = (name) => `https://github.com/${name.replace("#", "/issues/")}`;
/** The comment for a label that came off. */
export const off = ({ why, finished, claim, labelled }) => `${why === "finished"
  ? `**I've taken the \`waiting\` label off: what this waited for has finished.** ${finished.map(link).join(" and ")} ${finished.length > 1 ? "have" : "has"} merged or closed. A time written beside it no longer counts.`
  : `**I've taken the \`waiting\` label off: nothing here says what it still waits for.** The label went on at ${labelled.slice(0, 16)}Z and the issue was [given back after that](${claim.url}). Programs that start work skip the label, so nobody was offered this.`} Anyone can take it.\n\n${AGAIN}\n\n${mark(OFF)}`;
/** The comment for one somebody has to look at. */
export const look = ({ waits }) => `**Time to look: this has the \`waiting\` label, and no time that a program can read, so nothing brings it back.** That doesn't mean the wait is over, so don't start building yet.\n\n${waits.length
  ? `It says:\n\n${waits.slice(0, 4).map((wait) => `> ${wait.replace(/^(?:[-*+]|\d+[.)]|#+)\s+/, "").slice(0, 400)}`).join("\n>\n")}\n\nNobody has checked whether that has happened.`
  : "I found nothing that says what it waits for."} Whoever looks: if it's over, say so and take the label off. If not, say here what it waits for, with a line of its own such as \`Look again by: 2027-01-05T10:00Z\`.\n\n${mark(LOOK)}`;

async function pages(path, read) {
  const all = [];
  for (let page = 1; ; page++) {
    const batch = await read(`${path}${path.includes("?") ? "&" : "?"}per_page=100&page=${page}`);
    all.push(...batch);
    if (batch.length < 100) return all;
  }
}

/** What a named issue or pull request has come to, or nothing when it can't be read. */
async function outcomeOf(name, read) {
  const [repo, number] = name.split("#");
  const it = await read(`/repos/${repo}/issues/${number}`).catch(() => undefined);
  if (!it) return undefined;
  const ended = it.state === "closed";
  return { ended, at: it.closed_at, done: it.pull_request ? Boolean(it.pull_request.merged_at) : ended && !["not_planned", "duplicate"].includes(it.state_reason) };
}

const run = promisify(execFile);
/** Who has the issue, as `gh ouro-pr status` tells it: it reads the claims kept in git and those in comments. */
export async function claimFrom(repo, number, ask = run) {
  const script = fileURLToPath(new URL("../ouro-pr/ouro-pr.sh", import.meta.url));
  const { stdout, stderr } = await ask("bash", [script, "status", `https://github.com/${repo}/issues/${number}`], { timeout: 120_000, maxBuffer: 1 << 24 }).catch((error) => error);
  const [, state, at, url] = (stdout ?? "").match(/^(free|lapsed|claimed|closed)\b(?: released-by \S+ at (\S+) comment (\S+))?/) ?? [];
  const says = (stderr ?? "").match(/\bsays:\n([\s\S]*)/)?.[1];
  // A release whose words are missing may be one that says what the issue waits for.
  return { state: at && !says ? "unknown" : state ?? "unknown", at, url, says, error: state ? undefined : (stderr || "no answer").trim().split("\n").at(-1).slice(0, 200) };
}

/** Every open issue with the label: judge it, and unless `dry`, do it. */
export async function sweep({ now = new Date().toISOString(), read = gh, claimOf = claimFrom, dry = false, log = console.log } = {}) {
  const repos = (await pages(`/orgs/${ORG}/repos?type=public`, read)).filter(({ archived, has_issues: has }) => !archived && has !== false);
  const queue = [], rows = [];
  for (const { full_name: repo } of repos) for (const item of await pages(`/repos/${repo}/issues?state=open&labels=${LABEL}`, read)) if (!item.pull_request) queue.push({ ...item, repo });
  let left = MAX_WRITES;
  const known = new Map(); // many issues wait for the same few
  const outcome = (name) => known.get(name) ?? known.set(name, outcomeOf(name, read)).get(name);
  const one = async (issue) => {
    const path = `/repos/${issue.repo}/issues/${issue.number}`;
    // Most are settled by their labels and words, so what takes more calls is only read when it would matter.
    if (issue.labels.some(({ name }) => OTHER_HOLD.test(name))) return judge({ issue });
    const comments = await pages(`${path}/comments`, read);
    const refs = new Map();
    for (const name of refsToRead({ issue, comments, now })) refs.set(name, await outcome(name));
    const guess = judge({ issue, comments, refs, now, claim: { state: "free" }, labelled: issue.created_at });
    if (guess.act === LEAVE) return guess;
    const labelled = (await pages(`${path}/events`, read)).filter(({ event, label }) => event === "labeled" && label?.name?.toLowerCase() === LABEL).at(-1)?.created_at;
    if (!labelled) return { act: LEAVE, why: "when the label went on couldn't be read" };
    const facts = { issue, comments, labelled, now };
    if (judge({ ...facts, refs, claim: { state: "free" } }).act === LEAVE) return judge({ ...facts, refs, claim: { state: "free" } });
    const claim = await claimOf(issue.repo, issue.number);
    for (const name of refsToRead({ issue, comments, claim, now })) if (!refs.has(name)) refs.set(name, await outcome(name));
    const got = judge({ ...facts, refs, claim });
    if (got.act === LEAVE || dry) return got;
    if (left-- <= 0) return { act: LEAVE, why: `this run has written ${MAX_WRITES} times, so the next one does it` };
    const fresh = await read(path);
    if (fresh.state !== "open" || fresh.updated_at !== issue.updated_at || !fresh.labels.some(({ name }) => name.toLowerCase() === LABEL)) return { act: LEAVE, why: "it changed while this was reading it" };
    const told = comments.some((c) => ours(c) && c.body?.includes(mark(got.act)) && c.created_at >= labelled);
    if (!told) await read(`${path}/comments`, { method: "POST", body: { body: got.act === OFF ? off(got) : look(got) } });
    if (got.act === OFF) await read(`${path}/labels/${LABEL}`, { method: "DELETE" });
    return got;
  };
  await Promise.all(Array.from({ length: 4 }, async () => {
    for (let issue; (issue = queue.shift());) {
      const got = await one(issue).catch((error) => ({ act: LEAVE, why: `couldn't read it: ${error.message}`, failed: true }));
      rows.push({ issue: `${issue.repo}#${issue.number}`, ...got });
    }
  }));
  const say = { [OFF]: dry ? "Would take the label off" : "Took the label off", [LOOK]: dry ? "Would ask for a look" : "Asked for a look", [LEAVE]: "Left alone" };
  for (const act of [OFF, LOOK, LEAVE]) {
    const these = rows.filter((row) => row.act === act).sort((a, b) => a.why.localeCompare(b.why) || a.issue.localeCompare(b.issue));
    log(`## ${say[act]}: ${these.length}\n\n${these.map(({ issue, why }) => `- ${issue}: ${why}`).join("\n")}\n`);
  }
  return rows;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const rows = await sweep({ dry: process.argv.includes("--dry-run") });
    if (rows.length && rows.every(({ failed }) => failed)) throw new Error("no issue could be read");
  } catch (error) {
    if (!(error instanceof InfraError)) throw error;
    exitInfra(error);
  }
}
