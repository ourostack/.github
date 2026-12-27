. probe851/lib.sh
sw_vers; system_profiler SPDisplaysDataType | grep -i resol
W="$HOME/Documents/garden"; mkdir -p "$W/notes"
cat > "$W/plan.md" <<'M'
# Plan: move the seed library online

Sam asked for a page where neighbours can see which seeds are left and reserve a packet. This is what I plan to build and in what order.

## What people will be able to do

| Person | Can do | When |
| --- | --- | --- |
| Neighbour | See which packets are left | First week |
| Neighbour | Reserve up to three packets | Second week |
| Volunteer | Mark a packet as picked up | Second week |

## Steps

- [x] List every packet in one spreadsheet
- [ ] Build the page that shows what is left
- [ ] Let people reserve a packet
- [ ] Email a reminder the day before pickup

## How a reservation works

```mermaid
flowchart LR
  A[Pick a packet] --> B{Any left?}
  B -->|Yes| C[Reserve it]
  B -->|No| D[Join the waiting list]
```

The page keeps a packet for seven days. After that it goes back on the shelf.[^1]

```js
const daysLeft = (reservedAt) => 7 - Math.floor((Date.now() - reservedAt) / 86400000);
```

> **Question for Sam:** should a volunteer be able to keep a packet for longer?

See [the notes](notes/questions.md) and <https://example.com/seeds>.

## Risks

1. Two people could reserve the last packet at the same moment.
2. Reminders could end up in spam.

[^1]: Seven days is what the paper list uses today.
M
printf '# Questions\n\n- Who prints the seed labels?\n- Where do returned seeds go?\n' > "$W/notes/questions.md"

say "1 install"
curl -fsSL https://ouroboros.bot/ouro-md-install.sh | bash; echo "[exit $?]"
APP="/Applications/Ouro MD.app"
defaults read "$APP/Contents/Info.plist" CFBundleShortVersionString
tail -5 ~/.zshrc
shot 01-first-open 6; wins

say "2 open the plan the way the installer says"
cd "$W"; zsh -ic 'md plan.md'; echo "[exit $?]"
shot 02-plan 5; wins; menus
code 121; shot 03-plan-page-down 1
code 121; shot 04-plan-page-down 1

say "3 sidebar, outline, files, find, search"
key l "shift down, command down"; shot 05-sidebar
key 1 "control down, command down"; shot 06-outline
key 3 "control down, command down"; shot 07-files
key f "command down"; sleep 1; typ "packet"; shot 08-find
code 53; key f "shift down, command down"; sleep 1; typ "labels"; shot 09-folder-search 3
code 53; key l "shift down, command down"; shot 10-sidebar-closed

say "4 an agent edits the open file"
code 126 "using command down"; sleep 1
python3 - <<'P'
p='plan.md'; s=open(p).read()
s=s.replace("Reserve up to three packets | Second week","Reserve up to five packets | Second week")
s=s.replace("- [ ] Build the page that shows what is left","- [x] Build the page that shows what is left")
s=s.replace("The page keeps a packet for seven days.","The page keeps a packet for ten days.")
s=s.replace("2. Reminders could end up in spam.\n","2. Reminders could end up in spam.\n3. A packet could be marked as picked up by mistake.\n")
open(p,'w').write(s)
P
shot 11-agent-edit 3; menus | sed -n '/== View/,/== Window/p'
for i in 1 2 3 4 5; do osa 'tell application "System Events" to tell process "Ouro MD"
repeat with b in menu bar items of menu bar 1
repeat with m in menu items of menu 1 of b
try
if name of m starts with "Next Change" then
click m
return "clicked " & (name of m)
end if
end try
end repeat
end repeat
return "no Next Change item"
end tell'; shot "12-next-$i" 1; done
tree | head -80

say "5 answer the question, then the agent edits again"
osa 'tell application "System Events" to tell process "Ouro MD" to set frontmost to true'
code 125 "using command down"; sleep 1; code 36; code 36; typ "Sam: ten days is fine. Ask Robin about the labels."
shot 13-typed 1; sleep 3; tail -5 plan.md
python3 - <<'P'
p='plan.md'; s=open(p).read()
s=s.replace("Two people could reserve","Two neighbours could reserve")
open(p,'w').write(s)
P
shot 14-agent-edit-after-typing 3; tail -6 plan.md

say "6 PDF"
key p "command down"; shot 15-print 4; wins; tree | head -120
code 53; sleep 1
osa 'tell application "System Events" to tell process "Ouro MD" to get name of menu items of menu 1 of menu item "Export" of menu 1 of menu bar item "File" of menu bar 1'
osa 'tell application "System Events" to tell process "Ouro MD" to click (first menu item of menu 1 of menu item "Export" of menu 1 of menu bar item "File" of menu bar 1 whose name starts with "PDF")'
shot 16-export-pdf 4; wins
code 36; shot 17-export-return 3; code 36; shot 18-export-saved 4
ls -la "$W" ~/Documents ~/Desktop ~/Downloads; find ~ -name '*.pdf' -newer "$W/notes/questions.md" -maxdepth 4 2>/dev/null

say "7 agent doors"
B="$APP/Contents/MacOS/ouro-md"
"$B" --help; echo "[exit $?]"
"$B" --render plan.md > "$S/plan.html"; echo "[exit $?]"; wc -c "$S/plan.html"
"$B" --render nothere.md; echo "[exit $?]"
printf '%s\n' '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"t","version":"1"}}}' '{"jsonrpc":"2.0","method":"notifications/initialized"}' '{"jsonrpc":"2.0","id":2,"method":"tools/list"}' > /tmp/in
(cat /tmp/in; sleep 3) | "$B" --mcp --root "$W" | cut -c1-9000; echo "[exit $?]"
cp plan.md "$S/plan-after.md"
