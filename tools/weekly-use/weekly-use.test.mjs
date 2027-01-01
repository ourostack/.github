import assert from "node:assert/strict";
import { test } from "node:test";
import { body, run } from "./weekly-use.mjs";

const DAY = 86_400_000;
const T0 = Date.parse("2026-12-28T15:00:00Z");
const day = (n) => T0 + n * DAY;

/** GitHub with made-up repositories, and this one's own issues. */
function github(repos, { items = [], homes = {}, passed = [], errors, perPage = 25 } = {}) {
  let now = T0;
  const node = ({ name, ...more }) => ({ nameWithOwner: name, isPrivate: false, homepageUrl: null, defaultBranchRef: { name: "main" }, releases: { nodes: [] }, testflight: { nodes: [] }, environments: { nodes: [] }, workflows: null, ...more });
  const read = async (path, { method = "GET", body } = {}) => {
    if (path === "/graphql") {
      const all = repos.filter((r) => r.name.startsWith(`${body.variables.owner}/`)).map(node).filter((r) => !body.variables.privacy || r.isPrivate === (body.variables.privacy === "PRIVATE"));
      const from = Number(body.variables.after ?? 0), to = from + perPage;
      return { errors, data: { repositoryOwner: { repositories: { pageInfo: { hasNextPage: to < all.length, endCursor: String(to) }, nodes: all.slice(from, to) } } } };
    }
    if (/^\/repos\/[^/]+\/[^/]+$/.test(path)) return { private: homes[path.slice(7)] };
    if (method === "POST") {
      const item = { number: items.length + 1, state: "open", state_reason: null, created_at: new Date(now).toISOString(), html_url: `https://example.com/${items.length + 1}`, ...body };
      items.push(item);
      return item;
    }
    const runs = path.match(/^\/repos\/([^/]+\/[^/]+)\/actions\/workflows\/([^/]+)\/runs/);
    if (runs) return { workflow_runs: passed.includes(`${runs[1]} ${runs[2]}`) ? [{}] : [] };
    const [, label, state, page] = path.match(/issues\?labels=([\w-]+)&state=(\w+).*&page=(\d+)/);
    return items.filter((i) => i.labels?.includes(label) && i.state === state).slice((page - 1) * 100, page * 100);
  };
  return { items, at: async (time, more) => run({ now: (now = time), read, log: () => {}, ...more }) };
}
const release = (name) => ({ name, releases: { nodes: [{ tagName: "v1" }] } });
const close = (item, reason = "completed") => Object.assign(item, { state: "closed", state_reason: reason });
const asked = ({ items }) => items.map((i) => i.title.match(/\S+\/\S+/)[0]);

