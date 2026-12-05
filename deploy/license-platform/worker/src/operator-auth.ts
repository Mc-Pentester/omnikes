import type { Env } from "./index.ts";

type JsonObject = Record<string, unknown>;

function isObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function decodeClaims(token: string): JsonObject | null {
  try {
    const parts = token.split(".");
    if (parts.length !== 3 || !/^[A-Za-z0-9_-]+$/.test(parts[1])) return null;
    const normalized = parts[1].replace(/-/g, "+").replace(/_/g, "/");
    const raw = atob(normalized + "=".repeat((4 - normalized.length % 4) % 4));
    const parsed: unknown = JSON.parse(raw);
    return isObject(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

export function readBearer(request: Request): string {
  const match = (request.headers.get("authorization") ?? "").trim().match(/^Bearer\s+(.+)$/i);
  return match?.[1]?.trim() ?? "";
}

export function operatorAllowedEmails(env: Env): string[] {
  return (env.PLATFORM_OPERATOR_EMAILS ?? "").split(",")
    .map((value) => value.trim().toLowerCase()).filter(Boolean);
}

export function getAal(token: string): "aal1" | "aal2" {
  return decodeClaims(token)?.aal === "aal2" ? "aal2" : "aal1";
}

export async function authRequest(
  env: Env,
  path: string,
  init: RequestInit,
  accessToken?: string,
): Promise<Response> {
  const headers = new Headers(init.headers ?? {});
  headers.set("apikey", env.SUPABASE_PUBLISHABLE_KEY);
  headers.set("content-type", "application/json");
  if (accessToken) headers.set("authorization", "Bearer " + accessToken);
  return fetch(env.SUPABASE_URL.replace(/\/$/, "") + "/auth/v1/" + path, { ...init, headers });
}

export async function verifyOperator(
  env: Env,
  accessToken: string,
  requireAal2 = true,
): Promise<{ id: string; email: string } | null> {
  if (!accessToken || accessToken.length > 16384) return null;
  const claims = decodeClaims(accessToken);
  if (!claims || typeof claims.exp !== "number" || claims.exp <= Math.floor(Date.now() / 1000)) return null;
  if (requireAal2 && claims.aal !== "aal2") return null;
  try {
    const response = await authRequest(env, "user", { method: "GET" }, accessToken);
    if (!response.ok) return null;
    const user: unknown = await response.json();
    if (!isObject(user) || typeof user.id !== "string" || typeof user.email !== "string" ||
        user.is_anonymous === true ||
        !(typeof user.email_confirmed_at === "string" || typeof user.confirmed_at === "string")) return null;
    const email = user.email.trim().toLowerCase();
    if (!operatorAllowedEmails(env).includes(email)) return null;
    return { id: user.id, email };
  } catch {
    return null;
  }
}

export function readSession(value: unknown): JsonObject | null {
  if (!isObject(value) || typeof value.access_token !== "string" ||
      typeof value.refresh_token !== "string" || typeof value.token_type !== "string") return null;
  return {
    accessToken: value.access_token,
    refreshToken: value.refresh_token,
    tokenType: value.token_type,
    expiresIn: typeof value.expires_in === "number" ? value.expires_in : null,
  };
}
