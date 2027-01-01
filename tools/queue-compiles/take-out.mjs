// Takes the pull requests that queue-compiles.mjs found out of the merge queue, and says why on each. Those only fail on top of another
// one ahead stay: that one may never merge, and if it does, the next look finds them.
//
// What it's given comes from a job that ran the pull requests' own code, so it reads the queue again itself and passes the text through `plain`.
import { appendFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { BUILDING } from "../rearm-merges/base-conflicts.mjs";
import { MARKER, NOTHING_REBUILT, plain, takeOut } from "../rearm-merges/own-tests.mjs";
import { gql } from "../rearm-merges/rearm-merges.mjs";

const NOW = `query($owner:String!,$name:String!,$number:Int!){repository(owner:$owner,name:$name){defaultBranchRef{name target{oid}} pullRequest(number:$number){id number url state headRefOid baseRefName mergeQueueEntry{state}}}}`;

export function whyItLeft({ url, error, base, run, building }) {
  return `Taken out of the merge queue: \`${base}\` no longer compiles with this change on top of it.\n\n\`${plain(error)}\`\n\nGit merges the two without a conflict, but something this uses has changed on \`${base}\` since. Its build in the queue would have failed, and so would every build behind it. ([How it was found](${run}))\n\nFix it and push. The checks on this pull request run with \`${base}\` merged in, so they show whether it compiles again. Then queue it with \`gh ouro-pr merge ${url}\`.\n\n${MARKER}${building ? "" : `\n${NOTHING_REBUILT}`}`;
}

export function takeOutBreakers(ask, { repo, run, found, dryRun = false, log = console.log, sleep }) {
  const [owner, name] = repo.split("/");
  let failed = 0;
  for (const { number, head, error } of found.breakers) {
    const { defaultBranchRef: base, pullRequest: pr } = ask(NOW, { owner, name, number }).repository;
    const label = `${repo}#${number}`;
    const skip = !pr?.mergeQueueEntry || pr.state !== "OPEN" ? "it has left the queue"
      : pr.headRefOid !== head ? "it has a newer commit"
      : pr.baseRefName !== base.name || base.target.oid !== found.baseOid ? "its base branch has changed, so the next look decides" : null;
    if (skip) log(`left ${label} alone: ${skip}`);
    else if (dryRun) log(`would dequeue ${label}: ${plain(error)}`);
    else {
      try {
        takeOut(ask, { repo, number, id: pr.id }, whyItLeft({ url: pr.url, error, base: base.name, run, building: BUILDING.has(pr.mergeQueueEntry.state) }), sleep);
        log(`dequeued ${label}: ${plain(error)}`);
      } catch (err) {
        failed++;
        log(`::error title=queue compiles::couldn't take ${label} out: ${plain(String(err.stderr || err.message))}`);
      }
    }
  }
  if (!found.breakers.length) log(`every change in ${repo}'s queue compiles on its base branch, as far as this got`);
  return failed;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const { REPO, RUN, FOUND, GITHUB_STEP_SUMMARY } = process.env;
  const log = (line) => {
    console.log(line);
    if (GITHUB_STEP_SUMMARY) appendFileSync(GITHUB_STEP_SUMMARY, `${line}\n`);
  };
  process.exitCode = takeOutBreakers(gql, { repo: REPO, run: RUN, found: JSON.parse(FOUND), dryRun: process.argv.includes("--dry-run"), log }) ? 1 : 0;
}
