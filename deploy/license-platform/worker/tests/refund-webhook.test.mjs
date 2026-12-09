import test from "node:test";
import assert from "node:assert/strict";
import worker from "../src/index.ts";

async function signedWebhook(body, secret) {
  const raw = new TextEncoder().encode(JSON.stringify(body));
  const key = await crypto.subtle.importKey(
    "raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"],
  );
  const signature = new Uint8Array(await crypto.subtle.sign("HMAC", key, raw));
  const hex = [...signature].map((value) => value.toString(16).padStart(2, "0")).join("");
  return new Request("https://license.example.test/v1/payments/tranzak/webhook", {
    method: "POST",
    headers: { "content-type": "application/json", "X-Tranzak-Signature": hex },
    body: raw,
  });
}

test("verified Tranzak refund is recorded for operator review without settling a new subscription", async () => {
  const originalFetch = globalThis.fetch;
  const calls = [];
  const secret = "refund-webhook-test-secret";
  const transactionId = "17843268616391";
  const reference = "OKS-refund-regression-001";
  globalThis.fetch = async (input, init = {}) => {
    const url = String(input);
    if (url.endsWith("/api/gateway/v1/payments/" + transactionId)) {
      calls.push("provider-read");
      return new Response(JSON.stringify({ success: true, data: {
        transaction_id: transactionId, reference, amount: "149.00",
        currency: "USD", status: "refunded", metadata: { source: "sandbox" },
      }}), { status: 200 });
    }
    if (url.endsWith("/rest/v1/rpc/license_payment_record_refund")) {
      calls.push("record-refund");
      const body = JSON.parse(String(init.body));
      assert.equal(body.p_reference, reference);
      assert.equal(body.p_transaction_id, transactionId);
      assert.equal(body.p_amount, 149);
      assert.equal(body.p_currency, "USD");
      assert.equal(body.p_provider_metadata.source, "sandbox");
      assert.equal(body.p_provider_metadata.refund.operatorReviewRequired, true);
      return new Response(JSON.stringify({ status: "REFUNDED", operatorReviewRequired: true }), { status: 200 });
    }
    throw new Error("Unexpected request: " + url);
  };
  try {
    const response = await worker.fetch(await signedWebhook({
      event: "payment.refunded", data: { transaction_id: transactionId },
    }, secret), {
      SUPABASE_URL: "https://supabase.example.test",
      SUPABASE_SERVICE_ROLE_KEY: "service-role-test",
      TRANZAK_API_KEY: "tk_test_key",
      TRANZAK_WEBHOOK_SECRET: secret,
    });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), {
      received: true, result: { status: "REFUNDED", operatorReviewRequired: true },
    });
    assert.deepEqual(calls, ["provider-read", "record-refund"]);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("Tranzak refund webhook rejects provider status mismatch and never records a refund", async () => {
  const originalFetch = globalThis.fetch;
  const calls = [];
  const secret = "refund-webhook-test-secret";
  const transactionId = "17843268616392";
  globalThis.fetch = async (input) => {
    const url = String(input);
    if (url.endsWith("/api/gateway/v1/payments/" + transactionId)) {
      calls.push("provider-read");
      return new Response(JSON.stringify({ success: true, data: {
        transaction_id: transactionId, reference: "OKS-refund-regression-002",
        amount: "149.00", currency: "USD", status: "completed",
      }}), { status: 200 });
    }
    if (url.includes("/rest/v1/rpc/")) calls.push("database-write");
    throw new Error("Unexpected request: " + url);
  };
  try {
    const response = await worker.fetch(await signedWebhook({
      event: "payment.refunded", data: { transaction_id: transactionId },
    }, secret), {
      SUPABASE_URL: "https://supabase.example.test",
      SUPABASE_SERVICE_ROLE_KEY: "service-role-test",
      TRANZAK_API_KEY: "tk_test_key",
      TRANZAK_WEBHOOK_SECRET: secret,
    });
    assert.equal(response.status, 409);
    assert.deepEqual(await response.json(), { error: "PAYMENT_PROVIDER_STATUS_MISMATCH" });
    assert.deepEqual(calls, ["provider-read"]);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
