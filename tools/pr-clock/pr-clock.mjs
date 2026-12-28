#!/usr/bin/env node
// The PR clock: every open pull request in our orgs that has been open past 30 minutes,
// with what is holding it and who most likely owns it, and every repository whose default
// branch is red at its last commit with a result (a red main holds every PR behind it). The rule and what to do about each
// blocker: agents/prs-merge-within-30-minutes.md.
//
//   node tools/pr-clock/pr-clock.mjs                 # print the issue body
//   node tools/pr-clock/pr-clock.mjs --json          # print the late PRs as JSON
//   node tools/pr-clock/pr-clock.mjs --update-issue  # write the pinned issue in $GITHUB_REPOSITORY
//
// Needs GH_TOKEN. The workflow's own token reads every public repository; a GitHub App token
// (see .github/workflows/pr-clock.yml) also covers private ones.

import { pathToFileURL } from "node:url";
import { readSeats, seatLine } from "./seat-guard.mjs";
import { NOBODY, findOwners, mayDecide } from "./red-owner.mjs";
import { InfraError, callWithInfraRetry, exitInfra } from "../infra/infra.mjs";

export const LIMIT_MIN = 30;
export const SOON_MIN = 20;
const STALE_MIN = 60;
export const OWNERS = (process.env.PR_CLOCK_OWNERS ?? "ourostack spoonjoy arimendelow").split(/\s+/).filter(Boolean);
export const RULE_URL = "https://github.com/ourostack/.github/blob/main/agents/prs-merge-within-30-minutes.md";
export const TITLE = "PRs past 30 minutes";
const LABEL = "pr-clock";
const ARI = "arimendelow";

const RED = new Set(["FAILURE", "TIMED_OUT", "CANCELLED", "ACTION_REQUIRED", "STARTUP_FAILURE", "ERROR"]);

export function minutesBetween(a, b) {
  return Math.max(0, Math.floor((new Date(b) - new Date(a)) / 60000));
}

export function fmtAge(min) {
  if (min < 60) return `${min}m`;
  const h = Math.floor(min / 60);
  if (h < 48) return `${h}h ${String(min % 60).padStart(2, "0")}m`;
  return `${Math.floor(h / 24)}d ${h % 24}h`;
}

function checks(pr) {
  const nodes = pr.commits?.nodes?.[0]?.commit?.statusCheckRollup?.contexts?.nodes ?? [];
  return nodes.map((n) =>
    n.__typename === "StatusContext"
      ? { name: n.context, done: n.state !== "PENDING" && n.state !== "EXPECTED", red: RED.has(n.state), queued: false, since: n.createdAt }
      : { name: n.name, done: n.status === "COMPLETED", red: n.status === "COMPLETED" && RED.has(n.conclusion), cancelled: n.conclusion === "CANCELLED", queued: n.status === "QUEUED" || n.status === "WAITING" || n.status === "PENDING", since: n.startedAt },
  );
}

function namesOf(list, max = 2) {
  const names = [...new Set(list.map((c) => c.name))];
  const shown = names.slice(0, max).map((n) => `\`${n.replace(/`/g, "'")}\``).join(", ");
  return names.length > max ? `${shown} +${names.length - max}` : shown;
}

// Everything the PR still waits on, oldest first: each "Waiting on ..." comment by somebody with write access. A "No longer
// waiting ..." one ends the hold its marker names, or the only one standing when it names none and no end before it did. A quoted line is neither. `gh ouro-pr` writes both, and its
// holds reads them the same way.
export function standingWaits(pr) {
  let on = [], named = false;
  for (const { body, url } of (pr.comments?.nodes ?? []).filter(mayDecide)) {
    const said = String(body ?? "").split("\n")[0].replace(/\*\*|^[\s*_]+|\s+$/g, "");
    if (/^waiting on/i.test(said)) on.push({ id: url?.split("-").at(-1), said });
    else if (/^no longer waiting( on|:|$)/i.test(said)) {
      const ended = body.match(/<!-- ouro-hold-ended: (\d+) -->/)?.[1];
      if (ended) on = on.filter((h) => h.id !== ended);
      else if (on.length === 1 && !named) on = [];
      named ||= Boolean(ended);
    }
  }
  return on.map((h) => h.said);
}

// What is holding the PR, as { kind, text }. kind drives the icon and the sort.
export function blocker(pr, now) {
  const { kind, text } = holding(pr, now);
  const byChecks = ["red", "pending", "green", "blocked"].includes(kind);
  return { kind, text: byChecks && pr.commits?.nodes?.[0]?.commit?.checksUnread ? `${text} (some of its checks couldn't be read)` : text };
}

