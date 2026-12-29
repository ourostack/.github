#!/bin/bash
# Dummy items in a throwaway account's locked keychain. Which places can gh and Claude keep a sign-in without asking for it?
set -u
GH=$(command -v gh); $GH --version | head -1; claude --version; sw_vers -productVersion
export T=$TOK; unset GH_TOKEN GITHUB_TOKEN TOK
KC=$HOME/Library/Keychains/probe.keychain-db
security create-keychain -p right "$KC"; security list-keychains -d user -s "$KC"; security default-keychain -d user -s "$KC"; security unlock-keychain -p right "$KC"
CRED='{"claudeAiOauth":{"accessToken":"sk-ant-oat01-dummy","refreshToken":"","expiresAt":4102444800000,"scopes":["user:inference"],"subscriptionType":"max"}}'
run(){ # name, seconds, command...
  local n=$1 s=$2; shift 2; local b=$(date +%s) out rc
  out=$(perl -e 'alarm shift; exec @ARGV' "$s" "$@" </dev/null 2>&1); rc=$?
  out=${out//$T/<token>}
  echo "[$n] rc=$rc $(( $(date +%s)-b ))s security-left=$(pgrep -x security | wc -l | tr -d ' ') prompt=$(pgrep -x SecurityAgent | wc -l | tr -d ' ') :: $(tr '\n' ' ' <<<"$out" | cut -c1-260)"
  pkill -9 -x security; sudo pkill -9 -x SecurityAgent; sleep 1; }
hosts(){ export GH_CONFIG_DIR=$HOME/c-$1; mkdir -p "$GH_CONFIG_DIR"; cat > "$GH_CONFIG_DIR/hosts.yml"; }
host_none(){ hosts none <<<$'github.com:\n    git_protocol: https\n    users:\n        probe:\n    user: probe'; }
host_file(){ hosts file <<<"github.com:
    git_protocol: https
    users:
        probe:
            oauth_token: $T
    user: probe
    oauth_token: $T"; }
host_renew(){ hosts renew <<<"github.com:
    git_protocol: https
    users:
        probe:
            refreshable_oauth_token:
                access_token: $T
                refresh_token: ghr_dummy
                expires_in: \"28800\"
                expires_at: \"2099-01-01T00:00:00Z\"
    user: probe"; }
API="$GH api repos/ourostack/.github --jq .full_name"
CL="claude -p hi --model haiku --strict-mcp-config"
items(){ security add-generic-password -U -A -a probe -s gh:github.com -w "$T" "$KC"; security add-generic-password -U -A -a "$USER" -s "Claude Code-credentials" -w "$CRED" "$KC"; }
noitems(){ security delete-generic-password -s gh:github.com "$KC" >/dev/null 2>&1; security delete-generic-password -s "Claude Code-credentials" "$KC" >/dev/null 2>&1; }
gh_all(){ host_none; run "$1 gh keychain-only" 75 $API; host_file; run "$1 gh token-in-file" 75 $API; host_renew; run "$1 gh renewable-in-file" 200 $API; }
F=$HOME/.claude; S=$HOME/claude-signin
cl_all(){ mkdir -p $F $S; rm -f $F/.credentials.json
  run "$1 claude keychain-only" 100 $CL
  (umask 077; echo "$CRED" > $F/.credentials.json); run "$1 claude keychain+file" 100 $CL
  cp $F/.credentials.json $S/; rm -f $F/.credentials.json
  run "$1 claude own-folder-file" 100 env CLAUDE_SECURESTORAGE_CONFIG_DIR=$S $CL
  run "$1 claude env-token" 100 env CLAUDE_CODE_OAUTH_TOKEN=sk-ant-oat01-dummy $CL; }
items; gh_all "OPEN,items"; cl_all "OPEN,items"
security lock-keychain "$KC"; gh_all "LOCKED,items"; cl_all "LOCKED,items"
security unlock-keychain -p right "$KC"; noitems; security lock-keychain "$KC"; gh_all "LOCKED,no-items"; cl_all "LOCKED,no-items"
security unlock-keychain -p right "$KC"; items; echo "freezing securityd"; sudo pkill -STOP -x securityd; ps -axo stat,comm | grep -w securityd
gh_all "FROZEN"; cl_all "FROZEN"
sudo pkill -CONT -x securityd
