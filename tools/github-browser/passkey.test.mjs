import assert from "node:assert/strict";
import { test } from "node:test";
import { sharedPasskey, signInAfresh, signInWithPasskey, whatPageShows } from "./passkey.mjs";

// A GitHub sign-in page and a virtual key, recording the order of everything that touches the passkey.
const setup = ({ offered = true, readyAt = 0, state = "wait", signs = true, after = { login: "octo", path: "/", trouble: "" }, saveFails = false, settleFails = false } = {}) => {
  const log = [];
  const opened = [];
  let held;
  let looks = 0;
  const cdp = {
    send: async (method, params) => {
      const name = method.replace("WebAuthn.", "");
      if (name === "addVirtualAuthenticator") return { authenticatorId: "a1" };
      if (name === "getCredentials") return { credentials: held ? [held] : [] };
      if (name === "addCredential") { held = { ...params.credential }; log.push(`key in, sends ${held.signCount + 1}`); }
      if (name === "disable") log.push("key out");
      return {};
    },
    detach: async () => {},
  };
  const page = {
    context: () => ({ newCDPSession: async () => cdp }),
    goto: async (url) => { opened.push(url); },
    url: () => "https://github.com/login?x=1",
    waitForTimeout: async () => {},
    evaluate: async (code) => {
      if (code.includes("webauthn-get")) return ++looks >= readyAt ? "ready" : state;
      if (!code.includes(".click()")) return after;
      if (looks < readyAt) return false;
      if (offered) { if (signs) held.signCount += 1; log.push("pressed"); }
      return offered;
    },
  };
  const key = {
    username: "Octo",
    credential: { credentialId: "c", rpId: "github.com", privateKey: "p" },
    next: async () => { if (saveFails) throw new Error("the count did not save"); log.push("saved 8"); return 8; },
    settle: async (n) => { log.push(`settled ${n}`); if (settleFails) throw new Error("vault away"); },
  };
  return { page, log, opened, looks: () => looks, options: { passkey: async () => key, timeoutMs: 20, buttonMs: 20 } };
};

test("saves the next count before the key goes in, presses once, then settles the count and unplugs the key", async () => {
  const { page, log, options } = setup();
  assert.equal(await signInWithPasskey(page, "octo", options), "octo");
  assert.deepEqual(log, ["saved 8", "key in, sends 8", "pressed", "settled 8", "key out"]);
});

test("a button that comes late is waited for before a count is saved, then pressed once", async () => {
  const { page, log, options } = setup({ readyAt: 4 });
  assert.equal(await signInWithPasskey(page, "octo", { ...options, buttonMs: 60_000 }), "octo");
  assert.deepEqual(log, ["saved 8", "key in, sends 8", "pressed", "settled 8", "key out"]);
});

test("a button that never works saves no count and says the passkey was not pressed", async () => {
  for (const state of ["wait", "none"]) {
    const { page, log, looks, options } = setup({ readyAt: Infinity, state, after: { login: "", path: "/login", title: "Sign in to GitHub" } });
    await assert.rejects(signInWithPasskey(page, "octo", options), /no working passkey button, so the passkey was not pressed\. The page showed \/login, titled "Sign in to GitHub"/);
    assert.deepEqual(log, ["key out"]);
    if (state === "none") assert.equal(looks(), 1);
  }
});

test("a pressed passkey that did not sign is not called a refusal", async () => {
  const { page, options } = setup({ signs: false, after: { login: "", path: "/login", trouble: "" } });
  await assert.rejects(signInWithPasskey(page, "octo", options), /pressed but did not sign/);
});

test("a count that did not save stops before the key goes in", async () => {
  const { page, log, options } = setup({ saveFails: true });
  await assert.rejects(signInWithPasskey(page, "octo", options), /did not save/);
  assert.deepEqual(log, ["key out"]);
});

test("a refusal says what GitHub said, presses once and still settles the count", async () => {
  const { page, log, options } = setup({ after: { login: "", path: "/session", trouble: "Passkey refused" } });
  await assert.rejects(signInWithPasskey(page, "octo", options), (e) => e.exit === 3 && /it said "Passkey refused"/.test(e.message));
  assert.deepEqual(log.filter((l) => /pressed|settled/.test(l)), ["pressed", "settled 8"]);
});

test("any other page stops with where it stayed, and a count that can't be settled is never hidden", async () => {
  const stuck = setup({ after: { login: "", path: "/sessions/two-factor", trouble: "" }, settleFails: true });
  await assert.rejects(signInWithPasskey(stuck.page, "octo", stuck.options), /showed \/sessions\/two-factor.*count could not be saved: vault away/);
  const signedIn = setup({ settleFails: true });
  await assert.rejects(signInWithPasskey(signedIn.page, "octo", signedIn.options), /vault away/);
  assert.equal(signedIn.log.at(-1), "key out");
});

