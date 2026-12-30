// Who has a red main: read from the repository's own open issue about it, one titled "main is red" or labelled
// fixes-main. No list of owners: agents share one GitHub account, so a claim's marker names the agent, and a wait is
// the "Look again by:" line of agents/keep-the-work-moving.md, rule 5.

export const NOBODY = "**Nobody has it**";
const UNREAD = "could not read its issues";
const LAPSE = 2 * 60 * 60 * 1000; // a claim with no push for this long has lapsed, as `gh ouro-pr claim` reads it
const ARI = "arimendelow";
const WRITERS = ["OWNER", "MEMBER", "COLLABORATOR"];

// Whose comments count: people with write access. GitHub hides private org members from a workflow's token and calls them
// CONTRIBUTOR or NONE, so the account every agent here writes from is also known by name.
export const mayDecide = (comment) => WRITERS.includes(comment.authorAssociation) || comment.author?.login === ARI;

const AGAIN = /^[\s>*_-]*Look again by:[\s*_]*(\d{4}-\d\d-\d\dT[\d:.]+Z)/im;
const NO_USE = /taking the change out (wouldn't|won't|would not|will not) turn main green/i;

export const aboutRedMain = (issue) => /\bmain is red\b/i.test(issue.title) || (issue.labels?.nodes ?? []).some((l) => l.name === "fixes-main");

// What a comment does to the claim. One its holder handed on by editing it (`gh ouro-pr release --to`) is the first holder's
// claim, and then a hand-on at each time it names, but never after its last edit.
function claimsIn({ body: text, createdAt, updatedAt }) {
  const body = unfenced(text);
  const at = Date.parse(createdAt), edited = Date.parse(updatedAt ?? createdAt);
  const from = /^Taken over by \S+ from ([\w.-]+): /.exec(text)?.[1];
  const marks = [...body.matchAll(/^\s*<!-- ouro-claim(-release)?: ([\w.-]+) -->\s*$/gm)].map(([, release, session]) => ({ release, session, from, at }));
  const handed = [...body.matchAll(/^Handed on by ([\w.-]+) at ([\dT:-]+Z): /gm)].filter(([, , when]) => Date.parse(when));
  if (!handed.length || marks.length !== 1 || marks[0].release) return marks;
  return [{ session: handed[0][1], from, at }, ...handed.map(([, by, when], i) => ({ session: handed[i + 1]?.[1] ?? marks[0].session, by, at: Math.max(at, Math.min(Date.parse(when), edited)) }))];
}

// The claim that stands, by the rules of claim_status in tools/ouro-pr/ouro-pr.sh: the first one stands until its own
// session releases it or hands it on, a takeover names it, or another claim comes after the lapse.
export function claimOn(comments) {
  let held = null;
  const all = comments.flatMap(claimsIn).sort((a, b) => a.at - b.at || Boolean(a.by) - Boolean(b.by));
  for (const { release, session, from, by, at } of all) {
    if (release) { if (held?.session === session) held = null; }
    else if (by ? by === held?.session : !held || held.session === session || at - held.at > LAPSE || from === held.session) held = { session, at, since: held?.session === session && !by ? held.since : at };
  }
  return held;
}

// A comment's text without its code fences: what's in one is an example.
export function unfenced(body) {
  let open = "";
  return (body ?? "").split(/\r?\n/).filter((line) => {
    const mark = /^[ \t]{0,3}(`{3,}|~{3,})/.exec(line)?.[1] ?? "";
    if (!open) return !(open = mark);
    if (mark[0] === open[0] && mark.length >= open.length && /^[ \t]*[`~]+[ \t]*$/.test(line)) open = "";
    return false;
  }).join("\n");
}