function holding(pr, now) {
  const all = checks(pr);
  // One that failed is named before those cancelled around it.
  const red = all.filter((c) => c.red).sort((a, b) => Number(Boolean(a.cancelled)) - Number(Boolean(b.cancelled)));
  const pending = all.filter((c) => !c.done);
  const waitingOnAri =
    (pr.reviewRequests?.nodes ?? []).some((r) => r.requestedReviewer?.login === ARI) ||
    (pr.labels?.nodes ?? []).some((l) => /\b(ari|operator|needs[- ]human|hold)\b/i.test(l.name));
  const oldest = (list) => fmtAge(minutesBetween(list.map((c) => c.since).filter(Boolean).sort()[0] ?? now, now));

  const q = pr.mergeQueueEntry;
  if (q) {
    if (q.state === "UNMERGEABLE") return { kind: "red", text: `failing in the merge queue${red.length ? `: ${namesOf(red)}` : ""}` };
    return { kind: "queue", text: `in the merge queue (#${q.position ?? "?"}) for ${fmtAge(minutesBetween(q.enqueuedAt, now))}` };
  }
  if (pr.isDraft) return { kind: "draft", text: "draft: mark ready, or close with a reason" };
  if (pr.mergeable === "CONFLICTING" || pr.mergeStateStatus === "DIRTY") return { kind: "conflict", text: "conflicts with its base: rebase" };
  const waits = standingWaits(pr).map((w) => (w.length > 160 ? `${w.slice(0, 159)}…` : w));
  if (waits.length) return { kind: "waiting", text: `don't merge yet: ${waits.join("; ").replace(/\|/g, "\\|")}` };
  if (waitingOnAri) return { kind: "ari", text: "waiting on Ari" };
  const advisory = red.length ? ` (advisory red: ${namesOf(red, 1)})` : "";
  // UNSTABLE: the required checks pass but another is red or still running. Wait for a running one.
  if (pr.mergeStateStatus === "UNSTABLE" && pending.length)
    return { kind: "pending", text: `required checks green; ${namesOf(pending, 1)} still running for ${oldest(pending)}` };
  if (pr.replay) return { kind: "conflict", text: `merge_conflict despite MERGEABLE: ${pr.replay}${advisory}` };
  switch (pr.mergeStateStatus) {
    case "CLEAN":
    case "HAS_HOOKS":
    case "UNSTABLE":
      return {
        kind: "green",
        text: pr.autoMergeRequest ? `green, and auto-merge has not fired: merge it${advisory}` : `green: merge now${advisory}`,
      };
    case "BEHIND":
      return { kind: "behind", text: "behind its base: update the branch" };
  }
  if (red.length) return { kind: "red", text: `red: ${namesOf(red)}` };
  if (pending.length) {
    const queued = pending.filter((c) => c.queued);
    if (queued.length === pending.length) return { kind: "pending", text: `waiting for a runner: ${namesOf(queued, 1)} for ${oldest(queued)}` };
    return { kind: "pending", text: `checks running: ${namesOf(pending, 1)} for ${oldest(pending)}` };
  }
  if (pr.reviewDecision === "CHANGES_REQUESTED") return { kind: "review", text: "changes requested" };
  if (pr.reviewDecision === "REVIEW_REQUIRED") return { kind: "review", text: "waiting for a required review" };
  if (pr.mergeStateStatus === "UNKNOWN" || !pr.mergeStateStatus) return { kind: "pending", text: "checks done; GitHub is still computing mergeability" };
  return { kind: "blocked", text: "blocked by a branch rule: check the PR's merge box" };
}

// Who most likely owns the PR. Agents open PRs as arimendelow, so the author alone says little.
export function owner(pr) {
  const message = pr.commits?.nodes?.[0]?.commit?.message ?? "";
  const task = /^Desk-Task:\s*(\S+)/m.exec(`${pr.body ?? ""}\n${message}`)?.[1];
  if (task) return `desk \`${task}\``;
  const assignees = (pr.assignees?.nodes ?? []).map((a) => a.login).filter((l) => l !== ARI);
  if (assignees.length) return assignees.map((l) => `\`${l}\``).join(", ");
  const author = pr.author?.login ?? "ghost";
  if (author !== ARI) return author.endsWith("[bot]") || /^(dependabot|renovate)/.test(author) ? author.replace(/\[bot\]$/, "") : `\`${author}\``;
  const branch = pr.headRefName ?? "?";
  return `branch \`${branch.length > 36 ? `${branch.slice(0, 35)}…` : branch}\``;
}

const ICON = { red: "🔴", conflict: "🟠", behind: "🟠", pending: "🟡", queue: "🟣", ari: "🙋", green: "🟢", review: "🔵", draft: "⚪", blocked: "⚫", waiting: "⏳" };
const ORDER = ["green", "red", "conflict", "behind", "waiting", "ari", "review", "blocked", "queue", "pending", "draft"];

// A PR that could merge itself when green but was published without auto-merge is a finding of
// its own. Repositories where GitHub offers no auto-merge (private, free plan) are exempt.
export function autoMergeOff(pr) {
  return !pr.isDraft && !standingWaits(pr).length && !pr.mergeQueueEntry && !pr.autoMergeRequest && pr.repository?.autoMergeAllowed !== false;
}

export function late(prs, now) {
  return prs
    .map((pr) => ({ pr, age: minutesBetween(pr.createdAt, now) }))
    .filter((x) => x.age >= LIMIT_MIN)
    .map((x) => ({ ...x, block: blocker(x.pr, now), owner: owner(x.pr), autoOff: autoMergeOff(x.pr) }))
    .sort((a, b) => ORDER.indexOf(a.block.kind) - ORDER.indexOf(b.block.kind) || b.age - a.age);
}

// When a default branch's tip landed: the merge time of the pull request that brought it, else its commit date. A merge
// queue's squash commit keeps the date it was first built, hours before it merged (ouro-ui's fab4634: committed 17:37Z,
// merged 01:47Z next day), so the commit date alone reported a merging queue as stalled for 8h 20m.
const landedAt = (commit) => (commit.associatedPullRequests?.nodes ?? []).map((p) => p.mergedAt).filter(Boolean).sort()[0] ?? commit.committedDate;

