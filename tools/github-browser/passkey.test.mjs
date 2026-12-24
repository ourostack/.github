import assert from "node:assert/strict";
import { test } from "node:test";
import { confirmWithPasskey, sharedPasskey, signInWithPasskey } from "./passkey.mjs";

// A GitHub sign-in page and a virtual key, recording the order of everything that touches the passkey.
const setup = ({ offered = true, after = { login: "octo", path: "/", trouble: "" }, saveFails = false, settleFails = false } = {}) => {
  const log = [];
  const opened = [];
  let held;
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
      if (!code.includes(".click()")) return after;
      if (offered) { held.signCount += 1; log.push("pressed"); }
      return offered;
    },
  };
  const key = {
    username: "Octo",
    credential: { credentialId: "c", rpId: "github.com", privateKey: "p" },
    next: async () => { if (saveFails) throw new Error("the count did not save"); log.push("saved 8"); return 8; },
    settle: async (n) => { log.push(`settled ${n}`); if (settleFails) throw new Error("vault away"); },
  };
  return { page, log, opened, options: { passkey: async () => key, timeoutMs: 20 } };
};

test("saves the next count before the key goes in, presses once, then settles the count and unplugs the key", async () => {
  const { page, log, options } = setup();
  assert.equal(await signInWithPasskey(page, "octo", options), "octo");
  assert.deepEqual(log, ["saved 8", "key in, sends 8", "pressed", "settled 8", "key out"]);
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
  await assert.rejects(signInWithPasskey(stuck.page, "octo", stuck.options), /stayed at \/sessions\/two-factor.*count could not be saved: vault away/);
  const signedIn = setup({ settleFails: true });
  await assert.rejects(signInWithPasskey(signedIn.page, "octo", signedIn.options), /vault away/);
  assert.equal(signedIn.log.at(-1), "key out");
});

test("a page with no passkey button, or a passkey for someone else, stops", async () => {
  const none = setup({ offered: false });
  await assert.rejects(signInWithPasskey(none.page, "octo", none.options), /no passkey button \(at \/login\)/);
  const other = setup();
  await assert.rejects(signInWithPasskey(other.page, "hubot", other.options), /signs in Octo, not hubot/);
  assert.deepEqual(other.log, []);
});

test("Confirm access: answers on the page it is on, saves the count first, and presses once", async () => {
  const { page, log, opened, options } = setup({ after: { login: "octo", path: "/settings", trouble: "", confirming: false } });
  assert.equal(await confirmWithPasskey(page, "octo", options), "octo");
  assert.deepEqual(log, ["saved 8", "key in, sends 8", "pressed", "settled 8", "key out"]);
  assert.deepEqual(opened, []);
});

test("Confirm access: being signed in is not enough while GitHub still asks, and the error names the prompt", async () => {
  const { page, log, options } = setup({ after: { login: "octo", path: "/sessions/sudo", trouble: "", confirming: true } });
  await assert.rejects(confirmWithPasskey(page, "octo", options), (e) => e.exit === 3 && /passkey for "Confirm access" as octo: the page stayed at \/sessions\/sudo\. Don't retry/.test(e.message));
  assert.deepEqual(log, ["saved 8", "key in, sends 8", "pressed", "settled 8", "key out"]);
  const none = setup({ offered: false });
  await assert.rejects(confirmWithPasskey(none.page, "octo", none.options), /"Confirm access" page offered no passkey button/);
});

test("without an Ouro CLI that can do it, the error says what to run", async () => {
  await assert.rejects(sharedPasskey({ load: () => { throw new Error("no such file"); } }), (e) => e.exit === 3 && /ouro self-update/.test(e.message));
  const asked = [];
  await sharedPasskey({ load: () => ({ sharedPasskeySignIn: (...args) => asked.push(args) }) });
  assert.deepEqual(asked, [["slugger", "github.com"]]);
});
