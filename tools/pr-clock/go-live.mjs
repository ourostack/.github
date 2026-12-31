// How long changes take from ready to live, on the PR clock, against the limit in agents/changes-live-in-seconds.md. The rest of
// the clock stops at the merge, so a change that merged fast and then waited hours for a deploy looked fine.
//
// A repository joins with one line in GOES_LIVE, once its deploy job names an `environment`. GitHub then keeps a deployment
// for each run, which is live when that job ends, so end the job only once the live address answers with the new commit
// (ourostack/poopalz's deploy-workers.yml does). `paths` are what that deploy ships.
//
// One that publishes releases instead gives `releases`, how their tags start. A change is then live once a release with it is
// published. What that leaves out is the time until people's own machines have installed it.
//
// The time starts when a pull request was last marked ready, or when it was opened. A change that goes out in the same
// pull request as something slower counts at its real time.
import { firstParents, liveTimes, percentile } from "./loop.mjs";

export const LIVE_MIN = 10;
export const GOES_LIVE = [
  // Its deploy leaves sites/app out, and nobody is served the README.
  { repo: "ourostack/poopalz", what: "server and sites", environment: "production", paths: ["api/", "sites/", "!sites/app/", "!sites/README.md"] },
  // Every merge to these two deploys, so every path counts.
  { repo: "ourostack/theonlywaytocook", what: "theonlywaytocook.com", environment: "production", paths: [""] },
  { repo: "ourostack/ouroboros-website", what: "ouroboros.bot", environment: "production", paths: [""] },
  // What the binaries are built from, as in its rust-v2-release.yml.
  { repo: "ourostack/ouroboros", what: "ouro-v2 releases", releases: "v2-", paths: ["engine/Cargo.", "engine/rust-toolchain.toml", "engine/build-commit.rs", "engine/crates/", "engine/senses/", "engine/.cargo/", ".cargo/"] },
];
const SHOWN = 10;

const PULL = `number title url createdAt files(first:100){totalCount nodes{path}} timelineItems(last:1,itemTypes:[READY_FOR_REVIEW_EVENT]){nodes{... on ReadyForReviewEvent{createdAt}}}`;
export const goLiveQuery = ({ repo, environment, releases }) => {
  const [owner, name] = repo.split("/").map((part) => JSON.stringify(part));
  // GitHub sorts releases by their commit's date, which the merge queue's rebase keeps, so the newest one can be well down the list.
  const shipped = releases
    ? "releases(first:100,orderBy:{field:CREATED_AT,direction:DESC}){nodes{tagName isDraft publishedAt tagCommit{oid}}}"
    : `deployments(environments:[${JSON.stringify(environment)}],first:50,orderBy:{field:CREATED_AT,direction:DESC}){nodes{createdAt commitOid environment statuses(first:20){nodes{state createdAt}}}}`;
  return `query{repository(owner:${owner},name:${name}){isPrivate
  merged:pullRequests(states:MERGED,first:50,orderBy:{field:UPDATED_AT,direction:DESC}){nodes{${PULL} mergedAt mergeCommit{oid}}}
  open:pullRequests(states:OPEN,first:50,orderBy:{field:CREATED_AT,direction:ASC}){nodes{${PULL} isDraft}}
  ${shipped}
  defaultBranchRef{target{... on Commit{oid history(first:100){nodes{oid parents(first:1){nodes{oid}}}}}}}}}`;
};

// A path that starts with `!` is left out, as in a workflow's own `paths`.
const within = (path, paths) => paths.some((start) => path.startsWith(start)) && !paths.some((start) => start.startsWith("!") && path.startsWith(start.slice(1)));

const minutes = (from, to) => (Date.parse(to) - Date.parse(from)) / 60000;

/**
 * { changes, open } from that answer, newest first: each merged change those paths are in with its `total` minutes from ready,
 * its age so far when it isn't live yet, and those still open past the limit. Changes from before the first deployment
 * GitHub kept, or the oldest release read, are left out, because nothing says when they went live.
 */