function verdict(commit) {
  const rollup = commit?.statusCheckRollup;
  if (rollup?.state === "SUCCESS") return "green";
  if (!RED.has(rollup?.state) || !failed(rollup)) return undefined;
  // A merge queue can land the very commit a pull request's runs are on, and their failures aren't main's (ouro-ui's 1efa32c, red
  // only for its pull request's description). Nor is a queue run that was cancelled, where a job that needed the cancelled one
  // fails (Anyhoo's 2b57c03). Then main's own runs decide, and with none there is no verdict.
  const suites = commit.checkSuites?.nodes ?? [];
  const event = (s) => s.workflowRun?.event ?? "";
  const theirs = suites.filter((s) => event(s).startsWith("pull_request") || (event(s) === "merge_group" && s.conclusion === "CANCELLED"));
  const broke = (s) => RED.has(s.conclusion) && s.conclusion !== "CANCELLED";
  const statusFailed = rollup.contexts?.statusContextCountsByState?.some((c) => RED.has(c.state) && c.count > 0);
  if (statusFailed || !theirs.length || suites.some((s) => broke(s) && !theirs.includes(s))) return "red";
  const own = suites.filter((s) => s.workflowRun && !theirs.includes(s));
  return own.length && own.every((s) => ["SUCCESS", "NEUTRAL", "SKIPPED"].includes(s.conclusion)) ? "green" : undefined;
}

// Default branches whose last commit with a verdict is red. Each `main` is
// { repository: { nameWithOwner, isPrivate }, name, commit: { oid, committedDate, associatedPullRequests?, message, statusCheckRollup }, judged? },
// where `judged` is that commit when the latest has no verdict yet: a run still waiting for a Mac proves nothing fixed
// (Anyhoo and Poopalz, both red on 2026-12-28, weren't listed for hours).
// GitHub's rollup calls a commit with a cancelled check FAILURE, and a merge queue cancels a group's other runs when it
// merges, so a main can read red with nothing failed. A main is red only when a check failed: the counts by state cover
// every check (ouro-ui's tips carry over 280, past the first 100 read), and without them the checks read decide.
function failed(rollup) {
  const counts = [...(rollup.contexts?.checkRunCountsByState ?? []), ...(rollup.contexts?.statusContextCountsByState ?? [])];
  if (counts.length) return counts.some((c) => RED.has(c.state) && c.state !== "CANCELLED" && c.count > 0);
  const red = checks({ commits: { nodes: [{ commit: { statusCheckRollup: rollup } }] } }).filter((c) => c.red);
  return !red.length || red.some((c) => !c.cancelled);
}

export function redMains(mains, now) {
  return mains
    .map((main) => ({ main, commit: main.judged ?? main.commit }))
    .filter(({ commit }) => verdict(commit) === "red")
    .map(({ main, commit }) => {
      const red = checks({ commits: { nodes: [{ commit }] } }).filter((c) => c.red && !c.cancelled);
      return {
        main,
        commit,
        age: minutesBetween(landedAt(commit), now),
        text: (red.length ? `red: ${namesOf(red)}` : "red") + (main.judged ? ". Newer commits have no result yet" : ""),
        owner: main.who ?? NOBODY,
      };
    })
    .sort((a, b) => b.age - a.age);
}

// A merge queue with entries whose default branch has not merged for longer than STALL_DEFAULT_MIN. The queue's own
// limit is the bar: checkResponseTimeout is how long it lets one group's checks run, so a gap past it (never under
// 30 minutes) means groups are being cancelled or refused, not slowly built. Unknown: 60 minutes.
// Each main may carry `queue` { configuration{checkResponseTimeout}, entries{totalCount} } and `removals` [{ createdAt, reason, actor }].
export const STALL_DEFAULT_MIN = 60;
export function stallThreshold(queue) {
  const t = queue?.configuration?.checkResponseTimeout;
  return t > 0 ? Math.max(LIMIT_MIN, t / 60) : STALL_DEFAULT_MIN;
}
export function stalledQueues(mains, now) {
  return mains
    .filter((m) => m.queue?.entries?.totalCount > 0 && m.commit?.committedDate)
    .map((m) => ({ main: m, age: minutesBetween(landedAt(m.commit), now), limit: stallThreshold(m.queue), entries: m.queue.entries.totalCount, removals: m.removals ?? [] }))
    .filter((q) => q.age > q.limit)
    .sort((a, b) => b.age - a.age);
}

const CLOCKS = ["🕛", "🕐", "🕑", "🕒", "🕓", "🕔", "🕕", "🕖", "🕗", "🕘", "🕙", "🕚"];

