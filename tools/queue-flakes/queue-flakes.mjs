#!/usr/bin/env node
// A required check that fails in a merge queue build and later passes with nothing repaired leaves its failed test and a
// run link on that test's open issue, or on a new one (#1140, ourostack/ouroboros#5386). So does any job of a pull request's run
// that failed and passed when it was run again on the same commit. It runs on a schedule, after the fact, so it holds up no merge.
//
//   node tools/queue-flakes/queue-flakes.mjs --dry-run                          # say what it would record
//   node tools/queue-flakes/queue-flakes.mjs --since 2026-12-30T07:10:00Z       # read back from then
//
// Two verdicts on a queue build:
//   chance     the same code passed the job: a rerun of the run, or another queue build of an identical tree.
//   not known  a later queue build passed the job with the failed change in it, and with other changes too, which could
//              have repaired it. Containing the failed commit proves nothing on its own, so they are listed.
// A pull request's run gets neither, since its own change may be what makes the test fail sometimes. So it never counts as known to
// fail by chance in tools/rearm-merges.
// A job can pass without testing anything, when it starts by asking whether the build's change needs it. So a pass counts only if
// the step that failed ran in it.
// Nothing is recorded when no later build passed, or when the pull request's own change differs in the build that passed.
//
// Then it labels the open issues about tests known to come and go `priority`, so that somebody starts on them before they fail main:
// without a label they wait behind hundreds of others (#1534). It goes by its own records, and by an issue somebody here filed in the
// time it looks at, whose title is about a test and which names it and links a run whose log says it failed. A lost or broken
// machine names no test, and many tests failing together once are more likely one fault, so neither counts.
//
// Needs GH_TOKEN. READ_TOKEN, when set, does the reading, since the app that writes issues may not read job logs.

import { execFileSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import { CHANCE, OWN_TESTS_QUEUES, RECORD, asRecorded, isTest, jobLog, mentions, plain, testId, whatFailed } from "../rearm-merges/own-tests.mjs";
import { aboutRedMain, mayDecide } from "../pr-clock/red-owner.mjs";
import { namedTests } from "../rearm-merges/named-tests.mjs";
import { TRANSIENT_TEXT } from "../infra/infra.mjs";

const OWNER = "ourostack";
const HOUR = 3600000;
const DEFAULT_HOURS = 12;
// A run is listed by when it was created, and its failure can come hours after that.
const RUN_LOOKBACK_MS = 6 * HOUR;
// Somebody may run a pull request's job again a day later, and the run keeps the time it was created.
const RERUN_LOOKBACK_MS = 24 * HOUR;
// GitHub returns at most this many runs for a filtered list.
const LIST_CAP = 1000;
const FILES_SHOWN = 15;
// A shorter last part of a test's name, such as `works`, would match any issue that uses the word.
const BARE_NAME = 25;
const FAILED = new Set(["failure", "timed_out"]);
const PRIORITY = "priority";
// On 31 December one fault in ouro-ui failed 14 tests in one job, and each got an issue.
const TOGETHER = 4;
// Failed jobs read for one issue.
const JOBS_READ = 4;
// How a person titles an issue about a test that comes and goes. Many others name a test too, such as one that plans it.
const ABOUT_A_TEST = /\btest|\bflak|\bby chance\b|\b(?:sometimes|once|now and then)\b/i;
const QUEUE_BRANCH = /^gh-readonly-queue\/(.+)\/pr-(\d+)-([0-9a-f]{40})$/;
const said = (error) => plain(String(error.stderr || error.message).trim());
// GitHub's own trouble, and an allowance that's used up: the next run does the same work.
const usedUp = (error) => /rate limit/i.test(error.message);
const passing = (error) => TRANSIENT_TEXT.test(error.message) || usedUp(error);

const iso = (ms) => new Date(ms).toISOString().replace(/\.\d+Z$/, "Z");
export const testsIn = (log) => [...whatFailed(log)].filter(isTest);
const marker = (job, test, of) => `<!-- ourostack:queue-flakes job=${job} test=${testId(test)} of=${of} -->`;

// Repositories of ours that anyone can read and that keep issues, and whether each has a merge queue. The issues are public, so
// private ones are left out.
export function publicRepos(api) {
  const query = `query($owner:String!,$after:String){organization(login:$owner){repositories(first:100,after:$after,privacy:PUBLIC,isArchived:false,isFork:false){
    pageInfo{hasNextPage endCursor} nodes{nameWithOwner isPrivate hasIssuesEnabled mergeQueue{id}}}}}`;
  const repos = [];
  for (let after = {}; ;) {
    const { nodes, pageInfo } = api.graphql(query, { owner: OWNER, ...after }).organization.repositories;
    repos.push(...nodes.filter((r) => !r.isPrivate && r.hasIssuesEnabled).map((r) => ({ repo: r.nameWithOwner, queue: Boolean(r.mergeQueue) })));
    if (!pageInfo.hasNextPage) return repos;
    after = { after: pageInfo.endCursor };
  }
}

// Every finished run for an event created in the range, oldest first.
export function runsFor(api, repo, event, from, to) {
  const path = `repos/${repo}/actions/runs?event=${event}&status=completed&created=${iso(from)}..${iso(to)}&per_page=100`;
  const first = api.get(`${path}&page=1`);
  if (first.total_count > LIST_CAP && to - from > 60000) {
    const middle = from + Math.floor((to - from) / 2);
    return [...new Map([...runsFor(api, repo, event, from, middle), ...runsFor(api, repo, event, middle, to)].map((r) => [r.id, r])).values()];
  }
  const runs = [...first.workflow_runs];
  for (let page = 2; runs.length < Math.min(first.total_count, LIST_CAP); page++) {
    const more = api.get(`${path}&page=${page}`).workflow_runs;
    if (!more.length) break;
    runs.push(...more);
  }
  return runs.sort((a, b) => a.created_at.localeCompare(b.created_at) || a.id - b.id);
}

// What one look at a repository asks more than once.
function reader(api, repo) {
  const once = (cache, key, read) => (cache.has(key) ? cache.get(key) : cache.set(key, read()).get(key));
  const jobs = new Map(), steps = new Map(), compares = new Map(), rules = new Map();
  const required = (branch) => once(rules, branch, () => new Set(api.get(`repos/${repo}/rules/branches/${branch}?per_page=100`)
    .filter((r) => r.type === "required_status_checks").flatMap((r) => r.parameters.required_status_checks.map((c) => c.context))));
  return {
    // Read first attempts together instead of spending a REST call on every failed, cancelled or recovery build.
    // Reruns, missing suites and incomplete check lists still use the full attempt history below.
    prefetchJobs(runs) {
      const first = runs.filter((r) => r.run_attempt === 1 && r.node_id);
      for (let at = 0; at < first.length; at += 50) {
        const batch = first.slice(at, at + 50);
        const { nodes } = api.graphql(`query($ids:[ID!]!){nodes(ids:$ids){... on WorkflowRun{
          checkSuite{checkRuns(first:100){pageInfo{hasNextPage} nodes{databaseId name conclusion completedAt detailsUrl}}}}}}`, { ids: batch.map((r) => r.node_id) });
        for (const [i, run] of batch.entries()) {
          const checks = nodes[i]?.checkSuite?.checkRuns;
          if (checks && !checks.pageInfo.hasNextPage) jobs.set(run.id, checks.nodes.map((j) => ({
            id: j.databaseId, name: j.name, conclusion: j.conclusion?.toLowerCase(), run_attempt: 1,
            completed_at: j.completedAt, html_url: j.detailsUrl,
          })));
        }
      }
    },
    // Every attempt's jobs. A job that wasn't run again is copied into the next attempt with a new ID and its old times.
    jobs: (run) => once(jobs, run.id, () => {
      const all = [];
      for (let page = 1; ; page++) {
        // 50, not 100: GitHub answers 502 every time for page 3 of 100 of a run with about 300 jobs (ourostack/desk run 53000329403).
        const got = api.get(`repos/${repo}/actions/runs/${run.id}/jobs?filter=all&per_page=50&page=${page}`);
        all.push(...got.jobs);
        if (!got.jobs.length || all.length >= got.total_count) break;
      }
      const seen = new Set();
      return all.sort((a, b) => a.run_attempt - b.run_attempt).filter((j) => {
        const key = JSON.stringify([j.name, j.started_at, j.completed_at]);
        return !j.started_at || (!seen.has(key) && seen.add(key));
      });
    }),
    steps: (job) => once(steps, job.id, () => api.get(`repos/${repo}/actions/jobs/${job.id}`).steps ?? []),
    compare: (base, head) => once(compares, `${base}...${head}`, () => api.get(`repos/${repo}/compare/${base}...${head}?per_page=1`)),
    required,
  };
}

// The failed jobs of each attempt in which a required check failed: the check is often a gate that only waits for the
// jobs that run the tests.
export function failedJobs(jobs, required) {
  const failed = jobs.filter((j) => FAILED.has(j.conclusion));
  const attempts = new Set(failed.filter((j) => required.has(j.name)).map((j) => j.run_attempt));
  return failed.filter((j) => attempts.has(j.run_attempt));
}

// The lines a pull request adds and removes, file by file, or null where GitHub won't give them all.
function ownChange(compare) {
  const files = compare.files ?? [];
  if (files.length >= 300) return null;
  return JSON.stringify(files.map((f) => [f.filename, f.status, f.previous_filename ?? "",
    f.patch === undefined ? f.sha : f.patch.split("\n").filter((l) => /^[+-]/.test(l))]).sort((a, b) => a[0].localeCompare(b[0])));
}

const names = (compare) => (compare.files ?? []).map((f) => f.filename);

// The later builds that could show a failure passing: ones of the same workflow and queue that have the failed commit
// in them, or its tree, or the same pull request. A group is built on the group ahead, and its branch's name ends with that
// commit, so the list of runs answers what each build holds without asking GitHub. `builds` are all the queue's runs.
export function laterBuilds(builds) {
  const under = new Map(builds.map((r) => [r.head_sha, QUEUE_BRANCH.exec(r.head_branch)[3]]));
  const holds = (head, commit) => {
    for (let at = under.get(head), i = 0; at && i < under.size; at = under.get(at), i++) if (at === commit) return true;
    return false;
  };
  // Prefer a fully passing build so unrelated failed or cancelled builds need no job reads when it proves recovery.
  const preferred = [...builds].sort((a, b) => (a.conclusion !== "success") - (b.conclusion !== "success"));
  return (run) => {
    const [, branch, pr] = QUEUE_BRANCH.exec(run.head_branch);
    const tree = run.head_commit?.tree_id;
    return preferred.filter((r) => r.id !== run.id && r.workflow_id === run.workflow_id && r.created_at >= run.created_at).flatMap((build) => {
      const [, laterBranch, laterPr, base] = QUEUE_BRANCH.exec(build.head_branch);
      const found = { build, base, pullRequest: Number(laterPr), samePr: laterPr === pr,
        sameTree: Boolean(tree) && build.head_commit?.tree_id === tree, holds: holds(build.head_sha, run.head_sha) };
      return laterBranch === branch && (found.samePr || found.sameTree || found.holds) ? [found] : [];
    });
  };
}

// Whether a failed job later passed with nothing repaired: { kind, url, pullRequest, changed }, or null. `later` is what
// laterBuilds found for the run.
export function verdict(read, later, run, job) {
  const ranIt = (pass) => {
    const failed = read.steps(job).filter((s) => FAILED.has(s.conclusion)).map((s) => s.name);
    return !failed.length || read.steps(pass).some((s) => failed.includes(s.name) && s.conclusion === "success");
  };
  const passed = (jobs) => jobs.find((j) => j.name === job.name && j.conclusion === "success" && ranIt(j));
  const again = passed(read.jobs(run).filter((j) => j.run_attempt > job.run_attempt));
  if (again) return { kind: "chance", url: again.html_url, at: again.completed_at };
  for (const { build } of later.filter((l) => l.sameTree)) {
    const same = passed(read.jobs(build));
    if (same) return { kind: "chance", url: same.html_url };
  }
  const base = QUEUE_BRANCH.exec(run.head_branch)?.[3];
  for (const { build, base: laterBase, pullRequest, holds } of later) {
    const same = passed(read.jobs(build));
    if (!same) continue;
    let changed;
    if (holds) changed = names(read.compare(run.head_sha, build.head_sha));
    // The same pull request built again: the failed build's base has to be in it still, since taking out something that
    // was ahead could be the repair, and the pull request's own lines have to be the same.
    else {
      const onMain = read.compare(base, laterBase);
      if (onMain.status !== "ahead" && onMain.status !== "identical") continue;
      const before = ownChange(read.compare(base, run.head_sha));
      if (before === null || before !== ownChange(read.compare(laterBase, build.head_sha))) continue;
      changed = names(onMain);
    }
    return { kind: "not known", url: same.html_url, pullRequest, changed };
  }
  return null;
}

const ISSUES = `query($owner:String!,$name:String!,$after:String,$states:[IssueState!],$since:DateTime){repository(owner:$owner,name:$name){
  issues(first:50,after:$after,states:$states,filterBy:{since:$since}){pageInfo{hasNextPage endCursor} nodes{number title body state closedAt author{__typename}
    comments(last:100){nodes{body author{__typename}}}}}}}`;

// The open issues, and those closed since `since`.
export function issuesOf(api, repo, since) {
  const [owner, name] = repo.split("/");
  const all = [];
  for (const [states, from] of [["OPEN"], ["CLOSED", iso(since)]]) {
    for (let after = {}; ;) {
      const { nodes, pageInfo } = api.graphql(ISSUES, { owner, name, states, ...(from && { since: from }), ...after }).repository.issues;
      all.push(...nodes);
      if (!pageInfo.hasNextPage) break;
      after = { after: pageInfo.endCursor };
    }
  }
  return all;
}

// The records already written, by job: the tests each one has, and how many it had. Only a bot's words count.
export function recorded(issues) {
  const done = new Map();
  for (const text of issues.flatMap((i) => [i, ...i.comments.nodes]).filter((t) => t.author?.__typename === "Bot")) {
    for (const [, job, test, of] of (text.body ?? "").matchAll(RECORD)) {
      if (!done.has(job)) done.set(job, { tests: new Set(), of: Number(of) });
      done.get(job).tests.add(test);
    }
  }
  return done;
}

// The issue about a test: an open one, or one closed after the failure, since that fix came too late to have been for
// another. Its own earlier record counts most, then the whole name, then a long last part written alone, as people do.
export function issueFor(issues, test, failedAt) {
  const bare = test.split("::").at(-1);
  const names = [test, ...(bare !== test && bare.length >= BARE_NAME ? [bare] : [])];
  const rank = (issue) => {
    const own = `${issue.title}\n${issue.body}`;
    const comments = issue.comments.nodes.map((c) => c.body).join("\n");
    if ([issue, ...issue.comments.nodes].some((t) => t.author?.__typename === "Bot" && [...(t.body ?? "").matchAll(RECORD)].some((m) => m[2] === testId(test)))) return 0;
    for (const [i, name] of names.entries()) {
      if (mentions(own, name)) return 1 + 2 * i;
      if (mentions(comments, name)) return 2 + 2 * i;
    }
    return Infinity;
  };
  return issues.filter((i) => i.state === "OPEN" || i.closedAt > failedAt)
    .map((issue) => ({ issue, rank: rank(issue) })).filter((m) => m.rank < Infinity)
    .sort((a, b) => (a.issue.state !== "OPEN") - (b.issue.state !== "OPEN") || a.rank - b.rank || a.issue.number - b.issue.number)[0]?.issue ?? null;
}

export function recordText(repo, run, job, test, of, found) {
  const pr = QUEUE_BRANCH.exec(run.head_branch)?.[2];
  const why = !pr
    ? `it fails only sometimes: run again on the same commit, it [passed](${found.url}). That commit is a pull request's, so look first at whether its change is why.`
    : found.kind === "chance"
    ? `${CHANCE}: the same code [passed this job](${found.url}).`
    : `**not known**: it passed in [a later build](${found.url}) (#${found.pullRequest}), which has other changes too, and one of them could have repaired it: ${
      found.changed.slice(0, FILES_SHOWN).map((f) => `\`${plain(f)}\``).join(", ")}${found.changed.length > FILES_SHOWN ? `, and ${found.changed.length - FILES_SHOWN} more` : ""}.${
      OWN_TESTS_QUEUES[repo] ? " Until somebody shows it fails by chance, a pull request can still lose its place in the queue over this test. If you know it does, say \"fails by chance\" in a comment here, with the test's whole name and a link to a failed run." : ""}`;
  return `**${pr ? "A required check failed in the merge queue and passed later" : "A test failed on a pull request and passed when it was run again"}**

