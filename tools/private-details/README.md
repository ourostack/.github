# private-details

Fails a pull request that holds what looks like a real phone number or a real place's coordinates. Every repository calls it with the workflow at the top of [`private-details-pr.yml`](../../.github/workflows/private-details-pr.yml); nothing is copied.

**Use made-up values in tests, examples and descriptions, always, whether or not the check would notice.** For phone numbers, use 555 as the area code or exchange. For places, use a pair from [`made-up.txt`](made-up.txt), or add one there that is nobody's.

It checks the title, description, added lines and commit messages, and runs again when the title or description is edited. In a merge queue it also checks each pull request ahead that isn't on the branch yet, one by one, so a later one can't hide what an earlier one adds. It names the file and line, never the value. If it can't finish, it fails.

## A pass does not mean there is no private detail

It can't see:

- **A place written as a name**, such as "in Springfield" or "home until Friday".
- **Ten digits with no punctuation** on a line that doesn't mention a phone, a message or a call. Most of those are ids.
- **Coordinates with fewer than four decimals** on a line that doesn't mention a location. Most of those are measurements.
- **Lines that were already there.** Run `node tools/private-details/check.mjs --tree` in a repository to check all of it.
- **Images, drawings (`.svg`), lock files and old revisions of a description.**

Tests: `bash tools/private-details/test/run.sh`
