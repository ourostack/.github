# The note for whoever just commented on an issue that's still marked `waiting`, or nothing. Once the comment is posted, run:
#   gh api repos/<owner>/<repo>/issues/<number> --jq "<this file's text>"
# It prints nothing when the issue is closed, is a pull request or isn't marked `waiting`.
# WAITING_UNREAD=1 in the environment adds a line, for a comment whose text couldn't be read.
#
# What the caller decides, because it isn't in the issue:
# - Say nothing when the comment has `<!-- ouro-claim` in it, or its own `Look again by:` line outside code and quotes.
# - Ask once, for 10 seconds at most. Use the output only when gh ends with 0: otherwise it's GitHub's error.
# - Capture the output: in a terminal, gh can open a pager. Add --hostname github.com when GH_HOST can name another host.
# - Never change the comment's own output or exit code.
# - gh follows an issue that moved, and the note then names its new place. waiting.py compares the two and says nothing.
#
# On Windows, pass the text as one argument to gh.exe. Node (execFile, no shell) and PowerShell 7.3 or later do that as it is.
# Windows PowerShell 5.1 drops double quotes, so there pass: ($text -replace '(\\*)"', '$1$1\"')
# Keep this file ASCII and short: cmd.exe allows 8,191 characters for a whole command.

# Without escape codes, control characters and odd spaces. gh has already turned a control character into ^ and a letter, an escape into ^[
def clean: gsub("(\u001b|\\^\\[)\\[[0-9;?]*[ -/]*[@-~]"; "") | gsub("\\^[@-_]|[^\\p{L}\\p{M}\\p{N}\\p{P}\\p{S} ]"; " ") | gsub("^ +| +$"; "");

# As in tools/waiting-label: these hold an issue for more than a wait, and some are a person's. Go's \b knows only ASCII letters.
def other_hold:
  "[\\p{L}\\p{N}_]" as $letter | "[^\\p{L}\\p{N}_]" as $gap |
  test("(^|" + $gap + ")((hold|blocked|paused?|parked|probe|needs?|do[- ]not|don'?t|question|decision|human|person)($|" + $gap + ")|waiting" + $gap + ".*" + $letter + ")"; "i");

select(.state == "open" and (has("pull_request") | not))
| [.labels[].name] as $labels
| (first($labels[] | select(ascii_downcase == "waiting")) // empty) as $ours
| (first($labels[] | select(other_hold or (clean | other_hold)) | clean) // null) as $other
# Only names GitHub allows, so there's nothing to quote in the command in any shell.
| ((.html_url // "") | capture("^https://github[.]com/(?<repo>[A-Za-z0-9_][A-Za-z0-9_-]*/[A-Za-z0-9._-]+)/issues/(?<number>[0-9]+)$")) as $at
| "a comment of your own that says what it waits for and ends with `Look again by: <time, as 2027-01-05T10:00Z>`." as $renew
| ["", "This issue is still marked `waiting`, so nobody starts on it: https://github.com/\($at.repo)/issues/\($at.number)"]
  + if $other then
      ["It also has the label `\($other)`. If what you just posted is what the wait was for, whether it happened or failed, and something",
       "is still to come, set a new wait: " + $renew]
    else
      ["If what you just posted is what it waited for, whether it happened or failed, end the wait now:",
       "  gh issue edit \($at.number) -R \($at.repo) --remove-label \($ours)", "or set a new one: " + $renew]
    end
  + ["If it isn't, leave the wait. A date or stop that a person gave stays as it is."]
  + if $ENV.WAITING_UNREAD == "1" then ["If your comment already gives such a time, there's nothing to do."] else [] end
  + [""]
| join("\n")
