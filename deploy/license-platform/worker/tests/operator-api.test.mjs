import test from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import worker, { derivePaymentActivationCode, parseLicenseRecord, signLicense } from "../src/index.ts";

const allowRateLimit = { limit: async () => ({ success: true }) };
const env = {
  ACTIVATION_IP_RATE_LIMITER: allowRateLimit,
  ACTIVATION_CODE_RATE_LIMITER: allowRateLimit,
  HEARTBEAT_IP_RATE_LIMITER: allowRateLimit,
  HEARTBEAT_INSTALLATION_RATE_LIMITER: allowRateLimit,
  OPERATOR_AUTH_IP_RATE_LIMITER: allowRateLimit,
  SUPABASE_URL: "https://supabase.example.test",
  SUPABASE_SERVICE_ROLE_KEY: "test-service-role-key",
  SUPABASE_PUBLISHABLE_KEY: "test-publishable-key",
  PLATFORM_OPERATOR_EMAILS: "operator@example.test,second@example.test",
  LICENSE_ED25519_PRIVATE_KEY_PKCS8: "not-used-by-operator-tests",
  ALLOWED_ORIGIN: "*",
};

const b64url = (value) => Buffer.from(value).toString("base64url");
function token({ aal = "aal2", exp = Math.floor(Date.now() / 1000) + 600 } = {}) {
  return b64url(JSON.stringify({ alg: "none", typ: "JWT" })) + "." +
    b64url(JSON.stringify({ sub: "operator-user-id", email: "operator@example.test", aal, exp })) + ".signature";
}
function authHeaders(accessToken, extra = {}) {
  return { authorization: "Bearer " + accessToken, ...extra };
}
function userResponse(email = "operator@example.test") {
  return new Response(JSON.stringify({
    id: "operator-user-id",
    email,
    email_confirmed_at: "2026-12-01T00:00:00.000Z",
    is_anonymous: false,
  }), { status: 200, headers: { "content-type": "application/json" } });
}
function mockAuthAndRpc(rpcResponse = {}) {
  return async (input, init = {}) => {
    const url = String(input);
    if (url.endsWith("/auth/v1/user")) return userResponse();
    if (url.includes("/rest/v1/rpc/")) return new Response(JSON.stringify(rpcResponse), {
      status: 200, headers: { "content-type": "application/json" },
    });
    throw new Error("Unexpected upstream request: " + url);
  };
}

test("operator API rejects missing bearer token and spoofed email headers", async () => {
  const originalFetch = globalThis.fetch;
  let called = false;
  globalThis.fetch = async () => { called = true; return userResponse(); };
  try {
    const response = await worker.fetch(new Request("https://licenses.example.test/operator/dashboard", {
      headers: { "cf-access-authenticated-user-email": "operator@example.test" },
    }), env);
    assert.equal(response.status, 401);
    assert.deepEqual(await response.json(), { error: "OPERATOR_ACCESS_DENIED" });
    assert.equal(called, false);
  } finally { globalThis.fetch = originalFetch; }
});

test("operator API rejects a valid Supabase session whose user is outside the allowlist", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input) => String(input).endsWith("/auth/v1/user")
    ? userResponse("intruder@example.test") : new Response("{}", { status: 200 });
  try {
    const response = await worker.fetch(new Request("https://licenses.example.test/operator/dashboard", {
      headers: authHeaders(token()),
    }), env);
    assert.equal(response.status, 401);
    assert.deepEqual(await response.json(), { error: "OPERATOR_ACCESS_DENIED" });
  } finally { globalThis.fetch = originalFetch; }
});

test("operator API rejects AAL1 sessions even when the email is allowlisted", async () => {
  const originalFetch = globalThis.fetch;
  let rpcCalled = false;
  globalThis.fetch = async (input, init = {}) => {
    if (String(input).endsWith("/auth/v1/user")) return userResponse();
    rpcCalled = true;
    return new Response("{}", { status: 200 });
  };
  try {
    const response = await worker.fetch(new Request("https://licenses.example.test/operator/dashboard", {
      headers: authHeaders(token({ aal: "aal1" })),
    }), env);
    assert.equal(response.status, 401);
    assert.equal(rpcCalled, false);
  } finally { globalThis.fetch = originalFetch; }
});

