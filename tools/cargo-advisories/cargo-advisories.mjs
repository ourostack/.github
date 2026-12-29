// Finds RustSec advisories on ouroboros's main and opens the pull request that fixes them, before anybody's checks do.
//
//   node cargo-advisories.mjs --repo owner/name --dir <checkout of its main> [--apply]
//
// It needs cargo-audit and cargo on the PATH. ../npm-advisories/npm-advisories.mjs has everything the two jobs share.
// This only rewrites engine/Cargo.lock: a fix that needs a change in a Cargo.toml goes in the issue for a person.
// cargo itself looks for the fix: ./registry.mjs shows it crates.io without the releases that wouldn't be one.
// It runs no crate's code.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { pathToFileURL } from "node:url"
import { compareVersions, main, run, wait } from "../npm-advisories/npm-advisories.mjs"
import { cratesIo, openRegistry } from "./registry.mjs"

const LOCK = "engine/Cargo.lock"
const EXCEPTIONS = "`engine/.cargo/audit.toml`"

/** Each advisory in a `cargo-audit --json` report, once for every locked version it covers, or null when it isn't a report. */
export function vulnerableIn(output) {
  let report
  try { report = JSON.parse(output) } catch { return null }
  if (!Array.isArray(report?.vulnerabilities?.list)) return null
  return report.vulnerabilities.list.map(({ advisory, package: { name, version } }) => (
    { name, version, title: advisory.title, url: `https://rustsec.org/advisories/${advisory.id}` }
  ))
}

/** Every crate a Cargo.lock takes from a registry, as "name@version". */
export function lockedCrates(lock) {
  return lock.split("[[package]]\n").slice(1).flatMap((entry) => {
    const [, name, version] = /^name = "([^"]+)"\nversion = "([^"]+)"\nsource = "registry\+/.exec(entry) ?? []
    return name ? [`${name}@${version}`] : []
  })
}

const versionsOf = (lock, name) => lockedCrates(lock).filter((crate) => crate.startsWith(`${name}@`)).map((crate) => crate.slice(name.length + 1))

/** A Cargo.lock that holds every given version of a crate, to ask cargo-audit about all of them at once. */
const lockOfAll = (name, versions) => `version = 4\n${versions.map((version) => `
[[package]]
name = "${name}"
version = "${version}"
source = "registry+https://github.com/rust-lang/crates.io-index"
`).join("")}`

let database

/** The vulnerable crates in `dir`. cargo-audit runs in `main`'s engine/, so main's list of exceptions applies to every lockfile. */
async function audit(dir, mainDir) {
  let said = ""
  for (let attempt = 1; attempt <= 4; attempt += 1) {
    if (attempt > 1) await wait(attempt * 15_000)
    // Each try gets its own database: a fetch cut off partway can leave a lock behind.
    const into = database ?? join(mkdtempSync(join(tmpdir(), "rustsec-")), "db")
    let output
    try {
      output = run("cargo-audit", ["audit", "--json", "--no-yanked", "--file", join(dir, LOCK), "--db", into, ...(database ? ["--no-fetch"] : [])], { cwd: join(mainDir, "engine"), timeout: 120_000 })
    } catch (error) {
      // It exits 1 when it finds something, and gives the report all the same.
      output = error.stdout ?? ""
      said = error.stderr || error.message
    }
    const vulnerable = vulnerableIn(output)
    if (vulnerable) {
      database = into
      return vulnerable
    }
  }
  throw new Error(`cargo-audit gave no report in 4 tries, so ${dir} was not checked: ${said.trim()}`)
}

/** The fewest of `all` that still work, near enough: it leaves out ever smaller runs of them while the rest work. */
export async function fewest(all, works) {
  let kept = all
  for (let size = Math.ceil(all.length / 2); size >= 1; size = size === 1 ? 0 : Math.ceil(size / 2)) {
    for (let at = 0; at < kept.length;) {
      const fewer = kept.toSpliced(at, size)
      if (fewer.length > 0 && await works(fewer)) kept = fewer
      else at += size
    }
  }
  return kept
}

/**
 * Rewrites the Cargo.lock in `dir` so that one locked version no longer has one advisory, when the Cargo.toml files allow
 * that without adding an advisory. Gives what is open afterwards, or null with the file as it was.
 */
