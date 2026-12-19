import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { webcrypto } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

vi.mock('@omnikes/lib/prisma', () => ({
  prisma: {
    $queryRaw: vi.fn(async () => [{ observedAt: new Date(0) }]),
    $executeRaw: vi.fn(async () => 1),
    organization: {
      findUnique: vi.fn(),
      update: vi.fn(async () => ({})),
    },
  },
}));
import {
  activateCentralLicense,
  importPerpetualCentralLicense,
  CentralLicenseError,
  getEffectiveSubscriptionSnapshot,
  syncCentralLicense,
} from '@omnikes/services/central-license.service';
import {
  evaluateSubscriptionEntitlement,
  SUBSCRIPTION_CAPABILITIES,
} from '@omnikes/services/subscription-entitlement.service';

const installationId = 'test-installation-00000001';
const organizationId = 'local_org_cuid_test';
const centralOrganizationId = 'f972bf9d-2a07-4e2e-8e0d-c27f234b5f08';
const now = Math.floor(Date.now() / 1000);
const subscriptionExpiresAt = new Date((now + 30 * 86400) * 1000).toISOString();
let privateKey: CryptoKey;
let publicKeySpki = '';
let licenseStateDirectory = '';

beforeAll(async () => {
  licenseStateDirectory = mkdtempSync(path.join(tmpdir(), 'omnikes-license-clock-test-'));
  process.env.OMNIKES_LICENSE_STATE_DIR = licenseStateDirectory;
  const pair = await webcrypto.subtle.generateKey(
    { name: 'Ed25519' },
    true,
    ['sign', 'verify'],
  ) as CryptoKeyPair;
  privateKey = pair.privateKey;
  publicKeySpki = Buffer.from(await webcrypto.subtle.exportKey('spki', pair.publicKey)).toString('base64');

  process.env.OMNIKES_LICENSE_API_URL = 'https://licenses.omnikes.com';
  process.env.OMNIKES_LICENSE_ED25519_PUBLIC_KEY_SPKI = publicKeySpki;
  process.env.OMNIKES_INSTALLATION_ID = installationId;
  process.env.OMNIKES_INSTALLATION_FINGERPRINT = 'A'.repeat(43);
  process.env.OMNIKES_INSTALLATION_SECRET = 'B'.repeat(43);
});

afterAll(() => {
  if (licenseStateDirectory) rmSync(licenseStateDirectory, { recursive: true, force: true });
});

async function createToken(overrides: Record<string, unknown> = {}) {
  const capabilities = SUBSCRIPTION_CAPABILITIES.filter((capability) =>
    evaluateSubscriptionEntitlement({
      subscriptionStatus: 'ACTIVE',
      subscriptionPlan: 'OMNIKES_249',
      subscriptionExpiresAt,
    }, capability, 'WRITE', new Date(now * 1000)).allowed,
  );
  const claims = {
    iss: 'https://licenses.omnikes.com',
    aud: 'omnikes-desktop',
    jti: 'license-test-jti',
    organizationId: centralOrganizationId,
    installationId,
    subscriptionId: 'subscription-test-id',
    plan: 'OMNIKES_249',
    status: 'ACTIVE',
    mode: 'FULL',
    capabilities,
    offlineCapabilities: ['data.read', 'data.export'],
    iat: now - 1,
    exp: now + 30 * 86400,
    offlineUntil: now + 7 * 86400,
    subscriptionExpiresAt,
    maxInstallations: 1,
    ...overrides,
  };
  const payload = Buffer.from(JSON.stringify(claims)).toString('base64url');
  const signature = await webcrypto.subtle.sign(
    { name: 'Ed25519' },
    privateKey,
    Buffer.from(payload, 'utf8'),
  );
  return payload + '.' + Buffer.from(signature).toString('base64url');
}

const organization = (centralLicenseToken: string | null, centralLicenseInstallationId: string | null) => ({
  id: organizationId,
  subscriptionStatus: 'ACTIVE',
  subscriptionPlan: 'OMNIKES_299',
  subscriptionExpiresAt: new Date(Date.now() + 365 * 86400 * 1000),
  centralLicenseToken,
  centralLicenseOrganizationId: centralOrganizationId,
  centralLicenseInstallationId,
});

