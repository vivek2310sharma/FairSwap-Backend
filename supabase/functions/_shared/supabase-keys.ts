/**
 * supabase/functions/_shared/supabase-keys.ts
 *
 * Resolves and validates Supabase API keys from the current runtime:
 *
 *   Hosted Edge Functions → SUPABASE_SECRET_KEYS / SUPABASE_PUBLISHABLE_KEYS
 *                           (JSON dictionaries injected by Supabase, keyed by name;
 *                            the platform default lives under "default").
 *                           Hosted environments NEVER fall back to legacy keys.
 *
 *   Disposable local env  → Positively identified local URLs (http://127.0.0.1,
 *                           http://localhost, http://host.docker.internal, http://kong)
 *                           may fall back to legacy SUPABASE_SERVICE_ROLE_KEY /
 *                           SUPABASE_ANON_KEY when the JSON dictionaries are absent.
 *
 * Secret and publishable key formats are validated independently; empty,
 * malformed, and wrong-role keys are rejected fail-closed.
 */

const SECRET_KEY_PATTERN = /^sb_secret_[A-Za-z0-9_-]{8,}$/;
const PUBLISHABLE_KEY_PATTERN = /^sb_publishable_[A-Za-z0-9_-]{8,}$/;

const LOCAL_HOSTNAMES = new Set([
  "127.0.0.1",
  "localhost",
  "::1",
  "[::1]",
  "host.docker.internal",
  "kong",
]);

/**
 * Positively identifies a disposable local Supabase runtime URL.
 * Hosted URLs, empty URLs, and unknown hosts return false.
 */
export function isDisposableLocalUrl(rawUrl: string | undefined): boolean {
  if (!rawUrl || rawUrl.trim().length === 0) return false;
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    return false;
  }
  if (parsed.protocol !== "http:") return false;
  const host = parsed.hostname.toLowerCase();
  return LOCAL_HOSTNAMES.has(host) || host.startsWith("supabase_kong_");
}

function parseDictionary(raw: string): Record<string, unknown> | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return null;
  }
  return parsed as Record<string, unknown>;
}

function extractJwtRole(token: string): string | null {
  const parts = token.split(".");
  if (parts.length !== 3) return null;
  try {
    const b64 = parts[1].replace(/-/g, "+").replace(/_/g, "/");
    const padded = b64 + "=".repeat((4 - (b64.length % 4)) % 4);
    const json = atob(padded);
    const payload = JSON.parse(json) as Record<string, unknown>;
    return typeof payload.role === "string" ? payload.role : null;
  } catch {
    return null;
  }
}

function isValidSecretKey(key: string): boolean {
  return SECRET_KEY_PATTERN.test(key);
}

function isValidPublishableKey(key: string): boolean {
  return PUBLISHABLE_KEY_PATTERN.test(key);
}

function isValidLegacyLocalKey(
  key: string,
  expectedRole: "service_role" | "anon",
): boolean {
  if (key.length === 0 || /\s/.test(key)) return false;
  if (expectedRole === "service_role") {
    if (key.startsWith("sb_publishable_")) return false;
    const jwtRole = extractJwtRole(key);
    if (jwtRole !== null && jwtRole !== "service_role") return false;
    return true;
  }
  if (key.startsWith("sb_secret_")) return false;
  const jwtRole = extractJwtRole(key);
  if (jwtRole !== null && jwtRole !== "anon") return false;
  return true;
}

export interface ResolvedKeys {
  serviceRoleKey: string;
  anonKey: string;
}

/**
 * Resolves both the service-role (secret) and anon (publishable) keys.
 *
 * @throws {Error} when configuration is missing, malformed, or fails validation.
 */
export function resolveSupabaseKeys(
  env: Record<string, string | undefined>,
): ResolvedKeys {
  const serviceRoleKey = resolveSecretKey(env);
  const anonKey = resolvePublishableKey(env);
  return { serviceRoleKey, anonKey };
}

/**
 * Resolves only the service-role (secret) key.
 *
 * @throws {Error} when SUPABASE_SECRET_KEYS is missing/invalid in non-local
 *                 environments, or when the selected key fails format/role validation.
 */
export function resolveSecretKey(
  env: Record<string, string | undefined>,
): string {
  const rawDict = env["SUPABASE_SECRET_KEYS"];
  if (rawDict !== undefined && rawDict.trim().length > 0) {
    const dict = parseDictionary(rawDict);
    const rawKey = dict?.["default"];
    const key = typeof rawKey === "string" ? rawKey.trim() : "";
    if (!key || !isValidSecretKey(key)) {
      throw new Error(
        "CONFIGURATION_ERROR: SUPABASE_SECRET_KEYS is invalid, missing 'default', or contains an invalid/wrong-role secret key.",
      );
    }
    return key;
  }

  if (isDisposableLocalUrl(env["SUPABASE_URL"])) {
    const legacy = env["SUPABASE_SERVICE_ROLE_KEY"]?.trim() ?? "";
    if (isValidLegacyLocalKey(legacy, "service_role")) {
      return legacy;
    }
  }

  throw new Error(
    "CONFIGURATION_ERROR: Missing or invalid SUPABASE_SECRET_KEYS configuration.",
  );
}

/**
 * Resolves only the anon (publishable) key.
 *
 * @throws {Error} when SUPABASE_PUBLISHABLE_KEYS is missing/invalid in non-local
 *                 environments, or when the selected key fails format/role validation.
 */
export function resolvePublishableKey(
  env: Record<string, string | undefined>,
): string {
  const rawDict = env["SUPABASE_PUBLISHABLE_KEYS"];
  if (rawDict !== undefined && rawDict.trim().length > 0) {
    const dict = parseDictionary(rawDict);
    const rawKey = dict?.["default"];
    const key = typeof rawKey === "string" ? rawKey.trim() : "";
    if (!key || !isValidPublishableKey(key)) {
      throw new Error(
        "CONFIGURATION_ERROR: SUPABASE_PUBLISHABLE_KEYS is invalid, missing 'default', or contains an invalid/wrong-role publishable key.",
      );
    }
    return key;
  }

  if (isDisposableLocalUrl(env["SUPABASE_URL"])) {
    const legacy = env["SUPABASE_ANON_KEY"]?.trim() ?? "";
    if (isValidLegacyLocalKey(legacy, "anon")) {
      return legacy;
    }
  }

  throw new Error(
    "CONFIGURATION_ERROR: Missing or invalid SUPABASE_PUBLISHABLE_KEYS configuration.",
  );
}
