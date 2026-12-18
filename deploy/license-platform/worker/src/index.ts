import { READ_EXPORT_CAPABILITIES, resolveLicenseCapabilities } from "./entitlements.ts";
import { renderOperatorPortal } from "./operator-portal.ts";
import { authRequest, getAal, readBearer, readSession, verifyOperator } from "./operator-auth.ts";
import { createTranzakPayment, retrieveTranzakPayment, retrieveTranzakPaymentByReference, verifyTranzakPayment, isTranzakCreationUncertain, verifyTranzakSignature } from "./tranzak.ts";

interface RateLimitBinding {
  limit(options: { key: string; delta?: number }): Promise<{ success: boolean }>;
}

export interface Env {
  SUPABASE_URL: string;
  SUPABASE_SERVICE_ROLE_KEY: string;
  SUPABASE_PUBLISHABLE_KEY: string;
  PLATFORM_OPERATOR_EMAILS: string;
  OPERATOR_AUTH_IP_RATE_LIMITER: RateLimitBinding;
  ACTIVATION_IP_RATE_LIMITER: RateLimitBinding;
  ACTIVATION_CODE_RATE_LIMITER: RateLimitBinding;
  HEARTBEAT_IP_RATE_LIMITER: RateLimitBinding;
  HEARTBEAT_INSTALLATION_RATE_LIMITER: RateLimitBinding;
  LICENSE_ED25519_PRIVATE_KEY_PKCS8: string;
  ALLOWED_ORIGIN?: string;
  TRANZAK_API_KEY?: string;
  TRANZAK_WEBHOOK_SECRET?: string;
  ACTIVATION_CODE_HMAC_SECRET?: string;
  CUSTOMER_AUTH_HMAC_SECRET?: string;
  CUSTOMER_AUTH_RATE_LIMITER: RateLimitBinding;
  RESEND_API_KEY?: string;
  CUSTOMER_EMAIL_FROM?: string;
  PUBLIC_CHECKOUT_BASE_URL?: string;
}

type JsonObject = Record<string, unknown>;
type LicenseRecord = {
  blocked?: boolean;
  reason?: string;
  installationId: string;
  organizationId: string;
  subscriptionId: string | null;
  planCode: string | null;
  subscriptionStatus: string;
  subscriptionExpiresAt: string | null;
  maxInstallations: number;
};

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

const json = (data: unknown, status = 200, origin = "*") =>
  new Response(JSON.stringify(data), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      "access-control-allow-origin": origin,
      "access-control-allow-methods": "GET,POST,PATCH,OPTIONS",
      "access-control-allow-headers": "content-type,authorization",
      vary: "Origin",
    },
  });

function isObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function tranzakProviderMetadata(payment: { metadata?: unknown; conversion?: unknown; payment_intent_id?: unknown }): JsonObject {
  const metadata = isObject(payment.metadata) ? payment.metadata : {};
  const conversion = isObject(payment.conversion) ? payment.conversion
    : isObject(metadata.tranzak_conversion) ? metadata.tranzak_conversion
    : isObject(metadata.conversion) ? metadata.conversion : null;
  const paymentIntentId = typeof payment.payment_intent_id === "string"
    ? payment.payment_intent_id
    : typeof metadata.paymentIntentId === "string" ? metadata.paymentIntentId : null;
  return {
    ...metadata,
    ...(paymentIntentId ? { paymentIntentId } : {}),
    ...(conversion ? { conversion } : {}),
  };
}

async function readObject(request: Request): Promise<JsonObject | null> {
  const value: unknown = await request.json().catch(() => null);
  return isObject(value) ? value : null;
}

const b64url = (bytes: Uint8Array) =>
  btoa(String.fromCharCode(...bytes))
    .replace(/=/g, "").replace(/\+/g, "-").replace(/\//g, "_");

const fromB64 = (value: string) => {
  const normalized = value.replace(/-/g, "+").replace(/_/g, "/");
  const raw = atob(normalized + "=".repeat((4 - normalized.length % 4) % 4));
  return Uint8Array.from(raw, (c) => c.charCodeAt(0));
};

let cachedPublicKeySpki: string | null = null;

async function getLicensePublicKeySpki(env: Env): Promise<string> {
  if (cachedPublicKeySpki) return cachedPublicKeySpki;
  const privateKey = await crypto.subtle.importKey(
    "pkcs8",
    fromB64(env.LICENSE_ED25519_PRIVATE_KEY_PKCS8),
    { name: "Ed25519" },
    true,
    ["sign"],
  );
  const privateJwk = await crypto.subtle.exportKey("jwk", privateKey) as JsonWebKey;
  if (privateJwk.kty !== "OKP" || privateJwk.crv !== "Ed25519" ||
      typeof privateJwk.x !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(privateJwk.x)) {
    throw new Error("LICENSE_PUBLIC_KEY_DERIVATION_FAILED");
  }
  const publicKey = await crypto.subtle.importKey(
    "jwk",
    { kty: "OKP", crv: "Ed25519", x: privateJwk.x, ext: true, key_ops: ["verify"] },
    { name: "Ed25519" },
    true,
    ["verify"],
  );
  const spkiBuffer = await crypto.subtle.exportKey("spki", publicKey) as ArrayBuffer;
  const spki = new Uint8Array(spkiBuffer);
  if (spki.length !== 44) throw new Error("LICENSE_PUBLIC_KEY_DERIVATION_FAILED");
  cachedPublicKeySpki = btoa(String.fromCharCode(...spki));
  return cachedPublicKeySpki;
}

export async function derivePaymentActivationCode(secret: string, reference: string): Promise<string> {
  if (secret.length < 32 || reference.length < 16 || reference.length > 80) {
    throw new Error("PAYMENT_ACTIVATION_CODE_CONFIGURATION_INVALID");
  }
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const signature = await crypto.subtle.sign(
    "HMAC",
    key,
    new TextEncoder().encode("omnikes-payment-activation|" + reference),
  );
  return "OKS-" + b64url(new Uint8Array(signature)).replace(/_/g, "-").toUpperCase();
}

async function sha256(value: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function enforceRateLimit(
  binding: RateLimitBinding | undefined,
  key: string,
  origin: string,
): Promise<Response | null> {
  if (!binding || typeof binding.limit !== "function") {
    return json({ error: "RATE_LIMITER_UNAVAILABLE" }, 503, origin);
  }
  try {
    const result = await binding.limit({ key });
    return result.success ? null : json({ error: "RATE_LIMIT_EXCEEDED" }, 429, origin);
  } catch {
    // Public license endpoints fail closed if their configured limiter is down.
    return json({ error: "RATE_LIMITER_UNAVAILABLE" }, 503, origin);
  }
}

function clientIp(request: Request): string {
  const value = request.headers.get("cf-connecting-ip")?.trim() ?? "";
  return value.length > 0 && value.length <= 128 ? value : "unknown";
}

export async function signLicense(env: Env, record: LicenseRecord) {
  const now = Math.floor(Date.now() / 1000);
  const capabilities = resolveLicenseCapabilities({
    planCode: record.planCode,
    subscriptionStatus: record.subscriptionStatus,
    subscriptionExpiresAt: record.subscriptionExpiresAt,
  });
  const readExportOnly = capabilities.length === READ_EXPORT_CAPABILITIES.length &&
    READ_EXPORT_CAPABILITIES.every((capability) => capabilities.includes(capability));
  const nonExpiringLicense = record.subscriptionStatus === "LEGACY" ||
    (record.subscriptionStatus === "FREE" && !record.subscriptionExpiresAt);
  const subscriptionEnd = nonExpiringLicense
    ? now + 30 * 86400
    : record.subscriptionExpiresAt
      ? Math.floor(new Date(record.subscriptionExpiresAt).getTime() / 1000)
      : now + 30 * 86400;
  const expiresAt = readExportOnly
    ? now + 10 * 365 * 86400
    : Math.min(subscriptionEnd, now + 30 * 86400);
  const offlineUntil = readExportOnly ? expiresAt : Math.min(expiresAt, now + 7 * 86400);
  const claims = {
    iss: "https://licenses.omnikes.com",
    aud: "omnikes-desktop",
    jti: crypto.randomUUID(),
    organizationId: record.organizationId,
    installationId: record.installationId,
    subscriptionId: record.subscriptionId,
    plan: record.planCode,
    status: record.subscriptionStatus,
    mode: readExportOnly ? "READ_EXPORT" : capabilities.length === 0 ? "RESTRICTED" : "FULL",
    capabilities,
    offlineCapabilities: [...READ_EXPORT_CAPABILITIES],
    iat: now,
    exp: expiresAt,
    offlineUntil,
    subscriptionExpiresAt: record.subscriptionExpiresAt,
    maxInstallations: record.maxInstallations,
  };
  const payload = b64url(new TextEncoder().encode(JSON.stringify(claims)));
  const key = await crypto.subtle.importKey(
    "pkcs8",
    fromB64(env.LICENSE_ED25519_PRIVATE_KEY_PKCS8),
    { name: "Ed25519" },
    false,
    ["sign"],
  );
  const signature = await crypto.subtle.sign(
    { name: "Ed25519" }, key, new TextEncoder().encode(payload),
  );
  return { token: payload + "." + b64url(new Uint8Array(signature)), claims };
}

async function supabaseRpc<T>(env: Env, fn: string, body: JsonObject): Promise<T> {
  const response = await fetch(
    env.SUPABASE_URL.replace(/\/$/, "") + "/rest/v1/rpc/" + fn,
    {
      method: "POST",
      headers: {
        apikey: env.SUPABASE_SERVICE_ROLE_KEY,
        authorization: "Bearer " + env.SUPABASE_SERVICE_ROLE_KEY,
        "content-type": "application/json",
      },
      body: JSON.stringify(body),
    },
  );
  const payload: unknown = await response.json().catch(() => null);
  if (!response.ok) {
    const message = isObject(payload) && typeof payload.message === "string"
      ? payload.message
      : "DATABASE_REQUEST_FAILED";
    throw new Error(message);
  }
  return payload as T;
}

type PaymentActivationDelivery = {
  code: string | null;
  state: "READY" | "REDEEMED" | "EXPIRED" | "NOT_CONFIGURED" | "NOT_SETTLED";
};

async function ensurePaymentActivationCode(
  env: Env,
  reference: string,
): Promise<PaymentActivationDelivery> {
  if (!env.ACTIVATION_CODE_HMAC_SECRET) return { code: null, state: "NOT_CONFIGURED" };
  const payment = await supabaseRpc<JsonObject>(env, "license_payment_get_checkout", {
    p_reference: reference,
  });
  if (payment.status !== "SUCCEEDED") return { code: null, state: "NOT_SETTLED" };
  const code = await derivePaymentActivationCode(env.ACTIVATION_CODE_HMAC_SECRET, reference);
  const issuance = await supabaseRpc<JsonObject>(env, "license_payment_issue_activation_code", {
    p_reference: reference,
    p_code_hash: await sha256(code),
    p_expires_at: new Date(Date.now() + 30 * 86400 * 1000).toISOString(),
  });
  const state = issuance.state;
  if (state === "REDEEMED" || state === "EXPIRED") return { code: null, state };
  return { code, state: "READY" };
}

async function hmacSha256Hex(secret: string, value: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw", new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" }, false, ["sign"],
  );
  const signature = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(value));
  return [...new Uint8Array(signature)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function sendCustomerVerificationEmail(
  env: Env, email: string, displayName: string, code: string,
): Promise<void> {
  if (!env.RESEND_API_KEY || !env.CUSTOMER_EMAIL_FROM) {
    throw new Error("CUSTOMER_EMAIL_DELIVERY_NOT_CONFIGURED");
  }
  const response = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: {
      authorization: "Bearer " + env.RESEND_API_KEY,
      "content-type": "application/json",
    },
    body: JSON.stringify({
      from: env.CUSTOMER_EMAIL_FROM,
      to: [email],
      subject: "Votre code de vérification OmniKès",
      text: "Bonjour " + displayName + ",\n\nVotre code de vérification OmniKès est : " + code +
        "\nIl expire dans 10 minutes. Si vous n'avez pas demandé cette inscription, ignorez ce message.",
    }),
  });
  if (!response.ok) throw new Error("CUSTOMER_EMAIL_DELIVERY_FAILED");
}

