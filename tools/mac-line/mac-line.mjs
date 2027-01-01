#!/usr/bin/env node
// Says which line a run's Mac jobs wait in. GitHub lines jobs up per repository and label, so our repositories keep one
// label for main. The run that proves the fix for a red main waited in the other line, behind every pull request and run
// by hand: on 1 January 2027 six jobs of one had waited over five hours (ourostack/ouro-ui-apple#971).
//
//   node mac-line.mjs <main's label>    prints that label when this run is for such a fix, and nothing otherwise
//
// A run is for such a fix when its open pull request is labelled `fixes-main`, or closes an open issue that is. A run by
// hand is matched by its branch. If this can't tell, it prints nothing and passes, and the run waits where it always did.
// README.md has the step that calls it.
import { pathToFileURL } from "node:url";

const LABELS = ["fixes-main", "red-main-fix"];
const PR = "isCrossRepository labels(first:30){nodes{name}} closingIssuesReferences(first:10){nodes{state labels(first:30){nodes{name}}}}";

const labelled = (item) => item.labels.nodes.some((label) => LABELS.includes(label.name));
export const fixesMain = (pr) => labelled(pr) || pr.closingIssuesReferences.nodes.some((issue) => issue.state === "OPEN" && labelled(issue));

// The open pull requests a run is for.
export async function pullRequests({ GITHUB_REPOSITORY, GITHUB_REF = "" }, gql) {
  const [owner, name] = GITHUB_REPOSITORY.split("/");
  const number = /^refs\/pull\/(\d+)\//.exec(GITHUB_REF)?.[1];
  if (number) {
    const data = await gql(`query($owner:String!,$name:String!,$number:Int!){repository(owner:$owner,name:$name){pullRequest(number:$number){${PR}}}}`,
      { owner, name, number: Number(number) });
    return [data.repository.pullRequest];
  }
  const branch = /^refs\/heads\/(.+)$/.exec(GITHUB_REF)?.[1];
  if (!branch) return [];
  const data = await gql(`query($owner:String!,$name:String!,$branch:String!){repository(owner:$owner,name:$name){pullRequests(headRefName:$branch,states:OPEN,first:10){nodes{${PR}}}}}`,
    { owner, name, branch });
  // A fork can have a branch of the same name.
  return data.repository.pullRequests.nodes.filter((pr) => !pr.isCrossRepository);
}

export async function line(label, env, gql, log = console.error) {
  try {
    if ((await pullRequests(env, gql)).some(fixesMain)) {
      log(`This run is for a fix for a red main, so its Macs come from main's line, ${label}.`);
      return label;
    }
    log("This run isn't for a fix for a red main. Its pull request would say `Fixes #N`, naming an open `fixes-main` issue.");
  } catch (err) {
    log(`Couldn't tell whether this run is for a fix for a red main, so it waits in the usual line: ${err.message}`);
  }
  return "";
}

async function github(query, variables) {
  const answer = await fetch("https://api.github.com/graphql", {
    method: "POST",
    headers: { authorization: `bearer ${process.env.GH_TOKEN}` },
    body: JSON.stringify({ query, variables }),
    signal: AbortSignal.timeout(15_000),
  });
  const body = await answer.json();
  if (!answer.ok || body.errors) throw new Error(body.errors?.[0]?.message ?? body.message ?? `HTTP ${answer.status}`);
  return body.data;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) process.stdout.write(await line(process.argv[2], process.env, github));
