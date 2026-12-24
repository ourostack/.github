# Deploy a site, keeping every page's files

A build names its scripts and styles after their contents, and each deploy holds only its own. Cloudflare moves its locations to a new version at slightly different times, so during a deploy a page of one version can ask a location for the other's files and get a 404: the page shows without its styles. A page left open since before the deploy has the same problem. This was seen on ouroboros.bot (ourostack/ouroboros-website#990).

This action keeps the folder that is live in the Actions cache between runs, and deploys twice, 30 seconds apart:

1. the pages that are live now, with the new build's files beside theirs;
2. the new pages, with the newest 2,000 earlier files beside theirs.

The first deploy happens only when Cloudflare says the kept folder is still the live version, so a version someone rolled back never returns. Without a kept folder (the first run, or a week without a deploy, after which GitHub drops the cache) there is one ordinary deploy.

How long Cloudflare takes to reach every location has not been measured; 30 seconds is a guess on the safe side. If the second deploy fails, the pages stay as they were, on the new Worker code, until the next deploy.

```yaml
- uses: ourostack/.github/tools/deploy-site@main
  with:
    site: dist
    hashed: assets
    api-token: ${{ secrets.CLOUDFLARE_API_TOKEN }}
```

Put the job in a concurrency group that never runs two deploys at once. The old pages run on the new Worker code between the two deploys, so a change to that code has to work with them.

Test: `node --test tools/deploy-site/deploy.test.mjs`.
