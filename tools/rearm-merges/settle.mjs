#!/usr/bin/env node
// Settles a dropped pull request's conflict without an agent, when merge-words.mjs can and the result compiles and passes its tests (#1403).
// .github/workflows/settle-conflicts.yml runs it, in three steps, so that nothing from a pull request ever runs beside a token:
//
//   pick <folder>     finds up to AT_ONCE that nobody has, the newest drop first because waiting adds conflicts, and claims them as SESSION
//   make <folder>     makes one into a single commit on main, which try-settled.sh then compiles and tests
//   finish <folder> <results>   pushes each that passed and still fits main, with a lease on the commit it was made from, and releases every claim
//
// The merge keeper then turns its auto-merge back on, as it does after anybody's push. One that fails is left as it was, for a Dev Box, and
// isn't tried again until somebody pushes to it, unless main moved against it meanwhile: then once more. Needs GH_TOKEN for pick and finish, and a clone with all of main's history in <folder>.
import { spawnSync } from "node:child_process";
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { claimOn, inOrder, keptClaims } from "../pr-clock/red-owner.mjs";
import { gitEnv, replayConflict } from "./base-conflicts.mjs";
import { settleTree } from "./merge-words.mjs";
import { RULESET, SETTLER, comments, errorText, gql, mayTryToSettle, openPrs, owedAutoMerge, takenElsewhere, takenHere } from "./rearm-merges.mjs";

// Only where try-settled.sh can tell a wrong merge, which is the Rust engine's tests.
export const REPO = "ourostack/ouroboros";
const TESTED = /^(engine|docs|changes)\/|\.md$/;
export const SESSION = SETTLER;
// 3: Ouroboros 1-1, #1403: about 100 drops a day, of which a third can be tried, at about 15 minutes each; a guess.
const AT_ONCE = 3;
// Left for the claims and the job's other steps, of its 15 minutes: Ouroboros 1-1, #1403; a guess.
const LOOK_MS = 8 * 60 * 1000;
const UNFINISHED_TRIES = 2;
// Raise this when merge-words.mjs finds better answers, and what it got wrong before is tried once more.
// 2: import lists (#1443). Before, a try that failed said only "no".
const RULES = 2;

const note = (head, how) => `<!-- ouro-settle: ${head} ${how} -->`;
export const claimText = (head) => `Claimed by ${SESSION}: building this now.\n\nA script is settling its conflict with main.\n\n${note(head, "trying")}\n<!-- ouro-claim: ${SESSION} -->`;
export const releaseText = (head, how, why) => `Released by ${SESSION}: ${why}\n\n${note(head, how)}\n<!-- ouro-claim-release: ${SESSION} -->`;

export function repository(dir, { token = process.env.GH_TOKEN, url = `https://github.com/${REPO}.git` } = {}) {
  const env = gitEnv(token);
  const git = (args, more = {}) => spawnSync("git", ["-C", dir, ...args], { encoding: "utf8", maxBuffer: 1 << 28, timeout: 120_000, ...more, env: { ...env, ...more.env } });
  const must = (...args) => {
    const done = git(...args);
    if (done.status !== 0) throw new Error(`git ${args[0][0]} failed: ${(done.stderr ?? "").trim().split("\n")[0]}`);
    return done.stdout.trim();
  };
  return { dir, url, git, must };
}

// The claims on a pull request that are kept in git, with the commit they were read at: a new one is pushed on top of exactly that.
export function readClaims(repo, number) {
  const { must, url } = repo;
  const tip = must(["ls-remote", url, `refs/ouro-claims/${number}`]).split("\t")[0];
  if (!tip) return { tip: null, kept: [] };
  must(["fetch", "-q", "--no-tags", "--no-write-fetch-head", url, tip]);
  return { tip, kept: claimsAt(repo, tip) };
}

function claimsAt({ must }, tip) {
  const commits = must(["log", "-z", "--format=%H%n%cI%n%an%n%B", tip]).split("\0").filter(Boolean).map((text) => {
    const [sha, date, name, ...message] = text.split("\n");
    return { sha, commit: { message: message.join("\n").trim(), committer: { date }, author: { name } } };
  });
  return keptClaims(commits);
}