const ENDS = "\\s\\p{Z}\\p{Cc}\\p{Cf}<>\\[\\]\"?#`*~^:|\\\\";
const TREE = new RegExp(`^([\\w.\\-]+/[\\w.\\-]+)/tree/((?:[^()${ENDS}]|\\([^()${ENDS}]*\\))+)`, "u");
// What Git allows after refs/heads/, as `git check-ref-format` does.
const isBranch = (name) => !/^$|^\/|\/$|\/\/|(^|\/)\.|\.(lock)?$|\.lock\/|\.\.|@\{|[\0- \x7f~^:?*[\\]/.test(name);

// The links to branches of `repository` in comments since the claim's holder took the issue, each as every name it may mean,
// longest first. The rules are those of comment_events and issue_events in tools/ouro-pr/ouro-pr.sh, and both run
// tools/ouro-pr/test/linked-branches.json.
export function linkedBranches(comments, since, repository) {
  const links = new Map();
  for (const { body } of comments.filter((c) => mayDecide(c) && Date.parse(c.createdAt) >= since)) {
    for (const rest of unfenced(body).split("\n").flatMap((line) => line.split("https://github.com/").slice(1))) {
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
  return { until: until[1], why: why.length > 240 ? `${why.slice(0, 239)}…` : why, moves: times.size - 1 };
}

// One sentence for the board. `pushedAt(issue)` gives the newest push to an open pull request for the issue, or to a branch
// linked on it, or null. `unread(issue)` says whether some of those couldn't be read: then a claim that looks lapsed may be live.
export function whoHas(issues, now, pushedAt = () => null, unread = () => false) {
  let left = "", unknown = false;
  const waits = [];
  for (const issue of issues) {
    const link = `[#${issue.number}](${issue.url})`;
    const comments = [{ body: issue.body, createdAt: issue.createdAt, authorAssociation: issue.authorAssociation, author: issue.author, userContentEdits: issue.userContentEdits }, ...(issue.comments?.nodes ?? [])]
      .filter(mayDecide).map((c) => ({ ...c, body: c.body ?? "" }));
    const claim = claimOn(comments);
    if (claim && Date.parse(now) - Math.max(claim.at, Date.parse(pushedAt(issue) ?? 0)) <= LAPSE) return `\`${claim.session}\` has it: ${link}`;
    if (claim && unread(issue)) unknown = true;
    if (claim) left ||= `. \`${claim.session}\` stopped: ${link}`;
    const wait = waitOn(comments);
    if (!wait) { left ||= `: ${link}`; continue; }
    if (Date.parse(wait.until) <= Date.parse(now)) left ||= `. Its wait ran out: ${link}`;
    else if (wait.moves > 1 && !comments.some((c) => NO_USE.test(c.body))) left ||= `. Its wait was moved ${wait.moves} times: ${link}`;
    else waits.push(`Waiting until ${wait.until.slice(0, 16).replace("T", " ")} UTC: ${link}${wait.why ? `. ${wait.why}` : ""}`);
  }
  if (unknown) return UNREAD;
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
      const unread = new Set();
      // A branch's newest activity that `counts`, or undefined. One that can't be read is said, and leaves the rest to be read.
      const active = async (number, repo, ref, per, counts) => {
        try {
          const at = (await rest(`/repos/${repo}/activity?ref=${encodeURIComponent(`refs/heads/${ref}`)}&per_page=${per}`)).find(counts)?.timestamp;
          if (at && !(pushes.get(number) > at)) pushes.set(number, at);
          return at;
        } catch (err) {
          log(`could not read the pushes to ${ref} for ${full}#${number}: ${err.message}`);
          unread.add(number);
        }
      };
      const recent = (at) => Date.parse(now) - Date.parse(at) <= LAPSE;
      for (const number of numbers) {
        const issue = (await run(`query{repository(owner:${owner},name:${name}){issue(number:${number}){number url ${TEXT} comments(last:100){nodes{${TEXT}}}}}}`))?.repository?.issue;
        if (!issue) throw new Error(`#${number} has no answer`);
        issues.push(issue);
        const repo = full.replaceAll(".", "\\.");
        // The words and forms gh ouro-pr counts (open_pr_pushes in tools/ouro-pr/ouro-pr.sh).
        const names = new RegExp(`\\b(close[sd]?|fix(e[sd])?|resolve[sd]?|refs|relates[ \\t]+to|part[ \\t]+of)(:[ \\t]*|[ \\t]+)((${repo})?#|https://github\\.com/${repo}/issues/)${number}(?!\\d)`, "i");
        for (const pr of prs.filter((p) => p.repository?.nameWithOwner === full && names.test(p.body ?? ""))) {
          await active(number, pr.headRepository?.nameWithOwner ?? full, pr.headRefName, 1, () => true);
        }
        // Linked branches are read only for a claim that would otherwise have lapsed.
        const claim = claimOn([issue, ...(issue.comments?.nodes ?? [])].filter(mayDecide).map((c) => ({ ...c, body: c.body ?? "" })));
        if (!claim || Date.parse(now) - Math.max(claim.at, Date.parse(pushes.get(number) ?? 0)) <= LAPSE) continue;
        const seen = new Map();
        for (const names of linkedBranches(issue.comments?.nodes ?? [], claim.since, full)) {
          // The first name with a push recent enough is the link's branch. An older push doesn't settle which name was meant,
          // except that a branch can't be a folder of another's name.
          let found = "";
          for (const ref of names.filter((name) => name !== main.name)) {
            if (found.startsWith(`${ref}/`)) continue;
            if (!seen.has(ref)) seen.set(ref, await active(number, full, ref, 10, (a) => a.activity_type !== "branch_deletion"));
            if (!seen.get(ref)) continue;
            if (recent(seen.get(ref))) break;
            found = ref;
          }
        }
      }
      main.who = whoHas(issues, now, (issue) => pushes.get(issue.number), (issue) => unread.has(issue.number));
    } catch (err) {
      log(`could not read who has ${full}'s red main: ${err.message}`);
      main.who = UNREAD;
    }
  }
}
