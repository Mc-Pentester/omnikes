# OmniKes central license API

This Worker is a separate service. It is not part of the POS runtime and must not be deployed as part of a customer's local installation.

## API endpoints

Public machine endpoints:
- `GET /health`: liveness response only; it does not prove database connectivity.
- `POST /v1/activations`: redeem a one-time activation code and return an Ed25519-signed license.
- `POST /v1/installations/{installationId}/heartbeat`: refresh the signed license using the per-installation secret.

Operator endpoints (all protected by Cloudflare Access and an email allowlist):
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

The Worker uses four Cloudflare Rate Limiting bindings. Activation is limited to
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
Every page and API request is independently checked against a signed Cloudflare
Access JWT and the `PLATFORM_OPERATOR_EMAILS` allowlist. Configure a Cloudflare
Access application covering `/operator/*` (and the bare `/operator` path if
you want it redirected) and enforce MFA in the Access policy. The identity
provider must provision the operator's email; the Worker does not create
identity-provider accounts.

### Operator authentication

Every `/operator/*` request must carry a Cloudflare Access `Cf-Access-Jwt-Assertion`. The Worker downloads the Access JWKS from the configured team domain, verifies the RS256 signature, issuer, application audience, subject and token time claims, then checks the verified JWT email against `PLATFORM_OPERATOR_EMAILS`. The legacy `cf-access-authenticated-user-email` header is ignored; a caller cannot gain access by spoofing it. If the JWT, key endpoint, issuer or audience configuration is missing or invalid, access fails closed.

Create a Cloudflare Access application for the Worker custom domain and a policy requiring MFA. Configure `CF_ACCESS_TEAM_DOMAIN` with the exact HTTPS team issuer (for example `https://example.cloudflareaccess.com`) and `CF_ACCESS_AUD` with that Access application's audience tag. Set `PLATFORM_OPERATOR_EMAILS` to a comma-separated allowlist of operator email addresses. The Worker has `workers_dev = false` so the unprotected workers.dev hostname is not exposed. Do not add a public bypass route. The service-role key and signing key remain Worker secrets; they are never returned to the browser.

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
npx wrangler secret put PLATFORM_OPERATOR_EMAILS
npx wrangler secret put CF_ACCESS_TEAM_DOMAIN
npx wrangler secret put CF_ACCESS_AUD
npx wrangler secret put LICENSE_ED25519_PRIVATE_KEY_PKCS8
npm run deploy
```

Set `ALLOWED_ORIGIN` in `wrangler.toml` to the exact trusted browser origin before deployment. For a custom domain, add a Worker route/custom domain in Cloudflare and update the license issuer in `src/index.ts` to that stable HTTPS origin before issuing production licenses.

The audit actor is the verified Cloudflare Access email identity. Protect the custom domain with an Access policy requiring MFA and restrict it to the configured operator allowlist.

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
- The Worker includes organization/subscription provisioning, installation listing/revocation and audit APIs. Cloudflare Access MFA is a deployment prerequisite, not enabled automatically by the code. Request-rate limiting, alerting, operator role separation and automated backup verification remain rollout tasks.
- The Windows POS verifies signed tokens locally and enforces the seven-day offline allowance. Production rollout still requires a deployed Worker/Supabase project, a production signing key, Cloudflare Access MFA policy, and end-to-end installation testing.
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
