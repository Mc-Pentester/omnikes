# OmniKes central license API

This Worker is a separate service. It is not part of the POS runtime and must not be deployed as part of a customer's local installation.

## API endpoints

Public machine endpoints:
- `GET /health`: liveness response only; it does not prove database connectivity.
- `POST /v1/activations`: redeem a one-time activation code and return an Ed25519-signed license.
- `POST /v1/installations/{installationId}/heartbeat`: refresh the signed license using the per-installation secret.

Customer endpoints (separate passwordless email verification; never use the operator Supabase Auth identity):
- `POST /customer/signup`: request a six-digit email verification code for the customer email and organization name.
- `POST /customer/verify`: verify the emailed code, create the customer organization and its seven-day Professional trial on first verified signup, issue the trial activation code, then return a 30-day opaque customer session token.
- `GET /customer/me`: resolve the current customer session from its Bearer token.
- `POST /customer/payments`: create a Tranzak checkout for the authenticated customer's organization using the server-side plan catalog.

Operator endpoints (all protected by Supabase Auth, an email allowlist and mandatory TOTP MFA):
- `GET /operator/dashboard`: organization, subscription, installation and recent-event totals.
- `GET /operator/organizations`: organizations, subscription summaries and active installation counts.
- `POST /operator/organizations`: create an organization.
- `POST /operator/organizations/{id}/subscriptions`: provision a subscription/trial with plan, dates, interval, quota and optional override.
- `PATCH /operator/subscriptions/{id}`: change subscription status (activate, suspend, expire or cancel).
- `GET /operator/organizations/{id}/installations`: list machine installations and last-seen/version/status.
- `POST /operator/installations/{id}/revoke`: revoke one installation.
- `POST /operator/activation-codes`: issue a one-time activation code; it is returned once.
- `GET /operator/events?limit=100`: recent audit events (maximum 250).

### Public API rate limits

The Worker uses five Cloudflare Rate Limiting bindings. Activation is limited to
20 requests per IP per minute and 5 attempts per activation-code hash per
minute. Heartbeats are limited to 120 requests per IP per minute and 30 per
installation per minute. Keys are SHA-256 hashed before being passed to the
binding. If a binding is missing or unavailable, activation/heartbeat requests
fail closed with HTTP 503; rejected requests return HTTP 429.

Cloudflare's Worker rate-limit counters are approximate and local to each
Cloudflare location, so they are an abuse-control layer rather than a strict
global quota. A strict cross-location limit would require a Durable Object or
another centralized counter.

### Operator portal

