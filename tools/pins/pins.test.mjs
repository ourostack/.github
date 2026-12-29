import { test } from "node:test";
import assert from "node:assert/strict";
import { behind, body, newestTags, oldPins } from "./pins.mjs";

const sha = (c) => c.repeat(40);
const refs = [
  { name: "lists/v9", target: { oid: sha("9") } },
  { name: "lists/v10", target: { oid: sha("e"), target: { oid: sha("a") } } },
  { name: "lists/v2", target: { oid: sha("2") } },
  { name: "v1.2.3", target: { oid: sha("1") } },
];
const uses = (ref, tool = "lists") => `    uses: ourostack/.github/.github/workflows/${tool}-reusable.yml@${ref}`;

test("the newest tag is the highest number, and an annotated tag gives its commit", () => {
  assert.deepEqual([...newestTags(refs)], [["lists", { version: 10, sha: sha("a") }]]);
});

test("a pin on an older commit or tag is named, and one on the newest, on main or in a comment is not", () => {
  const text = [uses(`${sha("9")} # v9`), uses(sha("a")), uses("main"), uses("lists/v9"), uses("lists/v10"), `#${uses(sha("9"))}`, uses(sha("9"), "untagged"), `    uses: "ourostack/.github/.github/workflows/lists-reusable.yml@${sha("2")}"`].join("\n");
  assert.deepEqual(oldPins(text, newestTags(refs)).map((p) => [p.line, p.ref]), [[1, sha("9")], [4, "lists/v9"], [8, sha("2")]]);
});

const checkout = (ref, rest) => ["      - uses: actions/checkout@v4", "        with:", "          repository: ourostack/.github", `          ref: ${ref}`, ...rest];

test("a checkout of this repository and a raw file are pins too, each with its own line to use", () => {
  const text = [
    ...checkout(`${sha("9")} # lists/v9`, ["          sparse-checkout: tools/lists"]),
    `      - run: curl -fsSL https://raw.githubusercontent.com/ourostack/.github/${sha("9")}/tools/lists/run.sh | sh`,
    ...checkout(sha("a"), ["          sparse-checkout: tools/lists"]),
    ...checkout("main", ["          sparse-checkout: tools/lists"]),
  ].join("\n");
  assert.deepEqual(oldPins(text, newestTags(refs)).map((p) => [p.line, p.use]), [[4, `ref: ${sha("a")} # lists/v10`], [6, `raw.githubusercontent.com/ourostack/.github/${sha("a")}/tools/lists/`]]);
});

test("a checkout of everything counts for the tool its file runs, and one of another tool doesn't", () => {
  const whole = [...checkout(sha("9"), ["          path: ours"]), "      - run: node ours/tools/lists/run.mjs"].join("\n");
  assert.deepEqual(oldPins(whole, newestTags(refs)).map((p) => p.tool), ["lists"]);
  assert.deepEqual(oldPins(checkout(sha("9"), ["          sparse-checkout: tools/lists-other"]).join("\n"), newestTags(refs)), []);
});

const github = (repos, compare = "behind") => ({
  get: async () => ({ status: compare }),
  send: async (_method, _path, { query, variables }) => {
    if (query.includes("refs/tags/")) return { data: { repository: { refs: { nodes: refs, pageInfo: { hasNextPage: false } } } } };
    const at = Number(variables.after ?? 0);
    return { data: { organization: { repositories: { nodes: repos.slice(at, at + 1), pageInfo: { hasNextPage: at + 1 < repos.length, endCursor: String(at + 1) } } } } };
  },
});
const repo = (nameWithOwner, text) => ({ nameWithOwner, defaultBranchRef: { name: "main" }, object: text === undefined ? null : { entries: [{ name: "lists.yml", object: { text } }] } });

test("every page of repositories is read, and one with no workflows is passed over", async () => {
  const found = await behind(github([repo("o/none"), repo("o/old", uses(sha("9")))]), ["o"]);
  assert.deepEqual(found.map((f) => f.repo), ["o/old"]);
  assert.match(body(found), new RegExp(`lists-reusable\\.yml@${sha("a")} # v10`));
});

test("a pin past the newest tag is left alone, so nobody moves it back", async () => {
  assert.deepEqual(await behind(github([repo("o/ahead", uses(sha("b")))], "ahead"), ["o"]), []);
});

test("an answer with errors stops the run, so a repository GitHub didn't return never counts as current", async () => {
  await assert.rejects(behind({ send: async () => ({ data: null, errors: [{ message: "rate limit" }] }) }, ["o"]), /rate limit/);
});
