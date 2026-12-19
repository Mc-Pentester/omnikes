import { webcrypto } from 'node:crypto';
import { prisma } from '@omnikes/lib/prisma';
import {
  evaluateSubscriptionEntitlement,
  SUBSCRIPTION_CAPABILITIES,
  type SubscriptionSnapshot,
} from '@omnikes/services/subscription-entitlement.service';
import {
  isClockRollbackDetected,
  readClockCheckpoint,
  writeClockCheckpoint,
} from '@omnikes/services/license-clock.service';

const EXPECTED_ISSUER = 'https://licenses.omnikes.com';
const EXPECTED_AUDIENCE = 'omnikes-desktop';
const READ_EXPORT_CAPABILITIES = ['data.read', 'data.export'] as const;
const HEARTBEAT_INTERVAL_MS = 24 * 60 * 60 * 1000;

interface LicenseClaims {
  iss: string;
  aud: string;
  jti: string;
  organizationId: string;
  installationId: string;
  subscriptionId: string | null;
  plan: string | null;
  status: string;
  mode: 'FULL' | 'READ_EXPORT' | 'RESTRICTED';
  capabilities: string[];
  offlineCapabilities: string[];
  iat: number;
  exp: number;
  offlineUntil: number;
  subscriptionExpiresAt: string | null;
  maxInstallations: number;
  licenseTerm?: 'SUBSCRIPTION' | 'PERPETUAL';
}

interface InstallationIdentity {
  installationId: string;
  fingerprint: string;
  secret: string;
}

export class CentralLicenseError extends Error {
  readonly statusCode: number;
  readonly code: string;

  constructor(code: string, statusCode = 503) {
    super(code);
    this.name = 'CentralLicenseError';
    this.code = code;
    this.statusCode = statusCode;
  }
}

let publicKeyPromise: Promise<CryptoKey> | null = null;
let clockMonitorStarted = false;

function getLicenseStateDirectory(): string {
  const directory = process.env.OMNIKES_LICENSE_STATE_DIR?.trim() ?? '';
  if (!directory) throw new CentralLicenseError('LICENSE_CLOCK_STATE_NOT_CONFIGURED', 503);
  return directory;
}

async function readDatabaseClockCheckpoint(organizationId?: string): Promise<number> {
  const epoch = new Date(0);
  const rows = organizationId
    ? await prisma.$queryRaw<Array<{ observedAt: Date }>>`
        SELECT GREATEST(
          COALESCE("centralLicenseLastObservedAt", ${epoch}),
          COALESCE("centralLicenseLastSyncAt", ${epoch})
        ) AS "observedAt"
          FROM public.organizations
         WHERE "id" = ${organizationId}
      `
    : await prisma.$queryRaw<Array<{ observedAt: Date }>>`
        SELECT GREATEST(
          COALESCE(MAX("centralLicenseLastObservedAt"), ${epoch}),
          COALESCE(MAX("centralLicenseLastSyncAt"), ${epoch})
        ) AS "observedAt"
          FROM public.organizations
         WHERE "centralLicenseToken" IS NOT NULL
      `;
  const observedAt = rows[0]?.observedAt;
  return observedAt instanceof Date ? observedAt.getTime() : 0;
}

async function advanceClockCheckpoint(
  identity: InstallationIdentity,
  observedAtMs: number,
  organizationId?: string,
): Promise<number> {
  const stateDirectory = getLicenseStateDirectory();
  const [fileCheckpoint, databaseCheckpoint] = await Promise.all([
    readClockCheckpoint(stateDirectory, identity.installationId, identity.secret),
    readDatabaseClockCheckpoint(organizationId),
  ]);
  const next = Math.max(observedAtMs, fileCheckpoint ?? 0, databaseCheckpoint);
  const persisted = await writeClockCheckpoint(
    stateDirectory,
    identity.installationId,
    identity.secret,
    next,
  );
  const checkpointDate = new Date(persisted);
  const epoch = new Date(0);

  if (organizationId) {
    await prisma.$executeRaw`
      UPDATE public.organizations
         SET "centralLicenseLastObservedAt" = GREATEST(
           COALESCE("centralLicenseLastObservedAt", ${epoch}),
           COALESCE("centralLicenseLastSyncAt", ${epoch}),
           ${checkpointDate}
         )
       WHERE "id" = ${organizationId}
    `;
  } else {
    await prisma.$executeRaw`
      UPDATE public.organizations
         SET "centralLicenseLastObservedAt" = GREATEST(
           COALESCE("centralLicenseLastObservedAt", ${epoch}),
           COALESCE("centralLicenseLastSyncAt", ${epoch}),
           ${checkpointDate}
         )
       WHERE "centralLicenseToken" IS NOT NULL
    `;
  }

  return persisted;
}

