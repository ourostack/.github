import assert from "node:assert/strict"
import test from "node:test"
import { configFor, copilot, issuesFor, rename } from "../start.mjs"
import { busyBetween, room } from "../room.mjs"

const GB = 2 ** 30

test("a box searches only the listed repositories, and only for issues by our own accounts", () => {
  const search = issuesFor(["desk", "friends", ".github"])
  assert.match(search, /^repo:ourostack\/desk repo:ourostack\/\.github author:arimendelow /u)
  assert.doesNotMatch(search, /friends/u)
  assert.match(search, /-label:"needs-mac"/u)
})

test("an empty list stops every box, instead of searching all of GitHub", () => {
  assert.equal(issuesFor([]), "")
  assert.equal(issuesFor(["friends"]), "")
})

test("the machine's own name isn't in its public claims, and box.json wins", () => {
  const config = configFor({ repositories: ["desk"], hostname: "SECRET-PC", agent: ["copilot.exe"], version: "1", own: { githubSeconds: 9 } })
  assert.doesNotMatch(JSON.stringify(config), /SECRET-PC/u)
  assert.match(config.host, /^dev-box-[0-9a-f]{6}$/u)
  assert.equal(config.githubSeconds, 9)
})

test("box.json can narrow a box to some of the listed repositories, and nothing else gets looser", () => {
  const issues = (only, repositories = ["desk", "ouroboros", "friends"]) => configFor({ repositories, hostname: "pc", agent: [], version: "1", own: { repositories: only } }).issues
  assert.equal(issues(["desk"]), issuesFor(["desk"]))
  assert.match(issues(["desk"]), / author:arimendelow .* -label:"needs-mac"/u)
  assert.equal(issues(["not-listed"]), "")
  for (const wrong of ["ouroboros-website", "desk", null, {}, 5, [], ["Desk"], ["ourostack/desk"]]) assert.equal(issues(wrong, ["desk", "ouroboros", "ouroboros-website"]), "", JSON.stringify(wrong))
  assert.equal(issues(["desk"], []), "", "an empty shared list stops a narrowed box too")
  assert.equal("repositories" in configFor({ repositories: ["desk"], hostname: "pc", agent: [], version: "1", own: { repositories: ["desk"] } }), false, "Desk's work doesn't know this key")
})

test("npm's copilot.cmd is started through node, and a copilot nobody can start is an error", () => {
  const folder = String.raw`C:\npm`
  assert.deepEqual(copilot([`${folder}\\copilot`, `${folder}\\copilot.cmd`], () => true), [process.execPath, String.raw`C:\npm\node_modules\@github\copilot\npm-loader.js`])
  assert.deepEqual(copilot([String.raw`C:\bin\copilot.exe`]), [String.raw`C:\bin\copilot.exe`])
  assert.throws(() => copilot([`${folder}\\copilot.cmd`], () => false), /box\.json/u)
})

test("there is room only with memory, processor and disk to spare", () => {
  const fine = { free: 20 * GB, total: 64 * GB, busy: 0.5, disk: 200 * GB }
  assert.equal(room(fine).fits, true)
  assert.match(room({ ...fine, free: 9 * GB }).said, /short of memory/u)
  assert.match(room({ ...fine, busy: 0.95 }).said, /short of processor/u)
  assert.match(room({ ...fine, disk: 10 * GB }).said, /short of disk/u)
})

test("busy is the part of the time that wasn't idle", () => {
  const cpu = (user, idle) => [{ times: { user, nice: 0, sys: 0, irq: 0, idle } }]
  assert.equal(busyBetween(cpu(10, 10), cpu(40, 20)), 0.75)
})

test("a folder that something holds for a moment is renamed all the same, and any other error isn't tried again", () => {
  const moves = (...codes) => { let n = 0; return [() => { const code = codes[n++]; if (code) throw Object.assign(new Error(code), { code }) }, () => n] }
  const [held, tries] = moves("EPERM", "EBUSY")
  rename("a", "b", held)
  assert.equal(tries(), 3)
  const [gone, times] = moves("ENOENT")
  assert.throws(() => rename("a", "b", gone), /ENOENT/u)
  assert.equal(times(), 1)
})
