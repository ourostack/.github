// Passes waiting.jq to the real gh.exe as one argument, from Node, PowerShell 7 and Windows PowerShell 5.1, with either kind of line
// end, and compares every note with waiting.json. The issues come from a server in here, so it needs no sign-in.
import { execFile } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);
const cases = JSON.parse(readFileSync(new URL("waiting.json", import.meta.url), "utf8"));
const text = readFileSync(new URL("../waiting.jq", import.meta.url), "utf8").replaceAll("\r\n", "\n");
const folder = mkdtempSync(join(tmpdir(), "waiting-"));
const server = createServer((request, response) => {
  response.setHeader("Content-Type", "application/json; charset=utf-8");
  response.end(JSON.stringify(cases[request.url.slice(1)].issue));
});
await new Promise((listening) => server.listen(0, "127.0.0.1", listening));
const address = `http://127.0.0.1:${server.address().port}`;
const env = { ...process.env, GH_TOKEN: "made-up", GH_CONFIG_DIR: folder, ADDRESS: address, CASES: new URL("waiting.json", import.meta.url).pathname.slice(1) };
delete env.WAITING_UNREAD;

// PowerShell gives a program's output as lines, so each note is put together again from those.
const script = join(folder, "ask.ps1");
writeFileSync(script, String.raw`param($File, $Escape)
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding $false
$text = Get-Content -Raw -LiteralPath $File
if ($Escape -eq 'yes') { $text = $text -replace '(\\*)"', '$1$1\"' }
$cases = Get-Content -Raw -LiteralPath $env:CASES | ConvertFrom-Json
$notes = @(for ($i = 0; $i -lt $cases.Count; $i++) {
  if ($cases[$i].unread) { $env:WAITING_UNREAD = '1' } else { Remove-Item env:WAITING_UNREAD -ErrorAction SilentlyContinue }
  $ErrorActionPreference = 'Continue'
  $lines = @(gh.exe api "$env:ADDRESS/$i" --jq $text 2>$null)
  if ($LASTEXITCODE) { "gh ended with $LASTEXITCODE" } else { $lines -join [string][char]10 }
})
ConvertTo-Json -Compress $notes
`);

async function node(file) {
  const notes = [];
  for (const [i, { unread }] of cases.entries()) {
    const { stdout } = await run("gh.exe", ["api", `${address}/${i}`, "--jq", readFileSync(file, "utf8")], { env: unread ? { ...env, WAITING_UNREAD: "1" } : env });
    notes.push(stdout.replace(/\n$/, ""));
  }
  return notes;
}
const powershell = (program, escape) => async (file) => {
  const { stdout } = await run(program, ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", script, file, escape], { env });
  return JSON.parse(stdout);
};

const ways = [
  ["Node", node, true],
  ["PowerShell 7", powershell("pwsh.exe", "no"), true],
  ["Windows PowerShell 5.1, with the quotes escaped", powershell("powershell.exe", "yes"), true],
  ["Windows PowerShell 5.1, with the text as it is", powershell("powershell.exe", "no"), false], // only to see that the escaping is still needed
];
for (const [ends, form] of [["LF", text], ["CRLF", text.replaceAll("\n", "\r\n")]]) {
  const file = join(folder, `${ends}.jq`);
  writeFileSync(file, form);
  for (const [name, way, required] of ways) {
    let wrong;
    try {
      const notes = await way(file);
      wrong = cases.flatMap(({ name, note }, i) => (notes[i] === note ? [] : [`${name}\n  expected ${JSON.stringify(note)}\n  got      ${JSON.stringify(notes[i])}`]));
    } catch (error) {
      wrong = [String(error.stderr || error)];
    }
    console.log(`${wrong.length ? "differs" : "ok     "} ${name}, ${ends}: ${cases.length - Math.min(wrong.length, cases.length)} of ${cases.length} notes`);
    if (wrong.length) console.log((required ? wrong : wrong.slice(0, 1)).join("\n"));
    if (wrong.length && required) process.exitCode = 1;
  }
}
server.close();
server.closeAllConnections();
