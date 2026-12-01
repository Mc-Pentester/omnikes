export interface Env {
  SUPABASE_URL: string;
  SUPABASE_SERVICE_ROLE_KEY: string;
  PLATFORM_OPERATOR_TOKEN: string;
  LICENSE_ED25519_PRIVATE_KEY_PKCS8: string;
  ALLOWED_ORIGIN?: string;
}

type LicenseRecord = {
  blocked?: boolean;
  reason?: string;
  installationId: string;
  organizationId: string;
  subscriptionId: string;
  planCode: string;
  subscriptionStatus: string;
  subscriptionExpiresAt: string | null;
  maxInstallations: number;
};

const json = (data: unknown, status = 200, origin = "*") =>
  new Response(JSON.stringify(data), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      "access-control-allow-origin": origin,
      "access-control-allow-methods": "GET,POST,OPTIONS",
      "access-control-allow-headers": "content-type,authorization",
      "vary": "Origin",
    },
  });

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

async function signLicense(env: Env, record: LicenseRecord) {
  const now = Math.floor(Date.now() / 1000);
  const subscriptionEnd = record.subscriptionExpiresAt
    ? Math.floor(new Date(record.subscriptionExpiresAt).getTime() / 1000)
    : now + 30 * 86400;
  const expiresAt = Math.min(subscriptionEnd, now + 30 * 86400);
  const offlineUntil = Math.min(expiresAt, now + 7 * 86400);
  const claims = {
    iss: "https://licenses.omnikes.com",
    aud: "omnikes-desktop",
    jti: crypto.randomUUID(),
    organizationId: record.organizationId,
    installationId: record.installationId,
    subscriptionId: record.subscriptionId,
    plan: record.planCode,
    status: record.subscriptionStatus,
    capabilities: record.planCode === "FREE"
      ? ["pos.basic", "read.export"]
      : ["pos.basic", "inventory", "reports", "read.export"],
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

async function supabaseRpc(env: Env, fn: string, body: unknown) {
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
  const payload = await response.json().catch(() => null) as any;
  if (!response.ok) {
    const message = typeof payload?.message === "string" ? payload.message : "DATABASE_REQUEST_FAILED";
    throw new Error(message);
  }
  return payload as LicenseRecord;
}

async function operatorFetch(env: Env, path: string, init: RequestInit = {}) {
  return fetch(env.SUPABASE_URL.replace(/\/$/, "") + "/rest/v1/" + path, {
    ...init,
    headers: {
      apikey: env.SUPABASE_SERVICE_ROLE_KEY,
      authorization: "Bearer " + env.SUPABASE_SERVICE_ROLE_KEY,
      "content-type": "application/json",
      prefer: "return=representation",
      ...init.headers,
    },
  });
}

function safeEqual(a: string, b: string) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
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
        const body = await request.json() as Record<string, unknown>;
        const code = typeof body.activationCode === "string" ? body.activationCode.trim() : "";
        const installationId = typeof body.installationId === "string" ? body.installationId.trim() : "";
        const fingerprint = typeof body.fingerprint === "string" ? body.fingerprint.trim() : "";
        const installationSecret = typeof body.installationSecret === "string"
          ? body.installationSecret.trim()
          : "";
        const version = typeof body.appVersion === "string" ? body.appVersion : "";
        if (!/^[A-Z0-9-]{20,80}$/.test(code) ||
            !/^[A-Za-z0-9-]{20,80}$/.test(installationId) ||
            fingerprint.length < 16 || fingerprint.length > 512 ||
            !/^[A-Za-z0-9_-]{40,100}$/.test(installationSecret)) {
          return json({ error: "INVALID_ACTIVATION_REQUEST" }, 400, allowedOrigin);
        }
        const record = await supabaseRpc(env, "license_activate_installation", {
          p_code_hash: await sha256(code),
          p_installation_key: installationId,
          p_fingerprint_hash: await sha256(fingerprint),
          p_installation_secret_hash: await sha256(installationSecret),
          p_app_version: version.slice(0, 64),
        }) as LicenseRecord;
        const signed = await signLicense(env, record);
        return json({ license: signed.token, claims: signed.claims }, 200, allowedOrigin);
      }

      const heartbeat = url.pathname.match(/^\/v1\/installations\/([A-Za-z0-9-]{20,80})\/heartbeat$/);
      if (request.method === "POST" && heartbeat) {
        const body = await request.json().catch(() => null) as Record<string, unknown> | null;
        const installationSecret = typeof body?.installationSecret === "string"
          ? body.installationSecret.trim()
          : "";
        if (!/^[A-Za-z0-9_-]{40,100}$/.test(installationSecret)) {
          return json({ error: "INVALID_HEARTBEAT_REQUEST" }, 400, allowedOrigin);
        }
        const record = await supabaseRpc(env, "license_get_heartbeat", {
          p_installation_key: heartbeat[1],
          p_installation_secret_hash: await sha256(installationSecret),
        }) as LicenseRecord;
        if (record.blocked) {
          return json({ error: record.reason ?? "LICENSE_NOT_ACTIVE" }, 403, allowedOrigin);
        }
        const signed = await signLicense(env, record);
        return json({ license: signed.token, claims: signed.claims }, 200, allowedOrigin);
      }

      if (request.method === "POST" && url.pathname === "/operator/activation-codes") {
        const auth = request.headers.get("authorization") ?? "";
        const supplied = auth.startsWith("Bearer ") ? auth.slice(7) : "";
        if (!env.PLATFORM_OPERATOR_TOKEN || !safeEqual(supplied, env.PLATFORM_OPERATOR_TOKEN)) {
          return json({ error: "UNAUTHORIZED" }, 401, allowedOrigin);
        }
        const body = await request.json() as Record<string, unknown>;
        const organizationId = typeof body.organizationId === "string" ? body.organizationId : "";
        const expiresAt = typeof body.expiresAt === "string" ? body.expiresAt : "";
        const operatorId = typeof body.operatorId === "string" ? body.operatorId.trim() : "";
        if (!/^[0-9a-f-]{36}$/i.test(organizationId) ||
            !Number.isFinite(Date.parse(expiresAt)) || Date.parse(expiresAt) <= Date.now() ||
            !operatorId || operatorId.length > 120) {
          return json({ error: "INVALID_CODE_REQUEST" }, 400, allowedOrigin);
        }
        const rawCode = Array.from(crypto.getRandomValues(new Uint8Array(24)))
          .map((b) => b.toString(16).padStart(2, "0")).join("").toUpperCase();
        const code = rawCode.match(/.{1,8}/g)!.join("-");
        const inserted = await operatorFetch(env, "license_activation_codes", {
          method: "POST",
          body: JSON.stringify({
            code_hash: await sha256(code),
            organization_id: organizationId,
            expires_at: expiresAt,
            created_by_operator: operatorId,
          }),
        });
        if (!inserted.ok) throw new Error("ACTIVATION_CODE_CREATE_FAILED");
        const event = await operatorFetch(env, "license_events", {
          method: "POST",
          body: JSON.stringify({
            organization_id: organizationId,
            event_type: "ACTIVATION_CODE_ISSUED",
            actor_type: "OPERATOR",
            actor_id: operatorId,
            metadata: { expiresAt },
          }),
        });
        if (!event.ok) throw new Error("AUDIT_EVENT_CREATE_FAILED");
        return json({ activationCode: code, expiresAt }, 201, allowedOrigin);
      }

      return json({ error: "NOT_FOUND" }, 404, allowedOrigin);
    } catch (error) {
      const message = error instanceof Error ? error.message : "INTERNAL_ERROR";
      const known = [
        "ACTIVATION_CODE_INVALID", "SUBSCRIPTION_NOT_ACTIVE",
        "INSTALLATION_LIMIT_REACHED", "INSTALLATION_NOT_ACTIVE",
        "INSTALLATION_ID_CONFLICT", "INSTALLATION_SECRET_CONFLICT",
        "ACTIVATION_CODE_ALREADY_REDEEMED", "INSTALLATION_NOT_FOUND",
        "INSTALLATION_AUTH_FAILED", "INVALID_ACTIVATION_REQUEST",
      ];
      const code = known.find((item) => message.includes(item));
      return json({ error: code ?? "LICENSE_SERVICE_UNAVAILABLE" }, code ? 403 : 503, allowedOrigin);
    }
  },
};