export function startCentralLicenseClockMonitor() {
  if (clockMonitorStarted || !process.env.OMNIKES_INSTALLATION_SECRET ||
      !process.env.OMNIKES_LICENSE_STATE_DIR) return;
  clockMonitorStarted = true;

  const advanceCheckpoint = async () => {
    try {
      const identity = getInstallationIdentity();
      await advanceClockCheckpoint(identity, Date.now());
    } catch (error) {
      if (process.env.NODE_ENV !== 'production') {
        console.warn('Central license clock checkpoint unavailable:', error);
      }
    }
  };

  void advanceCheckpoint();
  const timer = setInterval(() => { void advanceCheckpoint(); }, 60_000);
  timer.unref?.();
}
function getInstallationIdentity(): InstallationIdentity {
  const installationId = process.env.OMNIKES_INSTALLATION_ID?.trim() ?? '';
  const fingerprint = process.env.OMNIKES_INSTALLATION_FINGERPRINT?.trim() ?? '';
  const secret = process.env.OMNIKES_INSTALLATION_SECRET?.trim() ?? '';

  if (!/^[A-Za-z0-9-]{20,80}$/.test(installationId) ||
      !/^[A-Za-z0-9_-]{40,100}$/.test(fingerprint) ||
      !/^[A-Za-z0-9_-]{40,100}$/.test(secret)) {
    throw new CentralLicenseError('INSTALLATION_IDENTITY_NOT_CONFIGURED', 503);
  }

  return { installationId, fingerprint, secret };
}

function getCentralConfiguration() {
  const apiUrl = process.env.OMNIKES_LICENSE_API_URL?.trim() ?? '';
  const publicKeySpki = process.env.OMNIKES_LICENSE_ED25519_PUBLIC_KEY_SPKI?.trim() ?? '';
  if (!apiUrl || !publicKeySpki) return null;

  let parsed: URL;
  try {
    parsed = new URL(apiUrl);
  } catch {
    throw new CentralLicenseError('LICENSE_API_URL_INVALID', 503);
  }
  if (parsed.protocol !== 'https:') {
    throw new CentralLicenseError('LICENSE_API_REQUIRES_HTTPS', 503);
  }

  const keyBytes = Buffer.from(publicKeySpki, 'base64');
  if (keyBytes.length !== 44 || keyBytes.toString('base64') !== publicKeySpki) {
    throw new CentralLicenseError('LICENSE_PUBLIC_KEY_INVALID', 503);
  }

  return { apiUrl: parsed.toString().replace(/\/$/, ''), publicKeySpki };
}

async function getPublicKey(publicKeySpki: string): Promise<CryptoKey> {
  if (!publicKeyPromise) {
    publicKeyPromise = webcrypto.subtle.importKey(
      'spki',
      Buffer.from(publicKeySpki, 'base64'),
      { name: 'Ed25519' },
      false,
      ['verify'],
    );
  }
  return publicKeyPromise;
}

function sameStringSet(left: string[], right: readonly string[]) {
  const leftSorted = [...left].sort();
  const rightSorted = [...right].sort();
  return leftSorted.length === rightSorted.length &&
    leftSorted.every((value, index) => value === rightSorted[index]);
}

