// supabase/functions/_shared/openai-moderation-adapter.ts
// Direct OpenAI Moderation API adapter for Supabase Edge worker.
// Evaluates bounded listing text chunks and individual images against omni-moderation-latest
// with conservative local 5,000 TPM / RPM pacing, header parsing, and sanitized diagnostics.
// Note: Local token estimates are conservative pacing heuristics, not OpenAI-guaranteed upper
// bounds; HTTP 429 and response rate-limit headers remain authoritative.

import { z } from "zod";
import { createHash } from "node:crypto";

export const OPENAI_MODERATION_MODEL = "omni-moderation-latest" as const;
export const DEFAULT_OPENAI_TIMEOUT_MS = 15000;
export const DEFAULT_OPENAI_TPM_LIMIT = 4000;
export const DEFAULT_OPENAI_RPM_LIMIT = 12;
export const MAX_OPENAI_IMAGE_BYTES = 20 * 1024 * 1024;
export const CONSERVATIVE_IMAGE_TOKENS = 1500;
export const COMPACT_SINGLE_PHOTO_MAX_TEXT_TOKENS = 300;
export const MAX_TEXT_CHARS_PER_CHUNK = 1200;
export const TEXT_CHUNK_OVERLAP_CHARS = 150;

const responseSchema = z.object({
  id: z.string().optional(),
  model: z.string().optional(),
  results: z
    .array(
      z.object({
        flagged: z.boolean(),
        categories: z.record(z.boolean().nullable()).optional(),
        category_scores: z.record(z.number().finite().nullable()).optional(),
      })
    )
    .nonempty(),
});

const SAFE_TOKEN_RE = /^[A-Za-z0-9_.:-]{1,64}$/;

export function sanitizeToken(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  if (SAFE_TOKEN_RE.test(trimmed)) return trimmed;
  const cleaned = trimmed.replace(/[^A-Za-z0-9_.:-]/g, "_").slice(0, 64);
  return cleaned || undefined;
}

export function sha256Hex(input: string): string {
  return createHash("sha256").update(input, "utf8").digest("hex");
}

/**
 * Parses OpenAI rate-limit reset duration strings such as "12s", "500ms", "1m30s", "2m".
 * Returns ceiling integer seconds, or undefined if absent/unparseable.
 */
export function parseOpenAiDurationSeconds(raw: string | null | undefined): number | undefined {
  if (!raw || typeof raw !== "string") return undefined;
  const value = raw.trim().toLowerCase();
  if (!value) return undefined;

  if (/^\d+(?:\.\d+)?$/.test(value)) {
    const secs = Math.ceil(Number(value));
    return Number.isFinite(secs) && secs >= 0 ? Math.min(secs, 3600) : undefined;
  }

  let totalMs = 0;
  let matched = false;
  const tokenRe = /(\d+(?:\.\d+)?)(ms|h|m|s)/g;
  let match: RegExpExecArray | null;
  let consumed = "";
  while ((match = tokenRe.exec(value)) !== null) {
    matched = true;
    consumed += match[0];
    const num = Number(match[1]);
    const unit = match[2];
    if (!Number.isFinite(num) || num < 0) return undefined;
    if (unit === "ms") totalMs += num;
    else if (unit === "s") totalMs += num * 1000;
    else if (unit === "m") totalMs += num * 60_000;
    else if (unit === "h") totalMs += num * 3_600_000;
  }
  if (!matched || consumed !== value) return undefined;
  return Math.min(Math.ceil(totalMs / 1000), 3600);
}

/**
 * Parses HTTP Retry-After (integer seconds or HTTP-date) or retry-after-ms header.
 */
