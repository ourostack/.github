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

const JOBS = `statusCheckRollup{contexts(first:100){totalCount nodes{... on CheckRun{name conclusion startedAt detailsUrl checkSuite{workflowRun{workflow{name}}}}}}}`;
const GROUPS_QUERY = `query($owner:String!,$name:String!){repository(owner:$owner,name:$name){
  defaultBranchRef{target{oid ... on Commit{${JOBS}}}}
  pullRequests(first:100,orderBy:{field:UPDATED_AT,direction:DESC}){nodes{comments(last:10){nodes{body createdAt}}}}
  mergeQueue{entries(first:50){nodes{baseCommit{oid} headCommit{oid ${JOBS}} pullRequest{id number url}}}}}}`;

// The newest run of each job on a commit.
function jobsOf(commit) {
  const jobs = new Map();
  for (const c of commit?.statusCheckRollup?.contexts?.nodes ?? []) {
    const workflow = c?.checkSuite?.workflowRun?.workflow?.name;
    if (!workflow) continue;
    const key = `${workflow} / ${c.name}`;
    // A rerun that hasn't started has no start time yet, and it's the newest.
    const at = c.startedAt ?? "9";
    if (!jobs.has(key) || at >= jobs.get(key).at) jobs.set(key, { ...c, at });
  }
  return jobs;
}

// Each group being built, front first.
export function builtGroups(repository) {
  return (repository?.mergeQueue?.entries?.nodes ?? []).filter((e) => e?.headCommit && e.baseCommit && e.pullRequest).map((e) => {
    if (e.headCommit.statusCheckRollup?.contexts?.totalCount > 100) throw new Error(`the queue build of #${e.pullRequest.number} has more than 100 checks: read every page before judging it`);
    return { head: e.headCommit.oid, base: e.baseCommit.oid, pullRequest: e.pullRequest, jobs: jobsOf(e.headCommit) };
  });
}

const lastRemoval = (repository) => (repository?.pullRequests?.nodes ?? []).flatMap((pr) => pr?.comments?.nodes ?? [])
  .filter((c) => c.body.includes(MARKER)).map((c) => c.createdAt).sort().at(-1) ?? "";

// The first PR in the queue whose own change fails a job: the job passed in the build directly ahead (or on main's commit), failed
// here, failed again in at least two builds on top, and passed in none of them. A build that skipped the job proves nothing: its
// change can still be what breaks it. The pass has to be newer than the last removal too. Otherwise a job that starts failing for
// everybody would take out one PR after another, each blamed by a pass from before the trouble.
export function failsItsOwnTests(repository, counts) {
  const groups = builtGroups(repository);
  const byHead = new Map(groups.map((g) => [g.head, g]));
  const main = repository?.defaultBranchRef?.target;
  const before = (group) => byHead.get(group.base)?.jobs ?? (main && group.base === main.oid ? jobsOf(main) : new Map());
  const contains = (group, other) => {
    let at = group;
    for (let i = 0; at && i < groups.length; i++) if ((at = byHead.get(at.base)) === other) return true;
    return false;
  };
  const removedAt = lastRemoval(repository);
  for (const group of groups) {
    const onTop = groups.filter((g) => contains(g, group));
    for (const [key, job] of group.jobs) {
      if (job.conclusion !== "FAILURE" || !counts.test(job.name)) continue;
      const passed = before(group).get(key);
      if (passed?.conclusion !== "SUCCESS" || passed.at <= removedAt) continue;
      if (onTop.some((g) => g.jobs.get(key)?.conclusion === "SUCCESS")) continue;
      const again = onTop.filter((g) => g.jobs.get(key)?.conclusion === "FAILURE").map((g) => g.pullRequest.number);
      if (again.length >= FAILURES_ON_TOP) return { pullRequest: group.pullRequest, head: group.head, job: job.name, url: job.detailsUrl, again };
    }
  }
  return null;
}

const DEQUEUE = `mutation($id:ID!){dequeuePullRequest(input:{id:$id}){clientMutationId}}`;
const STILL_IN = `query($id:ID!){node(id:$id){... on PullRequest{isInMergeQueue}}}`;
const COMMENT = `mutation($id:ID!,$b:String!){addComment(input:{subjectId:$id,body:$b}){clientMutationId}}`;

export function whyItLeft({ pullRequest, job, url, again }) {
  return `Taken out of the merge queue: [\`${job}\`](${url}) fails with this change. It passed in the build just before this one, failed here, and failed again in ${again.length} builds on top of this one (${again.map((n) => `#${n}`).join(", ")}). None of those could merge while this stayed.\n\nFix it and push, then queue it again with \`gh ouro-pr merge ${pullRequest.url}\`. If the failure isn't this change's, that command queues it again as it is.\n\n${MARKER}`;
}

// At most one a queue each run: taking it out rebuilds every group behind it, so what they said no longer counts.
export function removeOwnFailures(gql, { dryRun = false, log = console.log, queues = OWN_TESTS_QUEUES } = {}) {
  let removed = 0;
  for (const [repo, counts] of Object.entries(queues)) {
    const [owner, name] = repo.split("/");
    const { repository } = gql(GROUPS_QUERY, { owner, name });
    const found = failsItsOwnTests(repository, counts);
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
    if (gql(STILL_IN, { id }).node?.isInMergeQueue !== false) throw refused ?? new Error(`GitHub left ${repo}#${found.pullRequest.number} in the queue`);
    removed++;
    log(`dequeued ${what}`);
    gql(COMMENT, { id, b: whyItLeft(found) });
  }
  return removed;
}