test("operator dashboard uses the verified Supabase email as audit context", async () => {
  const originalFetch = globalThis.fetch;
  let requestBody = "";
  globalThis.fetch = async (input, init) => {
    const url = String(input);
    if (url.endsWith("/auth/v1/user")) return userResponse();
    if (url.endsWith("/rest/v1/rpc/license_operator_dashboard")) {
      requestBody = String(init?.body ?? "");
      return new Response(JSON.stringify({ organizations: 2 }), { status: 200 });
    }
    throw new Error("Unexpected upstream request: " + url);
  };
  try {
    const response = await worker.fetch(new Request("https://licenses.example.test/operator/dashboard", {
      headers: authHeaders(token(), { "cf-access-authenticated-user-email": "forged@example.test" }),
    }), env);
    assert.equal(response.status, 200);
    assert.deepEqual(JSON.parse(requestBody), { p_actor_email: "operator@example.test" });
    assert.deepEqual(await response.json(), { organizations: 2 });
  } finally { globalThis.fetch = originalFetch; }
});

test("password login is rate limited before contacting Supabase", async () => {
  const originalFetch = globalThis.fetch;
  let called = false;
  const limitedEnv = { ...env, OPERATOR_AUTH_IP_RATE_LIMITER: { limit: async () => ({ success: false }) } };
  globalThis.fetch = async () => { called = true; return new Response("{}", { status: 200 }); };
  try {
    const response = await worker.fetch(new Request("https://licenses.example.test/operator/auth/login", {
      method: "POST",
      headers: { "content-type": "application/json", "cf-connecting-ip": "203.0.113.7" },
      body: JSON.stringify({ email: "operator@example.test", password: "test-password" }),
    }), limitedEnv);
    assert.equal(response.status, 429);
    assert.deepEqual(await response.json(), { error: "RATE_LIMIT_EXCEEDED" });
    assert.equal(called, false);
  } finally { globalThis.fetch = originalFetch; }
});

test("password login returns a temporary AAL1 session and verified TOTP factors", async () => {
  const originalFetch = globalThis.fetch;
  const accessToken = token({ aal: "aal1" });
  const refreshToken = "refresh-token-for-test";
  globalThis.fetch = async (input, init = {}) => {
    const url = String(input);
    if (url.includes("/auth/v1/token?grant_type=password")) {
      return new Response(JSON.stringify({
        access_token: accessToken, refresh_token: refreshToken, token_type: "bearer", expires_in: 3600,
      }), { status: 200 });
    }
    if (url.endsWith("/auth/v1/user")) return userResponse();
    if (url.endsWith("/auth/v1/admin/users/operator-user-id/factors")) {
      assert.equal(init?.method, "GET");
      assert.equal(new Headers(init?.headers).get("authorization"), "Bearer test-service-role-key");
      assert.equal(new Headers(init?.headers).get("apikey"), "test-service-role-key");
      return new Response(JSON.stringify([
        { id: "11111111-1111-4111-8111-111111111111", factor_type: "totp", status: "verified" },
        { id: "33333333-3333-4333-8333-333333333333", factor_type: "totp", status: "unverified" },
        { id: "44444444-4444-4444-8444-444444444444", factor_type: "webauthn", status: "verified" },
      ]), { status: 200 });
    }
    throw new Error("Unexpected upstream request: " + url);
  };
  try {
    const response = await worker.fetch(new Request("https://licenses.example.test/operator/auth/login", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ email: "operator@example.test", password: "strong-test-password" }),
    }), env);
    const result = await response.json();
    assert.equal(response.status, 200);
    assert.equal(result.aal, "aal1");
    assert.equal(result.email, "operator@example.test");
    assert.equal(result.session.accessToken, accessToken);
    assert.deepEqual(result.factors, [{
      id: "11111111-1111-4111-8111-111111111111",
      friendlyName: "Authenticator",
    }]);
  } finally { globalThis.fetch = originalFetch; }
});

