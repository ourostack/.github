// Runs start.mjs until `work serve` has opened one stand-in agent, and checks that the agent got the whole brief. See dev-box-test.yml.
import assert from "node:assert/strict"
import { spawn, spawnSync } from "node:child_process"
import { existsSync, readFileSync, writeFileSync } from "node:fs"
import path from "node:path"

const home = process.env.DEV_BOX_WORK_HOME
const got = path.join(home, "got.txt")
const agent = path.join(home, "agent.mjs")
writeFileSync(agent, `import { writeFileSync } from "node:fs"; writeFileSync(${JSON.stringify(got)}, process.argv[2]); setTimeout(() => {}, 600_000)`)
writeFileSync(path.join(home, "box.json"), JSON.stringify({ issues: "repo:ourostack/desk repo:ourostack/ouroboros", agent: [process.execPath, agent, "{brief}"], claim: [process.execPath, "-e", ""], room: [process.execPath, "-e", ""] }))
const box = spawn(process.execPath, ["tools/dev-box/start.mjs"], { stdio: "inherit" })
const until = Date.now() + 240_000
while (!existsSync(got) && box.exitCode === null && Date.now() < until) await new Promise((resolve) => setTimeout(resolve, 1000))
if (process.platform === "win32") spawnSync("taskkill", ["/pid", String(box.pid), "/t", "/f"])
else box.kill()
assert.ok(existsSync(got), "no agent was opened in four minutes")
const brief = readFileSync(got, "utf8")
assert.match(brief, /^Your one piece of work is ourostack\/[\w.-]+#\d+\./u)
assert.ok(brief.replaceAll("\r\n", "\n").trimEnd().endsWith("delete the checkouts in this session's folder."), "the brief was cut off")
process.exit(0)
