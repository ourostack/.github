// Every checkout in this repository's workflows, the ones other repositories call included. GitHub sometimes leaves a
// checkout hanging until its job's limit (#1016, #1017), and a hung guard dropped a pull request from a merge queue
// (ourostack/ouroboros#3779). So each checkout has a short limit and a second try in a fresh folder, since a stopped git
// can still be writing to the old one. Each run was also downloading this repository's 686 MB of art to use 2 MB of scripts.
import assert from "node:assert/strict";
import { test } from "node:test";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const dir = new URL("../../.github/workflows/", import.meta.url);
const files = readdirSync(dir).filter((f) => f.endsWith(".yml"));
const source = (file) => readFileSync(new URL(file, dir), "utf8").replace(/^\s*#.*\n/gm, "");
const jobs = (file) => source(file).split(/^jobs:\n/m)[1].split(/\n(?= {2}[\w-]+:\n)/);
const steps = (job) => job.split(/\n(?= {6}- )/).slice(1);
const checkouts = (job) => steps(job).map((text, i, all) => ({ text, before: all[i - 1] ?? "" })).filter((s) => s.text.includes("uses: actions/checkout@"));
const line = (text, key) => new RegExp(`^ +(?:- )?${key}: (.*)$`, "m").exec(text)?.[1];
const inputs = (text) => text.split(/\n +with:\n/)[1]?.replace(/\n(?! {10}).*/gs, "").trimEnd();

test("a workflow that fetches this repository's scripts fetches only those", () => {
  const found = files.flatMap((f) => checkouts(source(f)).filter((s) => line(s.text, "repository") === "ourostack/.github").map((s) => [f, line(s.text, "sparse-checkout")]));
  assert.ok(found.length >= 13, `found only ${found.length}`);
  assert.deepEqual(found.filter(([, only]) => !["tools", "tools/see-it-working", "tools/ax-feel-findings"].includes(only)), []);
});

// These read or hash the pictures.
const needsArt = ["brand-audit.yml audit", "brand-audit.yml converge", "brand-audit.yml upscale-tests", "brand-audit.yml pending-tests"];

test("only the jobs that read the art fetch it", () => {
  const all = files.filter((f) => !/-(pr|reusable)\.yml$|^no-ai-trailer\.yml$/.test(f)).flatMap((f) => jobs(f).flatMap((job) => checkouts(job)
    .filter((s) => !line(s.text, "repository") && !line(s.text, "sparse-checkout")).map(() => `${f} ${/^ {2}([\w-]+):/.exec(job)[1]}`)));
  assert.deepEqual([...new Set(all)].sort(), [...needsArt].sort());
});

for (const file of files.filter((f) => checkouts(source(f)).length)) {
  test(`${file}: a checkout that hangs is stopped and tried once more, and a second failure fails the job`, () => {
    for (const job of jobs(file)) {
      const all = checkouts(job);
      assert.equal(all.length % 2, 0, "every checkout has a second try");
      for (let i = 0; i < all.length; i += 2) {
        const [first, retry] = [all[i], all[i + 1]];
        const id = line(first.text, "id"), path = line(first.text, "path"), when = line(first.text, "if");
        const failed = `${when ? `${when} && ` : ""}steps.${id}.outcome != 'success'`;
        assert.ok(id, "the first try has an id");
        assert.equal(line(first.text, "continue-on-error"), "true");
        assert.equal(line(retry.text, "if"), failed);
        assert.equal(line(retry.text, "continue-on-error"), undefined);
        assert.equal(line(retry.text, "uses"), line(first.text, "uses"));
        assert.equal(inputs(retry.text), inputs(first.text), "the second try fetches the same thing");
        assert.equal(line(retry.before, "if"), failed);
        assert.equal(line(retry.before, "run"), path ? `if [ -e ${path} ]; then mv ${path} ${path}-stalled; fi`
          : 'mkdir "$RUNNER_TEMP/stalled" && find . -mindepth 1 -maxdepth 1 -exec mv {} "$RUNNER_TEMP/stalled/" \\;', "the second try starts in a fresh folder");
      }
      const limits = all.map((s) => Number(line(s.text, "timeout-minutes")));
      const limit = Number(/^ {4}timeout-minutes: (\d+)/m.exec(job)?.[1]);
      assert.ok(limits.every((m) => m > 0) && limits.reduce((a, b) => a + b, 0) + (job.includes("timeout 60") ? 2 : 0) < limit, "every try fits in the job's own limit");
    }
  });
}

for (const file of files.filter((f) => f.endsWith("-pr.yml"))) {
  test(`${file}: a guard's checks always run, and only the first tries may fail`, () => {
    assert.equal(checkouts(source(file)).length, 4);
    assert.equal(source(file).match(/continue-on-error/g).length, 2);
    const checks = steps(source(file)).filter((s) => s.includes("/check."));
    assert.equal(checks.length, 2);
    for (const s of checks) assert.ok([undefined, "github.event_name == 'pull_request'", "${{ !cancelled() }}"].includes(line(s, "if")), "a check isn't skipped");
  });
}

// Two pull requests can each pass a tool's tests and break them together, and only a run on main sees that (#1094).
const triggers = (file) => source(file).split(/^on:\n/m)[1]?.split(/^\S/m)[0] ?? "";
const trigger = (file, name) => new RegExp(`^  ${name}:.*\\n((?: {4}.*\\n)*)`, "m").exec(triggers(file))?.[1];

const runsTests = files.filter((f) => trigger(f, "pull_request") !== undefined && /--test |\/test\/|\btest\.mjs|\.test\./.test(source(f).split(/^jobs:\n/m)[1]));

test("every tool's test workflow is among those checked below", () => {
  assert.deepEqual(files.filter((f) => f.endsWith("-test.yml") && !runsTests.includes(f)), []);
});

for (const file of runsTests) {
  test(`${file}: its tests run on main for the same files as on a pull request`, () => {
    assert.equal(trigger(file, "push"), `    branches: [main]\n${trigger(file, "pull_request")}`);
  });
}

// #1096 broke in tools/ouro-pr, but its suite also runs scripts of tools/internal-names, and a change there started nothing.
// So a filter names every file its tests reach: the tool's own folder, however its suite is started, and the repository files
// its code and scripts name, by a relative path or from the root, and what those name in turn.
const root = fileURLToPath(new URL("../../", import.meta.url));
const isFile = (path) => existsSync(join(root, path)) && statSync(join(root, path)).isFile();
const matcher = (glob) => new RegExp(`^${glob.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*\*\/|\*\*|\*/g, (m) => ({ "**/": "(?:.*/)?", "**": ".*" })[m] ?? "[^/]*")}$`);
const tools = readdirSync(join(root, "tools"), { recursive: true }).map((f) => `tools/${f}`).filter(isFile);
function reached(text) {
  const seen = new Set();
  const own = [...text.split(/^jobs:\n/m)[1].matchAll(/^ +(?:- )?run: (.*tools\/.*)$|^ {10,}(.*tools\/.*)$/gm)]
    .flatMap((m) => [...(m[1] ?? m[2]).replace(/\$\{\{.*?\}\}/g, "*").replace(/\$\{?GITHUB_WORKSPACE\}?"?\//g, "").matchAll(/(?<![\w-]\/?)tools\/[\w.*-]+\//g)].map(([folder]) => matcher(`${folder}**`)));
  const next = tools.filter((f) => own.some((folder) => folder.test(f)));
  while (next.length) {
    const path = next.pop();
    if (seen.has(path)) continue;
    seen.add(path);
    if (!/\.(mjs|js|sh|py)$|\/[\w-]+$/.test(path)) continue;
    const code = readFileSync(join(root, path), "utf8").replace(/^\s*(\/\/|#).*$/gm, "");
    const named = [
      ...[...code.matchAll(/["'`](\.{1,2}\/[\w./-]+)|((?:\.\.\/)+[\w./-]+)/g)].map((m) => join(path, "..", m[1] ?? m[2])),
      ...[...code.matchAll(/\b(?:tools|agents|\.github)\/[\w./-]+|\.github\/[\w./-]+/g)].map((m) => m[0]),
    ];
    next.push(...named.filter(isFile));
  }
  return [...seen];
}

// Every way YAML writes the list. Undefined where the trigger has no filter.
const filter = (text) => /^ {4}paths:(.*(?:\n {5,}.*)*)/m.exec(/^  pull_request:.*\n((?: {4}.*\n)*)/m.exec(text.replace(/^\s*(#.*)?\n/gm, ""))?.[1] ?? "")?.[1].replace(/ #.*$/gm, "").replace(/^\s*\[|\]\s*$/g, "").split(/[\s,]+/).map((g) => g.replace(/^(["'])(.*)\1$/, "$2")).filter((g) => g && g !== "-");
// The last pattern that matches a file decides, as on GitHub.
const starts = (globs, path) => globs.reduce((on, g) => (matcher(g.replace(/^!/, "")).test(path) ? !g.startsWith("!") : on), false);
function unwatched(text) {
  const files = reached(text);
  assert.ok(files.length, "found nothing this suite reads, so its filter can't be checked");
  const globs = filter(text);
  for (const g of globs) assert.match(g, /^!?[\w./*-]+$/, "a pattern this can't read");
  return files.filter((f) => !starts(globs, f));
}

for (const file of runsTests) {
  if (file === "art-prompts.yml") continue; // its suite is in brand/, which this checkout leaves out
  if (!filter(source(file))) {
    test(`${file}: has no filter`, () => assert.doesNotMatch(triggers(file), /paths/, "a filter this can't read"));
    continue;
  }
  test(`${file}: its tests run when any file they read changes`, () => assert.deepEqual(unwatched(source(file)), []));
}
test("the files a suite reads outside its own folder are found", () => {
  const found = reached(source("ouro-pr-test.yml"));
  for (const f of ["tools/ouro-pr/watch.sh", "tools/ouro-pr/test/watch.sh", "tools/internal-names/check.mjs", "tools/no-ai-trailer/ruleset-queue-push.json"]) assert.ok(found.includes(f), f);
});
test("a file missing from a filter is found however the filter and the command are written", () => {
  const other = "tools/branch-prune/quota-retry.mjs";
  const made = (paths, command = "bash tools/cache-prune/test/run.sh") => `on:\n  pull_request:\n    paths:${paths}\njobs:\n  test:\n    steps:\n      - run: ${command}\n`;
  const own = "tools/cache-prune/**";
  for (const write of [(l) => ` [${l.map((g) => `"${g}"`).join(", ")}]`, (l) => ` ['${l.join("', '")}']`, (l) => ` [${l.join(", ")}]`, (l) => l.map((g) => `\n      - ${g} # why`).join("")]) {
    assert.deepEqual(unwatched(made(write([own]))), [other]);
    assert.deepEqual(unwatched(made(write([own, other]))), []);
  }
  assert.deepEqual(unwatched(made(` ["${own}", "${other}", "!tools/branch-prune/**"]`)), [other], "left out again");
  assert.deepEqual(unwatched(made(` ["${own}", "${other}", "!**/tools/branch-prune/**"]`)), [other], "** matches at the root too");
  for (const gap of ["", "    # why"]) {
    const list = `\n      - "${own}"\n${gap}\n      - "${other}"`;
    assert.deepEqual(unwatched(made(list)), []);
    assert.deepEqual(unwatched(made(`${list}\n${gap}\n      - "!tools/branch-prune/**"`)), [other]);
  }
  for (const odd of ["!tools/branch-prune/quota-[a-z]etry.mjs", "!tools/branch-prune/quota-retry.mjsx?"])
    assert.throws(() => unwatched(made(` ["${own}", "${other}", "${odd}"]`)), /can't read/);
  assert.deepEqual(unwatched(made(` ["${own}", "!tools/branch-prune/**", "${other}"]`)), [], "and put back");
  for (const path of ["tools/cache-prune/x", "./tools/cache-prune/x", '"$GITHUB_WORKSPACE/tools/cache-prune/x"', '"$GITHUB_WORKSPACE"/tools/cache-prune/x', "${{ github.workspace }}/tools/cache-prune/x"])
    assert.ok(unwatched(made(' ["tools/canary/**"]', `node --test tools/canary/canary.test.mjs ${path}`)).includes(other), path);
  assert.throws(() => unwatched(made(' ["brand/**"]', "node --test brand/tools/cache-prune/x")), /found nothing/);
});

test("the report on this repository's main starts from every workflow that runs on a push to main", () => {
  const onMain = files.filter((f) => /branches: \[main\]/.test(trigger(f, "push") ?? "")).map((f) => /^name: (.*)$/m.exec(source(f))[1]);
  const named = [...trigger("auto-revert-own.yml", "workflow_run").matchAll(/^ {6}- (.*)$/gm)].map((m) => m[1]);
  assert.ok(onMain.length > 20, `found only ${onMain.length}`);
  assert.deepEqual(named.sort(), onMain.sort());
});

// This repository's own token has one hourly allowance, 15,000 calls, for all its workflows. These read every repository with it,
// and a run of each cost about this many (#1364). A pull request runs none of them: pushed a few times an hour to a branch that
// touches their tools, their dry runs used the allowance up and failed the other workflows here.
const readsEverything = {
  "tools/waiting/waiting.mjs": 1500,
  "tools/pr-clock/pr-clock.mjs": 400,
  "tools/queue-flakes/queue-flakes.mjs": 700,
  "tools/red-main/slow-steps-report.mjs": 7500,
  "tools/no-ai-trailer/check.sh --sweep": 110,
};
const header = (job) => job.split(/\n {4}steps:\n/)[0];
const skipsPullRequests = (cond) => Boolean(cond) && (/github\.event_name != 'pull_request'/.test(cond) || /github\.event\.schedule ==/.test(cond)
  || (/github\.event_name == '(?!pull_request)/.test(cond) && !/github\.event_name == 'pull_request'/.test(cond)));
const onPullRequest = (file) => ["pull_request", "pull_request_target"].some((name) => trigger(file, name) !== undefined);
const stepsOnPullRequests = (file) => jobs(file).filter((job) => !skipsPullRequests(line(header(job), "if")))
  .flatMap((job) => steps(job).filter((s) => !skipsPullRequests(line(s, "if"))));

test("a pull request runs nothing that reads every repository on this repository's shared hourly allowance", () => {
  const found = files.filter(onPullRequest).flatMap((f) => stepsOnPullRequests(f).flatMap((s) => Object.keys(readsEverything).filter((tool) => s.includes(tool)).map((tool) => `${f}: ${tool}`)));
  assert.deepEqual(found, []);
  // A tool that moved would no longer be found anywhere, and this would pass without looking.
  for (const tool of Object.keys(readsEverything)) assert.ok(files.some((f) => jobs(f).some((job) => steps(job).some((s) => s.includes(tool)))), `no workflow runs ${tool}`);
});

// A push to main here comes every few minutes in a busy hour, and each was running the live brand audit and reading every
// caller's workflow, though the schedule does both every 30 minutes and a day: seven pushes in an hour on 1 January made about
// 1,400 calls. So a push runs none of these either.
const readsOnPush = { ...readsEverything, "brand/tools/converge.mjs": 160, "tools/red-main/callers.mjs": 33 };
const skipsPushes = (cond) => Boolean(cond) && (/github\.event_name != 'push'/.test(cond) || /github\.event\.schedule ==/.test(cond)
  || (/github\.event_name == '(?!push')/.test(cond) && !/github\.event_name == 'push'/.test(cond)));

test("a push to main runs nothing that reads every repository on this repository's shared hourly allowance", () => {
  const onPush = files.filter((f) => trigger(f, "push") !== undefined && !/branches-ignore|branches: \[(?!main\])/.test(trigger(f, "push")));
  const found = onPush.flatMap((f) => jobs(f).filter((job) => !skipsPushes(line(header(job), "if")))
    .flatMap((job) => steps(job).filter((s) => !skipsPushes(line(s, "if"))))
    .flatMap((s) => Object.keys(readsOnPush).filter((tool) => s.includes(tool)).map((tool) => `${f}: ${tool}`)));
  assert.deepEqual(found, []);
  for (const tool of Object.keys(readsOnPush)) assert.ok(files.some((f) => jobs(f).some((job) => steps(job).some((s) => s.includes(tool)))), `no workflow runs ${tool}`);
});

// 14 of ouroboros's waiting runs on 2 January 2027 were this guard's, for commits nobody would merge any more (#922).
test("a newer commit stops the older run of a guard every repository calls, and never one of the merge queue", () => {
  for (const [file, job] of [["private-details-pr.yml", "guard"], ["sign-up-reusable.yml", "protected"]]) {
    const text = jobs(file).find((j) => j.startsWith(`  ${job}:`));
    assert.match(text, /\n {4}concurrency:\n {6}group: [\w-]+-\$\{\{ github\.event\.pull_request\.number \|\| github\.run_id \}\}\n {6}cancel-in-progress: \$\{\{ github\.event_name == 'pull_request' \}\}\n/, file);
  }
});

test("a guard every repository calls doesn't stand in the line of the repository's own tests", () => {
  for (const file of ["private-details-pr.yml", "sign-up-reusable.yml"]) {
    assert.equal(line(source(file), "runs-on"), "${{ github.event_name == 'merge_group' && 'ubuntu-26.04' || 'ubuntu-24.04-arm' }}", file);
  }
});
