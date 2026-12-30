#!/bin/bash
# gh and Claude keep working while the login keychain is locked: setup/gh-signin-to-file.py, laptop/claude-from-file, claude-signin-to-file.py.
# Needs a Mac with gh, claude and cswap. Everything is made up and in a throwaway home with its own keychain; nothing real is read.
set -u
[ "${RUNNER_ENVIRONMENT:-}" = github-hosted ] || { echo "Run it on a hosted Mac: it makes and locks keychains" >&2; exit 2; }
KIT=$(cd "$(dirname "$0")/../laptop" && pwd)
REALHOME=$HOME; before=$(security default-keychain -d user)
T=$(mktemp -d); export HOME=$T/h USER=probe575 LOGNAME=probe575
mkdir -p "$HOME/Library/Preferences" "$HOME/Library/Keychains" "$HOME/.config/gh" "$HOME/.claude"
unset GH_TOKEN GITHUB_TOKEN GH_CONFIG_DIR XDG_CONFIG_HOME XDG_STATE_HOME CLAUDE_CONFIG_DIR CLAUDE_SECURESTORAGE_CONFIG_DIR CLAUDE_CODE_OAUTH_TOKEN ANTHROPIC_API_KEY
KC=$HOME/Library/Keychains/login.keychain-db; bad=0
security create-keychain -p right "$KC"; security list-keychains -d user -s "$KC"; security default-keychain -d user -s "$KC"; security set-keychain-settings "$KC"
[ "$(HOME=$REALHOME security default-keychain -d user)" = "$before" ] || { echo "FAIL a throwaway home changed the real default keychain"; HOME=$REALHOME security default-keychain -d user -s "$(tr -d ' "' <<<"$before")"; exit 1; }
lock(){ security lock-keychain "$KC"; }; open_it(){ security unlock-keychain -p right "$KC"; }
ok(){ if eval "$2"; then echo "ok   $1"; else echo "FAIL $1"; bad=1; fi; }
left(){ ps -axo command= | grep -E '^(/usr/bin/)?security .*(575|gh:|Claude Code)' | grep -c .; }
quick(){ local b=$SECONDS; out=$(perl -e 'alarm shift; exec @ARGV' 45 "$@" </dev/null 2>&1); rc=$?; took=$((SECONDS-b)); }
item(){ security find-generic-password -s "$1" ${2+-a "$2"} "$KC" >/dev/null 2>&1; }

cat > "$T/fake.py" <<'P'
import http.server, json, os, socketserver, sys, threading
T = sys.argv[1]; who = {"tok-alice": "alice575", "tok-bob": "bob575", "tok-new": "alice575"}
class H(http.server.BaseHTTPRequestHandler):
    def address_string(self): return "-"
    def log_message(self, *a): pass
    def say(self, code, body, **h):
        b = json.dumps(body).encode(); self.send_response(code)
        for k, v in {"Content-Type": "application/json", "Content-Length": str(len(b)), "X-Oauth-Scopes": "repo, read:org, gist", **h}.items(): self.send_header(k, v)
        self.end_headers(); self.wfile.write(b)
    def do(self):
        body = self.rfile.read(int(self.headers.get("Content-Length") or 0)).decode()
        tok = (self.headers.get("Authorization") or "").split(" ")[-1]
        with open(f"{T}/log", "a") as f: f.write(f"{self.command} {self.path} {tok}\n")
        if self.path.endswith("/login/oauth/access_token"):
            return self.say(200, {"access_token": "tok-new", "refresh_token": "ref-new", "expires_in": 28800, "refresh_token_expires_in": 15897600, "token_type": "bearer"} if "ref-old" in body else {"error": "bad_refresh_token"})
        if "/v1/" in self.path or self.path.startswith("/api/"): return self.say(400, {"type": "error", "error": {"type": "invalid_request_error", "message": "made-up service"}})
        if os.path.exists(f"{T}/refuse") or tok not in who: return self.say(401, {"message": "Bad credentials"})
        ends = {"GitHub-Authentication-Token-Expiration": "2026-12-29 17:38:46 UTC"} if os.path.exists(f"{T}/ends") else {}
        self.say(200, {"data": {"viewer": {"login": who[tok]}}} if "graphql" in self.path else {"login": who[tok]}, **ends)
    do_GET = do_POST = do_HEAD = do
class U(socketserver.ThreadingMixIn, socketserver.UnixStreamServer): daemon_threads = True
threading.Thread(target=U(f"{T}/s", H).serve_forever, daemon=True).start()
s = http.server.ThreadingHTTPServer(("127.0.0.1", 0), H)
open(f"{T}/port", "w").write(str(s.server_port)); s.serve_forever()
P
python3 "$T/fake.py" "$T" & fake=$!
trap 'kill $fake 2>/dev/null; HOME=$REALHOME; security delete-keychain "$KC" 2>/dev/null; rm -rf "$T"' EXIT
for i in 1 2 3 4 5 6 7 8 9 10; do [ -s "$T/port" ] && break; sleep 1; done

echo "== gh, a sign-in that doesn't end, two accounts"
echo "http_unix_socket: $T/s" > "$HOME/.config/gh/config.yml"; Y=$HOME/.config/gh/hosts.yml
for a in alice bob; do echo "tok-$a" | gh auth login --with-token --hostname github.com || bad=1; done
ok "gh put them in the keychain" 'item gh:github.com alice575 && item gh:github.com bob575 && ! grep -q tok- "$Y"'
cp "$Y" "$T/y"; touch "$T/refuse"; python3 "$KIT/../setup/gh-signin-to-file.py"; r=$?; rm "$T/refuse"
ok "when GitHub refuses, nothing moves" '[ $r = 1 ] && cmp -s "$Y" "$T/y" && item gh:github.com alice575 && item gh:github.com bob575'
said(){ python3 "$KIT/../setup/gh-signin-to-file.py" github.com --says "$1"; }
ok "a sign-in in the open keychain works" '[ "$(said bob575)" = works ]'
lock; quick bash "$KIT/../setup/gh-device-login.sh" github.com bob575; open_it
ok "locked: a good sign-in in there doesn't count as refused, and no new one is started ($out, ${took}s)" '[ $rc = 3 ] && [[ $out != *CODE* && $out != *NOTE* ]] && [ "$(left)" = 0 ]'
lock; cp "$Y" "$T/y"; quick python3 "$KIT/../setup/gh-signin-to-file.py"
ok "locked: with no sign-in in the file, nothing changes, and no password box (${took}s)" '[ $rc = 1 ] && [ $took -lt 30 ] && cmp -s "$Y" "$T/y" && item gh:github.com alice575 && item gh:github.com bob575 && ! pgrep -x SecurityAgent >/dev/null'; open_it
python3 "$KIT/../setup/gh-signin-to-file.py"; r=$?
ok "both moved, and nothing is left in the keychain" '[ $r = 0 ] && ! item gh:github.com && [ "$(stat -f %Lp "$Y")" = 600 ]'
lock; quick gh api user --jq .login
ok "locked: gh answers as the account in use ($out, ${took}s)" '[ "$out" = bob575 ] && [ $took -lt 15 ] && [ "$(left)" = 0 ]'
gh auth switch -u alice575 </dev/null >/dev/null 2>&1; quick gh api user --jq .login
ok "locked: gh switches accounts ($out, ${took}s)" '[ "$out" = alice575 ] && [ "$(left)" = 0 ]'
quick gh auth token -h github.com --user bob575
ok "locked: gh gives a named account's sign-in ($out, ${took}s)" '[ "$out" = tok-bob ] && [ $took -lt 15 ] && [ "$(left)" = 0 ]'
quick sh -c 'printf "protocol=https\nhost=github.com\n\n" | gh auth git-credential get'
ok "locked: Git gets one through gh (${took}s)" 'grep -q "^password=tok-" <<<"$out" && [ $took -lt 15 ] && [ "$(left)" = 0 ]'
echo "== gh, locked before the move, its old entry still there and a token in the file"
open_it; security add-generic-password -U -a bob575 -s gh:github.com -w old "$KC"; lock
quick sh -c 'printf "protocol=https\nhost=github.com\nusername=alice575\n\n" | gh auth git-credential get'
ok "locked, old entry there: Git gets one through gh (${took}s)" 'grep -q "^password=tok-" <<<"$out" && [ $took -lt 15 ] && [ "$(left)" = 0 ]'
touch "$T/ends"; quick env CLICOLOR_FORCE=1 python3 "$KIT/../setup/gh-signin-to-file.py"; rm "$T/ends"
ok "locked: the old one stays while the file's works but ends and can't renew (${took}s)" '[ $rc = 1 ] && item gh:github.com bob575'
touch "$T/refuse"; quick python3 "$KIT/../setup/gh-signin-to-file.py"; rm "$T/refuse"
ok "locked: the old one stays while GitHub refuses the file's (${took}s)" '[ $rc = 1 ] && item gh:github.com bob575'
quick python3 "$KIT/../setup/gh-signin-to-file.py"
ok "locked: the old one goes when the file's works (${took}s)" '[ $rc = 0 ] && ! item gh:github.com bob575 && [ "$(left)" = 0 ]'
quick gh auth token -h github.com --user bob575
ok "locked: then gh gives the named account's ($out, ${took}s)" '[ "$out" = tok-bob ] && [ $took -lt 15 ] && [ "$(left)" = 0 ]'
cp "$Y" "$T/y"; quick python3 "$KIT/../setup/gh-signin-to-file.py"
ok "a second run changes nothing" '[ $rc = 0 ] && cmp -s "$Y" "$T/y"'
sudo sh -c 'pkill -STOP -x securityd; sleep 170; pkill -CONT -x securityd' & frozen=$!
sleep 2; b=$SECONDS; perl -e 'alarm 160; exec @ARGV' python3 "$KIT/../setup/gh-signin-to-file.py"; r=$?; took=$((SECONDS-b)); wait $frozen
ok "when securityd is frozen, it gives up and lets go of gh's lock (${took}s)" '[ $r = 1 ] && cmp -s "$Y" "$T/y"'

echo "== gh, one account in the file and another's old entry in the keychain (arimendelow/desk#686)"
two(){ printf 'github.com:\n    git_protocol: https\n    users:\n        alice575:\n            oauth_token: %s\n        bob575:\n            oauth_token: tok-bob\n    user: bob575\n    oauth_token: tok-bob\n' "$1" > "$Y"; }
put(){ security add-generic-password -U -a "$1" -s gh:github.com -w "$2" "$KC"; }
box(){ pgrep -x SecurityAgent >/dev/null; }
S=$KIT/../setup/gh-signin-to-file.py; open_it; two tok-alice; put alice575 tok-alice; lock
quick python3 "$S" github.com --says bob575
ok "locked: another account's entry makes the answer unclear, with no password box ($out, ${took}s)" '[ "$out" = unclear ] && [ $took -lt 30 ] && ! box && [ "$(left)" = 0 ]'
mkdir -p "$T/one"; printf 'github.com:\n    git_protocol: https\n    users:\n        bob575:\n            oauth_token: tok-bob\n    user: bob575\n    oauth_token: tok-bob\n' > "$T/one/hosts.yml"
quick python3 "$S" github.com --from "$T/one"
ok "locked: --from keeps the new sign-in and says GitHub wasn't asked, with no password box (${took}s)" '[ $rc = 3 ] && grep -q "bob575: {oauth_token: tok-bob}" "$Y" && [ $took -lt 30 ] && ! box && [ "$(left)" = 0 ]'
two tok-alice; quick python3 "$S" --one-line
ok "locked: --one-line needs only the account in use, so another's entry doesn't stop it (${took}s)" '[ $rc = 0 ] && grep -q "alice575: {" "$Y" && ! box && [ "$(left)" = 0 ]'
open_it; security delete-generic-password -a alice575 -s gh:github.com "$KC" >/dev/null; put "" tok-bob; lock; two tok-alice; cp "$Y" "$T/y"
quick python3 "$S" --one-line
ok "locked: --one-line stops before it writes when the account in use has an entry, with no password box (${took}s)" '[ $rc = 1 ] && cmp -s "$Y" "$T/y" && [ $took -lt 30 ] && ! box && [ "$(left)" = 0 ]'
open_it; security delete-generic-password -a "" -s gh:github.com "$KC" >/dev/null
put alice575 tok-ended; put bob575 tok-bob; python3 "$S"; r=$?
ok "open: an ended one in the keychain goes, and the file's good one stays" '[ $r = 0 ] && ! item gh:github.com && [ "$(gh auth token -u alice575)" = tok-alice ] && [ "$(gh api user --jq .login)" = bob575 ]'
two tok-dead; put alice575 tok-alice; python3 "$S"; r=$?
ok "open: a good one in the keychain takes over from an ended one in the file" '[ $r = 0 ] && ! item gh:github.com && [ "$(gh auth token -u alice575)" = tok-alice ]'
two tok-alice; sed -i '' 's/^            oauth_token: tok-alice/            refreshable_oauth_token: {access_token: tok-alice, refresh_token: ref-old, expires_at: "2099-01-01T00:00:00Z"}/' "$Y"; put alice575 tok-new; touch "$T/ends"; python3 "$S"; r=$?; rm "$T/ends"
ok "open: one that works but soon ends goes, and the file's renewing one stays" '[ $r = 0 ] && ! item gh:github.com && grep -q "alice575: {.*refresh_token: ref-old" "$Y"'
two tok-dead; put alice575 tok-ended; cp "$Y" "$T/y"; python3 "$S"; r=$?
ok "open: when neither is good, both stay" '[ $r = 1 ] && cmp -s "$Y" "$T/y" && item gh:github.com alice575'
security delete-generic-password -a alice575 -s gh:github.com "$KC" >/dev/null

echo "== gh, a sign-in that renews"
open_it; printf 'github.com:\n    git_protocol: https\n    users:\n        alice575:\n    user: alice575\n' > "$Y"
signin(){ security add-generic-password -U -a alice575 -s gh:_refreshable:github.com -w "go-keyring-base64:$(printf %s "$1" | base64)" "$KC"; }
rec='{"access_token":"tok-alice","refresh_token":"ref-old","expires_in":28800,"refresh_token_expires_in":15897600,"expires_at":"2099-01-01T00:00:00Z","refresh_token_expires_at":"2099-06-01T00:00:00Z"}'
cp "$Y" "$T/y"; signin "${rec/2099-01-01T00:00:00Z/$(date -u -v+20M +%Y-%m-%dT%H:%M:%SZ)}"; python3 "$KIT/../setup/gh-signin-to-file.py" 2>&1; r=${PIPESTATUS[0]}
ok "one about to renew isn't moved" '[ $r = 1 ] && item gh:_refreshable:github.com && cmp -s "$Y" "$T/y"'
signin "$rec"
ok "gh reads it from the keychain" '[ "$(gh api user --jq .login)" = alice575 ]'
python3 "$KIT/../setup/gh-signin-to-file.py"; r=$?
ok "it moved" '[ $r = 0 ] && ! item gh:_refreshable:github.com && grep -q ref-old "$Y"'
hides(){ ! sed -E 's/(oauth_token: ).*/\1<hidden>/' "$Y" | grep -qE 'tok-|ref-'; }
ok "the usual filter hides every token in it" hides
lock; quick gh api user --jq .login
ok "locked: gh answers ($out, ${took}s)" '[ "$out" = alice575 ] && [ $took -lt 15 ] && [ "$(left)" = 0 ]'
sed -i '' 's/2099-01-01/2020-01-01/' "$Y"
python3 -c 'import fcntl,sys,time; f=open(sys.argv[1],"a"); fcntl.flock(f,2); print("held",flush=True); time.sleep(8)' "$HOME/.local/state/gh/refresh.lock" > "$T/held" & while [ ! -s "$T/held" ]; do sleep 0.2; done
quick gh api user --jq .login; wait $!
ok "locked: gh renews it into the file, and waits for the lock the move holds ($out, ${took}s)" '[ "$out" = alice575 ] && grep -q ref-new "$Y" && ! grep -q ref-old "$Y" && [ $took -ge 5 ] && [ "$(left)" = 0 ]'
ok "the usual filter still hides every token after a renewal" hides

echo "== gh, a new account on a new Mac"
mkdir -p "$T/flow"; printf 'github.com:\n    git_protocol: https\n    users:\n        bob575:\n            oauth_token: tok-bob\n    user: bob575\n    oauth_token: tok-bob\n' > "$T/flow/hosts.yml"
python3 "$KIT/../setup/gh-signin-to-file.py" github.com --from "$T/flow"; python3 "$KIT/../setup/gh-signin-to-file.py" github.com --from "$T/flow"
ok "it's added, and the one in use stays" '[ "$(gh auth token -u bob575)" = tok-bob ] && [ "$(gh api user --jq .login)" = alice575 ] && [ "$(grep -c bob575: "$Y")" = 1 ]'
rm "$Y"; python3 "$KIT/../setup/gh-signin-to-file.py" github.com --from "$T/flow"
ok "it's the first one there" '[ "$(gh api user --jq .login)" = bob575 ] && [ "$(stat -f %Lp "$Y")" = 600 ]'

echo "== Claude"
open_it; bash "$KIT/claude-signin.sh"; bash "$KIT/claude-signin.sh"
ok "a new shell finds it first, and the line is there once" '[ "$(zsh -ic "whence -p claude" 2>/dev/null)" = "$HOME/.local/share/claude-signin/bin/claude" ] && [ "$(grep -c claude-signin/bin "$HOME/.zshrc")" = 1 ]'
export PATH="$HOME/.local/share/claude-signin/bin:$PATH" ANTHROPIC_BASE_URL="http://127.0.0.1:$(cat "$T/port")" DISABLE_AUTOUPDATER=1 CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1
C=$HOME/.claude/.credentials.json; OWN="Claude Code-credentials-$(printf %s "$HOME/.claude" | shasum -a 256 | cut -c1-8)"
for a in anna bert; do echo "sk-ant-oat01-$a$(printf 'x%.0s' {1..80})" | cswap add-token - --email "$a@example.com" </dev/stdin 2>&1 | tail -1; done
ask(){ : > "$T/log"; quick "${1:-claude}" -p hi --model haiku --strict-mcp-config --mcp-config '{"mcpServers":{}}'; used=$(grep -o 'v1/messages.* sk-ant-oat01-[a-z]*' "$T/log" | sed 's/.*oat01-//; s/x*$//' | sort -u | tr '\n' ' '); used=${used% }; }
cswap switch 1 >/dev/null 2>&1; ask
ok "the first start makes the file ($used, ${took}s)" '[ -s "$C" ] && [ "$(stat -f %Lp "$C")" = 600 ] && [ "$used" = anna ]'; [ "$used" = anna ] || echo "$out" | head -5
lock; ask
ok "locked: Claude starts ($used, ${took}s)" '[ "$used" = anna ] && [ $took -lt 30 ] && [ "$(left)" = 0 ]'
real=$(PATH=${PATH#"$HOME/.local/share/claude-signin/bin:"} command -v claude); ln -sf "$real" "$HOME/.local/bin/claude"; P=$PATH PATH=/usr/bin:/bin:$(dirname "$(command -v node)"); ask "$HOME/.local/bin/claude-headless"; PATH=$P
ok "locked: claude-headless answers with a daemon's PATH ($used, ${took}s)" '[ "$used" = anna ] && [ $took -lt 30 ] && [ "$(left)" = 0 ]'
open_it; CLAUDE_SECURESTORAGE_CONFIG_DIR=$HOME/.claude cswap switch 2 >/dev/null 2>&1; ask
ok "a switch from inside Claude reaches the file and the keychain ($used)" '[ "$used" = bert ] && security find-generic-password -s "Claude Code-credentials" -a "$USER" -w "$KC" | grep -q bert'
MCP_CLIENT_SECRET=hush claude mcp add --scope user --transport http --client-id c1 --client-secret made-up http://127.0.0.1:9/mcp </dev/null 2>&1 | tail -1
echo "     after Claude saved an MCP secret: file $([ -s "$C" ] && echo there || echo gone), Claude's own item $(item "$OWN" && echo there || echo absent)"
cswap switch 1 >/dev/null 2>&1; ask
ok "and a switch after that still counts ($used)" '[ "$used" = anna ]'
ok "the MCP secret is still there" 'grep -q hush "$C"'
mv "$C" "$T/c"; was=$(security find-generic-password -s "Claude Code-credentials" -a "$USER" -w "$KC")
security add-generic-password -U -s "Claude Code-credentials" -a "$USER" -w '{"claudeAiOauth":{"accessToken":"a","refreshToken":"r"}}' "$KC"
python3 "$KIT/claude-signin-to-file.py"; r=$?
ok "an account that renews stays in the keychain" '[ $r = 1 ] && [ ! -e "$C" ]'
security add-generic-password -U -s "Claude Code-credentials" -a "$USER" -w "$was" "$KC"; mv "$T/c" "$C"
lock; ask
ok "locked: Claude starts after all that ($used, ${took}s)" '[ "$used" = anna ] && [ $took -lt 30 ] && [ "$(left)" = 0 ]'
ok "no password box" '! pgrep -x SecurityAgent >/dev/null'
exit $bad
