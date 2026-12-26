import assert from "node:assert/strict";
import { test } from "node:test";
import { InfraError, exitInfra, isTransient } from "./infra.mjs";

test("a good answer that quotes a failure is not one", () => {
  assert.equal(isTransient(200, { data: { r0: { pullRequests: { nodes: [{ body: "Retry after a secondary rate limit" }] } } } }), false);
  assert.equal(isTransient(200, [{ title: "The clock fails on 502 Bad Gateway" }]), false);
  assert.equal(isTransient(200, { data: null, errors: [{ message: "Something went wrong while executing your query" }] }), true);
  assert.equal(isTransient(403, { message: "You have exceeded a secondary rate limit" }), true);
});

test("isTransient recognises GitHub's transient failures only", () => {
  assert.ok(isTransient(504, {}));
  assert.ok(isTransient(200, { errors: [{ message: "Something went wrong while executing your query" }] }));
  assert.ok(isTransient(403, { message: "You have exceeded a secondary rate limit" }));
  assert.ok(!isTransient(200, { errors: [{ message: "Field 'x' doesn't exist" }] }));
  assert.ok(!isTransient(422, { message: "Validation failed: 502 Bad Gateway is not a title" }));
  assert.ok(!isTransient(404, { message: "Not Found" }));
});

test("exitInfra warns with the request id and exits green", () => {
  const lines = [];
  let code;
  exitInfra(new InfraError("boom", "E840:1:2"), { log: (l) => lines.push(l), exit: (c) => (code = c) });
  assert.equal(lines[0], "::warning title=infra::boom (GitHub request id E840:1:2); the next tick tries again");
  assert.equal(code, 0);
});
