import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import {
  buildOpenAiModerationPlan,
  COMPACT_SINGLE_PHOTO_MAX_TEXT_TOKENS,
  CONSERVATIVE_IMAGE_TOKENS,
  estimateTextTokensConservative,
  evaluateOpenAiModeration,
  MAX_OPENAI_IMAGE_BYTES,
  MAX_TEXT_CHARS_PER_CHUNK,
  parseOpenAiDurationSeconds,
  parseRetryAfterSeconds,
  resolveCooldownSeconds,
  sanitizeToken,
  splitTextForModeration,
  type ModerationMediaInput,
} from "../../supabase/functions/_shared/openai-moderation-adapter";
import { processClaimedModerationJob } from "../../supabase/functions/_shared/azure-moderation-worker";

const hoisted = vi.hoisted(() => ({
  mockCreateClient: vi.fn(),
}));

vi.mock("@supabase/supabase-js", () => ({
  createClient: hoisted.mockCreateClient,
}));

import { processListingModerationHandler } from "../../supabase/functions/process-listing-moderation/index";

function makeMedia(count: number, byteLength = 250_000): ModerationMediaInput[] {
  return Array.from({ length: count }, (_, idx) => ({
    id: `00000000-0000-4000-8000-${String(idx + 1).padStart(12, "0")}`,
    originalStoragePath: `listings/photo-${idx + 1}.jpg`,
    scopedSignedUrl: `https://wpppxlnbzqynvhpeuavd.supabase.co/storage/v1/object/sign/listing-originals/photo-${idx + 1}.jpg?token=signed-secret-${idx}`,
    mediaSha256: `${String(idx + 1).repeat(64)}`.slice(0, 64),
    byteLength,
  }));
}