async function clear(target, open, { dir, audit, registry }) {
  const file = join(dir, LOCK)
  const before = readFileSync(file, "utf8")
  const isTarget = (item) => item.name === target.name && item.url === target.url
  // What the crate already has can stay, except the target: no version may take that one over.
  const allowed = (item) => open.some((each) => each.name === item.name && each.url === item.url
    && (!isTarget(item) || (each.version === item.version && each.version !== target.version)))
  const hidden = new Map()
  const hide = async (name) => {
    const folder = mkdtempSync(join(tmpdir(), "advisories-"))
    mkdirSync(join(folder, "engine"))
    writeFileSync(join(folder, LOCK), lockOfAll(name, await registry.versions(name)))
    hidden.set(name, new Set((await audit(folder, dir)).filter((item) => !allowed(item)).map(({ version }) => version)))
  }
  await hide(target.name)

  let found = null
  const works = async (crates) => {
    for (;;) {
      writeFileSync(file, before)
      if (!await registry.update(join(dir, "engine"), crates, hidden)) return false
      const after = await audit(dir, dir)
      const added = new Set(after.filter((item) => !allowed(item)).map(({ name }) => name))
      if (added.size === 0) {
        const count = (list, item) => list.filter((each) => each.name === item.name && each.url === item.url).length
        if (after.some((item) => count(after, item) > count(open, item))) return false
        found = { after, lock: readFileSync(file, "utf8") }
        return true
      }
      // Something it brought in has an advisory of its own, so look again without those releases.
      if ([...added].some((name) => hidden.has(name))) return false
      for (const name of added) await hide(name)
    }
  }
  const alone = [`${target.name}@${target.version}`]
  if (!await works(alone)) {
    const all = lockedCrates(before)
    if (await works(all)) await fewest(all, works)
  }
  writeFileSync(file, found?.lock ?? before)
  return found?.after ?? null
}

/** Fixes what the Cargo.toml files allow, an advisory and a locked version at a time, and returns what is still open. */
export async function fix(dir, { audit: ask = audit, index = cratesIo } = {}) {
  const registry = await openRegistry(index)
  const tried = new Set()
  try {
    let open = await ask(dir, dir)
    for (;;) {
      const target = open.find((item) => !tried.has(JSON.stringify(item)))
      if (!target) return open
      tried.add(JSON.stringify(target))
      open = await clear(target, open, { dir, audit: ask, registry }) ?? open
    }
  } finally {
    registry.close()
  }
}

export const cargo = {
  branchPrefix: "cargo-advisories/",
  issueTitle: "RustSec advisories on main that need a person",
  isLock: (path) => path === LOCK,
  files: () => [LOCK],
  audit,
  fix: (dir) => fix(dir),
  moved: (fixed, dir) => {
    const lock = readFileSync(join(dir, LOCK), "utf8")
    const before = run("git", ["show", `HEAD:${LOCK}`], { cwd: dir })
    return [...new Set(fixed.map(({ name }) => name))].sort().map((name) => {
      const locked = versionsOf(lock, name).sort(compareVersions)
      const brought = locked.filter((version) => !versionsOf(before, name).includes(version))
      const versions = brought.length > 0 ? brought : locked
      return versions.length > 0 ? `${name} ${versions.join(" and ")}` : `no ${name}`
    })
  },
  words: {
    advisories: "RustSec advisories",
    found: (count) => `RustSec ${count === 1 ? "advisory" : "advisories"}`,
    job: "cargo advisories",
    script: "tools/cargo-advisories/cargo-advisories.mjs",
    audit: "RustSec audit",
    commit: "Updates crates for RustSec's advisories.",
    why: "RustSec published advisories for crates `main` uses. This updates them:",
    note: (packages) => `Ouroboros now builds with ${packages}, which fixes published security advisories.`,
    accept: `to leave an advisory for later, add it to ${EXCEPTIONS} with the reason`,
    unfixable: "RustSec lists these advisories for crates `main` uses, and the hourly job found no versions the `Cargo.toml` files allow that fix them without bringing in another advisory. Usually the fix is a new major version, or doesn't exist yet:",
    unfixableNext: `Update or replace the crate, or leave the advisory for later with an entry in ${EXCEPTIONS} that says why.`,
  },
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const dir = process.argv[process.argv.indexOf("--dir") + 1]
  if (!existsSync(join(dir, LOCK))) throw new Error(`${dir} has no ${LOCK}`)
  await main(process.argv.slice(2), cargo)
}
