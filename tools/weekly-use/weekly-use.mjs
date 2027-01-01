#!/usr/bin/env node
// Once a week, asks an agent to use each app and site we ship the way people do. Why, and what counts: README.md beside this file.
// Usage: GH_TOKEN=... node tools/weekly-use/weekly-use.mjs [--open]     without --open it only says what it would ask for
//        GH_TOKEN=... node tools/weekly-use/weekly-use.mjs --the-rest <owner/repo> [--open]     what the first one leaves out, asked for in that private repository
import { pathToFileURL } from "node:url";
import { gh } from "../pr-clock/pr-clock.mjs";
import { InfraError, exitInfra } from "../infra/infra.mjs";

const OWNERS = ["ourostack", "spoonjoy"];
const PERSON = "arimendelow";
const LABEL = "weekly-use";
const DAY = 86_400_000;
const WEEK = 6.5 * DAY; // the job runs daily at one time, and GitHub starts it early or late
const SET_ASIDE = 90 * DAY;
const NOT_FOR_PEOPLE = /copilot|preview|staging|\b(dev|test|identity)\b/i;
const DEPLOYS = /^(deploy|pages|testflight|app-store)\b.*\.ya?ml$/;

const REPORT = "use \"Report a vulnerability\" on its Security tab. If it has no such button, open an issue there titled \"Security: please open a private channel\" with no details.";
const TAKEN = "An agent takes each issue as soon as it's filed, so leave out what you wouldn't bother to fix yourself.";
const ELSEWHERE = "A fault in another of our products it sent you to is one of the four, filed in that product's repository; ";
// The parts that depend on who can read what. `hidden`: the app's repository is private. `inside`: so is the issue the agent works from.
const say = ({ repo, hidden, inside, own }) => ({
  start: (hidden ? `\n\n**${repo} is private. Name it, link it or show it nowhere public**: no public issue, comment, branch, workflow run or picture host.` : "")
    + (inside ? `\n\nThis issue is private too: don't link or quote it anywhere public. The app may be somebody's real shop or service, so never place a real order, payment or booking, and send nothing that reaches a real person. A made-up account you can delete is fine.` : ""),
  hosted: hidden ? "say in step 7 which part you couldn't try and what it needs. Don't use a public repository's machines for it: anybody can read their runs."
    : "use a GitHub-hosted machine: push a workflow that runs on push to a `probe/` branch of ourostack/.github, [set to end green](https://github.com/ourostack/.github/blob/main/agents/scratch-runs-end-green.md), and delete the branch once you've read the result.",
  taken: own ? `Label each one \`weekly-use\` (create the label there if it's missing): that's how an agent finds it. ${TAKEN}` : TAKEN,
  elsewhere: ELSEWHERE + (hidden ? "if that repository is public, describe the fault there by itself, without saying where you came from." : "if that repository isn't public, don't name or link it here, and say only that you filed one."),
  names: hidden ? `Leave out real names, places and anybody's data all the same. If it's a way into somebody's account or data, say what it is in an issue in ${repo}, with nothing in it that lets a reader in, such as a password or a key. If it's in a public repository instead, ${REPORT}`
    : `The issues in ${repo} are public, so no real names, places or machine names. If it's a way into somebody's account or data, ${REPORT} Either way, say here only that you did.`,
});

