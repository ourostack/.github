#!/usr/bin/env node
// Asks whoever holds an issue only to wait on it to look again, once somebody else has commented there since. Otherwise an early answer
// does nothing until the time in the wait: ourostack/ouroboros#5867 was answered at 01:02 UTC on 2 January 2027 and held until 08:27.
//
//   node tools/waiting-label/answered.mjs --dry-run   print what it would do
//   node tools/waiting-label/answered.mjs             do it, in every public repository of ourostack
//
// It only comments. The claim, its wait and its time stay as they are, because the new comment may be a stop as well as an answer.
// It starts from the newest comments, because without one there is nothing to ask about. `gh ouro-pr status` says who has an issue and
// whether they're only waiting: a claim whose last sign of life is still to come waits until then. One that is being built has none.
import { pathToFileURL } from "node:url";
import { gh } from "../pr-clock/pr-clock.mjs";
import { ANSWERED, AUTOMATIC, claimFrom, isBot, LEAVE, LOOK, MAX_WRITES, NEWS_AFTER_MS, opening, ours, OWN_LINE, pages, post, publicRepos, times, unfenced, writes } from "./waiting-label.mjs";

const HOUR_MS = 3_600_000, DAY_MS = 24 * HOUR_MS;
const BACK_MS = 30 * HOUR_MS; // a comment that has to wait for tomorrow's ask is still found then, and so is one that came while runs failed
const A_DAY = 2; // asks: the first comment often only says who to ask. More could go on for ever with a holder who answers each in a comment.
const BATCH = 15; // issues in one query
const COMMENTS = 100, CLAIMS = 100; // the newest of an issue that one query reads

// A marker counts on a line of its own. One that is quoted or shown in code is somebody talking about it.
const marker = (body, form) => unfenced(body).map((line) => line.match(form)?.[1]).find((found) => found !== undefined);
const claimOf = (body) => marker(body, /^\s*<!-- ouro-claim: ([\w.-]+) -->\s*$/);
const noteOf = (body) => marker(body, /^\s*<!-- ouro-drain-status: ([\w.-]+) -->\s*$/);
const ownWords = (body) => marker(body, /^\s*<!-- (ouro-claim(?:-release)?: [\w.-]+|ouro-drain-status) -->\s*$/) !== undefined;
/** Whether a comment may be somebody's answer. Agents share one account, so only its markers tell a drain's own notes from one. */
const mayAnswer = (c) => writes(c) && !isBot(c) && !ownWords(c.body) && !AUTOMATIC.test(c.body ?? "");
const isAsk = (c) => ours(c) && c.body?.includes(ANSWERED);
const newest = (dates) => dates.filter(Boolean).sort().at(-1);
const isAhead = (time, now) => Date.parse(time) > Date.parse(now);

/** What a text says it waits for, without what changes nothing: bold type, spaces, and times that have passed. */
const waitIn = (body, now) => JSON.stringify([[...new Set(times(body).filter((time) => isAhead(time, now)))].sort(),
  unfenced(body).map((line) => line.replace(/\*\*/g, "").trim()).filter((line) => /^(?:[-*+] )?(?:waiting (?:for|on)|blocked|blocker|checked)\b/i.test(line))]);
/** When the wait that `session`'s claims give now was written. `texts` are all they have said, oldest first where the times are the same: which
 * `claim`, `at` when, and the `body`, or null where GitHub no longer gives it. A renewal, or a change to the rest of the text, isn't a new wait, so
 * it can't hide an answer that nobody has read. A new time, reason or `Checked:` line is one. */
export function waitWritten(texts, session, now) {
  const last = new Map(), lost = new Map(); // by claim: its newest wait, and since when its words are missing
  let since;
  for (const { claim, body, at } of texts.filter((text) => text.body === null || claimOf(text.body) === session).sort((a, b) => a.at.localeCompare(b.at))) {
    if (body === null) { if (!lost.has(claim)) lost.set(claim, at); continue; }
    const from = lost.get(claim) ?? at; // the same wait may have stood in the missing words
    lost.delete(claim);
    if (!times(body).some((time) => isAhead(time, now))) continue;
    const wait = waitIn(body, now);
    if (![...last.values()].includes(wait)) since = newest([since, from]);
    last.set(claim, wait);
  }
  return since;
}

