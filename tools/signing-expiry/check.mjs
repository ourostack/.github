#!/usr/bin/env node
// Says when the Developer ID certificate a repository signs its Mac releases with expires, and keeps one open issue
// while that is near. It reads the certificate from the same secrets the release uses, so replacing a certificate in
// one repository and forgetting another still warns in the other. Never prints a key or a password.
//   CERTIFICATE_BASE64=... CERTIFICATE_PASSWORD=... REPO=owner/name GH_TOKEN=... node check.mjs
import { execFileSync } from "node:child_process";
import { X509Certificate } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

// Chosen by the agent that replaced the certificate of 2027-02-01, on 2026-12-23: Apple's certificates now last about 13
// months, and making a new one takes an hour, so 60 days leaves eight weekly runs to act on. A guess; move it freely.
export const WARN_DAYS = 60;
export const TITLE = "The Developer ID certificate for Mac releases needs renewing";
const HOW = "https://github.com/ourostack/.github/blob/main/tools/signing-expiry/README.md#renewing";

export function readCertificate({ base64, password }) {
  if (!base64 || !password) throw new Error("the certificate secret or its password is not set");
  const dir = mkdtempSync(join(tmpdir(), "signing-expiry-"));
  try {
    const p12 = join(dir, "certificate.p12");
    writeFileSync(p12, Buffer.from(base64, "base64"), { mode: 0o600 });
    const read = (...extra) => execFileSync("openssl",
      ["pkcs12", ...extra, "-in", p12, "-passin", "env:SIGNING_P12_PASSWORD", "-nokeys", "-clcerts"],
      { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], env: { ...process.env, SIGNING_P12_PASSWORD: password } });
    let pem;
    // macOS exports with ciphers OpenSSL 3 only reads with -legacy; LibreSSL has no such flag.
    try { pem = read("-legacy"); } catch {
      try { pem = read(); } catch { throw new Error("the certificate secret does not open with its password"); }
    }
    const found = pem.match(/-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/);
    if (!found) throw new Error("the certificate secret holds no signing certificate");
    return new X509Certificate(found[0]);
  } finally {
    rmSync(dir, { recursive: true });
  }
}

export function verdict(certificate, now = new Date()) {
  const expires = new Date(certificate.validTo);
  const days = Math.floor((expires - now) / 86400000);
  const name = certificate.subject.match(/^CN=(.*)$/m)?.[1] ?? "unnamed certificate";
  const day = expires.toISOString().slice(0, 10);
  return {
    ok: days >= WARN_DAYS,
    text: `${name}, serial ${certificate.serialNumber}, ${days < 0 ? "expired" : "expires"} ${day} (${days} days from now).`,
  };
}

export function report({ ok, text }, { repo, gh }) {
  const open = JSON.parse(gh("issue", "list", "-R", repo, "--state", "open", "--limit", "200", "--json", "number,title"))
    .find((issue) => issue.title === TITLE);
  if (ok) {
    if (open) gh("issue", "close", String(open.number), "-R", repo, "--comment", `Renewed. ${text}`);
    return;
  }
  const body = `${text}\n\nAfter it expires, Mac releases of this repository can't be signed. Apps already released keep working.\n\nHow to renew it: ${HOW}`;
  if (open) gh("issue", "edit", String(open.number), "-R", repo, "--body", body);
  else gh("issue", "create", "-R", repo, "--title", TITLE, "--body", body);
}

export function main(env = process.env, { now = new Date(), log = console.log, gh } = {}) {
  gh ??= (...args) => execFileSync("gh", args, { encoding: "utf8" });
  let result;
  try {
    result = verdict(readCertificate({ base64: env.CERTIFICATE_BASE64, password: env.CERTIFICATE_PASSWORD }), now);
  } catch (error) {
    result = { ok: false, text: `Can't read the certificate: ${error.message}.` };
  }
  log(result.text);
  report(result, { repo: env.REPO, gh });
  return result.ok ? 0 : 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) process.exitCode = main();
