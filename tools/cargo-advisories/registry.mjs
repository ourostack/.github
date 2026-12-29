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
  const releases = async (path) => ((await read(path)) ?? "").split("\n").filter(Boolean).map((line) => ({ line, ...JSON.parse(line) }))
  let hidden = new Map()
  let failure
  const server = createServer(async (request, response) => {
    // The first part of the address only keeps cargo from using what it remembers of an earlier choice.
    const path = decodeURIComponent(request.url).split("/").slice(2).join("/")
    if (path === "config.json") return response.end('{"dl":"https://static.crates.io/crates","api":"https://crates.io"}')
    try {
      const shown = (await releases(path)).filter(({ name, vers }) => !hidden.get(name)?.has(vers))
      if (shown.length === 0) response.statusCode = 404
      response.end(shown.map(({ line }) => `${line}\n`).join(""))
    } catch (error) {
      failure = error
      response.statusCode = 404
      response.end()
    }
  })
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve))
  let round = 0

  return {
    close: () => server.close(),
    versions: async (name) => (await releases(indexPath(name))).map(({ vers }) => vers),
    /** Lets the given crates move, and any that must move with them. False when no allowed versions fit together. */
    async update(cwd, crates, without) {
      hidden = without
      failure = undefined
      round += 1
      const address = `sparse+http://127.0.0.1:${server.address().port}/${round}/`
      const args = ["update", "--config", 'source.crates-io.replace-with="shown"', "--config", `source.shown.registry="${address}"`, ...crates]
      const error = await new Promise((resolve) => {
        execFile("cargo", args, { cwd, encoding: "utf8", timeout: 300_000, maxBuffer: 64 * 1024 * 1024 }, (ended, _, said) => resolve(ended && (said || ended.message)))
      })
      if (failure) throw failure
      if (!error) return true
      if (/failed to select a version|candidate versions? found which didn't match|no matching package/.test(error)) return false
      throw new Error(`cargo update failed: ${error.trim()}`)
    },
  }
}
