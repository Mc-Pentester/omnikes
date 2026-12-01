import test from "node:test";
import assert from "node:assert/strict";
import { webcrypto } from "node:crypto";
import worker from "../src/index.ts";

const teamDomain = "https://omnikes-test.cloudflareaccess.com";
const accessAudience = "test-omnikes-operator-audience";
const accessKeyPair = await webcrypto.subtle.generateKey(
  {
    name: "RSASSA-PKCS1-v1_5",
    modulusLength: 2048,
    publicExponent: new Uint8Array([1, 0, 1]),
    hash: "SHA-256",
  },
  true,
  ["sign", "verify"],
);
const outsiderKeyPair = await webcrypto.subtle.generateKey(
  {
    name: "RSASSA-PKCS1-v1_5",
    modulusLength: 2048,
    publicExponent: new Uint8Array([1, 0, 1]),
    hash: "SHA-256",
  },
  true,
  ["sign", "verify"],
);
const exportedJwk = await webcrypto.subtle.exportKey("jwk", accessKeyPair.publicKey);
const accessJwk = { ...exportedJwk, kid: "omnikes-access-test-key", alg: "RS256", use: "sig" };

const allowRateLimit = { limit: async () => ({ success: true }) };
const env = {
  ACTIVATION_IP_RATE_LIMITER: allowRateLimit,
  ACTIVATION_CODE_RATE_LIMITER: allowRateLimit,
  HEARTBEAT_IP_RATE_LIMITER: allowRateLimit,
  HEARTBEAT_INSTALLATION_RATE_LIMITER: allowRateLimit,
  SUPABASE_URL: "https://supabase.example.test",
  SUPABASE_SERVICE_ROLE_KEY: "test-service-role-key",
  PLATFORM_OPERATOR_EMAILS: "operator@example.test,second@example.test",
  CF_ACCESS_TEAM_DOMAIN: teamDomain,
  CF_ACCESS_AUD: accessAudience,
  LICENSE_ED25519_PRIVATE_KEY_PKCS8: "not-used-by-operator-tests",
  ALLOWED_ORIGIN: "*",
};

const b64url = (value) => Buffer.from(value).toString("base64url");

async function createAccessToken({
  email = "operator@example.test",
  audience = accessAudience,
  issuer = teamDomain,
  exp = Math.floor(Date.now() / 1000) + 600,
  iat = Math.floor(Date.now() / 1000),
  nbf = Math.floor(Date.now() / 1000) - 5,
  keyPair = accessKeyPair,
} = {}) {
  const header = b64url(JSON.stringify({
    alg: "RS256",
    typ: "JWT",
    kid: "omnikes-access-test-key",
  }));
  const payload = b64url(JSON.stringify({
    iss: issuer,
    aud: audience,
    sub: "cloudflare-access-subject-123",
    email,
    iat,
    nbf,
    exp,
  }));
  const input = header + "." + payload;
  const signature = await webcrypto.subtle.sign(
    { name: "RSASSA-PKCS1-v1_5" },
    keyPair.privateKey,
    new TextEncoder().encode(input),
  );
  return input + "." + Buffer.from(signature).toString("base64url");
}

function accessHeaders(token, extra = {}) {
  return {
    "cf-access-jwt-assertion": token,
    ...extra,
  };
}