export function parseRetryAfterSeconds(
  headers: Pick<Headers, "get">,
  nowMs: number = Date.now()
): number | undefined {
  const retryAfterMsRaw = headers.get("retry-after-ms");
  if (retryAfterMsRaw && /^\d+(?:\.\d+)?$/.test(retryAfterMsRaw.trim())) {
    const secs = Math.ceil(Number(retryAfterMsRaw.trim()) / 1000);
    if (Number.isFinite(secs) && secs >= 0) return Math.min(secs, 3600);
  }

  const retryAfterRaw = headers.get("retry-after");
  if (!retryAfterRaw) return undefined;
  const trimmed = retryAfterRaw.trim();
  if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
    const secs = Math.ceil(Number(trimmed));
    return Number.isFinite(secs) && secs >= 0 ? Math.min(secs, 3600) : undefined;
  }
  const targetMs = Date.parse(trimmed);
  if (Number.isFinite(targetMs)) {
    const deltaSecs = Math.ceil(Math.max(0, targetMs - nowMs) / 1000);
    return Math.min(deltaSecs, 3600);
  }
  return undefined;
}

export function estimateTextTokensConservative(text: string): number {
  let ascii = 0;
  let nonAscii = 0;
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) <= 0x7f) ascii++;
    else nonAscii++;
  }
  return Math.max(1, Math.ceil(ascii / 2.5) + nonAscii * 2 + 32);
}

export function estimateImageTokensConservative(): number {
  return CONSERVATIVE_IMAGE_TOKENS;
}

/**
 * Computes conservative cooldown duration from HTTP 429 or remaining/reset headers.
 * Returns null when no reactive or proactive cooldown is warranted.
 */
export function resolveCooldownSeconds(
  diagnostics: OpenAiCallDiagnostics,
  minNextTaskTokens: number = CONSERVATIVE_IMAGE_TOKENS
): number | null {
  const headerReset = Math.max(
    diagnostics.retryAfterSeconds ?? 0,
    diagnostics.rateLimitResetTokensSeconds ?? 0,
    diagnostics.rateLimitResetRequestsSeconds ?? 0
  );

  if (diagnostics.rateLimited) {
    return headerReset > 0 ? Math.max(5, headerReset) : 60;
  }

  const tokensExhausted =
    diagnostics.rateLimitRemainingTokens !== undefined &&
    diagnostics.rateLimitRemainingTokens < Math.max(1, minNextTaskTokens) &&
    (diagnostics.rateLimitResetTokensSeconds ?? 0) > 0;
  const requestsExhausted =
    diagnostics.rateLimitRemainingRequests === 0 &&
    (diagnostics.rateLimitResetRequestsSeconds ?? 0) > 0;

  if (tokensExhausted || requestsExhausted) {
    return Math.max(5, headerReset);
  }

  return null;
}

/**
 * Splits arbitrarily long text into overlapping bounded chunks so oversized descriptions
 * never skip moderation and never exceed a single request's conservative token budget.
 */
export function splitTextForModeration(
  text: string,
  maxChars: number = MAX_TEXT_CHARS_PER_CHUNK,
  overlapChars: number = TEXT_CHUNK_OVERLAP_CHARS
): string[] {
  const safeMax = Math.max(200, Math.floor(maxChars));
  const safeOverlap = Math.max(0, Math.min(Math.floor(overlapChars), Math.floor(safeMax / 4)));
  if (text.length <= safeMax) {
    return [text];
  }

  const chunks: string[] = [];
  let start = 0;
  while (start < text.length) {
    let end = Math.min(text.length, start + safeMax);
    if (end < text.length) {
      const searchStart = Math.max(start + Math.floor(safeMax * 0.6), start + 1);
      let splitAt = -1;
      for (let i = end; i >= searchStart; i--) {
        if (/\s/.test(text[i - 1]!)) {
          splitAt = i;
          break;
        }
      }
      if (splitAt > start) {
        end = splitAt;
      }
    }
    const piece = text.slice(start, end);
    chunks.push(piece);
    if (end >= text.length) break;
    const nextStart = end - safeOverlap;
    start = nextStart > start ? nextStart : end;
  }
  return chunks;
}