describe("OpenAI moderation adapter budgeting & diagnostics (#229)", () => {
  it("plans compact single-photo check when text is small and no prior split progress exists", () => {
    const media = makeMedia(1);
    const plan = buildOpenAiModerationPlan({
      title: "Sony WH-1000XM5 Headphones",
      description: "Like new with box and original cable.",
      media,
    });

    expect(plan.invalidMediaErrors).toEqual([]);
    expect(plan.inputDigest).toMatch(/^[a-f0-9]{64}$/);
    expect(plan.tasks).toHaveLength(1);
    expect(plan.tasks[0]?.itemKey).toBe("combined_0");
    expect(plan.tasks[0]?.itemType).toBe("combined");
    expect(plan.tasks[0]?.estimatedTokens).toBeLessThanOrEqual(
      COMPACT_SINGLE_PHOTO_MAX_TEXT_TOKENS + CONSERVATIVE_IMAGE_TOKENS
    );

    // When resuming after split progress was started, preserves text_0 + image_0 split layout
    const splitPlan = buildOpenAiModerationPlan({
      title: "Sony WH-1000XM5 Headphones",
      description: "Like new with box and original cable.",
      media,
      hasExistingProgress: true,
    });
    expect(splitPlan.inputDigest).toBe(plan.inputDigest);
    expect(splitPlan.tasks.map((t) => t.itemKey)).toEqual(["text_0", "image_0"]);
  });

  it("splits multi-photo listings and oversized text into bounded tasks without exceeding 4,000 TPM per request", () => {
    const media = makeMedia(4);
    const longDescription = "Valid item details for testing multi chunk moderation. ".repeat(220);
    expect(longDescription.length).toBeGreaterThan(MAX_TEXT_CHARS_PER_CHUNK * 2);

    const chunks = splitTextForModeration(longDescription);
    expect(chunks.length).toBeGreaterThanOrEqual(3);
    for (const chunk of chunks) {
      expect(chunk.length).toBeLessThanOrEqual(MAX_TEXT_CHARS_PER_CHUNK);
    }

    const plan = buildOpenAiModerationPlan({
      title: "Camera Bundle",
      description: longDescription,
      media,
    });

    const textTasks = plan.tasks.filter((t) => t.itemType === "text");
    const imageTasks = plan.tasks.filter((t) => t.itemType === "image");
    expect(textTasks.length).toBeGreaterThanOrEqual(3);
    expect(imageTasks.map((t) => t.itemKey)).toEqual(["image_0", "image_1", "image_2", "image_3"]);
    for (const task of plan.tasks) {
      expect(task.estimatedTokens).toBeLessThanOrEqual(2000);
      expect(task.itemSha256).toMatch(/^[a-f0-9]{64}$/);
    }
  });

  it("rejects empty or oversized images fail-closed during plan construction", () => {
    const media = [
      ...makeMedia(1, 0),
      {
        ...makeMedia(1, MAX_OPENAI_IMAGE_BYTES + 1)[0]!,
        id: "00000000-0000-4000-8000-000000000002",
      },
    ];
    const plan = buildOpenAiModerationPlan({
      title: "Test",
      description: "Test",
      media,
    });
    expect(plan.invalidMediaErrors).toEqual([
      {
        mediaId: "00000000-0000-4000-8000-000000000001",
        reason: "OPENAI_IMAGE_EMPTY",
        byteLength: 0,
      },
      {
        mediaId: "00000000-0000-4000-8000-000000000002",
        reason: "OPENAI_IMAGE_TOO_LARGE",
        byteLength: MAX_OPENAI_IMAGE_BYTES + 1,
      },
    ]);
  });

  it("parses OpenAI rate-limit reset durations, Retry-After headers, and sanitizes error tokens", () => {
    expect(parseOpenAiDurationSeconds("12s")).toBe(12);
    expect(parseOpenAiDurationSeconds("500ms")).toBe(1);
    expect(parseOpenAiDurationSeconds("0ms")).toBe(0);
    expect(parseOpenAiDurationSeconds("1m30s")).toBe(90);
    expect(parseOpenAiDurationSeconds("2m")).toBe(120);
    expect(parseOpenAiDurationSeconds("45")).toBe(45);
    expect(parseOpenAiDurationSeconds("garbage")).toBeUndefined();

    expect(parseRetryAfterSeconds(new Headers({ "retry-after-ms": "2300" }))).toBe(3);
    expect(parseRetryAfterSeconds(new Headers({ "retry-after": "19" }))).toBe(19);
    const now = Date.parse("2026-12-08T18:00:00.000Z");
    expect(
      parseRetryAfterSeconds(
        new Headers({ "retry-after": "Tue, 08 Dec 2026 18:00:42 GMT" }),
        now
      )
    ).toBe(42);

    const sanitized = sanitizeToken("rate_limit_exceeded https://secret.example.com?token=abc\nmore");
    expect(sanitized).toMatch(/^[A-Za-z0-9_.:-]{1,64}$/);
    expect(sanitized).not.toContain(" ");
    expect(sanitized).not.toContain("\n");
  });

  it("captures sanitized HTTP 429, insufficient_quota, timeout, and malformed JSON diagnostics without leaking secrets", async () => {
    const res429 = await evaluateOpenAiModeration({
      text: "Check me",
      apiKey: "sk-secret-key-never-logged",
      fetcher: async () =>
        new Response(
          JSON.stringify({
            error: {
              message: "Rate limit reached for https://signed-url-secret",
              type: "tokens",
              code: "rate_limit_exceeded",
            },
          }),
          {
            status: 429,
            headers: {
              "retry-after": "17",
              "x-ratelimit-reset-tokens": "1m5s",
              "x-ratelimit-remaining-tokens": "0",
              "x-request-id": "req_12345",
              "openai-processing-ms": "24",
            },
          }
        ),
    });

    expect(res429.completed).toBe(false);
    expect(res429.error).toBe("OPENAI_HTTP_429");
    expect(res429.diagnostics).toMatchObject({
      httpStatus: 429,
      errorCode: "OPENAI_HTTP_429",
      providerErrorCode: "rate_limit_exceeded",
      providerErrorType: "tokens",
      requestId: "req_12345",
      processingMs: 24,
      retryAfterSeconds: 17,
      rateLimitResetTokensSeconds: 65,
      rateLimitRemainingTokens: 0,
      rateLimited: true,
      retryable: true,
    });
    expect(JSON.stringify(res429)).not.toContain("signed-url-secret");
    expect(JSON.stringify(res429)).not.toContain("sk-secret-key");

    const resHardQuota = await evaluateOpenAiModeration({
      text: "Check me",
      apiKey: "sk-secret",
      fetcher: async () =>
        new Response(
          JSON.stringify({
            error: {
              message: "You exceeded your current quota",
              type: "insufficient_quota",
              code: "insufficient_quota",
            },
          }),
          { status: 429 }
        ),
    });
    expect(resHardQuota.diagnostics.rateLimited).toBe(false);
    expect(resHardQuota.diagnostics.retryable).toBe(false);
    expect(resHardQuota.diagnostics.providerErrorCode).toBe("insufficient_quota");

    const resTimeout = await evaluateOpenAiModeration({
      text: "Check me",
      apiKey: "sk-secret",
      fetcher: async () => {
        const err = new Error("Request timed out");
        err.name = "TimeoutError";
        throw err;
      },
    });
    expect(resTimeout.completed).toBe(false);
    expect(resTimeout.error).toBe("OPENAI_TIMEOUT");
    expect(resTimeout.diagnostics.retryable).toBe(true);

    const resBadJson = await evaluateOpenAiModeration({
      text: "Check me",
      apiKey: "sk-secret",
      fetcher: async () => new Response("not-json", { status: 200 }),
    });
    expect(resBadJson.completed).toBe(false);
    expect(resBadJson.error).toBe("OPENAI_INVALID_JSON_RESPONSE");
    expect(resBadJson.diagnostics.retryable).toBe(false);
  });

  it("uses conservative non-ASCII token estimates and isolates up to 8 photos into single-image tasks", () => {
    const asciiText = "a".repeat(300);
    const nonAsciiText = "हिन्दी".repeat(50);
    expect(estimateTextTokensConservative(asciiText)).toBeGreaterThanOrEqual(152);
    expect(estimateTextTokensConservative(nonAsciiText)).toBeGreaterThan(estimateTextTokensConservative(asciiText));

    const media = makeMedia(8);
    const plan = buildOpenAiModerationPlan({
      title: "Vintage Camera Collection",
      description: "Full 8 photo set with accessories included.",
      media,
    });

    const textTasks = plan.tasks.filter((t) => t.itemType === "text");
    const imageTasks = plan.tasks.filter((t) => t.itemType === "image");
    expect(plan.tasks.some((t) => t.itemType === "combined")).toBe(false);
    expect(textTasks).toHaveLength(1);
    expect(imageTasks).toHaveLength(8);
    for (let i = 0; i < 8; i++) {
      expect(imageTasks[i]?.itemKey).toBe(`image_${i}`);
      expect(imageTasks[i]?.imageUrls).toHaveLength(1);
      expect(imageTasks[i]?.estimatedTokens).toBe(CONSERVATIVE_IMAGE_TOKENS);
    }
  });

  it("handles 200 OK with missing rate-limit headers cleanly and resolves proactive cooldowns from remaining/reset headers", async () => {
    const resNoHeaders = await evaluateOpenAiModeration({
      text: "Check me",
      apiKey: "sk-test",
      fetcher: async () =>
        new Response(
          JSON.stringify({
            id: "modr-ok-no-headers",
            model: "omni-moderation-latest",
            results: [{ flagged: false, categories: {}, category_scores: {} }],
          }),
          { status: 200 }
        ),
    });

    expect(resNoHeaders.completed).toBe(true);
    expect(resNoHeaders.flagged).toBe(false);
    expect(resolveCooldownSeconds(resNoHeaders.diagnostics, CONSERVATIVE_IMAGE_TOKENS)).toBeNull();

    const resLowTokens = await evaluateOpenAiModeration({
      text: "Check me",
      apiKey: "sk-test",
      fetcher: async () =>
        new Response(
          JSON.stringify({
            id: "modr-ok-low-tokens",
            model: "omni-moderation-latest",
            results: [{ flagged: false, categories: {}, category_scores: {} }],
          }),
          {
            status: 200,
            headers: {
              "x-ratelimit-remaining-tokens": "900",
              "x-ratelimit-reset-tokens": "14s",
              "x-ratelimit-remaining-requests": "5",
            },
          }
        ),
    });
    expect(resolveCooldownSeconds(resLowTokens.diagnostics, CONSERVATIVE_IMAGE_TOKENS)).toBe(14);
    expect(resolveCooldownSeconds(resLowTokens.diagnostics, 300)).toBeNull();

    const resZeroRequests = await evaluateOpenAiModeration({
      text: "Check me",
      apiKey: "sk-test",
      fetcher: async () =>
        new Response(
          JSON.stringify({
            id: "modr-ok-zero-rpm",
            model: "omni-moderation-latest",
            results: [{ flagged: false, categories: {}, category_scores: {} }],
          }),
          {
            status: 200,
            headers: {
              "x-ratelimit-remaining-tokens": "3500",
              "x-ratelimit-remaining-requests": "0",
              "x-ratelimit-reset-requests": "8s",
            },
          }
        ),
    });
    expect(resolveCooldownSeconds(resZeroRequests.diagnostics, CONSERVATIVE_IMAGE_TOKENS)).toBe(8);
  });
});

