import type { SupabaseClient } from "@supabase/supabase-js";
import { z } from "zod";
import { messageIdSchema, normalizeBrevoMessageId, type GatewayEnvironment } from "./providers.ts";

const eventSchema = z.object({
  event: z.string().max(64),
  message_id: messageIdSchema.optional(),
  "message-id": messageIdSchema.optional(),
  tags: z.array(z.string()).optional(),
  tag: z.string().max(1024).optional(),
  sending_stream: z.string().optional(),
  custom_variables: z.object({
    fairswap_attempt: z.string().optional(),
    fairswap_environment: z.string().optional(),
  }).optional(),
});
const mailtrapEvents = new Map([
  ["delivery", "delivered"], ["bounce", "bounced"], ["spam_complaint", "complained"],
  ["spam", "complained"], ["soft bounce", "accepted"],
  ["reject", "failed"], ["soft_bounce", "accepted"], ["suspension", "failed"],
]);
const brevoEvents = new Map([
  ["request", "accepted"], ["delivered", "delivered"], ["deferred", "accepted"],
  ["hard_bounce", "bounced"], ["hardBounce", "bounced"], ["spam", "complained"],
  ["invalid_email", "bounced"], ["blocked", "failed"], ["error", "failed"],
]);

async function matchesSecret(actual: string, expected: string | undefined): Promise<boolean> {
  if (!expected || !actual || actual.length > 1024) return false;
  const encoder = new TextEncoder();
  const [a, b] = await Promise.all([actual, expected].map((value) =>
    crypto.subtle.digest("SHA-256", encoder.encode(value)).then((digest) => new Uint8Array(digest))
  ));
  let mismatch = 0;
  for (let index = 0; index < a.length; index++) mismatch |= a[index] ^ b[index];
  return mismatch === 0;
}


function brevoTags(event: z.infer<typeof eventSchema>): string[] {
  let tags = event.tags;
  if (!tags && event.tag) {
    try {
      tags = z.array(z.string()).parse(JSON.parse(event.tag));
    } catch {
      tags = [event.tag];
    }
  }
  return tags ?? [];
}

export async function deliveryWebhook(
  request: Request, db: SupabaseClient,
  credentials: { environment: GatewayEnvironment; mailtrap?: string; brevo?: string },
): Promise<Response> {
  if (request.method !== "POST") return new Response(null, { status: 405 });
  const provider = new URL(request.url).pathname.split("/").pop();
  if (provider !== "mailtrap" && provider !== "brevo") return new Response(null, { status: 404 });
  const isMailtrap = provider === "mailtrap";
  const header = isMailtrap ? "authorization" : "x-email-gateway-webhook-secret";
  if (!await matchesSecret(request.headers.get(header) ?? "", credentials[provider])) {
    return new Response(null, { status: 401 });
  }
  const reader = request.body?.getReader();
  if (!reader) return new Response(null, { status: 400 });
  let length = 0;
  const decoder = new TextDecoder();
  let body = "";
  let raw: unknown;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      length += value.byteLength;
      if (length > 262_144) {
        await reader.cancel();
        return new Response(null, { status: 413 });
      }
      body += decoder.decode(value, { stream: true });
    }
    body += decoder.decode();
    if (isMailtrap && request.headers.get("content-type")?.split(";")[0] === "application/jsonl") {
      raw = { events: body.split("\n").filter((line) => line.trim()).map((line) => JSON.parse(line)) };
    } else {
      raw = JSON.parse(body);
    }
  } catch {
    return new Response(null, { status: 400 });
  }
  const parsed = (isMailtrap
    ? z.object({ events: z.array(eventSchema).max(500) })
    : eventSchema.transform((event) => ({ events: [event] }))).safeParse(raw);
  if (!parsed.success) return new Response(null, { status: 400 });

  for (const event of parsed.data.events) {
    const scope = `fairswap-${credentials.environment}`;
    const tags = isMailtrap ? [] : brevoTags(event);
    const scoped = isMailtrap
      ? event.sending_stream === "transactional" && event.custom_variables?.fairswap_environment === scope
      : tags.includes(scope) && !tags.includes(credentials.environment === "test" ? "fairswap-production" : "fairswap-test");
    if (!scoped) continue;

    const status = (isMailtrap ? mailtrapEvents : brevoEvents).get(event.event);
    const messageId = isMailtrap ? event.message_id : normalizeBrevoMessageId(event["message-id"]);
    if (!status || !messageId) continue;
    const attempt = z.string().uuid().optional().safeParse(
      isMailtrap ? event.custom_variables?.fairswap_attempt : tags.find((tag) => z.string().uuid().safeParse(tag).success),
    );
    if (!attempt.success) continue;
    const stored = await db.rpc("record_email_gateway_event", {
      p_provider: provider, p_message_id: messageId, p_attempt: attempt.data ?? null, p_status: status,
    });
    if (stored.error || stored.data !== true) return new Response(null, { status: 503 });
  }
  return new Response(null, { status: 200 });
}
