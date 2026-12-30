import assert from "node:assert/strict";
import test from "node:test";
import { decide, gh, keyOf, render } from "./converge.mjs";

const issue = { number: 7 };
const A = ["site:ouroboros.bot", "social:housesitter"];

const audited = (ids, unchecked = 0, status = "stale") => ({ summary: { unchecked }, items: ids.map((id) => ({ id, status, problems: ["wrong bytes"] })) });
const act = (report, issue, lastKey) => {
  const { action, key } = decide({ report, issue, lastKey });
  return key ? `${action} ${key}` : action;
};

test("stale surfaces and no open issue opens one", () => {
  assert.equal(act(audited(A), null), `open ${keyOf(A)}`);
});

test("an open issue gets a comment only when the stale set changed", () => {
  assert.equal(act(audited(A), issue, keyOf(A)), `none ${keyOf(A)}`);
  assert.equal(act(audited([...A].reverse()), issue, keyOf(A)), `none ${keyOf(A)}`);
  assert.equal(act(audited(A.slice(0, 1)), issue, keyOf(A)), `comment ${keyOf(A.slice(0, 1))}`);
  assert.equal(act(audited(A), issue, undefined), `comment ${keyOf(A)}`);
});

test("a green audit closes the open issue and does nothing without one", () => {
  assert.equal(act(audited([]), issue), "close");
  assert.equal(act(audited([]), null), "none");
});

test("a surface that couldn't be checked hides no stale one, and keeps the issue open", () => {
  assert.equal(act(audited(A, 1), null), `open ${keyOf(A)}`);
  assert.equal(act(audited(A, 1), issue, "old"), `comment ${keyOf(A)}`);
  assert.equal(act(audited([], 1), issue), "none");
});

test("an unregistered repository on main opens the one issue, like a stale surface", () => {
  const ids = ["unregistered:my-agent"];
  const report = audited(ids, 0, "unregistered");
  assert.equal(act(report, null), `open ${keyOf(ids)}`);
  assert.match(render(report.items, keyOf(ids)), /unregistered:my-agent/);
});

test("a repository in its first day opens no issue and keeps none open; after that the issue says what to add", () => {
  const item = (status, more) => ({ summary: { unchecked: 0 }, items: [{ id: "unregistered:chime-in", status, problems: ["ourostack/chime-in has no README entry in brand/surfaces.json"], fix: "Add it to brand/surfaces.json", ...more }] });
  const young = item("unregistered-pending", { createdAt: "2026-11-24T16:10:00Z" });
  assert.equal(act(young, null), "none");
  assert.equal(act(young, issue, keyOf(["unregistered:chime-in"])), "close");
  const old = decide({ report: item("unregistered"), issue: null });
  assert.equal(old.action, "open");
  assert.match(render(old.items, old.key), /To add: Add it to brand\/surfaces\.json/);
});

test("a good answer that quotes a failure is sent once", async () => {
  let sent = 0;
  const doFetch = async () => { sent++; return { ok: true, status: 201, headers: new Headers(), text: async () => JSON.stringify({ body: "stale: 502 Bad Gateway" }) }; };
  assert.deepEqual(await gh("/x", { method: "POST", token: "t", body: {}, doFetch, sleep: async () => {} }), { body: "stale: 502 Bad Gateway" });
  assert.equal(sent, 1);
});

test("GitHub's own failure is still tried again", async () => {
  let sent = 0;
  const doFetch = async () => (++sent < 2 ? { ok: false, status: 403, headers: new Headers(), text: async () => '{"message":"You have exceeded a secondary rate limit"}' } : { ok: true, status: 200, headers: new Headers(), text: async () => "[]" });
  assert.deepEqual(await gh("/x", { token: "t", doFetch, sleep: async () => {} }), []);
  assert.equal(sent, 2);
});