test("TOTP challenge uses the authenticated factor and returns a challenge id", async () => {
  const originalFetch = globalThis.fetch;
  const accessToken = token({ aal: "aal1" });
  let challengeUrl = "";
  let challengeBody = "";
  globalThis.fetch = async (input, init = {}) => {
    const url = String(input);
    if (url.endsWith("/auth/v1/user")) return userResponse();
    if (url.endsWith("/auth/v1/factors/11111111-1111-4111-8111-111111111111/challenge")) {
      challengeUrl = url;
      challengeBody = String(init.body ?? "");
      assert.equal(new Headers(init.headers).get("authorization"), "Bearer " + accessToken);
      return new Response(JSON.stringify({ id: "22222222-2222-4222-8222-222222222222" }), { status: 200 });
    }
    throw new Error("Unexpected upstream request: " + url);
  };
  try {
    const response = await worker.fetch(new Request("https://licenses.example.test/operator/auth/mfa/challenge", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ accessToken, factorId: "11111111-1111-4111-8111-111111111111" }),
    }), env);
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { challengeId: "22222222-2222-4222-8222-222222222222" });
    assert.match(challengeUrl, /\/challenge$/);
    assert.equal(challengeBody, "{}");
  } finally { globalThis.fetch = originalFetch; }
});

test("refresh refuses to turn an AAL1 session into an operator session", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input) => {
    if (String(input).includes("/auth/v1/token?grant_type=refresh_token")) {
      return new Response(JSON.stringify({
        access_token: token({ aal: "aal1" }), refresh_token: "rotated-refresh-token",
        token_type: "bearer", expires_in: 3600,
      }), { status: 200 });
    }
    if (String(input).endsWith("/auth/v1/user")) return userResponse();
    throw new Error("Unexpected upstream request: " + String(input));
  };
  try {
    const response = await worker.fetch(new Request("https://licenses.example.test/operator/auth/refresh", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ refreshToken: "previous-refresh-token-long-enough" }),
    }), env);
    assert.equal(response.status, 401);
    assert.deepEqual(await response.json(), { error: "OPERATOR_MFA_REQUIRED_OR_ACCESS_DENIED" });
  } finally { globalThis.fetch = originalFetch; }
});

test("operator login page does not disclose a prefilled operator email", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => { throw new Error("Login page must not contact Supabase."); };
  try {
    const response = await worker.fetch(new Request("https://licenses.example.test/operator/"), env);
    const html = await response.text();
    assert.equal(response.status, 200);
    assert.doesNotMatch(html, /value=["']mscheilafr@gmail\.com["']/i);
    assert.match(html, /id="login-email" type="email"/);
  } finally { globalThis.fetch = originalFetch; }
});

test("operator login page is public but does not expose the administration workspace", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => { throw new Error("Login page must not contact Supabase."); };
  try {
    const response = await worker.fetch(new Request("https://licenses.example.test/operator/"), env);
    const html = await response.text();
    assert.equal(response.status, 200);
    assert.match(html, /Connexion opérateur/);
    assert.match(html, /MFA TOTP/);
    assert.match(html, /operator-workspace/);
    assert.match(html, /class="hidden"/);
    assert.doesNotMatch(html, /Cloudflare Access/);
  } finally { globalThis.fetch = originalFetch; }
});


