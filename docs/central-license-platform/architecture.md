# OmniKes Central License Platform

## Status

Implementation baseline for the first real-customer deployment. The Worker, Supabase migrations, Windows client verification and service isolation are present in the code branch, but no hosted Worker/Supabase project, production signing key, Cloudflare Access policy or production domain has been deployed. This document does not claim the platform is live.

## Hosting target

- Public site: existing GitHub Pages site; it remains a static marketing/download site.
- License API: Cloudflare Workers (HTTPS API).
- Central data store: Supabase PostgreSQL.
- Local POS database: remains local and independent. The central service must never store or modify sales, inventory, customer, or cashier data.

The API and database are separate deployable components. Provider-specific adapters must remain behind a small license-service boundary so the hosting provider can be changed without reinstalling customer POS systems.

## Initial operating policy

- Activation: customer account or activation code; first release uses an operator-issued, single-use activation code bound to an organization.
- Offline allowance: 7 days after the last successful signed license refresh.
- Installation limit: determined by subscription plan, with an operator override.
- Expiration or suspension: switch commercial capabilities to read/export; never delete, encrypt, or block access to customer business data.
- Revocation: takes effect at the next successful API synchronization. It cannot be instantaneous while an installation is offline.
- Initial activation requires internet access. Normal POS sales and local workflows must not depend on API availability.

## Central data model

The central database owns only commercial/licensing metadata:

- organizations: central customer identity and stable organization key;
- subscriptions: plan, status, effective dates, billing interval and installation allowance;
- installations: stable installation ID, organization, fingerprint hash, per-installation secret hash, application version, status, first activation and last successful sync;
- activation_codes: one-time code hash, organization, expiry and redemption state;
- license_events: append-only audit events for activation, renewal, suspension and revocation.

No local user password, session token, customer record, sale, inventory item or payment data is copied to the central database.

## License security

- Sign license claims with Ed25519 on the server.
- Keep the private signing key only in the hosting provider's secret store; never commit it or include it in the Windows installer.
- Embed only the public verification key in the Windows application.
- Claims must include license ID, organization ID, installation ID, plan, granted capabilities, issued-at, expires-at and offline-until timestamps.
- Bind each license to the installation ID and require a separate cryptographically random installation secret for every heartbeat. Do not use a hardware serial number as the sole identity.
- Send the installation secret only in the HTTPS request body; store only its SHA-256 hash and never place it in a URL or logs.
- Reject malformed, expired, wrong-installation, wrong-secret or invalid-signature licenses.
- Validate activation and heartbeat requests. Rate limiting and abuse monitoring remain deployment gates.
- Verify every operator request's Cloudflare Access RS256 JWT against the configured team issuer, Access application audience and published JWKS; derive the audit email from the verified JWT, never from the legacy identity header. Missing or invalid Access configuration fails closed.
- Store only hashes of activation codes, installation fingerprints and installation secrets.

## Entitlement mapping

The Worker mirrors `src/services/subscription-entitlement.service.ts` and signs the same capability identifiers:

- Essentiel (`OMNIKES_149`): level 1 — POS sales, core inventory and data reading.
- Professionnel (`OMNIKES_249`): levels 1–2 — adds transfers, purchasing, customer credit, advanced reports, multiple stores, automated backups and data export.
- Entreprise (`OMNIKES_299`): levels 1–3 — adds consolidated analytics and centralized catalog.
- Trial: Professionnel capabilities for the valid seven-day trial.
- Platform-granted `FREE`: all currently registered capabilities, subject to its optional expiry.
- `LEGACY`: perpetual Essentiel capabilities for grandfathered installations.
- Expired, cancelled, suspended or unprovisioned subscription: `data.read` and `data.export` only.
- Unknown active plan: no capabilities (fail closed).