test("the request checks who ships a matching site before use, without excluding a hosted site of ours", () => {
  for (const hidden of [false, true]) {
    const request = body({ repo: "ourostack/bakery", ways: ["its releases"], homepage: "https://bakery.example", hidden, inside: hidden });
    const find = request.slice(request.indexOf("2. **"), request.indexOf("3. **"));
    assert.match(find, /matching name alone isn't enough.*deployments, releases or store listing/);
    assert.match(find, /another company's credit.*not a fault or proof of ownership by itself/);
    assert.match(find, /file the outdated website link in ourostack\/bakery.*file nothing about their site.*don't contact them/);
    assert.match(find, /this repository itself still has live.*use that instead/);
    assert.match(find, /can't establish whether the site is ours.*don't use it or file its faults.*verified release.*waiting instructions/);
    assert.match(find, /nothing of ours is left.*--reason "not planned".*not as completed or waiting.*not next week/);
    assert.match(find, /site the repository still ships is ours to use and report faults in.*another company hosts it/);
  }
});

test("an app that ships is due once a week, and two runs in one week open one item", async () => {
  const g = github([release("ourostack/bakery")]);
  await g.at(day(0));
  await g.at(day(0) + 60_000);
  assert.deepEqual(asked(g), ["ourostack/bakery"]);
  close(g.items[0]);
  for (const n of [1, 3, 6]) await g.at(day(n));
  assert.equal(g.items.length, 1);
  await g.at(day(7) - 600_000); // GitHub starts scheduled runs early or late
  assert.equal(g.items.length, 2);
  assert.match(g.items[1].body, /\/issues\/1,/); // so the next one tries something else
});

test("an item still open is never doubled, however old it is", async () => {
  const g = github([release("ourostack/bakery")]);
  await g.at(day(0));
  await g.at(day(200));
  assert.equal(g.items.length, 1);
});

test("a repository that ships nothing isn't asked for", async () => {
  const g = github([
    { name: "ourostack/notes" },
    { name: "ourostack/previews", environments: { nodes: [{ name: "Preview", latestCompletedDeployment: {} }, { name: "copilot", latestCompletedDeployment: null }] } },
    { name: "ourostack/never-deployed", workflows: { entries: [{ name: "deploy.yml" }] } },
    { name: "ourostack/tested", workflows: { entries: [{ name: "ci.yml" }] } },
  ], { passed: ["ourostack/tested ci.yml"] });
  await g.at(day(0));
  assert.deepEqual(g.items, []);
});

test("each way of shipping counts by itself", async () => {
  const g = github([
    { name: "ourostack/phone", testflight: { nodes: [{ name: "12" }] } },
    { name: "spoonjoy/site", environments: { nodes: [{ name: "production", latestCompletedDeployment: {} }] } },
    { name: "ourostack/quiet-site", workflows: { entries: [{ name: "ci.yml" }, { name: "deploy.yml" }] } },
  ], { passed: ["ourostack/quiet-site deploy.yml"] });
  for (const n of [0, 1, 2]) await g.at(day(n));
  assert.deepEqual(asked(g).sort(), ["ourostack/phone", "ourostack/quiet-site", "spoonjoy/site"]);
});

test("deployment test workflows do not count as shipping", async () => {
  const g = github([
    { name: "ourostack/tests", workflows: { entries: [{ name: "deploy-site-test.yml" }, { name: "pages-tests.yaml" }] } },
    { name: "ourostack/phone", workflows: { entries: [{ name: "testflight.yml" }] } },
    { name: "ourostack/site", workflows: { entries: [{ name: "deploy-test.yml" }, { name: "deploy-site.yml" }] } },
  ], { passed: ["ourostack/tests deploy-site-test.yml", "ourostack/tests pages-tests.yaml", "ourostack/phone testflight.yml", "ourostack/site deploy-test.yml", "ourostack/site deploy-site.yml"] });
  await g.at(day(0));
  await g.at(day(1));
  assert.deepEqual(asked(g).sort(), ["ourostack/phone", "ourostack/site"]);
  assert.match(g.items.find((item) => item.title.includes("ourostack/site")).body, /`deploy-site\.yml`/);
});

test("one closed as not planned has nothing to use, so it's left alone for three months", async () => {
  const g = github([release("ourostack/library")]);
  await g.at(day(0));
  close(g.items[0], "not_planned");
  for (const n of [7, 30, 89]) await g.at(day(n));
  assert.equal(g.items.length, 1);
  await g.at(day(91));
  assert.equal(g.items.length, 2);
});

test("the week's uses are spread over its days, and every app gets one", async () => {
  const g = github(Array.from({ length: 15 }, (_, i) => release(`ourostack/app-${i}`)), { perPage: 4 });
  for (let n = 0; n < 14; n++) {
    const before = g.items.length;
    await g.at(day(n));
    await g.at(day(n) + 3_600_000); // a second run that day, as after a merge
    assert.ok(g.items.length - before <= 3);
    g.items.forEach((i) => close(i));
  }
  const counts = Object.values(Object.groupBy(asked(g), (name) => name)).map((l) => l.length);
  assert.deepEqual(counts, Array(15).fill(2));
});

test("a dry run opens nothing", async () => {
  const g = github([release("ourostack/bakery")]);
  await g.at(day(0), { dryRun: true });
  assert.deepEqual(g.items, []);
});

test("a list GitHub only partly gave is a failure, not a repository that ships nothing", async () => {
  const g = github([{ name: "ourostack/site", environments: { nodes: [{ name: "production", latestCompletedDeployment: null }] } }], { errors: [{ type: "FORBIDDEN" }] });
  await assert.rejects(g.at(day(0)), /could not read all of ourostack/);
});

const HOME = "arimendelow/kitchen";
const everywhere = () => [release("ourostack/bakery"), { ...release("ourostack/back-room"), isPrivate: true }, release("arimendelow/stall"), { ...release("arimendelow/pantry"), isPrivate: true }];

test("the two jobs ask for every app between them, and none twice", async () => {
  const open = github(everywhere()), rest = github(everywhere(), { homes: { [HOME]: true } });
  for (let n = 0; n < 7; n++) {
    await open.at(day(n));
    await rest.at(day(n), { theRest: true, home: HOME });
  }
  assert.deepEqual(asked(open), ["ourostack/bakery"]);
  assert.deepEqual(asked(rest).sort(), ["arimendelow/pantry", "arimendelow/stall", "ourostack/back-room"]);
});

test("a private app is never asked for where anybody can read it", async () => {
  for (const homes of [{ [HOME]: false }, {}]) {
    const g = github(everywhere(), { homes }), said = [];
    await assert.rejects(g.at(day(0), { theRest: true, home: HOME, log: (line) => said.push(line) }), /isn't private/);
    assert.deepEqual([g.items, said], [[], []]);
  }
});

test("the agent on a private app is sent nowhere public, and one on a public app is", async () => {
  const g = github(everywhere(), { homes: { [HOME]: true } });
  for (let n = 0; n < 7; n++) await g.at(day(n), { theRest: true, home: HOME });
  for (const { title, body } of g.items) {
    const hidden = /back-room|pantry/.test(title);
    assert.equal(/`probe\/` branch/.test(body), !hidden);
    assert.equal(/nowhere public/.test(body), hidden);
    assert.match(body, /This issue is private too/);
    assert.equal(/Label each one `weekly-use`/.test(body), title.includes("arimendelow/")); // nobody looks for issues there otherwise
    assert.doesNotMatch(body, /undefined/);
  }
  g.items.forEach((i) => close(i));
  await g.at(day(8), { theRest: true, home: HOME });
  assert.match(g.items.at(-1).body, /arimendelow\/kitchen\/issues\/\d+,/);
});
