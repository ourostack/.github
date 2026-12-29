import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

test("the trial is excluded from coverage while another new repository is reported, and archived repositories are skipped", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "brand-audit-coverage-"));
  const preload = path.join(dir, "fake-github.mjs");
  fs.writeFileSync(preload, `globalThis.fetch = async (url) => {
  if (String(url).startsWith("https://api.github.com/orgs/ourostack/repos?")) return Response.json([
    { name: "throwaway-merge-queue-setting-trial", archived: false, created_at: "2020-01-01T00:00:00Z" },
    { name: "brand-new-repository", archived: false, created_at: "2020-01-01T00:00:00Z" },
    { name: "archived-repository", archived: true, created_at: "2020-01-01T00:00:00Z" }
  ]);
  return Response.json([]);
};
`);
  const args = ["--import", preload, fileURLToPath(new URL("./audit.mjs", import.meta.url)), "--only", "unregistered:", "--format", "json"];
  try {
    const { err, stdout } = await new Promise((r) => execFile("node", args, { timeout: 15000, env: { ...process.env, GH_TOKEN: "unused", BRAND_REF: "" } }, (err, stdout) => r({ err, stdout })));
    assert.equal(err?.code, 1);
    assert.deepEqual(JSON.parse(stdout).items.map((item) => item.id).sort(), ["unregistered:about:brand-new-repository", "unregistered:brand-new-repository"]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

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

// Reading every page and picture of the live sites every 30 minutes sent them about 400,000 requests a day (2026-12-23).
test("without --origin a website is read at its home page, and its repository's art is compared by git hash", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "brand-audit-live-"));
  const log = path.join(dir, "reads.txt");
  const preload = path.join(dir, "fake-site.mjs");
  fs.writeFileSync(preload, `import fs from "node:fs";
const brand = ${JSON.stringify(fileURLToPath(new URL("..", import.meta.url)))};
globalThis.fetch = async (url) => {
  url = String(url);
  fs.appendFileSync(${JSON.stringify(log)}, url + "\\n");
  const at = new URL(url);
  if (at.host === "api.github.com" && at.pathname.includes("/git/trees/")) return Response.json({ truncated: false, tree: [{ type: "blob", path: "icons/ouro.svg", sha: "0".repeat(40) }, { type: "blob", path: "made-up.webp", sha: "0".repeat(40) }] });
  if (at.host === "ouroboros.bot" && at.pathname === "/") return Object.defineProperty(new Response('<link rel="icon" href="/brand/storybook/icons/ouro.svg"><img src="/brand/storybook/scenes/butler-1536.avif">'), "url", { value: url });
  if (at.host === "ouroboros.bot" && at.pathname.startsWith("/brand/storybook/")) return new Response(fs.readFileSync(brand + at.pathname.slice("/brand/storybook/".length)));
  return Response.json([]);
};
`);
  const args = ["--import", preload, fileURLToPath(new URL("./audit.mjs", import.meta.url)), "--only", "site:ouroboros.bot", "--format", "json"];
  const { stdout } = await new Promise((r) => execFile("node", args, { timeout: 15000, env: { ...process.env, BRAND_REF: "", GH_TOKEN: "unused" } }, (err, stdout) => r({ err, stdout })));
  const live = fs.readFileSync(log, "utf8").trim().split("\n").filter((u) => u.startsWith("https://ouroboros.bot"));
  fs.rmSync(dir, { recursive: true });
  const { problems } = JSON.parse(stdout).items.find((i) => i.id === "site:ouroboros.bot");
  assert.deepEqual(live, ["https://ouroboros.bot/", "https://ouroboros.bot/brand/storybook/icons/ouro.svg"]);
  assert.ok(problems.some((p) => /public\/brand\/storybook\/icons\/ouro\.svg is not brand\/icons\/ouro\.svg \(git blob/.test(p)), problems.join("\n"));
  assert.ok(problems.some((p) => /made-up\.webp, which is not a brand file/.test(p)));
});
