import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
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

test("a social preview that differs is stale at once: an uploaded image never redeploys, so it is read once", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "brand-audit-social-"));
  const log = path.join(dir, "image-reads.txt");
  const preload = path.join(dir, "fake-github.mjs");
  fs.writeFileSync(preload, `import fs from "node:fs";
globalThis.fetch = async (url) => {
  url = String(url);
  if (url === "https://api.github.com/graphql") return new Response(JSON.stringify({ data: { repository: { usesCustomOpenGraphImage: true, openGraphImageUrl: "https://repository-images.example/old.jpg" } } }), { status: 200 });
  if (url.startsWith("https://repository-images.example/")) { fs.appendFileSync(${JSON.stringify(log)}, url + "\\n"); return new Response("an older upload", { status: 200 }); }
  return new Response("", { status: 404 });
};
`);
  const args = ["--import", preload, fileURLToPath(new URL("./audit.mjs", import.meta.url)), "--only", "social:shepherd", "--format", "json"];
  const { err, stdout } = await new Promise((r) => execFile("node", args, { timeout: 15000, env: { ...process.env, GH_TOKEN: "unused" } }, (err, stdout) => r({ err, stdout })));
  const reads = fs.existsSync(log) ? fs.readFileSync(log, "utf8").trim().split("\n") : [];
  fs.rmSync(dir, { recursive: true });
  assert.notEqual(err?.killed, true, "the audit finished without the 60 s mid-deploy rechecks");
  const item = JSON.parse(stdout).items.find((i) => i.id === "social:shepherd");
  assert.equal(item.status, "needs-upload", JSON.stringify(item));
  assert.match(item.problems[0], /image is not brand\/social\/shepherd\.jpg/);
  assert.equal(reads.length, 1);
});