- Test: \`${plain(test)}\`
- Job: \`${plain(job.name)}\`, [failed](${job.html_url}) at ${job.completed_at} in [this run](https://github.com/${repo}/actions/runs/${run.id}), ${pr ? `building #${pr}` : `on ${run.head_sha}`}
- Verdict: ${why}

${marker(job.id, test, of)}`;
}

// Reads one repository and records what it finds. Returns what it did, one entry a test.
export function lookAt(api, repo, { since, now, queue = true, dryRun = false, log = console.log, warn = log }) {
  const runs = (queue ? runsFor(api, repo, "merge_group", since - RUN_LOOKBACK_MS, now) : []).filter((r) => QUEUE_BRANCH.test(r.head_branch ?? ""));
  const passedLater = laterBuilds(runs);
  const read = reader(api, repo);
  const done = [];
  let issues, written;
  // A cancelled run can already have failed a required check. The jobs, not the workflow's overall conclusion, decide
  // whether it failed or recovered. A run with no rerun or related later build is left unread to save the hourly allowance.
  const worth = runs.filter((r) => FAILED.has(r.conclusion) || r.conclusion === "cancelled" || r.run_attempt > 1)
    .map((run) => ({ run, later: passedLater(run) })).filter((w) => w.run.run_attempt > 1 || w.later.length);
  // Not one from a fork: a stranger would choose what the issue says.
  const again = runsFor(api, repo, "pull_request", since - RERUN_LOOKBACK_MS, now).filter((r) => r.run_attempt > 1 && r.head_repository?.full_name === repo && !(Date.parse(r.updated_at) < since));
  if (worth.length || again.length || runs.length) log(`${repo}: ${runs.length} queue runs, ${worth.length} that may have failed and later passed; ${again.length} pull request runs that were run again`);
  const needed = new Set(worth.flatMap(({ run, later }) => [run.id, ...later.map(({ build }) => build.id)]));
  read.prefetchJobs(runs.filter((run) => needed.has(run.id)));
  for (const { run, later } of [...worth, ...again.map((run) => ({ run, later: [] }))]) {
    try {
      const branch = QUEUE_BRANCH.exec(run.head_branch)?.[1];
      for (const job of branch ? failedJobs(read.jobs(run), read.required(branch)) : read.jobs(run).filter((j) => FAILED.has(j.conclusion))) {
        // A pull request's counts from when it passed.
        if (branch && Date.parse(job.completed_at) < since) continue;
        if (!issues) written = recorded(issues = issuesOf(api, repo, since - RERUN_LOOKBACK_MS));
        const before = written.get(String(job.id));
        if (before && before.tests.size >= before.of) continue;
        const found = verdict(read, later, run, job);
        if (!found || (!branch && Date.parse(found.at) < since)) continue;
        let text;
        try {
          text = api.log(job.html_url);
        } catch (error) {
          if (!/HTTP (404|410)/.test(error.message)) throw error;
          log(`${repo}: the log is gone: ${job.html_url}`);
          continue;
        }
        const tests = testsIn(text);
        if (!tests.length) log(`${repo}: ${job.name} failed and later passed, with no test named in its log: ${job.html_url}`);
        for (const test of tests) {
          if (before?.tests.has(testId(test))) continue;
          const body = recordText(repo, run, job, test, tests.length, found);
          let issue = issueFor(issues, test, job.completed_at);
          const where = issue ? `#${issue.number}` : "a new issue";
          if (issue) {
            if (!dryRun) api.post(`repos/${repo}/issues/${issue.number}/comments`, { body });
            issue.comments.nodes.push({ body, author: { __typename: "Bot" } });
          } else {
            const title = `${branch ? "Failed in the merge queue and passed later" : "Failed on a pull request and passed when run again"}: ${plain(test)}`.slice(0, 250);
            const made = dryRun ? { number: `new-${done.length}` } : api.post(`repos/${repo}/issues`, { title, body });
            issue = { number: made.number, title, body, state: "OPEN", author: { __typename: "Bot" }, comments: { nodes: [] } };
            issues.push(issue);
          }
          done.push({ repo, test, job: job.id, issue: issue.number, verdict: found.kind, body });
          log(`${repo}: ${plain(test)} (${job.name}, ${found.kind}) ${dryRun ? "would go" : "went"} on ${where}: ${job.html_url}`);
        }
      }
    } catch (error) {
      // GitHub can answer 502 each time it's asked for a big run's jobs, and that mustn't hide the runs after it.
      if (usedUp(error)) throw error;
      warn(`::warning::${repo} run ${run.id}: ${said(error)}`);
      if (!passing(error)) done.failed = true;
    }
  }
  return done;
}

