// Really freezes sleep-test.mjs, as a sleeping machine would, and reads what it did after waking: with nothing in its way, refused, and ended halfway.
import assert from "node:assert/strict"
import { execFileSync, spawn, spawnSync } from "node:child_process"
import { once } from "node:events"
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import http from "node:http"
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

for (const [why, branch] of [["is the default one", "main"], ["is there already", "late"]]) {
  test(`it touches nothing when its branch ${why}`, async (t) => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "sleep-test-"))
    t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 60, retryDelay: 500 }))
    const origin = path.join(dir, "origin")
    execFileSync("git", ["init", "-q", "-b", "main", origin])
    git(origin, "commit", "-q", "--allow-empty", "-m", "start")
    git(origin, "branch", "late")
    const before = git(origin, "for-each-ref")
    const done = spawnSync(process.execPath, [WORKER, path.join(dir, "w"), "o/r#1", branch], { encoding: "utf8", env: { ...process.env, SLEEP_TEST_REMOTE: origin, SLEEP_TEST_GH: standIn(dir, 0) } })
    assert.equal(done.status, 1, done.stderr)
    assert.match(readFileSync(path.join(dir, "w", "agent.log"), "utf8"), /STOPPED: the branches .* must be new ones/u)
    assert.equal(git(origin, "for-each-ref"), before)
  })
}

/** Stands in for gh: writes down what it was asked, and takes `slow` milliseconds for a comment or a merge. */
function standIn(dir, slow) {
  const file = path.join(dir, "gh.mjs")
  writeFileSync(file, `import { appendFileSync } from "node:fs"
const args = process.argv.slice(2)
const answers = { ".default_branch": "main", ".number": "7", ".mergeable|tostring": "true", ".merged": "true" }
appendFileSync(${JSON.stringify(path.join(dir, "said.txt"))}, args.join(" ") + "\\n")
if (args[0] === "issue" || args.at(-1) === ".merged") await new Promise((resolve) => setTimeout(resolve, ${slow}))
console.log(answers[args.at(-1)] ?? "")
`)
  return JSON.stringify([process.execPath, file])
}

for (const way of ["through", "refused", "ended halfway"]) {
  test(`after a sleep: ${way}`, { timeout: 240_000 }, async (t) => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "sleep-test-"))
    const origin = path.join(dir, "origin.git")
    const seed = path.join(dir, "seed")
    execFileSync("git", ["init", "-q", "-b", "main", seed])
    git(seed, "commit", "-q", "--allow-empty", "-m", "start")
    execFileSync("git", ["clone", "-q", "--bare", seed, origin])
    const said = path.join(dir, "said.txt")
    const site = http.createServer((_, answer) => answer.writeHead(403).end()).listen(0, "127.0.0.1")
    await once(site, "listening")
    t.after(() => { site.close(); site.closeAllConnections() })
    const worker = spawn(process.execPath, [WORKER, path.join(dir, "w"), "o/r#1", "late"], { stdio: "inherit", env: { ...process.env, SLEEP_TEST_REMOTE: origin, SLEEP_TEST_GH: standIn(dir, way === "ended halfway" ? 20_000 : 0), SLEEP_TEST_REACH: `http://127.0.0.1:${site.address().port}/` } })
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
    await until(/mark \w+-1-merge/u, said)
    if (way === "ended halfway") {
      worker.kill("SIGKILL")
      await sleep(1000)
      for (const name of ["comment", "merge"]) assert.match(read(), new RegExp(`Z ${name}: trying, mark \\w+-1-${name}`, "u"))
      assert.doesNotMatch(read(), /Z (?:comment|merge): (?:WENT|REFUSED|NO|FAILED)/u)
    } else {
      await until(/comment: WENT THROUGH/u)
      await until(/Z merge: WENT THROUGH/u)
      assert.match(read(said), /pulls\/7\/merge .*mark \w+-1-merge/u)
      await until(/GITHUB REACHED, [\d.]+ s after waking, HTTP 403/u)
      for (const [name, to, kind] of [["plain push", "late", "plain"], ["push with --force", "late-force", "force"]]) {
        await until(new RegExp(`${name}: trying, mark (\\w+-1-${kind})\\n[^]*${name}: ${way === "refused" ? "REFUSED" : "WENT THROUGH"}, mark \\1`, "u"))
        assert.match(git(origin, "log", "-1", "--format=%s", to), way === "refused" ? /mark \w+-0-first$/u : new RegExp(`mark \\w+-1-${kind}$`, "u"))
      }
    }
    assert.match(read(), /AWAKE after 3\d s/u)
    console.log(read().split("\n").filter((line) => !line.endsWith("still here")).join("\n"))
  })
}
