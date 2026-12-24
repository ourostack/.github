// Signs the tool's own Edge profile in to github.com, and answers GitHub's "Confirm access", with the passkey the owner shares in Bitwarden, with no person and
// no copy of anyone's browser. The installed Ouro CLI holds the passkey and its signature counter: GitHub refuses a key
// whose count goes backwards, and the owner uses the same key, so every press saves its next count to the vault first.
// Same steps as scripts/github-owner-browser.cjs and edge-devtools.cjs in ourostack/ouroboros.
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { join } from "node:path";

/** The one account whose passkey is shared with the agent. */
export const PASSKEY_USER = "arimendelow";

const VAULT_AGENT = "slugger";
const SHARED_LOGINS = join(homedir(), ".ouro-cli/CurrentVersion/node_modules/@ouro.bot/cli/dist/repertoire/shared-logins.js");
const refuse = (message) => Object.assign(new Error(message), { exit: 3 });

/** The installed CLI's shared passkey for github.com: { username, credential, next(observed), settle(observed) }. */
export async function sharedPasskey({ load = () => createRequire(import.meta.url)(SHARED_LOGINS) } = {}) {
  let cli;
  try { cli = load(); } catch { cli = {}; }
  if (typeof cli.sharedPasskeySignIn !== "function") throw refuse("this Mac's Ouro CLI is missing or too old to sign in to GitHub with the shared passkey: run `ouro self-update` (or `npx ouro.bot@latest` where it isn't installed), then rerun");
  return cli.sharedPasskeySignIn(VAULT_AGENT, "github.com");
}

const press = (label) => `(() => {
  const button = [...document.querySelectorAll("button, a.btn, input[type=submit]")]
    .find((e) => e.offsetParent !== null && !e.disabled && ${label}.test((e.innerText || e.value || "").trim()));
  if (button) button.click();
  return !!button;
})()`;
const LOOK = `(() => ({
  login: document.querySelector('meta[name="user-login"]')?.content ?? "",
  path: location.pathname,
  confirming: document.readyState !== "complete" || /confirm access/i.test(document.body.innerText),
  trouble: [...document.querySelectorAll(".flash-error, .js-flash-alert, [role=alert]")].filter((e) => e.checkVisibility({ checkVisibilityCSS: true })).map((e) => e.innerText.trim()).find(Boolean) ?? "",
}))()`;

/**
 * Signs `page`'s browser in to github.com as `user` and returns the login. It presses the passkey button once and never
 * retries: a refusal, a human check or any other page stops with what GitHub showed, for the caller to report.
 */
export const signInWithPasskey = (page, user, options) => pressPasskey(page, user, {
  open: () => page.goto("https://github.com/login", { waitUntil: "load" }),
  label: /^(Sign in with a passkey|Continue with passkey)$/i,
  asked: "sign-in",
  done: () => true,
}, options);

/** Answers the "Confirm access" that `page` is showing, by the same rules, and returns the login once GitHub has moved on from it. */
export const confirmWithPasskey = (page, user, options) => pressPasskey(page, user, {
  open: async () => {},
  label: /passkey|security key/i,
  asked: "\"Confirm access\"",
  done: (seen) => !seen.confirming,
}, options);

async function pressPasskey(page, user, { open, label, asked, done }, { passkey = sharedPasskey, timeoutMs = 45_000 } = {}) {
  const key = await passkey();
  if (key.username?.toLowerCase() !== user.toLowerCase()) throw refuse(`the shared GitHub passkey signs in ${key.username || "an unnamed account"}, not ${user}`);
  const cdp = await page.context().newCDPSession(page);
  let authenticatorId;
  const count = async () => (await cdp.send("WebAuthn.getCredentials", { authenticatorId })).credentials[0]?.signCount;
  const answer = async () => {
    await cdp.send("WebAuthn.enable", {});
    ({ authenticatorId } = await cdp.send("WebAuthn.addVirtualAuthenticator", { options: { protocol: "ctap2", transport: "internal", hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true } }));
    await open();
    // The key goes in only once its next count is saved, so nothing can sign with a count the vault doesn't hold.
    // The authenticator adds one for each signature, so it starts one below the number to send.
    const send = await key.next(0);
    await cdp.send("WebAuthn.addCredential", { authenticatorId, credential: { ...key.credential, signCount: send - 1 } });
    if (!(await page.evaluate(press(label)))) throw refuse(`GitHub's ${asked} page offered no passkey button (at ${new URL(page.url()).pathname})`);
    let seen = { login: "", path: new URL(page.url()).pathname, trouble: "" };
    for (const end = Date.now() + timeoutMs; Date.now() < end;) {
      await page.waitForTimeout(1000);
      seen = (await page.evaluate(LOOK).catch(() => undefined)) ?? seen; // the page is between two documents
      if (seen.login.toLowerCase() === user.toLowerCase() && done(seen)) return seen.login;
      if (seen.trouble) break;
    }
    throw refuse(`GitHub did not accept the passkey for ${asked} as ${user}: ${seen.trouble ? `it said "${seen.trouble}"` : `the page stayed at ${seen.path}`}. Don't retry; report it`);
  };
  let outcome;
  try { outcome = { login: await answer() }; } catch (error) { outcome = { error }; }
  // Whatever happened, the vault must not be left behind a count GitHub has seen, or the owner's own copy is refused.
  try {
    const reached = authenticatorId && (await count());
    if (reached !== undefined) await key.settle(reached);
  } catch (error) {
    outcome.error ??= error;
    if (outcome.error !== error) outcome.error.message += ` (and the passkey's count could not be saved: ${error.message})`;
  }
  // Unplug the key, so no later page in this browser can sign with it.
  await cdp.send("WebAuthn.disable", {}).catch(() => {});
  await cdp.detach().catch(() => {});
  if (outcome.error) throw outcome.error;
  return outcome.login;
}
