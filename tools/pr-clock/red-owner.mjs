// Who has a red main: read from the repository's own open issue about it, one titled "main is red" or "Main red: ...",
// or labelled fixes-main. No list of owners: agents share one GitHub account, so a claim's marker names the agent, and a
// wait is the "Look again by:" line of agents/keep-the-work-moving.md, rule 5.

export const NOBODY = "**Nobody has it**";
const UNREAD = "could not read its issues";
const LAPSE = 2 * 60 * 60 * 1000; // a claim with no push for this long has lapsed, as `gh ouro-pr claim` reads it
export const UNSTARTED_MS = 30 * 60 * 1000; // how long a claim whose worker has yet to start keeps an issue from others, as unstarted_seconds in tools/ouro-pr/ouro-pr.sh
const UNSTARTED = /^(?:Claimed by [\w.-]+: b|B)eing handed to a worker, which has yet to say it has started\./; // $not_begun there
const ARI = "arimendelow";
const WRITERS = ["OWNER", "MEMBER", "COLLABORATOR"];

// Whose comments count: people with write access. GitHub hides private org members from a workflow's token and calls them
// CONTRIBUTOR or NONE, so the account every agent here writes from is also known by name.
export const mayDecide = (comment) => WRITERS.includes(comment.authorAssociation) || comment.author?.login === ARI;

const AGAIN = /^[\s>*_-]*Look again by:[\s*_]*(\d{4}-\d\d-\d\dT[\d:.]+Z)/im;
const REASON = /^(?:blocked(?: by)?|blocker|waiting (?:on|for))(?:[:. ]|$)/i;
const NO_USE = /taking the change out (wouldn't|won't|would not|will not) turn main green/i;

export const aboutRedMain = (issue) => /\bmain is red\b|^main red:/i.test(issue.title) || (issue.labels?.nodes ?? []).some((l) => l.name === "fixes-main");
// The slow-check finder (../red-main/slow-checks.mjs) labels its own issues `priority` so that somebody starts on them soon. Nobody is hitting those,
// and a jump in the merge queue restarts every build, so there the label doesn't count.
export const filedForSlowChecks = (issue) => /^Checks over ten minutes \(/.test(issue.title ?? "");

// A comment's lines outside its code fences: what's in one is an example.
function unfenced(body) {
  let open = "";
  return (body ?? "").split(/\r?\n/).filter((line) => {
    const mark = /^[ \t]{0,3}(`{3,}|~{3,})/.exec(line)?.[1] ?? "";
    if (!open) return !(open = mark);
    if (mark[0] === open[0] && mark.length >= open.length && /^[ \t]*[`~]+[ \t]*$/.test(line)) open = "";
    return false;
  });
}