// False when somebody else wrote one first: git takes only a push that starts from the newest. Throws when it can't tell.
export function writeClaim(repo, number, tip, text) {
  const { must, git, url } = repo;
  const tree = must(["mktree"], { input: "" });
  const who = { GIT_AUTHOR_NAME: "Merge keeper", GIT_AUTHOR_EMAIL: "merge-keeper@users.noreply.github.com" };
  const commit = must(["commit-tree", tree, ...(tip ? ["-p", tip] : [])], { input: text, env: who });
  const ref = `refs/ouro-claims/${number}`;
  for (let tries = 1; ; tries++) {
    if (git(["push", "-q", url, `${commit}:${ref}`]).status === 0) return true;
    try {
      // The answer to a push that worked can be lost.
      const found = must(["ls-remote", url, ref]).split("\t")[0] || null;
      if (found === commit) return true;
      if (found !== tip) return false;
    } catch (err) {
      if (tries === 3) throw err;
    }
    if (tries === 3) throw new Error("git doesn't take its claim");
  }
}

const release = (repo, number, tip, head, how, why) => writeClaim(repo, number, tip, releaseText(head, how === "no" ? `no ${RULES}` : how, why));

// Why not to try this commit again, or null.
export function triedBefore(kept, head) {
  const said = kept.filter((c) => /^<!-- ouro-claim-release: /m.test(c.body));
  if (said.some((c) => c.body.includes(note(head, `no ${RULES}`)))) return "a script tried it and couldn't";
  return said.filter((c) => c.body.includes(note(head, "unfinished"))).length >= UNFINISHED_TRIES ? "trying it never finished" : null;
}

// One pass runs at a time, so a claim of its own that stands when it starts is from a pass that was cut off. Nobody else would take the pull
// request while it stands. Returns the claims on each, by number.
function freeLeftovers(repo, log) {
  const { must, url } = repo;
  must(["fetch", "-q", "--no-tags", "--prune", url, "+refs/ouro-claims/*:refs/claims/*"]);
  const claims = new Map();
  for (const line of must(["for-each-ref", "--format=%(refname:lstrip=2) %(objectname)", "refs/claims"]).split("\n").filter(Boolean)) {
    const [number, tip] = line.split(" ");
    const kept = claimsAt(repo, tip);
    claims.set(Number(number), kept);
    if (claimOn(kept)?.session !== SESSION) continue;
    const head = /<!-- ouro-settle: ([0-9a-f]+) trying -->/.exec(kept.findLast((c) => c.body.includes(`<!-- ouro-claim: ${SESSION} -->`)).body)?.[1];
    if (release(repo, number, tip, head, "unfinished", "trying it was cut off.")) log(`#${number}: freed it from a pass that was cut off`);
  }
  return claims;
}

const headOf = (pr) => pr.commits?.nodes?.[0]?.commit?.oid;
const outSince = (pr) => Date.parse(pr.timelineItems?.nodes?.at(-1)?.createdAt) || 0;

