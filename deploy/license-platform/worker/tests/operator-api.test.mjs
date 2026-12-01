import test from "node:test";
import assert from "node:assert/strict";
import worker from "../src/index.ts";

const env = {
  SUPABASE_URL: "https://supabase.example.test",
  SUPABASE_SERVICE_ROLE_KEY: "test-service-role-key",
  PLATFORM_OPERATOR_EMAILS: "operator@example.test,second@example.test",
  LICENSE_ED25519_PRIVATE_KEY_PKCS8: "not-used-by-operator-tests",
  ALLOWED_ORIGIN: "*",
};

test("operator API rejects requests without a Cloudflare Access identity", async () => {
  const originalFetch = globalThis.fetch;
  let called = false;
  globalThis.fetch = async () => {
    called = true;
    return new Response("{}", { status: 200 });
  };
  try {
    const response = await worker.fetch(
      new Request("https://licenses.example.test/operator/dashboard"),
      env,
    );
    assert.equal(response.status, 401);
    assert.deepEqual(await response.json(), { error: "OPERATOR_ACCESS_DENIED" });
    assert.equal(called, false);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("operator API rejects an authenticated identity outside the allowlist", async () => {
  const response = await worker.fetch(
    new Request("https://licenses.example.test/operator/dashboard", {
      headers: { "cf-access-authenticated-user-email": "intruder@example.test" },
    }),
    env,
  );
  assert.equal(response.status, 401);
});

test("operator dashboard uses the allowlisted Access identity for audit context", async () => {
  const originalFetch = globalThis.fetch;
  let requestBody = "";
  let requestUrl = "";
  globalThis.fetch = async (input, init) => {
    requestUrl = String(input);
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
        headers: { "cf-access-authenticated-user-email": "Operator@Example.Test" },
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

test("organization creation validates its payload before calling Supabase", async () => {
  const originalFetch = globalThis.fetch;
  let called = false;
  globalThis.fetch = async () => {
    called = true;
    return new Response("{}", { status: 200 });
  };
  try {
    const response = await worker.fetch(
      new Request("https://licenses.example.test/operator/organizations", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "cf-access-authenticated-user-email": "operator@example.test",
        },
        body: JSON.stringify({ organizationKey: "", displayName: "" }),
      }),
      env,
    );
    assert.equal(response.status, 400);
    assert.deepEqual(await response.json(), { error: "INVALID_ORGANIZATION_REQUEST" });
    assert.equal(called, false);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
