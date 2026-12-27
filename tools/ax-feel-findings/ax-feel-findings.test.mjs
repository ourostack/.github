import { test } from "node:test";
import assert from "node:assert/strict";
import { health, marker, run } from "./ax-feel-findings.mjs";

const now = Date.parse("2026-12-27T12:00Z");
const finding = { id: "a".repeat(32), tool: "jars_find", kind: "refused", code: "jar_not_found", trials: 4, of: 12, jobs: ["find-a-jar"], models: ["model-a", "model-b"],
  examples: [{ job: "find-a-jar", sent: '{"jar":"plum"}', got: "No jar has that name.\n````\nstill inside" }] };
const result = (over = {}) => ({ version: 1, suite: "jars", at: "2026-12-27T10:50Z", commit: "abc1234def", committedAt: "2026-12-27T09:00Z", verdict: "ran", trials: 12, done: 9, notRun: 0,
  findings: [finding], wishes: [{ job: "find-a-jar", model: "model-a", wish: "A list of names." }, { job: "other", model: "model-a", wish: "Not this one." }], run: "https://example.com/run/1", ...over });
const issue = (id, over = {}) => ({ number: 7, state: "OPEN", stateReason: "", closedAt: null, body: `Text an agent added.\n\nLast seen: old\n\n${marker(id)}\n`, ...over });

function file(got, issues = []) {
  const wrote = [];
  const call = (args) => {
    if (args[0] === "api") {
      if (got instanceof Error) throw got;
      return JSON.stringify(got);
    }
    if (args[1] === "list") return JSON.stringify(issues);
    if (args[0] !== "label") wrote.push(args);
    return "";
  };
  run({ repo: "o/r", tool: "jars", now, call, log: () => {} });
  return wrote.map((args) => ({ verb: args[1], args, body: args[args.indexOf("--body") + 1], title: args[args.indexOf("--title") + 1] }));
}

test("a new finding opens one issue with what was sent, what came back and how to try a fix", () => {
  const [made, ...more] = file(result());
  assert.equal(more.length, 0);
  assert.equal(made.verb, "create");
  assert.match(made.title, /jars_find.*jar_not_found/);
  for (const part of ['{"jar":"plum"}', "No jar has that name.", "4 of 12", "abc1234def", "gh workflow run ax-feel.yml", "A list of names.", marker(finding.id)]) assert.ok(made.body.includes(part), part);
  assert.ok(!made.body.includes("Not this one."));
  assert.deepEqual(made.args.filter((_, i) => made.args[i - 1] === "--label"), ["tool-friction", "ax-feel"]);
});

test("a reply that holds a code fence stays inside its block", () => {
  assert.match(file(result())[0].body, /`````text\n/);
});

test("a finding with an open issue moves only its Last seen line, and keeps what others wrote", () => {
  const [edit, ...more] = file(result(), [issue(finding.id)]);
  assert.equal(more.length, 0);
  assert.equal(edit.verb, "edit");
  assert.match(edit.body, /^Text an agent added\.\n\nLast seen: 4 of 12 trials/);
  assert.ok(edit.body.includes(marker(finding.id)));
  assert.equal(file(result(), [issue(finding.id, { body: edit.body })]).length, 0, "the same run read twice changes nothing");
});

test("a finding fixed after the tool's commit isn't back; one seen on a newer commit is, and names the old issue", () => {
  const closed = (closedAt, stateReason = "COMPLETED") => issue(finding.id, { state: "CLOSED", stateReason, closedAt });
  assert.equal(file(result(), [closed("2026-12-27T09:30Z")]).length, 0);
  const [again] = file(result(), [closed("2026-12-27T08:00Z")]);
  assert.equal(again.verb, "create");
  assert.match(again.body, /#7/);
  assert.equal(file(result(), [closed("2026-12-20T08:00Z", "NOT_PLANNED")]).length, 0, "closed as not planned is an answer: the tool is right");
  assert.equal(file(result({ committedAt: "" }), [closed("2026-12-20T08:00Z")]).length, 0, "with no commit time nothing says it came back");
  assert.equal(file(result(), [closed("2026-12-20T08:00Z", "DUPLICATE")]).length, 0, "another issue has it");
});

test("a stopped, missing, blind or incomplete run opens one issue that says which, and a good run closes it", () => {
  for (const [got, says] of [
    [result({ at: "2026-12-23T10:50Z" }), /4 days/],
    [Object.assign(new Error("gh: Not Found (HTTP 404)"), { stderr: "gh: Not Found (HTTP 404)" }), /no result/],
    [result({ findings: [], verdict: "blind" }), /broken on purpose/],
    [result({ findings: [], verdict: "incomplete", notRun: 14 }), /14 trials never ran/],
    [result({ findings: [], verdict: "incomplete", why: "The sign-in was refused." }), /couldn't do its work[^]*```text\nThe sign-in was refused\./],
    [result({ findings: [], verdict: "incomplete", why: "The server ended.", fault: "tool" }), /look at jars first/],
  ]) {
    const [made, ...more] = file(got);
    assert.equal(more.length, 0);
    assert.equal(made.verb, "create");
    assert.match(made.body, says);
    assert.ok(made.body.includes(marker(health("jars"))));
    assert.equal(file(got, [issue(health("jars"))]).length, 0, "one open issue is enough");
  }
  assert.equal(file(result({ findings: [] }), [issue(health("jars"))])[0].verb, "close");
  assert.equal(file(result({ findings: [] })).length, 0);
});

test("the issue about AX Feel stays closed until a run made after somebody closed it, and for good when it's not planned", () => {
  const blind = (over) => result({ findings: [], verdict: "blind", ...over });
  const closed = (closedAt, stateReason = "COMPLETED") => [issue(health("jars"), { state: "CLOSED", stateReason, closedAt })];
  assert.equal(file(blind(), closed("2026-12-27T11:30Z")).length, 0);
  assert.equal(file(blind(), closed("2026-12-27T09:30Z")).length, 1);
  assert.equal(file(blind(), closed("2026-11-01T09:30Z", "NOT_PLANNED")).length, 0);
  assert.equal(file(blind({ at: "2026-12-10T10:50Z" }), closed("2026-12-20T09:30Z")).length, 1, "closed a week ago and still no new run");
  const none = Object.assign(new Error("gh: Not Found (HTTP 404)"), { stderr: "gh: Not Found (HTTP 404)" });
  assert.equal(file(none, closed("2026-12-27T09:30Z")).length, 0, "it has three days to publish a first result");
  assert.equal(file(none, closed("2026-12-20T09:30Z")).length, 1);
  assert.equal(file(result({ findings: [] }), [issue(health("lids"))]).length, 0, "another tool's issue isn't this one's to close");
});

test("a run that couldn't see files no findings: the fault is likelier AX Feel's than the tool's", () => {
  const [made, ...more] = file(result({ verdict: "blind" }));
  assert.equal(more.length, 0);
  assert.ok(made.body.includes(marker(health("jars"))));
});

test("a stale result files no findings, since they are about a tool that has moved on", () => {
  assert.equal(file(result({ at: "2026-12-23T10:50Z" })).length, 1);
});

test("GitHub failing to answer is an error, not a stopped AX Feel", () => {
  assert.throws(() => file(Object.assign(new Error("gh: HTTP 502"), { stderr: "gh: HTTP 502" })), /502/);
});
