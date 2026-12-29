// Finds RustSec advisories on ouroboros's main and opens the pull request that fixes them, before anybody's checks do.
//
//   node cargo-advisories.mjs --repo owner/name --dir <checkout of its main> [--apply]
//
// It needs cargo-audit and cargo on the PATH. ../npm-advisories/npm-advisories.mjs has everything the two jobs share.
// This only rewrites engine/Cargo.lock: a fix that needs a new major version, or a change in Cargo.toml, goes in the
// issue for a person. It runs no crate's code.
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { pathToFileURL } from "node:url"
import { compareVersions, main, run, wait } from "../npm-advisories/npm-advisories.mjs"

const LOCK = "engine/Cargo.lock"
const EXCEPTIONS = "`engine/.cargo/audit.toml`"

/** The vulnerable crates in a `cargo-audit --json` report, a locked version each, or null when it isn't a report. */
export function vulnerableIn(output) {
  let report
  try { report = JSON.parse(output) } catch { return null }
  if (!Array.isArray(report?.vulnerabilities?.list)) return null
  return report.vulnerabilities.list.map(({ advisory, package: { name, version } }) => (
    { name, version, title: advisory.title, url: `https://rustsec.org/advisories/${advisory.id}` }
  ))
}

/** Each advisory once, however many versions of its crate are locked. */
export function advisoriesOf(vulnerable) {
  return [...new Map(vulnerable.map(({ name, title, url }) => [`${name} ${url}`, { name, url, title }])).values()]
}

/** Every version of a crate a Cargo.lock holds. */
export function lockedCrates(lock, name) {
  return [...lock.matchAll(/^\[\[package\]\]\nname = "([^"]+)"\nversion = "([^"]+)"/gm)].filter((found) => found[1] === name).map((found) => found[2])
}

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

/** Moves each vulnerable crate to the newest release its dependents accept, and returns what is still open afterwards. */
async function fix(dir) {
  const file = join(dir, LOCK)
  for (const { name, version } of await audit(dir, dir)) {
    const before = readFileSync(file, "utf8")
    // An earlier update can have moved this one too.
    if (!lockedCrates(before, name).includes(version)) continue
    run("cargo", ["update", `${name}@${version}`], { cwd: join(dir, "engine") })
    // A newer release with the same advisory fixes nothing, so leave the crate where it was.
    const after = await audit(dir, dir)
    const moved = lockedCrates(readFileSync(file, "utf8"), name).filter((each) => !lockedCrates(before, name).includes(each))
    if (moved.length > 0 && moved.every((each) => after.some((found) => found.name === name && found.version === each))) writeFileSync(file, before)
  }
  return advisoriesOf(await audit(dir, dir))
}

export const cargo = {
  branchPrefix: "cargo-advisories/",
  issueTitle: "RustSec advisories on main that need a person",
  isLock: (path) => path === LOCK,
  files: () => [LOCK],
  audit: async (dir, mainDir) => advisoriesOf(await audit(dir, mainDir)),
  fix,
  moved: (fixed, dir) => {
    const lock = readFileSync(join(dir, LOCK), "utf8")
    return [...new Set(fixed.map(({ name }) => name))].sort().map((name) => {
      const versions = lockedCrates(lock, name).sort(compareVersions)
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
    unfixable: "RustSec lists these advisories for crates `main` uses, and updating `engine/Cargo.lock` doesn't fix them, usually because the fix is a new major version or doesn't exist yet:",
    unfixableNext: `Update or replace the crate, or leave the advisory for later with an entry in ${EXCEPTIONS} that says why.`,
  },
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const dir = process.argv[process.argv.indexOf("--dir") + 1]
  if (!existsSync(join(dir, LOCK))) throw new Error(`${dir} has no ${LOCK}`)
  await main(process.argv.slice(2), cargo)
}
