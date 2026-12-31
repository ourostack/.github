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

/** The entries of a Cargo.lock. */
function entriesOf(lock) {
  return lock.split("[[package]]\n").slice(1).map((entry) => {
    const [, name, version] = /^name = "([^"]+)"\nversion = "([^"]+)"/.exec(entry)
    const [, listed = ""] = /^dependencies = \[\n([^\]]*)\]/m.exec(entry) ?? []
    return { name, version, registry: /^source = "registry\+/m.test(entry), dependencies: [...listed.matchAll(/"([^" ]+)(?: ([^" ]+))?[^"]*"/g)].map(([, dep, at]) => ({ name: dep, version: at })) }
  })
}

/** Every crate a Cargo.lock takes from a registry, as "name@version". */
export const lockedCrates = (lock) => entriesOf(lock).filter(({ registry }) => registry).map(({ name, version }) => `${name}@${version}`)

/** The locked versions of every crate from a registry, oldest first, by name. */
function versionsIn(lock) {
  const found = new Map()
  for (const crate of lockedCrates(lock)) {
    const [name, version] = crate.split("@")
    found.set(name, [...found.get(name) ?? [], version].sort(order))
  }
  return found
}

const versionsOf = (lock, name) => lockedCrates(lock).filter((crate) => crate.startsWith(`${name}@`)).map((crate) => crate.slice(name.length + 1)).sort(order)

/** Orders versions, a prerelease before its release. */
export function order(a, b) {
  const pre = (version) => /^[^-+]*-([^+]*)/.exec(version)?.[1]
  const [left, right] = [pre(a), pre(b)]
  return compareVersions(a, b) || (left && right ? left.localeCompare(right, "en", { numeric: true }) : Number(Boolean(right)) - Number(Boolean(left)))
}

/** What versions cargo treats as compatible: the same first part that isn't 0. */
const line = (version) => /^(0\.)*\d+/.exec(version)[0]

/** Whether a release is older than the locked one it would take over from. */
function isBack(version, locked) {
  const same = locked.filter((each) => line(each) === line(version))
  return same.length > 0 && !locked.includes(version) && order(version, same.at(-1)) < 0
}

/** A Cargo.lock's entries, each with the versions of what it uses filled in. cargo leaves one out where only one is locked. */
function usesIn(lock) {
  const entries = entriesOf(lock)
  return entries.map((crate) => ({ ...crate, dependencies: crate.dependencies.map((dep) => ({ ...dep, version: dep.version ?? entries.find(({ name }) => name === dep.name)?.version })) }))
}

/**
 * Whether a crate, moved or not, now uses an older version of something than it did. One older than every locked version
 * of its crate is a copy added for something new: had anything moved back to it, that crate is the one that shows it.
 */
export function usesOlder(before, after) {
  const was = usesIn(before)
  const newest = (crates, name) => crates.flatMap(({ dependencies }) => dependencies).filter((dep) => dep.name === name).map(({ version }) => version).sort(order).at(-1)
  return usesIn(after).some((crate) => {
    const same = was.filter(({ name }) => name === crate.name)
    const earlier = [({ version }) => version === crate.version, ({ version }) => line(version) === line(crate.version), ({ version }) => order(version, crate.version) < 0].map((test) => same.filter(test)).find(({ length }) => length > 0) ?? []
    return crate.dependencies.some(({ name }) => {
      const used = newest(earlier, name)
      return used && order(newest([crate], name), used) < 0
    })
  })
}

/** Every crate from a registry that uses `target`, or uses one that does, `target` included, as "name@version". */
function usersOf(lock, target) {
  const entries = usesIn(lock)
  const found = new Set([target])
  for (const crate of found) {
    for (const { name, version, dependencies } of entries) if (dependencies.some((dep) => `${dep.name}@${dep.version}` === crate)) found.add(`${name}@${version}`)
  }
  const registry = new Set(lockedCrates(lock))
  return [...found].filter((crate) => registry.has(crate))
}

