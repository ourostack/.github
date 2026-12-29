import { test } from "node:test";
import assert from "node:assert/strict";
import { behind, body, newestTags, pins } from "./pins.mjs";

const sha = (c) => c.repeat(40);
const OLD = sha("0");
// main's commits, oldest first. extra/v1 came before lists/v10.
const MAIN = [OLD, sha("9"), sha("5"), sha("a"), sha("b")];
const refs = [
  { name: "lists/v9", target: { oid: sha("9"), committedDate: "2026-01-02T00:00:00Z" } },
  { name: "lists/v10", target: { oid: sha("e"), target: { oid: sha("a"), committedDate: "2026-01-04T00:00:00Z" } } },
  { name: "extra/v1", target: { oid: sha("5"), committedDate: "2026-01-03T00:00:00Z" } },
  { name: "auto-revert/v1", target: { oid: sha("5"), committedDate: "2026-01-03T00:00:00Z" } },
  { name: "v1.2.3", target: { oid: OLD } },
];
const commitOf = (ref) => { const t = refs.find((r) => r.name === ref.replace("refs/tags/", ""))?.target; return t ? (t.target ?? t).oid : ref; };

const github = (repos, fail) => ({
  get: async (path) => {
    if (fail) throw new Error(fail);
    const [base, head] = path.split("/compare/")[1].split("...").map((r) => MAIN.indexOf(commitOf(decodeURIComponent(r))));
    if (head < 0) throw new Error("GET: HTTP 404 Not Found");
    return { status: head > base ? "ahead" : head < base ? "behind" : "identical" };
  },
  send: async (_method, _path, { query, variables }) => {
    if (query.includes("refs/tags/")) return { data: { repository: { refs: { nodes: refs, pageInfo: { hasNextPage: false } } } } };
    const at = Number(variables.after ?? 0);
    return { data: { organization: { repositories: { nodes: repos.slice(at, at + 1), pageInfo: { hasNextPage: at + 1 < repos.length, endCursor: String(at + 1) } } } } };
  },
});
const repo = (nameWithOwner, text) => ({ nameWithOwner, defaultBranchRef: { name: "main" }, object: text === undefined ? null : { entries: [{ name: "lists.yml", object: { text } }] } });
const scan = (text) => behind(github([repo("o/r", text)]), ["o"]);

const uses = (ref, tool = "lists") => `    uses: ourostack/.github/.github/workflows/${tool}-reusable.yml@${ref}`;
const checkout = (ref, ...rest) => ["      - uses: actions/checkout@v4", "        with:", "          repository: ourostack/.github", `          ref: ${ref}`, ...rest.map((r) => `          ${r}`)].join("\n");
const raw = (ref) => `      - run: curl -fsSL https://raw.githubusercontent.com/ourostack/.github/${ref}/tools/lists/run.sh | sh`;

test("the newest tag is the highest number, and an annotated tag gives its commit", () => {
  assert.equal(newestTags(refs).get("lists").sha, sha("a"));
  assert.equal(newestTags(refs).get("lists").version, 10);
});

// Each way to write a pin, with the line its ref is on.
const FORMS = {
  "a call": [uses, 1],
  "a call in double quotes": [(r) => `    uses: "${uses(r).trim().slice(6)}"`, 1],
  "a call in single quotes": [(r) => `    uses: '${uses(r).trim().slice(6)}'`, 1],
  "a checkout of the tool's folder": [(r) => checkout(r, "sparse-checkout: tools/lists"), 4],
  "a folder in a list, with a slash first": [(r) => checkout(r, "sparse-checkout: |", "  brand", "  /tools/lists"), 4],
  "a folder with a dot first": [(r) => checkout(r, "sparse-checkout: ./tools/lists"), 4],
  "a checkout on one line": [(r) => `      - uses: actions/checkout@v4\n        with: { repository: ourostack/.github, ref: ${r}, sparse-checkout: tools/lists }`, 2],
  "a whole checkout whose file runs the tool": [(r) => `${checkout(r, "path: ours")}\n      - run: node ours/tools/lists/run.mjs`, 4],
  "a whole checkout run from the tool's folder": [(r) => `${checkout(r, "path: ours")}\n      - run: node run.mjs\n        working-directory: ours/tools/lists`, 4],
  "a folder with a semicolon after it": [(r) => `${checkout(r, "path: ours")}\n      - run: cd ours/tools/lists; node run.mjs`, 4],
  "a whole checkout entered first": [(r) => `${checkout(r, "path: ours")}\n      - run: cd ours && node tools/lists/run.mjs`, 4],
  "a checkout of all tools": [(r) => `${checkout(r, "sparse-checkout: tools")}\n      - run: node tools/lists/run.mjs`, 4],
  "a tool that lives in another folder": [(r) => checkout(r, "sparse-checkout: tools/red-main"), 4],
  "a raw file": [raw, 1],
};
for (const [name, [write, line]] of Object.entries(FORMS)) {
  test(`${name} is named when old, and making the change it asks for clears it`, async () => {
    for (const ref of [OLD, "lists/v9", "refs/tags/lists/v9"]) {
      const [pin, ...more] = await scan(write(ref));
      assert.deepEqual([pin?.line, pin?.ref, more.length], [line, ref, 0]);
      assert.deepEqual(await scan(write(ref).replace(pin.ref, pin.sha)), []);
    }
    for (const ref of ["main", "lists/v10", sha("a"), sha("b")]) assert.deepEqual(await scan(write(ref)), [], ref);
  });
}