// The failed tests a log names, as people write them: whatFailed's, and those of XCTest, Swift Testing and node:test.
export function failedIn(log) {
  const desk = [...log.matchAll(/^(?:\S+Z )?not ok: (.+?)\r?$/gm)].map((m) => m[1]); // desk's own runner
  const swift = [...log.matchAll(/✘ Test (?:"(.+?)"|(\w+)\(.*?\)) (?:failed|recorded an issue)/g)].map((m) => m[1] ?? m[2]);
  return [...new Set([...testsIn(log), ...namedTests(log).flatMap(({ failed }) => [...failed]).map((name) => /^-\[\S+ (\w+)\]$/.exec(name)?.[1] ?? name), ...swift, ...desk])];
}

const TO_LABEL = `query($owner:String!,$name:String!,$after:String,$since:DateTime){repository(owner:$owner,name:$name){label(name:"${PRIORITY}"){id}
  issues(first:50,after:$after,states:OPEN,filterBy:{since:$since}){pageInfo{hasNextPage endCursor} nodes{number title body createdAt author{__typename login} authorAssociation
    labels(first:50){nodes{name}} timelineItems(last:50,itemTypes:[LABELED_EVENT]){nodes{... on LabeledEvent{label{name}}}}
    comments(last:100){nodes{body author{__typename}}}}}}}`;

