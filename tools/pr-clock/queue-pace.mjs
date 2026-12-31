// Whether finished work is landing. A queue can merge something every hour and still never get through what waits in it: from 28
// to 31 December 2026 ouroboros had 137 to 198 pull requests queued and landed 1 to 11 an hour, and the stall check, which asks
// only when something last merged, said nothing in any of 401 looks. So this counts how long the queue would take to clear at the
// pace of the last three hours. When that's too long, one issue here says so, for the hand-out to give to an agent, who then has
// the whole wait and not one pull request in it. It stays open until the queue is short again, whoever has claimed it.

export const WINDOW_H = 3;
// Fewer than five land together in one go, so they say nothing about the pace.
const FEW = 5;
// Hours to clear. In that replay, over 4 was true all along in ouroboros, for half the time in ouro-ui until its queue was mended,
// and never in anyhoo, whose queue keeps up.
export const SLOW_H = 4;
export const SHORT_H = 1;
const ASK_AGAIN_H = 6; // it asks for help when the queue is no better than this long ago
export const LABEL = "queue-pace";
const HOUR = 3600000;

/** Hours until the queue is empty at the pace of the last three; Infinity when nothing landed. */
export const hoursToClear = ({ queued, landed }) => (queued ? queued / (landed / WINDOW_H) : 0);
// One that filled up after a quiet night has had no time to land anything, so something in it has to have waited that long.
export const isSlow = (pace) => pace.queued >= FEW && hoursToClear(pace) > SLOW_H && pace.waited >= WINDOW_H;
const isShort = (pace) => pace.queued < FEW || hoursToClear(pace) <= SHORT_H;

export const paceQuery = (owner, name) => `query{repository(owner:${JSON.stringify(owner)},name:${JSON.stringify(name)}){
  pullRequests(states:MERGED,first:100,orderBy:{field:UPDATED_AT,direction:DESC}){nodes{mergedAt baseRefName}}
  mergeQueue{entries(first:100){totalCount nodes{position state enqueuedAt pullRequest{number title url}}}}}}`;

/** { queued, landed, waited, front } from that answer. waited: hours the one longest in the queue has been there. */
export function readPace(repository, branch, now) {
  const since = Date.parse(now) - WINDOW_H * HOUR;
  const landed = repository.pullRequests.nodes.filter((p) => p.baseRefName === branch && Date.parse(p.mergedAt) > since).length;
  const entries = [...(repository.mergeQueue?.entries?.nodes ?? [])].sort((a, b) => a.position - b.position);
  const waited = Math.max(0, ...entries.map((e) => (Date.parse(now) - Date.parse(e.enqueuedAt)) / HOUR));
  return { queued: repository.mergeQueue?.entries?.totalCount ?? 0, landed, waited, front: entries.slice(0, FEW) };
}

