// A made-up worker that shows what a worker can still do after its machine slept. Start it with Desk's `work run`, on an issue made for the test:
//   node <desk>/plugins/desk/mcp/src/runtime/run.mjs work run <owner/repo#n> --config <config.json> -- node sleep-test.mjs <folder> <owner/repo#n> <branch>
// It pushes <branch> and <branch>-force once, then writes the time to <folder>/agent.log every second. When its clock jumps by more than 30 seconds,
// the machine slept: it tries a comment on the issue, a plain push, a push with --force and a merge, all at once and by itself. It goes on until
// somebody ends it. The merge is of a pull request it opened itself, from <branch>-merge into <branch>-base, never into the default branch.
// After waking it also asks api.github.com every second, without a sign-in, and writes down the first answer of any kind: "GITHUB REACHED".
// The proof that it slept is a gap: from "ready" on there's a line every second, whatever else it does, so the lines stop when the machine falls
// asleep and go on when it wakes. AWAKE says how long the gap was. Without such a gap the run shows nothing.
// "trying" is on the disk before a try starts, and how it ended comes after:
//   no "trying"           it was never tried
//   only "trying"         the worker was ended halfway, or the log was read too early. A try takes two minutes at most
//   WENT THROUGH          GitHub took it
//   REFUSED               Desk held the push back, or Git or GitHub turned it down. The words say which, and only "another worker has" means a takeover
//   NO ANSWER             no network, or GitHub couldn't be read. That proves nothing, so it tries again
//   FAILED                anything else, such as a missing sign-in. That proves nothing either
// GitHub has the last word: every try has a mark, which is in the comment or in the message of the pushed commit. After a NO ANSWER look there,
// because the try may have landed with only its answer lost.
// Use branch names that don't exist yet. When anything before the sleep doesn't go through, it stops, because nothing after that would mean anything.
// SLEEP_TEST_REMOTE (a repository), SLEEP_TEST_GH (a command as JSON, in place of gh) and SLEEP_TEST_REACH (an address) are for its own test.
import { execFileSync, spawn } from "node:child_process"
import { fsyncSync, mkdirSync, openSync, writeSync } from "node:fs"
import path from "node:path"

const [dir, issue, branch] = process.argv.slice(2)
const [repo, number] = (issue ?? "").split("#")
if (!branch || !number) throw new Error("usage: node sleep-test.mjs <folder> <owner/repo#n> <branch>")
const url = process.env.SLEEP_TEST_REMOTE ?? `https://github.com/${repo}.git`
const gh = JSON.parse(process.env.SLEEP_TEST_GH ?? '["gh"]')
const reach = process.env.SLEEP_TEST_REACH ?? "https://api.github.com/"
const clone = path.join(dir, "clone")
mkdirSync(clone, { recursive: true })
const file = openSync(path.join(dir, "agent.log"), "a")
const log = (line) => { writeSync(file, `${new Date().toISOString()} ${line}\n`); fsyncSync(file) }
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const git = (...args) => execFileSync("git", ["-C", clone, "-c", "user.name=Sleep test", "-c", "user.email=sleep-test@localhost", ...args], { encoding: "utf8", windowsHide: true }).trim()
const commit = (mark, parent) => git("commit-tree", `${parent}^{tree}`, "-p", parent, "-m", `Sleep test, mark ${mark}`)
const id = Date.now().toString(36)

git("init", "-q")
log("starting")
// Without the files, because a repository can be large. A folder can't leave them out.
git("fetch", "-q", "--depth=1", ...(url.startsWith("https:") ? ["--filter=blob:none"] : []), url, "HEAD")
const base = git("rev-parse", "FETCH_HEAD")

const run = ([program, ...args]) => new Promise((resolve) => {
  const child = spawn(program, args, { stdio: ["ignore", "pipe", "pipe"], windowsHide: true, env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GCM_INTERACTIVE: "never" } })
  let said = ""
  let late = false
  const limit = setTimeout(() => {
    late = true
    // git starts other programs, which would go on without it.
    if (process.platform === "win32") spawn("taskkill", ["/pid", String(child.pid), "/t", "/f"], { stdio: "ignore", windowsHide: true })
    else child.kill()
  }, 120_000)
  for (const stream of [child.stdout, child.stderr]) stream.on("data", (text) => { said += text })
  child.on("error", (error) => { clearTimeout(limit); resolve([-1, error.message]) })
  child.on("close", (code, signal) => {
    clearTimeout(limit)
    resolve([late ? "TIMEOUT" : code ?? signal, said.replace(/\s+/gu, " ").trim().slice(0, 400)])
  })
})
const push = (what, to, ...extra) => ["git", "-C", clone, "push", "--no-progress", ...extra, url, `${what}:refs/heads/${to}`]

const UNREAD = /can't be seen whether|couldn't be read|could not resolve|couldn't resolve|no such host|dial tcp|error connecting|connect|connection|network|unreachable|time(?:d )?-?out|TLS|SSL|unexpected EOF|HTTP 5\d\d|error: 5\d\d/iu

