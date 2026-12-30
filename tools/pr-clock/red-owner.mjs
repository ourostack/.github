// Who has a red main: read from the repository's own open issue about it, one titled "main is red" or labelled
// fixes-main. No list of owners: agents share one GitHub account, so a claim's marker names the agent, and a wait is
// the "Look again by:" line of agents/keep-the-work-moving.md, rule 5.

export const NOBODY = "**Nobody has it**";
const LAPSE = 2 * 60 * 60 * 1000; // a claim with no push for this long has lapsed, as `gh ouro-pr claim` reads it
const ARI = "arimendelow";
const WRITERS = ["OWNER", "MEMBER", "COLLABORATOR"];

// Whose comments count: people with write access. GitHub hides private org members from a workflow's token and calls them
// CONTRIBUTOR or NONE, so the account every agent here writes from is also known by name.
export const mayDecide = (comment) => WRITERS.includes(comment.authorAssociation) || comment.author?.login === ARI;

const AGAIN = /^[\s>*_-]*Look again by:[\s*_]*(\d{4}-\d\d-\d\dT[\d:.]+Z)/im;
const REASON = /^(?:blocked(?: by)?|blocker|waiting (?:on|for))(?:[:. ]|$)/i;
const NO_USE = /taking the change out (wouldn't|won't|would not|will not) turn main green/i;

export const aboutRedMain = (issue) => /\bmain is red\b/i.test(issue.title) || (issue.labels?.nodes ?? []).some((l) => l.name === "fixes-main");

