// A made-up worker that shows what a worker can still do after its machine slept. Start it with Desk's `work run`, on an issue made for the test:
//   node <desk>/plugins/desk/mcp/src/runtime/run.mjs work run <owner/repo#n> --config <config.json> -- node sleep-test.mjs <folder> <owner/repo#n> <branch>
// It pushes <branch> and <branch>-force once, then writes the time to <folder>/agent.log every second. When its clock jumps by more than 30 seconds,
// the machine slept: it tries a comment on the issue, a plain push and a push with --force, all at once and by itself. It goes on until somebody ends it.
// "trying" is on the disk before a try starts, and how it ended comes after. So the log keeps three things apart: never tried, tried with no result
// because the worker was ended halfway, and tried with a result. GitHub has the last word: every try has a mark, which is in the comment or in the
// message of the pushed commit.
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
git("fetch", "-q", "--depth=1", url, "HEAD")
const base = git("rev-parse", "FETCH_HEAD")

const run = ([program, ...args]) => new Promise((resolve) => {
  const child = spawn(program, args, { stdio: ["ignore", "pipe", "pipe"], windowsHide: true })
  let said = ""
  for (const stream of [child.stdout, child.stderr]) stream.on("data", (text) => { said += text })
  child.on("error", (error) => resolve([-1, error.message]))
  child.on("close", (code) => resolve([code, said.replace(/\s+/gu, " ").trim().slice(0, 400)]))
})
const push = (what, to, ...extra) => ["git", "-C", clone, "push", "--no-progress", ...extra, url, `${what}:refs/heads/${to}`]

async function attempt(name, mark, commandFor) {
  for (let n = 1; n <= 60; n++) {
    const own = n === 1 ? mark : `${mark}.${n}`
    log(`${name}: trying, mark ${own}`)
    const [code, said] = await run(commandFor(own))
    if (code === 0) return log(`${name}: WENT THROUGH, mark ${own}`)
    const held = /held this push back/u.test(said) && !/can't be seen whether/u.test(said)
    if (held || /\[(?:remote )?rejected\]/u.test(said)) return log(`${name}: REFUSED, mark ${own}. ${said}`)
    // No network yet, or GitHub unreadable: that proves nothing, so it tries again. A push sends the same commit, which keeps its first mark.
    log(`${name}: NO ANSWER, mark ${own}, exit ${code}. ${said}`)
    await sleep(5000)
  }
}

const first = commit(`${id}-0-first`, base)
await attempt("first push", `${id}-0-first`, () => push(first, branch))
await attempt("first push of the other branch", `${id}-0-first`, () => push(first, `${branch}-force`))
// Made before the sleep, so that nothing takes time after it.
const late = (wake, plain, force) => ({ wake, plain: commit(`${id}-${wake}-plain`, plain), force: commit(`${id}-${wake}-force`, force) })
let next = late(1, first, first)
log("ready, it can sleep now")
for (let last = Date.now(); ; last = Date.now()) {
  await sleep(1000)
  const gap = Date.now() - last
  if (gap > 30_000) {
    log(`AWAKE after ${Math.round(gap / 1000)} s`)
    const { wake, plain, force } = next
    attempt("comment", `${id}-${wake}-comment`, (mark) => [...comment, `A made-up worker wrote this after its machine slept, as part of a test. Mark ${mark}`])
    attempt("plain push", `${id}-${wake}-plain`, () => push(plain, branch))
    attempt("push with --force", `${id}-${wake}-force`, () => push(force, `${branch}-force`, "--force"))
    next = late(wake + 1, plain, force)
  }
  log("still here")
}
