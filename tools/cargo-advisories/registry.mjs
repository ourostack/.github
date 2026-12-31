// crates.io's index, with chosen releases left out, for `cargo update` to choose from.
//
// cargo has no way to say "any version but these", and it tells only from an index what exists. So this serves one on
// this machine, from crates.io's. Cargo.lock comes out as if cargo had asked crates.io: the source is replaced, not renamed.
import { execFile } from "node:child_process"
import { createServer } from "node:http"
import { wait } from "../npm-advisories/npm-advisories.mjs"

/** Where an index keeps a crate. */
export function indexPath(name) {
  const crate = name.toLowerCase()
  if (crate.length < 3) return `${crate.length}/${crate}`
  if (crate.length === 3) return `3/${crate[0]}/${crate}`
  return `${crate.slice(0, 2)}/${crate.slice(2, 4)}/${crate}`
}

/** crates.io's file for a crate, a release on each line, or null when it has no such crate. */
export async function cratesIo(path) {
  let said
  for (let attempt = 1; attempt <= 4; attempt += 1) {
    if (attempt > 1) await wait(attempt * 2_000)
    try {
      const answer = await fetch(`https://index.crates.io/${path}`, { signal: AbortSignal.timeout(30_000) })
      if (answer.ok) return await answer.text()
      if ([404, 410, 451].includes(answer.status)) return null
      said = `HTTP ${answer.status}`
    } catch (error) {
      said = error.cause?.message ?? error.message
    }
  }
  throw new Error(`crates.io's index gave no answer for ${path} in 4 tries: ${said}`)
}

export async function openRegistry(index) {
  const files = new Map()
  const read = (path) => {
    if (!files.has(path)) files.set(path, index(path))
    return files.get(path)
  }
  const releases = async (path) => ((await read(path)) ?? "").split("\n").filter(Boolean).map((line) => JSON.parse(line))
  const everything = { allowed: () => true, locked: new Set() }
  let shown = everything
  let failure
  const server = createServer(async (request, response) => {
    // The first part of the address only keeps cargo from using what it remembers of an earlier choice.
    const path = decodeURIComponent(request.url).split("/").slice(2).join("/")
    if (path === "config.json") return response.end('{"dl":"https://static.crates.io/crates","api":"https://crates.io"}')
    try {
      const { allowed, locked } = shown
      const found = (await releases(path)).filter(({ name, vers }) => allowed(name, vers))
      if (found.length === 0) response.statusCode = 404
      // cargo leaves a yanked release locked but won't choose it again, and a crate that can't stay can block a fix elsewhere.
      response.end(found.map((release) => `${JSON.stringify(locked.has(`${release.name}@${release.vers}`) ? { ...release, yanked: false } : release)}\n`).join(""))
    } catch (error) {
      failure = error
      response.statusCode = 404
      response.end()
    }
  })
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve))
  let round = 0

  /** Runs `cargo update`, and gives what it said when it failed. */
  const cargoUpdate = async (cwd, args, show) => {
    shown = show
    failure = undefined
    round += 1
    const address = `sparse+http://127.0.0.1:${server.address().port}/${round}/`
    const config = ["--config", 'source.crates-io.replace-with="shown"', "--config", `source.shown.registry="${address}"`]
    const [error, said] = await new Promise((resolve) => {
      execFile("cargo", ["update", ...config, ...args], { cwd, encoding: "utf8", timeout: 300_000, maxBuffer: 64 * 1024 * 1024 }, (ended, _, stderr) => resolve([ended, stderr]))
    })
    if (failure) throw failure
    if (error?.killed) throw new Error(`cargo update gave no answer in 5 minutes: ${said.trim()}`)
    return error ? said.trim() || error.message : null
  }

  return {
    close: () => server.close(),
    versions: async (name) => (await releases(indexPath(name))).map(({ vers }) => vers),
    /** The crates that any release of this one depends on. */
    needs: async (name) => [...new Set((await releases(indexPath(name))).flatMap(({ deps }) => deps.filter(({ kind }) => kind !== "dev").map((dep) => dep.package ?? dep.name)))],
    /**
     * Lets the given crates move, and any that must move with them, to releases that `show` allows. False when no such
     * releases fit together. cargo has many words for that, so what tells it from a cargo that can't run is whether
     * cargo can resolve the same files with nothing left out.
     */
    async update(cwd, crates, show) {
      const said = await cargoUpdate(cwd, crates, show)
      if (said === null) return true
      if (await cargoUpdate(cwd, ["--workspace"], everything) === null) return false
      throw new Error(`cargo update failed: ${said}`)
    },
  }
}
