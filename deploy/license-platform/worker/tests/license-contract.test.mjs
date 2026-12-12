import test from "node:test";
import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, verify as verifySignature } from "node:crypto";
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

const sha256 = (value) => createHash("sha256").update(value).digest("hex");

function mockRpc(record, expectedRpc, expectedBody) {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input, init = {}) => {
    assert.equal(String(input), "https://supabase.example.test/rest/v1/rpc/" + expectedRpc);
    assert.equal(init.method, "POST");
    const headers = new Headers(init.headers);
    assert.equal(headers.get("apikey"), "test-service-role-key");
    assert.equal(headers.get("authorization"), "Bearer test-service-role-key");
    assert.deepEqual(JSON.parse(String(init.body)), expectedBody);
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
  assert.equal(claims.iss, "https://licenses.omnikes.com");
  assert.equal(claims.aud, "omnikes-desktop");
  assert.equal(claims.subscriptionId, "subscription-contract-test");
  assert.equal(claims.plan, "OMNIKES_249");
  assert.equal(claims.status, "ACTIVE");
  assert.equal(claims.subscriptionExpiresAt, futureExpiry);
  assert.equal(claims.maxInstallations, 3);
  assert.equal(claims.organizationId, "org-contract-test");
  assert.equal(claims.installationId, "test-installation-00000001");
  assert.ok(Number.isInteger(claims.iat));
  assert.ok(Number.isInteger(claims.exp));
  assert.ok(Number.isInteger(claims.offlineUntil));
  assert.ok(Array.isArray(claims.capabilities));
  assert.ok(Array.isArray(claims.offlineCapabilities));
  assert.deepEqual(body.claims, claims);
}

test("activation forwards the database RPC contract and signs all client claims", async () => {
  const activationCode = "ABCD-EFGH-IJKL-MNOP-QRST";
  const installationId = "test-installation-00000001";
  const fingerprint = "A".repeat(43);
  const installationSecret = "B".repeat(43);
  const restoreFetch = mockRpc(licenseRecord(), "license_activate_installation", {
    p_code_hash: sha256(activationCode),
    p_installation_key: installationId,
    p_fingerprint_hash: sha256(fingerprint),
    p_installation_secret_hash: sha256(installationSecret),
    p_app_version: "1.0.8",
  });
  try {
    const response = await worker.fetch(new Request("https://licenses.example.test/v1/activations", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        activationCode,
        installationId,
        fingerprint,
        installationSecret,
        appVersion: "1.0.8",
      }),
    }), env);
    await assertSignedContract(response);
  } finally {
    restoreFetch();
  }
});

test("heartbeat forwards the installation-secret hash and signs the same client contract", async () => {
  const installationSecret = "B".repeat(43);
  const restoreFetch = mockRpc(licenseRecord(), "license_get_heartbeat", {
    p_installation_key: "test-installation-00000001",
    p_installation_secret_hash: sha256(installationSecret),
  });
  try {
    const response = await worker.fetch(new Request(
      "https://licenses.example.test/v1/installations/test-installation-00000001/heartbeat",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ installationSecret }),
      },
    ), env);
    await assertSignedContract(response);
  } finally {
    restoreFetch();
  }
});

test("signing fails closed when the database returns an invalid installation limit", async () => {
  const activationCode = "ABCD-EFGH-IJKL-MNOP-QRST";
  const installationId = "test-installation-00000001";
  const fingerprint = "A".repeat(43);
  const installationSecret = "B".repeat(43);
  const restoreFetch = mockRpc(licenseRecord({ maxInstallations: 0 }), "license_activate_installation", {
    p_code_hash: sha256(activationCode),
    p_installation_key: installationId,
    p_fingerprint_hash: sha256(fingerprint),
    p_installation_secret_hash: sha256(installationSecret),
    p_app_version: "1.0.8",
  });
  try {
    const response = await worker.fetch(new Request("https://licenses.example.test/v1/activations", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        activationCode,
        installationId,
        fingerprint,
        installationSecret,
        appVersion: "1.0.8",
      }),
    }), env);
    assert.equal(response.status, 503);
    assert.deepEqual(await response.json(), { error: "LICENSE_SERVICE_UNAVAILABLE" });
  } finally {
    restoreFetch();
  }
});