export function render(allPrs, now, seats, allMains = []) {
  // This issue is public: a private repository's PR is counted, never named.
  const prs = allPrs.filter((pr) => !pr.repository?.isPrivate);
  const hidden = late(allPrs.filter((pr) => pr.repository?.isPrivate), now).length;
  const rows = late(prs, now);
  const soon = prs.map((pr) => minutesBetween(pr.createdAt, now)).filter((m) => m >= SOON_MIN && m < LIMIT_MIN).length;
  const stamp = new Date(now).toISOString().replace(/\.\d+Z$/, "Z").replace("T", " ");
  const face = CLOCKS[new Date(now).getUTCHours() % 12];
  const out = [];
  // The one-paid-seat guard rides along: agents/one-paid-seat.md.
  if (seats) out.push(seatLine(seats), "");
  const reds = redMains(allMains.filter((m) => !m.repository?.isPrivate), now);
  const hiddenReds = redMains(allMains.filter((m) => m.repository?.isPrivate), now).length;
  if (reds.length) {
    out.push(`## 🔴 ${reds.length} red main branch${reds.length === 1 ? "" : "es"}`, "", "A red default branch holds every PR behind it. Its owner fixes it, or reverts, before their next PR. To say who has it, claim its issue: one titled \"main is red\", or labelled `fixes-main`.", "");
    out.push("| Red for | Repository | Commit | Who has it |", "| --: | --- | --- | --- |");
    for (const r of reds) {
      const repo = r.main.repository.nameWithOwner;
      out.push(`| ${fmtAge(r.age)} | [${repo}](https://github.com/${repo}) \`${r.main.name}\` | [${r.commit.oid.slice(0, 7)}](https://github.com/${repo}/commit/${r.commit.oid}) ${r.text} | ${r.owner} |`);
    }
    out.push("");
  }
  if (hiddenReds) out.push(`🔒 ${hiddenReds} red main branch${hiddenReds === 1 ? "" : "es"} in private repositories, not named here.`, "");
  const stalls = stalledQueues(allMains.filter((m) => !m.repository?.isPrivate), now);
  const hiddenStalls = stalledQueues(allMains.filter((m) => m.repository?.isPrivate), now).length;
  if (stalls.length) {
    out.push(`## 🟣 ${stalls.length} stalled merge queue${stalls.length === 1 ? "" : "s"}`, "", "A queue holding entries while its default branch merges nothing. Read the removal reasons and fix the cause now: the flaky check, the rule that refuses at the front, the agents dequeuing. Never wait on it.", "");
    out.push("| No merge for | Repository | Entries | Last removals |", "| --: | --- | --: | --- |");
    for (const q of stalls) {
      const repo = q.main.repository.nameWithOwner;
      const removed = q.removals.length ? q.removals.map((r) => `${r.reason ?? "unknown"} by ${r.actor?.login ?? "the queue"} ${fmtAge(minutesBetween(r.createdAt, now))} ago${r.advice ? `: ${r.advice}` : ""}`).join("<br>") : "none read";
      out.push(`| ${fmtAge(q.age)} (limit ${fmtAge(q.limit)}) | [${repo}](https://github.com/${repo}/queue/${q.main.name}) | ${q.entries} | ${removed} |`);
    }
    out.push("");
  }
  if (hiddenStalls) out.push(`🔒 ${hiddenStalls} stalled merge queue${hiddenStalls === 1 ? "" : "s"} in private repositories, not named here.`, "");
  if (!rows.length && hidden) {
    out.push(`## 🔒 Only private repositories have late PRs`);
  } else if (!rows.length && (reds.length || hiddenReds || stalls.length || hiddenStalls)) {
    out.push(`## No PRs past 30 minutes`);
  } else if (!rows.length) {
    out.push(`## 🟢 All clear`, "");
    const oldest = prs.length ? fmtAge(Math.max(...prs.map((pr) => minutesBetween(pr.createdAt, now)))) : null;
    out.push(
      prs.length
        ? `Every open PR is under 30 minutes old. ${prs.length} open, the oldest at ${oldest}${soon ? `; ${soon} will pass 30 minutes soon` : ""}.`
        : "No open PRs anywhere. The queue is a clean desk.",
    );
  } else {
    const counts = {};
    for (const r of rows) counts[r.block.kind] = (counts[r.block.kind] ?? 0) + 1;
    const off = rows.filter((r) => r.autoOff).length;
    const summary = [...ORDER.filter((k) => counts[k]).map((k) => `${ICON[k]} ${counts[k]} ${k}`), ...(off ? [`⏸️ ${off} without auto-merge`] : [])].join(" · ");
    out.push(`## ${rows.length} PR${rows.length === 1 ? "" : "s"} past 30 minutes`, "", summary, "");
    out.push("| Open | PR | What's holding it | Likely owner |", "| --: | --- | --- | --- |");
    for (const r of rows) {
      const title = r.pr.title.replace(/\|/g, "\\|").replace(/\s+/g, " ").slice(0, 60);
      out.push(`| ${fmtAge(r.age)} | [${r.pr.repository.nameWithOwner}#${r.pr.number}](${r.pr.url}) ${title} | ${ICON[r.block.kind]} ${r.block.text}${r.autoOff ? " · ⏸️ auto-merge off" : ""} | ${r.owner} |`);
    }
    if (soon) out.push("", `${soon} more will pass 30 minutes within 10 minutes.`);
  }
  if (hidden) out.push("", `🔒 ${hidden} late PR${hidden === 1 ? "" : "s"} in private repositories, not named here.`);
  out.push(
    "",
    `<sub>${face} Checked ${stamp} UTC across ${OWNERS.join(", ")}. The clock runs every 10 minutes: if this time is over 30 minutes old, the clock itself is late, so run \`gh workflow run pr-clock.yml -R ourostack/.github\`. 🟢 merge it · ⏸️ publish with \`gh ouro-pr\` so green means merged · 🔴 fix the cause, issue before any rerun · 🟣 stalled queue: fix the cause now · 🟠 rebase · ⚪ close with a reason or finish. 30 minutes is the outer alarm, not the goal: faster is always better. [The rule](${RULE_URL})</sub>`,
  );
  const total = rows.length + hidden;
  const redCount = reds.length + hiddenReds;
  const stallCount = stalls.length + hiddenStalls;
  const redNote = (redCount ? ` · ${redCount} red main` : "") + (stallCount ? ` · ${stallCount} stalled queue${stallCount === 1 ? "" : "s"}` : "");
  return { title: total ? `${TITLE}: ${total}${redNote}` : redCount || stallCount ? `${TITLE}: none${redNote}` : `${TITLE}: all clear`, body: out.join("\n"), rows, reds, stalls };
}

// ---- GitHub I/O ----

// PR fields, read per repository. (GitHub's search API returns nothing outside the workflow
// token's own repository, so the clock lists repositories and reads each one instead.)
const CHECKS = `pageInfo{hasNextPage endCursor} nodes{__typename
... on CheckRun{name status conclusion startedAt} ... on StatusContext{context state createdAt}}`;
const PR_FIELDS = `id number title url createdAt isDraft body headRefName headRepository{nameWithOwner} headRefOid baseRefName baseRefOid isMergeQueueEnabled author{login} repository{nameWithOwner autoMergeAllowed isPrivate}
mergeable mergeStateStatus reviewDecision autoMergeRequest{enabledAt} mergeQueueEntry{state position enqueuedAt}
assignees(first:5){nodes{login}} labels(first:10){nodes{name}}
reviewRequests(first:10){nodes{requestedReviewer{... on User{login}}}}
comments(last:100){nodes{body authorAssociation author{login} url}}
commits(last:1){nodes{commit{oid message statusCheckRollup{contexts(first:100){${CHECKS}}}}}}`;

