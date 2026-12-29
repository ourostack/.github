#!/usr/bin/python3
"""Puts Claude's sign-in on this Mac in ~/.claude/.credentials.json, which only this account can read, so Claude works while the login
keychain is locked. claude-from-file runs it whenever that file is missing.

cswap keeps the account in use in the keychain, and updates the file on each switch once there is one. Claude moves the file into a
keychain item of its own when it saves something, such as an MCP server's sign-in, and from then on wouldn't see a switch. So this
takes the account from cswap's item and what isn't an account's from Claude's own, and removes Claude's own. An account that renews stays
in the keychain: only one copy of its sign-in can be the current one.
No sign-in is printed. Exit: 0 the file is there; 1 it couldn't be made, and Claude can still use the keychain.
"""
import fcntl, hashlib, json, os, subprocess, sys, tempfile, unicodedata

HOME = os.path.expanduser("~/.claude")
FILE = os.path.join(HOME, ".credentials.json")
CSWAPS = "Claude Code-credentials"
# Claude's name for the item, when CLAUDE_SECURESTORAGE_CONFIG_DIR is this folder.
CLAUDES = CSWAPS + "-" + hashlib.sha256(unicodedata.normalize("NFC", HOME).encode()).hexdigest()[:8]
SHARED = ("mcpOAuth", "mcpOAuthClientConfig", "mcpXaaIdp", "mcpXaaIdpConfig", "pluginSecrets", "keychainOverflow")  # as cswap has it
USER = os.environ.get("USER") or os.getlogin()


def security(*args):
    # Python ends the process when the time is up, so none is left behind.
    return subprocess.run(["/usr/bin/security", *args], capture_output=True, text=True, timeout=30, stdin=subprocess.DEVNULL)


def item(service):
    r = security("find-generic-password", "-s", service, "-a", USER, "-w")
    if r.returncode == 44:
        return {}
    if r.returncode:
        raise RuntimeError(f"security said {r.returncode}")
    return json.loads(r.stdout)


def main():
    found = item(CSWAPS), item(CLAUDES)
    while True:
        account, rest = found[0].get("claudeAiOauth"), found[1]
        if not account:
            raise RuntimeError("there's no Claude account in the keychain")
        if account.get("refreshToken"):
            raise RuntimeError("this account's sign-in renews, so it stays there")
        fd, name = tempfile.mkstemp(dir=HOME, prefix=".credentials.")  # 0600
        with os.fdopen(fd, "w") as f:
            json.dump({**{k: rest[k] for k in SHARED if k in rest}, "claudeAiOauth": account}, f)
            f.flush()
            os.fsync(f.fileno())
        os.replace(name, FILE)
        # A switch between the read and the write found no file to update. From here on there is one.
        now = item(CSWAPS), item(CLAUDES)
        if now == found:
            break
        found = now
    if rest:
        security("delete-generic-password", "-s", CLAUDES, "-a", USER)


with open(os.path.join(HOME, ".signin-to-file.lock"), "a") as lock:
    fcntl.flock(lock, fcntl.LOCK_EX)  # several lanes can start at once
    if not os.path.exists(FILE):
        try:
            main()
        except (RuntimeError, ValueError, subprocess.TimeoutExpired) as e:
            if os.path.exists(FILE):  # written before a switch to an account that can't be in it
                os.unlink(FILE)
            why = "it didn't answer in 30 seconds. Is it locked?" if isinstance(e, subprocess.TimeoutExpired) else "a sign-in there can't be read" if isinstance(e, ValueError) else e
            print(f"Claude's sign-in isn't in its file, and couldn't be taken from the keychain: {why}", file=sys.stderr)
            sys.exit(1)
