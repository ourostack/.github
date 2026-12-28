// A queued PR that fails its own tests fails every group built on top of it, because they all contain its change. GitHub
// takes it out only once everything ahead has settled, which can be hours later (ourostack/.github#954). This finds it
// from the jobs of the groups being built now. tools/rearm-merges/rearm-merges.mjs takes it out.

// Queues where this is on, with the queue jobs that say nothing by themselves: ones that only sum up other jobs (they
// fail when one of those fails or is cancelled), and orphan-runs' own job, which no merge waits for.
export const OWN_TESTS_QUEUES = {
  "ourostack/ouroboros": ["coverage", "integration", "package-e2e", "rust-v2", "rust-v2-sim", "cancel"],
};

// Half of single failures were flaky in the replay on #954; three of the same job, with no pass among them, never were.
export const FAILURES_ON_TOP = 2;

const GROUPS_QUERY = `query($owner:String!,$name:String!){repository(owner:$owner,name:$name){
  defaultBranchRef{target{oid}}
  mergeQueue{entries(first:50){nodes{baseCommit{oid} pullRequest{id number url}
    headCommit{oid statusCheckRollup{contexts(first:100){pageInfo{hasNextPage} nodes{... on CheckRun{
      name conclusion startedAt detailsUrl checkSuite{status workflowRun{workflow{name}}}}}}}}}}}}}`;

// Each group being built, front first, with the newest run of each job.
export function builtGroups(repository) {
  return (repository?.mergeQueue?.entries?.nodes ?? []).filter((e) => e?.headCommit && e.baseCommit && e.pullRequest).map((e) => {
    const contexts = e.headCommit.statusCheckRollup?.contexts;
    const jobs = new Map();
    const finished = new Map();
    for (const c of contexts?.nodes ?? []) {
      const workflow = c?.checkSuite?.workflowRun?.workflow?.name;
      if (!workflow) continue;
      finished.set(workflow, (finished.get(workflow) ?? true) && c.checkSuite.status === "COMPLETED");
      const key = `${workflow} / ${c.name}`;
      const seen = jobs.get(key);
      if (!seen || (c.startedAt ?? "") >= (seen.startedAt ?? "")) jobs.set(key, { ...c, workflow });
    }
    return { head: e.headCommit.oid, base: e.baseCommit.oid, pullRequest: e.pullRequest, jobs, finished, complete: !contexts?.pageInfo?.hasNextPage };
  });
}

// "passed", "failed", "not run" (path filters skipped it, so this group says nothing about it) or "unsettled".
function outcome(group, key, workflow) {
  const job = group.jobs.get(key);
  if (job?.conclusion === "SUCCESS") return "passed";
  if (job?.conclusion === "FAILURE") return "failed";
  if (job?.conclusion === "SKIPPED") return "not run";
  // A job that waits for another is listed only once it starts, and a skipped matrix is listed under another name.
  return !job && group.complete && group.finished.get(workflow) ? "not run" : "unsettled";
}

// The first PR in the queue whose own change fails a job: the job passed in the nearest group ahead that ran it (or in main),
// failed here, failed again in at least two groups built on top, and passed in none of them. Null while anything it needs is unsettled.
export function failsItsOwnTests(repository, ignored = []) {
  const groups = builtGroups(repository);
  const main = repository?.defaultBranchRef?.target?.oid;
  const byHead = new Map(groups.map((g) => [g.head, g]));
  const ahead = (group) => {
    const out = [];
    let base = group.base;
    for (; byHead.has(base) && out.length < groups.length; base = byHead.get(base).base) out.push(byHead.get(base));
    return { groups: out, reachesMain: base === main };
  };
  const chains = new Map(groups.map((g) => [g, ahead(g)]));
  for (const group of groups) {
    for (const [key, job] of group.jobs) {
      if (job.conclusion !== "FAILURE" || ignored.includes(job.name)) continue;
      const chain = chains.get(group);
      const before = chain.groups.map((g) => outcome(g, key, job.workflow)).find((o) => o !== "not run") ?? (chain.reachesMain ? "passed" : "unsettled");
      if (before !== "passed") continue;
      const onTop = groups.filter((g) => chains.get(g).groups.includes(group)).map((g) => ({ g, was: outcome(g, key, job.workflow) }));
      if (onTop.some(({ was }) => was === "passed")) continue;
      const again = onTop.filter(({ was }) => was === "failed").map(({ g }) => g.pullRequest.number);
      if (again.length >= FAILURES_ON_TOP) return { pullRequest: group.pullRequest, head: group.head, job: job.name, url: job.detailsUrl, again };
    }
  }
  return null;
}

const DEQUEUE = `mutation($id:ID!){dequeuePullRequest(input:{id:$id}){clientMutationId}}`;
const COMMENT = `mutation($id:ID!,$b:String!){addComment(input:{subjectId:$id,body:$b}){clientMutationId}}`;

export function whyItLeft({ pullRequest, job, url, again }) {
  return `Taken out of the merge queue: [\`${job}\`](${url}) fails with this change. It passed without it, failed in this pull request's queue build, and failed again in all ${again.length} builds on top of it that finished it (${again.map((n) => `#${n}`).join(", ")}). While it stayed, none of those could merge.\n\nFix it and push, then queue it again with \`gh ouro-pr merge ${pullRequest.url}\`. If the failure isn't this change's, that command queues it again as it is.`;
}

// At most one a queue each run: taking it out rebuilds every group behind it, so what they said no longer counts.
export function removeOwnFailures(gql, { dryRun = false, log = console.log, queues = OWN_TESTS_QUEUES } = {}) {
  let removed = 0;
  for (const [repo, ignored] of Object.entries(queues)) {
    const [owner, name] = repo.split("/");
    const { repository } = gql(GROUPS_QUERY, { owner, name });
    const found = failsItsOwnTests(repository, ignored);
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
    gql(DEQUEUE, { id: found.pullRequest.id });
    removed++;
    log(`dequeued ${what}`);
    gql(COMMENT, { id: found.pullRequest.id, b: whyItLeft(found) });
  }
  return removed;
}