test("a button that goes before the press, or a passkey for someone else, stops", async () => {
  const none = setup({ offered: false, after: { login: "", path: "/login", title: "Sign in to GitHub" } });
  await assert.rejects(signInWithPasskey(none.page, "octo", none.options), /took its passkey button away before it could be pressed\. The page showed \/login, titled "Sign in to GitHub"/);
  const other = setup();
  await assert.rejects(signInWithPasskey(other.page, "hubot", other.options), /signs in Octo, not hubot/);
  assert.deepEqual(other.log, []);
});

test("a refusal carries what the page showed: its address, title, heading, message and buttons", async () => {
  const { page, options } = setup({ after: { login: "", path: "/session", title: "Sign in to GitHub", headings: ["Verify it's you"], trouble: "Passkey refused", buttons: ["Use GitHub Mobile", "Sign in"] } });
  await assert.rejects(signInWithPasskey(page, "octo", options), (e) => {
    for (const part of ["/session", 'titled "Sign in to GitHub"', "headed \"Verify it's you\"", 'it said "Passkey refused"', 'offering "Use GitHub Mobile", "Sign in"']) assert.ok(e.message.includes(part), `${part} is missing from: ${e.message}`);
    return e.exit === 3;
  });
});

test("what a page showed never includes an email address or anything that looks like a token", async () => {
  const token = `github_pat_${"A1b2".repeat(12)}`;
  const page = { evaluate: async () => ({ path: `/password_reset/${"c0de".repeat(8)}`, title: "Settings", headings: [`Your token ${token}`], trouble: "We wrote to octo@example.com", buttons: ["Copy"] }) };
  const shown = await whatPageShows(page);
  assert.doesNotMatch(shown, /github_pat|A1b2|c0de|octo@/);
  assert.match(shown, /We wrote to …/);
  assert.match(await whatPageShows({ evaluate: async () => ({ path: "/settings/personal-access-tokens/new", title: "Confirm access" }) }), /^\/settings\/personal-access-tokens\/new, titled "Confirm access"$/);
  assert.match(await whatPageShows({ evaluate: async () => { throw new Error("closed"); } }), /could not be read/);
});

// A browser's cookies, as Playwright's context holds them.
const cookieJar = (...names) => {
  const jar = { cookies: names.map((name) => ({ name, domain: name === "elsewhere" ? "example.com" : "github.com", value: `old ${name}` })) };
  const context = {
    cookies: async () => [...jar.cookies],
    clearCookies: async ({ domain, name = /./ }) => { jar.cookies = jar.cookies.filter((c) => !(domain.test(c.domain) && name.test(c.name))); },
    addCookies: async (more) => { jar.cookies.push(...more); },
  };
  return { jar, page: { context: () => context } };
};
const names = (jar) => jar.cookies.map((c) => c.name).sort();

test("signing in afresh sets the old session aside first, and keeps the switcher's accounts and other sites", async () => {
  const { jar, page } = cookieJar("user_session", "_device_id", "logged_in", "saved_user_sessions", "elsewhere");
  let during;
  const signIn = async (p, user) => { during = names(jar); jar.cookies.push({ name: "user_session", domain: "github.com", value: "new" }); return user; };
  assert.equal(await signInAfresh(page, "octo", { signIn }), "octo");
  assert.deepEqual(during, ["elsewhere", "saved_user_sessions"]);
  assert.deepEqual(jar.cookies.filter((c) => c.name === "user_session").map((c) => c.value), ["new"]);
});

test("a refused fresh sign-in tries once, puts the old session back and says what GitHub said", async () => {
  const before = ["user_session", "_device_id", "saved_user_sessions", "elsewhere"];
  const { jar, page } = cookieJar(...before);
  let tries = 0;
  const signIn = async () => { tries++; jar.cookies.push({ name: "logged_in", domain: "github.com", value: "no" }); throw new Error("GitHub said no"); };
  await assert.rejects(signInAfresh(page, "octo", { signIn }), /GitHub said no/);
  assert.equal(tries, 1);
  assert.deepEqual(names(jar), [...before].sort());
  assert.ok(jar.cookies.every((c) => c.value.startsWith("old ")));
  page.context().addCookies = async () => { throw new Error("browser gone"); };
  await assert.rejects(signInAfresh(page, "octo", { signIn }), /GitHub said no.*could not be put back: browser gone/);
});

test("without an Ouro CLI that can do it, the error says what to run", async () => {
  await assert.rejects(sharedPasskey({ load: () => { throw new Error("no such file"); } }), (e) => e.exit === 3 && /ouro self-update/.test(e.message));
  const asked = [];
  await sharedPasskey({ load: () => ({ sharedPasskeySignIn: (...args) => asked.push(args) }) });
  assert.deepEqual(asked, [["slugger", "github.com"]]);
});
