import { READ_EXPORT_CAPABILITIES, resolveLicenseCapabilities } from "./entitlements.ts";
import { renderOperatorPortal } from "./operator-portal.ts";

interface RateLimitBinding {
  limit(options: { key: string; delta?: number }): Promise<{ success: boolean }>;
}

export interface Env {
  SUPABASE_URL: string;
  SUPABASE_SERVICE_ROLE_KEY: string;
  PLATFORM_OPERATOR_EMAILS: string;
  CF_ACCESS_TEAM_DOMAIN?: string;
  CF_ACCESS_AUD?: string;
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

type AccessJwk = JsonWebKey & { kid: string };
type AccessKeyCache = { issuer: string; keys: AccessJwk[]; expiresAt: number };
let accessKeyCache: AccessKeyCache | null = null;

function accessIssuer(env: Env): string | null {
  const configured = env.CF_ACCESS_TEAM_DOMAIN?.trim();
  if (!configured) return null;
  try {
    const url = new URL(configured.includes("://") ? configured : "https://" + configured);
    if (url.protocol !== "https:" || !url.hostname.endsWith(".cloudflareaccess.com") ||
        url.pathname !== "/" || url.search || url.hash || url.username || url.password) return null;
    return url.origin;
  } catch {
    return null;
  }
}

function decodeJwtObject(segment: string): JsonObject | null {
  try {
    const parsed: unknown = JSON.parse(new TextDecoder().decode(fromB64(segment)));
    return isObject(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

async function loadAccessKeys(issuer: string, forceRefresh = false): Promise<AccessJwk[]> {
  if (!forceRefresh && accessKeyCache && accessKeyCache.issuer === issuer &&
      accessKeyCache.expiresAt > Date.now()) {
    return accessKeyCache.keys;
  }
  const response = await fetch(new URL("/cdn-cgi/access/certs", issuer).toString(), {
    headers: { accept: "application/json" },
  });
  if (!response.ok) return [];
  const payload: unknown = await response.json().catch(() => null);
  if (!isObject(payload) || !Array.isArray(payload.keys)) return [];
  const keys: AccessJwk[] = [];
  for (const candidate of payload.keys) {
    if (!isObject(candidate) || candidate.kty !== "RSA" ||
        typeof candidate.kid !== "string" ||
        (candidate.alg !== undefined && candidate.alg !== "RS256") ||
        (candidate.use !== undefined && candidate.use !== "sig")) continue;
    keys.push(candidate as unknown as JsonWebKey & { kid: string });
  }
  if (keys.length > 0) {
    accessKeyCache = { issuer, keys, expiresAt: Date.now() + 5 * 60 * 1000 };
  }
  return keys;
}

async function verifiedAccessEmail(request: Request, env: Env): Promise<string | null> {
  try {
    const issuer = accessIssuer(env);
    const audience = env.CF_ACCESS_AUD?.trim();
    const token = request.headers.get("cf-access-jwt-assertion")?.trim() ?? "";
    if (!issuer || !audience || !token || token.length > 16384) return null;

    const parts = token.split(".");
    if (parts.length !== 3 || parts.some((part) => !/^[A-Za-z0-9_-]+$/.test(part))) return null;
    const header = decodeJwtObject(parts[0]);
    const claims = decodeJwtObject(parts[1]);
    if (!header || !claims || header.alg !== "RS256" || typeof header.kid !== "string") return null;

    const now = Math.floor(Date.now() / 1000);
    const tokenAudiences = typeof claims.aud === "string"
      ? [claims.aud]
      : Array.isArray(claims.aud) ? claims.aud.filter((value): value is string => typeof value === "string") : [];
    if (claims.iss !== issuer || !tokenAudiences.includes(audience) ||
        typeof claims.exp !== "number" || !Number.isFinite(claims.exp) || claims.exp <= now ||
        typeof claims.iat !== "number" || !Number.isFinite(claims.iat) || claims.iat > now + 30 ||
        (claims.nbf !== undefined && (typeof claims.nbf !== "number" ||
          !Number.isFinite(claims.nbf) || claims.nbf > now + 30)) ||
        typeof claims.sub !== "string" || claims.sub.length < 1 || claims.sub.length > 256 ||
        typeof claims.email !== "string" || claims.email.trim().length < 3 || claims.email.length > 254) {
      return null;
    }

    let keys = await loadAccessKeys(issuer);
    let jwk = keys.find((candidate) => candidate.kid === header.kid);
    if (!jwk) {
      keys = await loadAccessKeys(issuer, true);
      jwk = keys.find((candidate) => candidate.kid === header.kid);
    }
    if (!jwk) return null;

    const publicKey = await crypto.subtle.importKey(
      "jwk",
      jwk,
      { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
      false,
      ["verify"],
    );
    const valid = await crypto.subtle.verify(
      { name: "RSASSA-PKCS1-v1_5" },
      publicKey,
      fromB64(parts[2]),
      new TextEncoder().encode(parts[0] + "." + parts[1]),
    );
    return valid ? claims.email.trim().toLowerCase() : null;
  } catch {
    // Fail closed if Access configuration, certificate retrieval, or signature
    // verification is unavailable. Never fall back to a caller-supplied header.
    return null;
  }
}

async function operatorEmail(request: Request, env: Env): Promise<string | null> {
  const email = await verifiedAccessEmail(request, env);
  if (!email) return null;
  const allowed = (typeof env.PLATFORM_OPERATOR_EMAILS === "string" ? env.PLATFORM_OPERATOR_EMAILS : "").split(",")
    .map((value) => value.trim().toLowerCase())
    .filter(Boolean);
  return allowed.includes(email) ? email : null;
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
    const allowedOrigin = env.ALLOWED_ORIGIN || "*";
    if (request.method === "OPTIONS") return json({}, 204, allowedOrigin);
    if (allowedOrigin !== "*" && origin && origin !== allowedOrigin) {
      return json({ error: "ORIGIN_NOT_ALLOWED" }, 403, allowedOrigin);
    }

    const url = new URL(request.url);
    try {
      if (request.method === "GET" && url.pathname === "/health") {
        return json({ status: "ok", service: "omnikes-license-api" }, 200, allowedOrigin);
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

      const email = await operatorEmail(request, env);
      if (url.pathname.startsWith("/operator/") && !email) {
        return json({ error: "OPERATOR_ACCESS_DENIED" }, 401, allowedOrigin);
      }
      const actor = email ?? "";

      if (request.method === "GET" && url.pathname === "/operator/") {
        const nonce = crypto.randomUUID().replace(/-/g, "");
        const contentSecurityPolicy = [
          "default-src 'none'",
          `script-src 'nonce-${nonce}'`,
          "style-src 'unsafe-inline'",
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