// From when a wait keeps a claim only by the rules below, as waits_strict_from in tools/ouro-pr/ouro-pr.sh. One written before keeps the time it had.
export const STRICT_FROM = Date.parse("2027-01-03T18:00:00Z");
// The ways to say what the work waits for: `Waiting for #12`, `Blocked by PR #12`, `- Waiting for <link>`. One of the words people use instead counts the same.
const WAITS = String.raw`^(?:[-*+] +)?(?:blocked(?: by| on)?|blocker|waiting (?:for|on)):? +`;
const THING = new RegExp(WAITS + String.raw`(?:(?:the )?(?:issue|pr|pull request|run) )?(?:\[[^\]]*\]\(|<)?(?:https://github\.com/([\w.-]+/[\w.-]+)/(issues|pull|actions/runs)/|([\w.-]+/[\w.-]+)?#)(\d+)(?=$|[\s).,;:>'’])`, "iu");
// A link to a part of a run or a pull request, such as a job or the changed files, names the whole. One to a comment on an issue names no issue to wait for.
const PART_OF = /(https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/(?:actions\/runs\/\d+(?=[/?#])|pull\/\d+(?=\/(?:files|changes|checks|commits)\b)))[/?#][^\s).,;>]*/iu;
const TIMED = new RegExp(WAITS + String.raw`(a (?:release|person|date)|something outside github): *\S`, "iu");

// What one text of a claim says it waits for, until when and what was checked, as comment_jq in tools/ouro-pr/ouro-pr.sh reads it.
function claimWait(body, at) {
  const lines = unfenced(body);
  const why = lines.find((line) => THING.test(line.replace(PART_OF, "$1")) || TIMED.test(line)) ?? lines.find((line) => REASON.test(line)) ?? "";
  const times = lines.map((line) => /^ {0,3}Look again by:[ \t]*(\d{4}-\d\d-\d\d)(?:T(\d\d:\d\d)Z| (\d\d:\d\d)(?:Z| UTC))\s*$/.exec(line)).filter(Boolean).map(([, day, a, b]) => `${day}T${a ?? b}`)
    .map((time) => ({ time, at: Date.parse(`${time}:00Z`) })).filter(({ time, at }) => at && new Date(at).toISOString().startsWith(time)).map(({ at }) => at);
  const [, linked, kind, named, number] = THING.exec(why.replace(PART_OF, "$1")) ?? [];
  const thing = number && { kind: kind?.toLowerCase() === "actions/runs" ? "run" : "issue", repo: (linked ?? named ?? "").toLowerCase(), number: Number(number) };
  return { at, why, until: why && times.length ? Math.max(...times) : 0, thing, counts: Boolean(thing) || TIMED.test(why), checks: lines.filter((line) => /^ {0,3}Checked: *\S/.test(line)) };
}

// The waits in the newest texts of a holder's claims, by the rules of claim_waits in tools/ouro-pr/ouro-pr.sh: the first line names one thing, and
// a later time counts only with a "Checked:" line that wasn't there before.
// A wait from before these rules keeps the time it had for as long as its own two lines stay as they were, whatever else the text says since.
// Adding to a claim can move its notes to a newer claim, so any earlier text with the same lines will do.
// One that is changed after the start keeps its old time, or the new one if that is sooner, until it's taken out.
function keptWaits(claims, own) {
  let most = 0; // the time earned so far: a later one needs a new "Checked:" line, also when it waits for something else
  const checked = new Set(), waits = [], olds = new Set(), lostOld = claims.some((claim) => claim.unsure && claim.at < STRICT_FROM);
  const linesOf = ({ why, until }) => `${why}|${until}`, isOld = (text) => text.at < STRICT_FROM || Boolean(text.until && olds.has(linesOf(text)));
  for (const text of claims.flatMap((claim) => claim.texts.map((one, i, all) => ({ ...one, lost: claim.unsure, next: all[i + 1]?.at, after: all.slice(i + 1) }))).sort((a, b) => a.at - b.at)) {
    const old = isOld(text), fresh = text.checks.some((line) => !checked.has(line));
    const counts = text.counts && !(text.thing && own?.includes(thingKey(text.thing)));
    if (old && text.until) olds.add(linesOf(text));
    if (old) most = Math.max(most, text.until);
    else if (text.until && counts && (!most || text.until <= most || fresh)) most = text.until;
    for (const line of text.checks) checked.add(line);
    let { until, next } = text;
    if (old && text.after.length && !isOld(text.after[0])) {
      const gone = text.after.findIndex((later) => isOld(later) || !later.why), stays = gone < 0 ? text.after : text.after.slice(0, gone);
      until = Math.min(until, ...stays.map((later) => later.until || Infinity));
      next = text.after[gone]?.at;
    }
    // When nobody can read what one of its holder's comments said before the rule, this wait may have stood since then, and keeps its old terms.
    if (!old && lostOld && !text.next && until) waits.push({ at: text.at, why: text.why, until, lasting: true, lost: true, grace: LAPSE });
    // What an earlier text waited for shows only whether the claim still stood when the next one was written.
    if (until && (old || counts)) waits.push({ at: text.at, why: text.why, until: Math.min(until, most), next, lost: text.lost, thing: old ? undefined : text.thing, grace: old ? LAPSE : 0 });
  }
  // Each time is judged by what counted when it was written: a later "Checked:" line doesn't make it count after all.
  // A newer, shorter wait doesn't cut short one from before these rules that still stands.
  return waits.map((one) => (one.next || one.lasting || one.grace ? one : { ...one, until: Math.min(one.until, most) }));
}
export const thingKey = ({ kind, repo, number }) => `${kind} ${repo}#${number}`;

const HANDED = /^Handed on by ([\w.-]+) at ([\dT:-]+Z): /;
const handOn = (line) => { const found = HANDED.exec(line); return found && Date.parse(found[2]) ? found : null; };
const claimMarks = (lines) => lines.map((line) => /^\s*<!-- ouro-claim(-release)?: ([\w.-]+) -->\s*$/.exec(line)).filter(Boolean);

// A comment's lines with when each was said. A hand-on written into the claim was said when it was made, and so were the words after it.
function datedLines({ body, createdAt, updatedAt }) {
  const lines = unfenced(body), marks = claimMarks(lines);
  const created = Date.parse(createdAt), edited = Date.parse(updatedAt ?? createdAt);
  let at = created;
  return lines.map((line) => {
    const by = marks.length === 1 && !marks[0][1] ? handOn(line) : null;
    if (by) at = Math.max(created, Math.min(Date.parse(by[2]), edited));
    return { line, at, by: by?.[1] };
  });
}

// The earlier texts of an edited comment, oldest first. GitHub lists the text it was made with too, and the newest is its body.
const editsOf = ({ userContentEdits }) => (userContentEdits?.nodes ?? []).filter((edit) => edit.editedAt).sort((a, b) => Date.parse(a.editedAt) - Date.parse(b.editedAt))
  .slice(0, -1).map((edit) => ({ body: edit.diff ?? "", at: edit.editedAt }));

// When a claim was last edited, if GitHub didn't give every text it had before that. At 100 it may have left some out.
const unsureOf = ({ was, createdAt, updatedAt, userContentEdits: edits }) => (!was && Date.parse(updatedAt ?? createdAt) > Date.parse(createdAt)
  && (!whole(edits) || !edits.nodes.length) ? Date.parse(updatedAt) : null);
// Whether GitHub gave every edit it counts, with the words of each. Anything less may leave out what kept a claim.
const whole = (edits) => Array.isArray(edits?.nodes) && edits.nodes.length < 100 && edits.totalCount === edits.nodes.length && edits.nodes.every((edit) => edit?.editedAt && edit.diff != null);
// An answer that is no list is a failed read, not one that says there is nothing.
// Nor is one whose entries lack a field these readings rest on.
const listed = (got, fits = () => true) => { if (!Array.isArray(got) || !got.every((one) => one && fits(one))) throw new Error("GitHub gave no whole list"); return got; };
const dated = (time) => Number.isFinite(Date.parse(time));

// What a comment does to the claim. One its holder handed on by editing it (`gh ouro-pr release --to`) is the first holder's
// claim, and then a hand-on at each time it names, but never after its last edit.
function claimsIn(comment) {
  const { body, createdAt } = comment;
  const at = Date.parse(createdAt), login = comment.author?.login;
  const from = /^Taken over by \S+ from ([\w.-]+): /.exec(body)?.[1];
  const lines = unfenced(body);
  const marks = claimMarks(lines).map(([, release, session], _, all) => ({ release, session, from, at, login, unsure: unsureOf(comment),
    texts: all.length === 1 && !release ? [...(comment.was ?? editsOf(comment)), { body, at: comment.updatedAt ?? createdAt }].map((text, i, { length }) => ({ ...claimWait(text.body, Date.parse(text.at)), newest: i === length - 1 })) : [],
    unstarted: all.length === 1 && !release && lines.some((line) => UNSTARTED.test(line)) }));
  const handed = datedLines(comment).filter((line) => line.by);
  if (!handed.length) return marks;
  return [{ ...marks[0], session: handed[0].by, texts: [], unstarted: false }, ...handed.map(({ by, at: when }, i) => ({ ...marks[0], session: handed[i + 1]?.by ?? marks[0].session, by,
    at: when, texts: i === handed.length - 1 ? marks[0].texts.filter((text) => text.at >= when) : [], unstarted: i === handed.length - 1 && marks[0].unstarted }))];
}

// The claims `gh ouro-pr` keeps as commits in refs/ouro-claims/<issue> (commit_claims in tools/ouro-pr/ouro-pr.sh), over REST: GraphQL gives no more
// than the newest 100, and a claim can be older, because each new text for it is a commit too. Read every page: a full one may have another after it.
export const COMMITS_PAGE = 100;
export const claimsPath = (repo, issue, page) => `/repos/${repo}/commits?sha=refs/ouro-claims/${issue}&per_page=${COMMITS_PAGE}&page=${page}`;

async function claimCommits(repo, issue, rest) {
  const commits = [];
  for (let page = 1; ; page++) {
    let got;
    try {
      got = await rest(claimsPath(repo, issue, page));
    } catch (err) {
      // No such ref, or a repository without commits. Any other failure isn't "no claims".
      if (page === 1 && /^GET \S+: (404|409) /.test(err.message)) return [];
      throw err;
    }
    commits.push(...listed(got, (c) => c.sha && typeof c.commit?.message === "string" && dated(c.commit.committer?.date)));
    if (!commits.length) throw new Error(`no claim came for ${repo}#${issue}`); // there is a ref, so there is a commit
    if (got.length < COMMITS_PAGE) return commits;
  }
}

// Comments of those commits, which come newest first, with every earlier text as an edit.
export function keptClaims(commits) {
  let kept = [];
  for (const { sha, commit, author } of commits.toReversed()) {
    const { message, committer: { date } } = commit;
    const [, does, on, text = ""] = /^ouro-claim (says|withdraws) ([0-9a-f]{40})(?:\n([\s\S]*))?$/.exec(message) ?? [];
    if (does === "withdraws") kept = kept.filter((c) => c.sha !== on);
    else if (does) kept = kept.map((c) => (c.sha === on ? { ...c, body: text, updatedAt: date, was: [...c.was, { body: c.body, at: c.updatedAt }], userContentEdits: { nodes: [...c.userContentEdits.nodes, { diff: c.body }] } } : c));
    else kept.push({ sha, body: message, createdAt: date, updatedAt: date, authorAssociation: "MEMBER", author: { login: author?.login ?? commit.author?.name }, was: [], userContentEdits: { nodes: [] } });
  }
  return kept;
}

export const inOrder = (comments) => comments.toSorted((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt));

// The claim that stands, by the rules of claim_status in tools/ouro-pr/ouro-pr.sh: the first one stands until its own
// session releases it or hands it on, a takeover names it, or another claim comes after the lapse. `waits` is what each of its texts said it waits for
// and may have kept it, `wait` the one it says now that lasts longest once `ended` says when each thing they name ended (null when that couldn't be read), and `unstarted` since when it has been for a worker who has yet to start, or null once one has.
export function claimOn(comments, ended = new Map(), own = []) {
  const { held } = replay(comments);
  if (!held) return null;
  const waits = keptWaits(held.claims, own);
  // Each sign that it stood after it was made: from when, to when, and `maybe` when what it rests on couldn't be read.
  const signs = waits.map((one) => {
    const end = one.thing && ended.get(thingKey(one.thing)), early = end != null && end < one.until, until = early ? end : one.until;
    const grace = early || end === null ? LAPSE : one.grace; // what it waited for can end early, and its worker then has two hours to go on
    return { at: one.at, to: Math.min(until + grace, one.next ?? Infinity), maybe: end === null || Boolean(one.lost), wait: one.next ? null : { why: one.why, until, grace } };
  });
  for (const { unsure } of held.claims) if (unsure) signs.push({ at: held.since, to: unsure, maybe: true });
  const wait = signs.filter((sign) => sign.wait && !sign.maybe).map((sign) => sign.wait).sort((a, b) => b.until + b.grace - a.until - a.grace)[0] ?? null;
  return { session: held.session, at: held.at, since: held.since, wait, waits, signs, unstarted: held.unstarted };
}

// Each claim that its own session released, oldest first: who had it, from when to when, the account that released it, and `unstarted` as in claimOn.
export const releasedClaims = (comments) => replay(comments).released;

function replay(comments) {
  let held = null;
  const released = [];
  const all = comments.flatMap(claimsIn).sort((a, b) => a.at - b.at || Boolean(a.by) - Boolean(b.by));
  for (const event of all) {
    const { release, session, from, by, at } = event;
    if (release) {
      if (held?.session !== session) continue;
      released.push({ session, since: held.since, at, login: event.login, unstarted: held.unstarted });
      held = null;
    }
    else if (by ? by === held?.session : !held || held.session === session || at - held.at > LAPSE || from === held.session) {
      const mine = !by && held?.session === session, same = mine && at - held.at <= LAPSE;
      const unstarted = event.unstarted && (!same || held.unstarted) ? (same ? held.unstarted : at) : null;
      held = { session, at, since: mine ? held.since : at, unstarted, claims: [...(mine ? held.claims : []), event] };
    }
  }
  return { held, released };
}

const ENDS = "\\s\\p{Z}\\p{Cc}\\p{Cf}<>\\[\\]\"?#`*~^:|\\\\";
const TREE = new RegExp(`^([\\w.\\-]+/[\\w.\\-]+)/tree/((?:[^()${ENDS}]|\\([^()${ENDS}]*\\))+)`, "u");
// What Git allows after refs/heads/, as `git check-ref-format` does.
const isBranch = (name) => !/^$|^\/|\/$|\/\/|(^|\/)\.|\.(lock)?$|\.lock\/|\.\.|@\{|[\0- \x7f~^:?*[\\]/.test(name);

// The links to branches of `repository` said since the claim's holder took the issue, each as every name it may mean,
// longest first. The rules are those of comment_events and issue_events in tools/ouro-pr/ouro-pr.sh, and both run
// tools/ouro-pr/test/linked-branches.json.
const textsOf = (comment) => [comment.body ?? "", ...(comment.was ?? editsOf(comment)).map(({ body }) => body)];

// The pull requests of `repository` that `session`'s claims since then have named as their work, also in an earlier text: one whose own
// description no longer names the issue still counts.
export function namedPulls(comments, { since, session }, repository) {
  const lines = comments.filter((comment) => mayDecide(comment) && Date.parse(comment.createdAt) >= since && claimMarks(unfenced(comment.body ?? "")).some(([, release, by]) => !release && by === session)).flatMap(textsOf).flatMap(unfenced)
    .filter((line) => /^(?:pull request|pr):? (?:#\d+|https:\/\/github\.com\/[^ ]+\/pull\/\d+)/i.test(line));
  return [...new Set(lines.flatMap((line) => [...line.matchAll(/(?:https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/pull\/|(?:^|[ (])#)(\d+)/g)])
    .filter(([, repo]) => !repo || repo.toLowerCase() === repository.toLowerCase()).map(([, , number]) => Number(number)))];
}

export function linkedBranches(comments, since, repository) {
  const links = new Map();
  for (const comment of comments.filter(mayDecide)) {
    // A link that was edited away counted while it was there, so the earlier texts are read too.
    const earlier = Date.parse(comment.createdAt) >= since ? (comment.was ?? editsOf(comment)).flatMap(({ body }) => unfenced(body)) : [];
    const lines = [...datedLines(comment).filter(({ at }) => at >= since).map(({ line }) => line), ...earlier];
    for (const rest of lines.flatMap((line) => line.split("https://github.com/").slice(1))) {
      const [, repo, linked] = TREE.exec(rest) ?? [];
      if (repo?.toLowerCase() !== repository.toLowerCase() || links.has(linked)) continue;
      const names = [];
      for (let i = linked.length; i > 0; i--) {
        if (!/^[._]*($|[/,;!('‘’“”…–—]|%2f)/i.test(linked.slice(i))) continue;
        try { names.push(decodeURIComponent(linked.slice(0, i))); } catch { /* not a branch's name */ }
      }
      links.set(linked, names.filter(isBranch));
    }
  }
  return [...links.values()];
}

const plain = (text) => text.replace(/\|/g, "\\|").replace(/<!--.*?-->/g, "").replace(/\s+/g, " ").trim();

const short = (text) => (text.length > 240 ? `${text.slice(0, 239)}…` : text);

// The newest wait on the issue: until when, what for and who looks, and how many times it was moved. A wait is moved by
// editing its line or by a later comment, so every version of every comment counts.
export function waitOn(comments) {
  const at = comments.findLastIndex((c) => AGAIN.test(c.body));
  if (at < 0) return null;
  const versions = comments.flatMap((c) => [...(c.userContentEdits?.nodes ?? []).map((e) => e.diff ?? ""), c.body]);
  const times = new Set(versions.map((v) => AGAIN.exec(v)?.[1]).filter(Boolean).map((t) => Date.parse(t)));
  const { body } = comments[at];
  const until = AGAIN.exec(body);
  const said = body.slice(until.index + until[0].length).split("\n").slice(1);
  const end = said.findIndex((line) => !line.trim());
  // The first sentence of each line: what it waits for, then who looks.
  const why = plain((end < 0 ? said : said.slice(0, end)).map((line) => /^.*?[.!?](?=\s|$)/.exec(line.trim())?.[0] ?? line.trim()).join(" "));
  return { until: until[1], why: short(why), moves: times.size - 1 };
}

// A claim's last sign of life. A push, or a wait written on the claim, counts only while the claim stands, as in claim_status in tools/ouro-pr/ouro-pr.sh: one that comes after it has
// run out is often somebody else's, and only a claim brings it back. It surely stands until `sure`, and until `may` if what couldn't be read kept it; `unknown` is between them.
export function lastActive(claim, pushes = [], now = Infinity) {
  let at = claim.at, sure = at + LAPSE, may = sure, wait = null;
  const signs = [...pushes.filter((p) => p.more || p.at > claim.at).map((push) => (push.more ? { at: 0, to: push.at + LAPSE, maybe: true } : { at: push.at, to: push.at + LAPSE, push })), ...claim.signs]
    .sort((a, b) => a.at - b.at);
  for (const sign of signs) {
    // A wait written before the rule keeps what it had, even when the claim had run out by then.
    const early = !sign.push && sign.at < STRICT_FROM;
    if (sign.at <= may || early) may = Math.max(may, sign.to);
    if (sign.maybe || (sign.at > sure && !early)) continue;
    if (sign.push) at = sign.at;
    if (sign.wait && !(wait && wait.until + wait.grace >= sign.to)) wait = sign.wait;
    sure = Math.max(sure, sign.to);
  }
  return { at, wait, live: now <= sure, unknown: now > sure && now <= may };
}

// One line for the board. `pushedAt(issue)` gives the pushes to open pull requests for the issue, and to branches
// linked on it, as { at } in milliseconds, with { at, more: true } when there may be some before that. `unread(issue)` says whether some of those couldn't be read: then a claim that looks lapsed may be live.
// A main can be red for several faults, each with its own issue, and whoever has one of them doesn't have the others (on
// 31 December that hid one for over an hour). So an issue nobody has is named first, unless its last holder is on another.
export function whoHas(issues, now, pushedAt = () => [], unread = () => false) {
  const free = [], has = [], maybe = [], waits = [];
  for (const issue of issues) {
    const link = `[#${issue.number}](${issue.url})`;
    const comments = [{ body: issue.body, createdAt: issue.createdAt, authorAssociation: issue.authorAssociation, author: issue.author, userContentEdits: issue.userContentEdits }, ...(issue.comments?.nodes ?? [])]
      .filter(mayDecide).map((c) => ({ ...c, body: c.body ?? "" }));
    const claim = claimOn(comments, issue.ended, issue.own);
    const held = (how) => has.push({ session: claim.session, line: `\`${claim.session}\` has it${how}` });
    const active = claim && lastActive(claim, pushedAt(issue) ?? [], Date.parse(now));
    if (active?.wait && Date.parse(now) <= active.wait.until + active.wait.grace) {
      const when = new Date(active.wait.until).toISOString().slice(0, 16).replace("T", " ");
      held(`, ${active.wait.until > Date.parse(now) ? "waiting until" : "and was to look again by"} ${when} UTC: ${link}. ${short(plain(active.wait.why))}`);
      continue;
    }
    if (claim && Date.parse(now) - active.at <= LAPSE) { held(`: ${link}`); continue; }
    if (claim && (active.unknown || unread(issue))) { maybe.push(claim.session); continue; }
    // A claim's own time keeps only the claim, and that is judged above.
    const wait = waitOn(comments.filter((c) => !claimMarks(unfenced(c.body)).some(([, release]) => !release)));
    const why = !wait ? null : Date.parse(wait.until) <= Date.parse(now) ? ". Its wait ran out" : wait.moves > 1 && !comments.some((c) => NO_USE.test(c.body)) ? `. Its wait was moved ${wait.moves} times` : "";
    if (why === "") waits.push(`Waiting until ${wait.until.slice(0, 16).replace("T", " ")} UTC: ${link}${wait.why ? `. ${wait.why}` : ""}`);
    else free.push({ session: claim?.session, line: `${NOBODY}${claim ? `. \`${claim.session}\` stopped` : why ?? ""}: ${link}` });
  }
  const isOn = (session) => has.some((h) => h.session === session);
  const nobody = free.find((f) => !f.session || !isOn(f.session));
  const unknown = maybe.some((session) => !isOn(session)) ? [UNREAD] : [];
  const others = [...has.map((h) => h.line), ...unknown, ...waits];
  if (nobody && others.length) return `${nobody.line}. Another fault: ${others[0]}`;
  if (has.length && unknown.length) return `${others[0]}. Another fault: ${UNREAD}`;
  return nobody?.line ?? others[0] ?? NOBODY;
}

const KEEPER = "ouro-merge-keeper[bot]";
const TEXT = "body createdAt updatedAt authorAssociation author{login} userContentEdits(first:100){totalCount nodes{diff editedAt}}";

// The words and forms by which a pull request names an issue, as gh ouro-pr counts them (open_pr_pushes in tools/ouro-pr/ouro-pr.sh).
const namesIssue = (full, number) => {
  const repo = full.replaceAll(".", "\\.");
  return new RegExp(`\\b(close[sd]?|fix(e[sd])?|resolve[sd]?|refs|relates[ \\t]+to|part[ \\t]+of)(:[ \\t]*|[ \\t]+)((${repo})?#|https://github\\.com/${repo}/issues/)${number}(?!\\d)`, "i");
};

// Reads the issues about each public red main, and leaves the answer on it as `who`. `rest` reads a REST path. A main
// whose issues can't be read says so: that isn't the same as nobody.
export async function findOwners(mains, prs, now, run, rest, log = console.error) {
  for (const main of mains) {
    const full = main.repository.nameWithOwner;
    const [owner, name] = full.split("/").map((s) => JSON.stringify(s));
    try {
      const list = (await run(`query{repository(owner:${owner},name:${name}){${["recent:issues(states:OPEN,", 'labelled:issues(states:OPEN,labels:["fixes-main"],'].map((q) => `${q}first:100,orderBy:{field:CREATED_AT,direction:DESC}){nodes{number title labels(first:20){nodes{name}}}}`).join(" ")}}}`))?.repository;
      if (!list) throw new Error("no answer");
      const numbers = [...new Set([...list.labelled.nodes, ...list.recent.nodes].filter(aboutRedMain).map((i) => i.number))].slice(0, 5);
      const issues = [];
      const pushes = new Map();
      const unread = new Set();
      // When somebody last pushed to a branch, or undefined. One that can't be read is said, and leaves the rest to be read. The merge keeper
      // updates branches by itself, so its pushes don't count, as in gh ouro-pr (worked_jq). A full page of them leaves the worker's unknown.
      const active = async (number, repo, ref, until = Infinity) => { // `until`: when its pull request closed, because what came to the branch after that isn't its own
        try {
          const all = listed(await rest(`/repos/${repo}/activity?ref=${encodeURIComponent(`refs/heads/${ref}`)}&per_page=100`), (a) => dated(a.timestamp) && typeof a.activity_type === "string");
          const at = all.filter((a) => a.activity_type !== "branch_deletion" && a.actor?.login !== KEEPER && !(Date.parse(a.timestamp) > until)).map((a) => a.timestamp);
          const more = all.length >= 100 ? [{ at: Date.parse(all.at(-1).timestamp), more: true }] : [];
          pushes.set(number, [...(pushes.get(number) ?? []), ...at.map((time) => ({ at: Date.parse(time) })), ...more]);
          return at[0];
        } catch (err) {
          log(`could not read the pushes to ${ref} for ${full}#${number}: ${err.message}`);
          unread.add(number);
        }
      };
      const recent = (at) => Date.parse(now) - Date.parse(at) <= LAPSE;
      for (const number of numbers) {
        const said100 = (more = "") => run(`query{repository(owner:${owner},name:${name}){issue(number:${number}){number url ${TEXT} comments(last:100${more}){totalCount pageInfo{hasPreviousPage startCursor} nodes{${TEXT}}}}}}`).then((got) => got?.repository?.issue);
        const issue = await said100();
        if (!issue) throw new Error(`#${number} has no answer`);
        // A claim can be older than the last hundred comments.
        for (let page = issue.comments; page?.pageInfo?.hasPreviousPage;) {
          page = (await said100(`,before:${JSON.stringify(page.pageInfo.startCursor)}`))?.comments;
          issue.comments.nodes = [...listed(page?.nodes), ...issue.comments.nodes];
        }
        if (issue.comments?.totalCount !== undefined && issue.comments.totalCount !== issue.comments.nodes?.length) throw new Error(`not every comment on #${number} came`);
        const comments = inOrder([...listed(issue.comments?.nodes, (c) => typeof c.body === "string" && dated(c.createdAt) && (c.updatedAt === undefined || dated(c.updatedAt))), ...keptClaims(await claimCommits(full, number, rest))]);
        const said = [issue, ...comments].filter(mayDecide).map((c) => ({ ...c, body: c.body ?? "" }));
        // When each thing the claim waits for ended. One that can't be read leaves the claim unknown, and the issue itself is nothing to wait for.
        const ended = new Map(), own = ["", full.toLowerCase()].map((repo) => thingKey({ kind: "issue", repo, number }));
        const first = claimOn(said, undefined, own);
        for (const { thing, until } of first?.waits ?? []) {
          if (!thing || ended.has(thingKey(thing)) || (Date.parse(now) > until && Date.parse(now) - first.at <= LAPSE)) continue;
          const repo = thing.repo || full.toLowerCase();
          try {
            const found = await rest(`/repos/${repo}/${thing.kind === "run" ? "actions/runs" : "issues"}/${thing.number}`);
            const end = thing.kind === "run" ? found.status === "completed" && found.updated_at : found.state === "closed" && found.closed_at;
            if (!["open", "closed"].includes(found.state) && !found.status) throw new Error("no state");
            ended.set(thingKey(thing), end ? Date.parse(end) : undefined);
          } catch (err) {
            log(`could not read what the claim on ${full}#${number} waits for: ${err.message}`);
            ended.set(thingKey(thing), null);
          }
        }
        issues.push({ ...issue, ended, own, comments: { nodes: comments } });
        for (const pr of prs.filter((p) => p.repository?.nameWithOwner === full && p.headRepository?.nameWithOwner?.toLowerCase() === full.toLowerCase() && namesIssue(full, number).test(p.body ?? ""))) {
          await active(number, pr.headRepository.nameWithOwner, pr.headRefName);
        }
        // Linked branches are read only for a claim that would otherwise have lapsed.
        const claim = claimOn(said, ended, own);
        if (!claim || lastActive(claim, pushes.get(number), Date.parse(now)).live) continue;
        const seen = new Map(), permissions = new Map(), links = [];
        for (const comment of comments) {
          // What GitHub doesn't give of a comment's earlier texts may have had a link, which matters no longer than two hours after the edit.
          const lost = mayDecide(comment) && Date.parse(comment.createdAt) >= claim.since && unsureOf(comment);
          if (lost) pushes.set(number, [...(pushes.get(number) ?? []), { at: lost, more: true }]);
          const found = linkedBranches([comment], claim.since, full);
          if (!found.length) continue;
          if (comment.sha) { links.push(...found); continue; }
          const login = comment.author?.login;
          if (!login) { unread.add(number); continue; }
          if (!permissions.has(login)) {
            try {
              permissions.set(login, (await rest(`/repos/${full}/collaborators/${encodeURIComponent(login)}/permission`)).permission);
            } catch (err) {
              log(`could not read ${login}'s permission for ${full}: ${err.message}`);
              permissions.set(login, null);
            }
          }
          const permission = permissions.get(login);
          if (["admin", "maintain", "write"].includes(permission)) links.push(...found);
          else if (!["read", "triage", "none"].includes(permission)) unread.add(number);
        }
        for (const names of links) {
          // The first name with a push recent enough is the link's branch. An older push doesn't settle which name was meant:
          // that branch may be gone, and a shorter name may be the branch now.
          // Git allows no branch under another's name, so a folder of the default branch is none, nor is a part of its name.
          for (const ref of names.filter((name) => !`${name}/`.startsWith(`${main.name}/`) && !`${main.name}/`.startsWith(`${name}/`))) {
            if (!seen.has(ref)) seen.set(ref, await active(number, full, ref));
            if (seen.get(ref) && recent(seen.get(ref))) break;
          }
        }
      }
      // Before a claim is said to have stopped: a push to a pull request that has closed since may have kept it. Its pushes came before it closed, so what a full page leaves out is no newer than its last entry.
      for (const { number, comments, ended, own, ...issue } of issues) {
        const claim = claimOn([issue, ...comments.nodes].filter(mayDecide).map((c) => ({ ...c, body: c.body ?? "" })), ended, own);
        if (!claim || lastActive(claim, pushes.get(number), Date.parse(now)).live) continue;
        try {
          const closed = listed(await rest(`/repos/${full}/pulls?state=closed&sort=updated&direction=desc&per_page=100`), (p) => dated(p.updated_at) && dated(p.closed_at) && "body" in p && "head" in p);
          if (closed.length >= 100) pushes.set(number, [...(pushes.get(number) ?? []), { at: Date.parse(closed.at(-1).updated_at), more: true }]);
          for (const pull of closed.filter((p) => Date.parse(p.closed_at) >= claim.since && p.head?.repo?.full_name?.toLowerCase() === full.toLowerCase() && namesIssue(full, number).test(p.body ?? ""))) {
            await active(number, full, pull.head.ref, Date.parse(pull.closed_at));
          }
          for (const named of namedPulls(comments.nodes, claim, full)) {
            const pull = await rest(`/repos/${full}/pulls/${named}`).catch((err) => { if (!/^GET \S+: 404\b/.test(err.message)) throw err; return "none"; }); // a number can be an issue's
            if (pull !== "none" && !(pull?.head && "closed_at" in pull)) throw new Error(`no answer about #${named}`);
            if (pull === "none" || (pull.closed_at && Date.parse(pull.closed_at) < claim.since) || pull.head?.repo?.full_name?.toLowerCase() !== full.toLowerCase()) continue;
            await active(number, full, pull.head.ref, pull.closed_at ? Date.parse(pull.closed_at) : undefined);
          }
          // One whose description named the issue and no longer does counts until it stopped. Only the issue's timeline still has those.
          const ids = new Map();
          for (let page = 1; ; page++) {
            const events = listed(await rest(`/repos/${full}/issues/${number}/timeline?per_page=100&page=${page}`), ({ event, source }) => typeof event === "string" && (event !== "cross-referenced" || (source?.issue
              && (!source.issue.pull_request || (source.issue.node_id && dated(source.issue.updated_at) && source.issue.repository?.full_name)))));
            for (const { event, source } of events) {
              const from = event === "cross-referenced" && source?.issue;
              if (from?.pull_request && from.repository?.full_name?.toLowerCase() === full.toLowerCase() && Date.parse(from.updated_at) >= claim.since) ids.set(from.node_id, from.updated_at);
            }
            if (events.length < 100) break;
          }
          const texts = ids.size ? (await run(`query{nodes(ids:${JSON.stringify([...ids.keys()].slice(-100))}){... on PullRequest{id body closedAt headRefName headRepository{nameWithOwner} textEdits:userContentEdits(first:100){totalCount nodes{editedAt diff}}}}}`))?.nodes : [];
          if (!Array.isArray(texts)) throw new Error("GitHub gave no list");
          // One GitHub doesn't give, or not with the words of every edit, may have named the issue until it last changed.
          for (const [id, updated] of ids) if (!texts.some((pull) => pull?.id === id && typeof pull.body === "string" && "closedAt" in pull && "headRepository" in pull && pull.headRefName && whole(pull.textEdits))) pushes.set(number, [...(pushes.get(number) ?? []), { at: Date.parse(updated), more: true }]);
          for (const pull of texts.filter((p) => p?.headRepository?.nameWithOwner?.toLowerCase() === full.toLowerCase() && !namesIssue(full, number).test(p.body ?? ""))) {
            const said = (pull.textEdits?.nodes ?? []).filter((edit) => edit?.editedAt).toSorted((a, b) => Date.parse(a.editedAt) - Date.parse(b.editedAt));
            const last = said.findLastIndex(({ diff }) => namesIssue(full, number).test(diff ?? ""));
            const until = Math.min(...[said[last + 1]?.editedAt, pull.closedAt].filter(Boolean).map((time) => Date.parse(time)));
            if (last >= 0 && until >= claim.since) await active(number, full, pull.headRefName, until);
          }
        } catch (err) {
          log(`could not read the closed pull requests for ${full}#${number}: ${err.message}`);
          unread.add(number);
        }
      }
      main.who = whoHas(issues, now, (issue) => pushes.get(issue.number), (issue) => unread.has(issue.number));
    } catch (err) {
      log(`could not read who has ${full}'s red main: ${err.message}`);
      main.who = UNREAD;
    }
  }
}
