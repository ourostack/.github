// A queued PR that fails its own tests fails every group built on top of it, because they all contain its change. GitHub
// takes it out only once everything ahead has settled, which can be hours later (ourostack/.github#954). This finds it
// from the jobs of the groups being built now. tools/rearm-merges/rearm-merges.mjs calls it.

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";

// Queues where this is on, with the jobs that count: ones that test the code itself and that a required check waits for.
// Leave out jobs that ask something outside (an advisory database, a registry), since those can start failing for everybody.
export const OWN_TESTS_QUEUES = {
  "ourostack/ouroboros": /^(rust \(.+\)|local install|ouro-sim & ouro-eval|lived-in gate|coverage-shard \(\d+\)|prepass|static-checks|integration-hermetic|integration-eval-sandbox)$/,
};

// Half of single failures were flaky in the replay on #954, and three failures of one job can still be three different ones:
// #4503 lost its place that way, for a taken port. So the builds on top have to fail on the same thing.
export const FAILURES_ON_TOP = 2;
export const MARKER = "<!-- ourostack:rearm-merges:own-tests -->";
// Added when the one taken out had no build yet: no build restarted, so what they said before still counts.
export const NOTHING_REBUILT = "<!-- ourostack:rearm-merges:nothing-rebuilt -->";

const CHECKS = "totalCount pageInfo{hasNextPage endCursor} nodes{... on CheckRun{name conclusion startedAt detailsUrl title summary checkSuite{workflowRun{workflow{name}}}}}";
const JOBS = `statusCheckRollup{contexts(first:100){${CHECKS}}}`;
const GROUPS_QUERY = `query($owner:String!,$name:String!){repository(owner:$owner,name:$name){
  defaultBranchRef{target{oid ... on Commit{${JOBS}}}}
  mergeQueue{entries(first:50){nodes{baseCommit{oid} headCommit{oid ${JOBS}} pullRequest{id number url}}}}}}`;
const MORE_CHECKS = `query($owner:String!,$name:String!,$oid:GitObjectID!,$after:String!){repository(owner:$owner,name:$name){object(oid:$oid){... on Commit{statusCheckRollup{contexts(first:100,after:$after){${CHECKS}}}}}}}`;
const COMMENTS = `query($owner:String!,$name:String!,$since:DateTime!,$after:String){repository(owner:$owner,name:$name){pullRequests(first:100,after:$after,orderBy:{field:UPDATED_AT,direction:DESC}){
  pageInfo{hasNextPage endCursor} nodes{updatedAt timelineItems(since:$since,last:50,itemTypes:[ISSUE_COMMENT]){nodes{... on IssueComment{body createdAt}}}}}}}`;

// The newest run of each job on a commit.
function jobsOf(commit, counted = () => true) {
  const jobs = new Map();
  for (const c of commit?.statusCheckRollup?.contexts?.nodes ?? []) {
    const workflow = c?.checkSuite?.workflowRun?.workflow?.name;
    if (!workflow || !counted(c)) continue;
    const key = `${workflow} / ${c.name}`;
    // A rerun that hasn't started has no start time yet, and it's the newest.
    const at = c.startedAt ?? "9";
    if (!jobs.has(key) || at >= jobs.get(key).at) jobs.set(key, { ...c, at });
  }
  return jobs;
}

// Main's commit has its queue build's jobs and then a push run of the same ones, which may be skipped or still going.
const finished = (c) => c.conclusion === "SUCCESS" || c.conclusion === "FAILURE";

// Each group being built, front first.
export const builtGroups = (repository) => (repository?.mergeQueue?.entries?.nodes ?? []).filter((e) => e?.headCommit && e.baseCommit && e.pullRequest)
  .map((e) => ({ head: e.headCommit.oid, base: e.baseCommit.oid, pullRequest: e.pullRequest, jobs: jobsOf(e.headCommit) }));

function readGroups(gql, owner, name) {
  const { repository } = gql(GROUPS_QUERY, { owner, name });
  for (const commit of [repository?.defaultBranchRef?.target, ...(repository?.mergeQueue?.entries?.nodes ?? []).map((e) => e?.headCommit)]) {
    const all = commit?.statusCheckRollup?.contexts;
    for (let page = all; page?.pageInfo?.hasNextPage;) {
      page = gql(MORE_CHECKS, { owner, name, oid: commit.oid, after: page.pageInfo.endCursor }).repository.object.statusCheckRollup.contexts;
      all.nodes.push(...page.nodes);
    }
  }
  return repository;
}