/** Every crate whose locked versions differ, in words. */
export function changes(before, after) {
  const names = [...new Set([...lockedCrates(before), ...lockedCrates(after)].map((crate) => crate.split("@")[0]))].sort()
  return names.flatMap((name) => {
    const [was, is] = [versionsOf(before, name), versionsOf(after, name)]
    const [gone, come] = [was.filter((each) => !is.includes(each)), is.filter((each) => !was.includes(each))]
    // Nothing goes back, so an older version that comes as a newer one goes is a separate copy.
    const updated = gone.filter((each) => come.some((version) => order(version, each) > 0))
    const updates = come.filter((each) => gone.some((version) => order(version, each) < 0))
    const [dropped, added] = [gone.filter((each) => !updated.includes(each)), come.filter((each) => !updates.includes(each))]
    return [
      ...(updated.length > 0 ? [`\`${name}\` ${updated.join(" and ")} → ${updates.join(" and ")}`] : []),
      ...(added.length > 0 ? [`\`${name}\` ${added.join(" and ")} is new`] : []),
      ...(dropped.length > 0 ? [`\`${name}\` ${dropped.join(" and ")} is no longer used`] : []),
    ]
  })
}

/** What fixed each advisory, as "name version": a newer version this adds that doesn't have it, or else dropping the version that does. */
export function fixedBy(fixed, left, before, after) {
  const [installs, drops] = [new Map(), new Map()]
  const add = (to, name, versions) => to.set(name, [...new Set([...to.get(name) ?? [], ...versions])].sort(order))
  for (const { name, version, url } of fixed) {
    const was = versionsOf(before, name)
    const clean = versionsOf(after, name).filter((each) => !was.includes(each) && order(each, version) > 0
      && !left.some((item) => item.name === name && item.url === url && item.version === each))
    if (clean.length > 0) add(installs, name, clean)
    else add(drops, name, [version])
  }
  const words = (from) => [...from].sort(([a], [b]) => (a < b ? -1 : 1)).map(([name, versions]) => `${name} ${versions.join(" and ")}`)
  return { installs: words(installs), drops: words(drops) }
}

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
 * that without adding an advisory or going back to an older release than `main` has. Gives what is open afterwards, or
 * null with the file as it was.
 */
async function clear(target, open, { dir, audit, registry, main }) {
  const file = join(dir, LOCK)
  const before = readFileSync(file, "utf8")
  const all = lockedCrates(before)
  const isTarget = (item) => item.name === target.name && item.url === target.url
  const had = [versionsIn(main), versionsIn(before)]
  // The advisories of every release of a crate, for the crates that turned out to need it.
  const known = new Map()
  const learn = async (name) => {
    if (known.has(name)) return
    const folder = mkdtempSync(join(tmpdir(), "advisories-"))
    mkdirSync(join(folder, "engine"))
    writeFileSync(join(folder, LOCK), lockOfAll(name, await registry.versions(name)))
    known.set(name, await audit(folder, dir))
  }
  await learn(target.name)

  let found = null
  const works = async (crates) => {
    // An advisory a crate already has can stay, on another version too. Two kinds stay only on the versions that have them
    // now: the target's, and those of a crate that would otherwise end up with more vulnerable versions than it has.
    const asLocked = new Set()
    const allowed = (item) => open.some((each) => each.name === item.name && each.url === item.url
      && (each.version === item.version ? !isTarget(item) || each.version !== target.version : !isTarget(item) && !asLocked.has(item.name)))
    const show = {
      locked: new Set(all),
      allowed: (name, version) => !had.some((versions) => isBack(version, versions.get(name) ?? [])) && !(known.get(name) ?? []).some((item) => item.version === version && !allowed(item)),
    }
    for (;;) {
      writeFileSync(file, before)
      if (!await registry.update(join(dir, "engine"), crates, show)) return false
      const lock = readFileSync(file, "utf8")
      const after = await audit(dir, dir)
      const count = (list, item) => list.filter((each) => each.name === item.name && each.url === item.url).length
      const added = new Set(after.filter((item) => !allowed(item)).map(({ name }) => name))
      const more = new Set(after.filter((item) => count(after, item) > count(open, item)).map(({ name }) => name))
      if (added.size === 0 && more.size === 0) {
        // Against main, because an earlier fix in this run may already have changed what a crate uses.
        if (usesOlder(main, lock)) return false
        found = { after, lock }
        return true
      }
      // Something it brought in has an advisory, so look again without those releases.
      if ([...added].some((name) => known.has(name)) || [...more].some((name) => asLocked.has(name))) return false
      for (const name of more) asLocked.add(name)
      for (const name of new Set([...added, ...more])) await learn(name)
    }
  }
  // cargo takes the newest release of all it may move, and one that has nothing to do with this can spoil a fix. So let as
  // few move as may do: the crate, then what uses it, then what any release of those needs, then everything.
  const locked = `${target.name}@${target.version}`
  const users = usersOf(before, locked)
  const needed = new Set((await Promise.all(users.map((crate) => registry.needs(crate.split("@")[0])))).flat())
  const steps = [[locked], users, all.filter((crate) => users.includes(crate) || needed.has(crate.split("@")[0])), all]
  for (const crates of steps) {
    if (!await works(crates)) continue
    const kept = new Set(lockedCrates(found.lock))
    const moved = all.filter((crate) => !kept.has(crate))
    await fewest(await works(moved) ? moved : crates, works)
    break
  }
  writeFileSync(file, found?.lock ?? before)
  return found?.after ?? null
}

