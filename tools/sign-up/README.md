# sign-up

Fails when a repository makes accounts and doesn't show that sign-up is protected. [The rule](../../agents/sign-up-protections.md) says what the protections are and what goes in `.github/sign-up.json`. Every repository calls the check with the lines at the top of [`sign-up-reusable.yml`](../../.github/workflows/sign-up-reusable.yml); nothing is copied.

To run it on a repository you have: `node tools/sign-up/check.mjs <folder>`. Set `GH_TOKEN` if it links issues, so GitHub's limit for strangers doesn't stop it.

Once a day, [`scan.mjs`](scan.mjs) runs it on every public repository of ours, and keeps one issue here naming those that fail it or don't run it in their own CI. It can't read private ones. A clone that fails is tried twice more before the run fails.

It finds accounts by the code that makes them: a users or accounts table in SQL, Prisma or Drizzle, and rows added to one. **It can't see** accounts kept some other way (files, a key-value store, another company's service), a suite that's skipped as a whole, or whether a named test proves what it says. A reviewer has to.

Tests: `node --test tools/sign-up/test/*.test.mjs`
