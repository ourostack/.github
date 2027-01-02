// fixed-on-main.mjs gives a PR that failed before main was fixed a run on the current main. One comment on the PR says which
// commit it merged main into. That run is extra: it may well fail again, so nobody waits for it, and once it passes the PR takes
// its turn.
const RETRY = /<!-- ourostack:fixed-on-main (\{.*?\}) -->/;
export const RETRIERS = ["ouro-merge-keeper", "ouro-current"];
// Escaped so that no check's name can end the comment early.
export const retryMarker = (note) => `<!-- ourostack:fixed-on-main ${JSON.stringify(note).replace(/[<>-]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`)} -->`;
export const retryNotes = (pr) => (pr.comments?.nodes ?? []).filter((it) => RETRIERS.includes(it?.author?.login) && RETRY.test(it.body))
  .map((c) => ({ ...JSON.parse(RETRY.exec(c.body)[1]), id: c.id, body: c.body }));
export const retryNote = (pr) => retryNotes(pr).at(-1) ?? null;
// A merge of the base into the branch that this app made.
export const isOurMerge = (commit) => commit?.parents?.totalCount > 1 && RETRIERS.some((name) => commit.author?.name === `${name}[bot]`);
export const isRetryCommit = (commit, note) => note?.outcome === "updated" && isOurMerge(commit) && commit.parents.nodes?.[0]?.oid === note.from;
export const isExtraRun = (pr) => isRetryCommit(pr.commits?.nodes?.[0]?.commit, retryNote(pr));
