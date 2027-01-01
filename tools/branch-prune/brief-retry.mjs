import { sleepSync } from "./quota-retry.mjs";

// A 5xx or a dropped connection: GitHub's trouble, not an answer. The same faults tools/orphan-runs/cancel.mjs waits out.
const FAULT = /HTTP 5\d\d|something went wrong|stream error|timed? ?out|deadline exceeded|connection|connecting|connect:|TLS|\bEOF\b|no such host|unexpected end of JSON input/i;
// A 4xx is an answer, even when its text or the branch it names holds one of those words.
const ANSWERED = /\(HTTP 4\d\d\)/;
const WAITS_MS = [2_000, 10_000, 30_000];
// What one pass may spend waiting, so an outage that touches every branch can't use up the job's timeout-minutes.
export const MAX_TOTAL_WAIT_MS = 10 * 60_000;

export const isFault = (stderr) => FAULT.test(stderr) && !ANSWERED.test(stderr);

/** Returns retry(attempt, faultOf): runs attempt until faultOf(result) is false or the waits are used up; returns the last result. */
export function retrier({ sleep = sleepSync } = {}) {
  let waited = 0;
  return (attempt, faultOf) => {
    let result = attempt();
    for (const ms of WAITS_MS) {
      if (!faultOf(result) || waited + ms > MAX_TOTAL_WAIT_MS) break;
      sleep(ms);
      waited += ms;
      result = attempt();
    }
    return result;
  };
}
