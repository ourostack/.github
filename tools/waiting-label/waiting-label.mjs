#!/usr/bin/env node
// Brings somebody to an open issue whose `waiting` label would otherwise keep it from everybody: ourostack/.github#1350. Every
// program that starts work skips that label until a `Look again by:` time comes. So where there's no such time, each thinks another one has it.
//
//   node tools/waiting-label/waiting-label.mjs --dry-run   print what it would do
//   node tools/waiting-label/waiting-label.mjs             do it, in every public repository of ourostack
//
// It asks for a look, in one comment whose own `Look again by:` time has come, which is what those programs act on:
//   no time    nothing on the issue gives a time a program can read
//   finished   the newest time is still ahead, often as a guess, but all that the line beside it waits for has merged or closed
// It never takes the label off. Without it a program may start building at once, and no list of words tells every wait and every person's
// stop: ourostack/ouroboros#5009 looked free on 1 January 2027, and its finished fix was in a draft that waited for another one.
// Whoever looks can read all of that. A time that has passed is left alone, because it brings somebody by itself.
import { execFile } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { gh } from "../pr-clock/pr-clock.mjs";
import { InfraError, exitInfra } from "../infra/infra.mjs";

export const LOOK = "look", LEAVE = "leave";
const ORG = "ourostack";
const LABEL = "waiting";
const GRACE_MS = 2 * 3_600_000; // whoever puts the label on may still be writing why
const MAX_WRITES = 20; // GitHub stops an account that posts too much, so the next hour gets the rest
const BOT = "ouro-merge-keeper[bot]";
// These hold an issue for more than a wait, and some are a person's.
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
/** The sentences that say what the issue waits for. */
export const waitsIn = (body) => sentences(body).filter((sentence) => WAITS.test(bare(sentence)));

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

