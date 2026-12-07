export type TranzakMethod = "moncash" | "natcash" | "card";
export type TranzakCreatePaymentInput = {
  amount: number;
  currency: "USD";
  paymentMethod: TranzakMethod;
  customerName: string;
  customerEmail?: string;
  reference: string;
  description: string;
};
export type TranzakPayment = {
  transaction_id: string;
  amount: string;
  currency: "USD" | "HTG";
  status: string;
  payment_url?: string;
  client_secret?: string;
  publishable_key?: string;
  payment_intent_id?: string;
  reference?: string;
  payment_method?: string;
  conversion?: {
    original_amount?: number;
    original_currency?: string;
    exchange_rate?: number;
    charged_amount?: number;
    charged_currency?: string;
  } | null;
  metadata?: Record<string, unknown> | null;
};

const API_BASE = "https://api.tranzak.co/api/gateway/v1";

export class TranzakApiError extends Error {
  readonly status: number;
  readonly providerCode: string;

  constructor(status: number, providerCode: string) {
    super(status === 404 ? "PAYMENT_PROVIDER_NOT_FOUND" : "TRANZAK_" + providerCode.toUpperCase());
    this.name = "TranzakApiError";
    this.status = status;
    this.providerCode = providerCode;
  }
}

/** A network failure or provider 5xx may occur after a payment was accepted. */
export function isTranzakCreationUncertain(error: unknown): boolean {
  if (!(error instanceof TranzakApiError)) return true;
  return error.status >= 500 && error.providerCode !== "provider_unavailable";
}


function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

async function request<T>(apiKey: string, path: string, init: RequestInit = {}): Promise<T> {
  const response = await fetch(API_BASE + path, {
    ...init,
    headers: {
      "X-Api-Key": apiKey,
      Accept: "application/json",
      ...(init.body ? { "Content-Type": "application/json" } : {}),
      ...init.headers,
    },
  });
  const payload: unknown = await response.json().catch(() => null);
  if (!response.ok) {
    const providerCode = isRecord(payload) && typeof payload.error === "string"
      ? payload.error : response.status === 404 ? "transaction_not_found" : "provider_error";
    throw new TranzakApiError(response.status, providerCode);
  }
  return payload as T;
}

export async function createTranzakPayment(
  apiKey: string,
  input: TranzakCreatePaymentInput,
): Promise<TranzakPayment> {
  const payload = await request<unknown>(apiKey, "/payments", {
    method: "POST",
    body: JSON.stringify({
      amount: input.amount,
      currency: input.currency,
      payment_method: input.paymentMethod,
      customer_name: input.customerName,
      ...(input.customerEmail ? { customer_email: input.customerEmail } : {}),
      reference: input.reference,
      description: input.description,
      metadata: { platform: "omnikes-license", reference: input.reference },
    }),
  });
  if (!isRecord(payload) || payload.success !== true ||
      typeof payload.transaction_id !== "string" ||
      typeof payload.amount !== "string" ||
      (payload.currency !== "USD" && payload.currency !== "HTG") ||
      typeof payload.status !== "string") {
    throw new Error("PAYMENT_PROVIDER_INVALID_RESPONSE");
  }
  return payload as TranzakPayment;
}

function parseRetrievedPayment(payload: unknown): TranzakPayment {
  if (!isRecord(payload) || payload.success !== true || !isRecord(payload.data)) {
    throw new Error("PAYMENT_PROVIDER_INVALID_RESPONSE");
  }
  const data = payload.data;
  if (typeof data.transaction_id !== "string" ||
      typeof data.amount !== "string" ||
      (data.currency !== "USD" && data.currency !== "HTG") ||
      typeof data.status !== "string" ||
      typeof data.reference !== "string") {
    throw new Error("PAYMENT_PROVIDER_INVALID_RESPONSE");
  }
  return data as unknown as TranzakPayment;
}

export async function retrieveTranzakPayment(
  apiKey: string,
  transactionId: string,
): Promise<TranzakPayment> {
  const payload = await request<unknown>(apiKey, "/payments/" + encodeURIComponent(transactionId));
  return parseRetrievedPayment(payload);
}

/**
 * Ask Tranzak to refresh a transaction's provider-side status.
 * This is required for sandbox MonCash, which does not emit webhooks.
 * The subsequent GET retrieval remains authoritative for identity and amount.
 */
export async function verifyTranzakPayment(
  apiKey: string,
  transactionId: string,
): Promise<string> {
  const payload = await request<unknown>(
    apiKey,
    "/payments/" + encodeURIComponent(transactionId) + "/verify",
    { method: "POST" },
  );
  if (!isRecord(payload) || payload.success !== true || !isRecord(payload.data) ||
      typeof payload.data.status !== "string" || !payload.data.status.trim()) {
    throw new Error("PAYMENT_PROVIDER_INVALID_RESPONSE");
  }
  return payload.data.status.toLowerCase();
}

/**
 * Recover a POST /payments request whose response was lost.
 * Tranzak explicitly recommends looking up the merchant reference before retrying:
 * its reference field is not an idempotency key and duplicate POSTs can charge twice.
 */
export async function retrieveTranzakPaymentByReference(
  apiKey: string,
  reference: string,
): Promise<TranzakPayment> {
  const payload = await request<unknown>(apiKey, "/payments/reference/" + encodeURIComponent(reference));
  return parseRetrievedPayment(payload);
}

export async function verifyTranzakSignature(
  rawBody: ArrayBuffer,
  signature: string,
  secret: string,
): Promise<boolean> {
  if (!/^[a-f0-9]{64}$/i.test(signature) || !secret) return false;
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const expected = new Uint8Array(await crypto.subtle.sign("HMAC", key, rawBody));
  const actual = Uint8Array.from(
    signature.match(/.{2}/g) ?? [],
    (part) => Number.parseInt(part, 16),
  );
  if (actual.length !== expected.length) return false;
  let mismatch = 0;
  for (let i = 0; i < expected.length; i += 1) mismatch |= expected[i] ^ actual[i];
  return mismatch === 0;
}
