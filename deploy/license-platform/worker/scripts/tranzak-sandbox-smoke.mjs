import { randomUUID } from "node:crypto";

const API_BASE = "https://api.tranzak.co/api/gateway/v1";
const apiKey = process.env.TRANZAK_TEST_API_KEY;

if (!apiKey || !apiKey.startsWith("tk_test_")) {
  throw new Error("SANDBOX_GUARD_BLOCKED: TRANZAK_TEST_API_KEY must start with tk_test_. No request was sent.");
}

async function request(path, init = {}) {
  const response = await fetch(API_BASE + path, {
    ...init,
    headers: {
      "X-Api-Key": apiKey,
      Accept: "application/json",
      ...(init.body ? { "Content-Type": "application/json" } : {}),
      ...init.headers,
    },
  });
  const payload = await response.json().catch(() => null);
  if (!response.ok) {
    const code = payload && typeof payload.error === "string" ? payload.error : `HTTP_${response.status}`;
    throw new Error(`TRANZAK_REQUEST_FAILED: ${code}`);
  }
  return payload;
}

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

const methods = ["moncash", "natcash", "card"];
const results = [];

for (const paymentMethod of methods) {
  const reference = `OKS-SANDBOX-${paymentMethod.toUpperCase()}-${randomUUID()}`;
  const created = await request("/payments", {
    method: "POST",
    body: JSON.stringify({
      amount: 1,
      currency: "USD",
      payment_method: paymentMethod,
      customer_name: "OmniKes Sandbox QA",
      reference,
      description: `OmniKes sandbox validation - ${paymentMethod}`,
      metadata: { platform: "omnikes-license-sandbox", automated_test: true },
    }),
  });

  assert(created?.success === true, `${paymentMethod}: provider did not confirm creation`);
  assert(typeof created.transaction_id === "string" && created.transaction_id.length > 0,
    `${paymentMethod}: missing transaction_id`);
  assert(typeof created.amount === "string" && ["USD", "HTG"].includes(created.currency),
    `${paymentMethod}: invalid amount/currency response`);
  assert(typeof created.status === "string", `${paymentMethod}: missing initial status`);

  const result = {
    method: paymentMethod,
    transactionId: created.transaction_id,
    reference,
    amount: created.amount,
    currency: created.currency,
    initialStatus: created.status,
  };

  if (paymentMethod === "card") {
    assert(typeof created.client_secret === "string" && created.client_secret.length > 0,
      "card: missing client_secret");
    assert(typeof created.publishable_key === "string" && created.publishable_key.length > 0,
      "card: missing publishable_key");
    assert(typeof created.payment_intent_id === "string" && created.payment_intent_id.length > 0,
      "card: missing payment_intent_id");
    result.nextStep = "Complete the hosted card test in the checkout UI using Tranzak's documented test card; this script intentionally does not expose client_secret.";
  } else {
    assert(typeof created.payment_url === "string" && created.payment_url.startsWith("https://"),
      `${paymentMethod}: missing HTTPS payment_url`);

    const verified = await request(`/payments/${encodeURIComponent(created.transaction_id)}/verify`, {
      method: "POST",
    });
    assert(verified?.success === true && typeof verified?.data?.status === "string",
      `${paymentMethod}: invalid verify response`);

    const retrieved = await request(`/payments/${encodeURIComponent(created.transaction_id)}`);
    const payment = retrieved?.data;
    assert(retrieved?.success === true && payment && payment.transaction_id === created.transaction_id,
      `${paymentMethod}: retrieval identity mismatch`);
    assert(payment.reference === reference, `${paymentMethod}: merchant reference mismatch`);
    assert(payment.amount === created.amount && payment.currency === created.currency,
      `${paymentMethod}: charged amount/currency mismatch`);
    assert(payment.status === "completed",
      `${paymentMethod}: sandbox verification did not reach completed (status=${String(payment.status)})`);
    result.verifiedStatus = verified.data.status;
    result.finalStatus = payment.status;
  }

  results.push(result);
  console.log(`PASS ${paymentMethod}: transaction=${result.transactionId}, amount=${result.amount} ${result.currency}, status=${result.finalStatus ?? result.initialStatus}`);
}

console.log("\nSandbox transaction creation/verification summary:");
for (const result of results) {
  console.log(JSON.stringify(result));
}
console.log("\nCard is creation-validated only; completing the card payment requires the checkout UI and Tranzak's sandbox card flow.");
