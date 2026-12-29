// The same primary-quota refusal distinguished from transient faults by rearm-merges.
const QUOTA_OUT = /API rate limit exceeded|rate limit already exceeded/i;
const DELAYS = [5, 10, 15, 20, 20].map((minutes) => minutes * 60_000);
const sleepSync = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

/** Retry the whole pass after quota returns, so decisions and pre-delete checks are fresh. */
export function runWithQuotaRetry(run, options, { delays = DELAYS, sleep = sleepSync } = {}) {
  const gh = options.gh;
  const err = options.err ?? console.error;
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
  for (let attempt = 0; ; attempt += 1) {
    try {
      const status = run({
        ...options,
        gh: checkedGh,
        err: (message) => { failed = true; err(message); },
      });
      return failed ? 1 : status;
    } catch (error) {
      if (!error.quotaOut || attempt >= delays.length) throw error;
      err(`GitHub's API allowance is exhausted; the pass is incomplete. Retrying from a fresh listing in ${delays[attempt] / 60_000} minutes.`);
      sleep(delays[attempt]);
    }
  }
}
