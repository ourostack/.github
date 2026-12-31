// Finds npm advisories on a repository's main and opens the pull request that fixes them, before anybody's checks do.
//
//   node npm-advisories.mjs --repo owner/name --dir <checkout of its main> [--apply]
//
// Dependabot opens these too, but can't when package.json's `overrides` hold the vulnerable version: it doesn't edit
// overrides, and gives up (ourostack/ouroboros#4700). This takes npm's own fix, then raises the override. It leaves an
// advisory alone while another pull request that is set to merge fixes it. Without --apply it changes
// nothing on GitHub, and shows its own fix even where another pull request already has one.
// It runs no package's code: npm only rewrites the lockfile.
//
// Everything but the package manager is shared: ../cargo-advisories does the same for Cargo.lock.
import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { basename, dirname, join, resolve } from "node:path"
import { pathToFileURL } from "node:url"
import { isOurMerge } from "../rearm-merges/retry-note.mjs"

const LOCKS = ["npm-shrinkwrap.json", "package-lock.json"]
const DIRECT = ["dependencies", "devDependencies", "optionalDependencies"]

/** The moderate and higher advisories in an `npm audit --json` report, or null when the report isn't an audit. */
export function advisoriesIn(output) {
  let report
  try { report = JSON.parse(output) } catch { return null }
  if (!report?.vulnerabilities || typeof report.vulnerabilities !== "object") return null
  const found = new Map()
  for (const record of Object.values(report.vulnerabilities)) {
    for (const via of record.via ?? []) {
      if (typeof via !== "object" || via.severity === "low" || via.severity === "info") continue
      found.set(`${via.name} ${via.url}`, { name: via.name, url: via.url, title: via.title, severity: via.severity })
    }
  }
  return [...found.values()]
}

/** Those no dated entry in the repository's docs/audit-exceptions.json accepts. */
export function unaccepted(advisories, exceptions, today) {
  const accepted = new Set(exceptions.filter((item) => today < item.due).map((item) => `${item.package} ${item.advisory}`))
  return advisories.filter(({ name, url }) => !accepted.has(`${name} ${url}`))
}

export function compareVersions(a, b) {
  const parts = (version) => version.split(/[-+]/)[0].split(".").map(Number)
  const [left, right] = [parts(a), parts(b)]
  for (let i = 0; i < 3; i += 1) if ((left[i] ?? 0) !== (right[i] ?? 0)) return (left[i] ?? 0) - (right[i] ?? 0)
  return 0
}

/** Every version of a package a lockfile installs. An alias records its real name. */
export function lockedVersions(lock, name) {
  return Object.entries(lock.packages ?? {}).flatMap(([location, entry]) => {
    if (!location.includes("node_modules/") || !entry.version) return []
    return (entry.name ?? location.slice(location.lastIndexOf("node_modules/") + 13)) === name ? [entry.version] : []
  })
}

const inRange = (version, range) => range.split(",").every((part) => {
  const [, operator, bound] = /^\s*(<=|>=|<|>|=)?\s*(\S+)\s*$/.exec(part) ?? []
  if (!bound) return false
  const order = compareVersions(version, bound)
  return { "<": order < 0, "<=": order <= 0, ">": order > 0, ">=": order >= 0 }[operator] ?? order === 0
})

/** The lockfile without those "name@version" copies: npm applies a new override only to a package it has yet to place. */
export function withoutLocked(lock, copies) {
  const gone = Object.entries(lock.packages).filter(([location, entry]) => location.includes("node_modules/")
    && copies.has(`${entry.name ?? location.slice(location.lastIndexOf("node_modules/") + 13)}@${entry.version}`)).map(([location]) => location)
  const packages = Object.fromEntries(Object.entries(lock.packages).filter(([location]) => !gone.some((each) => location === each || location.startsWith(`${each}/node_modules/`))))
  return { ...lock, packages }
}

/** The release that patches an installed version, from the advisory's record on GitHub: each range has its own. */
export function patchedVersion(record, name, installed) {
  return (record.vulnerabilities ?? [])
    .filter((entry) => entry.package?.ecosystem === "npm" && entry.package.name === name && entry.first_patched_version)
    .filter((entry) => inRange(installed, entry.vulnerable_version_range ?? ""))
    .map((entry) => entry.first_patched_version)
    .sort(compareVersions)[0]
}