test("TOTP verification upgrades the session before the portal is granted", async () => {
  const originalFetch = globalThis.fetch;
  const upgradedToken = token({ aal: "aal2" });
  let verifyBody = null;
  globalThis.fetch = async (input, init = {}) => {
    const url = String(input);
    if (url.endsWith("/auth/v1/user")) return userResponse();
    if (url.endsWith("/auth/v1/factors/11111111-1111-4111-8111-111111111111/verify")) {
      verifyBody = JSON.parse(String(init.body ?? "{}"));
      return new Response(JSON.stringify({
        access_token: upgradedToken, refresh_token: "rotated-refresh-token",
        token_type: "bearer", expires_in: 3600,
      }), { status: 200 });
    }
    throw new Error("Unexpected upstream request: " + url);
  };
  try {
    const response = await worker.fetch(new Request("https://licenses.example.test/operator/auth/mfa/verify", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({
        accessToken: token({ aal: "aal1" }),
        factorId: "11111111-1111-4111-8111-111111111111",
        challengeId: "22222222-2222-4222-8222-222222222222",
        code: "123456",
      }),
    }), env);
    const result = await response.json();
    assert.equal(response.status, 200);
    assert.equal(result.aal, "aal2");
    assert.equal(result.session.accessToken, upgradedToken);
    assert.deepEqual(verifyBody, { challenge_id: "22222222-2222-4222-8222-222222222222", code: "123456" });
  } finally { globalThis.fetch = originalFetch; }
});

test("TOTP enrollment is limited to an authenticated allowlisted Supabase user", async () => {
  const originalFetch = globalThis.fetch;
  let enrollmentBody = null;
  globalThis.fetch = async (input, init = {}) => {
    const url = String(input);
    if (url.endsWith("/auth/v1/user")) return userResponse();
    if (url.endsWith("/auth/v1/factors")) {
      enrollmentBody = JSON.parse(String(init.body ?? "{}"));
      return new Response(JSON.stringify({
        id: "11111111-1111-4111-8111-111111111111",
        totp: { qr_code: "data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=", secret: "TEST-SECRET" },
      }), { status: 201 });
    }
    throw new Error("Unexpected upstream request: " + url);
  };
  try {
    const response = await worker.fetch(new Request("https://licenses.example.test/operator/auth/mfa/enroll", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ accessToken: token({ aal: "aal1" }) }),
    }), env);
    const result = await response.json();
    assert.equal(response.status, 201);
    assert.equal(result.factorId, "11111111-1111-4111-8111-111111111111");
    assert.equal(enrollmentBody.factor_type, "totp");
    assert.match(enrollmentBody.friendly_name, /^OmniKes operator [0-9a-f-]{8}$/i);
  } finally { globalThis.fetch = originalFetch; }
});


test("operator portal same-origin requests are allowed alongside the configured public site", async () => {
  const restrictedEnv = { ...env, ALLOWED_ORIGIN: "https://mc-pentester.github.io" };
  const response = await worker.fetch(new Request("https://omnikes-license-api.omnikes.workers.dev/operator/auth/login", {
    method: "OPTIONS",
    headers: {
      origin: "https://omnikes-license-api.omnikes.workers.dev",
      "access-control-request-method": "POST",
      "access-control-request-headers": "content-type",
    },
  }), restrictedEnv);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("access-control-allow-origin"), "https://omnikes-license-api.omnikes.workers.dev");
});

test("operator API still rejects unrelated cross-origin requests", async () => {
  const restrictedEnv = { ...env, ALLOWED_ORIGIN: "https://mc-pentester.github.io" };
  const response = await worker.fetch(new Request("https://omnikes-license-api.omnikes.workers.dev/operator/auth/login", {
    method: "OPTIONS",
    headers: { origin: "https://attacker.example.test" },
  }), restrictedEnv);
  assert.equal(response.status, 403);
  assert.deepEqual(await response.json(), { error: "ORIGIN_NOT_ALLOWED" });
});

test("configured public site origin remains allowed", async () => {
  const restrictedEnv = { ...env, ALLOWED_ORIGIN: "https://mc-pentester.github.io" };
  const response = await worker.fetch(new Request("https://omnikes-license-api.omnikes.workers.dev/v1/activations", {
    method: "OPTIONS",
    headers: { origin: "https://mc-pentester.github.io" },
  }), restrictedEnv);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("access-control-allow-origin"), "https://mc-pentester.github.io");
});