describe('central signed license cache', () => {
  it('accepts a correctly signed perpetual Enterprise token without an expiry', async () => {
    const perpetualCapabilities = SUBSCRIPTION_CAPABILITIES.filter((capability) =>
      evaluateSubscriptionEntitlement({
        subscriptionStatus: 'PERPETUAL',
        subscriptionPlan: 'OMNIKES_299',
        subscriptionExpiresAt: null,
      }, capability, 'WRITE', new Date(now * 1000)).allowed,
    );
    const token = await createToken({
      licenseTerm: 'PERPETUAL',
      status: 'PERPETUAL',
      plan: 'OMNIKES_299',
      subscriptionExpiresAt: null,
      capabilities: perpetualCapabilities,
      exp: 253402300799,
      offlineUntil: 253402300799,
    });
    const snapshot = await getEffectiveSubscriptionSnapshot(organization(token, installationId));
    expect(snapshot).toEqual({
      subscriptionStatus: 'PERPETUAL',
      subscriptionPlan: 'OMNIKES_299',
      subscriptionExpiresAt: null,
    });
  });

  it('accepts a non-expiring FREE token without imposing a seven-day offline deadline', async () => {
    const freeCapabilities = SUBSCRIPTION_CAPABILITIES.filter((capability) =>
      evaluateSubscriptionEntitlement({
        subscriptionStatus: 'FREE',
        subscriptionPlan: null,
        subscriptionExpiresAt: null,
      }, capability, 'WRITE', new Date(now * 1000)).allowed,
    );
    const token = await createToken({
      status: 'FREE',
      plan: 'FREE',
      subscriptionExpiresAt: null,
      capabilities: freeCapabilities,
      exp: 253402300799,
      offlineUntil: 253402300799,
    });
    const snapshot = await getEffectiveSubscriptionSnapshot(organization(token, installationId));
    expect(snapshot).toEqual({
      subscriptionStatus: 'FREE',
      subscriptionPlan: null,
      subscriptionExpiresAt: null,
    });
  });

  it('does not require a clock-state directory for a valid non-expiring FREE token', async () => {
    const freeCapabilities = SUBSCRIPTION_CAPABILITIES.filter((capability) =>
      evaluateSubscriptionEntitlement({
        subscriptionStatus: 'FREE', subscriptionPlan: null, subscriptionExpiresAt: null,
      }, capability, 'WRITE', new Date(now * 1000)).allowed,
    );
    const token = await createToken({
      status: 'FREE', plan: 'FREE', subscriptionExpiresAt: null,
      capabilities: freeCapabilities, iat: now - 3600, exp: now - 1, offlineUntil: now - 1,
    });
    const previousDirectory = process.env.OMNIKES_LICENSE_STATE_DIR;
    process.env.OMNIKES_LICENSE_STATE_DIR = '';
    try {
      const snapshot = await getEffectiveSubscriptionSnapshot(organization(token, installationId));
      expect(snapshot).toEqual({
        subscriptionStatus: 'FREE', subscriptionPlan: null, subscriptionExpiresAt: null,
      });
    } finally {
      process.env.OMNIKES_LICENSE_STATE_DIR = previousDirectory;
    }
  });

  it('does not call the licensing service for a non-expiring FREE grant', async () => {
    const freeCapabilities = SUBSCRIPTION_CAPABILITIES.filter((capability) =>
      evaluateSubscriptionEntitlement({
        subscriptionStatus: 'FREE',
        subscriptionPlan: null,
        subscriptionExpiresAt: null,
      }, capability, 'WRITE', new Date(now * 1000)).allowed,
    );
    const token = await createToken({
      status: 'FREE', plan: 'FREE', subscriptionExpiresAt: null,
      capabilities: freeCapabilities, iat: now - 3600, exp: now - 1, offlineUntil: now - 1,
    });
    const organizationModel = (await import('@omnikes/lib/prisma')).prisma.organization;
    vi.mocked(organizationModel.findUnique).mockResolvedValue({
      centralLicenseOrganizationId: centralOrganizationId,
      centralLicenseInstallationId: installationId,
      centralLicenseLastSyncAt: new Date(0),
      centralLicenseToken: token,
    } as never);
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    try {
      await expect(syncCentralLicense(organizationId, true)).resolves.toMatchObject({
        configured: true, synced: false, reason: 'FREE_LICENSE_LOCAL_ONLY',
      });
      expect(fetchMock).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('does not call the licensing service again for a valid perpetual license', async () => {
    const perpetualCapabilities = SUBSCRIPTION_CAPABILITIES.filter((capability) =>
      evaluateSubscriptionEntitlement({
        subscriptionStatus: 'PERPETUAL',
        subscriptionPlan: 'OMNIKES_299',
        subscriptionExpiresAt: null,
      }, capability, 'WRITE', new Date(now * 1000)).allowed,
    );
    const token = await createToken({
      licenseTerm: 'PERPETUAL',
      status: 'PERPETUAL',
      plan: 'OMNIKES_299',
      subscriptionExpiresAt: null,
      capabilities: perpetualCapabilities,
      exp: 253402300799,
      offlineUntil: 253402300799,
    });
    const organizationModel = (await import('@omnikes/lib/prisma')).prisma.organization;
    vi.mocked(organizationModel.findUnique).mockResolvedValue({
      centralLicenseOrganizationId: centralOrganizationId,
      centralLicenseInstallationId: installationId,
      centralLicenseLastSyncAt: new Date(0),
      centralLicenseToken: token,
    } as never);
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    try {
      await expect(syncCentralLicense(organizationId, true)).resolves.toMatchObject({
        configured: true,
        synced: false,
        reason: 'PERPETUAL_LICENSE_LOCAL_ONLY',
      });
      expect(fetchMock).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('preserves the existing local-first trial before central activation', async () => {
    const snapshot = await getEffectiveSubscriptionSnapshot(organization(null, null));
    expect(snapshot.subscriptionStatus).toBe('ACTIVE');
    expect(snapshot.subscriptionPlan).toBe('OMNIKES_299');
  });

  it('fails closed to read/export if a previously activated token is missing', async () => {
    const snapshot = await getEffectiveSubscriptionSnapshot(organization(null, installationId));
    expect(snapshot.subscriptionStatus).toBe('EXPIRED');
    expect(snapshot.subscriptionPlan).toBeNull();
    expect(snapshot.subscriptionExpiresAt).toBeNull();
  });

  it('uses the verified signed claims instead of mutable local database plan fields', async () => {
    const token = await createToken();
    const snapshot = await getEffectiveSubscriptionSnapshot(organization(token, installationId));
    expect(snapshot.subscriptionStatus).toBe('ACTIVE');
    expect(snapshot.subscriptionPlan).toBe('OMNIKES_249');
    expect(snapshot.subscriptionExpiresAt).toEqual(new Date(subscriptionExpiresAt));
  });

  it('downgrades to read/export when the seven-day offline deadline passes', async () => {
    const token = await createToken({ offlineUntil: now - 1, iat: now - 3600 });
    const snapshot = await getEffectiveSubscriptionSnapshot(organization(token, installationId));
    expect(snapshot.subscriptionStatus).toBe('EXPIRED');
  });

  it('keeps an unknown plan fully restricted even after its token expires', async () => {
    const token = await createToken({
      plan: 'UNKNOWN_PLAN',
      mode: 'RESTRICTED',
      capabilities: [],
      iat: now - 3600,
      offlineUntil: now - 2,
      exp: now - 1,
    });
    const snapshot = await getEffectiveSubscriptionSnapshot(organization(token, installationId));
    expect(snapshot.subscriptionStatus).toBe('ACTIVE');
    expect(snapshot.subscriptionPlan).toBe('UNKNOWN_PLAN');
  });

  it('fails closed when the cached central organization binding does not match signed claims', async () => {
    const token = await createToken();
    const mismatched = {
      ...organization(token, installationId),
      centralLicenseOrganizationId: '11111111-1111-4111-8111-111111111111',
    };
    const snapshot = await getEffectiveSubscriptionSnapshot(mismatched);
    expect(snapshot.subscriptionStatus).toBe('EXPIRED');
    expect(snapshot.subscriptionPlan).toBeNull();
  });

  it('fails closed when the cached license signature is invalid', async () => {
    const token = await createToken();
    const [payload, signature] = token.split('.');
    const corruptedSignature = Buffer.from(signature, 'base64url');
    corruptedSignature[0] ^= 1;
    const tampered = payload + '.' + corruptedSignature.toString('base64url');
    const snapshot = await getEffectiveSubscriptionSnapshot(organization(tampered, installationId));
    expect(snapshot.subscriptionStatus).toBe('EXPIRED');
    expect(snapshot.subscriptionPlan).toBeNull();
  });
});

describe('legacy central license mapping recovery', () => {
  it('forces a heartbeat to establish a missing legacy central organization mapping', async () => {
    const token = await createToken();
    const organizationModel = (await import('@omnikes/lib/prisma')).prisma.organization;
    vi.mocked(organizationModel.findUnique).mockResolvedValue({
      centralLicenseOrganizationId: null,
      centralLicenseInstallationId: installationId,
      centralLicenseLastSyncAt: new Date(Date.now() - 60_000),
      centralLicenseToken: token,
    } as never);
    vi.stubGlobal('fetch', vi.fn(async () => new Response(
      JSON.stringify({ license: token }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    )));

    try {
      await expect(syncCentralLicense(organizationId)).resolves.toMatchObject({
        configured: true,
        synced: true,
        license: { status: 'ACTIVE', plan: 'OMNIKES_249' },
      });
      expect(fetch).toHaveBeenCalledTimes(1);
      expect(String(vi.mocked(fetch).mock.calls[0][0])).toContain('/v1/installations/');
      expect(vi.mocked(organizationModel.update)).toHaveBeenCalledWith(expect.objectContaining({
        where: { id: organizationId },
        data: expect.objectContaining({ centralLicenseOrganizationId: centralOrganizationId }),
      }));
    } finally {
      vi.unstubAllGlobals();
    }
  });

});

describe('perpetual license import persistence', () => {
  it('imports a valid perpetual token without depending on a stale clock checkpoint file', async () => {
    const perpetualCapabilities = SUBSCRIPTION_CAPABILITIES.filter((capability) =>
      evaluateSubscriptionEntitlement({
        subscriptionStatus: 'PERPETUAL',
        subscriptionPlan: 'OMNIKES_299',
        subscriptionExpiresAt: null,
      }, capability, 'WRITE', new Date(now * 1000)).allowed,
    );
    const token = await createToken({
      licenseTerm: 'PERPETUAL',
      status: 'PERPETUAL',
      plan: 'OMNIKES_299',
      subscriptionExpiresAt: null,
      capabilities: perpetualCapabilities,
      exp: 253402300799,
      offlineUntil: 253402300799,
    });

    // A malformed checkpoint must not block a grant with no time-based expiry.
    const checkpointPath = path.join(licenseStateDirectory, 'clock-checkpoint.json');
    writeFileSync(checkpointPath, '{invalid');
    const prismaMock = (await import('@omnikes/lib/prisma')).prisma;
    vi.mocked(prismaMock.$queryRaw).mockClear();
    vi.mocked(prismaMock.$executeRaw).mockClear();
    vi.mocked(prismaMock.organization.update).mockClear();

    try {
      await expect(importPerpetualCentralLicense(organizationId, token))
        .resolves.toMatchObject({ status: 'PERPETUAL', plan: 'OMNIKES_299' });

      expect(prismaMock.$queryRaw).not.toHaveBeenCalled();
      expect(prismaMock.$executeRaw).toHaveBeenCalledTimes(1);
      expect(prismaMock.organization.update).toHaveBeenCalledWith(expect.objectContaining({
        where: { id: organizationId },
        data: expect.objectContaining({
          centralLicenseToken: token,
          centralLicenseOrganizationId: centralOrganizationId,
          centralLicenseInstallationId: installationId,
          subscriptionStatus: 'PERPETUAL',
          subscriptionPlan: 'OMNIKES_299',
          subscriptionExpiresAt: null,
        }),
      }));
    } finally {
      rmSync(checkpointPath, { force: true });
    }
  });

  it('still rejects a non-perpetual token through the perpetual import path', async () => {
    const token = await createToken();
    await expect(importPerpetualCentralLicense(organizationId, token))
      .rejects.toMatchObject({ code: 'LICENSE_PERPETUAL_REQUIRED' });
  });
});

describe('central license activation claim diagnostics', () => {
  it('accepts a signed central UUID different from the local CUID and persists the mapping', async () => {
    const token = await createToken();
    vi.stubGlobal('fetch', vi.fn(async () => new Response(
      JSON.stringify({ license: token }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    )));
    try {
      await expect(activateCentralLicense(organizationId, 'ABCD-EFGH-IJKL-MNOP-QRST'))
        .resolves.toMatchObject({ status: 'ACTIVE', plan: 'OMNIKES_249' });
      const update = vi.mocked((await import('@omnikes/lib/prisma')).prisma.organization.update);
      expect(update).toHaveBeenCalledWith(expect.objectContaining({
        where: { id: organizationId },
        data: expect.objectContaining({ centralLicenseOrganizationId: centralOrganizationId }),
      }));
    } finally {
      vi.unstubAllGlobals();
    }
  });

  const invalidClaims: Array<{
    label: string;
    overrides: Record<string, unknown>;
    code: string;
  }> = [
    { label: 'issuer', overrides: { iss: 'https://invalid.example' }, code: 'LICENSE_CLAIMS_ISSUER_INVALID' },
    { label: 'audience', overrides: { aud: 'invalid-client' }, code: 'LICENSE_CLAIMS_AUDIENCE_INVALID' },
    { label: 'mode', overrides: { mode: 'UNKNOWN' }, code: 'LICENSE_CLAIMS_MODE_INVALID' },
    { label: 'organization binding', overrides: { organizationId: 'another-org' }, code: 'LICENSE_CLAIMS_ORGANIZATION_MISMATCH' },
    { label: 'installation binding', overrides: { installationId: 'another-installation' }, code: 'LICENSE_CLAIMS_INSTALLATION_MISMATCH' },
    { label: 'token identifier', overrides: { jti: '' }, code: 'LICENSE_CLAIMS_JTI_INVALID' },
    { label: 'status type', overrides: { status: 7 }, code: 'LICENSE_CLAIMS_STATUS_INVALID' },
    { label: 'plan type', overrides: { plan: {} }, code: 'LICENSE_CLAIMS_PLAN_INVALID' },
    { label: 'subscription identifier type', overrides: { subscriptionId: {} }, code: 'LICENSE_CLAIMS_SUBSCRIPTION_ID_INVALID' },
    { label: 'subscription expiry type', overrides: { subscriptionExpiresAt: 7 }, code: 'LICENSE_CLAIMS_SUBSCRIPTION_EXPIRY_INVALID' },
    { label: 'installation limit', overrides: { maxInstallations: 0 }, code: 'LICENSE_CLAIMS_INSTALLATION_LIMIT_INVALID' },
    { label: 'timestamp type', overrides: { iat: 'now' }, code: 'LICENSE_CLAIMS_TIMESTAMP_INVALID' },
    { label: 'future issue time', overrides: { iat: now + 301 }, code: 'LICENSE_CLAIMS_ISSUED_IN_FUTURE' },
    { label: 'expired token', overrides: { exp: now - 1 }, code: 'LICENSE_CLAIMS_EXPIRED' },
    { label: 'offline window ordering', overrides: { offlineUntil: now - 1 }, code: 'LICENSE_CLAIMS_OFFLINE_WINDOW_INVALID' },
    { label: 'offline window length', overrides: { offlineUntil: now + 9 * 86400 }, code: 'LICENSE_CLAIMS_OFFLINE_WINDOW_TOO_LONG' },
    { label: 'capabilities type', overrides: { capabilities: 'data.read' }, code: 'LICENSE_CLAIMS_CAPABILITIES_INVALID' },
    { label: 'offline capabilities type', overrides: { offlineCapabilities: 'data.read' }, code: 'LICENSE_CLAIMS_OFFLINE_CAPABILITIES_INVALID' },
    { label: 'offline capabilities contract', overrides: { offlineCapabilities: ['data.read'] }, code: 'LICENSE_CLAIMS_OFFLINE_CAPABILITIES_MISMATCH' },
    { label: 'entitlement set', overrides: { capabilities: [] }, code: 'LICENSE_ENTITLEMENTS_MISMATCH' },
    {
      label: 'read/export duration',
      overrides: { mode: 'READ_EXPORT', capabilities: ['data.read', 'data.export'] },
      code: 'READ_EXPORT_LICENSE_TOO_SHORT',
    },
  ];

  it.each(invalidClaims)('returns the precise error for $label', async ({ label, overrides, code }) => {
    // Calculate this timestamp when the case runs, not when the test module loads.
    // The full suite may take longer than the 300-second clock-skew allowance.
    const effectiveOverrides = label === 'future issue time'
      ? { ...overrides, iat: Math.floor(Date.now() / 1000) + 301 }
      : overrides;
    const token = await createToken(effectiveOverrides);
    vi.stubGlobal('fetch', vi.fn(async () => new Response(
      JSON.stringify({ license: token }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    )));

    try {
      await expect(activateCentralLicense(organizationId, 'ABCD-EFGH-IJKL-MNOP-QRST'))
        .rejects.toMatchObject({ code, name: 'CentralLicenseError' } satisfies Partial<CentralLicenseError>);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