// GitHub 5xx and network errors are transient: retry them with backoff (1s, 2s, 4s, 8s) before failing.
export async function fetchRetry(url, init, { tries = 5, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), doFetch = fetch } = {}) {
  for (let i = 1; ; i++) {
    let res;
    try {
      res = await doFetch(url, init);
    } catch (err) {
      if (i >= tries) throw err;
      await sleep(1000 * 2 ** (i - 1));
      continue;
    }
    if (res.status < 500 || i >= tries) return res;
    await sleep(1000 * 2 ** (i - 1));
  }
}

export async function gh(path, { method = "GET", body, token = process.env.GH_TOKEN, doFetch = fetchRetry, sleep } = {}) {
  const { res, payload: json } = await callWithInfraRetry(async () => {
    const res = await doFetch(`https://api.github.com${path}`, {
      method,
      headers: { authorization: `Bearer ${token}`, accept: "application/vnd.github+json", "content-type": "application/json" },
      body: body && JSON.stringify(body),
    });
    return { res, payload: await res.json().catch(() => ({})) };
  }, { sleep });
  // A partial GraphQL error (one PR it could not read) still leaves the rest worth reporting.
  if (json.errors && json.data) console.error(`partial: ${JSON.stringify(json.errors).slice(0, 500)}`);
  else if (res.ok && json.data == null && !json.errors && path === "/graphql") console.error(`empty answer: ${res.status} with no data and no errors`);
  else if (!res.ok || json.errors) throw new Error(`${method} ${path}: ${res.status} ${JSON.stringify(json.errors ?? json.message)}`);
  return json;
}

// Every repository the token can see under each owner that might hold an open PR.
export async function listRepos(owners = OWNERS) {
  const repos = [];
  for (const owner of owners) {
    const base = owner === ARI ? `/users/${owner}/repos?type=owner` : `/orgs/${owner}/repos?type=all`;
    for (let page = 1; ; page++) {
      const batch = await gh(`${base}&per_page=100&page=${page}`);
      repos.push(...batch.filter((r) => !r.archived && r.open_issues_count > 0).map((r) => r.full_name));
      if (batch.length < 100) break;
    }
  }
  return repos;
}

const COMMIT_FIELDS = `oid committedDate message associatedPullRequests(first:5){nodes{mergedAt}}
statusCheckRollup{state contexts(first:100){checkRunCountsByState{state count} statusContextCountsByState{state count} ${CHECKS}}}`;
const MAIN_FIELDS = `nameWithOwner isPrivate defaultBranchRef{name target{... on Commit{${COMMIT_FIELDS}}}}
mergeQueue{entries{totalCount}}`;

export async function fetchOpenPrs() {
  return (await fetchState()).prs;
}

const PAGE = 15; // PRs per repository per query: a 50-PR page of nested check contexts timed out server-side (POST /graphql: 504)
const REMOVALS_SHOWN = 5; // the last removals shown per stalled queue
const CHUNK = 3; // repositories per query
const isServerError = (err) => /: 50\d /.test(err.message);

const repoQuery = (full, alias, size, after) => {
  const [owner, name] = full.split("/");
  const cursor = after ? `,after:${JSON.stringify(after)}` : "";
  return `${alias}:repository(owner:${JSON.stringify(owner)},name:${JSON.stringify(name)}){${MAIN_FIELDS} pullRequests(states:OPEN,first:${size}${cursor},orderBy:{field:CREATED_AT,direction:ASC}){totalCount pageInfo{hasNextPage endCursor} nodes{${PR_FIELDS}}}}`;
};

// Reads one group of repositories. A query GitHub cannot answer in time (5xx after the retries) is split in half,
// and a single repository's page is halved, so a heavy query shrinks until it fits instead of failing the run.
export async function readGroup(group, run, size = PAGE, wait = (ms) => new Promise((r) => setTimeout(r, ms))) {
  const query = `query{${group.map((full, j) => repoQuery(full, `r${j}`, size)).join(" ")}}`;
  let data;
  try {
    // GitHub sometimes answers a busy query with null repositories and no error: ask again before giving up on them.
    for (let attempt = 1; attempt <= 3; attempt++) {
      data = await run(query);
      if (group.every((_, j) => data?.[`r${j}`]?.pullRequests)) break;
      // No entry at all is a query too heavy to answer, not a busy one: shrink it now rather than ask the same again.
      if (group.every((_, j) => data?.[`r${j}`] === undefined) && (group.length > 1 || size > 3)) break;
      if (attempt < 3) await wait(2000 * attempt);
    }
  } catch (err) {
    if (!isServerError(err)) throw err;
    return shrink(group, run, size, wait, err);
  }
  // An answer with no entry at all for the group (an empty body, as a heavy query that ran out of time sometimes gets)
  // is treated like a 5xx: split and shrink until it fits (ouro-ui, .github and gatefold, 2026-11-28 01:57Z).
  if (group.every((_, j) => data?.[`r${j}`] === undefined) && (group.length > 1 || size > 3)) return shrink(group, run, size, wait);
  return collect(group, data, run, size);
}

