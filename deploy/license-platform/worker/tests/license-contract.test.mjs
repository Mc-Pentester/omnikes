import test from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync, verify as verifySignature } from "node:crypto";
import worker from "../src/index.ts";

const keyPair = generateKeyPairSync("ed25519");
const privateKeyPkcs8 = keyPair.privateKey.export({ format: "der", type: "pkcs8" }).toString("base64");
const limiter = { limit: async () => ({ success: true }) };
const env = {
  ACTIVATION_IP_RATE_LIMITER: limiter,
  ACTIVATION_CODE_RATE_LIMITER: limiter,
  HEARTBEAT_IP_RATE_LIMITER: limiter,
  HEARTBEAT_INSTALLATION_RATE_LIMITER: limiter,
  SUPABASE_URL: "https://supabase.example.test",
  SUPABASE_SERVICE_ROLE_KEY: "test-service-role-key",
  SUPABASE_PUBLISHABLE_KEY: "test-publishable-key",
  PLATFORM_OPERATOR_EMAILS: "operator@example.test",
  LICENSE_ED25519_PRIVATE_KEY_PKCS8: privateKeyPkcs8,
  ALLOWED_ORIGIN: "*",
};

const futureExpiry = "2027-12-31T23:59:59.000Z";
const licenseRecord = (overrides = {}) => ({
  installationId: "test-installation-00000001",
  organizationId: "org-contract-test",
  subscriptionId: "subscription-contract-test",
  planCode: "OMNIKES_249",
  subscriptionStatus: "ACTIVE",
  subscriptionExpiresAt: futureExpiry,
  maxInstallations: 3,
  ...overrides,
});

function mockRpc(record, expectedRpc) {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input, init = {}) => {
    const url = String(input);
    assert.equal(url, "https://supabase.example.test/rest/v1/rpc/" + expectedRpc);
    assert.equal(init.method, "POST");
    return new Response(JSON.stringify(record), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  };
  return () => { globalThis.fetch = originalFetch; };
}

async function assertSignedContract(response) {
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(typeof body.license, "string");
  assert.equal(typeof body.claims, "object");

  const [payload, signature, extra] = body.license.split(".");
  assert.ok(payload);
  assert.ok(signature);
  assert.equal(extra, undefined);
  assert.equal(verifySignature(
    null,
    Buffer.from(payload, "utf8"),
    keyPair.publicKey,
    Buffer.from(signature, "base64url"),
  ), true);

  const claims = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
  assert.equal(claims.subscriptionExpiresAt, futureExpiry);
  assert.equal(claims.maxInstallations, 3);
  assert.equal(claims.organizationId, "org-contract-test");
  assert.equal(claims.installationId, "test-installation-00000001");
  assert.deepEqual(body.claims, claims);
}

test("activation signs every required client contract claim", async () => {
  const restoreFetch = mockRpc(licenseRecord(), "license_activate_installation");
  try {
    const response = await worker.fetch(new Request("https://licenses.example.test/v1/activations", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        activationCode: "ABCD-EFGH-IJKL-MNOP-QRST",
        installationId: "test-installation-00000001",
        fingerprint: "A".repeat(43),
        installationSecret: "B".repeat(43),
        appVersion: "1.0.8",
      }),
    }), env);
    await assertSignedContract(response);
  } finally {
    restoreFetch();
  }
});

test("heartbeat signs the same required client contract claims as activation", async () => {
  const restoreFetch = mockRpc(licenseRecord(), "license_get_heartbeat");
  try {
    const response = await worker.fetch(new Request(
      "https://licenses.example.test/v1/installations/test-installation-00000001/heartbeat",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ installationSecret: "B".repeat(43) }),
      },
    ), env);
    await assertSignedContract(response);
  } finally {
    restoreFetch();
  }
});

test("signing fails closed when the database returns an invalid installation limit", async () => {
  const restoreFetch = mockRpc(licenseRecord({ maxInstallations: 0 }), "license_activate_installation");
  try {
    const response = await worker.fetch(new Request("https://licenses.example.test/v1/activations", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        activationCode: "ABCD-EFGH-IJKL-MNOP-QRST",
        installationId: "test-installation-00000001",
        fingerprint: "A".repeat(43),
        installationSecret: "B".repeat(43),
        appVersion: "1.0.8",
      }),
    }), env);
    assert.equal(response.status, 503);
    assert.deepEqual(await response.json(), { error: "LICENSE_SERVICE_UNAVAILABLE" });
  } finally {
    restoreFetch();
  }
});
