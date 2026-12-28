// Signs the tool's own Edge profile in to github.com with the passkey the owner shares in Bitwarden, with no person and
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

const BUTTON = `[...document.querySelectorAll("button, a.btn, input[type=submit]")]
    .find((e) => e.offsetParent !== null && !e.disabled && /^(Sign in with a passkey|Continue with passkey)$/i.test((e.innerText || e.value || "").trim()))`;
// GitHub adds the button from a script, on a busy Mac over a minute after the form, and a press before that script is there
// does nothing. The page's load event doesn't show it, and can itself be slower than Playwright's 30 seconds. "none" is a page with neither the button nor the sign-in form.
const READY = `(() => {
  const button = ${BUTTON};
  if (button && customElements.get("webauthn-get")) return "ready";
  return button || document.querySelector('input[name="password"]') ? "wait" : "none";
})()`;
const PRESS = `(() => {
  const button = ${BUTTON};
  if (button) button.click();
  return !!button;
})()`;
const LOOK = `(() => {
  const shown = (selector) => [...document.querySelectorAll(selector)].filter((e) => e.checkVisibility({ checkVisibilityCSS: true })).map((e) => (e.innerText || e.value || "").trim()).filter(Boolean);
  return {
    login: document.querySelector('meta[name="user-login"]')?.content ?? "",
    path: location.pathname,
    title: document.title,
    headings: shown("main h1, main h2"),
    trouble: shown(".flash-error, .js-flash-alert, [role=alert]")[0] ?? "",
    buttons: shown("main button, main a.btn, main input[type=submit]"),
  };
})()`;

// An error message can end up in a log or an issue, so email addresses and anything long enough to be a token are left out.
const safe = (text) => String(text).replace(/\S+@\S+/g, "…").replace(/\w{20,}/g, "…").replace(/\s+/g, " ").trim().slice(0, 200);
const describe = ({ path, title, headings = [], trouble, buttons = [] }) => {
  const list = (all) => all.slice(0, 6).map((text) => `"${safe(text)}"`).join(", ");
  return [safe(path), title && `titled "${safe(title)}"`, headings.length && `headed ${list(headings)}`, trouble && `it said "${safe(trouble)}"`, buttons.length && `offering ${list(buttons)}`].filter(Boolean).join(", ");
};

/** What a sign-in or "Confirm access" page showed, for an error message: address, title, headings, GitHub's own message and the buttons. */
export const whatPageShows = async (page) => { try { return describe(await page.evaluate(LOOK)); } catch { return "a page that could not be read"; } };

const GITHUB = /(^|\.)github\.com$/;

/**
 * Signs `user` in again in a browser that is already signed in, because GitHub doesn't ask a new sign-in to "Confirm
 * access". It sets GitHub's cookies aside, so the old session isn't signed out on GitHub, and keeps only the list of
 * accounts in GitHub's switcher. The device's cookie goes too: with it, GitHub offers another passkey button, built like
 * the one on "Confirm access" that did not get through. If the sign-in fails, the old session is put back.
 */
export async function signInAfresh(page, user, { signIn = signInWithPasskey, ...options } = {}) {
  const context = page.context();
  const old = (await context.cookies()).filter((c) => GITHUB.test(c.domain));
  try {
    await context.clearCookies({ domain: GITHUB, name: /^(?!saved_user_sessions$)/ });
    return await signIn(page, user, options);
  } catch (error) {
    try {
      await context.clearCookies({ domain: GITHUB });
      await context.addCookies(old);
    } catch (e) { error.message += ` (and the profile's earlier session could not be put back: ${e.message})`; }
    throw error;
  }
}

// Chosen by the agent that fixed this, 28 December 2026: the slowest button seen took over a minute, at a load of about 800,
// so five minutes is a guess with room to spare. It matches github-owner-browser.cjs in ourostack/ouroboros.
const BUTTON_MS = 300_000;

/**
 * Signs `page`'s browser in to github.com as `user` and returns the login. It waits up to
 * `buttonMs` for the passkey button to work, saves the next count, presses once and never retries: a refusal, a human
 * check or any other page stops with what GitHub showed, for the caller to report.
 */
export async function signInWithPasskey(page, user, { passkey = sharedPasskey, timeoutMs = 45_000, buttonMs = BUTTON_MS } = {}) {
  const key = await passkey();
  if (key.username?.toLowerCase() !== user.toLowerCase()) throw refuse(`the shared GitHub passkey signs in ${key.username || "an unnamed account"}, not ${user}`);
  const cdp = await page.context().newCDPSession(page);
  let authenticatorId;
  const count = async () => (await cdp.send("WebAuthn.getCredentials", { authenticatorId })).credentials[0]?.signCount;
  const answer = async () => {
    await cdp.send("WebAuthn.enable", {});
    ({ authenticatorId } = await cdp.send("WebAuthn.addVirtualAuthenticator", { options: { protocol: "ctap2", transport: "internal", hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true } }));
    await page.goto("https://github.com/login", { waitUntil: "domcontentloaded", timeout: buttonMs });
    for (const end = Date.now() + buttonMs; ;) {
      const state = await page.evaluate(READY).catch(() => "wait"); // the page is between two documents
      if (state === "ready") break;
      if (state === "none" || Date.now() >= end) throw refuse(`GitHub's sign-in page offered no working passkey button, so the passkey was not pressed. The page showed ${await whatPageShows(page)}. Don't retry; report it`);
      await page.waitForTimeout(1000);
    }
    // The key goes in only once its next count is saved, so nothing can sign with a count the vault doesn't hold.
    // The authenticator adds one for each signature, so it starts one below the number to send.
    const send = await key.next(0);
    await cdp.send("WebAuthn.addCredential", { authenticatorId, credential: { ...key.credential, signCount: send - 1 } });
    if (!(await page.evaluate(PRESS))) throw refuse(`GitHub's sign-in page took its passkey button away before it could be pressed. The page showed ${await whatPageShows(page)}. Don't retry; report it`);
    let seen = { login: "", path: new URL(page.url()).pathname };
    for (const end = Date.now() + timeoutMs; Date.now() < end;) {
      await page.waitForTimeout(1000);
      seen = (await page.evaluate(LOOK).catch(() => undefined)) ?? seen; // the page is between two documents
      if (seen.login.toLowerCase() === user.toLowerCase()) return seen.login;
      if (seen.trouble) break;
    }
    const signed = await count().then((n) => n >= send, () => undefined);
    const what = signed === false ? `The passkey was pressed but did not sign, for sign-in as ${user}` : `GitHub did not accept the passkey for sign-in as ${user}`;
    throw refuse(`${what}. The page showed ${describe(seen)}. Don't retry; report it`);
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
