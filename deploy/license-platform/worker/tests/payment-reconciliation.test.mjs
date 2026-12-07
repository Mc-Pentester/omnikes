import test from "node:test";
import assert from "node:assert/strict";
import worker from "../src/index.ts";

test("scheduled reconciliation verifies and settles a completed pending Tranzak payment", async () => {
  const originalFetch = globalThis.fetch;
  const calls = [];
  const reference = "OKS-reconcile-test-0001";
  const transactionId = "17843268616389";
  globalThis.fetch = async (input, init = {}) => {
    const url = String(input);
    if (url.endsWith("/rest/v1/rpc/license_payment_list_reconciliation_candidates")) {
      calls.push("list");
      return new Response(JSON.stringify([{ reference, transaction_id: transactionId }]), { status: 200 });
    }
    if (url.endsWith("/api/gateway/v1/payments/" + transactionId + "/verify")) {
      calls.push("provider-verify");
      assert.equal(init.method, "POST");
      assert.equal(new Headers(init.headers).get("X-Api-Key"), "tk_test_key");
      return new Response(JSON.stringify({ success: true, data: { status: "completed" } }), { status: 200 });
    }
    if (url.endsWith("/api/gateway/v1/payments/" + transactionId)) {
      calls.push("provider-read");
      assert.equal(new Headers(init.headers).get("X-Api-Key"), "tk_test_key");
      return new Response(JSON.stringify({
        success: true,
        data: {
          transaction_id: transactionId,
          reference,
          amount: "149.00",
          currency: "USD",
          status: "completed",
          metadata: { source: "sandbox" },
        },
      }), { status: 200 });
    }
    if (url.endsWith("/rest/v1/rpc/license_payment_recover_provider")) {
      calls.push("settle");
      const body = JSON.parse(String(init.body));
      assert.equal(body.p_reference, reference);
      assert.equal(body.p_transaction_id, transactionId);
      assert.equal(body.p_status, "completed");
      return new Response(JSON.stringify({ status: "SUCCEEDED" }), { status: 200 });
    }
    if (url.endsWith("/rest/v1/rpc/license_expire_due_subscriptions")) {
      calls.push("expire");
      return new Response(JSON.stringify({ expiredCount: 0 }), { status: 200 });
    }
    throw new Error("Unexpected request: " + url);
  };
  try {
    await worker.scheduled({}, {
      SUPABASE_URL: "https://supabase.example.test",
      SUPABASE_SERVICE_ROLE_KEY: "service-role-test",
      TRANZAK_API_KEY: "tk_test_key",
    }, {});
    assert.deepEqual(calls, ["list", "provider-verify", "provider-read", "settle", "expire"]);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("scheduled reconciliation keeps a MonCash payment pending until Tranzak confirms completion", async () => {
  const originalFetch = globalThis.fetch;
  const calls = [];
  const reference = "OKS-moncash-pending-0001";
  const transactionId = "17843268616391";
  globalThis.fetch = async (input, init = {}) => {
    const url = String(input);
    if (url.endsWith("/rest/v1/rpc/license_payment_list_reconciliation_candidates")) {
      calls.push("list");
      return new Response(JSON.stringify([{ reference, transaction_id: transactionId }]), { status: 200 });
    }
    if (url.endsWith("/api/gateway/v1/payments/" + transactionId + "/verify")) {
      calls.push("provider-verify");
      return new Response(JSON.stringify({ success: true, data: { status: "pending" } }), { status: 200 });
    }
    if (url.endsWith("/api/gateway/v1/payments/" + transactionId)) {
      calls.push("provider-read");
      return new Response(JSON.stringify({
        success: true,
        data: {
          transaction_id: transactionId,
          reference,
          amount: "19370.00",
          currency: "HTG",
          status: "processing",
          payment_method: "moncash",
        },
      }), { status: 200 });
    }
    if (url.endsWith("/rest/v1/rpc/license_payment_recover_provider")) {
      calls.push("persist-pending");
      const body = JSON.parse(String(init.body));
      assert.equal(body.p_status, "processing");
      assert.equal(body.p_amount, 19370);
      assert.equal(body.p_currency, "HTG");
      return new Response(JSON.stringify({ status: "PROCESSING" }), { status: 200 });
    }
    if (url.endsWith("/rest/v1/rpc/license_expire_due_subscriptions")) {
      calls.push("expire");
      return new Response(JSON.stringify({ expiredCount: 0 }), { status: 200 });
    }
    throw new Error("Unexpected request: " + url);
  };
  try {
    await worker.scheduled({}, {
      SUPABASE_URL: "https://supabase.example.test",
      SUPABASE_SERVICE_ROLE_KEY: "service-role-test",
      TRANZAK_API_KEY: "tk_test_key",
    }, {});
    assert.deepEqual(calls, ["list", "provider-verify", "provider-read", "persist-pending", "expire"]);
    assert.equal(calls.includes("settle"), false);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("scheduled reconciliation continues to expiry when a provider read fails", async () => {
  const originalFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (input) => {
    const url = String(input);
    if (url.endsWith("/rest/v1/rpc/license_payment_list_reconciliation_candidates")) {
      return new Response(JSON.stringify([{ reference: "OKS-reconcile-test-0002", transaction_id: "bad-tx" }]), { status: 200 });
    }
    if (url.endsWith("/api/gateway/v1/payments/bad-tx/verify")) {
      calls.push("provider-verify");
      return new Response(JSON.stringify({ success: true, data: { status: "pending" } }), { status: 200 });
    }
    if (url.endsWith("/api/gateway/v1/payments/bad-tx")) {
      calls.push("provider-read");
      return new Response(JSON.stringify({ success: false }), { status: 503 });
    }
    if (url.endsWith("/rest/v1/rpc/license_expire_due_subscriptions")) {
      calls.push("expire");
      return new Response(JSON.stringify({ expiredCount: 0 }), { status: 200 });
    }
    throw new Error("Unexpected request: " + url);
  };
  try {
    await worker.scheduled({}, {
      SUPABASE_URL: "https://supabase.example.test",
      SUPABASE_SERVICE_ROLE_KEY: "service-role-test",
      TRANZAK_API_KEY: "tk_test_key",
    }, {});
    assert.deepEqual(calls, ["provider-verify", "provider-read", "expire"]);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("scheduled reconciliation recovers a create-timeout payment by merchant reference", async () => {
  const originalFetch = globalThis.fetch;
  const calls = [];
  const reference = "OKS-reconcile-unknown-0001";
  const transactionId = "17843268616390";
  globalThis.fetch = async (input, init = {}) => {
    const url = String(input);
    if (url.endsWith("/rest/v1/rpc/license_payment_list_reconciliation_candidates")) {
      calls.push("list");
      return new Response(JSON.stringify([{ reference, transaction_id: null }]), { status: 200 });
    }
    if (url.endsWith("/api/gateway/v1/payments/reference/" + reference)) {
      calls.push("provider-reference-read");
      assert.equal(new Headers(init.headers).get("X-Api-Key"), "tk_test_key");
      return new Response(JSON.stringify({
        success: true,
        data: {
          transaction_id: transactionId,
          reference,
          amount: "19370.00",
          currency: "HTG",
          status: "processing",
          payment_url: "https://pay.example.test/recovered",
          metadata: {
            recovered: true,
            tranzak_conversion: {
              original_amount: 149,
              original_currency: "USD",
              exchange_rate: 130,
              charged_amount: 19370,
              charged_currency: "HTG",
            },
          },
        },
      }), { status: 200 });
    }
    if (url.endsWith("/rest/v1/rpc/license_payment_recover_provider")) {
      calls.push("recover");
      const body = JSON.parse(String(init.body));
      assert.equal(body.p_reference, reference);
      assert.equal(body.p_transaction_id, transactionId);
      assert.equal(body.p_status, "processing");
      assert.equal(body.p_checkout_url, "https://pay.example.test/recovered");
      assert.equal(body.p_amount, 19370);
      assert.equal(body.p_currency, "HTG");
      assert.equal(body.p_provider_metadata.conversion.original_amount, 149);
      return new Response(JSON.stringify({ status: "PROCESSING" }), { status: 200 });
    }
    if (url.endsWith("/rest/v1/rpc/license_expire_due_subscriptions")) {
      calls.push("expire");
      return new Response(JSON.stringify({ expiredCount: 0 }), { status: 200 });
    }
    throw new Error("Unexpected request: " + url);
  };
  try {
    await worker.scheduled({}, {
      SUPABASE_URL: "https://supabase.example.test",
      SUPABASE_SERVICE_ROLE_KEY: "service-role-test",
      TRANZAK_API_KEY: "tk_test_key",
    }, {});
    assert.deepEqual(calls, ["list", "provider-reference-read", "recover", "expire"]);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