function renderCustomerPortal(nonce: string): string {
  return `<!doctype html>
<html lang="fr"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Compte client OmniKès</title>
<style>
:root{font-family:Inter,system-ui,sans-serif;color:#172033;background:#f4f6fb}*{box-sizing:border-box}
body{margin:0;min-height:100vh;display:grid;place-items:center;padding:24px}
main{width:min(100%,560px);background:white;border:1px solid #e4e8f0;border-radius:20px;padding:30px;box-shadow:0 18px 55px #1b2b4a12}
h1{margin:0 0 8px;font-size:27px}p{color:#5b6578;line-height:1.55}
.step{padding:18px 0;border-top:1px solid #edf0f5}label{display:block;font-size:13px;font-weight:650;margin:12px 0 6px}
input,select,button{width:100%;padding:13px;border:1px solid #d8deea;border-radius:10px;font:inherit}
button{background:#172b55;color:white;border:0;font-weight:700;cursor:pointer;margin-top:16px}
button:disabled{opacity:.55;cursor:wait}.hidden{display:none}#status{padding:12px;border-radius:10px;background:#f1f5fb;color:#23385e;white-space:pre-wrap}
small{color:#69758a}.plans{display:grid;grid-template-columns:1fr 1fr;gap:12px}
</style></head><body><main>
<h1>Bienvenue sur OmniKès</h1><p>Créez votre espace de gestion et commencez avec un essai Professionnel gratuit de 7 jours.</p>
<div class="step" id="signup-step"><h2>1. Créer votre compte</h2>
<form id="signup"><label>Nom de l'établissement</label><input name="organizationName" required minlength="2" maxlength="160" autocomplete="organization">
<label>Adresse e-mail</label><input name="email" type="email" required maxlength="254" autocomplete="email">
<button id="signup-btn">Recevoir mon code</button></form></div>
<div class="step hidden" id="verify-step"><h2>2. Vérifier votre adresse</h2>
<p>Entrez le code à six chiffres envoyé par e-mail.</p><form id="verify"><label>Code de vérification</label><input name="code" inputmode="numeric" pattern="[0-9]{6}" minlength="6" maxlength="6" required>
<button>Vérifier et ouvrir mon compte</button></form></div>
<div class="step hidden" id="plan-step"><h2>3. Choisir un abonnement</h2>
<p>Votre essai Professionnel est activé. Vous pouvez souscrire dès maintenant ou continuer pendant l'essai.</p>
<form id="payment"><label>Abonnement</label><select name="planCode"><option value="OMNIKES_149">Essentiel</option><option value="OMNIKES_249" selected>Professionnel</option><option value="OMNIKES_299">Entreprise</option></select>
<div class="plans"><div><label>Facturation</label><select name="billingInterval"><option value="ANNUAL">Annuelle</option><option value="MONTHLY">Mensuelle</option></select></div>
<div><label>Paiement</label><select name="paymentMethod"><option value="moncash">MonCash</option><option value="natcash">NatCash</option><option value="card">Carte bancaire</option></select></div></div>
<button>Continuer vers le paiement sécurisé</button></form>
<small>Le montant est calculé côté serveur. OmniKès ne reçoit jamais les données de votre carte.</small></div>
<div id="status" role="status" aria-live="polite">Vos données restent protégées. L'activation ne sera accordée qu'après confirmation du paiement par Tranzak.</div>
</main><script nonce="${nonce}">
let email="",sessionToken="";
const statusBox=document.getElementById("status");
const post=async(path,data,token)=>{const r=await fetch(path,{method:"POST",headers:{"content-type":"application/json",...(token?{authorization:"Bearer "+token}:{})},body:JSON.stringify(data)});const d=await r.json().catch(()=>({}));if(!r.ok)throw new Error(d.message||d.error||"Une erreur est survenue.");return d;};
document.getElementById("signup").addEventListener("submit",async e=>{e.preventDefault();const f=new FormData(e.target);email=String(f.get("email")).trim().toLowerCase();const organizationName=String(f.get("organizationName")).trim();const b=document.getElementById("signup-btn");b.disabled=true;try{await post("/customer/signup",{email,organizationName});document.getElementById("signup-step").classList.add("hidden");document.getElementById("verify-step").classList.remove("hidden");statusBox.textContent="Si cette adresse peut être utilisée, un code de vérification vient d'être envoyé."; }catch(err){statusBox.textContent=err.message;}finally{b.disabled=false;}});
document.getElementById("verify").addEventListener("submit",async e=>{e.preventDefault();const code=String(new FormData(e.target).get("code")).trim();try{const d=await post("/customer/verify",{email,code});sessionToken=d.sessionToken;document.getElementById("verify-step").classList.add("hidden");document.getElementById("plan-step").classList.remove("hidden");statusBox.textContent="Adresse vérifiée. Votre essai Professionnel de 7 jours est actif."+(d.activationCode?"\\nVotre code d’activation OmniKès : "+d.activationCode+"\\nSaisissez ce code dans Administration → Licence dans l’application Windows.":"\\nLe code d’essai est déjà utilisé ou indisponible.")+"\\nVous pouvez aussi choisir un abonnement payant ci-dessous."; }catch(err){statusBox.textContent=err.message;}});
document.getElementById("payment").addEventListener("submit",async e=>{e.preventDefault();if(!sessionToken){statusBox.textContent="Votre session a expiré. Recommencez la vérification de votre adresse.";return;}const f=new FormData(e.target);const b=e.target.querySelector("button");b.disabled=true;try{const d=await post("/customer/payments",{planCode:f.get("planCode"),billingInterval:f.get("billingInterval"),paymentMethod:f.get("paymentMethod")},sessionToken);statusBox.textContent="Votre demande de paiement est prête. Redirection vers le paiement sécurisé…";location.assign(d.checkoutUrl);}catch(err){statusBox.textContent=err.message;}finally{b.disabled=false;}});
</script></body></html>`;
}

async function operatorEmail(request: Request, env: Env): Promise<string | null> {
  const user = await verifyOperator(env, readBearer(request), true);
  return user?.email ?? null;
}

function parseUuid(value: string): boolean {
  return UUID_PATTERN.test(value);
}

/**
 * Validate the untrusted JSON returned by the Supabase license RPCs before
 * it is used to build or sign a desktop license. TypeScript generics alone
 * do not validate the HTTP response at runtime.
 */
