import test from "node:test";
import assert from "node:assert/strict";
import {
  createTranzakPayment,
  retrieveTranzakPayment,
  verifyTranzakPayment,
  verifyTranzakSignature,
} from "../src/tranzak.ts";

test("Tranzak payment creation keeps the API key server-side and sends the selected method", async () => {
  const originalFetch = globalThis.fetch;
  let capturedUrl = "";
  let capturedInit = {};
  globalThis.fetch = async (input, init) => {
    capturedUrl = String(input);
    capturedInit = init ?? {};
    return new Response(JSON.stringify({
      success: true,
      transaction_id: "1234567890123",
      amount: "3900.00",
      currency: "HTG",
      conversion: {
        original_amount: 30,
        original_currency: "USD",
        exchange_rate: 130,
        charged_amount: 3900,
        charged_currency: "HTG",
      },
      status: "processing",
      payment_url: "https://pay.example.test/session",
    }), { status: 201 });
  };
  try {
    const payment = await createTranzakPayment("tk_test_secret", {
      amount: 30,
      currency: "USD",
      paymentMethod: "moncash",
      customerName: "Test Customer",
      reference: "OKS-test-reference-001",
      description: "OmniKes subscription",
    });
    assert.equal(capturedUrl, "https://api.tranzak.co/api/gateway/v1/payments");
    assert.equal(new Headers(capturedInit.headers).get("X-Api-Key"), "tk_test_secret");
    assert.equal(JSON.parse(String(capturedInit.body)).payment_method, "moncash");
    assert.equal(payment.currency, "HTG");
    assert.equal(payment.amount, "3900.00");
    assert.equal(payment.conversion.original_amount, 30);
    assert.equal(payment.conversion.exchange_rate, 130);
  } finally { globalThis.fetch = originalFetch; }
});

test("Tranzak payment retrieval unwraps the provider data envelope", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(JSON.stringify({
    success: true,
    data: {
      transaction_id: "1234567890123",
      amount: "249.00",
      currency: "USD",
      status: "completed",
      reference: "OKS-test-reference-002",
      payment_method: "card",
    },
  }), { status: 200 });
  try {
    const payment = await retrieveTranzakPayment("tk_test_secret", "1234567890123");
    assert.equal(payment.status, "completed");
    assert.equal(payment.reference, "OKS-test-reference-002");
  } finally { globalThis.fetch = originalFetch; }
});

test("Tranzak verification refreshes provider status using the documented POST endpoint", async () => {
  const originalFetch = globalThis.fetch;
  let requestedUrl = "";
  let requestedMethod = "";
  globalThis.fetch = async (input, init = {}) => {
    requestedUrl = String(input);
    requestedMethod = init.method ?? "GET";
    assert.equal(new Headers(init.headers).get("X-Api-Key"), "tk_test_secret");
    return new Response(JSON.stringify({ success: true, data: { status: "completed" } }), { status: 200 });
  };
  try {
    const status = await verifyTranzakPayment("tk_test_secret", "1234567890123");
    assert.equal(requestedUrl, "https://api.tranzak.co/api/gateway/v1/payments/1234567890123/verify");
    assert.equal(requestedMethod, "POST");
    assert.equal(status, "completed");
  } finally { globalThis.fetch = originalFetch; }
});

test("Tranzak verification rejects an incomplete provider response", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(JSON.stringify({ success: true, data: {} }), { status: 200 });
  try {
    await assert.rejects(() => verifyTranzakPayment("tk_test_secret", "1234567890123"), /PAYMENT_PROVIDER_INVALID_RESPONSE/);
  } finally { globalThis.fetch = originalFetch; }
});

test("Tranzak webhook signature accepts the exact raw body and rejects tampering", async () => {
  const secret = "whsec_test_secret";
  const raw = new TextEncoder().encode('{"event":"payment.success","data":{"transaction_id":"123"}}');
  const key = await crypto.subtle.importKey(
    "raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"],
  );
  const signatureBytes = new Uint8Array(await crypto.subtle.sign("HMAC", key, raw));
  const signature = [...signatureBytes].map((value) => value.toString(16).padStart(2, "0")).join("");
  assert.equal(await verifyTranzakSignature(raw.buffer, signature, secret), true);
  const changed = new TextEncoder().encode('{"event":"payment.failed","data":{"transaction_id":"123"}}');
  assert.equal(await verifyTranzakSignature(changed.buffer, signature, secret), false);
  assert.equal(await verifyTranzakSignature(raw.buffer, "invalid", secret), false);
});

test("Tranzak payment can be recovered by the original merchant reference", async () => {
  const originalFetch = globalThis.fetch;
  let requestedUrl = "";
  globalThis.fetch = async (input) => {
    requestedUrl = String(input);
    return new Response(JSON.stringify({
      success: true,
      data: {
        transaction_id: "17843268616389",
        amount: "149.00",
        currency: "USD",
        status: "processing",
        reference: "OKS-timeout-recovery-001",
        payment_method: "moncash",
        payment_url: "https://pay.example.test/session",
      },
    }), { status: 200 });
  };
  try {
    const { retrieveTranzakPaymentByReference } = await import("../src/tranzak.ts");
    const payment = await retrieveTranzakPaymentByReference("tk_test_secret", "OKS-timeout-recovery-001");
    assert.equal(requestedUrl, "https://api.tranzak.co/api/gateway/v1/payments/reference/OKS-timeout-recovery-001");
    assert.equal(payment.transaction_id, "17843268616389");
    assert.equal(payment.reference, "OKS-timeout-recovery-001");
    assert.equal(payment.payment_url, "https://pay.example.test/session");
  } finally { globalThis.fetch = originalFetch; }
});

test("Tranzak reference lookup reports a safe not-found result", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(JSON.stringify({
    success: false, error: "transaction_not_found", message: "Not found",
  }), { status: 404 });
  try {
    const { retrieveTranzakPaymentByReference } = await import("../src/tranzak.ts");
    await assert.rejects(
      () => retrieveTranzakPaymentByReference("tk_test_secret", "OKS-timeout-recovery-002"),
      /PAYMENT_PROVIDER_NOT_FOUND/,
    );
  } finally { globalThis.fetch = originalFetch; }
});