async function shrink(group, run, size, wait, err) {
  if (group.length > 1) {
    const mid = Math.ceil(group.length / 2);
    const [x, y] = await Promise.all([readGroup(group.slice(0, mid), run, size, wait), readGroup(group.slice(mid), run, size, wait)]);
    return { found: [...x.found, ...y.found], unread: [...x.unread, ...y.unread] };
  }
  if (size > 3) return readGroup(group, run, Math.ceil(size / 2), wait);
  if (err) throw err;
  return { found: [], unread: [...group] };
}

async function collect(group, data, run, size) {
  const found = [];
  const unread = [];
  for (const [j, full] of group.entries()) {
    const repo = data?.[`r${j}`];
    if (!repo?.pullRequests) {
      // Say what came back, so a failed run names its cause instead of only the repository.
      console.error(`unread ${full}: ${repo === undefined ? "no entry in the answer" : repo === null ? "repository is null" : `pullRequests is ${JSON.stringify(repo.pullRequests)} (fields: ${Object.keys(repo).join(", ")})`}`);
      unread.push(full);
      continue;
    }
    const nodes = [...repo.pullRequests.nodes];
    let page = repo.pullRequests.pageInfo;
    while (page?.hasNextPage) {
      const more = (await run(`query{${repoQuery(full, "p", size, page.endCursor)}}`))?.p?.pullRequests;
      if (!more) break;
      nodes.push(...more.nodes);
      page = more.pageInfo;
    }
    found.push({ repo, nodes });
  }
  return { found, unread };
}

// A removal has no reliable head SHA. Read only the last relevant event: a push,
// retarget or requeue retires the old reason. Fetch parents only on a removal.
const replayQuery = (ids) => `query{nodes(ids:${JSON.stringify(ids)}){... on PullRequest{id headRefOid baseRefName baseRefOid
timelineItems(last:1,itemTypes:[REMOVED_FROM_MERGE_QUEUE_EVENT,ADDED_TO_MERGE_QUEUE_EVENT,PULL_REQUEST_COMMIT,HEAD_REF_FORCE_PUSHED_EVENT,BASE_REF_CHANGED_EVENT,REOPENED_EVENT]){
nodes{... on RemovedFromMergeQueueEvent{createdAt reason pullRequest{
commits(last:100){totalCount nodes{commit{oid committedDate parents(first:2){nodes{oid}}}}}
}}}}}}}`;

function replayRemoval(pr, detail, now) {
  const event = detail.timelineItems?.nodes?.[0];
  if (event?.reason !== "merge_conflict" || pr.headRefOid !== detail.headRefOid || pr.baseRefOid !== detail.baseRefOid || pr.baseRefName !== detail.baseRefName) return;
  const age = Date.parse(now) - Date.parse(event.createdAt);
  if (!(age >= 0 && age < STALL_DEFAULT_MIN * 60000)) return;
  // A parent absent from a complete PR commit list belongs to the base history.
  const commits = event.pullRequest?.commits;
  const nodes = commits?.nodes ?? [];
  const tip = nodes.at(-1)?.commit;
  if (tip?.oid !== pr.headRefOid || Date.parse(tip.committedDate) > Date.parse(event.createdAt)) return;
  const ids = new Set(nodes.map((n) => n?.commit?.oid));
  if (ids.has(undefined) || ids.has(null)) return;
  if (nodes.some(({ commit }) => {
    const parents = commit.parents?.nodes ?? [];
    return parents.length === 2 && parents.some((p) => p?.oid && (p.oid === pr.baseRefOid || (ids.size === commits.totalCount && !ids.has(p.oid))));
  })) return event;
}