// Whether an issue is about a test: by its whole name, or a long last part written alone.
function naming(issue, test) {
  const text = asRecorded(`${issue.title}\n${issue.body}`), whole = asRecorded(test), bare = whole.split("::").at(-1);
  return mentions(text, whole) || (bare.length >= BARE_NAME && mentions(text, bare));
}

// Whether the recorder saw this issue's test fail and pass: by itself or nearly, or in more than one job. It also puts a record on a
// person's issue that only names the test in a comment, so there the issue itself has to name it. One that names it and isn't titled as
// being about a test may only plan it, so it takes two.
function comesAndGoes(issue, titled) {
  const byBot = (t) => t.author?.__typename === "Bot";
  const records = [issue, ...issue.comments.nodes].filter((t) => byBot(t) && (byBot(issue) || naming(issue, /^- Test: `(.+)`$/m.exec(t.body)?.[1] ?? "no name")))
    .flatMap((t) => [...(t.body ?? "").matchAll(RECORD)]);
  return (titled && records.some((m) => Number(m[3]) < TOGETHER)) || new Set(records.map((m) => m[1])).size > 1;
}

// The jobs that failed in any attempt of a run, until there are enough to read.
function failedOf(api, repo, run) {
  const failed = [];
  for (let page = 1, seen = 0; failed.length < JOBS_READ; page++) {
    const got = gone(() => api.get(`repos/${repo}/actions/runs/${run}/jobs?filter=all&per_page=50&page=${page}`));
    if (!got?.jobs.length) break;
    failed.push(...got.jobs.filter((j) => FAILED.has(j.conclusion)));
    if ((seen += got.jobs.length) >= got.total_count) break;
  }
  return failed;
}