export function pick(repo, prs, { now = Date.now(), log = console.log, settle = settleTree, elsewhere = takenElsewhere } = {}) {
  const { must } = repo;
  const until = now + LOOK_MS;
  const picked = [];
  const claims = freeLeftovers(repo, log);
  // For a while after main moves, GitHub doesn't know what conflicts. Git does, so such a one is looked at as if it did.
  const waiting = prs.map((pr) => pr.mergeable === "UNKNOWN" ? { ...pr, mergeable: "CONFLICTING", unsure: true } : pr).filter((pr) => pr.repository.nameWithOwner === REPO && pr.baseRefName === "main" && mayTryToSettle(pr, now, () => claims.get(pr.number) ?? [])).sort((a, b) => outSince(b) - outSince(a));
  const unsure = waiting.filter((pr) => pr.unsure).length;
  log(`${waiting.length} are out with a conflict and show nobody on them${unsure ? `, if the ${unsure} that GitHub isn't sure of do conflict` : ""}`);
  const base = must(["rev-parse", "origin/main"]);
  for (let pr of waiting) {
    if (picked.length === AT_ONCE || Date.now() > until) break;
    const { number } = pr;
    const head = headOf(pr);
    const skip = (why) => log(`#${number}: ${why}`);
    try {
      must(["fetch", "-q", "--no-tags", "--no-write-fetch-head", "origin", head]);
      const changed = must(["diff", "--name-only", "--no-renames", "-z", `${base}...${head}`]).split("\0").filter(Boolean);
      const untested = changed.find((path) => !TESTED.test(path));
      if (untested) { skip(`it changes ${untested}, which isn't tested here`); continue; }
      if (!changed.some((path) => path.startsWith("engine/"))) { skip("it changes nothing that's tested here"); continue; }
      const made = settle(repo.dir, base, head);
      if (made.why) { skip(made.why); continue; }
      if (pr.unsure && !made.paths.length) {
        // It merges, so only a commit that the queue can't replay keeps it here.
        pr = { ...pr, mergeable: "MERGEABLE" };
        if (!mayTryToSettle(pr, now, () => claims.get(number) ?? [])) { skip("it has no conflict"); continue; }
      }
      if (made.tree === must(["rev-parse", `${base}^{tree}`])) { skip("main has all of it already"); continue; }
      // The keeper found a commit the queue can't replay, and making the branch one commit settles that. If main has moved and it fits, the
      // keeper puts it back, unless the queue has dropped it twice.
      if (pr.mergeable === "MERGEABLE" && owedAutoMerge(pr, now) && replayConflict(repo.dir, base, head) === null) { skip("the queue can replay it now"); continue; }
      const { tip, kept } = readClaims(repo, number);
      const why = takenHere(pr, now, kept) || triedBefore(kept, head) || elsewhere(pr, now);
      if (why) { skip(why); continue; }
      if (!writeClaim(repo, number, tip, claimText(head))) { skip("somebody claimed it just now"); continue; }
      picked.push({ number, head, base, branch: pr.headRefName, title: pr.title });
      skip("claimed, and its conflict has one answer; next it's compiled and tested");
    } catch (err) {
      skip(`couldn't be looked at: ${errorText(err).trim().split("\n")[0]}`);
    }
  }
  return picked;
}

// One commit, because the queue replays each commit by itself and only the last state was settled. Its credit is every commit's.
export function make(repo, { head, base, title }, { settle = settleTree } = {}) {
  const { must } = repo;
  const made = settle(repo.dir, base, head);
  if (made.why) throw new Error(made.why);
  const commits = must(["log", "-z", "--reverse", "--no-merges", "--format=%an%n%ae%n%aI%n%B", `${base}..${head}`]).split("\0").filter(Boolean).map((text) => {
    const [name, email, date, ...message] = text.split("\n");
    return { name, email, date, message: message.join("\n").trim() };
  });
  const [first] = commits;
  const credit = new Set(commits.flatMap((c) => c.message.split("\n").filter((line) => /^co-authored-by:/i.test(line))));
  for (const { name, email } of commits) if (email !== first.email) credit.add(`Co-authored-by: ${name} <${email}>`);
  const message = commits.length === 1 ? first.message : [title, [...credit].filter((line) => !RULESET.test(line)).join("\n")].filter(Boolean).join("\n\n");
  const commit = must(["commit-tree", made.tree, "-p", base], { input: message, env: { GIT_AUTHOR_NAME: first.name, GIT_AUTHOR_EMAIL: first.email, GIT_AUTHOR_DATE: first.date } });
  must(["checkout", "-q", "--detach", commit]);
  return commit;
}

const NOW = `query($owner:String!,$name:String!,$n:Int!){repository(owner:$owner,name:$name){pullRequest(number:$n){id number body state isInMergeQueue headRefOid repository{nameWithOwner} comments(last:100){totalCount nodes{body createdAt updatedAt authorAssociation author{login}}}}}}`;
const COMMENT = `mutation($id:ID!,$b:String!){addComment(input:{subjectId:$id,body:$b}){clientMutationId}}`;

// `results` holds a folder for each, with try-settled.sh's `verdict` and, when it passed, the commit as `settled.bundle`.
export function finish(repo, picked, results, { now = Date.now(), log = console.log, elsewhere = takenElsewhere } = {}) {
  const { must, git, url } = repo;
  let failed = 0;
  for (const { number, head, base, branch } of picked) {
    const from = resolve(results, `settled-${number}`); // git runs in another folder
    const verdict = existsSync(resolve(from, "verdict")) ? readFileSync(resolve(from, "verdict"), "utf8").trim() : "";
    let how = verdict.startsWith("no: ") ? "no" : "unfinished";
    let why = how === "no" ? `a script settled its conflict, but ${verdict.slice(4)}. Nothing was pushed, so it still needs somebody.` : "trying it didn't finish. Nothing was pushed.";
    try {
      if (verdict === "yes") {
        const [owner, name] = REPO.split("/");
        const pr = gql(NOW, { owner, name, n: number }).repository.pullRequest;
        const { kept } = readClaims(repo, number);
        if (pr.state !== "OPEN" || pr.isInMergeQueue || pr.headRefOid !== head) why = "it changed meanwhile. Nothing was pushed.";
        else if (claimOn(inOrder([...comments(pr), ...kept]))?.session !== SESSION || elsewhere(pr, now)) why = "somebody else has it now. Nothing was pushed.";
        else {
          must(["fetch", "-q", "--no-tags", resolve(from, "settled.bundle"), "+HEAD:refs/settled"]);
          const settled = must(["rev-parse", "refs/settled"]);
          if (must(["rev-list", "--parents", "-n", "1", settled]) !== `${settled} ${base}`) throw new Error("the bundle holds something else");
          // Testing it takes a while, and main moves meanwhile. The next pass starts from the new main.
          must(["fetch", "-q", "--no-tags", url, "+refs/heads/main:refs/remotes/origin/main"]);
          const fits = git(["merge-tree", "--write-tree", "origin/main", settled]);
          if (fits.status !== 0 && fits.status !== 1) throw new Error(`git merge-tree failed: ${(fits.stderr || fits.error?.message || "no reason given").trim().split("\n")[0]}`);
          if (fits.status === 1) why = "main got a change meanwhile that conflicts with what was tested. Nothing was pushed.";
          else {
            // A push git may have taken before the connection broke is there or not: ask.
            const pushed = git(["push", "-q", `--force-with-lease=refs/heads/${branch}:${head}`, url, `${settled}:refs/heads/${branch}`]);
            if (pushed.status !== 0 && must(["ls-remote", url, `refs/heads/${branch}`]).split("\t")[0] !== settled) throw new Error(`the push was refused: ${pushed.stderr.trim().split("\n").at(-1)}`);
            how = "yes";
            why = `its conflict is settled and pushed as ${settled}.`;
            log(`#${number}: pushed ${settled} at ${new Date().toISOString()}`);
            gql(COMMENT, { id: pr.id, b: `**A script settled this pull request's conflict with \`main\`, so it can go back to the merge queue once its checks pass.** It compiled and passed the engine's tests on Linux before the push. It's one commit now, and the branch was at ${head} before.\n\n${note(head, "yes")}\n<!-- ouro-settled: ${settled} -->` });
          }
        }
      }
    } catch (err) {
      failed++;
      log(`failed on #${number}: ${errorText(err).trim().split("\n")[0]}`);
    }
    try {
      const { tip, kept } = readClaims(repo, number);
      if (claimOn(kept)?.session === SESSION && !release(repo, number, tip, head, how, why)) throw new Error("its claim couldn't be released, so the next pass does it");
      log(`#${number}: ${why}`);
    } catch (err) {
      failed++;
      log(`failed on #${number}: ${errorText(err).trim().split("\n")[0]}`);
    }
  }
  return { failed };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const [step, dir, results] = process.argv.slice(2);
  if (step === "pick") {
    const picked = pick(repository(dir), openPrs(`repo:${REPO}`));
    appendFileSync(process.env.GITHUB_OUTPUT, `picked=${JSON.stringify(picked)}\n`);
  } else if (step === "make") make(repository(dir, { token: "" }), JSON.parse(process.env.PICKED));
  else if (step === "finish") process.exitCode = finish(repository(dir), JSON.parse(process.env.PICKED), results).failed ? 1 : 0;
  else throw new Error("usage: settle.mjs pick|make|finish <folder> [<results>]");
}
