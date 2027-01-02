# What the claims checks printed

Output of Slugger's runs for the change in when a claim runs out: #1517 and ourostack/desk#4915. Nothing here is code and it never merges. Each folder is one pair of commits: `.github`, then Desk.

## eaa4fb8c

.github `eaa4fb8c9298c463c92f0bfffcfa60e3d49b7683` by itself, not merged with main. This one doesn't read Desk.

- `claims.txt`: `bash tools/ouro-pr/test/claims.sh` from that commit, in full, on slugger-mini with the bash 3.2 that comes with macOS. Ended 2 January 2027 at 12:44:46 UTC after 123 minutes: 1,093 passed, 2 failed. Line 1108, "is told so", is a fault in `ouro-pr.sh` line 1863 on a Mac. Line 1302, "a wait in other words", is a fault in the test.

## eaa4fb8c-d321630e

.github `eaa4fb8c9298c463c92f0bfffcfa60e3d49b7683`, Desk `d321630e5f4680166d560cd570b8e49323104897`, on slugger-mini, 2 January 2027.

- `gate.txt`: `WHY=1 node live-claims.mjs <.github folder> <desk folder>`, script commit `a72fd83861510330d4e662c22b065a47c4bde50c` on `slugger/live-claim-cases`. Ended at 12:52:14 UTC: PASS. This is the whole output, with a line for each case. Lines that start with OPEN are printed and not counted.
  - Not covered: a gap in the two reads that `tools/pr-clock/pr-clock.mjs` makes itself and hands to `red-owner.mjs`, the open pull requests and the default branch. The gate runs `red-owner.mjs` and gives it both, so "reads a reader never made: clock pulls, clock default branch" means that those two weren't broken on purpose.

## eaa4fb8c-41ba14ff

.github `eaa4fb8c9298c463c92f0bfffcfa60e3d49b7683`, Desk `41ba14ff22b5fb9cc923d47c7dc6e7587b9be737`, on slugger-mini, 2 January 2027.

- `gate.txt`: written by 11:30 UTC by `WHY=1 node live-claims.mjs <.github folder> <desk folder>` from branch `slugger/live-claim-cases`. It's what our wrapper kept: the totals, the open cases and a few named ones. The line for each of the 83 cases wasn't kept. The script was commit `fa93076`: the output has the lines for ended workers, which came in with that commit, and not the two cases (q5, q6) that came in with the next one, `a72fd83`, after this run had ended at 11:30:20 UTC.
- `real-claims.txt`: the real claims as they stood at 11:33 UTC, read with main and with this pair. 1,005 issues and pull requests that ever had a claim; it lists the ones whose answer changes.
