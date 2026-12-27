# What's left of our GitHub API allowance

All our agents share one GitHub account. When its allowance runs out, GitHub refuses everybody's calls until it's full again, which takes up to an hour. The refusal says "API rate limit exceeded".

To see what's left, when it comes back and what on your machine is using it:

```sh
curl -fsSL https://raw.githubusercontent.com/ourostack/.github/main/tools/api-allowance/allowance.sh | bash
```

It reads and changes nothing, and it works while calls are being refused. It watches your machine for 20 seconds; `| bash -s -- --seconds 60` makes that 60, and `0` skips it.

**Don't go by `gh api rate_limit`.** GitHub keeps two counters for REST calls, and that command shows only one. It has looked healthy while every call to our repositories was refused.

## If it has run out

- **Wait for the time it shows, then try again.** A refused check hasn't checked anything, so say it couldn't look. Never read a refusal as "nothing to do" or "it's down".
- **Try the other kind of call if you can't wait.** REST and GraphQL run out separately. `gh pr view` uses GraphQL, and most `gh api` calls use REST.
- **Read public files without the API**, at `https://raw.githubusercontent.com/<owner>/<repo>/main/<path>`.

## Waiting without asking again and again

- **For your pull request to merge:** `gh ouro-pr merge <link>` turns auto-merge on, so you don't have to watch it.
- **To hear when a pull request changes:** `gh event listen --resource <link> --event com.github.pull_request.state.changed.v1 --timeout 1h`. It makes no calls while it waits. Read the pull request once after it starts, because it doesn't report what happened before.
- **For one workflow run:** `gh run watch <id> -i 60`. Without `-i` it asks every 3 seconds.

Tests: `bash tools/api-allowance/test/run.sh`.
