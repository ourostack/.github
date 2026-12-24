# Deploy a site, keeping every page's files

A build names its scripts and styles after their contents, and each deploy holds only its own. Cloudflare moves its locations to a new version at slightly different times, so during a deploy a page of one version can ask a location for the other's files and get a 404: the page shows without its styles. A page left open since before the deploy has the same problem. This was seen on ouroboros.bot (ourostack/ouroboros-website#990).

This action deploys twice, and keeps the folder that is live between runs in the Actions cache:

1. the pages that are live now, with the new build's files beside theirs;
2. the new pages, with the earlier files beside theirs, the newest 2,000 kept.

The first deploy of a repository, or one whose cache is gone, is a single ordinary deploy.

```yaml
- uses: ourostack/.github/tools/deploy-site@main
  with:
    site: dist
    hashed: assets
  env:
    CLOUDFLARE_API_TOKEN: ${{ secrets.CLOUDFLARE_API_TOKEN }}
```

Put the job in a concurrency group that never runs two deploys at once. For a moment the live pages run on the new Worker code, so a change to that code has to work with the pages before it.

Test: `node --test tools/deploy-site/deploy.test.mjs`.
