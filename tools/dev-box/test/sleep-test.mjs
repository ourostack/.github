// A made-up worker that shows what a worker can still do after its machine slept. Start it with Desk's `work run`, on an issue made for the test:
//   node <desk>/plugins/desk/mcp/src/runtime/run.mjs work run <owner/repo#n> --config <config.json> -- node sleep-test.mjs <folder> <owner/repo#n> <branch>
// It pushes <branch> and <branch>-force once, then writes the time to <folder>/agent.log every second. When its clock jumps by more than 30 seconds,
// the machine slept: it tries a comment on the issue, a plain push and a push with --force, all at once and by itself. It goes on until somebody ends it.
// "trying" is on the disk before a try starts, and how it ended comes after:
//   no "trying"           it was never tried
//   only "trying"         the worker was ended halfway, or the log was read too early. A try takes two minutes at most
//   WENT THROUGH          GitHub took it
//   REFUSED               Desk held the push back, or Git or GitHub turned it down. The words say which, and only "another worker has" means a takeover
//   NO ANSWER             no network, or GitHub couldn't be read. That proves nothing, so it tries again
//   FAILED                anything else, such as a missing sign-in. That proves nothing either
// GitHub has the last word: every try has a mark, which is in the comment or in the message of the pushed commit.
// Use branch names that don't exist yet. When a first push doesn't go through, it stops, because nothing after that would mean anything.
// SLEEP_TEST_REMOTE (a repository) and SLEEP_TEST_COMMENT (a command as JSON, which gets the comment's text last) are for its own test.
import { execFileSync, spawn } from "node:child_process"
import { fsyncSync, mkdirSync, openSync, writeSync } from "node:fs"
import path from "node:path"

const [dir, issue, branch] = process.argv.slice(2)
const [repo, number] = (issue ?? "").split("#")
if (!branch || !number) throw new Error("usage: node sleep-test.mjs <folder> <owner/repo#n> <branch>")
const url = process.env.SLEEP_TEST_REMOTE ?? `https://github.com/${repo}.git`
const comment = JSON.parse(process.env.SLEEP_TEST_COMMENT ?? "null") ?? ["gh", "issue", "comment", number, "-R", repo, "--body"]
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
  const child = spawn(program, args, { stdio: ["ignore", "pipe", "pipe"], windowsHide: true, timeout: 120_000, env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GCM_INTERACTIVE: "never" } })
  let said = ""
  for (const stream of [child.stdout, child.stderr]) stream.on("data", (text) => { said += text })
  child.on("error", (error) => resolve([-1, error.message]))
  child.on("close", (code, signal) => resolve([code ?? signal, said.replace(/\s+/gu, " ").trim().slice(0, 400)]))
})
const push = (what, to, ...extra) => ["git", "-C", clone, "push", "--no-progress", ...extra, url, `${what}:refs/heads/${to}`]

const UNREAD = /can't be seen whether|couldn't be read|could not resolve|couldn't resolve|no such host|dial tcp|error connecting|connect|connection|network|unreachable|time(?:d )?-?out|TLS|SSL|unexpected EOF|HTTP 5\d\d|error: 5\d\d/iu

/** Tries until there's an answer, and says whether it went through. */
async function attempt(name, mark, commandFor) {
  for (let n = 1; n <= 120; n++) {
    const own = n === 1 ? mark : `${mark}.${n}`
    log(`${name}: trying, mark ${own}`)
    const [code, said] = await run(commandFor(own))
    const end = (how) => log(`${name}: ${how}, mark ${own}${code === 0 ? "" : `, exit ${code}. ${said}`}`)
    if (code === 0) return end("WENT THROUGH") ?? true
    if (!/can't be seen whether/u.test(said) && /held this push back|\[(?:remote )?rejected\]/u.test(said)) return end("REFUSED") ?? false
    // A push sends the same commit again, which keeps its first mark.
    if (code !== "SIGTERM" && !UNREAD.test(said)) return end("FAILED") ?? false
    end("NO ANSWER")
    await sleep(5000)
  }
  return false
}

const first = commit(`${id}-0-first`, base)
for (const to of [branch, `${branch}-force`]) {
  if (await attempt(`first push to ${to}`, `${id}-0-first`, () => push(first, to))) continue
  log("STOPPED: the first push didn't go through, so this run shows nothing")
  process.exit(1)
}
// Made before the sleep, so that nothing takes time after it.
const late = {}
const prepare = (kind, wake, parent) => { late[kind] = { mark: `${id}-${wake}-${kind}`, tip: commit(`${id}-${wake}-${kind}`, parent) } }
prepare("plain", 1, first)
prepare("force", 1, first)
const going = new Set()
let wake = 0
/** One try of each kind at a time: after another sleep, one that still has no answer just goes on. */
async function once(name, mark, commandFor) {
  if (going.has(name)) return log(`${name}: the try from before this sleep is still going`)
  going.add(name)
  await attempt(name, mark, commandFor)
  going.delete(name)
}
function pushOnce(name, kind, to, ...extra) {
  if (going.has(name)) return once(name)
  const { mark, tip } = late[kind]
  once(name, mark, () => push(tip, to, ...extra))
  prepare(kind, wake + 1, tip)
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
    once("comment", `${id}-${wake}-comment`, (mark) => [...comment, `A made-up worker wrote this after its machine slept, as part of a test. Mark ${mark}`])
    pushOnce("plain push", "plain", branch)
    pushOnce("push with --force", "force", `${branch}-force`, "--force")
  }
  log("still here")
}
