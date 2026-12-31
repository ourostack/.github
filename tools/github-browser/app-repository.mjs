#!/usr/bin/env node
// Lets a GitHub App into one more repository of an organization, and changes nothing else about it. GitHub's API refuses
// this for the token `gh` holds, so it uses the App's settings page as GITHUB_USER (default arimendelow) through browser.mjs.
//
//   node tools/github-browser/app-repository.mjs ourostack ouro-idea-boards drift-remote           # the App's slug, then the repository
//   node tools/github-browser/app-repository.mjs ourostack ouro-idea-boards drift-remote --check   # does all but press Save
import { execFileSync } from "node:child_process";
import { openAs } from "./browser.mjs";
import { whatPageShows } from "./passkey.mjs";
import { awaitSudo, onSudoPage } from "./sudo.mjs";

const [org, slug, name] = process.argv.slice(2).filter((a) => !a.startsWith("--"));
const check = process.argv.includes("--check");
if (!org || !slug || !name) { console.error("usage: app-repository.mjs <organization> <App slug> <repository> [--check]"); process.exit(2); }
const api = (path) => JSON.parse(execFileSync("gh", ["api", path], { encoding: "utf8" }));

const repository = String(api(`repos/${org}/${name}`).id);
const app = api(`orgs/${org}/installations?per_page=100`).installations.find((i) => i.app_slug === slug);
if (!app) throw new Error(`${org} has no installed App called ${slug}`);
if (app.repository_selection === "all") { console.log(`${slug} already has every repository of ${org}`); process.exit(0); }

const url = `https://github.com/organizations/${org}/settings/installations/${app.id}`;
const session = await openAs();
const { page, close } = session;
try {
  const form = page.locator(`form[action$="/settings/installations/${app.id}/update"]`);
  // The page keeps the chosen repositories in hidden fields, by id.
  const chosen = async () => (await form.locator('[name="repository_ids[]"]').evaluateAll((all) => all.map((e) => e.value))).sort();
  const open = async () => {
    await page.goto(url);
    // An older sign-in is asked to "Confirm access" here.
    await form.or(page.locator("text=Confirm access >> visible=true")).first().waitFor({ timeout: 120_000 }).catch(() => {});
    if (await onSudoPage(page)) await awaitSudo(session, { what: `let ${slug} into ${org}/${name}` });
    await form.waitFor({ timeout: 60_000 }).catch(async () => { throw new Error(`the App's settings didn't open. The page showed ${await whatPageShows(page)}`); });
    return chosen();
  };
  const before = await open();
  if (before.includes(repository)) console.log(`${slug} already has ${org}/${name}`);
  else {
    await form.getByRole("button", { name: "Select repositories" }).click();
    await form.locator("input[name=filter]").fill(name);
    await page.getByRole("option", { name: new RegExp(`^\\s*${org}/${name.replace(/\./g, "\\.")}(\\s|$)`) }).click();
    await form.locator(`[name="repository_ids[]"][value="${repository}"]`).waitFor({ state: "attached" });
    const wanted = [...before, repository].sort().join();
    if ((await chosen()).join() !== wanted) throw new Error("the page would change more than this one repository, so nothing was saved");
    if (check) console.log(`${slug} doesn't have ${org}/${name}; everything but Save worked`);
    else {
      await form.getByRole("button", { name: "Save", exact: true }).click();
      await page.getByText("was updated for the").first().waitFor();
      if ((await open()).join() !== wanted) throw new Error(`GitHub doesn't show ${org}/${name} on ${url} after Save`);
      console.log(`${slug} has ${org}/${name} now, beside the ${before.length} it had`);
    }
  }
} finally { await close(); }