function expectedCapabilities(claims: LicenseClaims, now: Date): string[] {
  if (claims.mode === 'READ_EXPORT') return [...READ_EXPORT_CAPABILITIES];
  if (claims.mode === 'RESTRICTED') return [];

  const snapshot: SubscriptionSnapshot = {
    subscriptionStatus: claims.status,
    subscriptionPlan: claims.plan === 'FREE' ? null : claims.plan,
    subscriptionExpiresAt: claims.subscriptionExpiresAt,
  };

  return SUBSCRIPTION_CAPABILITIES.filter((capability) =>
    evaluateSubscriptionEntitlement(snapshot, capability, 'WRITE', now).allowed,
  );
}

async function verifyLicenseToken(
  token: string,
  expectedCentralOrganizationId: string | null,
  expectedInstallationId: string,
  allowExpired = false,
): Promise<LicenseClaims> {
  const configuration = getCentralConfiguration();
  if (!configuration) throw new CentralLicenseError('CENTRAL_LICENSE_NOT_CONFIGURED', 503);

  const parts = token.split('.');
  if (parts.length !== 2 ||
      !/^[A-Za-z0-9_-]+$/.test(parts[0]) ||
      !/^[A-Za-z0-9_-]+$/.test(parts[1])) {
    throw new CentralLicenseError('LICENSE_TOKEN_MALFORMED', 403);
  }

  let claims: LicenseClaims;
  try {
    const payload = Buffer.from(parts[0], 'base64url').toString('utf8');
    const parsed: unknown = JSON.parse(payload);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('Invalid claims object');
    }
    claims = parsed as LicenseClaims;
  } catch {
    throw new CentralLicenseError('LICENSE_TOKEN_MALFORMED', 403);
  }

  const key = await getPublicKey(configuration.publicKeySpki);
  const signatureValid = await webcrypto.subtle.verify(
    { name: 'Ed25519' },
    key,
    Buffer.from(parts[1], 'base64url'),
    Buffer.from(parts[0], 'utf8'),
  );
  if (!signatureValid) throw new CentralLicenseError('LICENSE_SIGNATURE_INVALID', 403);

  const now = Math.floor(Date.now() / 1000);

  // Keep claim failures specific so activation diagnostics identify the exact
  // rejected field without ever logging or returning the signed token itself.
  if (claims.iss !== EXPECTED_ISSUER) {
    throw new CentralLicenseError('LICENSE_CLAIMS_ISSUER_INVALID', 403);
  }
  if (claims.aud !== EXPECTED_AUDIENCE) {
    throw new CentralLicenseError('LICENSE_CLAIMS_AUDIENCE_INVALID', 403);
  }
  if (!['FULL', 'READ_EXPORT', 'RESTRICTED'].includes(claims.mode)) {
    throw new CentralLicenseError('LICENSE_CLAIMS_MODE_INVALID', 403);
  }
  // Central organization IDs are UUIDs; local OmniKès organization IDs are CUIDs.
  // During first activation there is no mapping yet, so accept a well-formed
  // central UUID only after the Ed25519 signature has been verified above.
  const centralOrganizationIdPattern =
    /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
  if (typeof claims.organizationId !== 'string' ||
      !centralOrganizationIdPattern.test(claims.organizationId) ||
      (expectedCentralOrganizationId !== null &&
        claims.organizationId !== expectedCentralOrganizationId)) {
    throw new CentralLicenseError('LICENSE_CLAIMS_ORGANIZATION_MISMATCH', 403);
  }
  if (typeof claims.installationId !== 'string' || claims.installationId !== expectedInstallationId) {
    throw new CentralLicenseError('LICENSE_CLAIMS_INSTALLATION_MISMATCH', 403);
  }
  if (typeof claims.jti !== 'string' || !claims.jti) {
    throw new CentralLicenseError('LICENSE_CLAIMS_JTI_INVALID', 403);
  }
  if (typeof claims.status !== 'string') {
    throw new CentralLicenseError('LICENSE_CLAIMS_STATUS_INVALID', 403);
  }
  if (!(claims.plan === null || typeof claims.plan === 'string')) {
    throw new CentralLicenseError('LICENSE_CLAIMS_PLAN_INVALID', 403);
  }
  if (!(claims.subscriptionId === null || typeof claims.subscriptionId === 'string')) {
    throw new CentralLicenseError('LICENSE_CLAIMS_SUBSCRIPTION_ID_INVALID', 403);
  }
  if (!(claims.subscriptionExpiresAt === null || typeof claims.subscriptionExpiresAt === 'string')) {
    throw new CentralLicenseError('LICENSE_CLAIMS_SUBSCRIPTION_EXPIRY_INVALID', 403);
  }
  if (!Number.isInteger(claims.maxInstallations) || claims.maxInstallations < 1) {
    throw new CentralLicenseError('LICENSE_CLAIMS_INSTALLATION_LIMIT_INVALID', 403);
  }
  if (!Number.isInteger(claims.iat) || !Number.isInteger(claims.exp) ||
      !Number.isInteger(claims.offlineUntil)) {
    throw new CentralLicenseError('LICENSE_CLAIMS_TIMESTAMP_INVALID', 403);
  }
  if (claims.licenseTerm !== undefined && !['SUBSCRIPTION', 'PERPETUAL'].includes(claims.licenseTerm)) {
    throw new CentralLicenseError('LICENSE_CLAIMS_TERM_INVALID', 403);
  }
  const perpetual = claims.licenseTerm === 'PERPETUAL';
  if (perpetual && (claims.status !== 'PERPETUAL' || claims.plan !== 'OMNIKES_299' ||
      claims.subscriptionExpiresAt !== null || claims.mode !== 'FULL' ||
      claims.exp !== 253402300799 || claims.offlineUntil !== 253402300799)) {
    throw new CentralLicenseError('LICENSE_PERPETUAL_CLAIMS_INVALID', 403);
  }
  if (!perpetual && claims.status === 'PERPETUAL') {
    throw new CentralLicenseError('LICENSE_PERPETUAL_TERM_REQUIRED', 403);
  }
  if (claims.iat > now + 300) {
    throw new CentralLicenseError('LICENSE_CLAIMS_ISSUED_IN_FUTURE', 403);
  }
  if (!allowExpired && claims.exp <= now) {
    throw new CentralLicenseError('LICENSE_CLAIMS_EXPIRED', 403);
  }
  if (claims.offlineUntil <= claims.iat || claims.offlineUntil > claims.exp) {
    throw new CentralLicenseError('LICENSE_CLAIMS_OFFLINE_WINDOW_INVALID', 403);
  }
  const nonExpiringFree = claims.status === 'FREE' && claims.plan === 'FREE' &&
    claims.subscriptionExpiresAt === null;
  if (!perpetual && !nonExpiringFree && claims.mode !== 'READ_EXPORT' && claims.offlineUntil > now + 8 * 86400) {
    throw new CentralLicenseError('LICENSE_CLAIMS_OFFLINE_WINDOW_TOO_LONG', 403);
  }
  if (!Array.isArray(claims.capabilities) ||
      !claims.capabilities.every((capability) => typeof capability === 'string')) {
    throw new CentralLicenseError('LICENSE_CLAIMS_CAPABILITIES_INVALID', 403);
  }
  if (!Array.isArray(claims.offlineCapabilities) ||
      !claims.offlineCapabilities.every((capability) => typeof capability === 'string')) {
    throw new CentralLicenseError('LICENSE_CLAIMS_OFFLINE_CAPABILITIES_INVALID', 403);
  }
  if (!sameStringSet(claims.offlineCapabilities, READ_EXPORT_CAPABILITIES)) {
    throw new CentralLicenseError('LICENSE_CLAIMS_OFFLINE_CAPABILITIES_MISMATCH', 403);
  }

  const expected = expectedCapabilities(claims, new Date(now * 1000));
  if (!sameStringSet(claims.capabilities, expected)) {
    throw new CentralLicenseError('LICENSE_ENTITLEMENTS_MISMATCH', 403);
  }

  if (!perpetual && claims.mode === 'READ_EXPORT' && claims.offlineUntil < now + 365 * 86400) {
    throw new CentralLicenseError('READ_EXPORT_LICENSE_TOO_SHORT', 403);
  }

  return claims;
}

