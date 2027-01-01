// The same primary-quota refusal distinguished from transient faults by rearm-merges.
const QUOTA_OUT = /API rate limit exceeded|rate limit already exceeded/i;
const MINUTE = 60_000;
// An allowance resets hourly, so this waits for at least three resets. The jobs' timeout-minutes leave room for the passes.
export const MAX_WAIT_MS = 200 * MINUTE;
const FALLBACK_MS = 10 * MINUTE;
const AFTER_RESET_MS = 10_000;
export const sleepSync = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

/** How long until the allowance is back. Reading it costs none; when it can't be read, or isn't at zero, wait a fixed time. */
function untilReset(gh, now) {
  const result = gh(["api", "rate_limit", "--jq", "[.resources.core.remaining, .resources.core.reset] | @tsv"]);
  const [remaining, reset] = result.status === 0 ? result.stdout.trim().split("\t").map(Number) : [];
  const wait = reset * 1000 - now;
  return remaining === 0 && wait > 0 ? wait + AFTER_RESET_MS : FALLBACK_MS;
}

/** Retry the whole pass after quota returns, so decisions and pre-delete checks are fresh. */
export function runWithQuotaRetry(run, options, { now = Date.now, sleep = sleepSync } = {}) {
  const gh = options.gh;
  const err = options.err ?? console.error;
  const deadline = now() + MAX_WAIT_MS;
  let failed = false;
  const checkedGh = (args) => {
    const result = gh(args);
    if (result.status !== 0 && QUOTA_OUT.test(result.stderr)) {
      const error = new Error(result.stderr.trim());
      error.quotaOut = true;
      throw error;
    }
    return result;
  };
  for (;;) {
    try {
      const status = run({
        ...options,
        gh: checkedGh,
        err: (message) => { failed = true; err(message); },
      });
      return failed ? 1 : status;
    } catch (error) {
      if (!error.quotaOut) throw error;
      const wait = untilReset(gh, now());
      if (now() + wait > deadline) throw error;
      err(`GitHub's API allowance is exhausted; the pass is incomplete. Retrying from a fresh listing in ${Math.ceil(wait / MINUTE)} minutes.`);
      sleep(wait);
    }
  }
}
