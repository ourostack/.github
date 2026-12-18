import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { fetchWithRetry, postJson, settledFetch } from "./fetch-retry.mjs";

async function server(statuses) {
  let n = 0;
  const s = http.createServer((req, res) => { const code = statuses[Math.min(n++, statuses.length - 1)]; res.writeHead(code, { "content-type": "image/avif" }); res.end(code === 200 ? "ok" : ""); });
  await new Promise((r) => s.listen(0, "127.0.0.1", r));
  return { url: `http://127.0.0.1:${s.address().port}/x.avif`, calls: () => n, close: () => s.close() };
}
const fast = { sleep: async () => {} };

test("a CDN edge's transient 500 is retried until the asset answers", async () => {
  const s = await server([500, 500, 200]);
  const res = await fetchWithRetry(s.url, {}, fast);
  s.close();
  assert.equal(res.status, 200);
  assert.equal(s.calls(), 3);
});

test("a 500 that persists is reported after the last attempt", async () => {
  const s = await server([500]);
  const res = await fetchWithRetry(s.url, {}, fast);
  s.close();
  assert.equal(res.status, 500);
  assert.equal(s.calls(), 4);
});

test("a 404 is not retried", async () => {
  const s = await server([404]);
  const res = await fetchWithRetry(s.url, {}, fast);
  s.close();
  assert.equal(res.status, 404);
  assert.equal(s.calls(), 1);
});

test("a 200 with an empty body is a dropped transfer and is retried; a real empty file is not", async () => {
  let n = 0;
  const s = http.createServer((req, res) => {
    n++;
    if (req.url === "/empty.txt") { res.writeHead(200, { "content-length": "0" }); return res.end(); }
    if (n < 3) { res.writeHead(200, { "content-type": "image/webp" }); return res.end(); }
    res.writeHead(200, { "content-type": "image/webp" });
    res.end("RIFFbytes");
  });
  await new Promise((r) => s.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${s.address().port}`;
  try {
    const res = await fetchWithRetry(`${base}/x.webp`, {}, fast);
    assert.equal(res.body.toString(), "RIFFbytes");
    assert.equal(n, 3);
    n = 0;
    const empty = await fetchWithRetry(`${base}/empty.txt`, {}, fast);
    assert.equal(empty.body.length, 0);
    assert.equal(n, 1);
  } finally {
    s.close();
  }
});

test("a file read mid-deploy is read again past the cache until it settles; a match is read once", async () => {
  const urls = [];
  const answers = [Buffer.alloc(0), Buffer.from("old"), Buffer.from("new")];
  const fetcher = async (url) => { urls.push(url); return { status: 200, body: answers[Math.min(urls.length - 1, answers.length - 1)] }; };
  const res = await settledFetch("https://site/x.webp", (b) => b.toString() === "new", { fetcher, sleep: async () => {} });
  assert.equal(res.body.toString(), "new");
  assert.equal(urls.length, 3);
  assert.ok(urls.slice(1).every((u) => u.includes("brand-audit-recheck=")));
  urls.length = 0;
  answers[0] = Buffer.from("new");
  await settledFetch("https://site/x.webp", (b) => b.toString() === "new", { fetcher, sleep: async () => {} });
  assert.equal(urls.length, 1);
});

test("a file that never settles is reported with its last answer after the rechecks", async () => {
  let n = 0;
  const fetcher = async () => { n++; return { status: 200, body: Buffer.from("old") }; };
  const res = await settledFetch("https://site/x.webp", (b) => b.toString() === "new", { fetcher, sleep: async () => {}, tries: 3 });
  assert.equal(res.body.toString(), "old");
  assert.equal(n, 4);
});

test("a GraphQL POST whose socket closes mid-request is retried, not thrown", async () => {
  let n = 0;
  const bodies = [];
  const s = http.createServer((req, res) => {
    let data = "";
    req.on("data", (c) => (data += c)).on("end", () => {
      bodies.push(data);
      if (n++ === 0) return req.socket.destroy();
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ data: { ok: true } }));
    });
  });
  await new Promise((r) => s.listen(0, "127.0.0.1", r));
  const res = await postJson(`http://127.0.0.1:${s.address().port}/graphql`, { query: "{ok}" }, {}, fast);
  s.close();
  assert.equal(res.status, 200);
  assert.deepEqual(res.json, { data: { ok: true } });
  assert.equal(n, 2);
  assert.deepEqual(bodies, ['{"query":"{ok}"}', '{"query":"{ok}"}']);
});

test("a GraphQL POST that never connects reports the error instead of throwing", async () => {
  const s = http.createServer();
  await new Promise((r) => s.listen(0, "127.0.0.1", r));
  const url = `http://127.0.0.1:${s.address().port}/graphql`;
  await new Promise((r) => s.close(r));
  const res = await postJson(url, { query: "{ok}" }, {}, fast);
  assert.equal(res.status, 0);
  assert.ok(res.error);
  assert.deepEqual(res.json, {});
});