The administration UI is served by the Worker itself at `/operator/`; it does
not depend on GitHub Pages or a second frontend host. It provides organization
creation, subscription issuance/status changes, activation-code issuance,
installation listing/revocation, dashboard counters and recent audit events.
The login page is public, but it exposes no organization or license data. The
operator signs in with Supabase Auth using email and password, then completes
a TOTP challenge. The Worker verifies every session against Supabase Auth's
\`/auth/v1/user\` endpoint, checks the confirmed account email against
\`PLATFORM_OPERATOR_EMAILS\`, and requires the Supabase JWT assurance claim
\`aal2\` for every protected operator API. Access and refresh tokens are kept
in page memory only; they are not written to localStorage or cookies. Password
login is rate-limited per source IP and authentication fails closed.

Provision the operator as an existing, confirmed user in Supabase
Authentication. Disable public sign-ups in Supabase Auth settings. On first
login, the portal guides the operator through TOTP enrollment and verification.
Supabase MFA must have TOTP enrollment and verification enabled. The service-role
key and private signing key are never sent to the browser.

## Provision a dedicated Supabase project

1. Create a new Supabase project used only for OmniKes licensing. Do not reuse a customer's POS database.
2. Apply migrations in order:
   - `supabase/migrations/20261201000000_central_license_schema.sql`
   - `supabase/migrations/20261201001000_license_api_atomic_functions.sql`
   - `supabase/migrations/20261201002000_harden_activation_concurrency_and_heartbeat.sql`
   - `supabase/migrations/20261201003000_bind_installations_to_secret.sql`
   - `supabase/migrations/20261201004000_atomic_activation_code_issuance.sql`
   - `supabase/migrations/20261201005000_preserve_read_export_after_expiry.sql`
   - `supabase/migrations/20261201006000_enforce_subscription_plan_status_pairs.sql`
   - `supabase/migrations/20261201007000_operator_provisioning_api.sql`
   - `supabase/migrations/20261201008000_trial_duration_and_legacy_entitlements.sql`
   - `supabase/migrations/20261205000000_hybrid_subscription_payments.sql`
   - `supabase/migrations/20261214002000_payment_activation_code_issuance.sql`
   - `supabase/migrations/20261214003000_customer_self_service_identity.sql`
3. Keep the project URL and service-role key private. Never put the service-role key in the website or Windows client.
4. Configure database backups/exports and test a restore before onboarding paying customers.

## Generate the Ed25519 signing key

Generate a private key in a secure workstation or secret-management environment. Do not commit either key.

```sh
openssl genpkey -algorithm ED25519 -out license-ed25519-private.pem
openssl pkey -in license-ed25519-private.pem -outform DER | tail -c 48 | base64
openssl pkey -in license-ed25519-private.pem -pubout -out license-ed25519-public.pem
```

The base64 output from the second command is the PKCS#8 private-key material expected by `LICENSE_ED25519_PRIVATE_KEY_PKCS8`. Keep the PEM private key offline as a protected backup. The matching public key is embedded in the Windows package and verified locally by `src/services/central-license.service.ts`; the private signing key remains exclusively in the Worker.

## Windows client integration

The Windows installer provisions one machine-wide installation identity under
`%ProgramData%\OmniKes\license\installation-identity.dpapi`. The file is protected with
Windows DPAPI (LocalMachine); its ACL grants access only to the dedicated
`NT SERVICE\OmniKesApplication` account, SYSTEM and local Administrators.
The Node.js server runs as that virtual service account. The native WebView2
launcher can start the service but never reads or receives the installation
secret. The service decrypts the identity and passes it only to its Node child
process. The application's `.env` file is similarly protected because it
contains the local PostgreSQL credential.

The service starts automatically with delayed startup, depends on the local
PostgreSQL service, and has SCM recovery actions. Its cache, temporary restore
files, logs and database backups are stored in service-protected
`%ProgramData%\OmniKes` directories. The HMAC-protected license clock
checkpoint is stored separately under `license-state`, outside database
backups, and is accessible only to the service account, SYSTEM and local
Administrators. Existing backups in the former `app\.omnikes\backups`
location are copied into ProgramData during upgrade; the originals are left
untouched. The server retains its existing default LAN binding for optional
networked POS terminals; the desktop WebView2 client connects through
`127.0.0.1`. Existing per-user cache files are left untouched.

The local POS:
- sends a best-effort heartbeat after an authenticated user opens the app and every 24 hours while it remains open; successful syncs are also throttled server-side to once per 24 hours;
- verifies the Ed25519 signature, issuer, audience, organization, installation, expiry and capability list before caching the signed token;
- continues using its local database if the central service or Internet is unavailable;
- permits full operations only until the signed seven-day offline deadline, then downgrades to historical read/export;
- exposes code activation at **Administration → Licence**. This is separate from the platform operator's subscription administration screen.

Build the Windows installer with these public configuration values:

```powershell
$env:OMNIKES_LICENSE_API_URL = "https://licenses.omnikes.com"
$env:OMNIKES_LICENSE_ED25519_PUBLIC_KEY_SPKI = "<base64 DER SPKI public key>"
.scripts\\package-windows.ps1
```

Generate the public-key value from the same Ed25519 private key configured in
the Worker (the private key must never enter the repository or Windows package):

```sh
openssl pkey -in license-ed25519-private.pem -pubout -outform DER | base64
```

For GitHub Actions release builds, configure the repository variables
`OMNIKES_LICENSE_API_URL` and `OMNIKES_LICENSE_ED25519_PUBLIC_KEY_SPKI` so
the Windows installer embeds the matching public key. These are public
configuration values; never place the private signing key in GitHub variables
or the installer workflow.

If the public key is not supplied at package time, central license activation
remains disabled and the local-first trial/runtime continues to work. The
installation identity is still provisioned so a later configured release can
activate the same machine without creating a duplicate installation.

## Configure and deploy the Worker

From this directory:

```sh
npm install
npx wrangler secret put SUPABASE_URL
npx wrangler secret put SUPABASE_SERVICE_ROLE_KEY
npx wrangler secret put SUPABASE_PUBLISHABLE_KEY
npx wrangler secret put PLATFORM_OPERATOR_EMAILS
npx wrangler secret put LICENSE_ED25519_PRIVATE_KEY_PKCS8
npx wrangler secret put ACTIVATION_CODE_HMAC_SECRET
npx wrangler secret put CUSTOMER_AUTH_HMAC_SECRET
npx wrangler secret put RESEND_API_KEY
npx wrangler secret put CUSTOMER_EMAIL_FROM
npm run deploy
```

Set `ALLOWED_ORIGIN` in `wrangler.toml` to the exact trusted browser origin before deployment. For a custom domain, add a Worker route/custom domain in Cloudflare and update the license issuer in `src/index.ts` to that stable HTTPS origin before issuing production licenses.

The audit actor is the verified Supabase Auth email identity. Require a confirmed account, the configured operator allowlist and a verified TOTP factor (AAL2).

Customer signup additionally requires a Resend account with a verified sender domain. Configure `RESEND_API_KEY` and `CUSTOMER_EMAIL_FROM` as Cloudflare Worker secrets; also set a dedicated stable random `CUSTOMER_AUTH_HMAC_SECRET` (at least 32 characters). Do not reuse the activation-code HMAC key. Without these values, public signup fails closed with HTTP 503. The customer email flow is intentionally separate from Supabase Auth so public registration does not enable or weaken operator accounts or MFA.

Generate a dedicated HMAC secret locally (never commit or paste it into chat), then set it as a Cloudflare Worker secret:

```sh
openssl rand -base64 48 | npx wrangler secret put ACTIVATION_CODE_HMAC_SECRET
```

The secret must be at least 32 characters and must remain stable: rotating it changes the deterministic code for any checkout reference. Do not rotate it without a planned migration/recovery procedure. The checkout page displays the code only after Tranzak has been independently verified and database settlement succeeds. The code expires 30 days after payment and is single-use.

## API examples

Activation request:

```json
{
  "activationCode": "ONE-TIME-CODE-FROM-OPERATOR",
  "installationId": "stable-random-installation-id",
  "fingerprint": "stable-installation-fingerprint",
  "installationSecret": "random-43-character-base64url-secret-generated-and-stored-by-client",
  "appVersion": "1.0.0"
}
```

Heartbeat request:

```json
{
  "installationSecret": "the-same-random-secret-generated-at-activation"
}
```

The Windows client must generate a cryptographically random per-installation secret, persist it securely, and send it in the heartbeat body. The API stores only its SHA-256 hash; it is never placed in the URL or returned by the server.

Operator code issuance:

```json
{
  "organizationId": "central-organization-uuid",
  "expiresAt": "2027-01-01T00:00:00Z"
}
```

The activation code is returned once. Only its SHA-256 hash is stored centrally.

## Security and rollout limitations

- The private key is used only in the Worker; the client receives signed claims, never the signing key.
- The service-role key is server-side only.
- Database tables have RLS enabled and deny direct access to `anon` and `authenticated`.
- The activation, heartbeat and activation-code issuance operations run in PostgreSQL functions to keep checks, state changes and audit records transactional.
- The hardening migration serializes new registrations per organization, permits safe retries of the same redeemed activation code by the same installation, rejects reuse by another installation, and records blocked heartbeat outcomes without rolling back their audit events.
- Heartbeats require a random per-installation secret. Only its SHA-256 hash is stored centrally; the secret must be persisted securely by the Windows client and must never be sent in a URL.
- The Worker includes organization/subscription provisioning, installation listing/revocation and audit APIs. Supabase Auth TOTP MFA is enforced by the Worker; the operator enrolls a factor during first portal login. Request-rate limiting, alerting, operator role separation and automated backup verification remain rollout tasks.
- The Windows POS verifies signed tokens locally and enforces the seven-day offline allowance. Production rollout still requires a deployed Worker/Supabase project, a production signing key, confirmed operator account with TOTP MFA, and end-to-end installation testing.
- A heartbeat outage must never block checkout. Local license verification and offline policy must be implemented and tested before production activation is enabled.
- The Worker now signs the same capability codes and plan levels as `src/services/subscription-entitlement.service.ts`: Essentiel (149), Professionnel (249), Entreprise (299), perpetual/time-limited FREE, and grandfathered LEGACY. Expired, cancelled, suspended or unprovisioned subscriptions receive only `data.read` and `data.export`; unknown active plan codes fail closed.
- The local Windows client must still verify the signature and enforce the signed capability set, including the seven-day offline transition to read/export.

## Local checks

```sh
npm install
npm run typecheck
npm run dev
```

Do not store production secrets in `.dev.vars` in Git. Use a local ignored file only for isolated development credentials.


## Retrieve the matching public verification key

The Worker exposes `GET /v1/public-key`, which derives the Ed25519 public key from the already configured `LICENSE_ED25519_PRIVATE_KEY_PKCS8` secret and returns only its base64 DER/SPKI value:

```sh
curl https://omnikes-license-api.omnikes.workers.dev/v1/public-key
```

Copy the `publicKeySpki` response value into the GitHub Actions repository variable `OMNIKES_LICENSE_ED25519_PUBLIC_KEY_SPKI`. The endpoint never returns the private key, does not change or rotate it, and returns `LICENSE_PUBLIC_KEY_UNAVAILABLE` if derivation fails. Keep the same signing secret to preserve compatibility with previously issued licenses.


## Hybrid subscriptions and multi-market payments

The operator portal keeps the manual subscription controls and adds a payment-link
workflow for an organization. The first payment adapter is Tranzak, which
documents MonCash, NatCash and Visa/Mastercard through one server-side API.

Operator endpoint:
- `POST /operator/organizations/{id}/payments`: create a payment request for a plan and billing interval. The server calculates the price from the plan catalog; client-supplied amounts are never accepted.
- `GET /checkout/{reference}`: public, high-entropy checkout link for the payer.
- `GET /checkout/{reference}/status`: minimal payment status for the checkout page.
- `POST /v1/payments/tranzak/webhook`: provider webhook. The Worker verifies the HMAC-SHA256 signature over the raw request body, retrieves the transaction again from Tranzak, then calls the idempotent settlement RPC.

Plan prices are fixed server-side:
- Essentiel: USD 14.99 monthly / USD 149 annually.
- Professionnel: USD 24.99 monthly / USD 249 annually.
- Entreprise: USD 29.99 monthly / USD 299 annually.

For MonCash and NatCash, the request is denominated in USD and Tranzak returns
the actual HTG amount after conversion. The checkout page displays the provider
response amount/currency, not a locally cached exchange rate. For card payments,
the Tranzak-hosted widget handles card entry; OmniKès does not receive or store
card numbers or CVCs.

### Required Worker secrets and provider setup

Add these secrets only after a Tranzak merchant account and test keys have been
issued. Never commit the values or paste them into source files:

```sh
npx wrangler secret put TRANZAK_API_KEY
npx wrangler secret put TRANZAK_WEBHOOK_SECRET
```

Register this HTTPS webhook URL in the Tranzak developer dashboard:

```text
https://omnikes-license-api.omnikes.workers.dev/v1/payments/tranzak/webhook
```

If the Worker is served through a different production hostname, register that
exact hostname instead. Set `PUBLIC_CHECKOUT_BASE_URL` to the public Worker
origin if it differs from the request origin. The Worker Cron Trigger runs every 15 minutes. It refreshes pending Tranzak
transactions through the provider's `POST /payments/{id}/verify` endpoint,
then retrieves the transaction again and reconciles only the provider-confirmed
status and charged amount/currency. This is important for **MonCash sandbox**:
Tranzak's sandbox does not send a webhook for MonCash, so a successful test
payment is reconciled by the next scheduled run (up to 15 minutes later).
The Cron also marks due TRIAL/ACTIVE/FREE periods as EXPIRED; the existing
entitlement resolver then keeps historical read/export access.

### Important billing boundaries

- A subscription becomes active only after a verified provider status of
  `completed`, matching the stored provider transaction ID, amount and currency.
- Browser redirects and card-widget callbacks are not payment proof.
- Duplicate webhooks are safe: the settlement RPC creates at most one
  subscription per payment.
- If the provider request times out during creation, the payment is marked
  `CREATION_UNKNOWN`; do not retry by creating another payment. Reconcile it
  against the provider using the unique reference first.
- Renewal means a new subscription period is created automatically after a
  separately confirmed payment. Recurring automatic card debits are **not**
  enabled by this integration; that requires explicit recurring-payment
  support and customer mandate from the provider.
- Manual operator activation, extension, suspension, cancellation, free access
  and activation-code issuance remain available.
- After a provider-confirmed successful payment, the Worker derives a deterministic one-time activation code from the high-entropy checkout reference using a server-only HMAC secret. Only its SHA-256 hash is stored; the checkout status endpoint reveals the code to the holder of that private checkout link. Issuance is idempotent and linked to the payment. This completes payment-to-activation for an organization/payment intent already created by an operator; public customer registration, verified customer identity, and email delivery remain separate work.
- Refund/dispute events are not yet wired to automatic subscription suspension;
  they must remain an operator-reviewed exception until a clear policy is set.

### Sandbox-first validation

1. Apply the new licensing migration to the dedicated licensing Supabase
   project only after the PR and SQL regression checks are green.
2. Configure Tranzak test API/webhook secrets in Cloudflare Worker secrets.
3. Register the webhook endpoint and run MonCash/NatCash/card sandbox flows.
   MonCash sandbox completion is reconciled by the 15-minute Cron verification;
   NatCash and card sandbox flows can also complete through their signed webhook.
4. Verify failed payments never create a subscription, duplicate success
   webhooks do not create duplicate periods, MonCash is reconciled without a
   webhook, and expired periods downgrade to read/export.
5. Request live card approval and verify merchant settlement, fees, KYC,
   refund/dispute handling and support terms before switching to live keys.

Do not deploy live keys or apply the production migration as part of CI.


### Automated Tranzak sandbox runner (GitHub Actions)

The repository includes a manual-only workflow:
`.github/workflows/tranzak-sandbox-transactions.yml`.
It is deliberately excluded from push/PR triggers and never deploys the Worker.

One-time setup:
1. In GitHub, open **Settings → Environments** and create an environment named
   `tranzak-sandbox`.
2. Add an environment secret named `TRANZAK_TEST_API_KEY` containing only the
   Tranzak sandbox API key whose prefix is `tk_test_`. Do not add a live key.
3. Open **Actions → Tranzak sandbox transactions → Run workflow**, select
   `feat/hybrid-subscriptions-multimarket-payments`, and run it.

The runner creates three USD 1.00 sandbox transactions sequentially:
- **MonCash:** creates, calls the provider verify endpoint, retrieves the
  transaction and requires the final provider status to be `completed`.
- **NatCash:** performs the same create/verify/retrieve check supported by the
  sandbox API. This is a provider API smoke test; it does not simulate a payer
  opening the hosted payment page.
- **Card:** validates creation and the required card-intent response fields.
  It does not complete a card payment. Complete that step separately in the
  OmniKès checkout UI with Tranzak's documented sandbox test card.

The runner fails before making any HTTP request unless the secret begins with
`tk_test_`. It does not print the API key, payment URL, card client secret or
publishable key. It uses no Supabase credentials and does not create or settle
an OmniKès subscription. Therefore a successful run proves Tranzak sandbox API
connectivity and the stated provider checks only; it is not an end-to-end
checkout/webhook/settlement certification.

Do not add `TRANZAK_API_KEY` from the production Worker to this GitHub
environment. Keep production Worker secrets and the sandbox GitHub secret
separate.