// Whether a run the issue links failed a test that the issue names, by itself or nearly.
function namesAFailure(api, issue) {
  const text = `${issue.title}\n${issue.body}`;
  const jobs = new Map();
  for (const [, repo, run, job] of text.matchAll(/github\.com\/(ourostack\/[\w.-]+)\/actions\/runs\/(\d+)(?:\/attempts\/\d+)?(?:\/job\/(\d+))?/g)) {
    if (jobs.size >= JOBS_READ) break;
    if (job) jobs.set(job, `https://github.com/${repo}/actions/runs/${run}/job/${job}`);
    else for (const j of failedOf(api, repo, run)) jobs.set(String(j.id), j.html_url);
  }
  return [...jobs.values()].slice(0, JOBS_READ).some((url) => {
    const failed = failedIn(gone(() => api.log(url)) ?? "");
    return failed.length < TOGETHER && failed.some((test) => naming(issue, test));
  });
}
function gone(read) {
  try {
    return read();
  } catch (error) {
    if (!/HTTP (404|410)/.test(error.message)) throw error;
  }
}

// Labels what's known to come and go. Once: where somebody took the label off, it stays off. Returns the issues' numbers.
export function raise(api, repo, { since, dryRun = false, log = console.log, warn = log }) {
  const [owner, name] = repo.split("/");
  const raised = [];
  let exists;
  for (let after = {}; ;) {
    const { label, issues } = api.graphql(TO_LABEL, { owner, name, since: iso(since), ...after }).repository;
    exists ??= Boolean(label);
    for (const issue of issues.nodes) {
      const had = [...issue.labels.nodes, ...issue.timelineItems.nodes.map((e) => e.label)].map((l) => l?.name);
      if (had.includes(PRIORITY) || aboutRedMain(issue)) continue; // a red main already goes ahead of `priority`
      const person = issue.author?.__typename !== "Bot";
      if (person && !mayDecide(issue)) continue;
      const titled = !person || ABOUT_A_TEST.test(issue.title);
      const filed = person && titled && Date.parse(issue.createdAt) >= since;
      try {
        if (!comesAndGoes(issue, titled) && !(filed && namesAFailure(api, issue))) continue;
      } catch (error) {
        if (usedUp(error)) throw error;
        warn(`::warning::${repo} #${issue.number}: ${said(error)}`);
        continue;
      }
      if (!dryRun) {
        if (!exists) api.post(`repos/${repo}/labels`, { name: PRIORITY, description: "Somebody is waiting for this now", color: "8250df" });
        exists = true;
        api.post(`repos/${repo}/issues/${issue.number}/labels`, { labels: [PRIORITY] });
      }
      raised.push(issue.number);
      log(`${repo}: #${issue.number} ${dryRun ? "would get" : "got"} \`${PRIORITY}\`: ${plain(issue.title)}`);
    }
    if (!issues.pageInfo.hasNextPage) return raised;
    after = { after: issues.pageInfo.endCursor };
  }
}

