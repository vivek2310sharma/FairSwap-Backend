// @vitest-environment node
import { describe, it, expect } from "vitest";
import {
  isDisposableLocalUrl,
  resolveSecretKey,
  resolvePublishableKey,
  resolveSupabaseKeys,
} from "../../supabase/functions/_shared/supabase-keys";

const makeJwt = (role: string): string => {
  const header = Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" })).toString("base64url");
  const payload = Buffer.from(JSON.stringify({ role, iss: "supabase" })).toString("base64url");
  return `${header}.${payload}.sig`;
};

describe("supabase-keys resolver", () => {
  it("resolves valid sb_secret_ and sb_publishable_ keys from runtime JSON dictionaries", () => {
    const env = {
      SUPABASE_URL: "https://wpppxlnbzqynvhpeuavd.supabase.co",
      SUPABASE_SECRET_KEYS: JSON.stringify({ default: "sb_secret_test_12345678" }),
      SUPABASE_PUBLISHABLE_KEYS: JSON.stringify({ default: "sb_publishable_test_12345678" }),
    };

    expect(resolveSecretKey(env)).toBe("sb_secret_test_12345678");
    expect(resolvePublishableKey(env)).toBe("sb_publishable_test_12345678");
    expect(resolveSupabaseKeys(env)).toEqual({
      serviceRoleKey: "sb_secret_test_12345678",
      anonKey: "sb_publishable_test_12345678",
    });
  });

  it("NEVER falls back to legacy credentials in hosted environments", () => {
    const env = {
      SUPABASE_URL: "https://kriuhwppxgxsyyrbjsau.supabase.co",
      SUPABASE_SERVICE_ROLE_KEY: makeJwt("service_role"),
      SUPABASE_ANON_KEY: makeJwt("anon"),
    };

    expect(() => resolveSecretKey(env)).toThrow(/CONFIGURATION_ERROR/);
    expect(() => resolvePublishableKey(env)).toThrow(/CONFIGURATION_ERROR/);
    expect(() => resolveSupabaseKeys(env)).toThrow(/CONFIGURATION_ERROR/);
  });

  it("fails closed when SUPABASE_SECRET_KEYS or SUPABASE_PUBLISHABLE_KEYS is malformed or missing default", () => {
    const base = "https://wpppxlnbzqynvhpeuavd.supabase.co";

    expect(() =>
      resolveSecretKey({ SUPABASE_URL: base, SUPABASE_SECRET_KEYS: "{bad-json" }),
    ).toThrow(/CONFIGURATION_ERROR/);
    expect(() =>
      resolveSecretKey({ SUPABASE_URL: base, SUPABASE_SECRET_KEYS: "[]" }),
    ).toThrow(/CONFIGURATION_ERROR/);
    expect(() =>
      resolveSecretKey({ SUPABASE_URL: base, SUPABASE_SECRET_KEYS: JSON.stringify({ other: "sb_secret_test_12345678" }) }),
    ).toThrow(/CONFIGURATION_ERROR/);
    expect(() =>
      resolvePublishableKey({ SUPABASE_URL: base, SUPABASE_PUBLISHABLE_KEYS: JSON.stringify({ default: "   " }) }),
    ).toThrow(/CONFIGURATION_ERROR/);
  });

  it("rejects wrong-role and malformed keys in runtime dictionaries", () => {
    const base = "https://wpppxlnbzqynvhpeuavd.supabase.co";

    // Wrong-role: publishable in secret dict, secret in publishable dict
    expect(() =>
      resolveSecretKey({
        SUPABASE_URL: base,
        SUPABASE_SECRET_KEYS: JSON.stringify({ default: "sb_publishable_test_12345678" }),
      }),
    ).toThrow(/CONFIGURATION_ERROR/);

    expect(() =>
      resolvePublishableKey({
        SUPABASE_URL: base,
        SUPABASE_PUBLISHABLE_KEYS: JSON.stringify({ default: "sb_secret_test_12345678" }),
      }),
    ).toThrow(/CONFIGURATION_ERROR/);

    // Legacy JWTs or malformed tokens inside dictionaries are rejected
    expect(() =>
      resolveSecretKey({
        SUPABASE_URL: base,
        SUPABASE_SECRET_KEYS: JSON.stringify({ default: makeJwt("service_role") }),
      }),
    ).toThrow(/CONFIGURATION_ERROR/);

    expect(() =>
      resolvePublishableKey({
        SUPABASE_URL: base,
        SUPABASE_PUBLISHABLE_KEYS: JSON.stringify({ default: "short" }),
      }),
    ).toThrow(/CONFIGURATION_ERROR/);
  });

  it("allows legacy fallback only for positively identified disposable local URLs", () => {
    expect(isDisposableLocalUrl("http://127.0.0.1:54321")).toBe(true);
    expect(isDisposableLocalUrl("http://localhost:54321")).toBe(true);
    expect(isDisposableLocalUrl("http://host.docker.internal:54321")).toBe(true);
    expect(isDisposableLocalUrl("http://kong:8000")).toBe(true);

    expect(isDisposableLocalUrl("https://wpppxlnbzqynvhpeuavd.supabase.co")).toBe(false);
    expect(isDisposableLocalUrl("http://example.com:54321")).toBe(false);
    expect(isDisposableLocalUrl("https://localhost:54321")).toBe(false);
    expect(isDisposableLocalUrl("")).toBe(false);
    expect(isDisposableLocalUrl(undefined)).toBe(false);

    const localEnv = {
      SUPABASE_URL: "http://127.0.0.1:54321",
      SUPABASE_SERVICE_ROLE_KEY: makeJwt("service_role"),
      SUPABASE_ANON_KEY: makeJwt("anon"),
    };
    expect(resolveSupabaseKeys(localEnv)).toEqual({
      serviceRoleKey: localEnv.SUPABASE_SERVICE_ROLE_KEY,
      anonKey: localEnv.SUPABASE_ANON_KEY,
    });

    // Non-local URL does not fall back to legacy keys
    expect(() =>
      resolveSecretKey({
        SUPABASE_URL: "http://example.com:54321",
        SUPABASE_SERVICE_ROLE_KEY: makeJwt("service_role"),
      }),
    ).toThrow(/CONFIGURATION_ERROR/);
  });

  it("rejects wrong-role legacy keys even in disposable local environments", () => {
    const url = "http://127.0.0.1:54321";

    expect(() =>
      resolveSecretKey({
        SUPABASE_URL: url,
        SUPABASE_SERVICE_ROLE_KEY: makeJwt("anon"),
      }),
    ).toThrow(/CONFIGURATION_ERROR/);

    expect(() =>
      resolvePublishableKey({
        SUPABASE_URL: url,
        SUPABASE_ANON_KEY: makeJwt("service_role"),
      }),
    ).toThrow(/CONFIGURATION_ERROR/);

    expect(() =>
      resolveSecretKey({
        SUPABASE_URL: url,
        SUPABASE_SERVICE_ROLE_KEY: "sb_publishable_wrong_role_123",
      }),
    ).toThrow(/CONFIGURATION_ERROR/);

    expect(() =>
      resolvePublishableKey({
        SUPABASE_URL: url,
        SUPABASE_ANON_KEY: "sb_secret_wrong_role_123",
      }),
    ).toThrow(/CONFIGURATION_ERROR/);
  });
});
