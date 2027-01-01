# lockfiles

Fails when a committed npm, pnpm or yarn lockfile takes a package from a registry that isn't public. `registry.npmjs.org`, GitHub addresses, files in the repository and, in `yarn.lock`, yarn's own `registry.yarnpkg.com` pass. A lockfile keeps the address of whatever registry the machine that wrote it was set to use, so one made behind a private feed installs only for people that feed lets in.

A repository calls it with the lines at the top of [`lockfiles-reusable.yml`](../../.github/workflows/lockfiles-reusable.yml). If no other job installs from a lockfile, name its folder in `install`, and the check also runs `npm ci` there.

Once a day, [`scan.mjs`](scan.mjs) checks every public repository of ours, forks included and archived ones left out, and keeps one issue here naming those with a wrong address. A clone that fails is tried twice more before the run fails. It also runs `npm ci` in `my-agent`, which has no CI because people start from a copy of it.

To run the check on a checkout you have: `node tools/lockfiles/check.mjs <folder>`

## Fix a lockfile

1. `node tools/lockfiles/fix.mjs <path to package-lock.json>` rewrites each wrong address and its checksum from the public registry's own record, and keeps every version. It stops if a package's old checksum isn't the public one. For pnpm or yarn, do step 2 first, then delete the lockfile's wrong entries and install again.
2. Set the registry beside `package.json`, so the next machine set to use a mirror doesn't write its address again: `registry=https://registry.npmjs.org/` in `.npmrc`, or for yarn 2 and later `npmRegistryServer: "https://registry.npmjs.org"` in `.yarnrc.yml`.

Tests: `node --test tools/lockfiles/test/*.test.mjs`
