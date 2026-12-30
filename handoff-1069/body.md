Fixes #1069. The LaunchAgent that updates gh-cache on a Mac can stop being loaded, and then that Mac stays on an old version and nothing says so. Now the next `gh` command loads it again.

The cause of the silence: something that has stopped can't say so itself; only something still in use can notice. What unloaded it on that Mac isn't known.

**In `gh`**
- When the updater is installed and its last attempt is over two hours old, a background job loads it if it isn't loaded. It holds none of `gh`'s streams, so no command waits and nothing a script reads changes.
- It looks at most every 10 minutes.
- If loading fails, later commands say so on the error stream, and only on a terminal. An agent that reads `gh` through a pipe doesn't see it.
- A sandboxed shell isn't allowed to load it, so there it's left to the next `gh` outside.
- `GH_CACHE_OFF` turns it off. A machine without the updater, or that isn't a Mac, sees nothing new.

**In `install.sh`**
- Loading is tried for 30 seconds, up from 5, because launchd gives a running updater 20 seconds to end.
- Control-C and the like can no longer stop it between unloading and loading.
- Uninstalling deletes the updater's file before unloading, so a `gh` running just then can't load it again.

**What changes for you:** `launchctl bootout` alone no longer stops updates. The README says how to stop them on purpose.

**Not covered:** an updater that is loaded but doesn't work is left alone, and nothing says so.

## Tried on a GitHub Mac (macOS 15)

@@TRIAL@@

A GitHub Mac can't sleep, so waking was tried only as the state it leaves: the updater loaded, its last attempt hours old.

## Where else this is true

Looked at the other jobs our public repositories put on a Mac, and none stops in silence, so nothing is filed:
- `shepherd`: Housesitter checks its job and its hourly update.
- `ouroboros`: `ouro-v2 doctor` checks whether its jobs are loaded.
- `hackamore`: its commands ask the job itself, so they fail without it.
- `apple-distribution-kit`: every command says when the installed kit is behind.

Surface: README (`tools/gh-cache/README.md`)

Caught by: `test_a_stopped_updater_is_loaded_again_and_gh_says_nothing_new`, `test_a_sandbox_that_may_not_load_it_leaves_that_to_a_gh_outside`, `test_uninstalling_leaves_a_gh_running_just_then_nothing_to_load`, `test_loading_waits_as_long_as_launchd_gives_a_running_updater` and `test_an_interrupted_load_still_loads` in `tools/gh-cache/test/test.py`, on Ubuntu and macOS

Read by: @@READ@@