async function explainRemovals(prs, stalls, now, run, rules) {
  const stalled = new Map(stalls.map((s) => [s.main.repository.nameWithOwner, s.main]));
  const candidates = prs.filter((p) => p.isMergeQueueEnabled && p.repository?.nameWithOwner && !p.repository.isPrivate &&
    p.headRefOid && p.baseRefName && p.baseRefOid && p.mergeable === "MERGEABLE" && ["green", "blocked"].includes(blocker(p, now).kind) &&
    (minutesBetween(p.createdAt, now) >= LIMIT_MIN || stalled.get(p.repository.nameWithOwner)?.name === p.baseRefName));
  const methods = new Map();
  for (let i = 0; i < candidates.length; i += PAGE) {
    const batch = new Map(candidates.slice(i, i + PAGE).map((p) => [p.id, p]));
    let data;
    try {
      data = await run(replayQuery([...batch.keys()]));
    } catch (err) {
      console.error(`could not check queue removals: ${err.message}`);
      continue;
    }
    for (const detail of data?.nodes ?? []) {
      const pr = batch.get(detail?.id);
      const event = pr && replayRemoval(pr, detail, now);
      if (!event) continue;
      // The workflow token can be denied mergeQueue.configuration. Read effective
      // rules once per affected target, including when the removal emptied the queue.
      const repo = pr.repository.nameWithOwner;
      const path = `/repos/${repo}/rules/branches/${encodeURIComponent(pr.baseRefName)}`;
      if (!methods.has(path)) {
        try {
          methods.set(path, (await rules(path)).find((r) => r.type === "merge_queue")?.parameters?.merge_method);
        } catch (err) {
          console.error(`could not read queue rules for ${repo}: ${err.message}`);
          methods.set(path, null);
        }
      }
      if (methods.get(path) !== "REBASE") continue;
      const base = pr.baseRefName.replace(/`/g, "'").replace(/\|/g, "\\|");
      pr.replay = `REBASE can skip the merge that resolved the conflict. Reapply the intended diff as one commit on a fresh branch from the latest \`${base}\` and retest.`;
      const removal = stalled.get(repo)?.removals?.find((r) => r.number === pr.number && r.createdAt === event.createdAt && r.reason === event.reason);
      if (removal && minutesBetween(pr.createdAt, now) < LIMIT_MIN) removal.advice = `[${repo}#${pr.number}](${pr.url}) is MERGEABLE. ${pr.replay}`;
    }
  }
}

// The open PRs and each repository's default branch, read in the same queries.
// The checks past the first 100, added to a commit read above. ouro-ui's heads carry over 130, and the failing one was on the
// second page while the board named two cancelled ones (#694). It asks for that same commit, so a push meanwhile mixes
// nothing in. When a page can't be read, the commit says so and nobody takes the list for the whole.
export async function readRestOfChecks(full, commit, run) {
  const [owner, name] = full.split("/").map((s) => JSON.stringify(s));
  const contexts = commit?.statusCheckRollup?.contexts;
  try {
    while (contexts?.pageInfo?.hasNextPage) {
      const after = contexts.pageInfo.endCursor;
      const page = (await run(`query{repository(owner:${owner},name:${name}){object(oid:${JSON.stringify(commit.oid)}){... on Commit{statusCheckRollup{contexts(first:100,after:${JSON.stringify(after)}){${CHECKS}}}}}}}`))?.repository?.object?.statusCheckRollup?.contexts;
      if (!page?.nodes || (page.pageInfo?.hasNextPage && page.pageInfo.endCursor === after)) throw new Error("no next page");
      contexts.nodes.push(...page.nodes);
      contexts.pageInfo = page.pageInfo;
    }
  } catch (err) {
    commit.checksUnread = true;
    console.error(`could not read every check of ${full}@${commit.oid}: ${err.message}`);
  }
}

// What started each run on a commit that looks red. Read apart, so a token refused it still reads the repository.
async function readRuns(full, commit, run) {
  if (!RED.has(commit?.statusCheckRollup?.state)) return;
  const [owner, name] = full.split("/").map((s) => JSON.stringify(s));
  try {
    commit.checkSuites = (await run(`query{repository(owner:${owner},name:${name}){object(oid:${JSON.stringify(commit.oid)}){... on Commit{checkSuites(first:100){nodes{conclusion workflowRun{event}}}}}}}`))?.repository?.object?.checkSuites;
  } catch (err) {
    console.error(`could not read what started the runs of ${full}@${commit.oid}: ${err.message}`);
  }
}

// The newest of a default branch's last 30 commits that has a verdict. The states come first, because 30 commits' checks are too
// much for one answer; a commit whose only red checks were cancelled needs its counts read before it can be passed over.
async function lastJudged(main, run) {
  const [owner, name] = main.repository.nameWithOwner.split("/").map((s) => JSON.stringify(s));
  const read = async (oid, fields) => (await run(`query{repository(owner:${owner},name:${name}){object(oid:${JSON.stringify(oid)}){... on Commit{${fields}}}}}`))?.repository?.object;
  try {
    const history = (await read(main.commit.oid, "history(first:30){nodes{oid statusCheckRollup{state}}}"))?.history?.nodes ?? [];
    for (const { oid, statusCheckRollup } of history.slice(1)) {
      if (statusCheckRollup?.state !== "SUCCESS" && !RED.has(statusCheckRollup?.state)) continue;
      const commit = await read(oid, COMMIT_FIELDS);
      await readRuns(main.repository.nameWithOwner, commit, run);
      if (verdict(commit)) return commit;
    }
  } catch (err) {
    console.error(`could not read the last verdict of ${main.repository.nameWithOwner}: ${err.message}`);
  }
}

export async function fetchState(repoList, run = async (query) => (await gh("/graphql", { method: "POST", body: { query } })).data, rules = gh, now = new Date().toISOString()) {
  const repos = repoList ?? (await listRepos());
  // An empty list means the token could not read the owners, never that all is clear.
  if (!repos.length) throw new Error(`no repositories readable under ${OWNERS.join(", ")}`);
  const prs = [];
  const mains = [];
  const unread = [];
  for (let i = 0; i < repos.length; i += CHUNK) {
    const got = await readGroup(repos.slice(i, i + CHUNK), run);
    unread.push(...got.unread);
    for (const { repo, nodes } of got.found) {
      const head = repo.defaultBranchRef;
      if (head?.target?.oid) mains.push({ repository: { nameWithOwner: repo.nameWithOwner, isPrivate: repo.isPrivate }, name: head.name, commit: head.target, queue: repo.mergeQueue });
      prs.push(...nodes.filter((n) => n?.number));
    }
  }
  // A queue's own time limit is read apart and only for a queue with entries: the workflow token is refused it
  // (FORBIDDEN, "Resource not accessible by integration"), and GitHub then drops the whole repository from the answer,
  // which failed every run from 2026-11-28 00:32Z. Unread, the stall bar is STALL_DEFAULT_MIN.
  for (const m of mains.filter((x) => x.queue?.entries?.totalCount > 0)) {
    const [owner, name] = m.repository.nameWithOwner.split("/");
    try {
      const data = await run(`query{repository(owner:${JSON.stringify(owner)},name:${JSON.stringify(name)}){mergeQueue{configuration{checkResponseTimeout}}}}`);
      const configuration = data?.repository?.mergeQueue?.configuration;
      if (configuration) m.queue = { ...m.queue, configuration };
    } catch (err) {
      console.error(`could not read the merge queue limit for ${m.repository.nameWithOwner}: ${err.message}`);
    }
  }
  // Only a stalled queue needs its removals read: who dequeued what, and why.
  const stalls = stalledQueues(mains, now);
  for (const q of stalls) {
    const [owner, name] = q.main.repository.nameWithOwner.split("/");
    try {
      const data = await run(`query{repository(owner:${JSON.stringify(owner)},name:${JSON.stringify(name)}){pullRequests(states:OPEN,first:50,orderBy:{field:UPDATED_AT,direction:DESC}){nodes{number timelineItems(last:3,itemTypes:[REMOVED_FROM_MERGE_QUEUE_EVENT]){nodes{... on RemovedFromMergeQueueEvent{createdAt reason actor{login}}}}}}}}`);
      q.main.removals = (data?.repository?.pullRequests?.nodes ?? []).flatMap((n) => (n.timelineItems?.nodes ?? []).map((r) => ({ ...r, number: n.number }))).filter((r) => r.createdAt).sort((a, b) => b.createdAt.localeCompare(a.createdAt)).slice(0, REMOVALS_SHOWN);
    } catch (err) {
      console.error(`could not read removals for ${q.main.repository.nameWithOwner}: ${err.message}`);
    }
  }
  // A repository it cannot read could hold a late PR: fail loudly rather than say all clear.
  if (unread.length) throw new Error(`could not read ${unread.length} of ${repos.length} repositories: ${unread.join(", ")}`);
  for (const pr of prs.filter((p) => minutesBetween(p.createdAt, now) >= LIMIT_MIN)) await readRestOfChecks(pr.repository.nameWithOwner, pr.commits?.nodes?.[0]?.commit, run);
  for (const main of mains) await readRuns(main.repository.nameWithOwner, main.commit, run);
  for (const main of mains.filter((m) => !verdict(m.commit))) main.judged = await lastJudged(main, run);
  for (const { main, commit } of redMains(mains, now)) await readRestOfChecks(main.repository.nameWithOwner, commit, run);
  await explainRemovals(prs, stalls, now, run, rules);
  await findOwners(redMains(mains.filter((m) => !m.repository.isPrivate), now).map((r) => r.main), prs, now, run, rules);
  console.error(`read ${repos.length} repositories with open issues or PRs, ${prs.length} open PRs, ${mains.length} default branches`);
  return { prs, mains };
}

const listRepo = () => process.env.GITHUB_REPOSITORY ?? "ourostack/.github";
const findList = async (token) => (await gh(`/repos/${listRepo()}/issues?labels=${LABEL}&state=open&per_page=10`, { token })).find((i) => !i.pull_request);

// One tick lost to GitHub is only a warning. A list nobody has managed to update for an hour is red, so somebody hears about it.
export async function tooOld(now, read = findList, log = console.log) {
  let list, why = "no open issue has its footer";
  try { list = await read(process.env.ISSUE_TOKEN ?? process.env.GH_TOKEN); } catch (err) { why = err.message; }
  const checked = /^<sub>\S+ Checked (\S+) (\S+Z) UTC/m.exec(list?.body ?? "");
  if (!checked) return log(`::warning::could not tell how old the clock's list is: ${why.replace(/\r?\n/g, " ")}`);
  const age = minutesBetween(`${checked[1]}T${checked[2]}`, now);
  if (age >= STALE_MIN) throw new Error(`${list.html_url} has stood still for ${fmtAge(age)}: no run since then has updated it. Read this run's warning, and check that GitHub really is failing.`);
}

async function updateIssue({ title, body }) {
  const repo = listRepo();
  const token = process.env.ISSUE_TOKEN ?? process.env.GH_TOKEN;
  // GitHub silently drops a label that does not exist yet, so make sure it does.
  await gh(`/repos/${repo}/labels`, { method: "POST", body: { name: LABEL, color: "1f883d", description: "The PR clock: PRs open past 30 minutes" }, token }).catch((err) => {
    if (!/: 422 /.test(err.message)) console.error(`could not make the ${LABEL} label: ${err.message}`);
  });
  const issue = await findList(token);
  if (issue) {
    if (issue.title === title && issue.body === body) return issue.html_url;
    await gh(`/repos/${repo}/issues/${issue.number}`, { method: "PATCH", body: { title, body }, token });
    return issue.html_url;
  }
  const made = await gh(`/repos/${repo}/issues`, { method: "POST", body: { title, body, labels: [LABEL] }, token });
  return made.html_url;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    if (!process.env.GH_TOKEN) {
      console.error("Set GH_TOKEN.");
      process.exit(3);
    }
    const now = new Date().toISOString();
    const { prs, mains } = await fetchState();
    const seats = await readSeats((path) => gh(path, { token: process.env.SEAT_TOKEN || process.env.GH_TOKEN }));
    console.error(seatLine(seats));
    const view = render(prs, now, seats, mains);
    if (process.argv.includes("--json"))
      console.log(JSON.stringify({
        prs: view.rows.map((r) => ({ pr: r.pr.url, age: r.age, blocker: r.block, owner: r.owner })),
        stalledQueues: view.stalls.map((q) => ({ repository: q.main.repository.nameWithOwner, age: q.age, limit: q.limit, entries: q.entries, removals: q.removals })),
        redMains: view.reds.map((r) => ({ repository: r.main.repository.nameWithOwner, commit: r.commit.oid, age: r.age, red: r.text, owner: r.owner })),
      }, null, 2));
    else if (process.argv.includes("--update-issue")) {
      const url = await updateIssue(view);
      console.log(`${view.title}\n${url}`);
      if (process.env.GITHUB_STEP_SUMMARY) {
        const { appendFileSync } = await import("node:fs");
        appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${view.body}\n`);
      }
    } else console.log(`# ${view.title}\n\n${view.body}`);
  } catch (err) {
    if (!(err instanceof InfraError)) throw err;
    exitInfra(err, { exit: () => {} });
    if (process.argv.includes("--update-issue")) await tooOld(new Date().toISOString());
  }
}
