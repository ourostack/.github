"""certificates.py <answer> <file>: says whether gh can check GitHub's certificate against this file by itself. The updater runs it.

On a Mac, gh leaves that check to macOS, which on a full Mac can take longer than the 10 seconds gh waits. With SSL_CERT_FILE it checks
against a file instead, but then it trusts nobody else. A company that inspects traffic puts a certificate of its own in the keychain,
and there gh would refuse every connection. So the answer is the file's name while the file is all gh needs, and is taken away when it
isn't. When something couldn't be found out, as without a network, the answer stays as old as it was, and gh believes it for two hours.
"""
import os, subprocess, sys, tempfile

API = os.environ.get("GH_CACHE_API", "https://api.github.com")  # the tests put their own server here
SECONDS = 60  # launchd starts no second updater while one runs, so one that hung here would be the last


def ask(*command, **env):
    """Whether it worked, and what it said. It writes to a file, so nothing it leaves running can keep this waiting."""
    with tempfile.TemporaryFile() as said:
        try:
            code = subprocess.run(command, env={**os.environ, **env}, stdin=subprocess.DEVNULL, stdout=said, stderr=said, timeout=SECONDS).returncode
        except (OSError, subprocess.TimeoutExpired):
            return False, ""
        said.seek(0)
        return code == 0, said.read().decode("utf-8", "replace")


def enough(file, gh):
    """True when the file is all gh needs, False when it isn't, None when that couldn't be found out."""
    if not os.path.isfile(file):
        return False
    # Whom this user trusts or distrusts besides Apple's own list, and then whom the whole Mac does. It counts before anybody meets such
    # a certificate: a laptop may be at home now and in the office an hour later, and what gh starts may reach other sites than GitHub.
    settings = [ask("security", "dump-trust-settings"), ask("security", "dump-trust-settings", "-d")]
    if any(some for some, _ in settings):
        return False
    if not all("No Trust Settings" in said for _, said in settings):
        return None
    # The real gh, because Apple's curl, openssl and Python ask macOS after all when the file isn't enough. The question isn't counted,
    # and a header in place of the sign-in keeps gh from opening the keychain for it.
    worked, said = ask(gh, "api", "--hostname", "github.com", "-H", "Authorization: none", API + "/rate_limit", GH_TOKEN="none", SSL_CERT_FILE=file, GH_CACHE_OFF="1")
    if worked or "(HTTP " in said:
        return True
    return False if "x509:" in said else None


def main(answer, file):
    try:
        with open(answer) as f:
            known = f.read().strip()
    except OSError:
        known = None
    now = enough(file, os.path.join(os.path.dirname(answer), "..", "bin", "gh"))
    if now:  # written each time, because its age counts
        new = "%s.new.%d" % (answer, os.getpid())
        with open(new, "w") as f:
            f.write(file + "\n")
        os.replace(new, answer)
        if known != file:
            print("gh is told to check certificates against %s itself" % file)
    elif now is False and known is not None:
        os.unlink(answer)
        print("gh leaves checking certificates to macOS again, because this Mac needs more than %s" % file)


if __name__ == "__main__":
    main(sys.argv[1], sys.argv[2])
