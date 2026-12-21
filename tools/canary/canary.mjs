#!/usr/bin/env node
// Runs one contract canary and keeps one issue in step with it. The caller's command checks that an outside service still
// honours our contract (an API key still valid, a token still scoped); a non-zero exit means it no longer does. On failure
// this opens the canary's one issue (label `canary`), or comments on it if it is already open, with the command's output;
// on success it closes that issue with a comment. Each inherited secret reaches the command as an environment variable,
// and every secret value is cut out of the output before it goes into an issue or the step summary.
// Usage: CANARY_SECRETS='{"NAME":"value"}' GH_TOKEN=... GH_REPO=owner/name \
//   node canary.mjs --name "<what it checks>" --command "<shell command>" --run-url <url of this run>
import { spawnSync } from "node:child_process";
import { appendFileSync } from "node:fs";

export const LABEL = "canary";
export const title = (name) => `Canary failing: ${name}`;
const TAIL_LINES = 60;

// Every secret value, and the lines of any value that decodes from base64 (a base64 key file holds a PEM), comes out.
export function redact(text, secrets) {
  const values = new Set();
  for (const value of Object.values(secrets)) {
    if (typeof value !== "string" || value.length < 4) continue;
    values.add(value);
    const decoded = Buffer.from(value, "base64").toString("utf8");
    if (/^[A-Za-z0-9+/=\s_-]+$/.test(value) && value.length >= 16 && !decoded.includes("\uFFFD")) {
      values.add(decoded.trim());
      for (const line of decoded.split(/\r?\n/)) if (line.trim().length >= 16) values.add(line.trim());
    }
  }
  let out = text;
  for (const value of [...values].sort((a, b) => b.length - a.length)) out = out.split(value).join("***");
  return out;
}

export const tail = (text, lines = TAIL_LINES) => text.trimEnd().split("\n").slice(-lines).join("\n");

const fence = (text) => ["```text", text.replaceAll("```", "'''") || "(no output)", "```"].join("\n");

function gh(args) {
  const r = spawnSync("gh", args, { encoding: "utf8" });
  if (r.status !== 0) throw new Error(`gh ${args.slice(0, 2).join(" ")} failed: ${(r.stderr || r.stdout).trim()}`);
  return r.stdout;
}

function openIssue(name, call) {
  const open = JSON.parse(call(["issue", "list", "--label", LABEL, "--state", "open", "--json", "number,title", "--limit", "200"]));
  return open.find((issue) => issue.title === title(name));
}

/** Opens or comments on the canary's one issue when it fails; closes it with a comment when it passes. */
export function settle({ name, passed, runUrl, output, call = gh }) {
  const open = openIssue(name, call);
  if (passed) {
    if (!open) return { action: "none" };
    call(["issue", "close", String(open.number), "--comment", `Passing again: ${runUrl}`]);
    return { action: "closed", issue: open.number };
  }
  if (open) {
    call(["issue", "comment", String(open.number), "--body", [`Still failing: ${runUrl}`, "", fence(output)].join("\n")]);
    return { action: "commented", issue: open.number };
  }
  call(["label", "create", LABEL, "--color", "B60205", "--description", "A contract canary is failing", "--force"]);
  const body = [
    `The **${name}** canary failed: ${runUrl}`,
    "",
    fence(output),
    "",
    "The canary runs daily. Each failure comments here, and this issue closes itself when the canary passes again.",
  ].join("\n");
  const url = call(["issue", "create", "--title", title(name), "--label", LABEL, "--body", body]).trim();
  return { action: "opened", url };
}

/** Runs the command with the secrets as environment variables and without the GitHub token, so it can't touch the repo. */
export function check({ command, secrets, env = process.env, spawn = spawnSync }) {
  const childEnv = { ...env };
  delete childEnv.GH_TOKEN;
  delete childEnv.GITHUB_TOKEN;
  for (const [key, value] of Object.entries(secrets)) if (key !== "github_token") childEnv[key] = value;
  const r = spawn("bash", ["-o", "pipefail", "-c", command], { encoding: "utf8", env: childEnv, maxBuffer: 16 * 1024 * 1024 });
  const raw = `${r.stdout ?? ""}${r.stderr ?? ""}${r.error ? `\n${r.error.message}` : ""}`;
  return { passed: r.status === 0, output: tail(redact(raw, secrets)), status: r.status };
}

export function run({ name, command, runUrl, secrets, check: doCheck = check, settle: doSettle = settle, log = console.log, summary }) {
  const result = doCheck({ command, secrets });
  log(result.output);
  log(`${name}: ${result.passed ? "passing" : `failing (exit ${result.status})`}`);
  summary?.([`### Canary: ${name}`, "", result.passed ? "Passing." : `**Failing** (exit ${result.status}).`, "", fence(result.output), ""].join("\n"));
  const settled = doSettle({ name, passed: result.passed, runUrl, output: result.output });
  if (settled.action !== "none") log(`canary issue: ${settled.action} ${settled.issue ? `#${settled.issue}` : settled.url ?? ""}`.trim());
  return result.passed ? 0 : 1;
}

function arg(argv, flag) {
  const at = argv.indexOf(flag);
  if (at < 0 || !argv[at + 1]) throw new Error(`missing ${flag}`);
  return argv[at + 1];
}

if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href) {
  const argv = process.argv.slice(2);
  const secrets = JSON.parse(process.env.CANARY_SECRETS || "{}");
  const summaryFile = process.env.GITHUB_STEP_SUMMARY;
  process.exitCode = run({
    name: arg(argv, "--name"),
    command: arg(argv, "--command"),
    runUrl: arg(argv, "--run-url"),
    secrets,
    summary: summaryFile ? (text) => appendFileSync(summaryFile, text) : undefined,
  });
}