export function readGoLive({ paths, releases }, repository, now) {
  const ships = (pull) => pull.files.totalCount > pull.files.nodes.length || pull.files.nodes.some(({ path }) => within(path, paths));
  const ready = (pull) => pull.timelineItems.nodes[0]?.createdAt ?? pull.createdAt;
  const deployments = releases
    ? repository.releases.nodes.filter((r) => r.tagName.startsWith(releases) && !r.isDraft && r.tagCommit).map((r) => ({ oid: r.tagCommit.oid, liveAt: r.publishedAt })).sort((a, b) => b.liveAt.localeCompare(a.liveAt))
    : repository.deployments.nodes.map((d) => ({ oid: d.commitOid, environment: d.environment, createdAt: d.createdAt, liveAt: d.statuses.nodes.filter((s) => s.state === "SUCCESS").map((s) => s.createdAt).sort()[0] ?? null }));
  const tip = repository.defaultBranchRef.target;
  const line = firstParents(tip.history.nodes.map((c) => ({ oid: c.oid, parent: c.parents.nodes[0]?.oid })), tip.oid);
  const first = line.findIndex((c) => c.oid === deployments.at(-1)?.oid);
  const kept = new Set((first < 0 ? (deployments.length ? line : []) : line.slice(0, first + 1)).map((c) => c.oid));
  const merged = repository.merged.nodes.filter((p) => ships(p) && kept.has(p.mergeCommit?.oid));
  const changes = liveTimes(merged.map((p) => ({ ...p, mergeOid: p.mergeCommit.oid })), deployments, line)
    .map((p) => ({ number: p.number, title: p.title, url: p.url, toMerge: minutes(ready(p), p.mergedAt), toLive: minutes(p.mergedAt, p.liveAt ?? now), live: Boolean(p.liveAt), total: minutes(ready(p), p.liveAt ?? now), mergedAt: p.mergedAt }))
    .sort((a, b) => b.mergedAt.localeCompare(a.mergedAt)).slice(0, SHOWN);
  const open = repository.open.nodes.filter((p) => !p.isDraft && ships(p)).map((p) => ({ number: p.number, title: p.title, url: p.url, total: minutes(ready(p), now) })).filter((p) => p.total > LIVE_MIN).sort((a, b) => b.total - a.total);
  return { changes, open };
}

const said = (min) => (min < 90 ? `${Math.round(min)} min` : `${(min / 60).toFixed(1)} h`);
const plain = (text) => Array.from(text.replace(/[`|<>\r\n[\]]/g, " ").replaceAll("@", "@\u200b")).slice(0, 60).join("");

/** The clock's lines for each repository in `read`: [{ repo, what, changes, open }], or { repo, what, error }. */
export function renderGoLive(read) {
  if (!read.length) return [];
  const out = ["## ⏱️ From ready to live", "", `A change is live within ${LIVE_MIN} minutes of its pull request being ready ([the rule](https://github.com/ourostack/.github/blob/main/agents/changes-live-in-seconds.md)). When one takes longer, fix the step that took the time.`, ""];
  for (const { repo, what, changes = [], open = [], error, hidden } of read) {
    if (hidden || error) { out.push(`A repository ${hidden ? "is private, so its details are left out" : "couldn't be read this time"}.`, ""); continue; }
    const name = `**${repo}, ${what}:**`;
    if (error) { out.push(`${name} couldn't be read this time.`, ""); continue; }
    const late = open.length ? ` Still open past ${LIVE_MIN} minutes: ${open.slice(0, 5).map((p) => `[#${p.number}](${p.url}) (${said(p.total)})`).join(", ")}${open.length > 5 ? ` and ${open.length - 5} more` : ""}.` : "";
    if (!changes.length) { out.push(`${name} nothing has gone live since this clock started.${late}`, ""); continue; }
    const live = changes.filter((c) => c.live);
    const quick = live.filter((c) => c.total <= LIVE_MIN).length;
    const half = live.length ? ` Of the ${live.length} live, half within ${said(percentile(live.map((c) => c.total), 50))}.` : " None is live yet.";
    const pending = live.length < changes.length ? ` ${changes.length - live.length} not live yet.` : "";
    out.push(`${name} ${quick} of the last ${changes.length} within ${LIVE_MIN} minutes.${half}${pending}${late}`, "");
    out.push("| Ready to live | Change | To merge | Then to live |", "| --: | --- | --: | --: |");
    for (const c of changes) out.push(`| ${!c.live ? "⏳" : c.total <= LIVE_MIN ? "🟢" : "🔴"} ${said(c.total)}${c.live ? "" : " so far"} | [#${c.number}](${c.url}) ${plain(c.title)} | ${said(c.toMerge)} | ${c.live ? said(c.toLive) : "not live yet"} |`);
    out.push("");
  }
  return out;
}

/** Reads every repository in GOES_LIVE. One that can't be read says so and stops nothing else. */
export async function readAllGoLive(run, now, list = GOES_LIVE) {
  return Promise.all(list.map(async (one) => {
    try {
      const repo = (await run(goLiveQuery(one))).repository;
      return repo.isPrivate ? { hidden: true } : { ...one, ...readGoLive(one, repo, now) };
    } catch (err) {
      console.error("could not read how fast a repository goes live");
      return { ...one, error: true };
    }
  }));
}
