import { mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { execFileSync } from "node:child_process"
import { fix, advisoriesIn, lockedVersions } from "./npm-advisories.mjs"
const all = (advisories) => advisories
for (const [label, dependencies, loosen] of [["new override", {}], ["two versions", { "node-forge": "^1.5.0" }], ["direct and pinned", { "node-forge": "1.4.5" }], ["direct range overlaps the pin", { "node-forge": "^1.5.0" }, "^1.4.0"]]) {
  const dir = mkdtempSync("/tmp/fixture-")
  writeFileSync(`${dir}/package.json`, JSON.stringify({ name: "t", version: "1.0.0", dependencies: { "@bitwarden/cli": "2026.9.1", ...dependencies } }))
  execFileSync("npm", ["install", "--package-lock-only", "--ignore-scripts"], { cwd: dir })
  if (loosen) for (const file of ["package.json", "package-lock.json"]) writeFileSync(`${dir}/${file}`, readFileSync(`${dir}/${file}`, "utf8").replace(/("node-forge": *)"\^1\.5\.0"/, `$1"${loosen}"`))
  if (loosen) console.log(readFileSync(`${dir}/package-lock.json`, "utf8").slice(0, 400))
  const lock = () => JSON.parse(readFileSync(`${dir}/package-lock.json`, "utf8"))
  console.log(label, "before", lockedVersions(lock(), "node-forge"))
  const left = await fix(dir, [], all)
  console.log(label, "after", lockedVersions(lock(), "node-forge"), "left", left.map(({ name, url }) => `${name} ${url}`))
  console.log(readFileSync(`${dir}/package.json`, "utf8"))
  execFileSync("npm", ["ci", "--ignore-scripts"], { cwd: dir })
  console.log(label, "npm ci passed")
}