export function parseLicenseRecord(value: unknown): LicenseRecord {
  if (!isObject(value) ||
      typeof value.installationId !== "string" ||
      !/^[A-Za-z0-9-]{20,80}$/.test(value.installationId) ||
      typeof value.organizationId !== "string" ||
      !parseUuid(value.organizationId) ||
      !(value.subscriptionId === null ||
        (typeof value.subscriptionId === "string" && parseUuid(value.subscriptionId))) ||
      !(value.planCode === null ||
        (typeof value.planCode === "string" && value.planCode.length > 0 && value.planCode.length <= 64)) ||
      typeof value.subscriptionStatus !== "string" ||
      value.subscriptionStatus.length === 0 ||
      value.subscriptionStatus.length > 32 ||
      !Object.prototype.hasOwnProperty.call(value, "subscriptionExpiresAt") ||
      !(value.subscriptionExpiresAt === null ||
        (typeof value.subscriptionExpiresAt === "string" &&
          Number.isFinite(Date.parse(value.subscriptionExpiresAt)))) ||
      typeof value.maxInstallations !== "number" ||
      !Number.isSafeInteger(value.maxInstallations) ||
      value.maxInstallations < 1 ||
      value.maxInstallations > 10000) {
    throw new Error("LICENSE_RPC_RESPONSE_INVALID");
  }

  return value as unknown as LicenseRecord;
}

function knownError(message: string): string | null {
  const codes = [
    "ACTIVATION_CODE_INVALID", "SUBSCRIPTION_NOT_ACTIVE", "INSTALLATION_LIMIT_REACHED",
    "INSTALLATION_NOT_ACTIVE", "INSTALLATION_ID_CONFLICT", "INSTALLATION_SECRET_CONFLICT",
    "ACTIVATION_CODE_ALREADY_REDEEMED", "INSTALLATION_NOT_FOUND", "INSTALLATION_AUTH_FAILED",
    "ORGANIZATION_NOT_FOUND", "SUBSCRIPTION_NOT_FOUND", "INVALID_CODE_REQUEST",
    "INVALID_ACTIVATION_REQUEST", "INVALID_ORGANIZATION_REQUEST", "INVALID_SUBSCRIPTION_REQUEST",
    "INVALID_SUBSCRIPTION_STATUS_REQUEST", "INVALID_SUBSCRIPTION_STATUS_PLAN_PAIR",
    "INVALID_INSTALLATION_QUERY", "INVALID_INSTALLATION_REQUEST", "OPERATOR_ID_REQUIRED",
    "INVALID_PAYMENT_REQUEST", "INVALID_PROVIDER_PAYMENT", "PAYMENT_NOT_FOUND",
    "PAYMENT_PROVIDER_MISMATCH", "PAYMENT_NOT_SETTLEABLE", "PAYMENT_ALREADY_INITIALIZED",
    "PAYMENT_AMOUNT_MISMATCH", "INVALID_VERIFIED_PAYMENT",
  ];
  return codes.find((code) => message.includes(code)) ?? null;
}

