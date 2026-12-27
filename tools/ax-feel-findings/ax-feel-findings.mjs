#!/usr/bin/env node
// Turns AX Feel's latest result for one tool into issues in that tool's repository, and says when AX Feel has stopped.
// Why, and how to call it: README.md beside this file.
// Usage: GH_TOKEN=... GITHUB_REPOSITORY=owner/name TOOL=desk node ax-feel-findings.mjs [--dry-run]
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const SOURCE = "ourostack/ouro-ui";
const LABELS = ["tool-friction", "ax-feel"];
const DAY = 24 * 60 * 60 * 1000;
// AX Feel runs daily, so three days is two missed runs and one late one.
const STALE_DAYS = 3;
/** The id of the one issue about AX Feel itself, for one tool. */
export const health = (tool) => `health of ${tool}`;
export const marker = (id) => `<!-- ax-feel: ${id} -->`;

/** Reads are tried three times, 20 seconds apart, since GitHub sometimes drops one. Writes aren't: a second try could file twice. */
function gh(given) {
  const args = given.map((arg) => arg.replaceAll("\0", "")); // A program's arguments can't hold one, and a tool's reply can.
  const reads = args[0] === "api" || args[1] === "list";
  for (let left = reads ? 2 : 0; ; left--) {
    try {
      return execFileSync("gh", args, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"] });
    } catch (error) {
      if (left === 0 || /HTTP 404/.test(String(error.stderr))) throw error;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20_000);
    }
  }
}