async function persistVerifiedLicense(
  organizationId: string,
  token: string,
  claims: LicenseClaims,
) {
  const identity = getInstallationIdentity();
  const serverIssuedAt = new Date(claims.iat * 1000);
  const nonExpiringGrant = claims.licenseTerm === 'PERPETUAL' ||
    (claims.status === 'FREE' && claims.plan === 'FREE' &&
      claims.subscriptionExpiresAt === null);
  // Perpetual and non-expiring FREE grants have no time-based entitlement
  // deadline. Persist their signed issue time monotonically in the database,
  // but do not make import depend on the local anti-rollback checkpoint file.
  // Time-limited licenses still require the authenticated high-water checkpoint.
  const clockHighWater = nonExpiringGrant
    ? serverIssuedAt.getTime()
    : await advanceClockCheckpoint(
      identity,
      Math.max(Date.now(), serverIssuedAt.getTime()),
      organizationId,
    );
  await prisma.$executeRaw`
    UPDATE public.organizations
       SET "centralLicenseLastSyncAt" = GREATEST(
             COALESCE("centralLicenseLastSyncAt", ${new Date(0)}),
             ${serverIssuedAt}
           ),
           "centralLicenseLastObservedAt" = GREATEST(
             COALESCE("centralLicenseLastObservedAt", ${new Date(0)}),
             COALESCE("centralLicenseLastSyncAt", ${new Date(0)}),
             ${new Date(clockHighWater)}
           )
     WHERE "id" = ${organizationId}
  `;

  await prisma.organization.update({
    where: { id: organizationId },
    data: {
      centralLicenseToken: token,
      centralLicenseOrganizationId: claims.organizationId,
      centralLicenseInstallationId: claims.installationId,
      centralLicenseOfflineUntil: new Date(claims.offlineUntil * 1000),
      subscriptionStatus: claims.status,
      subscriptionPlan: claims.plan === 'FREE' ? null : claims.plan,
      subscriptionExpiresAt: claims.subscriptionExpiresAt
        ? new Date(claims.subscriptionExpiresAt)
        : null,
    },
  });
}

