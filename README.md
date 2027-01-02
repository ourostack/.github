# What the claims checks printed

Output of Slugger's runs for the change in when a claim runs out: #1517 and ourostack/desk#4915. Nothing here is code and it never merges. Each folder is one pair of commits: `.github`, then Desk.

## cf068791-48e2eb1e-with-4945

ourostack/desk#4945 at `14790b69065a24ce2f00e4e2bbc9967907b45bdf` merged into Desk `48e2eb1ee6b78656d2a7d41fbe1a344e3fd6612d` without a clash, with .github `cf068791`, on slugger-mini, 2 January 2027.

- `gate.txt`: `node live-claims.mjs <.github folder> <desk folder>`, script commit `a72fd83861510330d4e662c22b065a47c4bde50c`: PASS.
- `tests.txt`: `node --import _isolated_env.mjs --test` on `runtime/work_*.test.js`, `runtime/drains.test.js` and `docs/work_rule_docs.test.js`, ended at about 15:11 UTC: 1,150 of 1,151 passed. The one that failed, "even paused, a card keeps its branch and reviews, not a mention, a prerequisite or a finished step", fails with the same values on main `2958ecc0` on this Mac, without either change. Why is not known.

## end-wait-7b30596d

`gh ouro-pr end-wait` and `wait --which`, .github `7b30596de0a822bfd61b5c16ea0a10b366459a1d`, by itself, on slugger-mini with bash 3.2.

- `run.txt`: `bash tools/ouro-pr/test/run.sh`, ended at about 15:10 UTC: 2,660 passed, none failed.
- `end-wait.txt`: `bash tools/ouro-pr/test/end-wait.sh`: 437 passed, none failed.

## cf068791-48e2eb1e

The pair of 2 January 2027, 14:39 UTC. .github `cf068791b3444610294a29e2435d8b45fa38563b`, Desk `48e2eb1ee6b78656d2a7d41fbe1a344e3fd6612d`, on slugger-mini.

- `gate.txt`: `WHY=1 node live-claims.mjs <.github folder> <desk folder>`, script commit `a72fd83861510330d4e662c22b065a47c4bde50c`. Ended at 2027-01-02T14:43:18Z: PASS. The whole output. `work serve` is read in seven of the cases and in the 17 checks of an ended worker. Not covered: the open pull requests and the default branch as `pr-clock.mjs` reads them, and what `claim`, `claim --says` or a takeover writes.

## cf068791-d321630e

The pair of 2 January 2027, 13:10 UTC. .github `cf068791b3444610294a29e2435d8b45fa38563b`, Desk `d321630e5f4680166d560cd570b8e49323104897`, on slugger-mini.

- `gate.txt`: `WHY=1 node live-claims.mjs <.github folder> <desk folder>`, script commit `a72fd83861510330d4e662c22b065a47c4bde50c`. Ended at 13:16:30 UTC: PASS. The whole output.
- `histories-after-the-start.txt`: `SHOW=8 node claims4.mjs 8001 700`, script beside it. Named cases and 700 made-up histories of claims after the start, the claim tool, the PR clock and Desk's claim reader against a separate version of the rule. Ended at about 14:36 UTC: 775 cases, no live claim called free. One difference: Desk keeps one dead claim, known and left for after the start. `work serve` isn't in this. The runs across the start, and with the new words for a wait, are still to come.

## cf068791

- `claims-says-cases.txt`: lines 1077 to 1322 of `tools/ouro-pr/test/claims.sh` from that commit, with the helpers they need, on slugger-mini with the bash 3.2 that comes with macOS: 126 passed, none failed. Both places that failed on `eaa4fb8c` are in it. The rest of the script was not run again.
- Against `eaa4fb8c`: `ouro-pr.sh` differs only in the one read, used by `claim --says`, that lost a number on a Mac. The tests differ in a stricter check and one character. Main brought nothing into `ouro-pr.sh` or the PR clock.

## real-claims-2-january

`all.txt`: every real claim, read with main and with `eaa4fb8c`. This replaces `eaa4fb8c-41ba14ff/real-claims.txt`, which asked main only about the 281 that the new version didn't call free.

- Result: none goes from claimed to free. One goes from claimed to run out, ourostack/desk#4710: claimed at 09:03:35, next push at 11:26:59, so it ran out at 11:03:35. One goes the other way, ourostack/poopalz#813, which was pushed to a pull request that has merged since. None was unread.
- It counts for `cf068791`, because what decides who has a claim is the same there.
- Commands: `python3 gather.py`, then `python3 list-all.py <eaa4fb8c's ouro-pr.sh> <main's ouro-pr.sh> <output folder>`. Both scripts are beside it.
- Not covered: 613 claims kept in git whose issue is closed. It asks the claim tool (`status`), not Desk or the PR clock.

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