export default {
  async scheduled(_controller: unknown, env: Env, _ctx: unknown): Promise<void> {
    if (env.TRANZAK_API_KEY) {
      try {
        const candidates = await supabaseRpc<Array<{ reference: string; transaction_id: string | null }>>(
          env, "license_payment_list_reconciliation_candidates", { p_limit: 50 },
        );
        for (const candidate of candidates) {
          try {
            // A timeout may have happened after Tranzak accepted POST /payments.
            // In that case we have only our merchant reference, not its transaction ID.
            if (!candidate.transaction_id) {
              const recovered = await retrieveTranzakPaymentByReference(env.TRANZAK_API_KEY, candidate.reference);
              if (recovered.reference !== candidate.reference || !recovered.transaction_id) {
                console.error("[payment-reconcile] provider reference mismatch", { reference: candidate.reference });
                continue;
              }
              await supabaseRpc(env, "license_payment_recover_provider", {
                p_reference: candidate.reference,
                p_transaction_id: recovered.transaction_id,
                p_status: recovered.status,
                p_amount: Number(recovered.amount),
                p_currency: recovered.currency,
                p_checkout_url: recovered.payment_url ?? null,
                p_client_secret: recovered.client_secret ?? null,
                p_publishable_key: recovered.publishable_key ?? null,
                p_provider_metadata: tranzakProviderMetadata(recovered),
              });
              continue;
            }
            // Refresh provider-side status first. Sandbox MonCash does not emit a webhook,
            // so this explicit verification is what advances a completed payment.
            await verifyTranzakPayment(env.TRANZAK_API_KEY, candidate.transaction_id);
            // Never settle from the verify response alone: retrieve the transaction again
            // and validate its reference, ID, amount and currency below.
            const verified = await retrieveTranzakPayment(env.TRANZAK_API_KEY, candidate.transaction_id);
            if (verified.reference !== candidate.reference ||
                verified.transaction_id !== candidate.transaction_id) {
              console.error("[payment-reconcile] provider identity mismatch", { reference: candidate.reference });
              continue;
            }
            await supabaseRpc(env, "license_payment_recover_provider", {
              p_reference: verified.reference,
              p_transaction_id: verified.transaction_id,
              p_status: verified.status,
              p_amount: Number(verified.amount),
              p_currency: verified.currency,
              p_checkout_url: verified.payment_url ?? null,
              p_client_secret: verified.client_secret ?? null,
              p_publishable_key: verified.publishable_key ?? null,
              p_provider_metadata: tranzakProviderMetadata(verified),
            });
          } catch {
            // Keep reconciliation isolated: one provider/network error must not
            // prevent other pending payments or subscription expiry from running.
            console.error("[payment-reconcile] payment lookup failed", { reference: candidate.reference });
          }
        }
      } catch {
        console.error("[payment-reconcile] candidate lookup failed");
      }
    }
    await supabaseRpc(env, "license_expire_due_subscriptions", {});
  },

  async fetch(request: Request, env: Env): Promise<Response> {
    const origin = request.headers.get("origin") ?? "";
    const url = new URL(request.url);
    const configuredOrigin = (env.ALLOWED_ORIGIN || "*").replace(/\/$/, "");
    // Allow the explicitly configured public site and same-origin requests to
    // this Worker (the operator portal is hosted by the Worker itself).
    const isOperatorRoute = url.pathname === "/operator" || url.pathname.startsWith("/operator/");
    const isCheckoutRoute = url.pathname.startsWith("/checkout/");
    const isCustomerRoute = url.pathname === "/customer" || url.pathname.startsWith("/customer/");
    const isPaymentWebhook = url.pathname === "/v1/payments/tranzak/webhook";
    const originAllowed = isPaymentWebhook || !origin || configuredOrigin === "*" ||
      origin === configuredOrigin || ((isOperatorRoute || isCheckoutRoute || isCustomerRoute) && origin === url.origin);
    const allowedOrigin = origin
      ? (originAllowed ? origin : configuredOrigin === "*" ? "*" : configuredOrigin)
      : configuredOrigin;
    if (request.method === "OPTIONS") {
      return originAllowed
        ? json({}, 200, allowedOrigin)
        : json({ error: "ORIGIN_NOT_ALLOWED" }, 403, allowedOrigin);
    }
    if (!originAllowed) {
      return json({ error: "ORIGIN_NOT_ALLOWED" }, 403, allowedOrigin);
    }
    try {
      if (request.method === "GET" && url.pathname === "/health") {
        return json({ status: "ok", service: "omnikes-license-api" }, 200, allowedOrigin);
      }

      if (request.method === "GET" && (url.pathname === "/customer" || url.pathname === "/customer/")) {
        const nonce = crypto.randomUUID().replace(/-/g, "");
        return new Response(renderCustomerPortal(nonce), {
          status: 200,
          headers: {
            "Content-Type": "text/html; charset=utf-8",
            "Cache-Control": "no-store",
            "Content-Security-Policy": [
              "default-src 'none'", "script-src 'nonce-" + nonce + "'",
              "style-src 'unsafe-inline'", "connect-src 'self'",
              "base-uri 'none'", "frame-ancestors 'none'",
            ].join("; "),
            "X-Content-Type-Options": "nosniff",
            "X-Frame-Options": "DENY",
            "Referrer-Policy": "no-referrer",
          },
        });
      }

      if (request.method === "GET" && url.pathname === "/v1/public-key") {
        try {
          const publicKeySpki = await getLicensePublicKeySpki(env);
          return json({ publicKeySpki, algorithm: "Ed25519", format: "DER-SPKI" }, 200, allowedOrigin);
        } catch {
          return json({ error: "LICENSE_PUBLIC_KEY_UNAVAILABLE" }, 503, allowedOrigin);
        }
      }

      if (request.method === "POST" && url.pathname === "/customer/signup") {
        const ipLimited = await enforceRateLimit(env.CUSTOMER_AUTH_RATE_LIMITER, "customer-signup-ip:" + clientIp(request), allowedOrigin);
        if (ipLimited) return ipLimited;
        if (!env.CUSTOMER_AUTH_HMAC_SECRET || env.CUSTOMER_AUTH_HMAC_SECRET.length < 32 ||
            !env.RESEND_API_KEY || !env.CUSTOMER_EMAIL_FROM) {
          return json({ error: "CUSTOMER_SIGNUP_NOT_CONFIGURED" }, 503, allowedOrigin);
        }
        const body = await readObject(request);
        const email = typeof body?.email === "string" ? body.email.trim().toLowerCase() : "";
        const displayName = typeof body?.organizationName === "string" ? body.organizationName.trim() : "";
        if (email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) ||
            displayName.length < 2 || displayName.length > 160) {
          return json({ error: "INVALID_CUSTOMER_SIGNUP" }, 400, allowedOrigin);
        }
        const emailLimited = await enforceRateLimit(
          env.CUSTOMER_AUTH_RATE_LIMITER, "customer-signup-email:" + await sha256(email), allowedOrigin,
        );
        if (emailLimited) return emailLimited;
        const code = String(crypto.getRandomValues(new Uint32Array(1))[0] % 1000000).padStart(6, "0");
        const challengeHash = await hmacSha256Hex(env.CUSTOMER_AUTH_HMAC_SECRET, email + "|" + code);
        await supabaseRpc(env, "license_customer_start_verification", {
          p_email: email,
          p_display_name: displayName,
          p_challenge_hash: challengeHash,
          p_expires_at: new Date(Date.now() + 10 * 60 * 1000).toISOString(),
        });
        await sendCustomerVerificationEmail(env, email, displayName, code);
        return json({ accepted: true, message: "Si l'adresse peut être utilisée, un code de vérification a été envoyé." }, 202, allowedOrigin);
      }

      if (request.method === "POST" && url.pathname === "/customer/verify") {
        const ipLimited = await enforceRateLimit(env.CUSTOMER_AUTH_RATE_LIMITER, "customer-verify-ip:" + clientIp(request), allowedOrigin);
        if (ipLimited) return ipLimited;
        if (!env.CUSTOMER_AUTH_HMAC_SECRET || env.CUSTOMER_AUTH_HMAC_SECRET.length < 32) {
          return json({ error: "CUSTOMER_SIGNUP_NOT_CONFIGURED" }, 503, allowedOrigin);
        }
        const body = await readObject(request);
        const email = typeof body?.email === "string" ? body.email.trim().toLowerCase() : "";
        const code = typeof body?.code === "string" ? body.code.trim() : "";
        if (email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || !/^\d{6}$/.test(code)) {
          return json({ error: "INVALID_CUSTOMER_VERIFICATION" }, 400, allowedOrigin);
        }
        const emailLimited = await enforceRateLimit(
          env.CUSTOMER_AUTH_RATE_LIMITER, "customer-verify-email:" + await sha256(email), allowedOrigin,
        );
        if (emailLimited) return emailLimited;
        const challengeHash = await hmacSha256Hex(env.CUSTOMER_AUTH_HMAC_SECRET, email + "|" + code);
        const sessionToken = b64url(crypto.getRandomValues(new Uint8Array(32)));
        const sessionHash = await sha256(sessionToken);
        const result = await supabaseRpc<JsonObject>(env, "license_customer_verify_email", {
          p_email: email,
          p_challenge_hash: challengeHash,
          p_session_hash: sessionHash,
          p_session_expires_at: new Date(Date.now() + 30 * 86400 * 1000).toISOString(),
        });
        if (result.error === "CUSTOMER_VERIFICATION_INVALID") {
          return json({ error: "CUSTOMER_VERIFICATION_INVALID" }, 400, allowedOrigin);
        }
        const trialCode = await derivePaymentActivationCode(
          env.CUSTOMER_AUTH_HMAC_SECRET,
          "TRIAL|" + String(result.email) + "|" + String(result.organizationId),
        );
        const trialCodeState = await supabaseRpc<JsonObject>(env, "license_customer_issue_trial_activation_code", {
          p_session_hash: sessionHash,
          p_code_hash: await sha256(trialCode),
        });
        return json({
          verified: true,
          email: result.email,
          organizationId: result.organizationId,
          sessionToken,
          sessionExpiresAt: result.sessionExpiresAt,
          trial: { plan: "Professionnel", durationDays: 7 },
          ...(trialCodeState.state === "READY" ? { activationCode: trialCode } : {}),
          activationCodeState: trialCodeState.state,
          activationCodeExpiresAt: trialCodeState.expiresAt,
        }, 200, allowedOrigin);
      }

      if (request.method === "GET" && url.pathname === "/customer/me") {
        const bearer = readBearer(request);
        if (!bearer) return json({ error: "CUSTOMER_SESSION_REQUIRED" }, 401, allowedOrigin);
        const result = await supabaseRpc<JsonObject>(env, "license_customer_resolve_session", {
          p_session_hash: await sha256(bearer),
        });
        return json({ customer: result }, 200, allowedOrigin);
      }

      if (request.method === "POST" && url.pathname === "/customer/payments") {
        if (!env.TRANZAK_API_KEY) return json({ error: "PAYMENT_PROVIDER_NOT_CONFIGURED" }, 503, allowedOrigin);
        const bearer = readBearer(request);
        if (!bearer) return json({ error: "CUSTOMER_SESSION_REQUIRED" }, 401, allowedOrigin);
        const body = await readObject(request);
        const planCode = typeof body?.planCode === "string" ? body.planCode : "";
        const billingInterval = typeof body?.billingInterval === "string" ? body.billingInterval : "";
        const paymentMethod = typeof body?.paymentMethod === "string" ? body.paymentMethod : "";
        if (!["OMNIKES_149","OMNIKES_249","OMNIKES_299"].includes(planCode) ||
            !["MONTHLY","ANNUAL"].includes(billingInterval) ||
            !["moncash","natcash","card"].includes(paymentMethod)) {
          return json({ error: "INVALID_CUSTOMER_PAYMENT_REQUEST" }, 400, allowedOrigin);
        }
        const reference = "OKS-" + crypto.randomUUID();
        const intent = await supabaseRpc<{
          amount: number; currency: string; reference: string; status: string;
          customerName: string; customerEmail: string;
        }>(env, "license_customer_create_payment_intent", {
          p_session_hash: await sha256(bearer),
          p_reference: reference,
          p_plan_code: planCode,
          p_billing_interval: billingInterval,
          p_payment_method: paymentMethod,
        });
        let providerPayment: Awaited<ReturnType<typeof createTranzakPayment>>;
        try {
          providerPayment = await createTranzakPayment(env.TRANZAK_API_KEY, {
            amount: Number(intent.amount),
            currency: "USD",
            paymentMethod: paymentMethod as "moncash" | "natcash" | "card",
            customerName: intent.customerName,
            customerEmail: intent.customerEmail,
            reference,
            description: "Abonnement OmniKes " + planCode + " " + billingInterval,
          });
        } catch (error) {
          if (isTranzakCreationUncertain(error)) {
            await supabaseRpc(env, "license_payment_mark_creation_unknown", { p_reference: reference });
            return json({
              reference, status: "CREATION_UNKNOWN",
              error: "PAYMENT_RECONCILIATION_PENDING",
              message: "La demande est en cours de vérification par le prestataire. Ne relancez pas le paiement.",
            }, 202, allowedOrigin);
          }
          await supabaseRpc(env, "license_payment_mark_creation_failed", {
            p_reference: reference,
            p_reason: error instanceof Error ? error.message.slice(0, 80) : "provider_rejected",
          });
          return json({ error: "PAYMENT_PROVIDER_REJECTED" }, 502, allowedOrigin);
        }
        if ((paymentMethod === "card" && (!providerPayment.client_secret || !providerPayment.publishable_key)) ||
            (paymentMethod !== "card" && !providerPayment.payment_url)) {
          await supabaseRpc(env, "license_payment_mark_creation_unknown", { p_reference: reference });
          return json({ error: "PAYMENT_PROVIDER_INVALID_RESPONSE" }, 502, allowedOrigin);
        }
        const mappedStatus = providerPayment.status === "processing" ? "PROCESSING" : "PENDING";
        await supabaseRpc(env, "license_payment_attach_provider", {
          p_reference: reference,
          p_transaction_id: providerPayment.transaction_id,
          p_status: mappedStatus,
          p_charged_amount: Number(providerPayment.amount),
          p_charged_currency: providerPayment.currency,
          p_checkout_url: providerPayment.payment_url ?? null,
          p_client_secret: providerPayment.client_secret ?? null,
          p_publishable_key: providerPayment.publishable_key ?? null,
          p_provider_metadata: tranzakProviderMetadata(providerPayment),
        });
        const checkoutBase = (env.PUBLIC_CHECKOUT_BASE_URL || url.origin).replace(/\/$/, "");
        return json({
          reference, status: mappedStatus, amount: providerPayment.amount,
          currency: providerPayment.currency, paymentMethod,
          checkoutUrl: checkoutBase + "/checkout/" + encodeURIComponent(reference),
        }, 201, allowedOrigin);
      }

      if (request.method === "POST" && url.pathname === "/v1/payments/tranzak/webhook") {
        if (!env.TRANZAK_API_KEY || !env.TRANZAK_WEBHOOK_SECRET) {
          return json({ error: "PAYMENT_PROVIDER_NOT_CONFIGURED" }, 503, allowedOrigin);
        }
        const rawBody = await request.arrayBuffer();
        const signature = request.headers.get("X-Tranzak-Signature") ?? "";
        if (!await verifyTranzakSignature(rawBody, signature, env.TRANZAK_WEBHOOK_SECRET)) {
          return json({ error: "INVALID_PAYMENT_SIGNATURE" }, 403, allowedOrigin);
        }
        let event: unknown;
        try { event = JSON.parse(new TextDecoder().decode(rawBody)); }
        catch { return json({ error: "INVALID_PAYMENT_EVENT" }, 400, allowedOrigin); }
        if (!isObject(event) || !isObject(event.data) ||
            !["payment.success", "payment.failed", "payment.refunded"].includes(String(event.event)) ||
            typeof event.data.transaction_id !== "string" || !event.data.transaction_id.trim()) {
          return json({ received: true }, 200, allowedOrigin);
        }
        const verified = await retrieveTranzakPayment(env.TRANZAK_API_KEY, event.data.transaction_id);
        const expectedStatus = event.event === "payment.success" ? "completed"
          : event.event === "payment.failed" ? "failed" : "refunded";
        if (verified.status !== expectedStatus || typeof verified.reference !== "string" ||
            verified.transaction_id !== event.data.transaction_id) {
          return json({ error: "PAYMENT_PROVIDER_STATUS_MISMATCH" }, 409, allowedOrigin);
        }
        const providerMetadata = {
          ...(isObject(verified.metadata) ? verified.metadata : {}),
          ...(event.event === "payment.refunded" ? {
            refund: { receivedAt: new Date().toISOString(), operatorReviewRequired: true },
          } : {}),
        };
        const result = event.event === "payment.refunded"
          ? await supabaseRpc<unknown>(env, "license_payment_record_refund", {
            p_reference: verified.reference,
            p_transaction_id: verified.transaction_id,
            p_amount: Number(verified.amount),
            p_currency: verified.currency,
            p_provider_metadata: providerMetadata,
          })
          : await supabaseRpc<unknown>(env, "license_payment_apply_verified", {
            p_reference: verified.reference,
            p_transaction_id: verified.transaction_id,
            p_status: verified.status,
            p_amount: Number(verified.amount),
            p_currency: verified.currency,
            p_provider_metadata: providerMetadata,
          });
        if (event.event === "payment.success" && isObject(result) && result.status === "SUCCEEDED") {
          // Code derivation is deterministic per high-entropy checkout reference.
          // Repeated webhooks therefore reuse the same hashed, single-use code.
          await ensurePaymentActivationCode(env, verified.reference);
        }
        return json({ received: true, result }, 200, allowedOrigin);
      }

      const checkoutStatus = url.pathname.match(/^\/checkout\/([A-Za-z0-9_-]{16,80})\/status$/);
      if (request.method === "GET" && checkoutStatus) {
        const result = await supabaseRpc<JsonObject>(env, "license_payment_get_checkout", {
          p_reference: checkoutStatus[1],
        });
        const delivery = result.status === "SUCCEEDED"
          ? await ensurePaymentActivationCode(env, checkoutStatus[1])
          : { code: null, state: "NOT_SETTLED" as const };
        return json({
          status: result.status,
          ...(delivery.code ? { activationCode: delivery.code } : {}),
          activationCodeState: delivery.state,
        }, 200, allowedOrigin);
      }

      const checkoutPage = url.pathname.match(/^\/checkout\/([A-Za-z0-9_-]{16,80})\/?$/);
      if (request.method === "GET" && checkoutPage) {
        const payment = await supabaseRpc<JsonObject>(env, "license_payment_get_checkout", {
          p_reference: checkoutPage[1],
        });
        const nonce = crypto.randomUUID().replace(/-/g, "");
        const status = String(payment.status ?? "");
        const method = String(payment.paymentMethod ?? "");
        const checkoutUrl = typeof payment.checkoutUrl === "string" ? payment.checkoutUrl : "";
        const clientSecret = typeof payment.clientSecret === "string" ? payment.clientSecret : "";
        const publishableKey = typeof payment.publishableKey === "string" ? payment.publishableKey : "";
        const planNames: Record<string,string> = {
          OMNIKES_149: "Essentiel", OMNIKES_249: "Professionnel", OMNIKES_299: "Entreprise",
        };
        const planName = planNames[String(payment.planCode)] || "OmniKès";
        const intervalName = payment.billingInterval === "MONTHLY" ? "Mensuel" : "Annuel";
        const amount = String(payment.amount ?? "");
        const currency = String(payment.currency ?? "");
        const safe = (value: string) => value.replace(/[&<>"']/g, (c) =>
          ({ "&":"&amp;", "<":"&lt;", ">":"&gt;", '"':"&quot;", "'":"&#39;" }[c] ?? c));
        const isCard = !["SUCCEEDED","FAILED","CANCELLED"].includes(status) && method === "card" && Boolean(clientSecret && publishableKey);
        const isMobileMoney = !["SUCCEEDED","FAILED","CANCELLED"].includes(status) && (method === "moncash" || method === "natcash") &&
          checkoutUrl.startsWith("https://");
        const csp = [
          "default-src 'none'",
          "script-src 'nonce-" + nonce + "' https://api.tranzak.co",
          "style-src 'unsafe-inline'",
          "connect-src 'self' https://api.tranzak.co",
          "frame-src https://api.tranzak.co",
          "form-action 'self' https://api.tranzak.co",
          "base-uri 'none'", "object-src 'none'", "frame-ancestors 'none'",
        ].join("; ");
        let paymentBody = "<p>Ce lien de paiement n'est pas encore disponible. Contactez l'opérateur.</p>";
        if (status === "SUCCEEDED") {
          paymentBody = "<h2>Paiement confirmé</h2><p>Votre abonnement OmniKès est activé.</p>";
        } else if (status === "FAILED" || status === "CANCELLED") {
          paymentBody = "<h2>Paiement non abouti</h2><p>Contactez l'opérateur pour obtenir un nouveau lien.</p>";
        } else if (isCard) {
          paymentBody = '<div id="tranzak-card-element"></div><button id="pay-btn" type="button">Payer par carte</button><p id="payment-message">Vos informations de carte sont saisies directement dans le composant sécurisé du prestataire.</p>';
        } else if (isMobileMoney) {
          paymentBody = '<a class="pay" href="' + safe(checkoutUrl) + '" rel="noopener noreferrer">Continuer vers ' +
            safe(method === "moncash" ? "MonCash" : "NatCash") + '</a><p>La confirmation sera vérifiée côté serveur.</p>';
        }
        const clientSecretLiteral = JSON.stringify(clientSecret).replace(/</g, "\\u003c");
        const publishableKeyLiteral = JSON.stringify(publishableKey).replace(/</g, "\\u003c");
        const cardScript = isCard
          ? "const card = TranzakCard.mount({containerId:'tranzak-card-element',clientSecret:" +
            clientSecretLiteral + ",publishableKey:" + publishableKeyLiteral +
            "});document.getElementById('pay-btn').addEventListener('click',()=>{" +
            "document.getElementById('pay-btn').disabled=true;" +
            "TranzakCard.confirm({onSuccess:()=>{document.getElementById('payment-message').textContent='Paiement transmis. Attendez la confirmation du serveur.';}," +
            "onError:(e)=>{document.getElementById('payment-message').textContent=e&&e.message?e.message:'Paiement refusé.';document.getElementById('pay-btn').disabled=false;}});});"
          : "";
        const html = "<!doctype html><html lang=\"fr\"><head><meta charset=\"utf-8\">" +
          "<meta name=\"viewport\" content=\"width=device-width,initial-scale=1\"><title>Paiement OmniKès</title>" +
          "<style>body{font:16px system-ui;background:#0b1220;color:#edf3fb;margin:0;padding:24px}" +
          ".panel{max-width:560px;margin:7vh auto;background:#121d30;border:1px solid #2b3b55;border-radius:16px;padding:28px}" +
          "p{color:#aebed2;line-height:1.5}.amount{font-size:30px;font-weight:700;margin:16px 0}" +
          "button,.pay{display:inline-block;background:#2768a8;color:white;border:0;border-radius:8px;padding:12px 18px;text-decoration:none;cursor:pointer;font:inherit}" +
          "#tranzak-card-element{margin:20px 0;min-height:70px}</style></head><body><main class=\"panel\">" +
          "<h1>OmniKès</h1><p>Règlement d'abonnement</p><h2>" + safe(planName) + " — " + safe(intervalName) +
          "</h2><div class=\"amount\">" + safe(amount) + " " + safe(currency) + "</div>" + paymentBody +
          "<p id=\"status\" aria-live=\"polite\"></p></main>" +
          (isCard ? '<script nonce="' + nonce + '" src="https://api.tranzak.co/js/tranzak-card.js"></script>' : "") +
          "<script nonce=\"" + nonce + "\">" + cardScript +
          "async function refresh(){try{const r=await fetch(location.pathname+'/status',{cache:'no-store'});" +
          "const d=await r.json();if(d.status==='SUCCEEDED'){if(d.activationCode){document.getElementById('status').textContent='Paiement confirmé. Votre code d’activation OmniKès : '+d.activationCode;const b=document.getElementById('pay-btn');if(b)b.disabled=true;clearInterval(timer);}else if(d.activationCodeState==='REDEEMED'){document.getElementById('status').textContent='Votre code a déjà été utilisé pour activer OmniKès.';clearInterval(timer);}else if(d.activationCodeState==='EXPIRED'){document.getElementById('status').textContent='Votre code d’activation a expiré. Contactez le support OmniKès.';clearInterval(timer);}else if(d.activationCodeState==='NOT_CONFIGURED'){document.getElementById('status').textContent='Paiement confirmé. La délivrance du code doit être configurée. Contactez le support.';clearInterval(timer);}else{document.getElementById('status').textContent='Paiement confirmé. Préparation de votre code d’activation…';}}" +
          "else if(d.status==='FAILED'){document.getElementById('status').textContent='Paiement échoué. Contactez l’opérateur.';const b=document.getElementById('pay-btn');if(b)b.disabled=true;clearInterval(timer);}}catch(e){}}" +
          "const timer=setInterval(refresh,4000);refresh();</script></body></html>";
        return new Response(html, { status: 200, headers: {
          "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store",
          "Content-Security-Policy": csp, "X-Content-Type-Options": "nosniff",
          "X-Frame-Options": "DENY", "Referrer-Policy": "no-referrer",
        }});
      }



      if (request.method === "POST" && url.pathname === "/v1/activations") {
        const ipLimit = await enforceRateLimit(
          env.ACTIVATION_IP_RATE_LIMITER,
          await sha256("activation-ip|" + clientIp(request)),
          allowedOrigin,
        );
        if (ipLimit) return ipLimit;

        const body = await readObject(request);
        const code = typeof body?.activationCode === "string" ? body.activationCode.trim() : "";
        const installationId = typeof body?.installationId === "string" ? body.installationId.trim() : "";
        const fingerprint = typeof body?.fingerprint === "string" ? body.fingerprint.trim() : "";
        const installationSecret = typeof body?.installationSecret === "string"
          ? body.installationSecret.trim() : "";
        const version = typeof body?.appVersion === "string" ? body.appVersion : "";
        if (!/^[A-Z0-9-]{20,80}$/.test(code) ||
            !/^[A-Za-z0-9-]{20,80}$/.test(installationId) ||
            fingerprint.length < 16 || fingerprint.length > 512 ||
            !/^[A-Za-z0-9_-]{40,100}$/.test(installationSecret)) {
          return json({ error: "INVALID_ACTIVATION_REQUEST" }, 400, allowedOrigin);
        }
        const codeHash = await sha256(code);
        const codeLimit = await enforceRateLimit(
          env.ACTIVATION_CODE_RATE_LIMITER,
          codeHash,
          allowedOrigin,
        );
        if (codeLimit) return codeLimit;

        const rpcResult = await supabaseRpc<unknown>(env, "license_activate_installation", {
          p_code_hash: codeHash,
          p_installation_key: installationId,
          p_fingerprint_hash: await sha256(fingerprint),
          p_installation_secret_hash: await sha256(installationSecret),
          p_app_version: version.slice(0, 64),
        });
        const record = parseLicenseRecord(rpcResult);
        const signed = await signLicense(env, record);
        return json({ license: signed.token, claims: signed.claims }, 200, allowedOrigin);
      }

      const heartbeat = url.pathname.match(/^\/v1\/installations\/([A-Za-z0-9-]{20,80})\/heartbeat$/);
      if (request.method === "POST" && heartbeat) {
        const ipLimit = await enforceRateLimit(
          env.HEARTBEAT_IP_RATE_LIMITER,
          await sha256("heartbeat-ip|" + clientIp(request)),
          allowedOrigin,
        );
        if (ipLimit) return ipLimit;
        const installationLimit = await enforceRateLimit(
          env.HEARTBEAT_INSTALLATION_RATE_LIMITER,
          await sha256("heartbeat-installation|" + heartbeat[1]),
          allowedOrigin,
        );
        if (installationLimit) return installationLimit;

        const body = await readObject(request);
        const installationSecret = typeof body?.installationSecret === "string"
          ? body.installationSecret.trim() : "";
        if (!/^[A-Za-z0-9_-]{40,100}$/.test(installationSecret)) {
          return json({ error: "INVALID_HEARTBEAT_REQUEST" }, 400, allowedOrigin);
        }
        const rpcResult = await supabaseRpc<unknown>(env, "license_get_heartbeat", {
          p_installation_key: heartbeat[1],
          p_installation_secret_hash: await sha256(installationSecret),
        });
        if (isObject(rpcResult) && rpcResult.blocked === true) {
          const reason = typeof rpcResult.reason === "string" ? rpcResult.reason : "LICENSE_NOT_ACTIVE";
          return json({ error: reason }, 403, allowedOrigin);
        }
        const record = parseLicenseRecord(rpcResult);
        const signed = await signLicense(env, record);
        return json({ license: signed.token, claims: signed.claims }, 200, allowedOrigin);
      }

      if (request.method === "POST" && url.pathname === "/operator/auth/login") {
        const ipLimit = await enforceRateLimit(
          env.OPERATOR_AUTH_IP_RATE_LIMITER,
          await sha256("operator-auth|" + clientIp(request)),
          allowedOrigin,
        );
        if (ipLimit) return ipLimit;
        const body = await readObject(request);
        const email = typeof body?.email === "string" ? body.email.trim().toLowerCase() : "";
        const password = typeof body?.password === "string" ? body.password : "";
        if (email.length < 3 || email.length > 254 || password.length < 1 || password.length > 1024) {
          return json({ error: "OPERATOR_LOGIN_FAILED" }, 401, allowedOrigin);
        }
        if (!env.SUPABASE_URL?.trim() || !env.SUPABASE_PUBLISHABLE_KEY?.trim()) {
          return json({ error: "OPERATOR_AUTH_CONFIGURATION_MISSING" }, 503, allowedOrigin);
        }
        let response: Response;
        try {
          response = await authRequest(env, "token?grant_type=password", {
            method: "POST", body: JSON.stringify({ email, password }),
          });
        } catch {
          // Keep transport/configuration failures distinct from bad credentials.
          return json({ error: "OPERATOR_AUTH_PROVIDER_UNAVAILABLE" }, 503, allowedOrigin);
        }
        const session: unknown = await response.json().catch(() => null);
        const payload = readSession(session);
        if (!response.ok || !payload) return json({ error: "OPERATOR_LOGIN_FAILED" }, 401, allowedOrigin);
        const user = await verifyOperator(env, String(payload.accessToken), false);
        if (!user) return json({ error: "OPERATOR_ACCESS_DENIED" }, 403, allowedOrigin);
        // List factors through the Auth Admin API. The Auth schema is not
        // guaranteed to be exposed through PostgREST on every Supabase project.
        let factorResponse: Response;
        try {
          factorResponse = await fetch(
            env.SUPABASE_URL.replace(/\/$/, "") +
              "/auth/v1/admin/users/" + encodeURIComponent(user.id) + "/factors",
            {
              method: "GET",
              headers: {
                apikey: env.SUPABASE_SERVICE_ROLE_KEY,
                authorization: "Bearer " + env.SUPABASE_SERVICE_ROLE_KEY,
                accept: "application/json",
              },
            },
          );
        } catch {
          return json({ error: "OPERATOR_MFA_FACTORS_UNAVAILABLE" }, 503, allowedOrigin);
        }
        const factorPayload: unknown = await factorResponse.json().catch(() => null);
        const factorData = Array.isArray(factorPayload) ? factorPayload
          : isObject(factorPayload) && Array.isArray(factorPayload.factors) ? factorPayload.factors
          : null;
        if (!factorResponse.ok || !factorData) {
          return json({ error: "OPERATOR_MFA_FACTORS_UNAVAILABLE" }, 503, allowedOrigin);
        }
        const totpFactors = factorData.filter((factor): factor is JsonObject =>
          isObject(factor) && factor.factor_type === "totp" &&
          factor.status === "verified" && typeof factor.id === "string")
          .map((factor) => ({ id: factor.id, friendlyName: factor.friendly_name ?? "Authenticator" }));
        return json({
          session: payload,
          email: user.email,
          aal: getAal(String(payload.accessToken)),
          factors: totpFactors,
        }, 200, allowedOrigin);
      }

      if (request.method === "POST" && url.pathname === "/operator/auth/mfa/enroll") {
        const body = await readObject(request);
        const accessToken = typeof body?.accessToken === "string" ? body.accessToken : "";
        const user = await verifyOperator(env, accessToken, false);
        if (!user) return json({ error: "OPERATOR_ACCESS_DENIED" }, 401, allowedOrigin);
        const response = await authRequest(env, "factors", {
          method: "POST",
          body: JSON.stringify({
            factor_type: "totp",
            // Supabase requires friendly names to be unique per user. A previous
            // interrupted enrollment may leave an unverified factor behind.
            friendly_name: "OmniKes operator " + crypto.randomUUID().slice(0, 8),
          }),
        }, accessToken);
        const factor: unknown = await response.json().catch(() => null);
        if (!response.ok || !isObject(factor) || typeof factor.id !== "string" ||
            !isObject(factor.totp) || typeof factor.totp.qr_code !== "string" ||
            typeof factor.totp.secret !== "string") {
          return json({ error: "OPERATOR_MFA_ENROLLMENT_FAILED" }, 400, allowedOrigin);
        }
        return json({
          factorId: factor.id,
          qrCode: factor.totp.qr_code,
          secret: factor.totp.secret,
        }, 201, allowedOrigin);
      }

      if (request.method === "POST" && url.pathname === "/operator/auth/mfa/challenge") {
        const body = await readObject(request);
        const accessToken = typeof body?.accessToken === "string" ? body.accessToken : "";
        const factorId = typeof body?.factorId === "string" ? body.factorId : "";
        const user = await verifyOperator(env, accessToken, false);
        if (!user || !parseUuid(factorId)) return json({ error: "OPERATOR_ACCESS_DENIED" }, 401, allowedOrigin);
        const response = await authRequest(env, "factors/" + factorId + "/challenge", {
          method: "POST", body: JSON.stringify({}),
        }, accessToken);
        const challenge: unknown = await response.json().catch(() => null);
        if (!response.ok || !isObject(challenge) || typeof challenge.id !== "string") {
          return json({ error: "OPERATOR_MFA_CHALLENGE_FAILED" }, 400, allowedOrigin);
        }
        return json({ challengeId: challenge.id }, 200, allowedOrigin);
      }

      if (request.method === "POST" && url.pathname === "/operator/auth/mfa/verify") {
        const body = await readObject(request);
        const accessToken = typeof body?.accessToken === "string" ? body.accessToken : "";
        const factorId = typeof body?.factorId === "string" ? body.factorId : "";
        const challengeId = typeof body?.challengeId === "string" ? body.challengeId : "";
        const code = typeof body?.code === "string" ? body.code.trim() : "";
        const user = await verifyOperator(env, accessToken, false);
        if (!user) {
          console.error("[operator-auth] MFA verify rejected: pre-verification operator session invalid");
          return json({ error: "OPERATOR_MFA_SESSION_INVALID" }, 401, allowedOrigin);
        }
        if (!parseUuid(factorId) || !parseUuid(challengeId)) {
          return json({ error: "OPERATOR_MFA_CHALLENGE_INVALID" }, 400, allowedOrigin);
        }
        if (!/^\d{6,8}$/.test(code)) {
          return json({ error: "OPERATOR_MFA_CODE_FORMAT_INVALID" }, 400, allowedOrigin);
        }
        const response = await authRequest(env, "factors/" + factorId + "/verify", {
          method: "POST",
          body: JSON.stringify({ challenge_id: challengeId, code }),
        }, accessToken);
        const session: unknown = await response.json().catch(() => null);
        if (!response.ok) {
          return json({ error: "OPERATOR_MFA_CODE_REJECTED_OR_EXPIRED" }, 401, allowedOrigin);
        }
        const payload = readSession(session);
        if (!payload) {
          console.error("[operator-auth] MFA verify succeeded upstream but returned an incomplete session");
          return json({ error: "OPERATOR_MFA_SESSION_RESPONSE_INVALID" }, 502, allowedOrigin);
        }
        const verified = await verifyOperator(env, String(payload.accessToken), true);
        if (!verified) {
          console.error("[operator-auth] MFA verification returned a session that failed operator/AAL2 validation");
          return json({ error: "OPERATOR_MFA_AAL2_VALIDATION_FAILED" }, 403, allowedOrigin);
        }
        return json({ session: payload, email: verified.email, aal: "aal2" }, 200, allowedOrigin);
      }

      if (request.method === "POST" && url.pathname === "/operator/auth/refresh") {
        const body = await readObject(request);
        const refreshToken = typeof body?.refreshToken === "string" ? body.refreshToken.trim() : "";
        if (refreshToken.length < 20 || refreshToken.length > 4096) {
          return json({ error: "OPERATOR_SESSION_INVALID" }, 401, allowedOrigin);
        }
        const response = await authRequest(env, "token?grant_type=refresh_token", {
          method: "POST", body: JSON.stringify({ refresh_token: refreshToken }),
        });
        const session: unknown = await response.json().catch(() => null);
        const payload = readSession(session);
        if (!response.ok || !payload) return json({ error: "OPERATOR_SESSION_INVALID" }, 401, allowedOrigin);
        const user = await verifyOperator(env, String(payload.accessToken), true);
        if (!user) return json({ error: "OPERATOR_MFA_REQUIRED_OR_ACCESS_DENIED" }, 401, allowedOrigin);
        return json({ session: payload, email: user.email, aal: "aal2" }, 200, allowedOrigin);
      }

      const email = await operatorEmail(request, env);
      if (url.pathname.startsWith("/operator/") && url.pathname !== "/operator/" && !email) {
        return json({ error: "OPERATOR_ACCESS_DENIED" }, 401, allowedOrigin);
      }
      const actor = email ?? "";

      if (request.method === "GET" && url.pathname === "/operator/") {
        const nonce = crypto.randomUUID().replace(/-/g, "");
        const contentSecurityPolicy = [
          "default-src 'none'",
          `script-src 'nonce-${nonce}'`,
          "style-src 'unsafe-inline'",
          "img-src data:",
          "connect-src 'self'",
          "form-action 'self'",
          "base-uri 'none'",
          "object-src 'none'",
          "frame-ancestors 'none'",
        ].join("; ");
        return new Response(renderOperatorPortal(actor, nonce), {
          status: 200,
          headers: {
            "Content-Type": "text/html; charset=utf-8",
            "Cache-Control": "no-store",
            "Content-Security-Policy": contentSecurityPolicy,
            "X-Content-Type-Options": "nosniff",
            "X-Frame-Options": "DENY",
            "Referrer-Policy": "no-referrer",
            "Permissions-Policy": "camera=(), microphone=(), geolocation=()",
          },
        });
      }

      if (request.method === "GET" && url.pathname === "/operator/dashboard") {
        const result = await supabaseRpc<unknown>(env, "license_operator_dashboard", { p_actor_email: actor });
        return json(result, 200, allowedOrigin);
      }

      if (request.method === "GET" && url.pathname === "/operator/organizations") {
        const result = await supabaseRpc<unknown>(env, "license_operator_list_organizations", { p_actor_email: actor });
        return json({ organizations: result }, 200, allowedOrigin);
      }

      if (request.method === "POST" && url.pathname === "/operator/organizations") {
        const body = await readObject(request);
        if (!body ||
            typeof body.organizationKey !== "string" ||
            typeof body.displayName !== "string" ||
            body.organizationKey.trim().length < 2 ||
            body.organizationKey.trim().length > 80 ||
            !/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(body.organizationKey.trim()) ||
            body.displayName.trim().length < 2 ||
            body.displayName.trim().length > 160) {
          return json({ error: "INVALID_ORGANIZATION_REQUEST" }, 400, allowedOrigin);
        }
        const result = await supabaseRpc<unknown>(env, "license_operator_create_organization", {
          p_actor_email: actor,
          p_organization_key: body.organizationKey,
          p_display_name: body.displayName,
        });
        return json(result, 201, allowedOrigin);
      }


      const organizationPayments = url.pathname.match(/^\/operator\/organizations\/([^/]+)\/payments$/);
      if (organizationPayments && !parseUuid(organizationPayments[1])) {
        return json({ error: "INVALID_ORGANIZATION_ID" }, 400, allowedOrigin);
      }
      if (request.method === "POST" && organizationPayments) {
        if (!env.TRANZAK_API_KEY) return json({ error: "PAYMENT_PROVIDER_NOT_CONFIGURED" }, 503, allowedOrigin);
        const body = await readObject(request);
        const planCode = typeof body?.planCode === "string" ? body.planCode : "";
        const billingInterval = typeof body?.billingInterval === "string" ? body.billingInterval : "";
        const paymentMethod = typeof body?.paymentMethod === "string" ? body.paymentMethod : "";
        const customerName = typeof body?.customerName === "string" ? body.customerName.trim() : "";
        const customerEmail = typeof body?.customerEmail === "string" ? body.customerEmail.trim() : "";
        if (!["OMNIKES_149","OMNIKES_249","OMNIKES_299"].includes(planCode) ||
            !["MONTHLY","ANNUAL"].includes(billingInterval) ||
            !["moncash","natcash","card"].includes(paymentMethod) ||
            customerName.length < 2 || customerName.length > 160 ||
            (customerEmail && (customerEmail.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(customerEmail)))) {
          return json({ error: "INVALID_PAYMENT_REQUEST" }, 400, allowedOrigin);
        }
        const reference = "OKS-" + crypto.randomUUID();
        const intent = await supabaseRpc<{ amount: number; currency: string; reference: string; status: string; existing?: boolean }>(
          env, "license_operator_create_payment_intent", {
            p_actor_email: actor,
            p_organization_id: organizationPayments[1],
            p_reference: reference,
            p_plan_code: planCode,
            p_billing_interval: billingInterval,
            p_payment_method: paymentMethod,
            p_customer_name: customerName,
            p_customer_email: customerEmail || null,
          },
        );
        if (intent.existing) {
          if (intent.status === "CREATING" || intent.status === "CREATION_UNKNOWN") {
            return json({
              reference: intent.reference,
              status: "CREATION_UNKNOWN",
              error: "PAYMENT_RECONCILIATION_PENDING",
              message: "Une tentative précédente est en cours de vérification. Ne relancez pas le paiement; réessayez après la réconciliation.",
            }, 202, allowedOrigin);
          }
          const existingCheckout = await supabaseRpc<JsonObject>(env, "license_payment_get_checkout", {
            p_reference: intent.reference,
          });
          const checkoutBase = (env.PUBLIC_CHECKOUT_BASE_URL || url.origin).replace(/\/$/, "");
          return json({
            reference: intent.reference,
            status: intent.status,
            amount: existingCheckout.amount ?? intent.amount,
            currency: existingCheckout.currency ?? intent.currency,
            paymentMethod,
            checkoutUrl: checkoutBase + "/checkout/" + encodeURIComponent(intent.reference),
            reused: true,
          }, 200, allowedOrigin);
        }
        let providerPayment: Awaited<ReturnType<typeof createTranzakPayment>>;
        try {
          providerPayment = await createTranzakPayment(env.TRANZAK_API_KEY, {
            amount: Number(intent.amount),
            currency: "USD",
            paymentMethod: paymentMethod as "moncash" | "natcash" | "card",
            customerName,
            customerEmail: customerEmail || undefined,
            reference,
            description: "Abonnement OmniKes " + planCode + " " + billingInterval,
          });
        } catch (error) {
          if (isTranzakCreationUncertain(error)) {
            await supabaseRpc(env, "license_payment_mark_creation_unknown", { p_reference: reference });
            return json({
              reference,
              status: "CREATION_UNKNOWN",
              error: "PAYMENT_RECONCILIATION_PENDING",
              message: "La réponse du prestataire est incertaine. Le paiement sera recherché automatiquement; ne relancez pas cette opération.",
            }, 202, allowedOrigin);
          }
          await supabaseRpc(env, "license_payment_mark_creation_failed", {
            p_reference: reference,
            p_reason: error instanceof Error ? error.message.slice(0, 80) : "provider_rejected",
          });
          return json({ error: "PAYMENT_PROVIDER_REJECTED" }, 502, allowedOrigin);
        }
        if ((paymentMethod === "card" && (!providerPayment.client_secret || !providerPayment.publishable_key)) ||
            (paymentMethod !== "card" && !providerPayment.payment_url)) {
          await supabaseRpc(env, "license_payment_mark_creation_unknown", { p_reference: reference });
          return json({ error: "PAYMENT_PROVIDER_INVALID_RESPONSE" }, 502, allowedOrigin);
        }
        const mappedStatus = providerPayment.status === "processing" ? "PROCESSING" : "PENDING";
        await supabaseRpc(env, "license_payment_attach_provider", {
          p_reference: reference,
          p_transaction_id: providerPayment.transaction_id,
          p_status: mappedStatus,
          p_charged_amount: Number(providerPayment.amount),
          p_charged_currency: providerPayment.currency,
          p_checkout_url: providerPayment.payment_url ?? null,
          p_client_secret: providerPayment.client_secret ?? null,
          p_publishable_key: providerPayment.publishable_key ?? null,
          p_provider_metadata: tranzakProviderMetadata(providerPayment),
        });
        const checkoutBase = (env.PUBLIC_CHECKOUT_BASE_URL || url.origin).replace(/\/$/, "");
        return json({
          reference, status: mappedStatus, amount: providerPayment.amount,
          currency: providerPayment.currency, paymentMethod,
          checkoutUrl: checkoutBase + "/checkout/" + encodeURIComponent(reference),
        }, 201, allowedOrigin);
      }

      const organizationSubscriptions = url.pathname.match(/^\/operator\/organizations\/([^/]+)\/subscriptions$/);
      if (organizationSubscriptions && !parseUuid(organizationSubscriptions[1])) {
        return json({ error: "INVALID_ORGANIZATION_ID" }, 400, allowedOrigin);
      }
      if (request.method === "POST" && organizationSubscriptions) {
        const body = await readObject(request);
        const planCode = typeof body?.planCode === "string" ? body.planCode : "";
        const status = typeof body?.status === "string" ? body.status : "";
        const interval = body?.billingInterval === null ? null :
          typeof body?.billingInterval === "string" ? body.billingInterval : null;
        const startsAt = typeof body?.startsAt === "string" ? body.startsAt : new Date().toISOString();
        const requestedExpiresAt = typeof body?.expiresAt === "string" ? body.expiresAt : null;
        let expiresAt = requestedExpiresAt;
        const maxInstallations = typeof body?.maxInstallations === "number" ? body.maxInstallations : 1;
        const operatorOverride = body?.operatorOverride === true;
        if (!["OMNIKES_149", "OMNIKES_249", "OMNIKES_299", "FREE"].includes(planCode) ||
            !["TRIAL", "ACTIVE", "FREE", "LEGACY"].includes(status) ||
            (interval !== null && !["MONTHLY", "ANNUAL"].includes(interval)) ||
            !Number.isInteger(maxInstallations) || maxInstallations < 1 || maxInstallations > 10000 ||
            !Number.isFinite(Date.parse(startsAt)) ||
            (requestedExpiresAt !== null && !Number.isFinite(Date.parse(requestedExpiresAt)))) {
          return json({ error: "INVALID_SUBSCRIPTION_REQUEST" }, 400, allowedOrigin);
        }
        if (status === "TRIAL") {
          if (planCode !== "OMNIKES_249" || interval !== null) {
            return json({ error: "INVALID_SUBSCRIPTION_REQUEST" }, 400, allowedOrigin);
          }
          expiresAt = new Date(Date.parse(startsAt) + 7 * 86400 * 1000).toISOString();
          if (Date.parse(expiresAt) <= Date.now()) {
            return json({ error: "INVALID_SUBSCRIPTION_REQUEST" }, 400, allowedOrigin);
          }
        } else if (status === "ACTIVE") {
          if (planCode === "FREE" || interval === null || expiresAt === null || Date.parse(expiresAt) <= Date.now()) {
            return json({ error: "INVALID_SUBSCRIPTION_REQUEST" }, 400, allowedOrigin);
          }
        } else if (status === "FREE") {
          if (planCode !== "FREE" || interval !== null) {
            return json({ error: "INVALID_SUBSCRIPTION_REQUEST" }, 400, allowedOrigin);
          }
        } else if (status === "LEGACY") {
          if (planCode !== "OMNIKES_149" || interval !== null || expiresAt !== null) {
            return json({ error: "INVALID_SUBSCRIPTION_REQUEST" }, 400, allowedOrigin);
          }
        }
        const result = await supabaseRpc<unknown>(env, "license_operator_create_subscription", {
          p_actor_email: actor,
          p_organization_id: organizationSubscriptions[1],
          p_plan_code: planCode,
          p_status: status,
          p_billing_interval: interval,
          p_starts_at: startsAt,
          p_expires_at: expiresAt,
          p_max_installations: maxInstallations,
          p_operator_override: operatorOverride,
        });
        return json(result, 201, allowedOrigin);
      }

      const subscriptionStatus = url.pathname.match(/^\/operator\/subscriptions\/([^/]+)$/);
      if (subscriptionStatus && !parseUuid(subscriptionStatus[1])) {
        return json({ error: "INVALID_SUBSCRIPTION_ID" }, 400, allowedOrigin);
      }
      if (request.method === "PATCH" && subscriptionStatus) {
        const body = await readObject(request);
        const status = typeof body?.status === "string" ? body.status : "";
        if (!["ACTIVE", "SUSPENDED", "EXPIRED", "CANCELLED", "TRIAL", "FREE", "LEGACY"].includes(status)) {
          return json({ error: "INVALID_SUBSCRIPTION_STATUS_REQUEST" }, 400, allowedOrigin);
        }
        const result = await supabaseRpc<unknown>(env, "license_operator_set_subscription_status", {
          p_actor_email: actor,
          p_subscription_id: subscriptionStatus[1],
          p_status: status,
        });
        return json(result, 200, allowedOrigin);
      }

      const organizationInstallations = url.pathname.match(/^\/operator\/organizations\/([^/]+)\/installations$/);
      if (organizationInstallations && !parseUuid(organizationInstallations[1])) {
        return json({ error: "INVALID_ORGANIZATION_ID" }, 400, allowedOrigin);
      }
      if (request.method === "GET" && organizationInstallations) {
        const result = await supabaseRpc<unknown>(env, "license_operator_list_installations", {
          p_actor_email: actor,
          p_organization_id: organizationInstallations[1],
        });
        return json({ installations: result }, 200, allowedOrigin);
      }

      const revokeInstallation = url.pathname.match(/^\/operator\/installations\/([^/]+)\/revoke$/);
      if (revokeInstallation && !parseUuid(revokeInstallation[1])) {
        return json({ error: "INVALID_INSTALLATION_ID" }, 400, allowedOrigin);
      }
      if (request.method === "POST" && revokeInstallation) {
        const result = await supabaseRpc<unknown>(env, "license_operator_revoke_installation", {
          p_actor_email: actor,
          p_installation_id: revokeInstallation[1],
        });
        return json(result, 200, allowedOrigin);
      }

      const reactivateInstallation = url.pathname.match(/^\/operator\/installations\/([^/]+)\/reactivate$/);
      if (reactivateInstallation && !parseUuid(reactivateInstallation[1])) {
        return json({ error: "INVALID_INSTALLATION_ID" }, 400, allowedOrigin);
      }
      if (request.method === "POST" && reactivateInstallation) {
        const result = await supabaseRpc<unknown>(env, "license_operator_reactivate_installation", {
          p_actor_email: actor,
          p_installation_id: reactivateInstallation[1],
        });
        return json(result, 200, allowedOrigin);
      }

      if (request.method === "GET" && url.pathname === "/operator/events") {
        const requested = Number(url.searchParams.get("limit") ?? "100");
        const limit = Number.isFinite(requested) ? Math.max(1, Math.min(250, Math.floor(requested))) : 100;
        const result = await supabaseRpc<unknown>(env, "license_operator_list_events", {
          p_actor_email: actor,
          p_limit: limit,
        });
        return json({ events: result }, 200, allowedOrigin);
      }

      if (request.method === "POST" && url.pathname === "/operator/activation-codes") {
        const body = await readObject(request);
        const organizationId = typeof body?.organizationId === "string" ? body.organizationId : "";
        const expiresAt = typeof body?.expiresAt === "string" ? body.expiresAt : "";
        if (!parseUuid(organizationId) || !Number.isFinite(Date.parse(expiresAt)) ||
            Date.parse(expiresAt) <= Date.now()) {
          return json({ error: "INVALID_CODE_REQUEST" }, 400, allowedOrigin);
        }
        const rawCode = Array.from(crypto.getRandomValues(new Uint8Array(24)))
          .map((b) => b.toString(16).padStart(2, "0")).join("").toUpperCase();
        const code = rawCode.match(/.{1,8}/g)?.join("-") ?? rawCode;
        await supabaseRpc<unknown>(env, "license_issue_activation_code", {
          p_code_hash: await sha256(code),
          p_organization_id: organizationId,
          p_expires_at: expiresAt,
          p_operator_id: actor,
        });
        return json({ activationCode: code, expiresAt }, 201, allowedOrigin);
      }

      return json({ error: "NOT_FOUND" }, 404, allowedOrigin);
    } catch (error) {
      const message = error instanceof Error ? error.message : "INTERNAL_ERROR";
      if (message === "LICENSE_RPC_RESPONSE_INVALID") {
        console.error("[license] Supabase returned an incomplete or invalid license RPC record");
        return json({ error: "LICENSE_RPC_RESPONSE_INVALID" }, 502, allowedOrigin);
      }
      const code = knownError(message);
      return json({ error: code ?? "LICENSE_SERVICE_UNAVAILABLE" }, code ? 400 : 503, allowedOrigin);
    }
  },
};
