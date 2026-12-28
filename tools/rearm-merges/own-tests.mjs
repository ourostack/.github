// A queued PR that fails its own tests fails every group built on top of it, because they all contain its change. GitHub
// takes it out only once everything ahead has settled, which can be hours later (ourostack/.github#954). This finds it
// from the jobs of the groups being built now. tools/rearm-merges/rearm-merges.mjs calls it.

// Queues where this is on, with the jobs that count: ones that test the code itself and that a required check waits for.
// Leave out jobs that ask something outside (an advisory database, a registry), since those can start failing for everybody.
export const OWN_TESTS_QUEUES = {
  "ourostack/ouroboros": /^(rust \(.+\)|local install|ouro-sim & ouro-eval|lived-in gate|coverage-shard \(\d+\)|prepass|static-checks|integration-hermetic|integration-eval-sandbox)$/,
};

// Half of single failures were flaky in the replay on #954; three of the same job, with no pass among them, never were.
export const FAILURES_ON_TOP = 2;
const MARKER = "<!-- ourostack:rearm-merges:own-tests -->";

const CHECKS = "totalCount pageInfo{hasNextPage endCursor} nodes{... on CheckRun{name conclusion startedAt detailsUrl checkSuite{workflowRun{workflow{name}}}}}";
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
    for (const c of nodes.flatMap((pr) => pr.timelineItems.nodes)) if (c.body.includes(MARKER) && c.createdAt >= since && c.createdAt > newest) newest = c.createdAt;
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

// The first PR in the queue whose own change fails a job: the job passed in the build directly ahead (or on main's commit), failed
// here, failed again in at least two builds on top, and passed in none of them. A build that skipped the job proves nothing: its
// change can still be what breaks it. The pass has to be newer than the last removal too. Otherwise a job that starts failing for
// everybody would take out one PR after another, each blamed by a pass from before the trouble.
export function failsItsOwnTests(repository, counts, removed = () => false) {
  const groups = builtGroups(repository);
  const byHead = new Map(groups.map((g) => [g.head, g]));
  const main = repository?.defaultBranchRef?.target;
  const before = (group) => byHead.get(group.base)?.jobs ?? (main && group.base === main.oid ? jobsOf(main, finished) : new Map());
  const contains = (group, other) => {
    let at = group;
    for (let i = 0; at && i < groups.length; i++) if ((at = byHead.get(at.base)) === other) return true;
    return false;
  };
  for (const group of groups) {
    const onTop = groups.filter((g) => contains(g, group));
    for (const [key, job] of group.jobs) {
      if (job.conclusion !== "FAILURE" || !counts.test(job.name)) continue;
      const passed = before(group).get(key);
      if (passed?.conclusion !== "SUCCESS") continue;
      if (onTop.some((g) => g.jobs.get(key)?.conclusion === "SUCCESS")) continue;
      const again = onTop.filter((g) => g.jobs.get(key)?.conclusion === "FAILURE").map((g) => g.pullRequest.number);
      if (again.length >= FAILURES_ON_TOP && !removed(passed.at)) return { pullRequest: group.pullRequest, head: group.head, job: job.name, url: job.detailsUrl, again };
    }
  }
  return null;
}

const sleepSync = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const DEQUEUE = `mutation($id:ID!){dequeuePullRequest(input:{id:$id}){clientMutationId}}`;
const STILL_IN = `query($id:ID!){node(id:$id){... on PullRequest{isInMergeQueue}}}`;
const COMMENT = `mutation($id:ID!,$b:String!){addComment(input:{subjectId:$id,body:$b}){clientMutationId}}`;

export function whyItLeft({ pullRequest, job, url, again }) {
  return `Taken out of the merge queue: [\`${job}\`](${url}) fails with this change. It passed in the build just before this one, failed here, and failed again in ${again.length} builds on top of this one (${again.map((n) => `#${n}`).join(", ")}). None of those could merge while this stayed.\n\nFix it and push, then queue it again with \`gh ouro-pr merge ${pullRequest.url}\`. If the failure isn't this change's, that command queues it again as it is.\n\n${MARKER}`;
}

// At most one a queue each run: taking it out rebuilds every group behind it, so what they said no longer counts.
export function removeOwnFailures(gql, { dryRun = false, log = console.log, queues = OWN_TESTS_QUEUES, sleep = sleepSync } = {}) {
  let removed = 0;
  for (const [repo, counts] of Object.entries(queues)) {
    const [owner, name] = repo.split("/");
    const repository = readGroups(gql, owner, name);
    const found = failsItsOwnTests(repository, counts, removals(gql, owner, name));
    if (!found) {
      // The counts show whether the token could read the jobs: with none read, nothing would ever be found.
      const groups = builtGroups(repository);
      log(`${repo}: no queued PR is failing its own tests (${groups.length} builds, ${groups.reduce((n, g) => n + g.jobs.size, 0)} jobs read)`);
      continue;
    }
    const what = `${repo}#${found.pullRequest.number}: ${found.job} fails with its change, and again in the builds of ${found.again.map((n) => `#${n}`).join(", ")}`;
    if (dryRun) {
      log(`would dequeue ${what}`);
      continue;
    }
    const { id } = found.pullRequest;
    let refused;
    try {
      gql(DEQUEUE, { id });
    } catch (err) {
      refused = err;
    }
    // A dequeue can work and still answer with an error, or be denied without one, so look before saying it's out.
    const left = () => gql(STILL_IN, { id }).node?.isInMergeQueue === false;
    if (![0, 2000, 5000].some((ms) => { if (ms) sleep(ms); return left(); })) throw refused ?? new Error(`GitHub left ${repo}#${found.pullRequest.number} in the queue`);
    removed++;
    log(`dequeued ${what}`);
    gql(COMMENT, { id, b: whyItLeft(found) });
  }
  return removed;
}