test("Worker origin is not implicitly trusted on public API routes", async () => {
  const restrictedEnv = { ...env, ALLOWED_ORIGIN: "https://mc-pentester.github.io" };
  const response = await worker.fetch(new Request("https://omnikes-license-api.omnikes.workers.dev/health", {
    headers: { origin: "https://omnikes-license-api.omnikes.workers.dev" },
  }), restrictedEnv);
  assert.equal(response.status, 403);
  assert.deepEqual(await response.json(), { error: "ORIGIN_NOT_ALLOWED" });
});


test("password login reports missing Supabase auth configuration before contacting the provider", async () => {
  const originalFetch = globalThis.fetch;
  let called = false;
  globalThis.fetch = async () => { called = true; throw new Error("must not be called"); };
  try {
    const response = await worker.fetch(new Request("https://licenses.example.test/operator/auth/login", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ email: "operator@example.test", password: "test-password" }),
    }), { ...env, SUPABASE_URL: "" });
    assert.equal(response.status, 503);
    assert.deepEqual(await response.json(), { error: "OPERATOR_AUTH_CONFIGURATION_MISSING" });
    assert.equal(called, false);
  } finally { globalThis.fetch = originalFetch; }
});

test("password login reports Supabase transport failures separately from bad credentials", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => { throw new TypeError("simulated upstream network failure"); };
  try {
    const response = await worker.fetch(new Request("https://licenses.example.test/operator/auth/login", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ email: "operator@example.test", password: "test-password" }),
    }), env);
    assert.equal(response.status, 503);
    assert.deepEqual(await response.json(), { error: "OPERATOR_AUTH_PROVIDER_UNAVAILABLE" });
  } finally { globalThis.fetch = originalFetch; }
});


test("public-key endpoint derives only the matching Ed25519 SPKI from the Worker signing key", async () => {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const privatePkcs8 = privateKey.export({ format: "der", type: "pkcs8" }).toString("base64");
  const expectedSpki = publicKey.export({ format: "der", type: "spki" }).toString("base64");
  const response = await worker.fetch(
    new Request("https://licenses.example.test/v1/public-key"),
    { ...env, LICENSE_ED25519_PRIVATE_KEY_PKCS8: privatePkcs8 },
  );
  const result = await response.json();
  assert.equal(response.status, 200);
  assert.equal(result.publicKeySpki, expectedSpki);
  assert.equal(result.algorithm, "Ed25519");
  assert.equal(result.format, "DER-SPKI");
  assert.equal(JSON.stringify(result).includes(privatePkcs8), false);
});


test("TOTP verification reports a safe expired-or-rejected-code error instead of masking every failure", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input) => {
    const url = String(input);
    if (url.endsWith("/auth/v1/user")) return userResponse();
    if (url.endsWith("/auth/v1/factors/11111111-1111-4111-8111-111111111111/verify")) {
      return new Response(JSON.stringify({ code: "mfa_verification_failed", msg: "Sensitive upstream detail" }), { status: 400 });
    }
    throw new Error("Unexpected upstream request: " + url);
  };
  try {
    const response = await worker.fetch(new Request("https://licenses.example.test/operator/auth/mfa/verify", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({
        accessToken: token({ aal: "aal1" }),
        factorId: "11111111-1111-4111-8111-111111111111",
        challengeId: "22222222-2222-4222-8222-222222222222",
        code: "123456",
      }),
    }), env);
    assert.equal(response.status, 401);
    assert.deepEqual(await response.json(), { error: "OPERATOR_MFA_CODE_REJECTED_OR_EXPIRED" });
  } finally { globalThis.fetch = originalFetch; }
});

