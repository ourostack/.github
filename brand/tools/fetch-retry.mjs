// A CDN edge (Cloudflare in front of GitHub Pages) sometimes answers one request of a large crawl with a transient 5xx,
// including a bare 500, and recovers within seconds. Retry those, and network errors, a few times with a growing wait.
export const RETRY_STATUSES = [429, 500, 502, 503, 504];

export async function fetchWithRetry(url, init = {}, { attempts = 4, wait = (n) => 1000 * n, sleep = (ms) => new Promise((r) => setTimeout(r, ms)) } = {}) {
  for (let attempt = 1; ; attempt++) {
    try {
      const res = await fetch(url, init);
      const body = Buffer.from(await res.arrayBuffer());
      // The same edge sometimes answers 200 with no bytes, or fewer than its content-length (ui.ouroboros.bot, 2026-12-13: a different
      // set of brand images each run). A 200 says the asset exists, so an empty or short body is a dropped transfer, not its bytes.
      const declared = res.headers.get("content-length");
      const truncated = res.status === 200 && (declared === null ? body.length === 0 : body.length < Number(declared));
      if ((RETRY_STATUSES.includes(res.status) || truncated) && attempt < attempts) {
        await sleep(wait(attempt));
        continue;
      }
      return { status: res.status, url: res.url, type: res.headers.get("content-type") ?? "", body };
    } catch (err) {
      if (attempt >= attempts) return { status: 0, url, type: "", body: Buffer.alloc(0), error: String(err.cause?.code ?? err.message) };
      await sleep(wait(attempt) / 2);
    }
  }
}

// A JSON POST (GitHub GraphQL reads) with the same retries: a socket closed mid-request ("other side closed") is a network error,
// not an answer. Resolves { status, json }, with json {} when the body isn't JSON.
export async function postJson(url, payload, headers = {}, opts) {
  const res = await fetchWithRetry(url, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(payload) }, opts);
  let json = {};
  try { json = JSON.parse(res.body.toString("utf8")); } catch {}
  return { status: res.status, json, error: res.error };
}

// The bytes a URL settles on, given the bytes it should have. A site that redeploys every few minutes (ui.ouroboros.bot ships each
// Ouro UI release) can answer mid-deploy with an empty or old file for about a minute; so a mismatch is read again, past any cache,
// `tries` more times `waitMs` apart before it counts. A match returns at once. Resolves the last answer.
export async function settledFetch(url, matches, { tries = 3, waitMs = 20000, fetcher = fetchWithRetry, sleep = (ms) => new Promise((r) => setTimeout(r, ms)) } = {}) {
  let res = await fetcher(url, { headers: { "user-agent": "ourostack-brand-audit" }, redirect: "follow" });
  for (let n = 1; n <= tries && !(res.status === 200 && matches(res.body)); n++) {
    await sleep(waitMs);
    const fresh = `${url}${url.includes("?") ? "&" : "?"}brand-audit-recheck=${Date.now()}-${n}`;
    res = await fetcher(fresh, { headers: { "user-agent": "ourostack-brand-audit", "cache-control": "no-cache" }, redirect: "follow" });
  }
  return res;
}