export const body = ({ repo, ways, homepage, last, hidden, inside, home = "ourostack/.github" }, it = say({ repo, hidden, inside, own: repo.startsWith(`${PERSON}/`) })) => `<!-- weekly-use: ${repo} -->
Use what [${repo}](https://github.com/${repo}) ships the way people use it, and file what's wrong with it. It reaches people by ${ways.join(" and ")}${homepage ? `, and its page is ${homepage}` : ""}. If your session has worked on it, leave this for one that hasn't.${it.start}

1. **Take this.** Assign yourself, and run \`gh ouro-pr claim <this issue's link> --as <a name for your session>\` if you have that command. Give the whole link here and in step 2: a bare number means that issue in whichever repository you're standing in.
2. **Find out what it's for** from its page or README, as somebody new would. If a page is named above, first check that it's this app and not, say, the example it was made from: its name and what it does should match the repository. A matching name alone isn't enough: check the repository's deployments, releases or store listing for evidence that it still ships that site. A different address from the newest deployment's, or another company's credit in the footer, is a reason to look closer, not a fault or proof of ownership by itself. If the page is wrong, or the business has replaced this repository's app with a site somebody else builds and runs, file the outdated website link in ${repo}, but file nothing about their site and don't contact them. Find what this repository itself still has live in its deployments, releases or store listing, and use that instead. If you can't establish whether the site is ours, don't use it or file its faults: use a verified release instead, or follow the waiting instructions below and say what evidence is missing. If nothing of ours is left to use, say so in a comment and close this with \`gh issue close <this issue's link> --reason "not planned"\`, not as completed or waiting; it's asked again after three months, not next week. A site the repository still ships is ours to use and report faults in, even if another company hosts it. Leave its code, its tests and its open issues until you've finished using it: they'd tell you what to expect. If you've tried, and its screens, help and README don't say how to use a part of it, that's worth filing, and you may look in the code for only that. If it has nothing a person or an agent uses by itself, such as a package other apps build in, or a page that only sends people elsewhere, say so in a comment and close this with \`gh issue close <this issue's link> --reason "not planned"\`. It's asked again after three months.
3. **Get the released one the way people get it**: the live site, the download, the installer. If it's a phone app on TestFlight and you have no phone, build the commit it was released from and run it in a simulator, and say so. If your machine can't run it, its rules don't let you, or it would disturb something already running there, ${it.hosted} Say which version you used and how you know.
4. **Do two or three things people really come to it for, from start to finish.** Begin the first with nothing set up. Look at the screen after every step, at the size people use. Use made-up names, accounts and data only, in a throwaway setup: never anybody's real account, and never send anything to a real person. On a live site, delete what you made. If it sends people on to another of our products, go as far as this one's instructions do.
5. **Write down what each step was like as you go**: what you did, what you expected, what you saw. A thing that works can still be wrong: a step you had to guess at, do twice or wait for, words that don't say what happens next, something cut off or in the wrong place.${last ? ` Then open https://github.com/${home}/issues/${last}, the time before, for the first time. If you did only what it did, do one thing it didn't.` : ""}
6. **File what's worth fixing in ${repo}: at most four issues in all.** The three that would most stop or mislead somebody get one each, worst first. Everything smaller goes together in one more, as a list. ${it.taken} If one is open already, comment there instead. If one was closed as fixed and it isn't, reopen it and say what you saw. Neither counts towards the four. ${it.elsewhere} Say which version, what you did step by step, what you saw, what you expected, and attach a picture if it's something you see. For something awkward, name the step and what it cost. ${it.names}
7. **Comment here with everything you tried**, step by step, the version, and a link to each issue, or that you found nothing. Then close this. Fixing is for whoever takes those issues.

Stop after three things or about an hour. If something you can't get, such as an account, stops only part of it, do the rest, say in step 7 what you couldn't try, and close this. If it stops all of it, say what in a comment, unassign yourself, label this \`waiting\`, and give it a line of its own that says \`Look again by: YYYY-MM-DDTHH:MMZ\`, in UTC and at most a week away. On the next line, say what ends the wait and who looks.`;

const QUERY = `query($owner:String!,$after:String,$privacy:RepositoryPrivacy){repositoryOwner(login:$owner){repositories(first:25,after:$after,privacy:$privacy,ownerAffiliations:OWNER,isArchived:false,isFork:false){pageInfo{hasNextPage endCursor} nodes{
  nameWithOwner isPrivate homepageUrl defaultBranchRef{name}
  releases(first:1){nodes{tagName}}
  testflight:refs(refPrefix:"refs/tags/testflight/",first:1){nodes{name}}
  environments(first:50){nodes{name latestCompletedDeployment{createdAt}}}
  workflows:object(expression:"HEAD:.github/workflows"){... on Tree{entries{name}}}}}}}`;

/** How a repository reaches people, in words; none when it doesn't. */
async function waysOf(repo, read) {
  const ways = [];
  if (repo.releases.nodes.length) ways.push("[its releases](https://github.com/" + repo.nameWithOwner + "/releases)");
  if (repo.testflight.nodes.length) ways.push("TestFlight");
  const places = repo.environments.nodes.filter((e) => e.latestCompletedDeployment && !NOT_FOR_PEOPLE.test(e.name)).map((e) => `\`${e.name}\``);
  if (places.length) ways.push(`its deployments to ${places.join(", ")}`);
  // A deploy to somewhere GitHub doesn't track leaves only its runs. Each costs a read, so they come last.
  if (!ways.length) for (const { name } of (repo.workflows?.entries ?? []).filter((e) => DEPLOYS.test(e.name) && !/(?:^|[-_.])tests?(?:[-_.]|$)/i.test(e.name))) {
    const branch = encodeURIComponent(repo.defaultBranchRef.name);
    if ((await read(`/repos/${repo.nameWithOwner}/actions/workflows/${name}/runs?branch=${branch}&status=success&per_page=1`)).workflow_runs.length) { ways.push(`its \`${name}\` workflow`); break; }
  }
  return ways;
}

