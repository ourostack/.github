// Prints what REARM_MERGES_TOKEN can do in each repo auto-revert.json enables, and a ::warning where it cannot report
// (a report needs write: contents to push its verify branches, pull requests to comment and issues to open its issue). Read-only; run by auto-revert.yml before it acts.
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

const CONFIG = JSON.parse(readFileSync(new URL("./auto-revert.json", import.meta.url), "utf8"));

export async function check(repos, get, probe, probeIssues) {
  const lines = [];
  // More questions while GitHub is limiting the account get the same refusal and add to the load, so the first one ends the check.
  const limited = (repo, e) => lines.push(`::warning::GitHub is limiting the account's API calls (${e.message}), so what the token can do was not checked from ${repo} on; auto-revert still tries.`);
  for (const repo of repos) {
    let perms = null;
    try {
      perms = (await get(`/repos/${repo}`)).permissions ?? null;
    } catch (e) {
      if (e instanceof Limited) { limited(repo, e); break; }
      lines.push(`::warning::${repo}: the token cannot read the repository (${e.message}), so auto-revert cannot report there.`);
      continue;
    }
    // permissions.push only says the account may push; a fine-grained token without Contents write still gets 403, so ask the write door itself.
    let write = !!perms?.push;
    if (write && probe) {
      try {
        write = await probe(repo);
      } catch (e) {
        if (e instanceof Limited) { limited(repo, e); break; }
        // This check only reports; a dropped connection here must not stop the step that follows it.
        lines.push(`::warning::${repo}: could not tell whether the token may write (${e.cause?.message ?? e.message}); auto-revert still tries.`);
        continue;
      }
    }
    // Issues is its own permission on a fine-grained token, so the contents answer says nothing about it.
    let issues = null, unsure = "";
    if (probeIssues) {
      try {
        issues = await probeIssues(repo);
      } catch (e) {
        if (e instanceof Limited) { limited(repo, e); break; }
        unsure = e.cause?.message ?? e.message;
      }
    }
    const can = { read: !!perms?.pull, write };
    const said = !probeIssues ? "" : `, write (issues) ${issues === null ? "unknown" : issues ? "yes" : "no"}`;
    lines.push(`${repo}: read ${can.read ? "yes" : "no"}, write (contents and pull requests) ${can.write ? "yes" : "no"}${said}`);
    if (!can.write) lines.push(`::warning::${repo}: the token has no write access, so auto-revert cannot push its verify branches or report there.`);
    if (issues === false) lines.push(`::warning::${repo}: the token cannot write issues, so a red-main report there cannot be opened, updated or closed. Give the token Issues: read and write.`);
    if (unsure) lines.push(`::warning::${repo}: could not tell whether the token may write issues (${unsure}).`);
  }
  return lines;
}

// GitHub also answers 403 when the account has used up its API calls for the hour, or sent too many at once (which it may say only
// in the message). Neither says anything about what the token may do.
export class Limited extends Error {}
export const stopIfLimited = async (r) => {
  if (r.status !== 403 && r.status !== 429) return;
  const { message = "" } = await r.json().catch(() => ({}));
  if (r.headers.get("x-ratelimit-remaining") === "0" || r.headers.get("retry-after") || /rate limit/i.test(message)) {
    throw new Limited(message.split(". ")[0] || `HTTP ${r.status}`);
  }
};

const api = async (path) => {
  const r = await fetch(`https://api.github.com${path}`, { headers: { authorization: `Bearer ${process.env.GH_TOKEN}`, accept: "application/vnd.github+json" } });
  await stopIfLimited(r);
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  return r.json();
};

const send = (method, path, body) => fetch(`https://api.github.com${path}`, {
  method,
  headers: { authorization: `Bearer ${process.env.GH_TOKEN}`, accept: "application/vnd.github+json" },
  body: JSON.stringify(body),
});

const mayWrite = async (r) => {
  await stopIfLimited(r);
  return r.status !== 403 && r.status !== 404;
};

// Creating a ref from an impossible sha is refused with 422 when the token may write and 403/404 when it may not; nothing is created.
export const probeWrite = async (repo, call = send) =>
  await mayWrite(await call("POST", `/repos/${repo}/git/refs`, { ref: "refs/heads/auto-revert/token-probe", sha: "0".repeat(40) }));

// Opening an issue is no test: on a public repository GitHub lets a fine-grained token do that without the Issues permission.
// Editing one needs it. So this edits the newest issue to a milestone that can't exist: 422 when the token may write issues, 403/404
// when it may not, and nothing changes. A pull request won't do, since Pull requests write covers those. Any other answer, or a
// repository with no issue to ask about, is "could not tell".
export const NO_SUCH_MILESTONE = 99999999;
export const probeIssueWrite = async (repo, call = send) => {
  const [owner, name] = repo.split("/");
  const query = "query($owner:String!,$name:String!){repository(owner:$owner,name:$name){issues(last:1){nodes{number}}}}";
  const found = await (await call("POST", "/graphql", { query, variables: { owner, name } })).json();
  const number = found.data?.repository?.issues.nodes[0]?.number;
  if (!number) throw new Error("no issue to ask about");
  const r = await call("PATCH", `/repos/${repo}/issues/${number}`, { milestone: NO_SUCH_MILESTONE });
  if (!(await mayWrite(r))) return false;
  if (r.status === 422) return true;
  throw new Error(`HTTP ${r.status}`);
};

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const enabled = Object.entries(CONFIG.repos).filter(([, c]) => c.enabled).map(([r]) => r);
  for (const l of await check(enabled, api, probeWrite, probeIssueWrite)) console.log(l);
}
