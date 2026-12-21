#!/usr/bin/env node
// Counts escapes (bugs a person found before a machine did) across an organization, by the stage that should have
// caught them and by the week they were filed, so the escape rate is visible. The rule: agents/escapes-become-checks.md.
//
// An escape is an issue labelled `escape`, or titled "Escape: ..." (the escape form's title, kept when a repository
// lacks the label). Its stage is the "Should have been caught at" answer: unit, corpus, ui-check, canary or review;
// anything else counts as "unset". The table goes to stdout and, in CI, to the job summary.
//
// Usage (CI sets GH_TOKEN): node tools/escape-rollup/rollup.mjs [--org ourostack] [--weeks 12]
// Exit 1 when GitHub cannot be searched. Node built-ins and gh only.
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

export const STAGES = ["unit", "corpus", "ui-check", "canary", "review"];
const DAY_MS = 86_400_000;

/** The stage an escape's body names under "Should have been caught at" (form heading or a "...: stage" line), else "unset". */
export function stageOf(body) {
  const match = String(body ?? "").match(/should have been caught at\**\s*:?\s*\**\s*\n*\s*`?([a-z-]+)/i);
  const stage = match?.[1]?.toLowerCase();
  return STAGES.includes(stage) ? stage : "unset";
}

/** The Monday (UTC, YYYY-MM-DD) that starts the week a time falls in. */
export function weekOf(iso) {
  const day = new Date(Date.parse(iso));
  const back = (day.getUTCDay() + 6) % 7;
  return new Date(Date.UTC(day.getUTCFullYear(), day.getUTCMonth(), day.getUTCDate() - back)).toISOString().slice(0, 10);
}

/** The issues counted once each, newest week first: { weeks: [{ week, counts: {stage: n}, total }], unlabeled: [url] }. */
export function rollup(issues, { now = new Date().toISOString(), weeks = 12 } = {}) {
  const seen = new Map();
  for (const issue of issues) if (!seen.has(issue.url)) seen.set(issue.url, issue);
  const stages = [...STAGES, "unset"];
  const rows = [];
  const first = Date.parse(weekOf(now));
  for (let i = 0; i < weeks; i++) {
    const week = new Date(first - i * 7 * DAY_MS).toISOString().slice(0, 10);
    rows.push({ week, counts: Object.fromEntries(stages.map((s) => [s, 0])), total: 0 });
  }
  const byWeek = new Map(rows.map((row) => [row.week, row]));
  for (const issue of seen.values()) {
    const row = byWeek.get(weekOf(issue.createdAt));
    if (!row) continue;
    row.counts[stageOf(issue.body)] += 1;
    row.total += 1;
  }
  const unlabeled = [...seen.values()].filter((issue) => !(issue.labels ?? []).includes("escape")).map((issue) => issue.url);
  return { weeks: rows, unlabeled };
}

/** The rollup as Markdown: a table, the totals per stage and any escapes filed without the label. */
export function render({ weeks, unlabeled }, org) {
  const stages = [...STAGES, "unset"];
  const lines = [`## Escapes in ${org}, by week`, "", "An escape is a bug a person found before a machine did (`label:escape`).", ""];
  lines.push(`| Week of | ${stages.join(" | ")} | Total |`, `|---|${stages.map(() => "---:").join("|")}|---:|`);
  for (const row of weeks) lines.push(`| ${row.week} | ${stages.map((s) => row.counts[s]).join(" | ")} | ${row.total} |`);
  const sum = (s) => weeks.reduce((n, row) => n + row.counts[s], 0);
  lines.push(`| **All ${weeks.length} weeks** | ${stages.map((s) => `**${sum(s)}**`).join(" | ")} | **${weeks.reduce((n, r) => n + r.total, 0)}** |`);
  if (unlabeled.length) {
    lines.push("", "Filed without the `escape` label (the repository lacks it). Create it there, then label the issue:", "");
    for (const url of unlabeled) {
      const repo = url.replace(/^https:\/\/github\.com\//, "").replace(/\/issues\/\d+$/, "");
      lines.push(`- ${url}: \`gh label create escape --repo ${repo} --color D93F0B --description "A bug a person found before a machine did" --force\``);
    }
  }
  return `${lines.join("\n")}\n`;
}

/** Every issue a search query finds, as { url, title, createdAt, body, labels }. */
export function search(query, gh = "gh") {
  const result = spawnSync(gh, ["api", "-X", "GET", "search/issues", "--paginate", "-f", `q=${query}`, "-f", "per_page=100",
    "--jq", ".items[] | {url: .html_url, title: .title, createdAt: .created_at, body: (.body // \"\"), labels: [.labels[].name]}"], { encoding: "utf8" });
  if (result.status !== 0) throw new Error(`gh could not search "${query}": ${(result.stderr || result.error?.message || "").trim()}`);
  return result.stdout.split("\n").filter(Boolean).map((line) => JSON.parse(line));
}

export function parseArgs(argv) {
  const options = { org: "ourostack", weeks: 12 };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--org") options.org = argv[++i];
    else if (argv[i] === "--weeks") options.weeks = Number(argv[++i]);
    else throw new Error(`unknown argument ${argv[i]}: use --org <org> --weeks <n>`);
  }
  if (!options.org || !Number.isInteger(options.weeks) || options.weeks < 1) throw new Error("--org needs a name and --weeks a whole number above 0");
  return options;
}

export function main(argv = process.argv.slice(2), { gh = "gh", now } = {}) {
  const { org, weeks } = parseArgs(argv);
  const since = new Date(Date.parse(weekOf(now ?? new Date().toISOString())) - (weeks - 1) * 7 * DAY_MS).toISOString().slice(0, 10);
  const issues = [
    ...search(`org:${org} is:issue label:escape created:>=${since}`, gh),
    ...search(`org:${org} is:issue in:title "Escape:" created:>=${since}`, gh).filter((issue) => /^\s*escape:/i.test(issue.title ?? "")),
  ];
  return render(rollup(issues, { now, weeks }), org);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    process.stdout.write(main());
  } catch (error) {
    process.stderr.write(`escape-rollup: ${error.message}\n`);
    process.exit(1);
  }
}
