import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { webcrypto } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

vi.mock('@omnikes/lib/prisma', () => ({
  prisma: {
    $queryRaw: vi.fn(async () => [{ observedAt: new Date(0) }]),
    $executeRaw: vi.fn(async () => 1),
    organization: { update: vi.fn(async () => ({})) },
  },
}));
import {
  getEffectiveSubscriptionSnapshot,
} from '@omnikes/services/central-license.service';
import {
  evaluateSubscriptionEntitlement,
  SUBSCRIPTION_CAPABILITIES,
} from '@omnikes/services/subscription-entitlement.service';

const installationId = 'test-installation-00000001';
const organizationId = 'org-central-license-test';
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
    organizationId,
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
  centralLicenseInstallationId,
});

describe('central signed license cache', () => {
  it('preserves the existing local-first trial before central activation', async () => {
    const snapshot = await getEffectiveSubscriptionSnapshot(organization(null, null));
    expect(snapshot.subscriptionStatus).toBe('ACTIVE');
    expect(snapshot.subscriptionPlan).toBe('OMNIKES_299');
  });

  it('fails closed to read/export if a previously activated token is missing', async () => {
    const snapshot = await getEffectiveSubscriptionSnapshot(organization(null, installationId));
    expect(snapshot.subscriptionStatus).toBe('EXPIRED');
    expect(snapshot.subscriptionPlan).toBeNull();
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
