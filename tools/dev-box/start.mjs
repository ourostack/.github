#!/usr/bin/env node
// Lets this Dev Box take ready issues by itself. It writes the config for Desk's `work serve`, runs that, and updates Desk and this
// repository every ten minutes. `work serve` ends when one of them changed, and this ends with it: whatever keeps it running starts the new one.
//   node tools/dev-box/start.mjs           run it
//   node tools/dev-box/start.mjs --ready   show what this box could take now, and start nothing
import { spawn, spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"

const here = path.dirname(fileURLToPath(import.meta.url))
const DESK = "https://github.com/ourostack/desk.git"
const HOLDS = ["blocked", "on-hold", "drain: blocked", "drain: needs ari", "needs-human", "needs-mac", "pr-clock", "submission-status"]
// An issue is text that an agent acts on, and a Dev Box holds sign-ins. So a stranger's issue starts nobody here.
const AUTHORS = ["arimendelow", "app/github-actions", "app/ouro-merge-keeper"]
const LABEL_ONLY = ["friends"] // the pickup by label is being tested there

/** The GitHub search for what a box may take. Without repositories it is empty, and then nothing is. */
export function issuesFor(repositories) {
  const repos = repositories.filter((name) => !LABEL_ONLY.includes(name)).map((name) => `repo:ourostack/${name}`)
  return repos.length === 0 ? "" : [...repos, ...AUTHORS.map((name) => `author:${name}`), ...HOLDS.map((name) => `-label:"${name}"`)].join(" ")
}

/** How to start Copilot without a shell, given every `copilot` on the PATH: npm's copilot.cmd needs a shell, and a shell would break the brief. */
export function copilot(found, exists = existsSync) {
  for (const file of found) {
    if (/\.exe$/iu.test(file)) return [file]
    const loader = path.win32.join(path.win32.dirname(file), "node_modules", "@github", "copilot", "npm-loader.js")
    if (/\.cmd$/iu.test(file) && exists(loader)) return [process.execPath, loader]
  }
  throw new Error('Copilot CLI isn\'t on the PATH as copilot.exe or as npm\'s copilot.cmd. Install it, or set "agent" in box.json.')
}

/** `own` is the box's own box.json. Its `repositories` only narrows the shared list, so who wrote an issue still counts, and emptying the shared list still stops this box. */
export function configFor({ repositories, hostname, agent, version, own: { repositories: only, ...own } = {} }) {
  return {
    // Claims are public, so this box's real name stays out of them.
    host: `dev-box-${createHash("sha256").update(hostname).digest("hex").slice(0, 6)}`,
    issues: issuesFor(only === undefined ? repositories : repositories.filter((name) => Array.isArray(only) && only.includes(name))), // anything but a list takes nothing
    room: [process.execPath, path.join(here, "room.mjs")],
    agent: [...agent, "--yolo", "--no-ask-user", "-p", "{brief}"],
    claim: ["gh", "ouro-pr", "claim", "{issue}", "--as", "{worker}"],
    takeOver: ["gh", "ouro-pr", "claim", "{issue}", "--as", "{worker}", "--take-over", "{why}", "--from", "{holder}"], // from a worker of this same box that has ended
    holder: ["gh", "ouro-pr", "status", "{issue}"], // a worker that wakes up after another took its issue can't push any more
    brief: path.join(here, "worker-notes.md"),
    githubSeconds: 300, // every machine of ours shares one GitHub allowance
    version,
    ...own,
  }
}

/** On Windows something can hold a new folder for a moment, and then it can't be renamed yet. */
export function rename(from, to, move = renameSync) {
  for (let n = 1; ; n++) {
    try { return move(from, to) } catch (error) {
      if (n === 60 || !["EPERM", "EACCES", "EBUSY"].includes(error.code)) throw error
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 500)
    }
  }
}

function main() {
  const home = process.env.DEV_BOX_WORK_HOME ?? path.join(process.env.LOCALAPPDATA ?? path.join(os.homedir(), ".local", "state"), "dev-box-work")
  const desk = path.join(home, "desk")
  const file = path.join(home, "config.json")
  mkdirSync(home, { recursive: true })
  const log = (line) => {
    process.stdout.write(line)
    appendFileSync(path.join(home, "serve.log"), line)
  }
  const git = (...args) => {
    const done = spawnSync("git", args, { encoding: "utf8", env: { ...process.env, GIT_TERMINAL_PROMPT: "0" }, timeout: 600_000, windowsHide: true })
    if (done.status !== 0) log(`git ${args.join(" ")}: ${done.error?.message ?? done.stderr.trim()}\n`)
    return done.status === 0
  }
  const update = () => {
    git("-C", here, "pull", "-q", "--ff-only")
    if (existsSync(desk)) git("-C", desk, "pull", "-q", "--ff-only")
    else {
      // Renamed once it's whole, so a clone that was cut off is made again.
      const fresh = `${desk}.new`
      rmSync(fresh, { recursive: true, force: true })
      if (git("clone", "-q", "--depth", "1", "--branch", process.env.DEV_BOX_DESK_BRANCH ?? "release", DESK, fresh)) rename(fresh, desk)
    }
    const ownFile = path.join(home, "box.json")
    const own = existsSync(ownFile) ? JSON.parse(readFileSync(ownFile, "utf8")) : {}
    const agent = own.agent ? [] : copilot(spawnSync("where.exe", ["copilot"], { encoding: "utf8", windowsHide: true }).stdout?.split(/\r?\n/u).filter(Boolean) ?? [])
    const { repositories } = JSON.parse(readFileSync(path.join(here, "repositories.json"), "utf8"))
    const version = createHash("sha256").update(readFileSync(path.join(here, "start.mjs"))).digest("hex")
    const text = `${JSON.stringify(configFor({ repositories, hostname: os.hostname(), agent, version, own }), null, 2)}\n`
    if (!existsSync(file) || readFileSync(file, "utf8") !== text) {
      const unknown = own.repositories === undefined ? [] : [own.repositories].flat().filter((name) => !Array.isArray(own.repositories) || !repositories.includes(name) || LABEL_ONLY.includes(name))
      if (unknown.length > 0) log(`box.json: nothing is taken for ${JSON.stringify(unknown)}. Write "repositories" as a list of names as they stand in repositories.json.\n`)
      writeFileSync(file, text)
    }
  }
  try {
    update()
  } catch (error) {
    log(`${new Date().toISOString()} couldn't start: ${error.message}\n`)
    process.exitCode = 1
    return
  }
  const script = path.join(desk, "plugins", "desk", "mcp", "src", "runtime", "run.mjs")
  const ready = process.argv.includes("--ready")
  const child = spawn(process.execPath, [script, "work", ready ? "ready" : "serve", "--config", file], { stdio: ready ? "inherit" : ["ignore", "pipe", "pipe"], windowsHide: true })
  if (!ready) for (const stream of [child.stdout, child.stderr]) stream.on("data", log)
  const updates = setInterval(() => {
    // A file caught half written, or a moment without network, is over by the next time.
    try { update() } catch (error) { log(`couldn't update: ${error.message}\n`) }
  }, 600_000)
  child.on("close", (code) => {
    clearInterval(updates)
    process.exitCode = code ?? 1
  })
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main()