async function shipped(read, theRest) {
  const found = [];
  const places = theRest ? [...OWNERS.map((owner) => [owner, "PRIVATE"]), [PERSON, null]] : OWNERS.map((owner) => [owner, "PUBLIC"]);
  for (const [owner, privacy] of places) for (let after = null, more = true; more;) {
    const { data, errors } = await read("/graphql", { method: "POST", body: { query: QUERY, variables: { owner, after, privacy } } });
    // A part GitHub couldn't read must not pass for a repository that ships nothing.
    if (errors || !data?.repositoryOwner) throw new Error(`could not read all of ${owner}'s repositories: ${JSON.stringify(errors)}`);
    const { nodes, pageInfo } = data.repositoryOwner.repositories;
    for (const repo of nodes) {
      const ways = await waysOf(repo, read);
      if (ways.length) found.push({ repo: repo.nameWithOwner, homepage: repo.homepageUrl, ways, hidden: repo.isPrivate });
    }
    ({ hasNextPage: more, endCursor: after } = pageInfo);
  }
  return found;
}

export async function run({ home = "ourostack/.github", now = Date.now(), dryRun = false, theRest = false, read = gh, log = console.log }) {
  // Its issues and what it prints name private repositories.
  if (theRest && (await read(`/repos/${home}`)).private !== true) throw new Error(`${home} isn't private, so nothing was read or asked for there`);
  const last = new Map(); // each repository's newest item
  const items = `/repos/${home}/issues?labels=${LABEL}`;
  for (const list of ["state=open", `state=closed&since=${new Date(now - SET_ASIDE - DAY).toISOString()}`]) for (let page = 1, more = true; more; page++) {
    const batch = await read(`${items}&${list}&per_page=100&page=${page}`);
    for (const item of batch) {
      const repo = item.body?.match(/^<!-- weekly-use: (\S+) -->/)?.[1];
      const known = last.get(repo);
      if (repo && !(known && (known.state === "open" || (item.state !== "open" && known.number > item.number)))) last.set(repo, item);
    }
    more = batch.length === 100;
  }
  const age = (item) => now - Date.parse(item.created_at);
  const apps = await shipped(read, theRest);
  const aside = apps.filter(({ repo }) => last.get(repo)?.state_reason === "not_planned" && age(last.get(repo)) < SET_ASIDE);
  const asked = apps.filter((app) => !aside.includes(app));
  const due = asked.filter(({ repo }) => !last.has(repo) || (last.get(repo).state !== "open" && age(last.get(repo)) >= WEEK))
    .sort((a, b) => (last.get(a.repo)?.number ?? 0) - (last.get(b.repo)?.number ?? 0));
  const date = new Date(now).toISOString().slice(0, 10);
  const already = [...last.values()].filter((item) => item.created_at.startsWith(date)).length;
  const today = due.slice(0, Math.max(0, Math.ceil(asked.length / 7) - already)); // so a week's worth never lands on one day
  log(`${asked.length} repositories ship something people use. ${due.length} due, ${today.length} to ask for now, ${already} asked for earlier today.`);
  for (const app of today) {
    const title = `Use ${app.repo} the way people do, and file what's wrong`;
    if (dryRun) { log(`Would ask: ${app.repo}, by ${app.ways.join(" and ")}`); continue; }
    const { html_url } = await read(`/repos/${home}/issues`, { method: "POST", body: { title, body: body({ ...app, last: last.get(app.repo)?.number, home, inside: theRest }), labels: [LABEL] } });
    log(`Asked: ${app.repo}, ${html_url}`);
  }
  const names = (list) => list.map(({ repo }) => repo).join(", ") || "none";
  log(`Later: ${names(due.slice(today.length))}`);
  log(`Being used now, or used this week: ${names(asked.filter((app) => !due.includes(app)))}`);
  log(`Nothing to use there, asked again after three months: ${names(aside)}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const at = process.argv.indexOf("--the-rest");
    const home = at < 0 ? process.env.GITHUB_REPOSITORY : process.argv[at + 1];
    if (at >= 0 && !/^[\w.-]+\/[\w.-]+$/.test(home ?? "")) throw new Error("--the-rest needs the private repository to ask in, as owner/repo");
    await run({ home, theRest: at >= 0, dryRun: !process.argv.includes("--open") });
  } catch (error) {
    if (!(error instanceof InfraError)) throw error;
    exitInfra(error);
  }
}
