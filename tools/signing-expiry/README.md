# signing-expiry

Warns 60 days before the Developer ID certificate that signs a repository's Mac releases expires. Each repository checks its own secret once a week, so a certificate replaced in one place and forgotten in another still warns. While it is near, the run fails and one issue stays open; the first run after the certificate is replaced closes it.

- `check.mjs`: reads the certificate and keeps the issue. Node built-ins, `openssl` and `gh`.
- `test/run.sh`: its tests, with certificates made on the spot.
- `../../.github/workflows/signing-expiry-reusable.yml`: the workflow every repository calls.

## Adopting it

Copy this to `.github/workflows/signing-expiry.yml`:

```yaml
name: Signing certificate expiry
# Warns 60 days before the certificate our Mac releases sign with expires. How to renew it: ourostack/.github's tools/signing-expiry.
on:
  schedule:
    - cron: "41 6 * * 1"
  workflow_dispatch:
permissions:
  contents: read
jobs:
  check:
    uses: ourostack/.github/.github/workflows/signing-expiry-reusable.yml@main
    permissions:
      contents: read
      issues: write
    secrets:
      certificate-base64: ${{ secrets.APPLE_DEVELOPER_ID_CERTIFICATE_BASE64 }}
      certificate-password: ${{ secrets.APPLE_DEVELOPER_ID_CERTIFICATE_PASSWORD }}
```

## Renewing

An agent can do all of this. It takes no release and nobody loses a permission: macOS ties privacy grants to the team and the app's identifier, not to the certificate.

1. **See what exists.** List the team's certificates with the App Store Connect API (`GET /v1/certificates`). Apple allows [five Developer ID Application certificates](https://developer.apple.com/help/account/certificates/create-developer-id-certificates/). Never revoke one to make room without asking: apps signed with a revoked certificate stop launching.
2. **Reuse a newer one if its private key is in the shared vault** (`apple/developer-id/<team>/<certificate id>/`). GitHub never gives a secret back, so a key that is only in a repository's secrets can't be reused.
3. **Otherwise make a key and a signing request** with `openssl genrsa` and `openssl req -new`, and create a Developer ID Application certificate at https://developer.apple.com/account/resources/certificates/add, signed in as the Account Holder. The API refuses: "This operation can only be performed by the Account Holder" (seen 2026-12-23).
4. **Save the private key and the .p12 password in the shared vault**, and read them back, before anything else.
5. **Build the .p12** with macOS's own `/usr/bin/openssl pkcs12 -export`, including Apple's Developer ID G2 intermediate, and test-sign a file with it.
6. **Replace the secrets in every repository that signs.** Set `APPLE_DEVELOPER_ID_CERTIFICATE_BASE64` and `_PASSWORD` in each repository that has them (`gh secret list`). Where there is an `APPLE_DEVELOPER_ID_CERTIFICATE_IDENTITY` or `OURO_CODESIGN_IDENTITY`, it holds the certificate's name, not its fingerprint.
7. **Prove it in CI without a release**, then run each repository's `Signing certificate expiry` workflow. ouroboros: run `rust-v2-release` by hand. ouro-md: run `Release` with `dry_run`.
