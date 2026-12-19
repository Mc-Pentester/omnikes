import test from "node:test";
import assert from "node:assert/strict";
import { webcrypto } from "node:crypto";
import { parseLicenseRecord, signLicense } from "../src/index.ts";
import {
  LICENSE_CAPABILITIES,
  READ_EXPORT_CAPABILITIES,
  resolveLicenseCapabilities,
} from "../src/entitlements.ts";

const now = Date.parse("2026-12-01T00:00:00.000Z");
const future = "2027-01-01T00:00:00.000Z";
const past = "2026-11-30T23:59:59.000Z";
const snapshot = (planCode, subscriptionStatus = "ACTIVE", subscriptionExpiresAt = future) => ({
  planCode,
  subscriptionStatus,
  subscriptionExpiresAt,
});

test("Essential receives only level-one capabilities", () => {
  assert.deepEqual(resolveLicenseCapabilities(snapshot("OMNIKES_149"), now), [
    "pos.sales", "inventory.core", "data.read",
  ]);
});

test("Professional inherits Essential and adds level-two capabilities", () => {
  const capabilities = resolveLicenseCapabilities(snapshot("OMNIKES_249"), now);
  assert.equal(capabilities.length, 10);
  assert.ok(capabilities.includes("inventory.transfers"));
  assert.ok(capabilities.includes("customers.credit"));
  assert.ok(!capabilities.includes("analytics.consolidated"));
});

test("Enterprise receives the complete registered capability catalogue", () => {
  assert.deepEqual(resolveLicenseCapabilities(snapshot("OMNIKES_299"), now), [...LICENSE_CAPABILITIES]);
});

test("the Professional trial receives Professional capabilities for its valid period", () => {
  assert.deepEqual(
    resolveLicenseCapabilities(snapshot("OMNIKES_249", "TRIAL"), now),
    resolveLicenseCapabilities(snapshot("OMNIKES_249"), now),
  );
});

test("a non-expiring platform-granted FREE license receives all registered capabilities", () => {
  assert.deepEqual(
    resolveLicenseCapabilities(snapshot("FREE", "FREE", null), now),
    [...LICENSE_CAPABILITIES],
  );
});

test("FREE status paired with a paid plan fails closed", () => {
  assert.deepEqual(
    resolveLicenseCapabilities(snapshot("OMNIKES_299", "FREE", null), now),
    [...READ_EXPORT_CAPABILITIES],
  );
});

test("a time-limited FREE license downgrades to read/export after expiry", () => {
  assert.deepEqual(
    resolveLicenseCapabilities(snapshot("FREE", "FREE", past), now),
    [...READ_EXPORT_CAPABILITIES],
  );
});

test("grandfathered LEGACY installations retain Essential without expiry", () => {
  assert.deepEqual(
    resolveLicenseCapabilities(snapshot("OMNIKES_149", "LEGACY", null), now),
    ["pos.sales", "inventory.core", "data.read"],
  );
});

test("expired, cancelled, suspended and unprovisioned subscriptions retain read/export only", () => {
  for (const status of ["EXPIRED", "CANCELLED", "SUSPENDED", "NONE"]) {
    assert.deepEqual(
      resolveLicenseCapabilities(snapshot("OMNIKES_249", status, past), now),
      [...READ_EXPORT_CAPABILITIES],
    );
  }
});

test("an ACTIVE paid subscription without a valid expiry fails closed to read/export", () => {
  assert.deepEqual(
    resolveLicenseCapabilities(snapshot("OMNIKES_249", "ACTIVE", null), now),
    [...READ_EXPORT_CAPABILITIES],
  );
});

test("unknown active plans fail closed without granting capabilities", () => {
  assert.deepEqual(
    resolveLicenseCapabilities(snapshot("UNKNOWN_PLAN"), now),
    [],
  );
});

test("PERPETUAL grants the complete Enterprise catalogue without an expiry", () => {
  assert.deepEqual(
    resolveLicenseCapabilities(snapshot("OMNIKES_299", "PERPETUAL", null), now),
    [...LICENSE_CAPABILITIES],
  );
});

test("PERPETUAL fails closed unless it is paired with Enterprise", () => {
  assert.deepEqual(
    resolveLicenseCapabilities(snapshot("OMNIKES_249", "PERPETUAL", null), now),
    [],
  );
});


test("the Worker rejects an RPC FREE status paired with a paid plan", () => {
  assert.throws(() => parseLicenseRecord({
    installationId: "install-test-0000000000000001",
    organizationId: "f972bf9d-2a07-4e2e-8e0d-c27f234b5f08",
    subscriptionId: null,
    planCode: "OMNIKES_299",
    subscriptionStatus: "FREE",
    subscriptionExpiresAt: null,
    maxInstallations: 3,
  }), /LICENSE_RPC_RESPONSE_INVALID/);
});

test("signing rejects a FREE status paired with a paid plan", async () => {
  await assert.rejects(
    () => signLicense({}, {
      installationId: "install-test-0000000000000001",
      organizationId: "f972bf9d-2a07-4e2e-8e0d-c27f234b5f08",
      subscriptionId: null,
      planCode: "OMNIKES_299",
      subscriptionStatus: "FREE",
      subscriptionExpiresAt: null,
      maxInstallations: 3,
    }),
    /LICENSE_FREE_RECORD_INVALID/,
  );
});

test("a non-expiring FREE license token has no subscription or offline expiry", async () => {
  const pair = await webcrypto.subtle.generateKey(
    { name: "Ed25519" }, true, ["sign", "verify"],
  );
  const privateKey = await webcrypto.subtle.exportKey("pkcs8", pair.privateKey);
  const signed = await signLicense({
    LICENSE_ED25519_PRIVATE_KEY_PKCS8: Buffer.from(privateKey).toString("base64"),
  }, {
    installationId: "install-test-0000000000000001",
    organizationId: "f972bf9d-2a07-4e2e-8e0d-c27f234b5f08",
    subscriptionId: null,
    planCode: "FREE",
    subscriptionStatus: "FREE",
    subscriptionExpiresAt: null,
    maxInstallations: 3,
  });
  assert.equal(signed.claims.status, "FREE");
  assert.equal(signed.claims.subscriptionExpiresAt, null);
  assert.equal(signed.claims.exp, 253402300799);
  assert.equal(signed.claims.offlineUntil, 253402300799);
});