/** Whether a range package.json holds, such as "1.2.3", "^1.2.3" or ">=1.2.3", accepts an installed version. */
function allows(spec, installed) {
  const [, sign, lowest] = /^(\^|~|>=)?\s*(\d+\.\d+\.\d+)/.exec(String(spec)) ?? []
  if (!lowest || !installed) return false
  const fixedParts = !sign ? 3 : sign === ">=" ? 0 : sign === "^" && !lowest.startsWith("0.") ? 1 : 2
  const start = (version) => version.split(".").slice(0, fixedParts).join(".")
  return start(lowest) === start(installed) && compareVersions(installed, lowest) >= 0
}

/**
 * package.json asking for the patched version: as a direct dependency where it is one, and as an override for the packages
 * that ask for the vulnerable version themselves. `from` limits it to those, where others install a different one.
 */
export function requireVersion(manifest, name, version, installed, from, rules = manifest.overrides ?? {}) {
  const next = structuredClone(manifest)
  // npm matches "name@1.0.0" to what a package asks for, and the first match wins. So each rule `main` already has that
  // could have put the vulnerable version there is raised: one added for the installed version would never be reached.
  // One is added all the same, because another package may ask for the vulnerable version itself.
  for (const key of Object.keys(rules)) {
    if (key.startsWith(`${name}@`) && allows(rules[key], installed)) next.overrides[key] = `^${version}`
  }
  const like = (spec) => (typeof spec === "string" && /^\d/.test(spec) ? version : `^${version}`)
  const kinds = DIRECT.filter((kind) => next[kind]?.[name] !== undefined)
  if (from && next.overrides?.[name] === undefined) {
    // npm refuses an override whose key overlaps the range package.json itself asks for.
    for (const kind of kinds) if (allows(next[kind][name], from)) next[kind][name] = like(next[kind][name])
    next.overrides = { ...next.overrides, [`${name}@${from}`]: `^${version}` }
    return next
  }
  for (const kind of kinds) next[kind][name] = like(next[kind][name])
  const override = next.overrides?.[name]
  next.overrides ??= {}
  // npm refuses an override of a direct dependency unless it is `$name`, or the same range.
  if (override && typeof override === "object") override["."] = kinds.length > 0 ? `$${name}` : like(override["."])
  else next.overrides[name] = kinds.length > 0 ? `$${name}` : like(override)
  return next
}

/** The packages a fix moved, as "name version", for its title, note and branch. */
export function movedPackages(fixed, lock) {
  return [...new Set(fixed.map(({ name }) => name))].sort().map((name) => {
    const versions = [...new Set(lockedVersions(lock, name))].sort(compareVersions)
    return versions.length > 0 ? `${name} ${versions.join(" and ")}` : `no ${name}`
  })
}

const listed = (items) => items.map(({ name, version, severity, title, url }) => `- \`${name}\`${version ? ` ${version}` : ""}${severity ? `, ${severity}` : ""}: [${title}](${url})`).join("\n")
const label = ({ name, version, url }) => `${name}${version ? ` ${version}` : ""} ${url}`

/**
 * The advisories in `open` that another audit, `after`, shows fixed. Where they name a locked version, one that only
 * gave way to another vulnerable version isn't.
 */
export function fixedIn(open, after) {
  const known = new Set(open.map(label))
  const still = new Set(after.map(label))
  return open.filter((item) => !still.has(label(item))
    && !after.some((other) => other.name === item.name && other.url === item.url && !known.has(label(other))))
}