The signed token also carries `offlineCapabilities` for read/export. The Windows installer provisions a machine-wide DPAPI LocalMachine identity in ProgramData. A dedicated `NT SERVICE\OmniKesApplication` virtual service account is the only non-administrator principal allowed to read the identity and application `.env`; the interactive WebView2 launcher can start the service but never reads or receives the secret. The service runs Node.js, keeps cache/temp/log/backup data in protected ProgramData directories, and starts after the local PostgreSQL service. The server retains its default LAN binding for optional networked terminals while the desktop launcher connects through loopback. Activation and heartbeat select the same latest effective subscription; a newer suspended/expired/cancelled subscription cannot be bypassed by an older active row. Trials are fixed to seven days and LEGACY Essentiel subscriptions are perpetual. The local server verifies the Ed25519 signature before caching the token in the local organization record. A monotonic high-water timestamp is stored in an HMAC-protected file under the service-only `%ProgramData%\OmniKes\license-state` directory and mirrored to local PostgreSQL. The Node service advances it once per minute and on entitlement checks; a rollback beyond two minutes fails closed to read/export. The file is outside POS database backups, so restoring an older database backup does not roll the checkpoint back. This deters ordinary-user clock rollback while the service is running, but is not a defense against a local Windows administrator who can tamper with the machine. The entitlement guard uses verified claims, not mutable local plan fields, and downgrades to read/export after the seven-day offline allowance. The heartbeat is best-effort and never blocks local checkout.

Central sync is disabled when the Windows package has no configured API URL/public SPKI key. For a configured build, the public SPKI key is embedded and verified locally; the private key is never included in the installer or POS database. The central API and Supabase project still require deployment before any customer activation can work.

## API contract (target)

- POST /v1/activations: redeem an operator-issued activation code and register an installation.
- POST /v1/installations/{installationId}/heartbeat: validate subscription state and issue a refreshed signed license.
- GET /v1/installations/{installationId}: operator-only installation detail.
- POST /v1/installations/{installationId}/revoke: operator-only revocation.
- POST /v1/activation-codes: operator-only one-time activation-code issuance.

All operator endpoints and the graphical portal at `/operator/` require a cryptographically verified Cloudflare Access JWT (RS256, issuer, audience, time claims and signature), followed by the configured email allowlist. The audit actor is derived from the verified JWT. The portal supports organization creation, subscription issuance/status changes, activation-code issuance, installation listing/revocation, dashboard counters and audit events. The Access application must require MFA; `workers_dev` is disabled. Tenant administrator permissions are not sufficient.

## First-customer deployment gates

Do not invite paying customers until all gates pass:

1. Central database is deployed with backups and a tested restore procedure.
2. API is deployed with HTTPS, secrets configured, rate limits and health monitoring.
3. Operator authentication and audit logging are verified.
4. Activation, duplicate activation, installation-limit, renewal, suspension and revocation tests pass.
5. Windows client verifies Ed25519 signatures locally and enforces the 7-day offline allowance; the Windows installer service passes its security/backup lifecycle tests.
6. Offline sales continue during API outage; after the grace period, only the configured read/export behavior is applied.
7. Existing installations are migrated through an explicit opt-in activation flow. No automatic DB rewrite or data migration is permitted.

## Free-tier operational warning

Free hosting can be used for an initial cohort, but it is not an availability guarantee. The API may cold-start, the database may pause, and free-tier backup/retention guarantees may be limited. A missed heartbeat must not stop checkout. Before scaling, budget for always-on compute, managed backups, monitoring and a documented recovery process.

## Rollout sequence

1. **Code implemented in PR:** central schema/migrations, Worker activation/heartbeat APIs, Cloudflare Access JWT protection, approximate per-location rate limits, signed-license verification/offline enforcement, HMAC-protected clock checkpoint, Windows service isolation, and the graphical operator portal.
2. **Next code work:** broaden client security regression coverage for tampered tokens, wrong organization/installation bindings, invalid signatures, revocation, network outages and offline-expiry transitions; add abuse monitoring and operational alerting.
3. **Deployment still required:** create/configure the Supabase project, deploy migrations and Worker, set production Ed25519 keys and secrets, bind the custom domain, configure Cloudflare Access/MFA and provision the operator identity. The portal is code-complete but not live until these steps are done.
4. **Deployment work:** create the isolated Supabase project, configure Cloudflare Access/MFA and Worker secrets, publish the API on a stable HTTPS domain, and generate production signing keys.
5. Run the full Windows installer lifecycle workflow, deploy to a closed pilot, verify backup/restore and monitoring, then onboard paying customers gradually.
