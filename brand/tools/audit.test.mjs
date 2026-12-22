import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import http from "node:http";
import test from "node:test";
import { fileURLToPath } from "node:url";

// The mid-deploy rechecks (settledFetch) take 60 s a file; waiting them out on a build timed out ouroboros-website's tests (#916 there).
test("an --origin audit calls a mismatched file stale at once, without the mid-deploy rechecks", async () => {
  const urls = [];
  const s = http.createServer((req, res) => { urls.push(req.url); res.end('<link rel="icon" href="/not-the-brand-icon.svg">'); });
  await new Promise((r) => s.listen(0, "127.0.0.1", r));
  const args = [fileURLToPath(new URL("./audit.mjs", import.meta.url)), "--only", "site:ouroboros.bot", "--origin", `http://127.0.0.1:${s.address().port}`, "--format", "json"];
  const { err, stdout } = await new Promise((r) => execFile("node", args, { timeout: 15000, env: { ...process.env, GH_TOKEN: "unused" } }, (err, stdout) => r({ err, stdout })));
  s.close();
  assert.equal(err?.code, 1);
  assert.match(stdout, /not-the-brand-icon\.svg is not brand\//);
  assert.equal(urls.filter((u) => u.startsWith("/not-the-brand-icon.svg")).length, 1);
});
