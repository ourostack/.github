# Contract canaries

An outside service can stop honouring our contract without any change of ours: an API key is revoked, a developer
agreement lapses, a token loses a scope. Nothing notices until a release fails or a person does. A canary checks the
contract on a schedule and keeps one issue in step with it.

`.github/workflows/canary-reusable.yml` runs the caller's command from the root of its checkout:

- **fails** (non-zero exit): opens the issue `Canary failing: <name>` with label `canary` and the command's last 60
  lines of output, or comments on it if it is already open, and the run goes red;
- **passes**: closes that issue with a comment, if one is open.

Call it with `secrets: inherit`. Each secret reaches the command as an environment variable of the same name (the
GitHub token does not), and every secret value, and each line of a base64-encoded one, is cut out of the output before
it goes into the issue or the step summary. Still, the command should print why the contract broke and how to repair
it, never a secret.

Add a workflow like this to the repository, one job per contract:

```yaml
name: Contract canaries
on:
  schedule:
    - cron: "23 7 * * *"
  push:
    branches: [main]
  workflow_dispatch:
permissions:
  contents: read
jobs:
  cloudflare:
    permissions:
      contents: read
      issues: write
    uses: ourostack/.github/.github/workflows/canary-reusable.yml@main
    with:
      name: Cloudflare API token
      command: node scripts/canary.mjs cloudflare
    secrets: inherit
```

Test: `node --test tools/canary/canary.test.mjs`.
