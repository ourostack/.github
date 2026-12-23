import assert from "node:assert/strict";
import { test } from "node:test";
import { check, Limited, NO_SUCH_MILESTONE, probeIssueWrite, probeWrite } from "./token-check.mjs";

test("reports write access and warns where the token cannot revert or cannot read", async () => {
  const get = async (p) => {
    if (p.endsWith("/ok")) return { permissions: { pull: true, push: true } };
    if (p.endsWith("/ro")) return { permissions: { pull: true, push: false } };
    throw new Error("HTTP 404");
  };
  const out = await check(["o/ok", "o/ro", "o/gone"], get);
  assert.equal(out[0], "o/ok: read yes, write (contents and pull requests) yes");
  assert.match(out[1], /^o\/ro: read yes, write .* no$/);
  assert.match(out[2], /^::warning::o\/ro: .*no write access/);
  assert.match(out[3], /^::warning::o\/gone: .*cannot read/);
  assert.equal(out.length, 4);
});

test("a token that may push by account but is refused at the ref door is reported as no write", async () => {
  const get = async () => ({ permissions: { pull: true, push: true } });
  const out = await check(["o/a", "o/b"], get, async (r) => r === "o/a");
  assert.match(out[0], /^o\/a: .* yes$/);
  assert.match(out[1], /^o\/b: .* no$/);
  assert.match(out[2], /^::warning::o\/b: .*no write access/);
});

test("an app's token is judged by the ref door, since GitHub's permissions say false for it", async () => {
  const get = async () => ({ permissions: { pull: false, push: false } });
  assert.deepEqual(await check(["o/a"], get, async () => true), ["o/a: read yes, write (contents and pull requests) yes"]);
});

test("a write probe that loses its connection warns and goes on to the next repository", async () => {
  const get = async () => ({ permissions: { pull: true, push: true } });
  const probe = async (r) => { if (r === "o/a") throw Object.assign(new TypeError("fetch failed"), { cause: new Error("other side closed") }); return true; };
  const out = await check(["o/a", "o/b"], get, probe);
  assert.match(out[0], /^::warning::o\/a: could not tell whether the token may write \(other side closed\)/);
  assert.equal(out[1], "o/b: read yes, write (contents and pull requests) yes");
  assert.equal(out.length, 2);
});

test("issues write is reported on its own, since a token can have contents without it", async () => {
  const get = async () => ({ permissions: { pull: true, push: true } });
  const issues = async (r) => { if (r === "o/c") throw new Error("HTTP 410"); return r === "o/a"; };
  const out = await check(["o/a", "o/b", "o/c"], get, async () => true, issues);
  assert.equal(out[0], "o/a: read yes, write (contents and pull requests) yes, write (issues) yes");
  assert.equal(out[1], "o/b: read yes, write (contents and pull requests) yes, write (issues) no");
  assert.match(out[2], /^::warning::o\/b: the token cannot write issues/);
  assert.equal(out[3], "o/c: read yes, write (contents and pull requests) yes, write (issues) unknown");
  assert.match(out[4], /^::warning::o\/c: could not tell whether the token may write issues \(HTTP 410\)/);
  assert.equal(out.length, 5);
});

test("the issues probe makes one edit GitHub must refuse, and reads the refusal", async () => {
  const sent = [];
  const answer = (status, nodes = [{ number: 7 }]) => async (method, path, body) => {
    if (path === "/graphql") return { json: async () => ({ data: { repository: { issues: { nodes } } } }) };
    sent.push([method, path, body]);
    return { status, headers: new Headers(), json: async () => ({}) };
  };
  assert.equal(await probeIssueWrite("o/a", answer(422)), true);
  assert.equal(await probeIssueWrite("o/a", answer(403)), false);
  assert.equal(await probeIssueWrite("o/a", answer(404)), false);
  await assert.rejects(probeIssueWrite("o/a", answer(503)), /HTTP 503/);
  assert.deepEqual(sent[0], ["PATCH", "/repos/o/a/issues/7", { milestone: NO_SUCH_MILESTONE }]);
  sent.length = 0;
  await assert.rejects(probeIssueWrite("o/a", answer(422, [])), /no issue to ask about/);
  assert.deepEqual(sent, []);
});

test("a 403 because the account's API calls are used up is no answer about the token, for either probe", async () => {
  const answer = (status, headers, message = "") => async (method, path) =>
    path === "/graphql" ? { json: async () => ({ data: { repository: { issues: { nodes: [{ number: 7 }] } } } }) } : { status, headers: new Headers(headers), json: async () => ({ message }) };
  for (const probe of [probeWrite, probeIssueWrite]) {
    await assert.rejects(probe("o/a", answer(403, { "x-ratelimit-remaining": "0" })), Limited);
    await assert.rejects(probe("o/a", answer(403, { "retry-after": "60" })), Limited);
    await assert.rejects(probe("o/a", answer(429, { "retry-after": "60" })), Limited);
    await assert.rejects(probe("o/a", answer(403, { "x-ratelimit-remaining": "4000" }, "You have exceeded a secondary rate limit. Please wait.")), Limited);
    assert.equal(await probe("o/a", answer(403, { "x-ratelimit-remaining": "4000" }, "Resource not accessible by personal access token")), false);
    assert.equal(await probe("o/a", answer(422, { "x-ratelimit-remaining": "4000" })), true);
  }
});

test("once GitHub limits the account, the check says so once and asks nothing more", async () => {
  const get = async () => ({ permissions: { pull: true, push: true } });
  const refuse = async () => { throw new Limited("You have exceeded a secondary rate limit"); };
  for (const [reads, writes, issues, before] of [[refuse, async () => true, async () => true, 0], [get, refuse, async () => true, 0], [get, async () => true, refuse, 0], [get, async () => true, async (r) => r === "o/a" || refuse(), 1]]) {
    const out = await check(["o/a", "o/b", "o/c"], reads, writes, issues);
    assert.equal(out.length, before + 1);
    assert.match(out.at(-1), /^::warning::GitHub is limiting the account's API calls \(You have exceeded a secondary rate limit\), so .* not checked from o\/[ab] on/);
    assert.doesNotMatch(out.join("\n"), /cannot|no write access/);
  }
});
