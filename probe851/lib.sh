S="$PWD/shots"; mkdir -p "$S"
say() { echo; echo "######## $*"; }
shot() { sleep "${2:-2}"; screencapture -x "$S/$1.png" && echo "[shot $1]"; }
osa() { osascript -e "$1" 2>&1 | cut -c1-3000; }
key() { osa "tell application \"System Events\" to keystroke \"$1\" using {$2}"; }
code() { osa "tell application \"System Events\" to key code $1 $2"; }
typ() { osa "tell application \"System Events\" to keystroke \"$1\""; }
menu() { osa "tell application \"System Events\" to tell process \"Ouro MD\" to click menu item \"$2\" of menu 1 of menu bar item \"$1\" of menu bar 1"; }
wins() { osa 'tell application "System Events" to tell process "Ouro MD" to get {name, position, size} of windows'; }
menus() { osa 'tell application "System Events" to tell process "Ouro MD"
set out to ""
repeat with b in menu bar items of menu bar 1
set out to out & linefeed & "== " & (name of b)
repeat with m in menu items of menu 1 of b
try
set out to out & linefeed & "   " & (name of m) & " [" & (enabled of m) & "]"
end try
end repeat
end repeat
return out
end tell'; }
tree() { osa 'tell application "System Events" to tell process "Ouro MD"
set out to ""
repeat with e in entire contents of front window
try
set out to out & (role description of e) & " | " & (name of e) & " | " & (description of e) & linefeed
end try
end repeat
return out
end tell'; }