export interface ModerationMediaInput {
  id: string;
  originalStoragePath: string;
  scopedSignedUrl: string;
  mediaSha256: string;
  byteLength: number;
}

export interface OpenAiModerationTask {
  itemKey: string;
  itemType: "combined" | "text" | "image";
  itemSha256: string;
  text?: string;
  imageUrls: string[];
  estimatedTokens: number;
}

export interface OpenAiModerationPlan {
  inputDigest: string;
  tasks: OpenAiModerationTask[];
  invalidMediaErrors: Array<{
    mediaId: string;
    reason: "OPENAI_IMAGE_EMPTY" | "OPENAI_IMAGE_TOO_LARGE";
    byteLength: number;
  }>;
}

export function buildOpenAiModerationPlan(params: {
  title: string;
  description: string;
  media: ModerationMediaInput[];
  hasExistingProgress?: boolean;
}): OpenAiModerationPlan {
  const normalizedText = `${params.title}\n\n${params.description}`;
  const textSha = sha256Hex(normalizedText);
  const canonicalMedia = params.media.map((m) => ({
    id: m.id,
    path: m.originalStoragePath,
    sha256: m.mediaSha256,
    byteLength: m.byteLength,
  }));
  const inputDigest = sha256Hex(
    JSON.stringify({
      version: "openai_plan_v1",
      textSha,
      media: canonicalMedia,
    })
  );

  const invalidMediaErrors: OpenAiModerationPlan["invalidMediaErrors"] = [];
  for (const m of params.media) {
    if (!Number.isFinite(m.byteLength) || m.byteLength <= 0) {
      invalidMediaErrors.push({
        mediaId: m.id,
        reason: "OPENAI_IMAGE_EMPTY",
        byteLength: Number.isFinite(m.byteLength) ? m.byteLength : 0,
      });
    } else if (m.byteLength > MAX_OPENAI_IMAGE_BYTES) {
      invalidMediaErrors.push({
        mediaId: m.id,
        reason: "OPENAI_IMAGE_TOO_LARGE",
        byteLength: m.byteLength,
      });
    }
  }

  const textChunks = splitTextForModeration(normalizedText);
  const firstTextTokens = estimateTextTokensConservative(textChunks[0] ?? "");
  const tasks: OpenAiModerationTask[] = [];

  if (
    params.media.length === 1 &&
    textChunks.length === 1 &&
    firstTextTokens <= COMPACT_SINGLE_PHOTO_MAX_TEXT_TOKENS &&
    !params.hasExistingProgress
  ) {
    const singleMedia = params.media[0]!;
    tasks.push({
      itemKey: "combined_0",
      itemType: "combined",
      itemSha256: sha256Hex(`${textSha}:${singleMedia.mediaSha256}`),
      text: textChunks[0]!,
      imageUrls: [singleMedia.scopedSignedUrl],
      estimatedTokens: firstTextTokens + estimateImageTokensConservative(),
    });
  } else {
    textChunks.forEach((chunk, index) => {
      tasks.push({
        itemKey: `text_${index}`,
        itemType: "text",
        itemSha256: sha256Hex(chunk),
        text: chunk,
        imageUrls: [],
        estimatedTokens: estimateTextTokensConservative(chunk),
      });
    });

    params.media.forEach((m, index) => {
      tasks.push({
        itemKey: `image_${index}`,
        itemType: "image",
        itemSha256: m.mediaSha256,
        imageUrls: [m.scopedSignedUrl],
        estimatedTokens: estimateImageTokensConservative(),
      });
    });
  }

  return {
    inputDigest,
    tasks,
    invalidMediaErrors,
  };
}

export interface OpenAiModerationInput {
  text?: string;
  imageUrls?: string[];
  apiKey: string;
  apiBase?: string;
  timeoutMs?: number;
  fetcher?: typeof fetch;
}