function certsResponse() {
  return new Response(JSON.stringify({ keys: [accessJwk] }), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

test("activation endpoint stops before Supabase when the IP limiter denies a request", async () => {
  const originalFetch = globalThis.fetch;
  let supabaseCalled = false;
  let limiterKey = "";
  const limitedEnv = {
    ...env,
    ACTIVATION_IP_RATE_LIMITER: {
      limit: async ({ key }) => {
        limiterKey = key;
        return { success: false };
      },
    },
  };
  globalThis.fetch = async () => {
    supabaseCalled = true;
    return new Response("{}", { status: 200 });
  };
  try {
    const response = await worker.fetch(
      new Request("https://licenses.example.test/v1/activations", {
        method: "POST",
        headers: { "content-type": "application/json", "cf-connecting-ip": "203.0.113.7" },
        body: JSON.stringify({
          activationCode: "ABCD-EFGH-IJKL-MNOP-QRST",
          installationId: "install-identity-00000001",
          fingerprint: "fingerprint-value-long-enough",
          installationSecret: "A".repeat(43),
          appVersion: "1.0.0",
        }),
      }),
      limitedEnv,
    );
    assert.equal(response.status, 429);
    assert.deepEqual(await response.json(), { error: "RATE_LIMIT_EXCEEDED" });
    assert.match(limiterKey, /^[a-f0-9]{64}$/);
    assert.equal(supabaseCalled, false);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("heartbeat endpoint fails closed when its rate limiter is unavailable", async () => {
  const originalFetch = globalThis.fetch;
  let supabaseCalled = false;
  const limitedEnv = { ...env, HEARTBEAT_INSTALLATION_RATE_LIMITER: undefined };
  globalThis.fetch = async () => {
    supabaseCalled = true;
    return new Response("{}", { status: 200 });
  };
  try {
    const response = await worker.fetch(
      new Request("https://licenses.example.test/v1/installations/install-identity-00000001/heartbeat", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "cf-connecting-ip": "203.0.113.7",
        },
        body: JSON.stringify({ installationSecret: "A".repeat(43) }),
      }),
      limitedEnv,
    );
    assert.equal(response.status, 503);
    assert.deepEqual(await response.json(), { error: "RATE_LIMITER_UNAVAILABLE" });
    assert.equal(supabaseCalled, false);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("operator API rejects a spoofed email header without a signed Access JWT", async () => {
  const originalFetch = globalThis.fetch;
  let called = false;
  globalThis.fetch = async () => {
    called = true;
    return new Response("{}", { status: 200 });
  };
  try {
    const response = await worker.fetch(
      new Request("https://licenses.example.test/operator/dashboard", {
        headers: { "cf-access-authenticated-user-email": "operator@example.test" },
      }),
      env,
    );
    assert.equal(response.status, 401);
    assert.deepEqual(await response.json(), { error: "OPERATOR_ACCESS_DENIED" });
    assert.equal(called, false);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("operator API rejects a correctly signed Access identity outside the allowlist", async () => {
  const token = await createAccessToken({ email: "intruder@example.test" });
  const originalFetch = globalThis.fetch;
  let supabaseCalled = false;
  globalThis.fetch = async (input) => {
    if (String(input).endsWith("/cdn-cgi/access/certs")) return certsResponse();
    supabaseCalled = true;
    return new Response("{}", { status: 200 });
  };
  try {
    const response = await worker.fetch(
      new Request("https://licenses.example.test/operator/dashboard", {
        headers: accessHeaders(token, { "cf-access-authenticated-user-email": "operator@example.test" }),
      }),
      env,
    );
    assert.equal(response.status, 401);
    assert.deepEqual(await response.json(), { error: "OPERATOR_ACCESS_DENIED" });
    assert.equal(supabaseCalled, false);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("operator API rejects a signed Access token with the wrong audience", async () => {
  const token = await createAccessToken({ audience: "another-access-application" });
  const originalFetch = globalThis.fetch;
  let supabaseCalled = false;
  globalThis.fetch = async (input) => {
    if (String(input).endsWith("/cdn-cgi/access/certs")) return certsResponse();
    supabaseCalled = true;
    return new Response("{}", { status: 200 });
  };
  try {
    const response = await worker.fetch(
      new Request("https://licenses.example.test/operator/dashboard", {
        headers: accessHeaders(token),
      }),
      env,
    );
    assert.equal(response.status, 401);
    assert.equal(supabaseCalled, false);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("operator API rejects an expired Cloudflare Access JWT", async () => {
  const token = await createAccessToken({ exp: Math.floor(Date.now() / 1000) - 60 });
  const response = await worker.fetch(
    new Request("https://licenses.example.test/operator/dashboard", {
      headers: accessHeaders(token),
    }),
    env,
  );
  assert.equal(response.status, 401);
  assert.deepEqual(await response.json(), { error: "OPERATOR_ACCESS_DENIED" });
});

test("operator API rejects a token with an invalid RSA signature", async () => {
  const token = await createAccessToken({ keyPair: outsiderKeyPair });
  const originalFetch = globalThis.fetch;
  let supabaseCalled = false;
  globalThis.fetch = async (input) => {
    if (String(input).endsWith("/cdn-cgi/access/certs")) return certsResponse();
    supabaseCalled = true;
    return new Response("{}", { status: 200 });
  };
  try {
    const response = await worker.fetch(
      new Request("https://licenses.example.test/operator/dashboard", {
        headers: accessHeaders(token),
      }),
      env,
    );
    assert.equal(response.status, 401);
    assert.equal(supabaseCalled, false);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("operator portal is served only after verified Access authentication", async () => {
  const response = await worker.fetch(
    new Request("https://licenses.example.test/operator/"),
    env,
  );
  assert.equal(response.status, 401);
  assert.deepEqual(await response.json(), { error: "OPERATOR_ACCESS_DENIED" });
});

test("operator portal returns a no-store HTML page with a nonce-based CSP", async () => {
  const token = await createAccessToken({ email: "operator@example.test" });
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input) => {
    if (String(input).endsWith("/cdn-cgi/access/certs")) return certsResponse();
    throw new Error("The portal page must not call Supabase before the operator opens a section.");
  };
  try {
    const response = await worker.fetch(
      new Request("https://licenses.example.test/operator/", { headers: accessHeaders(token) }),
      env,
    );
    assert.equal(response.status, 200);
    assert.match(response.headers.get("content-type") || "", /text\/html/);
    assert.equal(response.headers.get("cache-control"), "no-store");
    assert.equal(response.headers.get("x-frame-options"), "DENY");
    const policy = response.headers.get("content-security-policy") || "";
    const html = await response.text();
    const nonce = policy.match(/script-src 'nonce-([a-f0-9]+)'/)?.[1];
    assert.ok(nonce, "CSP must require a per-response script nonce");
    assert.match(html, new RegExp('<script nonce="' + nonce + '">'));
    assert.match(html, /Portail opérateur/);
    assert.match(html, /operator@example\\.test/);
    assert.doesNotMatch(html, /<script[^>]+src=/i);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("operator dashboard uses the verified Access JWT email for audit context", async () => {
  const token = await createAccessToken({ email: "Operator@Example.Test" });
  const originalFetch = globalThis.fetch;
  let requestBody = "";
  let requestUrl = "";
  globalThis.fetch = async (input, init) => {
    const url = String(input);
    if (url.endsWith("/cdn-cgi/access/certs")) return certsResponse();
    requestUrl = url;
    requestBody = String(init?.body ?? "");
    return new Response(JSON.stringify({
      organizations: 2,
      activeSubscriptions: 3,
      expiringSubscriptions: 1,
      activeInstallations: 4,
      revokedInstallations: 1,
      recentEvents: 5,
    }), { status: 200, headers: { "content-type": "application/json" } });
  };
  try {
    const response = await worker.fetch(
      new Request("https://licenses.example.test/operator/dashboard", {
        headers: accessHeaders(token, { "cf-access-authenticated-user-email": "forged@example.test" }),
      }),
      env,
    );
    assert.equal(response.status, 200);
    assert.match(requestUrl, /rpc\/license_operator_dashboard$/);
    assert.deepEqual(JSON.parse(requestBody), { p_actor_email: "operator@example.test" });
    assert.equal((await response.json()).organizations, 2);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("operator API caps every trial subscription at exactly seven days", async () => {
  const token = await createAccessToken();
  const originalFetch = globalThis.fetch;
  let rpcBody = null;
  globalThis.fetch = async (input, init) => {
    if (String(input).endsWith("/cdn-cgi/access/certs")) return certsResponse();
    rpcBody = JSON.parse(String(init?.body ?? "{}"));
    return new Response(JSON.stringify({ expiresAt: rpcBody.p_expires_at }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  };
  try {
    const startsAt = "2026-12-01T12:00:00.000Z";
    const response = await worker.fetch(
      new Request("https://licenses.example.test/operator/organizations/11111111-1111-4111-8111-111111111111/subscriptions", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...accessHeaders(token),
        },
        body: JSON.stringify({
          planCode: "OMNIKES_249",
          status: "TRIAL",
          billingInterval: null,
          startsAt,
          expiresAt: "2027-01-01T12:00:00.000Z",
          maxInstallations: 3,
        }),
      }),
      env,
    );
    assert.equal(response.status, 201);
    assert.equal(rpcBody.p_expires_at, "2026-12-08T12:00:00.000Z");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("operator API rejects an active subscription without a billing interval", async () => {
  const token = await createAccessToken();
  const originalFetch = globalThis.fetch;
  let supabaseCalled = false;
  globalThis.fetch = async (input) => {
    if (String(input).endsWith("/cdn-cgi/access/certs")) return certsResponse();
    supabaseCalled = true;
    return new Response("{}", { status: 200 });
  };
  try {
    const response = await worker.fetch(
      new Request("https://licenses.example.test/operator/organizations/11111111-1111-4111-8111-111111111111/subscriptions", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...accessHeaders(token),
        },
        body: JSON.stringify({
          planCode: "OMNIKES_249",
          status: "ACTIVE",
          billingInterval: null,
          startsAt: "2026-12-01T12:00:00.000Z",
          expiresAt: "2027-12-01T12:00:00.000Z",
          maxInstallations: 3,
        }),
      }),
      env,
    );
    assert.equal(response.status, 400);
    assert.equal(supabaseCalled, false);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("organization creation validates its payload before calling Supabase", async () => {
  const token = await createAccessToken();
  const originalFetch = globalThis.fetch;
  let supabaseCalled = false;
  globalThis.fetch = async (input) => {
    if (String(input).endsWith("/cdn-cgi/access/certs")) return certsResponse();
    supabaseCalled = true;
    return new Response("{}", { status: 200 });
  };
  try {
    const response = await worker.fetch(
      new Request("https://licenses.example.test/operator/organizations", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...accessHeaders(token),
        },
        body: JSON.stringify({ organizationKey: "", displayName: "" }),
      }),
      env,
    );
    assert.equal(response.status, 400);
    assert.deepEqual(await response.json(), { error: "INVALID_ORGANIZATION_REQUEST" });
    assert.equal(supabaseCalled, false);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
