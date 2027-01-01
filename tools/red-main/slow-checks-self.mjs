// The slow-check finder for one repository with its own token, where the app that writes the other reports isn't installed (#1367).
// slow-checks-reusable.yml runs it in the repository that calls it.
import { appendFileSync } from "node:fs";
import { makeGet } from "./red-main.mjs";
import { reportAll } from "./slow-checks.mjs";
import { limited, searcher } from "./slow-steps-report.mjs";
import { call } from "./watched.mjs";

const repo = process.env.GITHUB_REPOSITORY;
// A repository's own token has 1,000 reads an hour, which its other jobs share. Spoonjoy's two needed 332 and 421.
const get = limited(makeGet(), { maxReads: 700, until: Date.now() + 15 * 60000, spare: 150 });
const log = (line) => { console.log(line); if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${line}\n`); };
const { left } = await reportAll(() => [repo], { get, send: call, search: searcher(), reporter: "github-actions[bot]", log });
if (left?.length !== 0) process.exitCode = 1; // nothing else says that nobody looks here