// Agents post from the same account as the person they work for, so only the words tell that a person gave a date. That date stands.
const PERSON = /\b(person|people|owner|maintainer|human|operator)('s)?\b.*\b(gave|set|said|says|asks?|asked|decided?|decision|wants?|answer|approval|yes|stop)\b|\b(?!(?:Nobody|Somebody|Whoever|Anyone|It|This|That|What|GitHub|Desk)\b)[A-Z][a-z]+ (said|asked|decided|wants|wanted|gave|set|told)\b/;

const isClaim = ({ body }) => /<!-- ouro-claim(-release)?: /.test(body ?? "");
const ours = ({ user }) => user?.login === BOT;
// GitHub calls a private member of the organization NONE for some tokens, so our agents' account counts by name, as in tools/ouro-pr.
const writes = ({ user, author_association: as }) => ["OWNER", "MEMBER", "COLLABORATOR"].includes(as) || user?.login === "arimendelow";

const isAhead = (time, now) => Date.parse(time) > Date.parse(now);
/** What the newest note with a time ahead waits for, if each wait in it names only issues and pull requests, and nobody else gave a later time. */
export function named({ issue, comments, now }) {
  const ahead = [{ body: issue.body, writer: true }, ...comments.filter((c) => !ours(c)).map((c) => ({ body: c.body, writer: writes(c) }))].filter(({ body }) => times(body).some((time) => isAhead(time, now)));
  const note = ahead.at(-1);
  if (!note?.writer || ahead.some(({ body }) => prose(body).some((line) => PERSON.test(line)))) return [];
  const waits = ahead.flatMap(({ body }) => waitsIn(body)).map((wait) => onlyRefs(wait, issue.repo));
  return waits.every(Boolean) ? [...new Set(waits.flat())] : [];
}

const key = (names) => `<!-- waiting-label: finished ${names.join(" ")} -->`;
const NO_TIME = "<!-- waiting-label: no time -->";
/** Whether somebody has to be asked to look. `done` holds the named issues and pull requests that have finished. */
export function judge({ issue, comments, labelled, claim, done, now }) {
  const leave = (why) => ({ act: LEAVE, why });
  const other = issue.labels.map(({ name }) => name).find((name) => OTHER_HOLD.test(name));
  if (other) return leave(`it also has the label ${other}`);
  const asked = (note, after = "") => comments.some((c) => ours(c) && c.body?.includes(note) && c.created_at >= after);
  const all = [issue.body, ...comments.filter((c) => !ours(c)).map(({ body }) => body)].flatMap(times).sort();
  const names = named({ issue, comments, now });
  const finished = names.length > 0 && names.every((name) => done.has(name));
  if (all.length && !finished) return leave(isAhead(all.at(-1), now) ? "its time is ahead" : "its time has passed, which brings somebody by itself");
  // Once for what has finished, whoever puts which time beside it afterwards. Once for each time the label goes on without one.
  if (finished ? asked(key(names)) : asked(NO_TIME, labelled)) return leave("a look has been asked for");
  if (Date.parse(now) - Date.parse(labelled) < GRACE_MS) return leave("the label has only just gone on");
  if (!["free", "lapsed"].includes(claim.state)) return leave(claim.state === "claimed" ? "somebody has it" : `who has it couldn't be read: ${claim.error}`);
  if (finished) return { act: LOOK, why: "what it waits for has finished", names };
  if (times(claim.says).length) return leave("its last release gives a time"); // one kept in git isn't among the comments
  return { act: LOOK, why: "no time", waits: [issue.body, ...comments.filter((c) => !ours(c) && !isClaim(c)).map(({ body }) => body), claim.says].flatMap(waitsIn) };
}

const link = (name) => `https://github.com/${name.replace("#", "/issues/")}`;
// A mention here would call somebody a second time.
const quote = (said) => `> ${said.replace(/^(?:[-*+]|\d+[.)]|#+)\s+/, "").slice(0, 400).replace(/@(?=\w)/g, "@\u200b")}`;
/** The comment. Its time has come already: that is the line the programs read. */
export function comment({ names, waits = [] }, now) {
  const why = names
    ? `**Time to look: what this says it waits for has finished.** ${names.map(link).join(" and ")} ${names.length > 1 ? "have" : "has"} merged or closed, and the time here may only have been a guess.`
    : "**Time to look: this has the `waiting` label, and no time that a program can read, so nothing would bring anybody back to it.**";
  const said = !names && waits.length ? `\n\nThis is what it says:\n\n${waits.slice(-4).map(quote).join("\n>\n")}` : "";
  return `${why}${said}

That doesn't mean it's free, so look before you build: read the newest comments and the last release, which \`gh ouro-pr status <this issue>\` shows, and look for an open pull request that fixes this.

- **Nothing holds it:** say so, take the label off, and carry on or leave it free.
- **It still waits:** say what for, such as \`The wait ends when owner/repo#12 merges.\`, with a new time on the next line, in the form below.

Look again by: ${now.slice(0, 16)}Z

${names ? key(names) : NO_TIME}`;
}

async function pages(path, read) {
  const all = [];
  for (let page = 1; ; page++) {
    const batch = await read(`${path}${path.includes("?") ? "&" : "?"}per_page=100&page=${page}`);
    all.push(...batch);
    if (batch.length < 100) return all;
  }
}

/** Whether a named pull request has merged, or a named issue was closed as done. One that can't be read hasn't. */
async function finishedFrom(name, read) {
  const [repo, number] = name.split("#");
  const it = await read(`/repos/${repo}/issues/${number}`).catch(() => undefined);
  return it?.pull_request ? Boolean(it.pull_request.merged_at) : it?.state === "closed" && !["not_planned", "duplicate"].includes(it.state_reason);
}

const run = promisify(execFile);
/** Who has the issue, as `gh ouro-pr status` tells it: it reads the claims kept in git and those in comments. */
export async function claimFrom(repo, number, ask = run) {
  const script = fileURLToPath(new URL("../ouro-pr/ouro-pr.sh", import.meta.url));
  const { stdout, stderr } = await ask("bash", [script, "status", `https://github.com/${repo}/issues/${number}`], { timeout: 120_000, maxBuffer: 1 << 24 }).catch((error) => error);
  const [, state] = (stdout ?? "").match(/^(free|lapsed|claimed|closed)\b/) ?? [];
  const says = (stderr ?? "").match(/\bsays:\n([\s\S]*)/)?.[1];
  return { state: state ?? "unknown", says, error: state ? undefined : (stderr || "no answer").trim().split("\n").at(-1).slice(0, 200) };
}

/** Every open issue with the label: judge it, and unless `dry`, ask for the look. */
export async function sweep({ now = new Date().toISOString(), read = gh, claimOf = claimFrom, dry = false, log = console.log } = {}) {
  const repos = (await pages(`/orgs/${ORG}/repos?type=public`, read)).filter(({ archived, has_issues: has }) => !archived && has !== false);
  const queue = [], rows = [];
  for (const { full_name: repo } of repos) for (const item of await pages(`/repos/${repo}/issues?state=open&labels=${LABEL}`, read)) if (!item.pull_request) queue.push({ ...item, repo });
  const known = new Map(); // many issues wait for the same few
  const outcome = (name) => known.get(name) ?? known.set(name, finishedFrom(name, read)).get(name);
  let left = MAX_WRITES;
  const one = async (issue) => {
    const path = `/repos/${issue.repo}/issues/${issue.number}`;
    if (issue.labels.some(({ name }) => OTHER_HOLD.test(name))) return judge({ issue, comments: [] });
    const comments = await pages(`${path}/comments`, read);
    const done = new Set();
    for (const name of named({ issue, comments, now })) if (await outcome(name)) done.add(name);
    // Who has an issue, and since when it's labelled, take more calls. So first see whether they'd matter.
    const facts = { issue, comments, done, now };
    const guess = judge({ ...facts, labelled: issue.created_at, claim: { state: "free" } });
    if (guess.act === LEAVE && guess.why !== "a look has been asked for") return guess;
    const labelled = (await pages(`${path}/events`, read)).filter(({ event, label }) => event === "labeled" && label?.name?.toLowerCase() === LABEL).at(-1)?.created_at;
    if (!labelled) return { act: LEAVE, why: "when the label went on couldn't be read", failed: true };
    const again = judge({ ...facts, labelled, claim: { state: "free" } });
    if (again.act === LEAVE) return again;
    const got = judge({ ...facts, labelled, claim: await claimOf(issue.repo, issue.number) });
    if (got.act === LEAVE || dry) return got;
    if (left-- <= 0) return { act: LEAVE, why: `this run has asked ${MAX_WRITES} times, so the next one does it` };
    const fresh = await read(path);
    if (fresh.state !== "open" || fresh.updated_at !== issue.updated_at) return { act: LEAVE, why: "it changed while this was reading it" };
    await read(`${path}/comments`, { method: "POST", body: { body: comment(got, now) } });
    return got;
  };
  await Promise.all(Array.from({ length: 4 }, async () => {
    for (let issue; (issue = queue.shift());) {
      const got = await one(issue).catch((error) => ({ act: LEAVE, why: `couldn't read or write it: ${error.message}`, failed: true }));
      rows.push({ issue: `${issue.repo}#${issue.number}`, ...got });
    }
  }));
  for (const act of [LOOK, LEAVE]) {
    const these = rows.filter((row) => row.act === act).sort((a, b) => a.why.localeCompare(b.why) || a.issue.localeCompare(b.issue));
    log(`## ${act === LEAVE ? "Left alone" : dry ? "Would ask for a look" : "Asked for a look"}: ${these.length}\n\n${these.map(({ issue, why }) => `- ${issue}: ${why}`).join("\n")}\n`);
  }
  return rows;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const rows = await sweep({ dry: process.argv.includes("--dry-run") });
    const failed = rows.filter((row) => row.failed);
    if (failed.length) console.log(`::warning title=Waiting labels::${failed.length} issue(s) couldn't be read or written, so the next run tries again: ${failed.map(({ issue }) => issue).join(", ")}`);
    if (rows.length && failed.length === rows.length) throw new Error("no issue could be read");
  } catch (error) {
    if (!(error instanceof InfraError)) throw error;
    exitInfra(error);
  }
}
