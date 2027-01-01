import { isOurMerge } from "../rearm-merges/retry-note.mjs";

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
export const CHECK_FIELDS = `pageInfo{hasNextPage endCursor} nodes{__typename
... on CheckRun{databaseId name status conclusion startedAt completedAt}
... on StatusContext{context state createdAt}}`;
const COMMIT = `oid author{name} parents(first:2){totalCount nodes{oid}} statusCheckRollup{contexts(first:100){${CHECK_FIELDS}}}`;

/** Read both kinds of branch protection; an absent legacy rule is normal, an unreadable rule isn't. */
export async function requiredChecks(repo, branch, call, run) {
  const rules = await call(`/repos/${repo}/rules/branches/${encodeURIComponent(branch)}`);
  let protection;
  try {
    protection = await call(`/repos/${repo}/branches/${encodeURIComponent(branch)}/protection/required_status_checks`);
  } catch (err) {
    if (/: 403 .*Resource not accessible by integration/.test(err.message) && run) {
      const [owner, name] = repo.split("/");
      const data = await run(`query{repository(owner:${JSON.stringify(owner)},name:${JSON.stringify(name)}){ref(qualifiedName:${JSON.stringify(`refs/heads/${branch}`)}){branchProtectionRule{requiredStatusCheckContexts}}}}`);
      const contexts = data?.repository?.ref?.branchProtectionRule?.requiredStatusCheckContexts;
      if (!Array.isArray(contexts)) throw err;
      protection = { contexts };
    } else if (!/: 404 /.test(err.message)) throw err;
  }
  return [
    ...rules.filter((r) => r.type === "required_status_checks").flatMap((r) => r.parameters.required_status_checks.map((c) => ({ context: c.context, app_id: c.integration_id }))),
    ...(protection?.checks ?? protection?.contexts?.map((context) => ({ context })) ?? []),
  ];
}

const newest = (nodes) => {
  const bySource = new Map();
  for (const c of nodes) {
    const key = `${c.__typename}:${c.appId ?? ""}`;
    const seen = bySource.get(key);
    if (!seen || Date.parse(c.createdAt ?? c.startedAt) >= Date.parse(seen.createdAt ?? seen.startedAt)) bySource.set(key, c);
  }
  return [...bySource.values()];
};

/** When every required check passed, not when a branch was pushed or auto-merge was enabled. */
export function finishedAt(commit, required) {
  const contexts = commit?.statusCheckRollup?.contexts;
  if (!required.length || commit?.checksUnread || !contexts?.nodes || contexts.pageInfo?.hasNextPage) return undefined;
  const times = required.flatMap((rule) => {
    const named = contexts.nodes.filter((c) => (c.name ?? c.context) === rule.context);
    const specific = rule.app_id && rule.app_id !== -1;
    const runs = named.filter((c) => c.__typename === "CheckRun" && (specific ? c.appId === rule.app_id : c.isRequired !== false));
    const statuses = named.filter((c) => c.__typename === "StatusContext" && c.isRequired === true);
    // GitHub requires both when a status and a check run have the same required name.
    if (specific && named.some((c) => c.__typename === "CheckRun") && !runs.length) return [NaN];
    const matches = newest([...runs, ...statuses]);
    if (!matches.length) return [NaN];
    return matches.map((c) => {
      if (c.__typename === "StatusContext" ? c.state !== "SUCCESS" : c.status !== "COMPLETED" || !["SUCCESS", "NEUTRAL", "SKIPPED"].includes(c.conclusion)) return NaN;
      return Date.parse(c.completedAt ?? c.createdAt);
    });
  });
  return times.every(Number.isFinite) ? new Date(Math.max(...times)).toISOString() : undefined;
}

async function readFinishedCommit(repo, oid, number, run, call) {
  const [owner, name] = repo.split("/");
  const fields = CHECK_FIELDS.replace("name status", `name isRequired(pullRequestNumber:${number}) status`).replace("context state", `context isRequired(pullRequestNumber:${number}) state`);
  let commit, after;
  do {
    const selection = COMMIT.replace(`contexts(first:100){${CHECK_FIELDS}}`, `contexts(first:100${after ? `,after:${JSON.stringify(after)}` : ""}){${fields}}`);
    const data = await run(`query{repository(owner:${JSON.stringify(owner)},name:${JSON.stringify(name)}){object(oid:${JSON.stringify(oid)}){... on Commit{${selection}}}}}`);
    const next = data?.repository?.object;
    if (next?.oid !== oid) throw new Error(`could not read the original check pass for ${oid}`);
    const page = next.statusCheckRollup?.contexts;
    if (page?.nodes?.some((c) => c.isRequired == null)) throw new Error("could not read whether checks are required");
    if (after && (!page || (page.pageInfo?.hasNextPage && page.pageInfo.endCursor === after))) throw new Error("no next page of required checks");
    if (!commit) commit = next;
    else {
      commit.statusCheckRollup.contexts.nodes.push(...page.nodes);
      commit.statusCheckRollup.contexts.pageInfo = page.pageInfo;
    }
    after = page?.pageInfo?.hasNextPage ? page.pageInfo.endCursor : undefined;
    if (page?.pageInfo?.hasNextPage && !after) throw new Error("missing next cursor of required checks");
  } while (after);
  const runs = commit.statusCheckRollup?.contexts?.nodes?.filter((c) => c.__typename === "CheckRun") ?? [];
  if (runs.length) {
    const apps = new Map();
    for (let page = 1; ; page++) {
      const data = await call(`/repos/${repo}/commits/${oid}/check-runs?filter=all&per_page=100&page=${page}`);
      if (!data?.check_runs) throw new Error("could not read check-run app identities");
      for (const c of data.check_runs) apps.set(c.id, { appId: c.app?.id, createdAt: c.created_at });
      if (data.check_runs.length < 100) break;
    }
    for (const c of runs) {
      c.appId = apps.get(c.databaseId)?.appId;
      c.createdAt = apps.get(c.databaseId)?.createdAt;
      if (c.appId == null) throw new Error("could not read a check-run app identity");
    }
  }
  return commit;
}