export function gh(env = process.env) {
  let calls = 0;
  const call = (args, token, input) => {
    calls++;
    return JSON.parse(execFileSync("gh", ["api", ...args], {
      encoding: "utf8", input, maxBuffer: 256 * 1024 * 1024, env: { ...env, ...(token && { GH_TOKEN: token }) }, stdio: ["pipe", "pipe", "pipe"],
    }));
  };
  return {
    calls: () => calls,
    get: (path) => call([path], env.READ_TOKEN),
    graphql: (query, variables) => call(["graphql", "--input", "-"], env.READ_TOKEN, JSON.stringify({ query, variables })).data,
    post: (path, body) => call(["-X", "POST", path, "--input", "-"], undefined, JSON.stringify(body)),
    log: (url) => (calls++, jobLog(url)),
  };
}

export function main(argv, api = gh(), { now = Date.now(), log = console.log, warn = log } = {}) {
  const dryRun = argv.includes("--dry-run");
  const given = argv.includes("--since") ? argv[argv.indexOf("--since") + 1] : "";
  const since = given ? Date.parse(given) : now - DEFAULT_HOURS * HOUR;
  if (Number.isNaN(since)) throw new Error(`not a time: ${given}`);
  log(`Failures that later passed, since ${iso(since)}${dryRun ? " (dry run: nothing is written)" : ""}`);
  let failed = false, count = 0;
  const attempt = (what, work) => {
    try {
      return work();
    } catch (error) {
      if (passing(error)) warn(`::warning title=infra::${what}: ${said(error)}`);
      else {
        warn(`::warning::${what}: ${said(error)}`);
        failed = true;
      }
    }
  };
  for (const { repo, queue } of attempt("listing repositories", () => publicRepos(api)) ?? []) {
    attempt(repo, () => {
      const done = lookAt(api, repo, { since, now, queue, dryRun, log, warn });
      count += done.length;
      failed ||= Boolean(done.failed);
    });
    attempt(`${repo}, labelling`, () => raise(api, repo, { since, dryRun, log, warn }));
  }
  log(`${count} ${dryRun ? "to record" : "recorded"}${api.calls ? `, after ${api.calls()} calls to GitHub` : ""}`);
  return failed ? 1 : 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) process.exitCode = main(process.argv.slice(2));
