# OmniKes Central License Platform

## Status

Architecture baseline for the first real-customer deployment. This document does not claim that a hosted service is deployed or that local OmniKes installations are already enforcing central licenses.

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
- Protect activation and heartbeat endpoints with rate limits and request validation.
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

The signed token also carries `offlineCapabilities` for read/export. The Windows installer provisions a machine-bound DPAPI identity in ProgramData; the native launcher passes its installation ID, fingerprint and secret to the local Node server without exposing the secret to browser JavaScript. The local server verifies the Ed25519 signature before caching the token in the local organization record. The entitlement guard uses verified claims, not mutable local plan fields, and downgrades to read/export after the seven-day offline allowance. The heartbeat is best-effort and never blocks local checkout.

Central sync remains disabled until the Windows package is built with the public SPKI key corresponding to the private key stored in the Worker. The private key is never included in the installer or POS database.

## API contract (target)

- POST /v1/activations: redeem an operator-issued activation code and register an installation.
- POST /v1/installations/{installationId}/heartbeat: validate subscription state and issue a refreshed signed license.
- GET /v1/installations/{installationId}: operator-only installation detail.
- POST /v1/installations/{installationId}/revoke: operator-only revocation.
- POST /v1/activation-codes: operator-only one-time activation-code issuance.

All operator endpoints require platform-operator authentication and must write an audit event. Tenant administrator permissions are not sufficient.

## First-customer deployment gates

Do not invite paying customers until all gates pass:

1. Central database is deployed with backups and a tested restore procedure.
2. API is deployed with HTTPS, secrets configured, rate limits and health monitoring.
3. Operator authentication and audit logging are verified.
4. Activation, duplicate activation, installation-limit, renewal, suspension and revocation tests pass.
5. Windows client verifies Ed25519 signatures locally and enforces the 7-day offline allowance.
6. Offline sales continue during API outage; after the grace period, only the configured read/export behavior is applied.
7. Existing installations are migrated through an explicit opt-in activation flow. No automatic DB rewrite or data migration is permitted.

## Free-tier operational warning

Free hosting can be used for an initial cohort, but it is not an availability guarantee. The API may cold-start, the database may pause, and free-tier backup/retention guarantees may be limited. A missed heartbeat must not stop checkout. Before scaling, budget for always-on compute, managed backups, monitoring and a documented recovery process.

## Rollout sequence

1. Create the central schema and isolated API.
2. Implement operator-only customer/subscription/activation-code management.
3. Implement activation and signed-license issuance.
4. Integrate local verification and offline enforcement into the Windows client.
5. Add operator dashboard views for installations and audit events.
6. Deploy to free hosting, run a closed pilot, then onboard real customers gradually.
