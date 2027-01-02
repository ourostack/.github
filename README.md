# What the claims checks printed

Output of Slugger's runs for the change in when a claim runs out: #1517 and ourostack/desk#4915. Nothing here is code and it never merges. Each folder is one pair of commits: `.github`, then Desk.

## eaa4fb8c-41ba14ff

.github `eaa4fb8c9298c463c92f0bfffcfa60e3d49b7683`, Desk `41ba14ff22b5fb9cc923d47c7dc6e7587b9be737`, on slugger-mini, 2 January 2027.

- `gate.txt`: written by 11:30 UTC by `WHY=1 node live-claims.mjs <.github folder> <desk folder>` from branch `slugger/live-claim-cases`. It's what our wrapper kept: the totals, the open cases and a few named ones. The line for each of the 83 cases wasn't kept.
- `real-claims.txt`: the real claims as they stood at 11:33 UTC, read with main and with this pair. 1,005 issues and pull requests that ever had a claim; it lists the ones whose answer changes.