test("TOTP verification rejects malformed challenge identifiers before contacting Supabase", async () => {
  const originalFetch = globalThis.fetch;
  let verifyCalled = false;
  globalThis.fetch = async (input) => {
    const url = String(input);
    if (url.endsWith("/auth/v1/user")) return userResponse();
    verifyCalled = true;
    throw new Error("MFA verify should not be called for malformed challenge ids");
  };
  try {
    const response = await worker.fetch(new Request("https://licenses.example.test/operator/auth/mfa/verify", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({
        accessToken: token({ aal: "aal1" }),
        factorId: "11111111-1111-4111-8111-111111111111",
        challengeId: "not-a-uuid",
        code: "123456",
      }),
    }), env);
    assert.equal(response.status, 400);
    assert.deepEqual(await response.json(), { error: "OPERATOR_MFA_CHALLENGE_INVALID" });
    assert.equal(verifyCalled, false);
  } finally { globalThis.fetch = originalFetch; }
});


test("license RPC validation preserves a perpetual FREE subscription with a null expiry", () => {
  const record = parseLicenseRecord({
    installationId: "installation-key-123456",
    organizationId: "11111111-1111-4111-8111-111111111111",
    subscriptionId: "22222222-2222-4222-8222-222222222222",
    planCode: "FREE",
    subscriptionStatus: "FREE",
    subscriptionExpiresAt: null,
    maxInstallations: 3,
  });

  assert.equal(record.subscriptionExpiresAt, null);
  assert.equal(record.maxInstallations, 3);
});

test("license RPC validation rejects an omitted expiry claim instead of signing it", () => {
  assert.throws(() => parseLicenseRecord({
    installationId: "installation-key-123456",
    organizationId: "11111111-1111-4111-8111-111111111111",
    subscriptionId: "22222222-2222-4222-8222-222222222222",
    planCode: "FREE",
    subscriptionStatus: "FREE",
    maxInstallations: 3,
  }), /LICENSE_RPC_RESPONSE_INVALID/);
});

test("license RPC validation rejects an invalid installation limit", () => {
  assert.throws(() => parseLicenseRecord({
    installationId: "installation-key-123456",
    organizationId: "11111111-1111-4111-8111-111111111111",
    subscriptionId: "22222222-2222-4222-8222-222222222222",
    planCode: "FREE",
    subscriptionStatus: "FREE",
    subscriptionExpiresAt: null,
    maxInstallations: 0,
  }), /LICENSE_RPC_RESPONSE_INVALID/);
});

test("signed activation license includes the subscription installation limit", async () => {
  const { privateKey } = generateKeyPairSync("ed25519");
  const privateKeyPkcs8 = privateKey.export({ format: "der", type: "pkcs8" }).toString("base64");
  const expiresAt = new Date(Date.now() + 30 * 86400_000).toISOString();
  const { token: signedToken, claims } = await signLicense({
    LICENSE_ED25519_PRIVATE_KEY_PKCS8: privateKeyPkcs8,
  }, {
    installationId: "installation-test-id",
    organizationId: "organization-test-id",
    subscriptionId: "subscription-test-id",
    planCode: "OMNIKES_249",
    subscriptionStatus: "ACTIVE",
    subscriptionExpiresAt: expiresAt,
    maxInstallations: 3,
  });

  assert.equal(typeof signedToken, "string");
  assert.equal(claims.maxInstallations, 3);
  assert.equal(claims.subscriptionExpiresAt, expiresAt);
  const payload = JSON.parse(Buffer.from(signedToken.split(".")[0], "base64url").toString("utf8"));
  assert.equal(payload.maxInstallations, 3);
  assert.equal(payload.subscriptionExpiresAt, expiresAt);
});


test("payment activation codes are deterministic, secret-bound, and accepted by activation format", async () => {
  const reference = "OKS-payment-reference-0123456789abcdef";
  const secret = "test-activation-code-secret-32chars-minimum";
  const first = await derivePaymentActivationCode(secret, reference);
  const retry = await derivePaymentActivationCode(secret, reference);
  const otherSecret = await derivePaymentActivationCode(secret + "-different", reference);

  assert.equal(first, retry);
  assert.notEqual(first, otherSecret);
  assert.match(first, /^[A-Z0-9-]{20,80}$/);
  await assert.rejects(
    () => derivePaymentActivationCode("too-short", reference),
    /PAYMENT_ACTIVATION_CODE_CONFIGURATION_INVALID/,
  );
});