async function postCentralJson(path: string, body: unknown) {
  const configuration = getCentralConfiguration();
  if (!configuration) return null;

  let response: Response;
  try {
    response = await fetch(configuration.apiUrl + path, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(6000),
      cache: 'no-store',
    });
  } catch {
    throw new CentralLicenseError('LICENSE_SERVICE_UNAVAILABLE', 503);
  }

  const payload = await response.json().catch(() => null) as Record<string, unknown> | null;
  if (!response.ok) {
    const code = typeof payload?.error === 'string' ? payload.error : 'LICENSE_SERVICE_UNAVAILABLE';
    throw new CentralLicenseError(code, response.status);
  }
  if (!payload) throw new CentralLicenseError('LICENSE_RESPONSE_INVALID', 503);
  return payload;
}

export async function activateCentralLicense(organizationId: string, activationCode: string) {
  const code = activationCode.trim().toUpperCase();
  if (!/^[A-Z0-9-]{20,80}$/.test(code)) {
    throw new CentralLicenseError('INVALID_ACTIVATION_REQUEST', 400);
  }

  const identity = getInstallationIdentity();
  const payload = await postCentralJson('/v1/activations', {
    activationCode: code,
    installationId: identity.installationId,
    fingerprint: identity.fingerprint,
    installationSecret: identity.secret,
    appVersion: process.env.npm_package_version ?? 'unknown',
  });
  if (!payload) throw new CentralLicenseError('CENTRAL_LICENSE_NOT_CONFIGURED', 503);
  if (typeof payload.license !== 'string') {
    throw new CentralLicenseError('LICENSE_RESPONSE_INVALID', 503);
  }

  // First activation establishes the signed central-to-local organization mapping.
  const claims = await verifyLicenseToken(payload.license, null, identity.installationId);
  await persistVerifiedLicense(organizationId, payload.license, claims);
  return summarizeLicense(claims);
}

