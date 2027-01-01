// Whether merging a pull request makes a version of a workflow file that no branch has yet. GitHub refuses that to an app
// without the `workflows` permission, with a queue (#1093) and without one (#1118), both tried with every merge method. It makes
// none while the base still has the file as it was where the branch started, because the merged file is then the branch's own.
export const isWorkflow = (path) => Boolean(path?.startsWith(".github/workflows/"));

export const comparePath = (repo, base, head) => `repos/${repo}/compare/${encodeURIComponent(base)}...${head}?per_page=100`;

// Reads each file at the base, where the branch started and at its head.
export function versionsQuery(repo, { base, start, head }, paths) {
  const [owner, name] = repo.split("/");
  const object = (as, expression) => `${as}:object(expression:${JSON.stringify(expression)}){oid}`;
  return `query{repository(owner:"${owner}",name:"${name}"){${Object.entries({ base, start, head })
    .flatMap(([at, sha]) => [object(at, sha), ...paths.map((path, i) => object(`${at}${i}`, `${sha}:${path}`))]).join(" ")}}}`;
}

export function hasNewVersion(found, paths) {
  // A commit GitHub can't find would look like one without the file.
  if (["base", "start", "head"].some((at) => !found?.[at])) throw new Error("GitHub doesn't have one of its commits");
  const oid = (as) => found[as]?.oid;
  return paths.some((_, i) => oid(`base${i}`) !== oid(`start${i}`) && oid(`base${i}`) !== oid(`head${i}`));
}