export interface OpenAiCallDiagnostics {
  httpStatus: number | null;
  errorCode?: string;
  providerErrorCode?: string;
  providerErrorType?: string;
  providerErrorParam?: string;
  requestId?: string;
  processingMs?: number;
  durationMs: number;
  retryAfterSeconds?: number;
  rateLimitResetTokensSeconds?: number;
  rateLimitResetRequestsSeconds?: number;
  rateLimitRemainingTokens?: number;
  rateLimitRemainingRequests?: number;
  estimatedTokens: number;
  rateLimited: boolean;
  retryable: boolean;
}

export interface OpenAiModerationResult {
  completed: boolean;
  flagged: boolean;
  model: string;
  flags: Array<{
    category: string;
    score: number;
  }>;
  error?: string;
  diagnostics: OpenAiCallDiagnostics;
}

function parseOptionalInt(raw: string | null): number | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return undefined;
  const num = Number(trimmed);
  return Number.isSafeInteger(num) ? num : undefined;
}

export async function evaluateOpenAiModeration(
  input: OpenAiModerationInput
): Promise<OpenAiModerationResult> {
  const fetchFn = input.fetcher || fetch;
  const apiBase = input.apiBase || "https://api.openai.com/v1";
  const timeoutMs = Math.max(1000, Math.min(input.timeoutMs ?? DEFAULT_OPENAI_TIMEOUT_MS, 50000));
  const model = OPENAI_MODERATION_MODEL;

  const multimodalInputs: Array<{ type: string; text?: string; image_url?: { url: string } }> = [];
  const hasImages = (input.imageUrls?.length ?? 0) > 0;
  if (input.text !== undefined || !hasImages) {
    multimodalInputs.push({ type: "text", text: input.text ?? "" });
  }
  for (const url of input.imageUrls || []) {
    multimodalInputs.push({
      type: "image_url",
      image_url: { url },
    });
  }

  const estimatedTokens =
    (input.text !== undefined || !hasImages ? estimateTextTokensConservative(input.text ?? "") : 0) +
    (input.imageUrls?.length ?? 0) * estimateImageTokensConservative();

  const startedAt = Date.now();
  try {
    const res = await fetchFn(`${apiBase}/moderations`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${input.apiKey}`,
      },
      body: JSON.stringify({
        input: multimodalInputs,
        model,
      }),
      signal: AbortSignal.timeout(timeoutMs),
    });

    const durationMs = Math.max(0, Date.now() - startedAt);
    const retryAfterSeconds = parseRetryAfterSeconds(res.headers);
    const rateLimitResetTokensSeconds = parseOpenAiDurationSeconds(
      res.headers.get("x-ratelimit-reset-tokens")
    );
    const rateLimitResetRequestsSeconds = parseOpenAiDurationSeconds(
      res.headers.get("x-ratelimit-reset-requests")
    );
    const rateLimitRemainingTokens = parseOptionalInt(
      res.headers.get("x-ratelimit-remaining-tokens")
    );
    const rateLimitRemainingRequests = parseOptionalInt(
      res.headers.get("x-ratelimit-remaining-requests")
    );
    const requestId = sanitizeToken(res.headers.get("x-request-id"));
    const processingMs = parseOptionalInt(res.headers.get("openai-processing-ms"));

    if (!res.ok) {
      let providerErrorCode: string | undefined;
      let providerErrorType: string | undefined;
      let providerErrorParam: string | undefined;
      try {
        const rawText = await res.text();
        if (rawText) {
          const parsedBody = JSON.parse(rawText) as {
            error?: { code?: unknown; type?: unknown; param?: unknown };
          };
          providerErrorCode = sanitizeToken(parsedBody?.error?.code);
          providerErrorType = sanitizeToken(parsedBody?.error?.type);
          providerErrorParam = sanitizeToken(parsedBody?.error?.param);
        }
      } catch {
        // Ignore unparseable error body; never reflect raw body text
      }

      const errorCode = `OPENAI_HTTP_${res.status}`;
      const isHardQuota =
        providerErrorCode === "insufficient_quota" || providerErrorType === "insufficient_quota";
      const rateLimited = res.status === 429 && !isHardQuota;
      const retryable =
        rateLimited || res.status === 408 || res.status === 500 || res.status === 502 || res.status === 503 || res.status === 504;

      return {
        completed: false,
        flagged: false,
        model,
        error: errorCode,
        flags: [],
        diagnostics: {
          httpStatus: res.status,
          errorCode,
          providerErrorCode,
          providerErrorType,
          providerErrorParam,
          requestId,
          processingMs,
          durationMs,
          retryAfterSeconds,
          rateLimitResetTokensSeconds,
          rateLimitResetRequestsSeconds,
          rateLimitRemainingTokens,
          rateLimitRemainingRequests,
          estimatedTokens,
          rateLimited,
          retryable,
        },
      };
    }

    let rawJson: unknown;
    try {
      rawJson = await res.json();
    } catch {
      return {
        completed: false,
        flagged: false,
        model,
        error: "OPENAI_INVALID_JSON_RESPONSE",
        flags: [],
        diagnostics: {
          httpStatus: res.status,
          errorCode: "OPENAI_INVALID_JSON_RESPONSE",
          requestId,
          processingMs,
          durationMs,
          retryAfterSeconds,
          rateLimitResetTokensSeconds,
          rateLimitResetRequestsSeconds,
          rateLimitRemainingTokens,
          rateLimitRemainingRequests,
          estimatedTokens,
          rateLimited: false,
          retryable: false,
        },
      };
    }

    const parsed = responseSchema.safeParse(rawJson);
    if (!parsed.success) {
      return {
        completed: false,
        flagged: false,
        model,
        error: "OPENAI_INVALID_RESPONSE_SHAPE",
        flags: [],
        diagnostics: {
          httpStatus: res.status,
          errorCode: "OPENAI_INVALID_RESPONSE_SHAPE",
          requestId,
          processingMs,
          durationMs,
          retryAfterSeconds,
          rateLimitResetTokensSeconds,
          rateLimitResetRequestsSeconds,
          rateLimitRemainingTokens,
          rateLimitRemainingRequests,
          estimatedTokens,
          rateLimited: false,
          retryable: false,
        },
      };
    }

    const data = parsed.data;
    let isFlagged = false;
    const flags: Array<{ category: string; score: number }> = [];

    for (const item of data.results) {
      if (item.flagged) {
        isFlagged = true;
      }
      for (const [category, flagged] of Object.entries(item.categories ?? {})) {
        if (flagged === true) {
          flags.push({ category, score: item.category_scores?.[category] ?? 1 });
        }
      }
    }

    if (isFlagged && flags.length === 0) {
      flags.push({ category: "unspecified", score: 1 });
    }

    return {
      completed: true,
      flagged: flags.length > 0,
      model: data.model ?? model,
      flags,
      diagnostics: {
        httpStatus: res.status,
        requestId,
        processingMs,
        durationMs,
        retryAfterSeconds,
        rateLimitResetTokensSeconds,
        rateLimitResetRequestsSeconds,
        rateLimitRemainingTokens,
        rateLimitRemainingRequests,
        estimatedTokens,
        rateLimited: false,
        retryable: false,
      },
    };
  } catch (err: unknown) {
    const durationMs = Math.max(0, Date.now() - startedAt);
    const errName =
      err instanceof Error
        ? sanitizeToken(err.name)
        : undefined;
    const isTimeout = errName === "TimeoutError" || errName === "AbortError";
    const errorCode = isTimeout ? "OPENAI_TIMEOUT" : "OPENAI_NETWORK_ERROR";
    return {
      completed: false,
      flagged: false,
      model,
      error: errorCode,
      flags: [],
      diagnostics: {
        httpStatus: null,
        errorCode,
        providerErrorCode: errName,
        durationMs,
        estimatedTokens,
        rateLimited: false,
        retryable: true,
      },
    };
  }
}