/** Text in a code block with a fence longer than any inside it, so a reply can't end the block. */
function block(text) {
  const fence = "`".repeat(Math.max(3, ...[...text.matchAll(/`+/g)].map((m) => m[0].length)) + 1);
  return `${fence}text\n${text}\n${fence}`;
}

const seen = (result, finding) => `Last seen: ${finding.trials} of ${finding.of} trials on ${result.at.slice(0, 10)}, at commit ${result.commit}. [The run](${result.run})`;

const headline = (tool, { tool: name, kind, code }) =>
  ({
    refused: `${name} refuses agents doing an ordinary job: ${code}`,
    empty: `${name} finds nothing for agents doing an ordinary job: ${code}`,
    repeated: `Agents call ${name} twice in a row with the same words`,
    "not done": `Agents don't finish the job "${code}" with ${tool}'s tools`,
  })[kind] ?? `${name ?? tool} ${kind}: ${code}`;

function findingBody(result, finding, before) {
  const wishes = result.wishes.filter((w) => finding.jobs.includes(w.job));
  return [
    `AX Feel gives fresh agents a real job, made-up data and ${result.suite}'s own tools, and nothing else. This happened in ${finding.trials} of ${finding.of} trials, so it's likely the tool and not one agent's slip. Jobs: ${finding.jobs.join(", ")}. Models: ${finding.models.join(", ")}.`,
    seen(result, finding),
    ...(before ? [`It was closed as fixed in #${before}, and this run used a newer commit than that.`] : []),
    "## What happened",
    ...finding.examples.map((e) => `In the job ${e.job}${e.sent ? ", the agent sent this" : ""}:\n\n${e.sent ? `${block(e.sent)}\n\nand got this:\n\n` : ""}${block(e.got)}`),
    ...(wishes.length ? ["## What agents on those jobs said got in their way", "Nobody scored these. They're worth reading for the interface the agents wanted.", block(wishes.map((w) => `${w.model}: ${w.wish}`).join("\n\n"))] : []),
    "## Fixing it",
    `1. Change the tool so the agent's own first guess works, before adding instructions to it.\n2. Push the fix to a branch and try the jobs on it: \`gh workflow run ax-feel.yml -R ${SOURCE} -f ref=<branch>\`. The run's summary shows the same counts. Compare them with the run above.\n3. Also try one job this wasn't written for, so the fix isn't only for this one.\n4. If the tool is right as it is, close this as not planned with the reason. Nothing with this tool, kind and code is filed again after that, so do it only when all such replies are right.`,
    `The jobs and the scoring: [scripts/ax-feel](https://github.com/${SOURCE}/tree/main/scripts/ax-feel).`,
    marker(finding.id),
  ].join("\n\n");
}

/** Why AX Feel's word on this tool can't be trusted today, or nothing when it can. */
function trouble(result, tool, now) {
  if (!result) return `There is no result for ${tool}.`;
  const days = Math.floor((now - Date.parse(result.at)) / DAY);
  if (!(days < STALE_DAYS)) return `The last result for ${tool} is ${days} days old, and it should run every day.`;
  if (result.why) return `The last run couldn't do its work. It said:\n\n${block(result.why)}`;
  if (result.verdict === "blind") return "It didn't catch the copy of the tool that is broken on purpose, so a run with no findings means nothing.";
  if (result.verdict !== "ran") return `${result.notRun} trials never ran, so the result says too little about the tool.`;
}

export function run({ repo, tool, now = Date.now(), dryRun = false, call = gh, log = console.log }) {
  let result = null;
  try {
    result = JSON.parse(call(["api", `repos/${SOURCE}/contents/ax-feel/${tool}.json?ref=ax-feel-data`, "-H", "Accept: application/vnd.github.raw"]));
  } catch (error) {
    if (!/HTTP 404/.test(String(error.stderr ?? ""))) throw error;
  }
  const issues = JSON.parse(call(["issue", "list", "-R", repo, "--label", "ax-feel", "--state", "all", "--limit", "1000", "--json", "number,state,stateReason,closedAt,body"]));
  const of = (id) => issues.filter((i) => i.body.includes(marker(id)));
  const write = (what, args) => {
    log(what);
    if (!dryRun) call(args);
  };
  const create = (title, body) => {
    if (!dryRun) for (const label of LABELS) {
      try {
        call(["label", "create", label, "-R", repo]);
      } catch (error) {
        if (!/already exists/.test(String(error.stderr ?? ""))) throw error;
      }
    }
    write(`New: ${title}`, ["issue", "create", "-R", repo, "--title", title.slice(0, 250), "--body", body, ...LABELS.flatMap((l) => ["--label", l])]);
  };

  const wrong = trouble(result, tool, now);
  const about = of(health(tool));
  const open = about.find((i) => i.state === "OPEN");
  // Whoever closed the last one answered it: as not planned for good, otherwise until a run made after that.
  const answered = about.some((i) => i.state === "CLOSED" && (i.stateReason === "NOT_PLANNED" || ((!result || Date.parse(i.closedAt) > Date.parse(result.at)) && now - Date.parse(i.closedAt) < STALE_DAYS * DAY)));
  const down = result?.fault === "tool";
  if (wrong && !open && answered) log(`Already answered: ${wrong}`);
  else if (wrong && !open) {
    create(down ? `${tool}'s tools won't start on a clean machine` : `AX Feel isn't checking ${tool}'s tools`, `${wrong}\n\nAX Feel has agents do real jobs with ${tool}'s tools every day and files what trips them. Until this is fixed, no news from it isn't good news.\n\nIts runs: https://github.com/${SOURCE}/actions/workflows/ax-feel.yml. Its code: [scripts/ax-feel](https://github.com/${SOURCE}/tree/main/scripts/ax-feel). ${down ? `The tool's own server wouldn't start, so look at ${tool} first (commit ${result.commit}).` : "The fix most likely goes there."} This closes by itself after a good run.\n\n${marker(health(tool))}`);
  } else if (wrong) log(`Still open as #${open.number}: ${wrong}`);
  else if (open) write(`AX Feel works again: closing #${open.number}`, ["issue", "close", String(open.number), "-R", repo, "--comment", `It works again: [a good run](${result.run}).`]);

  // A run that can't be trusted about its passes can't be about the tool's faults either.
  if (wrong || result.verdict !== "ran") return;
  for (const finding of result.findings) {
    const known = of(finding.id);
    const open = known.find((i) => i.state === "OPEN");
    if (open) {
      const body = open.body.replace(/^Last seen: .*$/m, () => seen(result, finding));
      if (body !== open.body) write(`Seen again: #${open.number}`, ["issue", "edit", String(open.number), "-R", repo, "--body", body]);
      continue;
    }
    const last = known.sort((a, b) => Date.parse(b.closedAt) - Date.parse(a.closedAt))[0];
    // Closed as not planned means the tool is right, and as a duplicate that another issue has it. A run on a commit older than the closing can't show that a fix failed.
    if (last && (last.stateReason !== "COMPLETED" || !(Date.parse(result.committedAt) > Date.parse(last.closedAt)))) {
      log(`Already answered in #${last.number}: ${headline(tool, finding)}`);
      continue;
    }
    create(headline(tool, finding), findingBody(result, finding, last?.number));
  }
  log(`${tool}: ${result.done} of ${result.trials} jobs done, ${result.findings.length} findings, ${result.verdict}. ${result.run}`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const { GITHUB_REPOSITORY: repo, TOOL: tool } = process.env;
  if (!repo || !/^[\w-]+$/.test(tool ?? "")) throw new Error("Set GITHUB_REPOSITORY to owner/name and TOOL to the tool's name in ouro-ui's scripts/ax-feel/tools/.");
  run({ repo, tool, dryRun: process.argv.includes("--dry-run") });
}
