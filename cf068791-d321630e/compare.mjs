// Asks Desk's drains, `desk work` and the PR clock who has each real claim, as main and as the pair, from the same saved GitHub answers at the same time. Only reads.
import { readFileSync, writeFileSync, existsSync } from "node:fs"
import { createHash } from "node:crypto"
import { execFileSync } from "node:child_process"
const here = import.meta.dirname, only = process.argv.slice(2)
const rows = readFileSync(here + "/../all.txt", "utf8").split("\n").map((l) => l.split("\t")).filter((r) => /#\d+$/.test(r[0]) && ((r[2] === "claimed" && r[3] === "claimed") || r[2] !== r[3]) && (!only.length || only.includes(r[0])))
const token = execFileSync("gh", ["auth", "token"], { encoding: "utf8" }).trim()
const nowFile = here + "/now.txt"; if (!existsSync(nowFile)) writeFileSync(nowFile, String(Date.now()))
const now = Number(readFileSync(nowFile, "utf8")), iso = new Date(now).toISOString()
let asked = 0
const { ledgeredFetch } = await import(here + "/pair/plugins/desk/mcp/src/runtime/spend-ledger.js"), counted = ledgeredFetch(fetch, { env: process.env, login: () => "arimendelow", label: "claims-compare" })
const cached = async (url, init = {}) => {
  const body = init.body ? String(init.body) : "", method = init.method ?? "GET"
  if (method !== "GET" && !(method === "POST" && String(url).endsWith("/graphql") && !/"query":\s*"\s*mutation/.test(body))) throw new Error("only reads: " + method + " " + url)
  const f = `${here}/cache/${createHash("sha1").update(method + url + body).digest("hex")}.json`
  let a = existsSync(f) ? JSON.parse(readFileSync(f, "utf8")) : null
  if (!a) { asked++; const r = await counted(url, init); a = { status: r.status, headers: [...r.headers].filter(([k]) => !/encoding|length/.test(k)), text: await r.text() }; if (r.status < 500 && r.status !== 403 && r.status !== 429) writeFileSync(f, JSON.stringify(a)) }
  const res = new Response([204, 304].includes(a.status) ? null : a.text, { status: a.status, headers: a.headers }); Object.defineProperty(res, "url", { value: String(url) }); return res
}
const H = { authorization: "Bearer " + token, accept: "application/vnd.github+json", "user-agent": "claims-compare" }
const rest = async (p) => { const r = await cached("https://api.github.com" + p, { headers: H }); if (!r.ok) throw Object.assign(new Error(`GET ${p}: ${r.status} ${r.statusText || "Not Found"}`), { status: r.status }); return r.json() }
const run = async (query) => { const r = await (await cached("https://api.github.com/graphql", { method: "POST", headers: H, body: JSON.stringify({ query }) })).json(); if (!r.data) throw new Error(JSON.stringify(r.errors ?? r).slice(0, 150)); return r.data }
const all = async (p) => { const out = []; for (let i = 1; ; i++) { const g = await rest(`${p}&per_page=100&page=${i}`); out.push(...g); if (g.length < 100) return out } }
const by = Map.groupBy(rows, (r) => r[0].split("#")[0]), out = {}
for (const r of rows) out[r[0]] = { tool: `${r[2]}>${r[3]}` }
const why = (e) => "?" + String(e?.message ?? e).slice(0, 110)
for (const [repo, list] of by) {
  const full = "ourostack/" + repo, numbers = list.map((r) => Number(r[0].split("#")[1])), name = (await rest("/repos/" + full)).default_branch
  const prs = (await all(`/repos/${full}/pulls?state=open`)).map((p) => ({ number: p.number, body: p.body, headRefName: p.head.ref, repository: { nameWithOwner: full }, headRepository: { nameWithOwner: p.head.repo?.full_name } }))
  const issues = new Map(); for (const n of numbers) issues.set(n, await rest(`/repos/${full}/issues/${n}`))
  for (const v of ["main", "pair"]) {
    const D = await import(`${here}/${v}/plugins/desk/mcp/src/runtime/drains.js`), I = await import(`${here}/${v}/plugins/desk/mcp/src/runtime/issue-claims.js`), W = await import(`${here}/${v}/plugins/desk/mcp/src/runtime/issue-waits.js`), K = await import(`${here}/${v}/red-owner.mjs`), R = await import(`${here}/${v}/plugins/desk/mcp/src/runtime/work-ready.js`)
    const set = (n, reader, said) => { (out[`${repo}#${n}`][reader] ??= {})[v] = said }
    // desk work
    try { const got = await R.xRead(numbers.map((n) => `${full}#${n}`), "refs/ouro-claims/", process.env, { card: true }); for (const n of numbers) { const g = got.find(([ref]) => ref === `${full}#${n}`); if (!g) { set(n, "work", "?not answered"); continue } const c = R.xLatest(g[1], g[2]); set(n, "work", c?.message.includes("ouro-claim:") && R.xLapses(c) > now ? "held" : "free") } } catch (e) { for (const n of numbers) set(n, "work", why(e)) }
    // the drains
    try {
      const api = await D.connectGithub("arimendelow", { fetchImpl: cached }), drain = { repo: full, account: api.login, claimAs: "claims-compare", session: "none" }, seen = {}, deferred = []
      const listing = await api.claimRefs(full), kept = new Map(); for (let i = 0; i < numbers.length; i += 20) for (const [n, k] of await api.keptClaims(full, numbers.slice(i, i + 20))) kept.set(n, k)
      for (const n of numbers) { const issue = issues.get(n); if (issue.pull_request) { set(n, "drain", "-pr"); continue } if (issue.state !== "open") { set(n, "drain", "-closed"); continue }
        try { const comments = issue.comments ? await api.comments(full, n, "1970-01-01T00:00:00Z") : [], git = kept.get(n); if (!git) throw new Error("claims in git not read")
          const judged = listing.refs[n] ? I.claimsToJudge(listing, n, undefined, git) : { replies: [], marker: {} }; if (!judged) throw new Error("claims in git moved while reading"); const replies = [...comments, ...judged.replies], waits = W.issueWaits(issue, replies, api.login, undefined, I.trustedIssueNotes(drain, replies)), c = I.readClaim(drain, issue, replies, waits)
          if (c.peer) { c.peer.revision = D.xRevision(issue, comments); seen[n] = { ...judged.marker, ...c, updatedAt: issue.updated_at, lookAgain: waits } } else set(n, "drain", c.released ? "free" : c.claimed ? "held-always" : "free") } catch (e) { set(n, "drain", why(e)) } }
      const state = { seen, claimRefs: listing }, free = await D.xPeers(api, drain, state, {}, [], deferred, now, () => true, [])
      for (const n of Object.keys(seen)) { const d = deferred.find((x) => x.number === Number(n)); set(n, "drain", free.has(Number(n)) ? "free" : d ? why(d) : "held") }
    } catch (e) { for (const n of numbers) out[`${repo}#${n}`].drain?.[v] ?? set(n, "drain", why(e)) }
    // the PR clock
    for (const n of numbers) { const issue = issues.get(n); if (issue.pull_request) { set(n, "clock", "-pr"); continue } const logs = [], main = { name, repository: { nameWithOwner: full } }
      await K.findOwners([main], prs, iso, async (q) => q.includes("recent:") ? { repository: { recent: { nodes: [] }, labelled: { nodes: [{ number: n, title: issue.title, labels: { nodes: [{ name: "fixes-main" }] } }] } } } : run(q), rest, (m) => logs.push(m)).catch((e) => { main.who = why(e) })
      const w = typeof main.who === "string" ? main.who : JSON.stringify(main.who); (out[`${repo}#${n}`].clockSaid ??= {})[v] = w?.slice(0, 200); set(n, "clock", !w || w.startsWith("?") || /could not read/.test(w) ? "?" + (logs[0] ?? w ?? "none").slice(0, 110) : /Nobody has it/.test(w) ? "free" : "held") }
  }
  console.error(repo, numbers.length, "asked", asked)
}
writeFileSync(here + (only.length ? "/try.json" : "/result.json"), JSON.stringify({ at: iso, out }, null, 1))
console.log("time", iso, "issues", rows.length, "GitHub reads", asked)
for (const k of ["work", "drain", "clock"]) { const c = {}; for (const o of Object.values(out)) { const s = ["main", "pair"].map((v) => (o[k]?.[v] ?? "none").replace(/^\?.*/, "unread")).join(" -> "); c[s] = (c[s] ?? 0) + 1 } console.log(k, JSON.stringify(c)) }
for (const [id, o] of Object.entries(out)) for (const k of ["work", "drain", "clock"]) if (o[k]?.main !== o[k]?.pair || /^\?/.test(o[k]?.pair ?? "?") || only.length) console.log(id, k, JSON.stringify(o[k]), k === "clock" ? JSON.stringify(o.clockSaid) : "")