// When this last took a PR out, looking back to that time, or "". Its comment updates the PR, so PRs last updated before then
// can't hold a newer one.
function lastRemoval(gql, owner, name, since) {
  let newest = "";
  // No cursor on the first page: gh sends a null one as the word "null", which GitHub refuses.
  for (let cursor = {}; ;) {
    const { nodes, pageInfo } = gql(COMMENTS, { owner, name, since, ...cursor }).repository.pullRequests;
    for (const c of nodes.flatMap((pr) => pr.timelineItems.nodes)) if (c.body.includes(MARKER) && !c.body.includes(NOTHING_REBUILT) && c.createdAt >= since && c.createdAt > newest) newest = c.createdAt;
    if (!pageInfo.hasNextPage || nodes.at(-1).updatedAt < (newest || since)) return newest;
    cursor = { after: pageInfo.endCursor };
  }
}

// Answers whether this took a PR out at or after a time. A page takes seconds to read and many jobs can ask, so it remembers.
export function removals(gql, owner, name) {
  let from, newest = "";
  return (since) => {
    if (!newest && (from === undefined || since < from)) newest = lastRemoval(gql, owner, name, from = since);
    return newest >= since;
  };
}

// What a job's log says failed: Rust and Vitest tests and lived-in scenarios by name, and compile and lint errors by code and
// file. A line number would differ between builds, since other changes move the code. A log with none of these can't blame anybody.
export function whatFailed(log) {
  const said = new Set();
  let error, linted, scenarios = false;
  for (const raw of log.split("\n")) {
    const line = raw.replace(/^\uFEFF?\d{4}-\d\d-\d\dT[\d:.]+Z ?/, "").replace(/\x1b\[[0-9;]*[A-Za-z]/g, "").trimEnd();
    const test = /^test (.+?)(?: - should panic)? \.\.\. FAILED$/.exec(line) ?? /^\s*FAIL\s+(\S.* > .+)$/.exec(line);
    if (test) said.add(test[1]);
    const at = error && /^\s*--> (.+?):\d+:\d+$/.exec(line);
    if (at) said.add(`${error} in ${at[1].replaceAll("\\", "/")}`);
    // GitHub puts ##[error] before the lines it recognises.
    const type = /^(?:##\[error\])?(\S.*?)\(\d+,\d+\): (error TS\d+):/.exec(line);
    if (type) said.add(`${type[2]} in ${type[1]}`);
    // ESLint names the file on its own line, then each error under it with its rule last.
    linted = /^\/\S+\.[cm]?[jt]sx?$/.exec(line)?.[0] ?? (line.trim() ? linted : undefined);
    const lint = linted && /^\s+\d+:\d+\s+error\s.*\s(\S+)$/.exec(line);
    if (lint) said.add(`${lint[1]} in ${linted}`);
    // The lived-in gate's JSON, one id a line.
    if (/^\s*"failed_ids": \[$/.test(line)) scenarios = true;
    else if (scenarios) {
      const id = /^\s*"(.+)",?$/.exec(line);
      if (id) said.add(`scenario ${id[1]}`);
      else scenarios = false;
    }
    error = /^(error(?:\[\w+\]|: .+))/.exec(line)?.[1];
  }
  return said;
}

// whatFailed also names compile and lint errors, which aren't tests and don't fail by chance.
const NOT_A_TEST = /^error(\[\w+\])?(:(?!:)|\s)|^error TS\d+ in | in \/\S+\.[cm]?[jt]sx?$/;
export const isTest = (failed) => !NOT_A_TEST.test(failed);

// tools/queue-flakes leaves one of these on a test's issue for each failure in a queue that passed later.
export const RECORD = /<!-- ourostack:queue-flakes job=(\d+) test=([0-9a-f]+) of=(\d+) -->/g;
export const CHANCE = "**chance**";
export const testId = (test) => createHash("sha256").update(test).digest("hex").slice(0, 12);
// A lived-in scenario's log gives only its letter, so people write "Scenario J" as well.
export const mentions = (text, name) => new RegExp(`(?<![\\w:])${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/^scenario /, "[Ss]cenario ")}(?![\\w:])`).test(text ?? "");

const OPEN_ISSUES = `query($owner:String!,$name:String!,$after:String){repository(owner:$owner,name:$name){
  issues(first:50,after:$after,states:OPEN){pageInfo{hasNextPage endCursor} nodes{number title body author{__typename}
    comments(last:100){nodes{body author{__typename}}}}}}}`;
function openIssues(gql, owner, name) {
  const all = [];
  for (let after = {}; ;) {
    const { nodes, pageInfo } = gql(OPEN_ISSUES, { owner, name, ...after }).repository.issues;
    all.push(...nodes);
    if (!pageInfo.hasNextPage) return all;
    after = { after: pageInfo.endCursor };
  }
}

// Whether somebody's own words say that a test fails by chance, with a failed run: not what they quote, ask or deny.
function saysSo(body) {
  const own = body.split("\n").filter((line) => !/^\s*>/.test(line)).join("\n");
  return /\/actions\/runs\/\d/.test(own) && own.split(/(?<=[.!?])(?=\s)|\n/).some((sentence) => !/\?\W*$/.test(sentence) && sentence.split(/[,;:]|\b(?:but|and|so)\b/)
    .some((clause) => /\b(by chance|flaky)\b/i.test(clause) && !/(\b(not|never|no longer|cannot)\b|n['’]t\b).*\b(by chance|flaky)\b/i.test(clause)));
}

// Whether an issue shows that a test fails by chance: the recorder saw the same code fail and pass, a person's issue gives the
// test's whole name and links a failed run, or somebody answers the recorder's record of the test. When the answer came before that
// record, or the issue has records of more than one test, it has to name the one it's about. Many issues only plan a test, and other tests share the short
// names, so neither counts. Nor does the recorder's "not known": the builds on top of a change that broke a test get one too, once that change is out.
export function saysChance(issue, test) {
  const byBot = (t) => t.author?.__typename === "Bot";
  const records = [issue, ...issue.comments.nodes].filter(byBot).flatMap((t) => [...(t.body ?? "").matchAll(RECORD)].map((m) => ({ id: m[2], chance: t.body.includes(`Verdict: ${CHANCE}`) })));
  const recorded = records.filter((r) => r.id === testId(test));
  if (recorded.some((r) => r.chance)) return true;
  if (!byBot(issue) && mentions(`${issue.title}\n${issue.body}`, test) && /\/actions\/runs\/\d/.test(issue.body ?? "")) return true;
  const alone = records.every((r) => r.id === testId(test));
  const first = issue.comments.nodes.findIndex((t) => byBot(t) && [...(t.body ?? "").matchAll(RECORD)].some((m) => m[2] === testId(test)));
  const inBody = byBot(issue) && [...(issue.body ?? "").matchAll(RECORD)].some((m) => m[2] === testId(test));
  return recorded.length > 0 && issue.comments.nodes.some((t, at) => !byBot(t) && saysSo(t.body ?? "") && ((alone && (inBody || at > first)) || [test, plain(test)].some((name) => mentions(asRecorded(t.body), asRecorded(name)))));
}

// A pull request's author writes this text, and it goes into a comment and the run's summary: no Markdown, no mentions, one line.
export const asRecorded = (text) => text.replace(/[^\x20-\x7e]/g, " ").replaceAll("`", "'");
// GitHub reads ##[error] as a command wherever it stands in a log line, and drops what comes before it.
export const plain = (text) => asRecorded(text).replaceAll("##[", "[").slice(0, 200);

// The merge keeper's app may not read job logs, but the workflow's own token can read a public repository's.
const readText = (...args) => execFileSync("gh", ["api", ...args, "--allow-escape-sequences"], { encoding: "utf8", maxBuffer: 256 * 1024 * 1024, env: { ...process.env, ...(process.env.READ_TOKEN && { GH_TOKEN: process.env.READ_TOKEN }) } });
// A job's page is usually .../actions/runs/<run>/job/<id>, but a check GitHub made for a job that never started is .../runs/<id>
// (ourostack/ouroboros run 53028426620, 2026-12-31): reading it asks for the log, whose 404 the callers already handle.
export function jobLogPath(url) {
  const [, repo, id] = /github\.com\/([^/]+\/[^/]+)\/(?:actions\/runs\/\d+\/job|runs)\/(\d+)/.exec(url ?? "") ?? [];
  if (!id) throw new Error(`not a job's page: ${url}`);
  return `repos/${repo}/actions/jobs/${id}/logs`;
}
export function jobLog(url) {
  return readText(jobLogPath(url));
}
export const pullDiff = ({ url }) => readText("-H", "Accept: application/vnd.github.v3.diff", url.replace("https://github.com/", "repos/").replace("/pull/", "/pulls/"));

// Queues where a build that only ran out of time is known by its jobs: the ones with tests whose failures FAILING finds in an unfinished
// log, and the ones that can't fail by themselves, because they only pass on what the jobs before them said.
export const SLOW_QUEUES = {
  "ourostack/ouro-ui": { tests: /^browser \(\d+\/\d+\)$/, repeats: /^(coverage|ci)$/ },
};
// Lines for a failed test or file while the run is still going: Vitest's own, where ❯ before a file means it failed, and the ones
// ouro-ui prints at once because Vitest waits for the file to end. whatFailed reads only the closing summary.
const FAILING = /^(?:\S+Z )?\s*(?:[×✗✖]\s|❯ .*\(\d+ tests?\b|\[ouro-ui\] Vitest: .+ failed(?: after \d+ ms)?: )/m;
// Another step's time limit, such as a checkout that was tried again, doesn't say why the job failed.
const OUT_OF_TIME = /^(?:The action 'Browser tests' has timed out after \d+ minutes?\.|The job .*has exceeded the maximum execution time of .+)$/;
// GitHub ends a job at its own time limit as cancelled, and only its annotation says why.
const UNFINISHED = `query($owner:String!,$name:String!,$oid:GitObjectID!){repository(owner:$owner,name:$name){object(oid:$oid){... on Commit{checkSuites(first:100){pageInfo{hasNextPage}
  nodes{checkRuns(first:50,filterBy:{checkType:LATEST,conclusions:[FAILURE,TIMED_OUT,CANCELLED]}){pageInfo{hasNextPage} nodes{id name conclusion detailsUrl}}}}}}}}`;
const NOTES = "query($ids:[ID!]!){nodes(ids:$ids){... on CheckRun{id annotations(first:20){nodes{message}}}}}";

// The test jobs of a queue build that ran out of time, when nothing else went wrong there and no test failed. Logs are read last.
export function onlyRanOutOfTime(gql, repo, oid, { readLog = jobLog, queues = SLOW_QUEUES } = {}) {
  const { tests, repeats } = queues[repo] ?? {};
  if (!tests) return [];
  const [owner, name] = repo.split("/");
  const suites = gql(UNFINISHED, { owner, name, oid }).repository?.object?.checkSuites;
  if (!suites || [suites, ...suites.nodes.map((s) => s.checkRuns)].some((page) => page.pageInfo.hasNextPage)) return [];
  const jobs = suites.nodes.flatMap((s) => s.checkRuns.nodes).filter((job) => !repeats.test(job.name));
  const own = (job) => tests.test(job.name);
  if (!jobs.some(own) || jobs.length > 100 || jobs.some((job) => !own(job) && job.conclusion !== "CANCELLED")) return [];
  const notes = new Map(gql(NOTES, { ids: jobs.map(({ id }) => id) }).nodes.map(({ id, annotations }) => [id, annotations.nodes]));
  const late = (job) => notes.get(job.id)?.some(({ message }) => OUT_OF_TIME.test(message)) ?? false;
  // Another job that was cancelled says nothing, unless that was for its own time.
  if (!jobs.every((job) => own(job) === late(job))) return [];
  const slow = jobs.filter(own);
  const clean = ({ detailsUrl }) => {
    const log = readLog(detailsUrl).replace(/\x1b\[[0-9;]*[A-Za-z]/g, "");
    return !whatFailed(log).size && !FAILING.test(log);
  };
  return slow.every(clean) ? slow.map(({ name: job, detailsUrl: url }) => ({ job, url })) : [];
}

// Whether a diff brings a Rust test that wasn't there before. The test has to be in a file its module can be in, because others may
// share its last name. When that file loses a function too, it may be the same test under a new name, so that doesn't count.
export function addsTest(diff, test) {
  const [, module, name] = /^(\w+)::(?:\w+::)*(\w+)$/.exec(test) ?? [];
  if (!name) return false;
  const functions = (text, sign) => [...text.matchAll(new RegExp(`^\\${sign}.*\\bfn (\\w+)`, "gm"))].map((m) => m[1]);
  const added = functions(diff, "+");
  if (functions(diff, "-").includes(name)) return false;
  return diff.split(/^diff --git /m).some((file) => {
    const path = /^\+\+\+ b\/(.+)\.rs$/m.exec(file)?.[1].split("/") ?? [];
    return (path.includes(module) || (module === "tests" && /^(lib|main)$/.test(path.at(-1)))) && functions(file, "+").includes(name)
      && functions(file, "-").every((gone) => added.includes(gone));
  });
}

// In ouroboros a Mac tests only some of the queue's builds, so two on top seldom fail beside the one that broke. It looks for that
// one itself, and says so in the required check on that build (engine/tools/queue_macos.py there, ourostack/ouroboros#5604). A test
// known to fail by chance counts here all the same: that check stays failed, so nothing could merge while the pull request stayed.
export const A_MAC_BLAMES = "The Mac tests fail with this change";
export function blamedByAMac(repository) {
  for (const entry of repository?.mergeQueue?.entries?.nodes ?? []) {
    const checks = entry?.headCommit?.statusCheckRollup?.contexts?.nodes ?? [];
    const verdict = checks.find((c) => c?.name === "rust-v2" && c.conclusion === "FAILURE" && c.title === A_MAC_BLAMES);
    if (!verdict || !entry.pullRequest) continue;
    // Several Macs can share one build, with a check each, so the one that failed is the one to name (ourostack/ouroboros#5604).
    const macs = checks.filter((c) => c?.name?.startsWith("rust-v2 on macOS"));
    const mac = macs.findLast((c) => c.conclusion === "NEUTRAL") ?? macs[0] ?? verdict;
    return { pullRequest: entry.pullRequest, head: entry.headCommit.oid, job: mac.name, url: mac.detailsUrl, what: /^- `(.+)`$/m.exec(mac.summary ?? "")?.[1] ?? "the Mac tests", again: [] };
  }
  return null;
}

// A log that names nothing whatFailed knows, such as a new lint's, still says something when the job's own command failed: the
// job itself is then what failed (ourostack/ouroboros#6197). A lost machine or a failed upload ends in other words.
const UNNAMED = "the whole job ";
export function blamable(log, job) {
  const said = whatFailed(log);
  if (!said.size && /##\[error\]Process completed with exit code \d+\.\s*$/m.test(log)) said.add(`${UNNAMED}${job}`);
  return said;
}

// A test can fail twice by chance, and a compile or lint error can't. With only one build on top to show it,
// ourostack/ouroboros#6158 stayed: the next one behind it broke on something else first.
const neededOnTop = (failed) => (isTest(failed) ? FAILURES_ON_TOP : 1);

// The first PR in the queue whose own change fails something (`what`): it failed here, failed again in enough builds on top, and no
// build ahead failed on it. It counts in whichever job it turns up: a queue build stops its other jobs at the first failure, and
// each system tests in its own slices, so the same failure shows in different jobs (#1395). One of those jobs has to have passed
// in the build directly ahead (or on main's commit), and none in this build or one on top. A build that skipped a job proves nothing: its
// change can still be what breaks it. The pass has to be newer than the last removal too. Otherwise a job that starts failing for
// everybody would take out one PR after another, each blamed by a pass from before the trouble. A test `known` to fail by chance
// blames nobody: one took out #5150 and #5337, which had done nothing wrong.
// When the build directly ahead passed none of those jobs, but one further ahead did, a test the pull request itself `adds` is still
// its own: other tests failing by chance hid #5854, whose new test failed every build behind it for hours.
export function failsItsOwnTests(repository, counts, what, removed = () => false, known = () => false, adds = () => false) {
  const groups = builtGroups(repository);
  const byHead = new Map(groups.map((g) => [g.head, g]));
  const main = repository?.defaultBranchRef?.target;
  const mainJobs = main ? jobsOf(main, finished) : new Map();
  const before = (group) => byHead.get(group.base)?.jobs ?? (main && group.base === main.oid ? mainJobs : new Map());
  const contains = (group, other) => {
    let at = group;
    for (let i = 0; at && i < groups.length; i++) if ((at = byHead.get(at.base)) === other) return true;
    return false;
  };
  // The jobs of every build ahead of this one, nearest first, and then main's.
  const ahead = (group) => {
    const all = [];
    for (let at = group, i = 0; at && i <= groups.length; at = byHead.get(at.base), i++) all.push(before(at));
    return all;
  };
  const failures = (jobs) => [...jobs].filter(([, job]) => job.conclusion === "FAILURE" && counts.test(job.name));
  const failedOn = (jobs, failed) => failures(jobs).filter(([, job]) => what(job).has(failed)).map(([key]) => key);
  const passIn = (jobs, keys) => keys.map((key) => jobs.get(key)).find((job) => job?.conclusion === "SUCCESS");
  for (const group of groups) {
    const onTop = groups.filter((g) => contains(g, group));
    // Reading a log costs a request, so first see whether enough builds failed at all.
    if (!onTop.some((g) => failures(g.jobs).length)) continue;
    const builds = ahead(group);
    for (const [, job] of failures(group.jobs)) {
      for (const failed of what(job)) {
        const again = onTop.map((g) => ({ number: g.pullRequest.number, keys: failedOn(g.jobs, failed) })).filter((g) => g.keys.length);
        if (again.length < neededOnTop(failed)) continue;
        const keys = [...new Set([...failedOn(group.jobs, failed), ...again.flatMap((g) => g.keys)])];
        if ([group, ...onTop].some((g) => passIn(g.jobs, keys))) continue;
        // The nearest one, so that a job failing for everybody costs only one its place here too.
        const passed = builds.map((jobs) => passIn(jobs, keys)).find(Boolean), passedAhead = Boolean(passIn(builds[0], keys));
        if (!passed || removed(passed.at) || (!passedAhead && !adds(group.pullRequest, failed))) continue;
        if (builds.some((jobs) => failedOn(jobs, failed).length) || known(failed)) continue;
        return { pullRequest: group.pullRequest, head: group.head, job: job.name, url: job.detailsUrl, what: failed, again: again.map((g) => g.number), own: !passedAhead };
      }
    }
  }
  return null;
}

const sleepSync = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const DEQUEUE = `mutation($id:ID!){dequeuePullRequest(input:{id:$id}){clientMutationId}}`;
const STILL_IN = `query($id:ID!){node(id:$id){... on PullRequest{isInMergeQueue}}}`;
const COMMENT = `mutation($id:ID!,$b:String!){addComment(input:{subjectId:$id,body:$b}){commentEdge{node{id}}}}`;
export const UNSAY = `mutation($id:ID!){deleteIssueComment(input:{id:$id}){clientMutationId}}`;

export function whyItLeft({ pullRequest, job, url, what, again, own }) {
  const unnamed = what.startsWith(UNNAMED);
  const onTop = `${again.length} ${again.length === 1 ? "build" : "builds"} on top of this one (${again.map((n) => `#${n}`).join(", ")})`;
  const how = own
    ? `This change adds that test, and it failed again in ${onTop}. Nothing behind this could merge while it stayed. The change may clash with something that has landed since.`
    : again.length
    ? `The build just before this one passed ${unnamed ? "that job" : "a job that shows this failure"}, and it failed again in ${onTop}. Nothing behind this could merge while it stayed.`
    : "The tests passed without it, and failed twice with it. Nothing behind it could merge while it stayed.";
  return `Taken out of the merge queue: [\`${job}\`](${url}) fails with this change${unnamed ? ". Its log says why, in words the merge keeper can't read" : `, on \`${plain(what)}\``}. ${how}\n\nFix it and push, then queue it again with \`gh ouro-pr merge ${pullRequest.url}\`. If the failure isn't this change's, that command queues it again as it is.\n\n${MARKER}`;
}

// Says why on the pull request, takes it out of the queue, and checks that it left.
export function takeOut(gql, { repo, number, id }, body, sleep = sleepSync) {
  let refused;
  // Said first: without it, rearm-merges would take this for a conflict and queue the PR again unfixed.
  const said = gql(COMMENT, { id, b: body }).addComment?.commentEdge?.node?.id;
  try {
    gql(DEQUEUE, { id });
  } catch (err) {
    refused = err;
  }
  // A dequeue can work and still answer with an error, or be denied without one, so look before saying it's out.
  const left = () => gql(STILL_IN, { id }).node?.isInMergeQueue === false;
  if (![0, 2000, 5000].some((ms) => { if (ms) sleep(ms); return left(); })) {
    if (said) gql(UNSAY, { id: said });
    throw refused ?? new Error(`GitHub left ${repo}#${number} in the queue`);
  }
}

// At most one a queue each run: taking it out rebuilds every group behind it, so what they said no longer counts.
export function removeOwnFailures(gql, { dryRun = false, log = console.log, queues = OWN_TESTS_QUEUES, sleep = sleepSync, readLog = jobLog, readDiff = pullDiff } = {}) {
  let removed = 0;
  for (const [repo, counts] of Object.entries(queues)) {
    const [owner, name] = repo.split("/");
    const repository = readGroups(gql, owner, name);
    const logs = new Map();
    const what = ({ detailsUrl, name: job }) => {
      if (!logs.has(detailsUrl)) {
        let said = new Set();
        try {
          said = blamable(readLog(detailsUrl), job);
          if (!said.size) log(`${detailsUrl} failed, but its log doesn't say on what, so it blames nobody`);
        } catch (err) {
          log(`::warning title=own tests::couldn't read ${detailsUrl}, so it blames nobody: ${String(err.stderr || err.message).trim().split("\n")[0]}`);
        }
        logs.set(detailsUrl, said);
      }
      return logs.get(detailsUrl);
    };
    let issues;
    const known = (failed) => {
      if (!isTest(failed)) return false;
      try {
        issues ??= openIssues(gql, owner, name);
      } catch (err) {
        issues = null;
        log(`::warning title=own tests::couldn't read the open issues of ${repo}, so \`${plain(failed)}\` blames nobody: ${String(err.stderr || err.message).trim().split("\n")[0]}`);
      }
      const issue = issues?.find((i) => saysChance(i, failed));
      if (issue) log(`${repo}: \`${plain(failed)}\` fails in the queue, but open issue #${issue.number} shows it fails by chance, so it blames nobody`);
      return !issues || Boolean(issue);
    };
    const diffs = new Map();
    const adds = (pr, failed) => {
      try {
        if (!diffs.has(pr.url)) diffs.set(pr.url, readDiff(pr));
      } catch (err) {
        diffs.set(pr.url, "");
        log(`::warning title=own tests::couldn't read what ${pr.url} changes, so a test it adds blames nobody: ${String(err.stderr || err.message).trim().split("\n")[0]}`);
      }
      return addsTest(diffs.get(pr.url), failed);
    };
    const found = blamedByAMac(repository) ?? failsItsOwnTests(repository, counts, what, removals(gql, owner, name), known, adds);
    if (!found) {
      // The counts show whether the token could read the jobs: with none read, nothing would ever be found.
      const groups = builtGroups(repository);
      log(`${repo}: no queued PR is failing its own tests (${groups.length} builds, ${groups.reduce((n, g) => n + g.jobs.size, 0)} jobs and ${logs.size} logs read)`);
      continue;
    }
    const why = `${repo}#${found.pullRequest.number}: ${found.job} fails with its change on ${found.what.startsWith(UNNAMED) ? "something its log doesn't name" : `\`${plain(found.what)}\``}${found.again.length ? `, and again in the builds of ${found.again.map((n) => `#${n}`).join(", ")}` : ", twice"}`;
    if (dryRun) {
      log(`would dequeue ${why}`);
      continue;
    }
    takeOut(gql, { repo, ...found.pullRequest }, whyItLeft(found), sleep);
    removed++;
    log(`dequeued ${why}`);
  }
  return removed;
}
