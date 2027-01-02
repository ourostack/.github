#!/usr/bin/env node
// Brings somebody to an open issue whose `waiting` label would otherwise keep it from everybody: ourostack/.github#1350. Every
// program that starts work skips that label until a `Look again by:` time comes. So where there's no such time, each thinks another one has it.
//
//   node tools/waiting-label/waiting-label.mjs --dry-run   print what it would do
//   node tools/waiting-label/waiting-label.mjs             do it, in every public repository of ourostack
//
// It asks for a look in a comment. Desk's drains wake for a bot's comment that says something new. Programs that read the newest `Look
// again by:` in the comments find this one's, which has come. Dev Boxes do neither, so nothing is built until somebody has looked.
//   no time    nothing on the issue gives a time a program can read, or a `Waits for` line that Desk follows without one
//   finished   the newest time is still ahead, often as a guess, but all that the line beside it waits for has merged or closed
//   news       the time is still ahead, but somebody has commented since the wait was written, maybe with what it waits for (#1415).
//              One look for each wait, and none where a person's words may have set the date or the stop
//   overdue    the newest time passed more than four hours ago and is still there, so whatever it brought settled nothing
// An issue that somebody holds is left to answered.mjs.
// It never takes the label off. Without it a program may start building at once, and no list of words tells every wait and every person's
// stop: ourostack/ouroboros#5009 looked free on 1 January 2027, and its finished fix was in a draft that waited for another one.
// Whoever looks can read all of that. A time that has only just passed is left alone, because it should bring somebody by itself.
import { execFile } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { gh } from "../pr-clock/pr-clock.mjs";