export async function importPerpetualCentralLicense(organizationId: string, token: string) {
  if (typeof token !== 'string' || token.length < 100 || token.length > 8192) {
    throw new CentralLicenseError('LICENSE_TOKEN_MALFORMED', 400);
  }
  const identity = getInstallationIdentity();
  const claims = await verifyLicenseToken(token, null, identity.installationId);
  if (claims.licenseTerm !== 'PERPETUAL' || claims.status !== 'PERPETUAL' ||
      claims.plan !== 'OMNIKES_299' || claims.subscriptionExpiresAt !== null) {
    throw new CentralLicenseError('LICENSE_PERPETUAL_REQUIRED', 403);
  }
  await persistVerifiedLicense(organizationId, token, claims);
  return summarizeLicense(claims);
}

export async function syncCentralLicense(organizationId: string, force = false) {
  const configuration = getCentralConfiguration();
  if (!configuration) return { configured: false, synced: false };

  const identity = getInstallationIdentity();
  const organization = await prisma.organization.findUnique({
    where: { id: organizationId },
    select: {
      centralLicenseOrganizationId: true,
      centralLicenseInstallationId: true,
      centralLicenseLastSyncAt: true,
      centralLicenseToken: true,
    },
  });
  if (!organization) throw new CentralLicenseError('ORGANIZATION_NOT_FOUND', 404);
  if (!organization.centralLicenseInstallationId) {
    return { configured: true, synced: false, reason: 'NOT_ACTIVATED' };
  }
  if (organization.centralLicenseInstallationId !== identity.installationId) {
    throw new CentralLicenseError('INSTALLATION_ID_MISMATCH', 403);
  }
  if (organization.centralLicenseOrganizationId && organization.centralLicenseToken) {
    try {
      const cachedClaims = await verifyLicenseToken(
        organization.centralLicenseToken,
        organization.centralLicenseOrganizationId,
        identity.installationId,
        true,
      );
      if (cachedClaims.licenseTerm === 'PERPETUAL' && cachedClaims.status === 'PERPETUAL') {
        return { configured: true, synced: false, reason: 'PERPETUAL_LICENSE_LOCAL_ONLY', license: summarizeLicense(cachedClaims) };
      }
      if (cachedClaims.status === 'FREE' && cachedClaims.plan === 'FREE' &&
          cachedClaims.subscriptionExpiresAt === null) {
        return { configured: true, synced: false, reason: 'FREE_LICENSE_LOCAL_ONLY', license: summarizeLicense(cachedClaims) };
      }
    } catch {
      // Invalid cached tokens are never treated as permanent; continue with normal refresh.
    }
  }
  if (!force && organization.centralLicenseOrganizationId &&
      organization.centralLicenseToken && organization.centralLicenseLastSyncAt &&
      Date.now() - organization.centralLicenseLastSyncAt.getTime() < HEARTBEAT_INTERVAL_MS) {
    try {
      const cachedClaims = await verifyLicenseToken(
        organization.centralLicenseToken,
        organization.centralLicenseOrganizationId,
        identity.installationId,
      );
      if (Date.now() < cachedClaims.offlineUntil * 1000) {
        return { configured: true, synced: false, reason: 'RECENTLY_SYNCED' };
      }
    } catch {
      // A damaged or unverifiable cache is refreshed from the central authority.
    }
  }

  const payload = await postCentralJson(
    '/v1/installations/' + encodeURIComponent(identity.installationId) + '/heartbeat',
    { installationSecret: identity.secret },
  );
  if (!payload || typeof payload.license !== 'string') {
    throw new CentralLicenseError('LICENSE_RESPONSE_INVALID', 503);
  }

  const claims = await verifyLicenseToken(
    payload.license,
    organization.centralLicenseOrganizationId,
    identity.installationId,
  );
  await persistVerifiedLicense(organizationId, payload.license, claims);
  return { configured: true, synced: true, license: summarizeLicense(claims) };
}