async function baseUpdate(repo, commit, base, call) {
  if (isOurMerge(commit)) return true;
  if (commit.parents?.totalCount !== 2) return false;
  const parent = commit.parents.nodes[1]?.oid;
  if (!parent) throw new Error("missing second parent while checking a base update");
  const comparison = await call(`/repos/${repo}/compare/${parent}...${encodeURIComponent(base)}`);
  if (!comparison?.status) throw new Error("could not verify a base update");
  return ["ahead", "identical"].includes(comparison.status);
}

/** Keep the first pass through base-merges, but never through a new author's change. */
export async function firstFinishedAt(repo, commit, required, run, number, call, base) {
  let first = finishedAt(commit, required);
  if (!first) return undefined;
  const seen = new Set();
  while (await baseUpdate(repo, commit, base, call)) {
    const oid = commit.parents.nodes[0]?.oid;
    if (!oid || seen.has(oid)) throw new Error("missing or repeated parent while reading the original check pass");
    seen.add(oid);
    commit = await readFinishedCommit(repo, oid, number, run, call);
    const passed = finishedAt(commit, required);
    if (passed && passed < first) first = passed;
  }
  return first;
}

/** Same pace as a queue, for auto-merge PRs whose only remaining obstacle is catching up. */
export async function finishedPace(repo, branch, prs, now, run, call) {
  const candidates = prs.filter((p) => p.baseRefName === branch && p.autoMergeRequest && !p.isDraft
    && p.mergeable === "MERGEABLE" && p.mergeStateStatus === "BEHIND"
    && !["CHANGES_REQUESTED", "REVIEW_REQUIRED"].includes(p.reviewDecision));
  const required = candidates.length ? await requiredChecks(repo, branch, call, run) : [];
  const entries = [];
  for (const pr of candidates) {
    if (!required.length) break;
    const commit = await readFinishedCommit(repo, pr.headRefOid ?? pr.commits?.nodes?.[0]?.commit?.oid, pr.number, run, call);
    const enqueuedAt = await firstFinishedAt(repo, commit, required, run, pr.number, call, pr.baseRefOid ?? branch);
    if (enqueuedAt) entries.push({ enqueuedAt, state: "BEHIND", pullRequest: pr });
  }
  if (!entries.length) return { queued: 0, landed: 0, waited: 0, front: [], withoutQueue: true };
  const { repository } = await run(paceQuery(...repo.split("/")));
  if (!repository?.pullRequests?.nodes) throw new Error("could not read recently landed pull requests");
  entries.sort((a, b) => a.enqueuedAt.localeCompare(b.enqueuedAt));
  const pace = readPace(repository, branch, now);
  return { ...pace, queued: entries.length, waited: Math.max(0, ...entries.map((e) => (Date.parse(now) - Date.parse(e.enqueuedAt)) / HOUR)), front: entries.slice(0, FEW), withoutQueue: true };
}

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
  const front = pace.front.map((e) => `- [#${e.pullRequest.number}](${e.pullRequest.url}) ${plain(e.pullRequest.title)}: ${e.state}, ${pace.withoutQueue ? "checks passed" : "queued"} since ${clock(e.enqueuedAt)}`);
  const place = pace.withoutQueue ? `[${repo}](https://github.com/${repo}/pulls), which has no merge queue` : `[the merge queue of ${repo}](https://github.com/${repo}/queue)`;
  return {
    title,
    body: [
      `**${pace.queued} finished pull requests wait in ${place}, and at the pace of the last ${WINDOW_H} hours it would clear in ${said(hours)}.** Each passed its required checks, and somebody is waiting for what's in it.`,
      "",
      "**Whoever takes this has the whole wait,** from passed to merged, for every finished pull request, until it's short.",
      "",
      `| UTC | Queued | Landed in ${WINDOW_H} hours | Would clear in |`,
      "| --- | --: | --: | --- |",
      ...rows.slice(0, 8).map((l) => `| ${clock(l.at)} | ${l.queued} | ${l.landed} | ${said(hoursToClear(l))} |`),
      "",
      "**At the front now**",
      ...front,
      "",
      "**What to do**",
      "1. Find where the time goes, over all the waiting builds of the last hours: what they waited for, what they failed on, and what cancelled them. One table of that says more than any single pull request.",
      "2. Take the biggest cause. If it has an issue and an owner, see that it's really moving. A claim isn't a fix.",
      "3. Fix it where it comes from, measure again, and go on to the next. Write what you found here.",
      "4. Nobody merges, reorders or skips a check by hand. That lands one change and leaves the cause.",
      "",
      `This closes by itself once the finished work would land within an hour. If it's no better after ${ASK_AGAIN_H} hours it asks for help, also when somebody has claimed it.`,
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
    return { edit, close: `The finished work would land in ${said(hoursToClear(pace))} now: ${pace.queued} queued, ${pace.landed} landed in the last ${WINDOW_H} hours. If this comes back, a new issue opens.` };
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
      for (const [name, description] of [[LABEL, "Finished work that takes too long to land"], ["priority", "Somebody is waiting for this now"]]) {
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
