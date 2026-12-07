import { READ_EXPORT_CAPABILITIES, resolveLicenseCapabilities } from "./entitlements.ts";
import { renderOperatorPortal } from "./operator-portal.ts";
import { authRequest, getAal, readBearer, readSession, verifyOperator } from "./operator-auth.ts";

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

async function signLicense(env: Env, record: LicenseRecord) {
  if (!Number.isInteger(record.maxInstallations) || record.maxInstallations < 1 ||
      !(record.subscriptionExpiresAt === null ||
        (typeof record.subscriptionExpiresAt === "string" &&
          Number.isFinite(Date.parse(record.subscriptionExpiresAt))))) {
    throw new Error("LICENSE_RECORD_INVALID");
  }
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

async function operatorEmail(request: Request, env: Env): Promise<string | null> {
  const user = await verifyOperator(env, readBearer(request), true);
  return user?.email ?? null;
}

function parseUuid(value: string): boolean {
  return UUID_PATTERN.test(value);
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
  ];
  return codes.find((code) => message.includes(code)) ?? null;
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const origin = request.headers.get("origin") ?? "";
    const url = new URL(request.url);
    const configuredOrigin = (env.ALLOWED_ORIGIN || "*").replace(/\/$/, "");
    // Allow the explicitly configured public site and same-origin requests to
    // this Worker (the operator portal is hosted by the Worker itself).
    const isOperatorRoute = url.pathname === "/operator" || url.pathname.startsWith("/operator/");
    const originAllowed = !origin || configuredOrigin === "*" ||
      origin === configuredOrigin || (isOperatorRoute && origin === url.origin);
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

      if (request.method === "GET" && url.pathname === "/v1/public-key") {
        try {
          const publicKeySpki = await getLicensePublicKeySpki(env);
          return json({ publicKeySpki, algorithm: "Ed25519", format: "DER-SPKI" }, 200, allowedOrigin);
        } catch {
          return json({ error: "LICENSE_PUBLIC_KEY_UNAVAILABLE" }, 503, allowedOrigin);
        }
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

        const record = await supabaseRpc<LicenseRecord>(env, "license_activate_installation", {
          p_code_hash: codeHash,
          p_installation_key: installationId,
          p_fingerprint_hash: await sha256(fingerprint),
          p_installation_secret_hash: await sha256(installationSecret),
          p_app_version: version.slice(0, 64),
        });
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
        const record = await supabaseRpc<LicenseRecord>(env, "license_get_heartbeat", {
          p_installation_key: heartbeat[1],
          p_installation_secret_hash: await sha256(installationSecret),
        });
        if (record.blocked) {
          return json({ error: record.reason ?? "LICENSE_NOT_ACTIVE" }, 403, allowedOrigin);
        }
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
        if (!user || !parseUuid(factorId) || !parseUuid(challengeId) || !/^\d{6,8}$/.test(code)) {
          return json({ error: "OPERATOR_MFA_VERIFICATION_FAILED" }, 401, allowedOrigin);
        }
        const response = await authRequest(env, "factors/" + factorId + "/verify", {
          method: "POST",
          body: JSON.stringify({ challenge_id: challengeId, code }),
        }, accessToken);
        const session: unknown = await response.json().catch(() => null);
        const payload = readSession(session);
        if (!response.ok || !payload) return json({ error: "OPERATOR_MFA_VERIFICATION_FAILED" }, 401, allowedOrigin);
        const verified = await verifyOperator(env, String(payload.accessToken), true);
        if (!verified) return json({ error: "OPERATOR_MFA_VERIFICATION_FAILED" }, 401, allowedOrigin);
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
      const code = knownError(message);
      return json({ error: code ?? "LICENSE_SERVICE_UNAVAILABLE" }, code ? 400 : 503, allowedOrigin);
    }
  },
};