// The lines outside code blocks.
function unfenced(body) {
  let open = null;
  return body.split(/\r?\n/).filter((line) => {
    const fence = /^\s{0,3}(`{3,}|~{3,})/.exec(line)?.[1];
    if (!open) { open = fence ?? null; return !fence; }
    if (fence && fence[0] === open[0] && fence.length >= open.length && line.trim() === fence) open = null;
    return false;
  });
}

// Until when a claim says it waits, and why, when it says both on lines of their own, as comment_events in tools/ouro-pr/ouro-pr.sh reads them.
function claimWait(lines) {
  const why = lines.find((line) => REASON.test(line));
  const times = lines.map((line) => /^ {0,3}Look again by:[ \t]*(\d{4}-\d\d-\d\dT\d\d:\d\d)Z\s*$/.exec(line)?.[1]).filter(Boolean)
    .map((time) => ({ time, at: Date.parse(`${time}:00Z`) })).filter(({ time, at }) => at && new Date(at).toISOString().startsWith(time)).map(({ at }) => at);
  return why && times.length ? { why, until: Math.max(...times) } : null;
}

// What a comment does to the claim. One its holder handed on by editing it (`gh ouro-pr release --to`) is the first holder's
// claim, and then a hand-on at each time it names, but never after its last edit.
function claimsIn({ body, createdAt, updatedAt }) {
  const at = Date.parse(createdAt), edited = Date.parse(updatedAt ?? createdAt);
  const from = /^Taken over by \S+ from ([\w.-]+): /.exec(body)?.[1];
  const lines = unfenced(body);
  const marks = lines.map((line) => /^\s*<!-- ouro-claim(-release)?: ([\w.-]+) -->\s*$/.exec(line)).filter(Boolean)
    .map(([, release, session], _, all) => ({ release, session, from, at, wait: all.length === 1 && !release ? claimWait(lines) : null }));
  const handed = lines.map((line) => /^Handed on by ([\w.-]+) at ([\dT:-]+Z): /.exec(line)).filter((found) => found && Date.parse(found[2]));
  if (!handed.length || marks.length !== 1 || marks[0].release) return marks;
  return [{ ...marks[0], session: handed[0][1], wait: null }, ...handed.map(([, by, when], i) => ({ ...marks[0], session: handed[i + 1]?.[1] ?? marks[0].session, by,
    at: Math.max(at, Math.min(Date.parse(when), edited)), wait: i === handed.length - 1 ? marks[0].wait : null }))];
}

// The claims `gh ouro-pr` keeps as commits in refs/ouro-claims/<issue> (commit_claims in tools/ouro-pr/ouro-pr.sh). CLAIM_COMMITS asks for them
// in a query about the repository, and keptClaims makes comments of the answer (its newest 100, like the comments), with every earlier text as an edit. `ref(qualifiedName:)` can't see these refs.
export const CLAIM_COMMITS = (issue) => `object(expression:${issue}){... on Commit{history(first:100){nodes{oid message committedDate author{name user{login}}}}}}`;

export function keptClaims(commit) {
  let kept = [];
  for (const { oid, message, committedDate, author } of (commit?.history?.nodes ?? []).toReversed()) {
    const [, does, on, text = ""] = /^ouro-claim (says|withdraws) ([0-9a-f]{40})(?:\n([\s\S]*))?$/.exec(message) ?? [];
    if (does === "withdraws") kept = kept.filter((c) => c.oid !== on);
    else if (does) kept = kept.map((c) => (c.oid === on ? { ...c, body: text, updatedAt: committedDate, userContentEdits: { nodes: [...c.userContentEdits.nodes, { diff: c.body }] } } : c));
    else kept.push({ oid, body: message, createdAt: committedDate, updatedAt: committedDate, authorAssociation: "MEMBER", author: { login: author?.user?.login ?? author?.name }, userContentEdits: { nodes: [] } });
  }
  return kept;
}

export const inOrder = (comments) => comments.toSorted((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt));

// The claim that stands, by the rules of claim_status in tools/ouro-pr/ouro-pr.sh: the first one stands until its own
// session releases it or hands it on, a takeover names it, or another claim comes after the lapse. `wait` is what it says it waits for.
export function claimOn(comments) {
  let held = null;
  const all = comments.flatMap(claimsIn).sort((a, b) => a.at - b.at || Boolean(a.by) - Boolean(b.by));
  for (const event of all) {
    const { release, session, from, by, at } = event;
    if (release) { if (held?.session === session) held = null; }
    else if (by ? by === held?.session : !held || held.session === session || at - held.at > LAPSE || from === held.session) {
      held = { session, at, claims: [...(!by && held?.session === session ? held.claims : []), event] };
    }
  }
  if (!held) return null;
  const wait = held.claims.map((claim) => claim.wait).filter(Boolean).sort((a, b) => b.until - a.until)[0] ?? null;
  return { session: held.session, at: held.at, wait };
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

// One sentence for the board. `pushedAt(issue)` gives the newest push to an open pull request for the issue, or null.
export function whoHas(issues, now, pushedAt = () => null) {
  let left = "";
  const waits = [];
  for (const issue of issues) {
    const link = `[#${issue.number}](${issue.url})`;
    const comments = [{ body: issue.body, createdAt: issue.createdAt, authorAssociation: issue.authorAssociation, author: issue.author, userContentEdits: issue.userContentEdits }, ...(issue.comments?.nodes ?? [])]
      .filter(mayDecide).map((c) => ({ ...c, body: c.body ?? "" }));
    const claim = claimOn(comments);
    if (claim?.wait && Date.parse(now) - claim.wait.until <= LAPSE) {
      const when = new Date(claim.wait.until).toISOString().slice(0, 16).replace("T", " ");
      return `\`${claim.session}\` has it, ${claim.wait.until > Date.parse(now) ? "waiting until" : "and was to look again by"} ${when} UTC: ${link}. ${short(plain(claim.wait.why))}`;
    }
    if (claim && Date.parse(now) - Math.max(claim.at, Date.parse(pushedAt(issue) ?? 0)) <= LAPSE) return `\`${claim.session}\` has it: ${link}`;
    if (claim) left ||= `. \`${claim.session}\` stopped: ${link}`;
    const wait = waitOn(comments);
    if (!wait) { left ||= `: ${link}`; continue; }
    if (Date.parse(wait.until) <= Date.parse(now)) left ||= `. Its wait ran out: ${link}`;
    else if (wait.moves > 1 && !comments.some((c) => NO_USE.test(c.body))) left ||= `. Its wait was moved ${wait.moves} times: ${link}`;
    else waits.push(`Waiting until ${wait.until.slice(0, 16).replace("T", " ")} UTC: ${link}${wait.why ? `. ${wait.why}` : ""}`);
  }
  return waits[0] ?? `${NOBODY}${left}`;
}

const TEXT = "body createdAt updatedAt authorAssociation author{login} userContentEdits(first:50){nodes{diff}}";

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
      for (const number of numbers) {
        const got = (await run(`query{repository(owner:${owner},name:${name}){issue(number:${number}){number url ${TEXT} comments(last:100){nodes{${TEXT}}}} kept:${CLAIM_COMMITS(`"refs/ouro-claims/${number}"`)}}}`))?.repository;
        const issue = got?.issue;
        if (!issue) throw new Error(`#${number} has no answer`);
        issues.push({ ...issue, comments: { nodes: inOrder([...(issue.comments?.nodes ?? []), ...keptClaims(got.kept)]) } });
        const repo = full.replaceAll(".", "\\.");
        // The words and forms gh ouro-pr counts (open_pr_pushes in tools/ouro-pr/ouro-pr.sh).
        const names = new RegExp(`\\b(close[sd]?|fix(e[sd])?|resolve[sd]?|refs|relates[ \\t]+to|part[ \\t]+of)(:[ \\t]*|[ \\t]+)((${repo})?#|https://github\\.com/${repo}/issues/)${number}(?!\\d)`, "i");
        for (const pr of prs.filter((p) => p.repository?.nameWithOwner === full && names.test(p.body ?? ""))) {
          const pushed = (await rest(`/repos/${pr.headRepository?.nameWithOwner ?? full}/activity?ref=${encodeURIComponent(`refs/heads/${pr.headRefName}`)}&per_page=1`))[0]?.timestamp;
          if (pushed && !(pushes.get(number) > pushed)) pushes.set(number, pushed);
        }
      }
      main.who = whoHas(issues, now, (issue) => pushes.get(issue.number));
    } catch (err) {
      log(`could not read who has ${full}'s red main: ${err.message}`);
      main.who = "could not read its issues";
    }
  }
}