/** `installs` and `drops` are what fixed the advisories, and `changes` every version that changed, where the ecosystem lists them. */
export function pullRequestText(fixed, left, { installs, drops = [], changes = [] }, replaced = [], { words } = npm) {
  const packages = new Set(fixed.map(({ name }) => name)).size
  const did = (install, drop) => [[install, installs], [drop, drops]].filter(([, each]) => each.length > 0).map(([verb, each]) => `${verb} ${each.join(", ")}`)
  return {
    title: packages > 3 ? `Fix ${words.advisories} in ${packages} packages` : `Fix ${words.advisories}: ${did("install", "drop").join("; ")}`,
    note: `${words.note(installs.join(", "), drops.join(", "))}\n`,
    body: [
      words.why,
      listed(fixed),
      ...(left.length > 0 ? ["This leaves these open:", listed(left)] : []),
      ...(changes.length > 0 ? [`Every version it changes:\n\n${changes.map((each) => `- ${each}`).join("\n")}`] : []),
      `${did("Installs", "Drops").join(". ")}. If a check fails, push the fix to this branch. Closing this opens another within the hour: ${words.accept}.`,
      ...(replaced.length > 0 ? [`This replaces ${replaced.map(({ number }) => `#${number}`).join(" and ")}, which had commits this one lacks. Bring over the ones it still needs.`] : []),
      `Opened by [${words.job}](https://github.com/ourostack/.github/blob/main/${words.script}).`,
      `Read by: nobody; a job wrote this from the ${words.audit} of \`main\`.\nCaught by: the hourly ${words.audit} of \`main\``,
      "<!-- ouro-drain-status -->",
    ].join("\n\n"),
  }
}

export const run = (command, args, options = {}) => execFileSync(command, args, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"], ...options })
const readJson = (file) => JSON.parse(readFileSync(file, "utf8"))
const lockOf = (dir) => LOCKS.map((name) => join(dir, name)).find(existsSync)
export const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

async function audit(dir) {
  let said = ""
  for (let attempt = 1; attempt <= 4; attempt += 1) {
    if (attempt > 1) await wait(attempt * 15_000)
    let output
    try {
      output = run("npm", ["audit", "--package-lock-only", "--json"], { cwd: dir, timeout: 120_000 })
    } catch (error) {
      output = error.stdout ?? ""
      said = error.stderr || error.message
    }
    const advisories = advisoriesIn(output)
    if (advisories) return advisories
  }
  throw new Error(`npm's audit service gave no answer in 4 tries, so ${dir} was not checked: ${said.trim()}`)
}

const npmLockOnly = (dir, args) => run("npm", [...args, "--package-lock-only", "--ignore-scripts", "--no-fund", "--no-audit"], { cwd: dir })

/** Changes package.json and the lockfiles in `dir`, and returns what is still open afterwards. */
async function fix(dir, openIn) {
  const lock = lockOf(dir)
  try {
    run("npm", ["audit", "fix", "--package-lock-only", "--ignore-scripts"], { cwd: dir })
  } catch {
    // It exits 1 when it leaves any advisory, a low one included. The next audit says what is left.
  }
  let left = await openIn(dir)
  if (left.length > 0) {
    const wanted = new Map()
    const before = readJson(lock)
    for (const { name, url } of left) {
      const id = /GHSA-[\w-]+/.exec(url ?? "")?.[0]
      if (!id) continue
      const record = JSON.parse(run("gh", ["api", `advisories/${id}`]))
      for (const from of new Set(lockedVersions(before, name))) {
        const version = patchedVersion(record, name, from)
        const key = `${name}@${from}`
        if (version && (!wanted.has(key) || compareVersions(version, wanted.get(key).version) > 0)) wanted.set(key, { name, from, version })
      }
    }
    if (wanted.size > 0) {
      const file = join(dir, "package.json")
      const written = readFileSync(file, "utf8")
      let manifest = JSON.parse(written)
      const rules = manifest.overrides ?? {}
      for (const { name, from, version } of [...wanted.values()].sort((a, b) => compareVersions(a.version, b.version))) {
        const alone = new Set(lockedVersions(before, name)).size === 1
        manifest = requireVersion(manifest, name, version, from, alone ? undefined : from, rules)
      }
      writeFileSync(file, `${JSON.stringify(manifest, null, 2)}\n`)
      writeFileSync(lock, `${JSON.stringify(withoutLocked(before, new Set(wanted.keys())), null, 2)}\n`)
      try {
        npmLockOnly(dir, ["install"])
        left = await openIn(dir)
      } catch (error) {
        // npm refuses these versions together, so a person has to choose. What `npm audit fix` did still stands.
        if (!/EOVERRIDE|ERESOLVE/.test(error.stderr ?? "")) throw error
        console.log(error.stderr.trim())
        writeFileSync(file, written)
        writeFileSync(lock, `${JSON.stringify(before, null, 2)}\n`)
      }
    }
  }
  for (const name of LOCKS) if (existsSync(join(dir, name)) && join(dir, name) !== lock) copyFileSync(lock, join(dir, name))
  return left
}

/** Open pull requests that change the lockfile. */
function lockfilePullRequests(repo, isLock) {
  const [owner, name] = repo.split("/")
  const query = `query($owner:String!,$name:String!,$endCursor:String){repository(owner:$owner,name:$name){pullRequests(states:OPEN,first:50,after:$endCursor){pageInfo{hasNextPage endCursor}nodes{number url title headRefName headRefOid mergeable isInMergeQueue isCrossRepository author{login}autoMergeRequest{enabledAt}commits(last:1){nodes{commit{statusCheckRollup{state}}}}made:commits(first:20){totalCount nodes{commit{author{name}committer{email}parents{totalCount}}}}timelineItems(first:1,itemTypes:[AUTO_MERGE_ENABLED_EVENT,ADDED_TO_MERGE_QUEUE_EVENT]){nodes{__typename}}files(first:100){nodes{path}}}}}}`
  const pages = JSON.parse(run("gh", ["api", "graphql", "--paginate", "--slurp", "-f", `query=${query}`, "-f", `owner=${owner}`, "-f", `name=${name}`]))
  return pages.flatMap((page) => page.data.repository.pullRequests.nodes)
    .filter((pr) => pr.files.nodes.some(({ path }) => isLock(path)))
}

const isOurs = (pr, { branchPrefix }) => !pr.isCrossRepository && pr.headRefName.startsWith(branchPrefix)
const checksFailed = (pr) => ["FAILURE", "ERROR"].includes(pr.commits?.nodes[0]?.commit.statusCheckRollup?.state)

/** Whether to leave an advisory to this pull request. The job's own waits for a person when its checks fail: another would fail the same way. */
export function willMerge(pr, ecosystem = npm) {
  if (pr.mergeable === "CONFLICTING") return false
  if (pr.isInMergeQueue || isOurs(pr, ecosystem)) return true
  return !checksFailed(pr) && (Boolean(pr.autoMergeRequest) || pr.author?.login === "dependabot")
}

/** A file as it will be once a branch merges into main, or null when the two conflict. `base` is where the branch started. */
export function mergedFile(main, base, branch) {
  const dir = mkdtempSync(join(tmpdir(), "advisories-"))
  const files = Object.entries({ main, base, branch }).map(([name, text]) => {
    writeFileSync(join(dir, name), text)
    return join(dir, name)
  })
  try {
    return run("git", ["merge-file", "-p", ...files])
  } catch (error) {
    if (error.status > 0 && error.status < 128) return null
    throw error
  }
}

/** The advisories none of the given pull requests fixes, and the pull requests that fix the others. */
async function notBeingFixed(repo, prs, open, files, audit, mainDir) {
  const read = (file, ref) => run("gh", ["api", `repos/${repo}/contents/${file}?ref=${ref}`, "-H", "Accept: application/vnd.github.raw"])
  const main = run("git", ["rev-parse", "HEAD"], { cwd: mainDir }).trim()
  let rest = open
  const fixing = []
  for (const pr of prs) {
    if (rest.length === 0) break
    const dir = mkdtempSync(join(tmpdir(), "advisories-"))
    // An older branch can lack what main has gained, so what counts is main once this has merged.
    const base = run("gh", ["api", `repos/${repo}/compare/${main}...${pr.headRefOid}`, "--jq", ".merge_base_commit.sha"]).trim()
    const merged = files.map((file) => [file, mergedFile(readFileSync(join(mainDir, file), "utf8"), read(file, base), read(file, pr.headRefOid))])
    if (merged.some(([, text]) => text === null)) continue
    for (const [file, text] of merged) {
      mkdirSync(dirname(join(dir, file)), { recursive: true })
      writeFileSync(join(dir, file), text)
    }
    const all = fixedIn(open, await audit(dir))
    const fixed = rest.filter((advisory) => all.includes(advisory))
    if (fixed.length > 0) fixing.push(pr)
    if (fixed.length > 0) console.log(`#${pr.number} already fixes ${fixed.map(label).join(", ")}`)
    rest = rest.filter((advisory) => !fixed.includes(advisory))
  }
  return { rest, fixing }
}

/** One open issue lists what the job couldn't fix; it is closed once nothing is left. */
function reportUnfixable(repo, left, apply, { issueTitle, words }) {
  const issue = JSON.parse(run("gh", ["issue", "list", "-R", repo, "--state", "open", "--search", `in:title "${issueTitle}"`, "--json", "number,title,body", "--limit", "20"])).find(({ title }) => title === issueTitle)
  if (left.length === 0) {
    if (issue && apply) run("gh", ["issue", "close", String(issue.number), "-R", repo, "--comment", "Every advisory listed here is fixed on `main` or accepted."])
    return
  }
  const body = [
    words.unfixable,
    listed(left),
    `${words.unfixableNext} The job updates this list and closes the issue when nothing is left.`,
  ].join("\n\n")
  console.log(`Could not fix ${left.map(label).join(", ")}`)
  if (!apply || issue?.body.trim() === body) return
  if (issue) run("gh", ["issue", "edit", String(issue.number), "-R", repo, "--body", body])
  else console.log(run("gh", ["issue", "create", "-R", repo, "--title", issueTitle, "--body", body]).trim())
}

/** Whether somebody else has pushed to one of the job's branches: it makes one commit, and an amended one has a new committer. Our app also merges main in. */
export function pushedTo({ made }) {
  const others = made.nodes.map(({ commit }) => commit).filter((commit) => !isOurMerge(commit))
  return made.totalCount > made.nodes.length || others.length !== 1 || !others[0].committer?.email?.endsWith("+ouro-merge-keeper[bot]@users.noreply.github.com")
}

/** Closes the job's own pull requests. A branch somebody else has pushed to stays. */
function closeOurs(repo, prs, why) {
  for (const pr of prs.filter(({ isInMergeQueue }) => !isInMergeQueue)) {
    const keep = pushedTo(pr)
    const comment = keep ? `${why} The branch \`${pr.headRefName}\` stays, because it has commits this job didn't make.` : why
    run("gh", ["pr", "close", String(pr.number), "-R", repo, "--comment", comment, ...(keep ? [] : ["--delete-branch"])])
  }
}

/** What is npm's own here. `audit(dir, main)` gives the open advisories of a folder, by the rules `main`'s checkout holds. */
const npm = {
  branchPrefix: "npm-advisories/",
  issueTitle: "npm advisories on main that need a person",
  isLock: (path) => LOCKS.includes(path),
  files: (dir) => ["package.json", basename(lockOf(dir))],
  audit: async (dir, main) => {
    const file = join(main, "docs", "audit-exceptions.json")
    return unaccepted(await audit(dir), existsSync(file) ? readJson(file).items ?? [] : [], new Date().toISOString().slice(0, 10))
  },
  fix,
  moved: (fixed, _left, dir) => ({ installs: movedPackages(fixed, readJson(lockOf(dir))) }),
  words: {
    advisories: "npm advisories",
    found: (count) => `moderate or higher npm ${count === 1 ? "advisory" : "advisories"}`,
    job: "npm advisories",
    script: "tools/npm-advisories/npm-advisories.mjs",
    audit: "npm audit",
    commit: "Updates packages for npm's advisories.",
    why: "npm published advisories for packages `main` installs. This updates them:",
    note: (packages) => `Ouroboros now installs ${packages}, which fixes published security advisories.`,
    accept: "to accept a risk until a date, add it to `docs/audit-exceptions.json`",
    unfixable: "npm lists these advisories for packages `main` installs, and the hourly job couldn't fix them, usually because no patched release exists:",
    unfixableNext: "Replace or remove the package, or accept the risk until a date with an entry in `docs/audit-exceptions.json`.",
  },
}

export async function main(argv, ecosystem = npm) {
  const value = (name) => argv[argv.indexOf(name) + 1]
  const [repo, dir, apply] = [value("--repo"), resolve(value("--dir")), argv.includes("--apply")]
  const git = (...args) => run("git", args, { cwd: dir }).trim()
  const { words } = ecosystem
  const openIn = (folder) => ecosystem.audit(folder, dir)
  const mergeWhenGreen = (url, title) => run("gh", ["pr", "merge", url, "--auto", "--subject", title, "--body", words.commit])

  const open = await openIn(dir)
  console.log(`${repo}: ${open.length} ${words.found(open.length)} on main${open.map(({ name, version, severity, url }) => `\n- ${name}${version ? ` ${version}` : ""}${severity ? `, ${severity}` : ""}: ${url}`).join("")}`)
  const prs = lockfilePullRequests(repo, ecosystem.isLock)
  const mine = (pr) => isOurs(pr, ecosystem)
  const ours = prs.filter(mine).sort((a, b) => b.number - a.number)
  if (open.length === 0) {
    if (apply) closeOurs(repo, ours, `\`main\` has none of the ${words.advisories} left for this to fix.`)
    reportUnfixable(repo, [], apply, ecosystem)
    return
  }
  const { rest, fixing } = await notBeingFixed(repo, [...ours, ...prs.filter((pr) => !mine(pr))].filter((pr) => willMerge(pr, ecosystem)), open, ecosystem.files(dir), openIn, dir)
  const keepOurs = () => {
    // One that was set to merge before and isn't now was held by a person or dropped by the queue.
    for (const pr of fixing.filter((each) => mine(each) && !each.autoMergeRequest && each.timelineItems.nodes.length === 0)) mergeWhenGreen(pr.url, pr.title)
    closeOurs(repo, ours.filter((pr) => !fixing.includes(pr)), "`main` or another pull request already fixes what this did.")
  }
  if (rest.length === 0 && apply) return keepOurs()

  const left = await ecosystem.fix(dir, openIn)
  const fixed = fixedIn(open, left)
  reportUnfixable(repo, rest.filter((advisory) => !fixed.includes(advisory)), apply, ecosystem)
  if (apply && !fixed.some((advisory) => rest.includes(advisory))) return keepOurs()
  if (fixed.length === 0) return

  const moved = ecosystem.moved(fixed, left, dir)
  const text = pullRequestText(fixed, left, moved, ours.filter((pr) => !pr.isInMergeQueue && pushedTo(pr)), ecosystem)
  // Named for the fix and for main's commit, so a replacement never writes over a branch somebody has pushed to.
  const branch = `${ecosystem.branchPrefix}${createHash("sha256").update([...moved.installs, ...(moved.drops ?? []).map((each) => `drop ${each}`)].join("\n")).digest("hex").slice(0, 10)}-${git("rev-parse", "--short=10", "HEAD")}`
  if (existsSync(join(dir, "changes", "README.md"))) writeFileSync(join(dir, "changes", `${branch.replaceAll("/", "-")}.md`), text.note)
  console.log(`${text.title}\n${git("diff", "--stat")}\n${git("diff", "--", ...ecosystem.files(dir).slice(0, 1))}`)
  if (!apply) return

  git("switch", "-q", "-c", branch)
  git("add", "-A")
  git("commit", "-q", "-m", text.title)
  git("push", "-q", "origin", `HEAD:refs/heads/${branch}`)
  const bodyFile = join(mkdtempSync(join(tmpdir(), "advisories-")), "body.md")
  writeFileSync(bodyFile, text.body)
  const url = run("gh", ["pr", "create", "-R", repo, "--base", "main", "--head", branch, "--title", text.title, "--body-file", bodyFile]).trim()
  mergeWhenGreen(url, text.title)
  closeOurs(repo, ours, `Replaced by ${url}.`)
  console.log(`Opened ${url}`)
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) await main(process.argv.slice(2))