test("a comment, a tool with no tag and a checkout of something else are not pins", () => {
  const tags = newestTags(refs);
  for (const other of ["brand", "tools/canary", "tools/lists-other"]) {
    const text = `${checkout(OLD, `sparse-checkout: ${other}`)}\n${checkout(sha("9"), "sparse-checkout: tools/lists")}\n      - run: node tools/lists/run.mjs`;
    assert.deepEqual(pins(text, tags).map((p) => [p.line, p.tools]), [[9, ["lists"]]], other);
  }
  assert.deepEqual(pins(`#${uses(OLD)}\n${uses(OLD, "untagged")}`, tags), []);
  assert.deepEqual(pins(checkout(`${OLD} # lists/v9`), tags).map((p) => p.tools), [["lists"]]);
});

test("a checkout isn't blamed for a tool that runs from another one or from a raw file", () => {
  const art = checkout(OLD, "path: art");
  const run = "      - run: node ours/tools/lists/run.mjs";
  const lines = (text) => pins(text, newestTags(refs)).map((p) => [p.line, p.ref]);
  assert.deepEqual(lines(`${art}\n${checkout(sha("a"), "path: ours")}\n${run}`), [[9, sha("a")]]);
  assert.deepEqual(lines(`${checkout(OLD, "sparse-checkout: brand", "path: tools")}\n${checkout(sha("a"), "path: ours")}\n${run}`), [[10, sha("a")]]);
  assert.deepEqual(lines(`${art}\n${raw(sha("a"))}`), [[6, sha("a")]]);
});

test("one place that takes two tools gets one change, which never takes either back", async () => {
  const both = (ref) => checkout(ref, "sparse-checkout: |", "  tools/lists", "  tools/extra");
  const [pin, ...more] = await scan(both(OLD));
  assert.deepEqual([pin.tools, pin.tag, more.length], [["lists", "extra"], "lists/v10", 0]);
  for (const ref of [pin.sha, "lists/v10"]) assert.deepEqual(await scan(both(ref)), []);
});

test("another tool's tag is old only when it came before this tool's", async () => {
  assert.equal((await scan(uses("lists/v9", "extra"))).length, 1);
  assert.deepEqual(await scan(uses("lists/v10", "extra")), []);
});

test("every page is read, and a pin that points at nothing is named without hiding the others", async () => {
  const found = await behind(github([repo("o/none"), repo("o/typo", uses(sha("7"))), repo("o/old", uses(OLD))]), ["o"]);
  assert.deepEqual(found.map((f) => f.repo), ["o/typo", "o/old"]);
  assert.match(body(found), new RegExp(`Change \`${OLD}\` to \`${sha("a")}\` \\(\`lists/v10\`\\)`));
});

test("when GitHub refuses, the run stops, so nothing counts as current", async () => {
  await assert.rejects(behind(github([repo("o/old", uses(OLD))], "GET: HTTP 403 rate limit"), ["o"]), /403/);
  await assert.rejects(behind({ send: async () => ({ data: null, errors: [{ message: "rate limit" }] }) }, ["o"]), /rate limit/);
});
