import type { SupabaseClient } from "@supabase/supabase-js";
import { z } from "zod";
import type { OutboxRow, RenderedEmail } from "../email-outbox-worker.ts";
import { eligibleProviders, providerSchema, send, type GatewayConfig } from "./providers.ts";

const reservation = z.discriminatedUnion("status", [
  z.object({ status: z.literal("reserved"), attempt: z.string().uuid(), provider: providerSchema }),
  z.object({ status: z.enum(["deferred", "suppressed", "ambiguous", "accepted", "restricted"]) }),
]);

export async function routeEmail(
  db: SupabaseClient, job: OutboxRow, queue: "security" | "listing", config: GatewayConfig,
  email: string, rendered: RenderedEmail, fetchImpl: typeof fetch,
) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(email.trim().toLowerCase()));
  const recipientHash = Array.from(new Uint8Array(digest), (value) => value.toString(16).padStart(2, "0")).join("");
  const eligible = eligibleProviders(config, job.event_type);
  const lease = { p_queue: queue, p_job: job.id, p_lock: job.lock_token };
  while (true) {
    const reserved = await db.rpc("reserve_email_gateway_attempt", {
      ...lease, p_eligible: eligible, p_recipient_hash: recipientHash,
    });
    const result = reservation.safeParse(reserved.data);
    if (reserved.error || !result.success) throw new Error("Email gateway reservation failed");
    if (result.data.status !== "reserved") {
      return result.data.status === "accepted" ? { success: true } :
        { success: false, error: result.data.status };
    }

    const { provider, attempt } = result.data;
    if (!eligible.includes(provider)) throw new Error("Email gateway reserved an ineligible provider");
    const outcome = await send(provider, config, attempt, job.event_type, email, rendered, fetchImpl);
    const stored = await db.rpc("finish_email_gateway_attempt", {
      ...lease, p_attempt: attempt, p_status: outcome.status, p_message_id: outcome.messageId,
      p_http_status: outcome.httpStatus, p_cooldown: outcome.cooldown,
    });
    if (stored.error || stored.data !== true) throw new Error("Email gateway outcome persistence failed");
    if (outcome.status === "deferred" || outcome.status === "unavailable") {
      eligible.splice(eligible.indexOf(provider), 1);
      continue;
    }
    return {
      success: outcome.status === "accepted",
      providerMessageId: outcome.messageId ?? undefined,
      error: outcome.status === "accepted" ? undefined : outcome.status,
    };
  }
}
