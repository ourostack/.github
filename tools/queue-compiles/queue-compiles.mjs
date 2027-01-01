// Which queued pull requests stop the code compiling once they're put on top of main and those ahead of them (#1237).
//
// A pull request can wait a day in a long queue, and its own checks ran on an older main. When something it uses has changed since, Git
// merges the two without a conflict and the result doesn't compile. GitHub only finds out once it builds that place in the queue, and
// then every build behind it fails too. This finds it further back, where taking it out restarts nothing.
//
// It compiles code from pull requests, so it runs without any secret and only writes down what it found. take-out.mjs acts on that.
// `--list` prints the queue, which needs a token, for the step that compiles, which has none.
import { execFileSync, spawnSync } from "node:child_process";
import { appendFileSync, readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

export const BATCH = 8;

// GitHub builds this many places of ouroboros's queue at once. One that doesn't compile there is failing builds already, so it's taken out
// before the rest is read: ouroboros#5394 was found after 5 minutes on 31 December 2026, but the run went on for 28 more.
export const FRONT = 15;

// Code for just one system is hidden from the others, and a queued build finds it only once a Mac or a Windows machine has come. Checking
// never links, so Linux can do it for all three, with no-c-compiler.sh in place of the C compilers that build a few crates' C libraries.
export const SYSTEMS = ["x86_64-unknown-linux-gnu", "aarch64-apple-darwin", "x86_64-pc-windows-msvc"];

// `merge(at, entry)` gives the commit with this one's change on top of `at`, or null for a conflict. `compile(at)` gives { ok, error },
// or null when there's no time left. One that conflicts with another ahead waits for the next round, which starts again from the base.
// Once each of the first `front` has been tried or waits, and one of them has to go, it stops, and the next run reads the rest.
export function findBreakers(entries, { base, merge, compile, batch = BATCH, front = FRONT, log = () => {} }) {
  const result = { base: compile(base), breakers: [], conflicts: [], compiled: [], unread: [] };
  const numbers = (list) => list.map((e) => e.number);
  if (!result.base?.ok) return { ...result, unread: numbers(entries) };

  const first = new Set(numbers(entries.slice(0, front)));
  let [good, rest, waiting, before] = [base, [...entries], [], entries.length];
  for (;;) {
    if (!rest.some((e) => first.has(e.number)) && result.breakers.some((b) => first.has(b.number) && isCertain(b))) {
      result.unread = numbers([...rest, ...waiting]);
      return result;
    }
    if (!rest.length) {
      // A round in which every one conflicted leaves only those that conflict with the base itself.
      if (waiting.length === before) {
        result.conflicts = numbers(waiting);
        return result;
      }
      [good, rest, waiting, before] = [base, waiting, [], waiting.length];
      continue;
    }
    // Each step is one pull request and the commit that has it and everything before it.
    const steps = [];
    let at = good;
    let taken = 0;
    for (const entry of rest) {
      if (steps.length === batch) break;
      taken++;
      const next = merge(at, entry);
      if (next) steps.push({ entry, at: at = next });
      else waiting.push(entry);
    }
    const later = rest.slice(taken);
    if (!steps.length) {
      rest = later;
      continue;
    }

    let answer = compile(steps.at(-1).at);
    // Between one that compiles (`low`) and one that doesn't (`high`) is one that broke it.
    let low = answer?.ok ? steps.length - 1 : -1;
    let high = steps.length - 1;
    while (answer && high - low > 1) {
      const middle = (low + high) >> 1;
      const tried = compile(steps[middle].at);
      if (!tried) answer = null;
      else if (tried.ok) low = middle;
      else [high, answer] = [middle, tried];
    }
    if (low >= 0) {
      result.compiled.push(...numbers(steps.slice(0, low + 1).map((s) => s.entry)));
      good = steps[low].at;
    }
    if (!answer) {
      result.unread = numbers([...steps.slice(low + 1).map((s) => s.entry), ...later, ...waiting]);
      return result;
    }
    rest = [...steps.slice(high + 1).map((s) => s.entry), ...later];
    if (answer.ok) continue;
    const { entry } = steps[high];
    const alone = merge(base, entry);
    const onBase = alone && compile(alone);
    const breaker = { number: entry.number, head: entry.head, error: answer.error, onBase: onBase ? !onBase.ok : null };
    if (breaker.onBase) breaker.error = onBase.error;
    log(`#${entry.number} doesn't compile ${breaker.onBase ? "on the base branch" : "on top of those ahead of it"}: ${breaker.error}`);
    result.breakers.push(breaker);
  }
}

// Only in Rust: a C compiler that stands in for another system's can refuse code that's right there.
const IN_CODE = /^\S+\.rs:\d+:\d+: error(\[E\d+\])?: /;
const LOCKFILE = /^error: .*lock file .*--locked/;

// The first error in cargo's `--message-format short` output, such as "crates/a/src/b.rs:3:1: error[E0063]: missing field `x`".
export function firstError(output) {
  const lines = output.split("\n").map((line) => line.replace(/\x1b\[[0-9;]*m/g, "").trim());
  return (lines.find((l) => IN_CODE.test(l)) ?? lines.find((l) => LOCKFILE.test(l)) ?? lines.find((l) => /^error(\[E\d+\])?: /.test(l)) ?? "no error in cargo's output").slice(0, 300);
}

// Whether to take it out. A download that failed or a compiler the machine killed says nothing about the code.
export const isCertain = ({ onBase, error }) => Boolean(onBase) && (IN_CODE.test(error) || LOCKFILE.test(error));

function queued(repo) {
  const [owner, name] = repo.split("/");
  const entries = [];
  for (let after = null; ;) {
    const args = ["api", "graphql", "-f", `owner=${owner}`, "-f", `name=${name}`, "-f", "query=query($owner:String!,$name:String!,$after:String){repository(owner:$owner,name:$name){mergeQueue{entries(first:100,after:$after){pageInfo{hasNextPage endCursor} nodes{state pullRequest{number headRefOid}}}}}}"];
    if (after) args.push("-f", `after=${after}`);
    const { nodes, pageInfo } = JSON.parse(execFileSync("gh", args, { encoding: "utf8" })).data.repository.mergeQueue.entries;
    entries.push(...nodes.map((n) => ({ number: n.pullRequest.number, head: n.pullRequest.headRefOid, state: n.state })));
    if (!pageInfo.hasNextPage) return entries;
    after = pageInfo.endCursor;
  }
}

function main() {
  const { QUEUED, WORKSPACE, BUDGET_MIN, GITHUB_OUTPUT, GITHUB_STEP_SUMMARY } = process.env;
  const started = Date.now();
  const deadline = started + Number(BUDGET_MIN) * 60_000;
  const say = (line) => console.log(`${Math.round((Date.now() - started) / 1000)} s  ${line}`);
  const git = (...args) => execFileSync("git", args, { encoding: "utf8", maxBuffer: 1 << 28 }).trim();
  const entries = JSON.parse(readFileSync(QUEUED, "utf8"));
  execFileSync("git", ["fetch", "-q", "--no-tags", "origin", ...entries.map((e) => `+refs/pull/${e.number}/head:refs/queued/${e.number}`)], { stdio: "inherit" });
  const base = git("rev-parse", "HEAD");
  const merge = (at, { head }) => {
    const r = spawnSync("git", ["merge-tree", "--write-tree", "--no-messages", at, head], { encoding: "utf8" });
    return r.status === 0 ? git("-c", "user.name=queue-compiles", "-c", "user.email=queue-compiles@users.noreply.github.com", "commit-tree", r.stdout.trim(), "-p", at, "-p", head, "-m", "queued") : null;
  };
  // The code being compiled isn't handed the files that say what this step found or what later steps run.
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("GITHUB_")));
  const seen = new Map();
  const compile = (at) => {
    // The whole tree: the workspace also compiles in files from outside its own folder. Cargo does nothing for one that changed none.
    const tree = git("rev-parse", `${at}^{tree}`);
    if (seen.has(tree)) return seen.get(tree);
    const left = deadline - Date.now();
    if (left < 60_000) return null;
    git("checkout", "-q", "--detach", "--force", at);
    const from = Date.now();
    const r = spawnSync("cargo", ["check", "--workspace", "--all-targets", "--locked", "--message-format", "short", ...SYSTEMS.flatMap((s) => ["--target", s])], { cwd: WORKSPACE, env, encoding: "utf8", maxBuffer: 1 << 28, timeout: left });
    if (r.status === null) return null;
    const answer = r.status === 0 ? { ok: true } : { ok: false, error: firstError(r.stderr + r.stdout) };
    say(`${at.slice(0, 9)} ${answer.ok ? "compiles" : answer.error} (${Math.round((Date.now() - from) / 1000)} s)`);
    seen.set(tree, answer);
    return answer;
  };
  const found = findBreakers(entries, { base, merge, compile, log: say });
  git("checkout", "-q", "--detach", "--force", base);
  const place = (n) => entries.findIndex((e) => e.number === n) + 1;
  if (GITHUB_OUTPUT) appendFileSync(GITHUB_OUTPUT, `found=${JSON.stringify({ baseOid: base, breakers: found.breakers.filter(isCertain) })}\n`);
  const lines = [
    `${entries.length} queued: ${found.compiled.length} compile, ${found.breakers.length} don't, ${found.conflicts.length} conflict with the base branch, ${found.unread.length} not reached. ${Math.round((Date.now() - started) / 60_000)} min, ${seen.size} compiles.`,
    ...found.breakers.map((b) => `- #${b.number}, place ${place(b.number)}, ${b.onBase ? "on the base branch" : b.onBase === false ? "only with those ahead" : "base not tried"}: ${b.error}`),
  ];
  if (found.base && !found.base.ok) lines.push(`The base branch itself doesn't compile, so this blames nobody: ${found.base.error}`);
  console.log(lines.join("\n"));
  if (GITHUB_STEP_SUMMARY) appendFileSync(GITHUB_STEP_SUMMARY, `${lines.join("\n")}\n`);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  if (process.argv.includes("--list")) console.log(JSON.stringify(queued(process.env.REPO)));
  else main();
}
