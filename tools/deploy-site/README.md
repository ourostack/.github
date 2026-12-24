# Deploy a site, keeping every page's files

A build names its scripts and styles after their contents, and each deploy holds only its own. Cloudflare moves its locations to a new version at slightly different times, so during a deploy a page of one version can ask a location for the other's files and get a 404: the page shows without its styles. A page left open since before the deploy has the same problem. This was seen on ouroboros.bot (ourostack/ouroboros-website#990).

This action keeps the folder that is live in the Actions cache between runs, and deploys twice, 30 seconds apart:

1. the pages that are live now, with the new build's files beside theirs;
2. the new pages, with the newest 2,000 earlier files beside theirs.

The first deploy happens only when Cloudflare says the kept folder is still the live version, so a version someone rolled back never returns. Otherwise, as on the first run or after a week without one, when GitHub drops the cache, there is one ordinary deploy.

Both the steps and the wait follow [Cloudflare's guidance on version skew](https://developers.cloudflare.com/workers/versions-and-deployments/version-skew/): a change takes up to a few seconds to reach every location, and no fixed wait proves that it has. On ouroboros.bot one location still lacked a file 17 seconds after the deploy that added it ([measured on 2026-12-24](https://github.com/ourostack/ouroboros-website/pull/1007)).

**To undo a deploy, name the version:** the run prints the command (after a retry in the same run, use the first deploy's). Without an id, wrangler goes back to the first of the two deploys: the old pages on the new Worker code. The site stays in that state too if the second deploy fails.

```yaml
- uses: ourostack/.github/tools/deploy-site@main
  with:
    site: dist
    hashed: assets
    api-token: ${{ secrets.CLOUDFLARE_API_TOKEN }}
```

Put the job in a concurrency group that never runs two deploys at once. The old pages run on the new Worker code between the two deploys, so a change to that code has to work with them.

Test: `node --test tools/deploy-site/deploy.test.mjs`.