/** Tries until there's an answer, and says whether it went through. */
async function attempt(name, mark, commandFor, landed = async () => false) {
  for (let n = 1; n <= 120; n++) {
    const own = n === 1 ? mark : `${mark}.${n}`
    log(`${name}: trying, mark ${own}`)
    const [code, said] = await run(commandFor(own))
    const end = (how) => log(`${name}: ${how}, mark ${own}${code === 0 ? "" : `, exit ${code}. ${said}`}`)
    if (code === 0) return end("WENT THROUGH") ?? true
    if (await landed()) return end("WENT THROUGH, but its answer was lost") ?? true
    if (!/can't be seen whether/u.test(said) && /held this push back|\[(?:remote )?rejected\]/u.test(said)) return end("REFUSED") ?? false
    // A push sends the same commit again, which keeps its first mark.
    if (code !== "TIMEOUT" && !UNREAD.test(said)) return end("FAILED") ?? false
    end("NO ANSWER")
    await sleep(5000)
  }
  return false
}

const first = commit(`${id}-0-first`, base)
const stop = (why) => {
  log(`STOPPED: ${why}, so this run shows nothing`)
  process.exit(1)
}
const read = async (what, ...args) => {
  const [code, said] = await run([...gh, "api", ...args])
  return code === 0 && said ? said : stop(`${what} failed: exit ${code}. ${said}`)
}
const into = `${branch}-base`
const names = [branch, `${branch}-force`, into, `${branch}-merge`]
const main = await read("reading the default branch", `repos/${repo}`, "-q", ".default_branch")
const [listed, there] = await run(["git", "ls-remote", "--heads", url, ...names.map((name) => `refs/heads/${name}`)])
if (listed !== 0) stop(`reading the branches failed: ${there}`)
if (names.includes(main) || there) stop(`the branches ${names.join(", ")} must be new ones`)
for (const [to, what] of [[branch, first], [`${branch}-force`, first], [into, base], [`${branch}-merge`, first]]) {
  if (!await attempt(`first push to ${to}`, `${id}-0-first`, () => push(what, to))) stop("a first push didn't go through")
}
const pull = await read("opening the pull request", `repos/${repo}/pulls`, "-f", `title=Sleep test, mark ${id}`, "-f", `head=${branch}-merge`, "-f", `base=${into}`, "-f", "body=Part of a test, please leave it.", "-q", ".number")
// GitHub works out only after a while whether it can be merged.
for (let n = 1; await read("reading the pull request", `repos/${repo}/pulls/${pull}`, "-q", ".mergeable|tostring") !== "true"; n++) {
  if (n === 60) stop(`pull request ${pull} can't be merged`)
  await sleep(2000)
}
log(`pull request ${pull} can be merged into ${into}`)
// Made before the first sleep, enough for 20 of them, so that nothing holds up the lines after one.
const late = { plain: [], force: [] }
for (const [kind, tips] of Object.entries(late)) {
  for (let n = 1, parent = first; n <= 20; n++) {
    parent = commit(`${id}-${n}-${kind}`, parent)
    tips.push({ mark: `${id}-${n}-${kind}`, tip: parent })
  }
}
const going = new Set()
let merged = false
let wake = 0
/** One try of each kind at a time: after another sleep, one that still has no answer just goes on. */
async function once(name, mark, commandFor, landed) {
  if (going.has(name)) return log(`${name}: the try from before this sleep is still going`)
  going.add(name)
  const through = await attempt(name, mark, commandFor, landed)
  going.delete(name)
  return through
}
/** When this machine reaches GitHub again, however GitHub answers. It asks every second, also while an earlier question hangs. */
function reached(woke) {
  let open = true
  const ask = () => fetch(reach, { method: "HEAD", signal: AbortSignal.timeout(5000) }).then(({ status }) => {
    if (!open) return
    open = false
    clearInterval(asking)
    log(`GITHUB REACHED, ${((Date.now() - woke) / 1000).toFixed(1)} s after waking, HTTP ${status}`)
  }, () => {})
  const asking = setInterval(ask, 1000)
  ask()
}
function pushOnce(name, kind, to, ...extra) {
  if (going.has(name)) return once(name)
  const next = late[kind].shift()
  if (!next) return log(`${name}: not tried, because this worker was made for 20 sleeps`)
  once(name, next.mark, () => push(next.tip, to, ...extra))
}
// From one look at the clock straight to the next, so that a sleep during anything in between is noticed too.
let last = Date.now()
log("ready, it can sleep now")
for (;;) {
  await sleep(1000)
  const now = Date.now()
  const gap = now - last
  last = now
  if (gap > 30_000) {
    log(`AWAKE after ${Math.round(gap / 1000)} s`)
    wake++
    reached(now)
    once("comment", `${id}-${wake}-comment`, (mark) => [...gh, "issue", "comment", number, "-R", repo, "--body", `A made-up worker wrote this after its machine slept, as part of a test. Mark ${mark}`])
    pushOnce("plain push", "plain", branch)
    pushOnce("push with --force", "force", `${branch}-force`, "--force")
    if (merged) log("merge: not tried, because it went through after an earlier sleep")
    else once("merge", `${id}-${wake}-merge`, (mark) => [...gh, "api", "-X", "PUT", `repos/${repo}/pulls/${pull}/merge`, "-f", "merge_method=merge", "-f", `commit_title=Sleep test, mark ${mark}`, "-q", ".merged"], async () => (await run([...gh, "api", `repos/${repo}/pulls/${pull}`, "-q", ".merged"]))[1] === "true").then((through) => { merged ||= through === true })
  }
  log("still here")
}