/** Fixes what the Cargo.toml files allow, an advisory and a locked version at a time, and returns what is still open. */
export async function fix(dir, { audit: ask = audit, index = cratesIo } = {}) {
  const registry = await openRegistry(index)
  const main = readFileSync(join(dir, LOCK), "utf8")
  const tried = new Set()
  try {
    let open = await ask(dir, dir)
    for (;;) {
      const target = open.find((item) => !tried.has(JSON.stringify(item)))
      if (!target) return open
      tried.add(JSON.stringify(target))
      open = await clear(target, open, { dir, audit: ask, registry, main }) ?? open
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
  moved: (fixed, left, dir) => {
    const [before, after] = [run("git", ["show", `HEAD:${LOCK}`], { cwd: dir }), readFileSync(join(dir, LOCK), "utf8")]
    return { ...fixedBy(fixed, left, before, after), changes: changes(before, after) }
  },
  words: {
    advisories: "RustSec advisories",
    found: (count) => `RustSec ${count === 1 ? "advisory" : "advisories"}`,
    job: "cargo advisories",
    script: "tools/cargo-advisories/cargo-advisories.mjs",
    audit: "RustSec audit",
    commit: "Updates crates for RustSec's advisories.",
    why: "RustSec published advisories for crates `main` uses. This fixes them:",
    note: (installs, drops) => {
      const without = `no longer ${installs ? "" : "builds "}with ${drops}, which has published security advisories`
      if (!installs) return `Ouroboros ${without}.`
      return `Ouroboros now builds with ${installs}, which fixes published security advisories${drops ? `, and ${without}` : ""}.`
    },
    accept: `to leave an advisory for later, add it to ${EXCEPTIONS} with the reason`,
    unfixable: "RustSec lists these advisories for crates `main` uses, and the hourly job found no update the `Cargo.toml` files allow that fixes them without bringing in another advisory or moving something back to an older version. Usually the fix is a new major version, or doesn't exist yet:",
    unfixableNext: `Update or replace the crate, or leave the advisory for later with an entry in ${EXCEPTIONS} that says why.`,
  },
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const dir = process.argv[process.argv.indexOf("--dir") + 1]
  if (!existsSync(join(dir, LOCK))) throw new Error(`${dir} has no ${LOCK}`)
  await main(process.argv.slice(2), cargo)
}
