#!/usr/bin/env node
// Lets a GitHub App into one more repository of an organization. GitHub's API refuses this for the token `gh` holds, so it
// uses the App's settings page, signed in as arimendelow through browser.mjs.
//
//   node tools/github-browser/app-repository.mjs ourostack ouro-idea-boards drift-remote           # the App's slug, then the repository
//   node tools/github-browser/app-repository.mjs ourostack ouro-idea-boards drift-remote --check   # does all but press Save
//
// Save sends the whole list, so a repository somebody else adds in the seconds between opening the page and Save would be lost.
import { execFileSync } from "node:child_process";
import { openAs } from "./browser.mjs";
import { PASSKEY_USER, whatPageShows } from "./passkey.mjs";
import { awaitSudo, onSudoPage } from "./sudo.mjs";

const args = process.argv.slice(2);
const check = args[3] === "--check";
if (args.length !== (check ? 4 : 3) || args.slice(0, 3).some((a) => a.startsWith("-"))) {
  console.error("usage: app-repository.mjs <organization> <App slug> <repository> [--check]");
  process.exit(2);
}
const [org, slug] = args;
const api = (path) => JSON.parse(execFileSync("gh", ["api", path], { encoding: "utf8" }));

const { id, full_name: name } = api(`repos/${org}/${args[2]}`);
const app = api(`orgs/${org}/installations?per_page=100`).installations.find((i) => i.app_slug === slug.toLowerCase());
if (!app) throw new Error(`${org} has no installed App called ${slug}`);
if (app.suspended_at) throw new Error(`${slug} is suspended in ${org}`);
if (app.repository_selection === "all") { console.log(`${slug} already has every repository of ${org}`); process.exit(0); }

const url = `https://github.com/organizations/${org}/settings/installations/${app.id}`;
const load = { waitUntil: "domcontentloaded", timeout: 120_000 }; // a full Mac takes far longer than Playwright's 30 seconds
const session = await openAs(PASSKEY_USER);
const { page } = session;
page.setDefaultTimeout(60_000);
try {
  const form = page.locator(`form[action$="/settings/installations/${app.id}/update"]`);
  // The page keeps the chosen repositories in hidden fields, by id.
  const chosen = async () => (await form.locator('[name="repository_ids[]"]').evaluateAll((all) => all.map((e) => e.value))).sort();
  const open = async () => {
    await page.goto(url, load);
    // An older sign-in is asked to "Confirm access" here.
    await form.or(page.locator("text=Confirm access >> visible=true")).first().waitFor({ timeout: 120_000 }).catch(() => {});
    if (await onSudoPage(page)) await awaitSudo(session, { what: `let ${slug} into ${name}`, redo: () => page.goto(url, load) });
    await form.waitFor().catch(async () => { throw new Error(`the App's settings didn't open. The page showed ${await whatPageShows(page)}`); });
    const ids = await chosen();
    // Save would drop any the page had not loaded, so the list has to be as long as the page says it is.
    await form.getByText(new RegExp(`Selected ${ids.length} repositor`)).first().waitFor().catch(() => { throw new Error(`the page holds ${ids.length} repositories but doesn't say so, so nothing more was done`); });
    return ids;
  };
  const before = await open();
  if (before.includes(String(id))) console.log(`${slug} already has ${name}`);
  else {
    await form.getByRole("button", { name: "Select repositories" }).click();
    await form.locator("input[name=filter]").fill(name.split("/")[1]);
    await page.getByRole("option", { name: new RegExp(`^\\s*${name.replace(/\./g, "\\.")}(\\s|$)`) }).click();
    await form.locator(`[name="repository_ids[]"][value="${id}"]`).waitFor({ state: "attached" });
    const wanted = [...before, String(id)].sort().join();
    if ((await chosen()).join() !== wanted) throw new Error("the page would change more than this one repository, so nothing was saved");
    if (check) console.log(`${slug} doesn't have ${name}; everything but Save worked`);
    else {
      await form.getByRole("button", { name: "Save", exact: true }).click();
      await page.getByText("was updated for the").first().waitFor().catch(() => {}); // the list, read again, decides
      if ((await open()).join() !== wanted) throw new Error(`${url} doesn't show ${name} and the ${before.length} that were there after Save; look at it before you try again`);
      console.log(`${slug} has ${name} now, beside the ${before.length} it had`);
    }
  }
} catch (error) {
  console.error(error.message);
  process.exitCode = error.exit ?? 1;
} finally { await session.close(); }
