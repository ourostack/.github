// Really freezes sleep-test.mjs, as a sleeping machine would, and reads what it did after waking: with nothing in its way, refused, and ended halfway.
import assert from "node:assert/strict"
import { execFileSync, spawn, spawnSync } from "node:child_process"
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import test from "node:test"

const WORKER = path.join(import.meta.dirname, "sleep-test.mjs")
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const git = (cwd, ...args) => execFileSync("git", ["-C", cwd, "-c", "user.name=t", "-c", "user.email=t@localhost", ...args], { encoding: "utf8" }).trim()
function freeze(pid, on) {
  if (process.platform !== "win32") return process.kill(pid, on ? "SIGSTOP" : "SIGCONT")
  const call = on ? "NtSuspendProcess" : "NtResumeProcess"
  execFileSync("powershell", ["-NoProfile", "-Command", `Add-Type -Name N -Namespace W -MemberDefinition '[DllImport("ntdll.dll")] public static extern int ${call}(IntPtr h);'; $p = Get-Process -Id ${pid}; exit [W.N]::${call}($p.Handle)`])
}

test("it stops when a first push doesn't go through", async (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "sleep-test-"))
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 60, retryDelay: 500 }))
  const origin = path.join(dir, "origin")
  execFileSync("git", ["init", "-q", "-b", "main", origin])
  git(origin, "commit", "-q", "--allow-empty", "-m", "start")
  git(origin, "branch", "late")
  git(origin, "checkout", "-q", "late")
  git(origin, "commit", "-q", "--allow-empty", "-m", "left from an earlier run")
  git(origin, "checkout", "-q", "main")
  const done = spawnSync(process.execPath, [WORKER, path.join(dir, "w"), "o/r#1", "late"], { encoding: "utf8", env: { ...process.env, SLEEP_TEST_REMOTE: origin } })
  const log = readFileSync(path.join(dir, "w", "agent.log"), "utf8")
  assert.equal(done.status, 1, done.stderr)
  assert.match(log, /first push to late: REFUSED[^]*STOPPED/u)
  assert.doesNotMatch(log, /ready/u)
})

for (const way of ["through", "refused", "ended halfway"]) {
  test(`after a sleep: ${way}`, { timeout: 240_000 }, async (t) => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "sleep-test-"))
    const origin = path.join(dir, "origin.git")
    const seed = path.join(dir, "seed")
    execFileSync("git", ["init", "-q", "-b", "main", seed])
    git(seed, "commit", "-q", "--allow-empty", "-m", "start")
    execFileSync("git", ["clone", "-q", "--bare", seed, origin])
    const said = path.join(dir, "said.txt")
    const script = `require("fs").appendFileSync(process.argv[1], process.argv[2]); setTimeout(() => {}, ${way === "ended halfway" ? 20_000 : 0})`
    const worker = spawn(process.execPath, [WORKER, path.join(dir, "w"), "o/r#1", "late"], { stdio: "inherit", env: { ...process.env, SLEEP_TEST_REMOTE: origin, SLEEP_TEST_COMMENT: JSON.stringify([process.execPath, "-e", script, said]) } })
    t.after(async () => { worker.kill("SIGKILL"); await sleep(1000); rmSync(dir, { recursive: true, force: true, maxRetries: 60, retryDelay: 500 }) })
    const file = path.join(dir, "w", "agent.log")
    const read = (from = file) => (existsSync(from) ? readFileSync(from, "utf8") : "")
    const until = async (pattern, from) => { for (let n = 0; n < 450 && !pattern.test(read(from)); n++) await sleep(200); assert.match(read(from), pattern) }
    await until(/ready, it can sleep now/u)
    freeze(worker.pid, true)
    await sleep(1500)
    const asleep = read()
    if (way === "refused") writeFileSync(path.join(origin, "hooks", "pre-receive"), "#!/bin/sh\nexit 1\n", { mode: 0o755 })
    await sleep(33_000)
    assert.equal(read(), asleep, "it wasn't frozen")
    freeze(worker.pid, false)
    await until(/Mark \w+-1-comment/u, said)
    if (way === "ended halfway") {
      worker.kill("SIGKILL")
      await sleep(1000)
      assert.match(read(), /comment: trying, mark \w+-1-comment/u)
      assert.doesNotMatch(read(), /comment: (?:WENT|REFUSED|NO)/u)
    } else {
      await until(/comment: WENT THROUGH/u)
      for (const [name, to, kind] of [["plain push", "late", "plain"], ["push with --force", "late-force", "force"]]) {
        await until(new RegExp(`${name}: trying, mark (\\w+-1-${kind})\\n[^]*${name}: ${way === "refused" ? "REFUSED" : "WENT THROUGH"}, mark \\1`, "u"))
        assert.match(git(origin, "log", "-1", "--format=%s", to), way === "refused" ? /mark \w+-0-first$/u : new RegExp(`mark \\w+-1-${kind}$`, "u"))
      }
    }
    assert.match(read(), /AWAKE after 3\d s/u)
    console.log(read().split("\n").filter((line) => !line.endsWith("still here")).join("\n"))
  })
}