describe("Moderation worker OpenAI budget, resume, lease renewal & batch deferral (#229)", () => {
  const baseJob = {
    request_id: "11111111-1111-4111-8111-111111111111",
    listing_id: "22222222-2222-4222-8222-222222222222",
    listing_revision: 3,
    generation_id: "33333333-3333-4333-8333-333333333333",
    claim_token: "44444444-4444-4444-8444-444444444444",
    attempt_count: 1,
    title: "Used DSLR Camera",
    description: "Clean sensor, shutter count 12k, local pickup.",
  };

  let savedFetch: typeof globalThis.fetch;

  beforeEach(() => {
    savedFetch = globalThis.fetch;
  });

  afterEach(() => {
    globalThis.fetch = savedFetch;
    hoisted.mockCreateClient.mockReset();
    delete process.env.SUPABASE_URL;
    delete process.env.SUPABASE_SECRET_KEYS;
    delete process.env.SUPABASE_SERVICE_ROLE_KEY;
    delete process.env.OPENAI_API_KEY;
    delete process.env.OPENAI_TPM_LIMIT;
    delete process.env.OPENAI_RPM_LIMIT;
  });

  function createWorkerSupabaseMock(options: {
    mediaCount: number;
    rpcHandler: (fn: string, params: Record<string, unknown>) => Promise<{ data?: unknown; error: { message: string } | null }>;
  }) {
    const mediaRows = Array.from({ length: options.mediaCount }, (_, idx) => ({
      id: `55555555-5555-4555-8555-${String(idx + 1).padStart(12, "0")}`,
      original_storage_path: `listings/photo-${idx + 1}.jpg`,
      processing_status: "ready",
    }));

    return {
      from: vi.fn().mockImplementation((table: string) => {
        if (table === "listings") {
          return {
            select: vi.fn().mockReturnValue({
              eq: vi.fn().mockResolvedValue({
                data: {
                  category_id: "77777777-7777-4777-8777-777777777777",
                  categories: { slug: "cameras" },
                },
                error: null,
              }),
            }),
          };
        }
        return {
          select: vi.fn().mockReturnValue({
            eq: vi.fn().mockReturnValue({
              order: vi.fn().mockResolvedValue({ data: mediaRows, error: null }),
            }),
          }),
        };
      }),
      storage: {
        from: vi.fn().mockReturnValue({
          download: vi.fn().mockImplementation((path: string) =>
            Promise.resolve({
              data: {
                arrayBuffer: () =>
                  Promise.resolve(new TextEncoder().encode(`image-bytes:${path}`).buffer),
              },
              error: null,
            })
          ),
          createSignedUrl: vi.fn().mockImplementation((path: string) =>
            Promise.resolve({
              data: {
                signedUrl: `https://wpppxlnbzqynvhpeuavd.supabase.co/storage/v1/object/sign/listing-originals/${path}?token=top-secret`,
              },
              error: null,
            })
          ),
        }),
      },
      rpc: vi.fn().mockImplementation(options.rpcHandler),
    } as any;
  }

  it("defers on TPM exhaustion after saving partial progress and preserves prior flags on resume", async () => {
    const storedProgress = new Map<string, Record<string, unknown>>();
    let budgetCallsRun1 = 0;

    const mockSupabase1 = createWorkerSupabaseMock({
      mediaCount: 3,
      rpcHandler: async (fn, params) => {
        if (fn === "load_openai_moderation_progress") {
          return { data: { items: Array.from(storedProgress.values()), budget_defer_count: 0 }, error: null };
        }
        if (fn === "acquire_openai_moderation_budget") {
          budgetCallsRun1++;
          if (budgetCallsRun1 <= 2) {
            return { data: { allowed: true, reservation_id: `res-${budgetCallsRun1}` }, error: null };
          }
          return {
            data: {
              allowed: false,
              reason: "OPENAI_TPM_BUDGET_EXHAUSTED",
              wait_until: "2026-12-08T18:01:05.000Z",
            },
            error: null,
          };
        }
        if (fn === "complete_openai_moderation_budget") {
          return { data: { ok: true }, error: null };
        }
        if (fn === "save_openai_moderation_subcheck") {
          storedProgress.set(String(params.p_item_key), {
            item_key: params.p_item_key,
            item_type: params.p_item_type,
            item_sha256: params.p_item_sha256,
            model: params.p_model,
            completed: params.p_completed,
            flagged: params.p_flagged,
            flags: params.p_flags,
            diagnostics: params.p_diagnostics,
          });
          return { data: { ok: true }, error: null };
        }
        if (fn === "defer_moderation_request_for_budget") {
          return {
            data: {
              deferred: true,
              status: "retry",
              next_attempt_at: params.p_next_attempt_at,
              reason: params.p_reason,
            },
            error: null,
          };
        }
        throw new Error(`Unexpected RPC on deferred run: ${fn}`);
      },
    });

    let openAiCallsRun1 = 0;
    globalThis.fetch = vi.fn().mockImplementation(async () => {
      openAiCallsRun1++;
      // Call 1 (text_0): clean; Call 2 (image_0): flagged for violence!
      const flagged = openAiCallsRun1 === 2;
      return new Response(
        JSON.stringify({
          id: `modr-${openAiCallsRun1}`,
          model: "omni-moderation-latest",
          results: [
            {
              flagged,
              categories: { violence: flagged },
              category_scores: { violence: flagged ? 0.91 : 0.01 },
            },
          ],
        }),
        { status: 200 }
      );
    });

    const res1 = await processClaimedModerationJob(baseJob, mockSupabase1, {
      mode: "baseline",
      openAiApiKey: "sk-test-1234",
      openAiTpmLimit: 4000,
    });

    expect(res1).toEqual({
      success: true,
      decision: "deferred_for_budget",
      deferred: true,
      nextAttemptAt: "2026-12-08T18:01:05.000Z",
      reason: "OPENAI_TPM_BUDGET_EXHAUSTED",
    });
    expect(openAiCallsRun1).toBe(2);
    expect(storedProgress.size).toBe(2);
    expect(mockSupabase1.rpc).not.toHaveBeenCalledWith("impl_finalize_moderation_result", expect.anything());

    // Run 2 resumes from storedProgress: text_0 and image_0 are skipped; only image_1 and image_2 hit OpenAI
    const mockSupabase2 = createWorkerSupabaseMock({
      mediaCount: 3,
      rpcHandler: async (fn, params) => {
        if (fn === "load_openai_moderation_progress") {
          return { data: { items: Array.from(storedProgress.values()), budget_defer_count: 1 }, error: null };
        }
        if (fn === "acquire_openai_moderation_budget") {
          return { data: { allowed: true, reservation_id: `res-resume-${params.p_estimated_tokens}` }, error: null };
        }
        if (fn === "complete_openai_moderation_budget" || fn === "save_openai_moderation_subcheck") {
          return { data: { ok: true }, error: null };
        }
        if (fn === "register_moderation_scan_receipt") {
          return { data: { ok: true }, error: null };
        }
        if (fn === "impl_finalize_moderation_result") {
          return { data: { decision: "routed_to_admin" }, error: null };
        }
        throw new Error(`Unexpected RPC on resume run: ${fn}`);
      },
    });

    let openAiCallsRun2 = 0;
    globalThis.fetch = vi.fn().mockImplementation(async () => {
      openAiCallsRun2++;
      return new Response(
        JSON.stringify({
          id: `modr-resume-${openAiCallsRun2}`,
          model: "omni-moderation-latest",
          results: [{ flagged: false, categories: { violence: false }, category_scores: { violence: 0.01 } }],
        }),
        { status: 200 }
      );
    });

    const res2 = await processClaimedModerationJob(baseJob, mockSupabase2, {
      mode: "baseline",
      openAiApiKey: "sk-test-1234",
      openAiTpmLimit: 4000,
    });

    expect(res2).toEqual({ success: true, decision: "routed_to_admin" });
    expect(openAiCallsRun2).toBe(2); // ONLY image_1 & image_2 were sent to OpenAI
    expect(mockSupabase2.rpc).toHaveBeenCalledWith(
      "impl_finalize_moderation_result",
      expect.objectContaining({
        p_outcome: "needs_review",
        p_completed_rules: ["check_india_fraud_rules", "check_openai_moderation"],
        p_failed_rules: [],
        p_flags: expect.arrayContaining([
          expect.objectContaining({ rule: "check_openai_moderation", category: "violence", score: 0.91 }),
        ]),
        p_errors: expect.objectContaining({
          mode: "baseline",
          openai_diagnostics: expect.objectContaining({ httpStatus: 200 }),
        }),
      })
    );
  });

  it("extends lease inside acquire_openai_moderation_budget when DB claim_expires_at is under 25s and propagates 429 cooldown", async () => {
    const rpcCalls: Array<{ fn: string; params: Record<string, unknown> }> = [];
    const extendedExpiryIso = new Date(Date.now() + 60_000).toISOString();
    const mockSupabase = createWorkerSupabaseMock({
      mediaCount: 1,
      rpcHandler: async (fn, params) => {
        rpcCalls.push({ fn, params });
        if (fn === "load_openai_moderation_progress") {
          return {
            data: { items: [], claim_expires_at: new Date(Date.now() + 12_000).toISOString() },
            error: null,
          };
        }
        if (fn === "acquire_openai_moderation_budget") {
          return {
            data: { allowed: true, reservation_id: "res-429", claim_expires_at: extendedExpiryIso },
            error: null,
          };
        }
        if (fn === "complete_openai_moderation_budget") return { data: { ok: true }, error: null };
        if (fn === "defer_moderation_request_for_budget") {
          return {
            data: { deferred: true, status: "retry", next_attempt_at: params.p_next_attempt_at, reason: params.p_reason },
            error: null,
          };
        }
        throw new Error(`Unexpected RPC: ${fn}`);
      },
    });

    globalThis.fetch = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          error: { message: "Too many tokens; url https://secret-signed-url", code: "rate_limit_exceeded", type: "tokens" },
        }),
        {
          status: 429,
          headers: {
            "retry-after": "25",
            "x-ratelimit-reset-tokens": "15s",
            "x-request-id": "req_429_test",
          },
        }
      )
    );

    const res = await processClaimedModerationJob(baseJob, mockSupabase, {
      mode: "baseline",
      openAiApiKey: "sk-test-1234",
      leaseSeconds: 60,
    });

    expect(res.deferred).toBe(true);
    expect(res.reason).toBe("OPENAI_HTTP_429");
    expect(rpcCalls.some((c) => c.fn === "renew_moderation_request_lease")).toBe(false);

    const acquireCall = rpcCalls.find((c) => c.fn === "acquire_openai_moderation_budget");
    expect(acquireCall?.params).toMatchObject({
      p_extend_lease_seconds: 60,
    });

    const completeCall = rpcCalls.find((c) => c.fn === "complete_openai_moderation_budget");
    expect(completeCall?.params).toMatchObject({
      p_reservation_id: "res-429",
      p_status: "rate_limited",
      p_http_status: 429,
      p_error_code: "OPENAI_HTTP_429",
      p_cooldown_seconds: 25,
    });

    const deferCall = rpcCalls.find((c) => c.fn === "defer_moderation_request_for_budget");
    expect(deferCall?.params).toMatchObject({
      p_release_on_limit: false,
    });
    expect(JSON.stringify(deferCall?.params)).not.toContain("secret-signed-url");
    expect(JSON.stringify(deferCall?.params)).not.toContain("sk-test-1234");
  });

  it("aborts immediately before calling OpenAI when DB claim_expires_at is already expired", async () => {
    const fetchSpy = vi.fn();
    globalThis.fetch = fetchSpy;

    const expiredClaimSupabase = createWorkerSupabaseMock({
      mediaCount: 1,
      rpcHandler: async (fn) => {
        if (fn === "load_openai_moderation_progress") {
          return {
            data: { items: [], claim_expires_at: new Date(Date.now() - 5_000).toISOString() },
            error: null,
          };
        }
        throw new Error(`Unexpected RPC after expired DB lease: ${fn}`);
      },
    });

    const res = await processClaimedModerationJob(baseJob, expiredClaimSupabase, {
      mode: "baseline",
      openAiApiKey: "sk-test-1234",
    });

    expect(res).toEqual({ success: false, error: "LEASE_EXPIRED_DURING_SCAN" });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("fails closed when progress/budget RPCs fail or claim lease expires", async () => {
    const expiredSupabase = createWorkerSupabaseMock({
      mediaCount: 1,
      rpcHandler: async (fn) => {
        if (fn === "load_openai_moderation_progress") {
          return { data: null, error: { message: "CLAIM_NOT_ACTIVE_OR_EXPIRED" } };
        }
        throw new Error(`Unexpected RPC: ${fn}`);
      },
    });

    const expiredRes = await processClaimedModerationJob(baseJob, expiredSupabase, {
      mode: "baseline",
      openAiApiKey: "sk-test-1234",
    });
    expect(expiredRes).toEqual({ success: false, error: "LEASE_EXPIRED_DURING_SCAN" });
    expect(expiredSupabase.rpc).not.toHaveBeenCalledWith("impl_finalize_moderation_result", expect.anything());

    const rpcErrSupabase = createWorkerSupabaseMock({
      mediaCount: 1,
      rpcHandler: async (fn) => {
        if (fn === "load_openai_moderation_progress") {
          return { data: null, error: { message: "INTERNAL_DB_TIMEOUT" } };
        }
        if (fn === "register_moderation_scan_receipt") return { error: null };
        if (fn === "impl_finalize_moderation_result") return { data: { decision: "routed_to_admin" }, error: null };
        throw new Error(`Unexpected RPC: ${fn}`);
      },
    });

    const failClosedRes = await processClaimedModerationJob(baseJob, rpcErrSupabase, {
      mode: "baseline",
      openAiApiKey: "sk-test-1234",
    });
    expect(failClosedRes).toEqual({ success: true, decision: "routed_to_admin" });
    expect(rpcErrSupabase.rpc).toHaveBeenCalledWith(
      "impl_finalize_moderation_result",
      expect.objectContaining({
        p_outcome: "checks_incomplete",
        p_failed_rules: ["check_openai_moderation"],
      })
    );
  });

  it("handles 24-deferral cap in single-job finalization (preserving prior flags) and releases claim on finalizer failure", async () => {
    const priorFlag = { category: "harassment", score: 0.88 };
    const makePriorSupabase = (failFinalizer: boolean) => {
      const rpcCalls: Array<{ fn: string; params: Record<string, unknown> }> = [];
      let textSaved = false;
      const supabase = createWorkerSupabaseMock({
        mediaCount: 2,
        rpcHandler: async (fn, params) => {
          rpcCalls.push({ fn, params });
          if (fn === "load_openai_moderation_progress") {
            return {
              data: { items: [], claim_expires_at: new Date(Date.now() + 50_000).toISOString() },
              error: null,
            };
          }
          if (fn === "acquire_openai_moderation_budget") {
            if (!textSaved) {
              return { data: { allowed: true, reservation_id: "res-flag-1" }, error: null };
            }
            return {
              data: {
                allowed: false,
                reason: "OPENAI_TPM_BUDGET_EXHAUSTED",
                wait_until: new Date(Date.now() + 20_000).toISOString(),
              },
              error: null,
            };
          }
          if (fn === "complete_openai_moderation_budget") return { data: { ok: true }, error: null };
          if (fn === "save_openai_moderation_subcheck") {
            textSaved = true;
            return { data: { ok: true }, error: null };
          }
          if (fn === "defer_moderation_request_for_budget") {
            if (params.p_release_on_limit === false) {
              return {
                data: {
                  deferred: false,
                  status: "claimed",
                  reason: "BUDGET_DEFER_LIMIT_EXCEEDED",
                },
                error: null,
              };
            }
            return {
              data: {
                deferred: false,
                status: "failed",
                decision: "escalated_to_admin",
                reason: "BUDGET_DEFER_LIMIT_EXCEEDED",
              },
              error: null,
            };
          }
          if (fn === "register_moderation_scan_receipt") return { data: { ok: true }, error: null };
          if (fn === "impl_finalize_moderation_result") {
            if (failFinalizer) {
              return { data: null, error: { message: "TRANSIENT_FINALIZER_ERROR" } };
            }
            return { data: { decision: "routed_to_admin" }, error: null };
          }
          throw new Error(`Unexpected RPC: ${fn}`);
        },
      });
      return { supabase, rpcCalls };
    };

    globalThis.fetch = vi.fn().mockImplementation(async () =>
      new Response(
        JSON.stringify({
          id: "modr-flag-before-cap",
          model: "omni-moderation-latest",
          results: [
            {
              flagged: true,
              categories: { harassment: true },
              category_scores: { harassment: priorFlag.score },
            },
          ],
        }),
        { status: 200 }
      )
    );

    const caseA = makePriorSupabase(false);
    const resA = await processClaimedModerationJob(baseJob, caseA.supabase, {
      mode: "baseline",
      openAiApiKey: "sk-test-1234",
    });
    expect(resA).toEqual({ success: true, decision: "routed_to_admin" });
    expect(caseA.supabase.rpc).toHaveBeenCalledWith(
      "impl_finalize_moderation_result",
      expect.objectContaining({
        p_outcome: "needs_review",
        p_failed_rules: ["check_openai_moderation"],
        p_flags: expect.arrayContaining([
          expect.objectContaining({ rule: "check_openai_moderation", category: "harassment", score: priorFlag.score }),
        ]),
        p_errors: expect.objectContaining({
          openai_failure_reason: "BUDGET_DEFER_LIMIT_EXCEEDED",
        }),
      })
    );

    const caseB = makePriorSupabase(true);
    const resB = await processClaimedModerationJob(baseJob, caseB.supabase, {
      mode: "baseline",
      openAiApiKey: "sk-test-1234",
    });
    expect(resB).toEqual({
      success: false,
      error: "FINALIZER_RPC_FAILED: TRANSIENT_FINALIZER_ERROR",
    });
    const deferCallsB = caseB.rpcCalls.filter((c) => c.fn === "defer_moderation_request_for_budget");
    expect(deferCallsB).toHaveLength(2);
    expect(deferCallsB[0]?.params.p_release_on_limit).toBe(false);
    expect(deferCallsB[1]?.params).toMatchObject({
      p_release_on_limit: true,
      p_reason: "BUDGET_DEFER_LIMIT_EXCEEDED",
    });
  });

  it("fails closed across all four provider modes when OpenAI moderation fails", async () => {
    for (const mode of ["baseline", "azure", "google_cloud", "dual_cloud"] as const) {
      const rpcCalls: Array<{ fn: string; params: Record<string, unknown> }> = [];
      const supabase = createWorkerSupabaseMock({
        mediaCount: 1,
        rpcHandler: async (fn, params) => {
          rpcCalls.push({ fn, params });
          if (fn === "load_openai_moderation_progress") {
            return {
              data: { items: [], claim_expires_at: new Date(Date.now() + 50_000).toISOString() },
              error: null,
            };
          }
          if (fn === "acquire_openai_moderation_budget") {
            return { data: { allowed: true, reservation_id: `res-${mode}` }, error: null };
          }
          if (fn === "complete_openai_moderation_budget") return { data: { ok: true }, error: null };
          if (fn === "register_moderation_scan_receipt") return { data: { ok: true }, error: null };
          if (fn === "impl_finalize_moderation_result") return { data: { decision: "routed_to_admin" }, error: null };
          throw new Error(`Unexpected RPC in mode ${mode}: ${fn}`);
        },
      });

      const fetchSpy = vi.fn().mockResolvedValue(
        new Response(
          JSON.stringify({
            error: { message: "Exceeded quota", type: "insufficient_quota", code: "insufficient_quota" },
          }),
          { status: 429 }
        )
      );
      globalThis.fetch = fetchSpy;

      const res = await processClaimedModerationJob(baseJob, supabase, {
        mode,
        openAiApiKey: "sk-test-1234",
        azureEndpoint: "https://azure.example.com/scan",
        azureSecret: "az-secret",
        googleCloudEndpoint: "https://google.example.com/scan",
        googleCloudSecret: "gcp-secret",
      });

      expect(res).toEqual({ success: true, decision: "routed_to_admin" });
      expect(fetchSpy).toHaveBeenCalledTimes(1); // Only OpenAI called; cloud providers skipped fail-closed

      const receiptCall = rpcCalls.find((c) => c.fn === "register_moderation_scan_receipt");
      expect(receiptCall?.params).toMatchObject({
        p_verdict: "INCOMPLETE",
        p_failed_checks: ["check_openai_moderation"],
      });
      expect(receiptCall?.params.p_completed_checks).not.toContain("check_openai_moderation");

      const finalizeCall = rpcCalls.find((c) => c.fn === "impl_finalize_moderation_result");
      expect(finalizeCall?.params).toMatchObject({
        p_outcome: "checks_incomplete",
        p_failed_rules: ["check_openai_moderation"],
        p_errors: expect.objectContaining({
          mode,
          openai_failure_reason: "OPENAI_HTTP_429",
        }),
      });
      expect(finalizeCall?.params.p_completed_rules).not.toContain("check_openai_moderation");
    }
  });

  it("immediately defers remaining claimed batch jobs with staggered retry times and propagates release-on-limit decisions", async () => {
    const workerSecret = "a".repeat(64);
    process.env.SUPABASE_URL = "https://wpppxlnbzqynvhpeuavd.supabase.co";
    process.env.SUPABASE_SECRET_KEYS = JSON.stringify({ default: "sb_secret_test_key_123456" });
    process.env.OPENAI_API_KEY = "sk-test-handler";
    process.env.OPENAI_TPM_LIMIT = "4000";
    process.env.OPENAI_RPM_LIMIT = "12";

    const jobs = [
      { ...baseJob, request_id: "11111111-1111-4111-8111-000000000001", claim_token: "44444444-4444-4444-8444-000000000001" },
      { ...baseJob, request_id: "11111111-1111-4111-8111-000000000002", claim_token: "44444444-4444-4444-8444-000000000002" },
      { ...baseJob, request_id: "11111111-1111-4111-8111-000000000003", claim_token: "44444444-4444-4444-8444-000000000003" },
    ];

    const deferredCalls: Array<{ requestId: unknown; nextAttemptAt: string; releaseOnLimit: unknown }> = [];
    const mockClient = {
      from: vi.fn().mockImplementation((table: string) => {
        if (table === "app_system_settings") {
          return {
            select: vi.fn().mockReturnValue({
              in: vi.fn().mockResolvedValue({
                data: [
                  { setting_key: "moderation_automation_enabled", setting_value: "true" },
                  { setting_key: "moderation_azure_enabled", setting_value: "false" },
                  { setting_key: "moderation_google_cloud_enabled", setting_value: "false" },
                ],
                error: null,
              }),
            }),
          };
        }
        if (table === "listings") {
          return {
            select: vi.fn().mockReturnValue({
              eq: vi.fn().mockResolvedValue({
                data: { category_id: "77777777-7777-4777-8777-777777777777", categories: { slug: "cameras" } },
                error: null,
              }),
            }),
          };
        }
        return {
          select: vi.fn().mockReturnValue({
            eq: vi.fn().mockReturnValue({
              order: vi.fn().mockResolvedValue({
                data: [
                  {
                    id: "55555555-5555-4555-8555-000000000001",
                    original_storage_path: "listings/p1.jpg",
                    processing_status: "ready",
                  },
                ],
                error: null,
              }),
            }),
          }),
        };
      }),
      storage: {
        from: vi.fn().mockReturnValue({
          download: vi.fn().mockResolvedValue({
            data: { arrayBuffer: () => Promise.resolve(new Uint8Array([1, 2, 3]).buffer) },
            error: null,
          }),
          createSignedUrl: vi.fn().mockResolvedValue({
            data: { signedUrl: "https://example.supabase.co/signed/p1.jpg" },
            error: null,
          }),
        }),
      },
      rpc: vi.fn().mockImplementation(async (fn: string, params: Record<string, unknown>) => {
        if (fn === "verify_moderation_worker_secret") {
          return { data: params.p_candidate === workerSecret, error: null };
        }
        if (fn === "claim_moderation_batch") {
          return { data: jobs, error: null };
        }
        if (fn === "load_openai_moderation_progress") {
          return { data: { items: [], budget_defer_count: 0 }, error: null };
        }
        if (fn === "acquire_openai_moderation_budget") {
          return {
            data: {
              allowed: false,
              reason: "OPENAI_COOLDOWN_ACTIVE",
              wait_until: new Date(Date.now() + 20_000).toISOString(),
            },
            error: null,
          };
        }
        if (fn === "defer_moderation_request_for_budget") {
          deferredCalls.push({
            requestId: params.p_request_id,
            nextAttemptAt: String(params.p_next_attempt_at),
            releaseOnLimit: params.p_release_on_limit,
          });
          if (params.p_request_id === "11111111-1111-4111-8111-000000000003") {
            return {
              data: {
                deferred: false,
                status: "failed",
                decision: "escalated_to_admin",
                reason: "BUDGET_DEFER_LIMIT_EXCEEDED",
              },
              error: null,
            };
          }
          return {
            data: {
              deferred: true,
              status: "retry",
              next_attempt_at: params.p_next_attempt_at,
              reason: params.p_reason,
            },
            error: null,
          };
        }
        throw new Error(`Unexpected handler RPC: ${fn}`);
      }),
    };

    hoisted.mockCreateClient.mockReturnValue(mockClient);

    const response = await processListingModerationHandler(
      new Request("http://localhost/process-listing-moderation", {
        method: "POST",
        headers: { "x-moderation-worker-secret": workerSecret },
      })
    );

    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      processedCount: number;
      results: Array<{ deferred?: boolean; success?: boolean; decision?: string; reason?: string }>;
    };
    expect(body.processedCount).toBe(3);
    expect(body.results[0]?.deferred).toBe(true);
    expect(body.results[1]?.deferred).toBe(true);
    expect(body.results[2]).toMatchObject({
      success: false,
      decision: "escalated_to_admin",
      reason: "BUDGET_DEFER_LIMIT_EXCEEDED",
      error: "BUDGET_DEFER_LIMIT_EXCEEDED",
    });
    expect(deferredCalls).toHaveLength(3);
    expect(deferredCalls[0]?.releaseOnLimit).toBe(false);
    expect(deferredCalls[1]?.releaseOnLimit).toBe(true);
    expect(deferredCalls[2]?.releaseOnLimit).toBe(true);
    // Remaining jobs in batch were deferred immediately without acquiring budget for job 2 or 3
    expect(
      mockClient.rpc.mock.calls.filter((call: unknown[]) => call[0] === "acquire_openai_moderation_budget")
    ).toHaveLength(1);
    const t0 = Date.parse(deferredCalls[0]!.nextAttemptAt);
    const t1 = Date.parse(deferredCalls[1]!.nextAttemptAt);
    const t2 = Date.parse(deferredCalls[2]!.nextAttemptAt);
    expect(t1).toBeGreaterThan(t0);
    expect(t2).toBeGreaterThan(t1);
  });
});