const said = (hours) => (hours === Infinity ? "never, since nothing landed" : hours < 1.5 ? `${Math.round(hours * 60)} minutes` : `${Math.round(hours)} hours`);
const clock = (at) => at.replace(/^\d{4}-(\d\d)-(\d\d)T(\d\d:\d\d).*/, "$2/$1 $3");
// Somebody else wrote it, and it mustn't hide the rest, name anybody or end a table.
const plain = (text) => text.replace(/[`|<>\r\n]/g, " ").replaceAll("@", "@\u200b").slice(0, 80);
const marker = (repo) => `<!-- ourostack:queue-pace ${repo} -->`;

const kept = (body) => {
  try { return JSON.parse([...(body ?? "").matchAll(/^<!-- looks (\[.*\]) -->$/gm)].at(-1)[1]); } catch { return []; }
};

// With nothing landed there's no number to compare, so it counts as one.
const atLeast = (pace) => hoursToClear({ ...pace, landed: Math.max(pace.landed, 1) });

/** The look to go by from about six hours ago, or undefined. */
const before = (looks, now) => looks.filter((l) => Date.parse(now) - Date.parse(l.at) >= ASK_AGAIN_H * HOUR).at(-1);

export function issueText(repo, pace, looks) {
  const title = `Finished work isn't landing in ${repo}`; // no numbers, or every look would put a rename on the issue
  const hours = hoursToClear(pace);
  // One row for each three hours, the newest first.
  const rows = [];
  for (const look of [...looks].reverse()) if (!rows.length || Date.parse(rows.at(-1).at) - Date.parse(look.at) >= WINDOW_H * HOUR - 600000) rows.push(look);
  const front = pace.front.map((e) => `- [#${e.pullRequest.number}](${e.pullRequest.url}) ${plain(e.pullRequest.title)}: ${e.state}, queued since ${clock(e.enqueuedAt)}`);
  return {
    title,
    body: [
      `**${pace.queued} finished pull requests wait in [the merge queue of ${repo}](https://github.com/${repo}/queue), and at the pace of the last ${WINDOW_H} hours it would clear in ${said(hours)}.** Each passed its checks, and somebody is waiting for what's in it.`,
      "",
      "**Whoever takes this has the whole wait,** from passed to merged, for every pull request in the queue, until it's short.",
      "",
      `| UTC | Queued | Landed in ${WINDOW_H} hours | Would clear in |`,
      "| --- | --: | --: | --- |",
      ...rows.slice(0, 8).map((l) => `| ${clock(l.at)} | ${l.queued} | ${l.landed} | ${said(hoursToClear(l))} |`),
      "",
      "**At the front now**",
      ...front,
      "",
      "**What to do**",
      "1. Find where the time goes, over all the queue's builds of the last hours: what they waited for, what they failed on, and what cancelled them. One table of that says more than any single pull request.",
      "2. Take the biggest cause. If it has an issue and an owner, see that it's really moving. A claim isn't a fix.",
      "3. Fix it where it comes from, measure again, and go on to the next. Write what you found here.",
      "4. Nobody merges, reorders or skips a check by hand. That lands one change and leaves the cause.",
      "",
      `This closes by itself once the queue would clear within an hour. If it's no better after ${ASK_AGAIN_H} hours it asks for help, also when somebody has claimed it.`,
      "",
      marker(repo),
      `<!-- looks ${JSON.stringify(looks)} -->`,
    ].join("\n"),
  };
}

/** What to do about one repository's issue: { open | edit | close | ask } with the text for each, or {}. */
export function nextStep(repo, pace, issue, now) {
  // One each half hour is enough to look back on, and the newest.
  const old = kept(issue?.body);
  if (old.length > 1 && !old.at(-1).asked && Date.parse(old.at(-1).at) - Date.parse(old.at(-2).at) < HOUR / 2 - 60000) old.pop();
  const looks = [...old, { at: now, queued: pace.queued, landed: pace.landed }].filter((l) => Date.parse(now) - Date.parse(l.at) <= 25 * HOUR);
  if (!issue) return isSlow(pace) ? { open: issueText(repo, pace, looks) } : {};
  const edit = issueText(repo, pace, looks);
  // Two looks, so one good moment doesn't close it.
  if (isShort(pace) && kept(issue.body).length && isShort(kept(issue.body).at(-1))) {
    return { edit, close: `The queue would clear in ${said(hoursToClear(pace))} now: ${pace.queued} queued, ${pace.landed} landed in the last ${WINDOW_H} hours. If this comes back, a new issue opens.` };
  }
  const then = before(looks, now);
  const asked = looks.findLast((l) => l.asked);
  if (then && isSlow(pace) && atLeast(pace) > atLeast(then) / 2 && !(asked && Date.parse(now) - Date.parse(asked.at) < 2 * ASK_AGAIN_H * HOUR)) {
    looks.at(-1).asked = true;
    return {
      edit: issueText(repo, pace, looks),
      ask: `For Slugger: finished work still isn't landing in ${repo}. It would clear in ${said(hoursToClear(pace))}, and ${ASK_AGAIN_H} hours ago it was ${said(hoursToClear(then))}. Whoever has this issue may be on one part of it, or stuck. Please see what the biggest cause is now, and who really has it.`,
    };
  }
  return { edit };
}

/** Opens, updates and closes the issues. `call(path, { method, body })` is GitHub's REST API with a token for this repository.
 *  Answers what went wrong, one line for each repository, so one that fails doesn't stop the others. */
export async function keepIssues(paces, now, call, home, log = console.log) {
  const known = (await call(`/repos/${home}/issues?labels=${LABEL}&state=all&since=${new Date(Date.parse(now) - 25 * HOUR).toISOString()}&per_page=100`)).filter((i) => !i.pull_request);
  const open = (await call(`/repos/${home}/issues?labels=${LABEL}&state=open&per_page=100`)).filter((i) => !i.pull_request);
  const wrong = [];
  for (const [repo, pace] of paces) {
    try {
      await keepOne(repo, pace);
    } catch (err) {
      wrong.push(`${repo}: ${err.message}`);
    }
  }
  return wrong;

  async function keepOne(repo, pace) {
    let issue = open.find((i) => i.body?.includes(marker(repo)));
    // One closed with a fix that wasn't the whole of it goes on, with its history.
    const closed = issue || !isSlow(pace) ? undefined : known.find((i) => i.state === "closed" && i.body?.includes(marker(repo)));
    if (closed) {
      await call(`/repos/${home}/issues/${closed.number}`, { method: "PATCH", body: { state: "open" } });
      log(`opened ${closed.html_url} again`);
      issue = closed;
    }
    const step = nextStep(repo, pace, issue, now);
    if (step.open) {
      for (const [name, description] of [[LABEL, "A merge queue that takes too long to clear"], ["priority", "Somebody is waiting for this now"]]) {
        await call(`/repos/${home}/labels`, { method: "POST", body: { name, description, color: "8250df" } }).catch((err) => { if (!/: 422 /.test(err.message)) throw err; });
      }
      const made = await call(`/repos/${home}/issues`, { method: "POST", body: { ...step.open, labels: [LABEL, "priority"] } });
      log(`opened ${made.html_url}`);
    }
    if (!issue) return;
    const at = `/repos/${home}/issues/${issue.number}`;
    // The comment comes before the note that it was made, and after the close: said twice is better than never, and a close that fails says nothing.
    if (step.ask) await call(`${at}/comments`, { method: "POST", body: { body: step.ask } });
    await call(at, { method: "PATCH", body: { ...step.edit, ...(step.close && { state: "closed", state_reason: "completed" }) } });
    if (step.close) await call(`${at}/comments`, { method: "POST", body: { body: step.close } });
    if (step.ask || step.close) log(`${step.close ? "closed" : "asked for help on"} ${issue.html_url}`);
  }
}