export const LOOK = "look", LEAVE = "leave";
const ORG = "ourostack";
const LABEL = "waiting";
const GRACE_MS = 2 * 3_600_000; // whoever puts the label on may still be writing why
const OVERDUE_MS = 4 * 3_600_000; // a drain that is brought by a time usually settles it sooner
const NEXT_RUN = "this run has asked often enough, so the next one does it";
export const MAX_WRITES = 20; // GitHub stops an account that posts too much, so the next hour gets the rest
const BOT = "ouro-merge-keeper[bot]";
// These hold an issue for more than a wait, and some are a person's.
const OTHER_HOLD = /\b(hold|blocked|paused?|parked|probe|needs?|do[- ]not|don'?t|question|decision|human|person)\b|\bwaiting\b.*\w/i;

export function unfenced(body) {
  let fence;
  const lines = (body ?? "").split(/\r?\n/).filter((line) => {
    const ticks = line.match(/^ {0,3}(`{3,}|~{3,})/)?.[1];
    if (!fence && ticks) { fence = ticks; return false; }
    if (fence) { if (ticks?.startsWith(fence) && !line.trim().slice(ticks.length)) fence = undefined; return false; }
    return true;
  });
  return lines;
}
/** The text a reader sees as the writer's own: no code, quotes or hidden notes. */
const prose = (body) => unfenced(body).join("\n").replace(/<!--[\s\S]*?(-->|$)/g, "").split("\n").filter((line) => !/^\s*>/.test(line));

const TIME_LINE = /^[\s*_-]*look again by\b/i;
const TIME = /(?:^[\s*_-]*|[.,!?;][*_]*\s+[*_]*)look again by[:*_\s`]+(\d{4}-\d\d-\d\d)[T ](\d\d:\d\d)(?::\d\d)?(?:Z| UTC)\b/gi;
// An example in code sets no time. One with only its time in code does.
const withoutExamples = (line) => line.replace(/(`+)([^`]+)\1/g, (span, _, text) => (/look again by/i.test(text) ? "" : span));
/** Each `Look again by:` time, as `2027-01-05T10:00Z`, from the forms agents have written it in: on a line of its own, or as a sentence
 * after what it waits for, which is how Desk asks for it. */
export function times(body) {
  return prose(body).flatMap((line) => [...withoutExamples(line).matchAll(TIME)]).flatMap(([, day, hour]) => {
    const at = `${day}T${hour}Z`;
    return !Number.isNaN(Date.parse(at)) && new Date(at).toISOString().startsWith(`${day}T${hour}`) ? [at] : [];
  });
}

const sentences = (body) => prose(body).filter((line) => !TIME_LINE.test(line)).flatMap((line) => line.replace(TIME, ".\n").split(/(?<=[.!?;])\s+/)).map((s) => s.trim()).filter(Boolean);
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

const TWO_FORMS = /^ {0,3}Look again by:[ \t]*\d{4}-\d\d-\d\d(T\d\d:\d\dZ| \d\d:\d\d(Z| UTC))\s*$/;
/** Whether each of a text's times is in a form Desk's drains read, so that one brings them when it comes. */
const wakes = (body) => prose(body).every((line) => !times(line).length || TWO_FORMS.test(line));

const AWAITED = String.raw`(?:R(?: to (?:be )?(?:merged?|closed?|released in \S+))?|https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/actions\/runs\/\d+(?: to (?:end|finish))?|\d{4}-\d\d-\d\d(?:[T ]\d\d:\d\d)?(?:Z| UTC)?)`;
const FOLLOWED = new RegExp(`^waits for ${AWAITED}(?:(?:,? and |, )${AWAITED})*\\.?$`, "i");
const DESK_READS = 30; // comments, the newest
/** Whether Desk follows what a text waits for, such as `Waits for owner/repo#12 to close` on a line of its own. It starts somebody when
 * that has happened, so it needs no time. In each text it reads only the last such line, hidden ones too. */
function followed(body) {
  const line = unfenced(body).map((text) => text.replace(/\*\*|`|(?<=^|\s)\*/g, "").trim()).findLast((text) => /^waits for /i.test(text))?.replace(REF, "R");
  return line !== undefined && FOLLOWED.test(line) && (line.match(/\b\d{4}-\d\d-\d\d(?:[T ]\d\d:\d\d)?/g) ?? []).every((at) => !Number.isNaN(Date.parse(at)));
}
/** The same for an issue whose times have all passed: a newer such line replaces an older wait and its time (ourostack/housesitter#1959).
 * Where Desk keeps to the older time instead, that time has come, so it starts somebody anyway. */
function deskFollows({ issue, comments }) {
  const notes = spoken({ issue, comments: comments.slice(-DESK_READS) });
  return notes.slice(notes.findLastIndex((body) => times(body).length) + 1).some(followed);
}

// Agents post from the same account as the person they work for, so only the words tell that a person gave a date. That date stands.
const PERSON = /\b(person|people|owner|maintainer|human|operator)('s)?\b.*\b(gave|set|said|says|asks?|asked|decided?|decision|wants?|answer|approval|yes|stop)\b|\b(?!(?:Nobody|Somebody|Whoever|Anyone|It|This|That|What|GitHub|Desk)\b)[A-Z][a-z]+ ((has|had) )?(said|asked|decided|chose|picked|wants|wanted|gave|set|told)\b|\b(?!It's)[A-Z][a-z]+'s (date|day|call|yes|answer|decision|word|request)\b|\b[Pp]er [A-Z][a-z]|^[A-Z][a-z]+: (not|no|only|wait|hold|leave)\b/;
// Beside the time itself, anybody's say-so is enough.
const SAY_SO = /\b(asked|said|says|wants|told|decided)\b/i;

const isClaim = ({ body }) => /<!-- ouro-claim(-release)?: /.test(body ?? "");
export const ours = ({ user }) => user?.login === BOT;
// GitHub calls a private member of the organization NONE for some tokens, so our agents' account counts by name, as in tools/ouro-pr.
export const writes = ({ user, author_association: as }) => ["OWNER", "MEMBER", "COLLABORATOR"].includes(as) || user?.login === "arimendelow";

const isAhead = (time, now) => Date.parse(time) > Date.parse(now);
const hasAhead = (body, now) => times(body).some((time) => isAhead(time, now));
/** Whether a text's time brings somebody: it's still ahead, or Desk's drains read it once it has come. */
const brings = (body, now) => times(body).length > 0 && (hasAhead(body, now) || wakes(body));
const spoken = ({ issue, comments }) => [issue.body ?? "", ...comments.filter((c) => !ours(c) && writes(c)).map(({ body }) => body ?? "")];
/** What the notes with a time ahead wait for, if all they name is issues and pull requests, and no person gave a date. */
export function named({ issue, comments, now }) {
  const notes = spoken({ issue, comments });
  const ahead = notes.filter((body) => times(body).some((time) => isAhead(time, now)));
  if (notes.some((body) => prose(body).some((line) => PERSON.test(line))) || ahead.some((body) => prose(body).some((line) => SAY_SO.test(line)))) return [];
  // A release is more than the merge, and only whoever looks can tell whether it's out.
  if (ahead.some((body) => prose(body).some((line) => /\breleas(e|es|ed|ing)\b/i.test(line)))) return [];
  const since = notes.indexOf(ahead[0]); // what was said after the first of them counts too
  const waits = (since < 0 ? [] : notes.slice(since)).flatMap(waitsIn).map((wait) => onlyRefs(wait, issue.repo));
  return waits.every(Boolean) ? [...new Set(waits.flat())] : [];
}

// In long threads PERSON matches everyday sentences too ("an owner saw it in the app and asked why"), so for news the same sentence has to be
// about waiting, a date, leaving it or not starting.
const MONTH = String.raw`(Jan(uary)?|Feb(ruary)?|Mar(ch)?|Apr(il)?|May|June?|July?|Aug(ust)?|Sept?(ember)?|Oct(ober)?|Nov(ember)?|Dec(ember)?)\b`;
const DATE = String.raw`(\d{4}-\d\d-\d\d|(the )?\d{1,2}(st|nd|rd|th)\b|\d{1,2} ${MONTH}|\b${MONTH}\.? \d{1,2}\b|\b(Mon|Tues|Wednes|Thurs|Fri|Satur|Sun)day\b)`;
const STANDS = new RegExp([
  String.raw`\b(waits?|waiting|until|till|not before|hold|held|holding|paused?|park(ed)?|stop|leave|date|tomorrow|(next|this) week|(said|says) (no|not now|don't))\b`,
  String.raw`(?<!-)\bday\b`,
  String.raw`(?<!\b(at|by|all) )(\b(the|this|that)|^) ?time\b`,
  String.raw`(\b(not|never|nothing|nobody|no one|cannot)\b|n't\b).*\b(before|yet|start|started|begin|build|built|merge|ship|publish|close|take|pick|touch)\b`,
  String.raw`\b(start|begin|build|merge|ship|publish|release|look)( it| this)?( again)? (on|once|when|after|only)\b`,
  String.raw`(?<!\bon (the )?)(?<!\d)${DATE}|\bwants?\b.*\bon ${DATE}`, // "asked on 27 December" tells when somebody spoke
].join("|"), "i");
// More ways to tell of a person, which the finished case doesn't know.
const SPOKE = /\b(person|owner|maintainer|human|operator|(?!(?:Nobody|Somebody|Whoever|Anyone|It|This|That|What|GitHub|Desk|The|Please|Then|When)\b)[A-Z][a-z]+) (says|picked|put|paused|parked|is holding)\b|\b(set|given|chosen|picked) by (a|the|[A-Z][a-z]+)\b|^[A-Z][a-z]+: (please|don't|do not|stop)\b/;
// "Result: no, it ran out", "Codex said" and "no person gave this date" tell of nobody.
const nobody = (text) => text.replace(/^(Result|Outcome|Answer|Cause|Checked|Update|Status|Note|Correction|Day|Night): */i, "").replace(/\b(Codex|Copilot|Claude|Mac)\b/g, "it").replace(/\b(no|not a) (person|human|owner)\b/gi, "nobody");
/** Whether a person's words may have set a date or a stop. Beside the time itself, anybody's say-so or a bare "Per Sam." is enough,
 * and "Sam said:" has the rest on the next line. */
const personStands = (body, besideTime) => prose(body).flatMap((line) => line.split(/(?<=[.!?|])\s+/)).map((sentence) => nobody(bare(sentence)))
  .some((text) => ((PERSON.test(text) || SPOKE.test(text)) && (STANDS.test(text) || /\bneeds?\b|:$/i.test(text) || (besideTime && /^[^:]{1,20}$/.test(text)))) || (besideTime && SAY_SO.test(text) && STANDS.test(text)));

const LOOKED = "<!-- waiting-label: "; // in each comment of this pass and of answered.mjs, and in no other of the same bot
export const ANSWERED = `${LOOKED}answered -->`; // what answered.mjs asks of a claim's holder is no look at the label
const isLook = ({ body }) => Boolean(body?.includes(LOOKED) && !body.includes(ANSWERED));
export const OWN_LINE = "A date or a stop that a person gave still stands.";
export const NEWS_AFTER_MS = 120_000; // agents edit a wait, then say so in a second comment
// What `gh ouro-pr` writes by itself about a claim.
export const AUTOMATIC = /^This claim was taken back: |^For [\w.-]+: .*(names this issue too|took this issue over from you)/m;
export const isBot = ({ user }) => user?.type === "Bot" || /\[bot\]$/.test(user?.login ?? "");
/** The comments that came in after the wait was written, while its time is ahead and nobody has been asked to look since. */
function newsIn({ issue, comments, labelled, guessed, now }) {
  const waits = comments.filter((c) => (ours(c) || writes(c)) && hasAhead(c.body, now));
  if (!waits.length && !hasAhead(issue.body, now)) return [];
  const began = [labelled, ...waits.map((c) => c.updated_at ?? c.created_at)].sort().at(-1);
  const asked = comments.filter((c) => ours(c) && isLook(c)).map((c) => c.created_at).sort().at(-1) ?? "";
  // With a guessed label date, the label may really have gone on after the last ask. What came in since then could still be news.
  if (asked >= began && !guessed) return [];
  const since = Date.parse(asked > began ? asked : began) + NEWS_AFTER_MS;
  return comments.filter((c) => writes(c) && !isBot(c) && !isClaim(c) && !AUTOMATIC.test(c.body ?? "") && !brings(c.body, now) && Date.parse(c.created_at) > since);
}

const DAY_MS = 86_400_000;
// Desk passes over a bot's comment that only repeats its last one, numbers aside, so each ask has words of its own.
const ASKS = ["", "This is the second time I've asked here: somebody may have looked, but there's still no time a drain can read. ", "This is the third and last time I'll ask here: there's still no time a drain can read. "];
// Whoever looks may write the next time into this pass's own comment (ourostack/ouroboros#5009). Desk reads none there, so the next ask
// comes then instead of after a day, and after a week at most, because nothing else would notice a wrong year.
function nextAsk({ body, created_at: at }, days = 1) {
  const after = (ms) => new Date(Date.parse(at) + ms).toISOString();
  const edited = times(body).filter((time) => isAhead(time, after(300_000))).sort().at(-1); // this pass's own time is from about then
  return edited ? [edited, after(7 * DAY_MS)].sort()[0] : after(days * DAY_MS);
}
const isOverdue = (time, now) => Date.parse(now) - Date.parse(time) > OVERDUE_MS;
const overdueMark = (time) => `<!-- waiting-label: overdue ${time} -->`;
const FINISHED = /<!-- waiting-label: finished ([^>]*) -->/;
const NO_TIME = "<!-- waiting-label: no time -->";
const leave = (why) => ({ act: LEAVE, why });
/** Why whoever has the issue, or had it last, keeps it quiet. */
function kept(claim, now) {
  if (!["free", "lapsed"].includes(claim.state)) return claim.state === "claimed" ? "somebody has it" : `who has it couldn't be read: ${claim.error}`;
  // A release kept in git isn't among the comments, and it's the newest word.
  if (brings(claim.says, now) && !isOverdue(times(claim.says).sort().at(-1), now)) return "its last release gives a time";
}
/**
 * Whether somebody has to be asked to look. `done` holds the named issues and pull requests that have finished. `guessed` says that
 * `labelled` is only the earliest the label can have gone on.
 */
export function judge(facts) {
  const { issue, comments, claim, now } = facts;
  const other = issue.labels.map(({ name }) => name).find((name) => OTHER_HOLD.test(name));
  if (other) return leave(`it also has the label ${other}`);
  const got = judgeWait(facts);
  const news = got.act === LOOK ? [] : newsIn(facts);
  if (!news.length) return got;
  // This pass's own comment speaks for somebody else only once a later time has been written into it.
  const edited = comments.filter((c) => ours(c) && hasAhead(c.body, now)).map(({ body }) => body.replace(OWN_LINE, ""));
  if ([...spoken(facts), claim.says].some((body) => personStands(body, hasAhead(body, now))) || edited.some((body) => personStands(body, false))) return leave("a comment came in after its wait, but a person may have set the date or a stop");
  const why = kept(claim, now);
  return why ? leave(why) : { act: LOOK, why: "a comment came in after its wait", news: news.at(-1) };
}
/** An issue whose newest time passed hours ago. Three looks for each time, a week apart: a later time in a release, or a label put back on,
 * shows only once who has the issue is read, and that is too slow to do every hour. */
function judgeOverdue({ mine, labelled, guessed, claim, due: noted, now }) {
  const due = [noted, ...times(claim.says)].filter(Boolean).sort().at(-1);
  const looks = mine.filter((c) => isLook(c) && c.created_at >= labelled);
  const same = looks.filter(({ body }) => body.includes(overdueMark(due)));
  // With a guessed label date, some of these may be from before the label went on again.
  if ((same.length >= ASKS.length && !guessed) || looks.some((c) => isAhead(nextAsk(c, same.includes(c) ? 7 : 1), now))) return leave("a look has been asked for");
  if (Date.parse(now) - Date.parse(labelled) < GRACE_MS) return leave("the label has only just gone on");
  const why = kept(claim, now);
  return why ? leave(why) : { act: LOOK, why: "its time passed hours ago", overdue: due, asked: looks.filter(({ body }) => body.includes("<!-- waiting-label: overdue ")).length };
}
/** The same, by the time and the names in the wait alone. */
function judgeWait({ issue, comments, labelled, guessed, claim, done, now }) {
  const notes = spoken({ issue, comments }), mine = comments.filter(ours);
  const all = notes.flatMap(times).sort();
  const names = named({ issue, comments, now });
  const finished = names.length > 0 && names.every((name) => done.has(name));
  const ahead = all.length > 0 && isAhead(all.at(-1), now);
  if (ahead && !finished) return leave("its time is ahead");
  if (!finished && all.length && notes.filter((body) => times(body).includes(all.at(-1))).some(wakes)) {
    if (!isOverdue(all.at(-1), now)) return leave("its time has passed, which brings somebody by itself");
    return deskFollows({ issue, comments }) ? leave("Desk follows what it waits for") : judgeOverdue({ mine, labelled, guessed, claim, due: all.at(-1), now });
  }
  if (!finished && deskFollows({ issue, comments })) return leave("Desk follows what it waits for");
  const told = new Set(mine.flatMap(({ body }) => body?.match(FINISHED)?.[1].split(" ") ?? []));
  const asks = mine.filter((c) => c.body?.includes(NO_TIME) && c.created_at >= labelled);
  // Once for what has finished, whoever puts which time beside it afterwards. Three times for no time, at least a day apart.
  if (finished ? names.every((name) => told.has(name)) : asks.length >= ASKS.length || asks.some((c) => isAhead(nextAsk(c), now))) return leave("a look has been asked for");
  if (Date.parse(now) - Date.parse(labelled) < GRACE_MS) return leave("the label has only just gone on");
  const why = kept(claim, now);
  if (why) return leave(why);
  if (finished) return waitsIn(claim.says).length || prose(claim.says).some((line) => PERSON.test(line) || SAY_SO.test(line) || /\bneeds?\b/i.test(line)) ? leave("its last release may say more") : { act: LOOK, why: "what it waits for has finished", names };
  if (wakes(claim.says ?? "") && times(claim.says).length) return judgeOverdue({ mine, labelled, guessed, claim, now }); // the release has the only time
  const people = notes.flatMap((body) => prose(body).filter((line) => PERSON.test(line) && !waitsIn(line).length));
  const waits = [issue.body, ...comments.filter((c) => !ours(c) && !isClaim(c) && writes(c)).map(({ body }) => body), claim.says].flatMap(waitsIn);
  return { act: LOOK, why: "no time", waits: [...people.slice(-2), ...waits.slice(-4)], asked: asks.length };
}

const link = (name) => `https://github.com/${name.replace("#", "/issues/")}`;
// A mention here would call somebody a second time.
const quote = (said) => `> ${said.replace(/^(?:[-*+]|\d+[.)]|#+)\s+/, "").slice(0, 400).replace(/@(?=\w)/g, "@\u200b")}`;
/** The first sentence or so of a comment. */
export function opening(body) {
  const text = prose(body).filter((line) => /\w/.test(line) && !/^\s*[|<]/.test(line)).flatMap((line) => line.replace(/\*\*/g, "").split(/(?<=[.!?])\s+/)).map((s) => s.trim());
  let said = "";
  while (text.length && said.length < 80) said = `${said} ${text.shift()}`.trim(); // "From an agent." alone says nothing
  return said;
}
/** The comment. Its time has come already: that is the line the programs read. */
export function comment({ names, waits = [], asked = 0, news, overdue }, now) {
  const why = news
    ? `**Time to look: a comment came in after this wait was written, and it may be what the wait is for.** ${news.html_url}`
    // In turn, because Desk passes over a bot's comment that differs from its last one only in numbers.
    : overdue ? `**Time to look: ${asked % 2 ? "I've asked here before, and the newest time set for this is still one that has gone by" : "the time set here passed hours ago, and nobody has settled the wait since"}.** It was ${overdue}.`
    : names ? `**Time to look: what this says it waits for has finished.** ${names.map(link).join(" and ")} ${names.length > 1 ? "have" : "has"} merged or closed, and the time here may only have been a guess.`
    : `**Time to look: this has the \`waiting\` label, and no time that a program can read, so nothing would bring anybody back to it.** ${ASKS[asked]}`.trim();
  const words = news ? [opening(news.body)].filter(Boolean) : names ? [] : waits;
  const said = words.length ? `\n\nThis is what it says:\n\n${words.map(quote).join("\n>\n")}` : "";
  return `${why}${said}

That doesn't mean it's free, so look before you build: read the newest comments and the last release, which \`gh ouro-pr status <this issue>\` shows, and look for an open pull request that fixes this.${news || overdue ? ` ${OWN_LINE}` : ""}

- **Nothing holds it:** say so, take the label off, and carry on or leave it free.
- **It still waits:** say what for in a comment of your own, such as \`The wait ends when owner/repo#12 merges.\`, with a new time on the next line, in the form below. Don't change the time here: no drain reads it in this comment.

Look again by: ${now.slice(0, 16)}Z

${news ? `${LOOKED}news -->` : overdue ? overdueMark(overdue) : names ? `<!-- waiting-label: finished ${names.join(" ")} -->` : NO_TIME}`;
}

export async function pages(path, read) {
  const all = [];
  for (let page = 1; ; page++) {
    const batch = await read(`${path}${path.includes("?") ? "&" : "?"}per_page=100&page=${page}`);
    if (!Array.isArray(batch)) throw new Error("transient: GitHub's answer was cut off");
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
  // A claim's last sign of life is still to come only while it waits: then it's the time the claim waits until.
  const [, session, until] = (stdout ?? "").match(/^claimed (\S+) since \S+ comment \S+ last-activity (\S+)/) ?? [];
  const says = (stderr ?? "").match(/\bsays:\n([\s\S]*)/)?.[1];
  // It names a release that says something before it reads what. One whose words are missing may say what the issue waits for.
  if (/read what the last release/.test(stderr)) return { state: "unknown", error: "its last release couldn't be read" };
  return { state: state ?? "unknown", says, ...(session && { session, until }), error: state ? undefined : (stderr || "no answer").trim().split("\n").at(-1).slice(0, 200) };
}

/** Posts a comment, once: a try that failed may still have arrived, and the next run sees whether it did. */
export async function post(path, body) {
  const res = await fetch(`https://api.github.com${path}`, { method: "POST", body: JSON.stringify({ body }), headers: { authorization: `Bearer ${process.env.GH_TOKEN}`, accept: "application/vnd.github+json", "content-type": "application/json" } });
  if (!res.ok) throw new Error(`POST ${path}: ${res.status}`);
}

export const publicRepos = async (read) => (await pages(`/orgs/${ORG}/repos?type=public`, read)).filter(({ archived, has_issues: has }) => !archived && has !== false).map(({ full_name: repo }) => repo);
/** Every open issue with the label: judge it, and unless `dry`, ask for the look. */
export async function sweep({ now = new Date().toISOString(), read = gh, write = post, claimOf = claimFrom, dry = false, log = console.log } = {}) {
  const repos = await publicRepos(read);
  const queue = [], rows = [];
  for (const repo of repos) {
    try {
      for (const item of await pages(`/repos/${repo}/issues?state=open&labels=${LABEL}`, read)) if (!item.pull_request) queue.push({ ...item, repo });
    } catch (error) {
      rows.push({ issue: repo, act: LEAVE, why: `couldn't read its issues: ${error.message}`, failed: true });
    }
  }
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
    const guess = judge({ ...facts, labelled: issue.created_at, guessed: true, claim: { state: "free" } });
    if (guess.act === LEAVE) return guess;
    const labelled = (await pages(`${path}/events`, read)).filter(({ event, label }) => event === "labeled" && label?.name?.toLowerCase() === LABEL).at(-1)?.created_at;
    if (!labelled) return { act: LEAVE, why: "when the label went on couldn't be read", failed: true };
    const again = judge({ ...facts, labelled, claim: { state: "free" } });
    if (again.act === LEAVE) return again;
    if (left <= 0) return { act: LEAVE, why: NEXT_RUN };
    const got = judge({ ...facts, labelled, claim: await claimOf(issue.repo, issue.number) });
    if (got.act === LEAVE || dry) return got;
    if (left-- <= 0) return { act: LEAVE, why: NEXT_RUN };
    const fresh = await read(path);
    if (fresh.state !== "open" || fresh.updated_at !== issue.updated_at) return { act: LEAVE, why: "it changed while this was reading it" };
    await write(`${path}/comments`, comment(got, now));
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
  const warn = (text) => console.log(`::warning title=Waiting labels::${text.replace(/\s+/g, " ")}. The next run tries again.`);
  try {
    const failed = (await sweep({ dry: process.argv.includes("--dry-run") })).filter((row) => row.failed);
    if (failed.length) warn(`Couldn't read or write ${failed.map(({ issue }) => issue).join(", ")}`);
  } catch (error) {
    // A red run emails a person, so it's only red for what the next run can't get past.
    if (!/fetch failed|rate limit|\b(403|429|5\d\d)\b|transient/i.test(error.message)) throw error;
    warn(`Couldn't read the repositories: ${error.message}`);
  }
}