export async function getEffectiveSubscriptionSnapshot(
  organization: {
    id: string;
    subscriptionStatus: string;
    subscriptionPlan: string | null;
    subscriptionExpiresAt: Date | null;
    centralLicenseToken: string | null;
    centralLicenseOrganizationId: string | null;
    centralLicenseInstallationId: string | null;
  },
): Promise<SubscriptionSnapshot> {
  if (!organization.centralLicenseToken) {
    if (organization.centralLicenseInstallationId) {
      return {
        subscriptionStatus: 'EXPIRED',
        subscriptionPlan: null,
        subscriptionExpiresAt: null,
      };
    }
    return {
      subscriptionStatus: organization.subscriptionStatus,
      subscriptionPlan: organization.subscriptionPlan,
      subscriptionExpiresAt: organization.subscriptionExpiresAt,
    };
  }

  try {
    const nowMs = Date.now();
    const identity = getInstallationIdentity();
    if (organization.centralLicenseInstallationId !== identity.installationId) {
      throw new CentralLicenseError('INSTALLATION_ID_MISMATCH', 403);
    }
    // Existing cached licenses must already have an explicit central tenant binding.
    // Legacy installations can establish it through a fresh signed heartbeat.
    if (!organization.centralLicenseOrganizationId) {
      throw new CentralLicenseError('LICENSE_CENTRAL_ORGANIZATION_MAPPING_MISSING', 403);
    }
    const claims = await verifyLicenseToken(
      organization.centralLicenseToken,
      organization.centralLicenseOrganizationId,
      identity.installationId,
      true,
    );
    const now = Math.floor(nowMs / 1000);
    const permanent = claims.licenseTerm === 'PERPETUAL' && claims.status === 'PERPETUAL';
    const nonExpiringFree = claims.status === 'FREE' && claims.plan === 'FREE' &&
      claims.subscriptionExpiresAt === null;

    // Non-expiring grants have no time-based entitlement to protect. In particular,
    // a FREE installation must not be blocked by an absent optional clock-state file.
    if (!permanent && !nonExpiringFree) {
      const checkpointMs = await advanceClockCheckpoint(identity, nowMs, organization.id);
      if (isClockRollbackDetected(nowMs, checkpointMs)) {
        return {
          subscriptionStatus: 'EXPIRED',
          subscriptionPlan: null,
          subscriptionExpiresAt: null,
        };
      }
    }

    const status = !permanent && !nonExpiringFree && claims.mode === 'FULL' &&
      (now > claims.offlineUntil || now > claims.exp)
      ? 'EXPIRED'
      : claims.status;
    return {
      subscriptionStatus: status,
      subscriptionPlan: claims.plan === 'FREE' ? null : claims.plan,
      subscriptionExpiresAt: claims.subscriptionExpiresAt
        ? new Date(claims.subscriptionExpiresAt)
        : null,
    };
  } catch (error) {
    // Keep fail-closed access, but never present the Unix epoch as a fictitious expiry.
    const diagnostic = error instanceof CentralLicenseError
      ? error.code
      : error instanceof Error ? error.message : 'UNKNOWN_LICENSE_VALIDATION_ERROR';
    console.warn('Central license cache rejected; access downgraded to read/export:', diagnostic);
    return {
      subscriptionStatus: 'EXPIRED',
      subscriptionPlan: null,
      subscriptionExpiresAt: null,
    };
  }
}

function summarizeLicense(claims: LicenseClaims) {
  return {
    status: claims.status,
    plan: claims.plan,
    mode: claims.mode,
    expiresAt: claims.subscriptionExpiresAt,
    offlineUntil: new Date(claims.offlineUntil * 1000).toISOString(),
    permanent: claims.licenseTerm === 'PERPETUAL',
    capabilities: claims.capabilities,
  };
}
