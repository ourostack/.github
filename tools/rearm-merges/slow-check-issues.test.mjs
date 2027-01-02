import assert from "node:assert/strict";
import test from "node:test";
import { titleFor } from "../red-main/slow-checks.mjs";
import { isUrgent } from "./rearm-merges.mjs";

test("a fix for an issue the slow-check finder labelled `priority` isn't urgent, and one for what a person is hitting is", () => {
  const closes = (title) => ({ closingIssuesReferences: { nodes: [{ title, labels: { nodes: [{ name: "priority" }] } }] } });
  assert.equal(isUrgent(closes(titleFor(".github/workflows/ci.yml"))), false);
  assert.equal(isUrgent(closes("A chat goes quiet")), true);
});