/** What a claim's holder hasn't been asked about yet: the comments since they wrote what they wait for, and since the last ask. */
export function unheard({ comments, texts, session, now }) {
  const written = waitWritten(texts, session, now);
  if (!written) return { why: "when its wait was written couldn't be found" };
  const asks = comments.filter(isAsk).map((c) => c.created_at).sort();
  const since = Math.max(Date.parse(written) + NEWS_AFTER_MS, Date.parse(asks.at(-1) ?? 0));
  // A worker has the name of the drain that started it in front of its own.
  const theirs = (note) => note !== undefined && (note === session || session.startsWith(`${note}-`));
  const answers = comments.filter((c) => mayAnswer(c) && !theirs(noteOf(c.body)) && Date.parse(c.created_at) > since);
  if (!answers.length) return { why: asks.at(-1) > written ? "a look has been asked for" : "nobody else has commented since" };
  const today = asks.filter((at) => Date.parse(now) - Date.parse(at) < DAY_MS).length;
  return today >= A_DAY ? { why: "it was asked about twice within a day, so the next ask waits" } : { answer: answers.at(-1), asked: asks.length };
}

// A link to a branch in a comment can keep a claim alive, and a number links the issue it names. So neither is repeated.
const plain = (text) => text.replace(/\[([^\]]*)\]\([^)]*\)/g, "$1").replace(/https?:\/\/\S+/gi, "(link)").replace(/[@#](?=\w)|\bGH-(?=\d)/gi, "$&\u200b").replace(/[<>]/g, "").slice(0, 400);
export function request({ answer, asked, session }, issue) {
  const said = plain(opening(answer.body));
  return `**Time to look, \`${session}\`: somebody has commented since you wrote what this waits for, and it may be the answer.** ${answer.html_url}${asked ? " I've asked here before, and this one is newer." : ""}${said ? `\n\n> ${said}` : ""}

Read that comment and the ones around it. ${OWN_LINE}

- **It settles the wait:** renew your claim with \`gh ouro-pr claim ${issue} --as ${session} --renew\`, then take the wait out of it and carry on. Or let the issue go with \`gh ouro-pr release ${issue} "<what is left>" --as ${session}\`.
- **It doesn't:** add a line to your claim, \`Checked: <what you read, and what is still missing>\`. An answer in a new comment isn't enough, because I'd ask about that too.

For anybody else: the claim stands, and this changes nothing about it.

${ANSWERED}`;
}

const login = ({ __typename: type, login: name } = {}) => ({ login: type === "Bot" ? `${name}[bot]` : name, type });
const asRest = (c) => ({ node_id: c.id, body: c.body, created_at: c.createdAt, edited_at: c.lastEditedAt ?? c.createdAt, html_url: c.url, author_association: c.authorAssociation, user: login(c.author ?? undefined) });
/** Each issue with its comments and its claims kept in git. Asking for those by `ref` gives nothing, as if there were none: GitHub shows that only for branches and tags. */
async function details(repo, numbers, ask) {
  const [owner, name] = repo.split("/").map((part) => JSON.stringify(part));
  const query = `query{repository(owner:${owner},name:${name}){${numbers.map((n) => `i${n}:issue(number:${n}){number state url updatedAt comments(last:${COMMENTS}){totalCount nodes{id body createdAt lastEditedAt url authorAssociation author{__typename login}}}} r${n}:object(expression:"refs/ouro-claims/${n}"){... on Commit{history(first:${CLAIMS}){nodes{oid message committedDate}}}}`).join(" ")}}}`;
  const { data, errors = [] } = await ask(query);
  const got = data?.repository;
  // Without this, a claim that couldn't be read would look like none.
  const unread = (n) => errors.some(({ path }) => !path?.[1] || [`i${n}`, `r${n}`].includes(path[1]));
  return numbers.map((n) => {
    const issue = got?.[`i${n}`];
    if (unread(n) || !Array.isArray(issue?.comments?.nodes)) return { repo, number: n, error: "GitHub didn't give all of it" };
    return { repo, number: n, state: issue.state, url: issue.url, updated_at: issue.updatedAt, more: issue.comments.totalCount > issue.comments.nodes.length,
      comments: issue.comments.nodes.map(asRest), texts: (got[`r${n}`]?.history?.nodes ?? []).toReversed().map(({ oid, message, committedDate }) => ({ claim: message.match(/^ouro-claim says ([0-9a-f]{40})\n/)?.[1] ?? oid, body: message, at: committedDate })) };
  });
}

/** All that the claims in comments have said, as waitWritten takes it. GitHub's list has the text a comment was made with and each later one, newest first. */
async function said(claims, ask) {
  if (!claims.length) return [];
  const { data, errors } = await ask(`query{nodes(ids:${JSON.stringify(claims.map((c) => c.node_id))}){... on IssueComment{userContentEdits(first:100){nodes{editedAt diff}}}}}`);
  if (errors || data?.nodes?.length !== claims.length) throw new Error("transient: GitHub didn't say how its claim was edited");
  return claims.flatMap((c, i) => {
    const edits = data.nodes[i]?.userContentEdits?.nodes ?? [];
    const before = !edits.length && c.edited_at > c.created_at ? [{ diff: null, editedAt: c.created_at }] : edits.toReversed();
    return [...before.map(({ diff, editedAt }) => ({ claim: c.node_id, body: diff ?? null, at: editedAt })), { claim: c.node_id, body: c.body, at: c.edited_at }];
  });
}

export async function sweep({ now = new Date().toISOString(), read = gh, ask = (query) => gh("/graphql", { method: "POST", body: { query } }), write = post, claimOf: whoHas = claimFrom, dry = false, log = console.log } = {}) {
  const from = new Date(Date.parse(now) - BACK_MS).toISOString().replace(/\.\d+Z$/, "Z");
  const rows = [], queue = [];
  const failed = (issue, why) => rows.push({ issue, act: LEAVE, why, failed: true });
  for (const repo of await publicRepos(read)) {
    try {
      const last = new Map(), asked = new Map();
      for (const c of await pages(`/repos/${repo}/issues/comments?since=${from}`, read)) {
        if (!/\/issues\/\d+#/.test(c.html_url) || c.created_at < from) continue; // on a pull request, or only edited since
        const number = Number(c.issue_url.split("/").at(-1)), at = isAsk(c) ? asked : mayAnswer(c) ? last : undefined;
        at?.set(number, newest([at.get(number), c.created_at]));
      }
      const numbers = [...last].filter(([number, at]) => !(asked.get(number) >= at)).map(([number]) => number);
      for (let i = 0; i < numbers.length; i += BATCH) {
        for (const issue of await details(repo, numbers.slice(i, i + BATCH), ask)) issue.error ? failed(`${repo}#${issue.number}`, issue.error) : queue.push(issue);
      }
    } catch (error) {
      failed(repo, `couldn't read its comments: ${error.message}`);
    }
  }
  let left = MAX_WRITES;
  const one = async (issue) => {
    if (issue.state !== "OPEN") return;
    const path = `/repos/${issue.repo}/issues/${issue.number}`;
    const comments = issue.more ? (await pages(`${path}/comments`, read)).map((c) => ({ ...c, edited_at: c.updated_at })) : issue.comments;
    // Asking who has an issue takes many calls, so first see whether any claim on it gives a time to come.
    const claims = comments.filter((c) => writes(c) && claimOf(c.body));
    if (![...claims, ...issue.texts].some(({ body }) => claimOf(body) && times(body).some((time) => isAhead(time, now)))) return;
    const claim = await whoHas(issue.repo, issue.number);
    if (claim.state === "unknown") return { act: LEAVE, why: `who has it couldn't be read: ${claim.error}`, failed: true };
    if (claim.state !== "claimed" || !isAhead(claim.until, now)) return { act: LEAVE, why: claim.state === "claimed" ? "its claim doesn't wait" : "nobody has it" };
    const got = unheard({ comments, texts: [...issue.texts, ...await said(claims.filter((c) => claimOf(c.body) === claim.session), ask)], session: claim.session, now });
    if (!got.answer) return { act: LEAVE, why: got.why };
    const look = { act: LOOK, why: `${claim.session} waits until ${claim.until}, and there's ${got.answer.html_url}` };
    if (dry) return look;
    if (left-- <= 0) return { act: LEAVE, why: "this run has asked often enough, so the next one does it" };
    const fresh = await read(path);
    if (fresh.state !== "open" || fresh.updated_at !== issue.updated_at) return { act: LEAVE, why: "it changed while this was reading it" };
    await write(`${path}/comments`, request({ ...got, session: claim.session }, issue.url));
    return look;
  };
  await Promise.all(Array.from({ length: 4 }, async () => {
    for (let issue; (issue = queue.shift());) {
      const got = await one(issue).catch((error) => ({ act: LEAVE, why: `couldn't read or write it: ${error.message}`, failed: true }));
      if (got) rows.push({ issue: `${issue.repo}#${issue.number}`, ...got });
    }
  }));
  for (const act of [LOOK, LEAVE]) {
    const these = rows.filter((row) => row.act === act).sort((a, b) => a.why.localeCompare(b.why) || a.issue.localeCompare(b.issue));
    log(`## ${act === LEAVE ? "Claims left alone" : dry ? "Would ask the holder to look" : "Asked the holder to look"}: ${these.length}\n\n${these.map(({ issue, why }) => `- ${issue}: ${why}`).join("\n")}\n`);
  }
  return rows;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const warn = (text) => console.log(`::warning title=Answered waits::${text.replace(/\s+/g, " ")}. The next run tries again.`);
  try {
    const failed = (await sweep({ dry: process.argv.includes("--dry-run") })).filter((row) => row.failed);
    if (failed.length) warn(`Couldn't read or write ${failed.map(({ issue }) => issue).join(", ")}`);
  } catch (error) {
    // A red run emails a person, so it's only red for what the next run can't get past.
    if (!/fetch failed|rate limit|\b(403|429|5\d\d)\b|transient/i.test(error.message)) throw error;
    warn(`Couldn't read the repositories: ${error.message}`);
  }
}
