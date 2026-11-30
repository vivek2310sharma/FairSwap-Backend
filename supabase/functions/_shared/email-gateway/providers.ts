import { z } from "zod";

export const events = [
  "listing_submitted_for_review",
  "listing_approved",
  "listing_rejected",
  "account_security_digilocker",
] as const;
export const providers = ["mailtrap", "brevo", "loops"] as const;
export const providerSchema = z.enum(providers);
export type Provider = z.infer<typeof providerSchema>;

const templates = z.object({
  listing_submitted_for_review: z.string().regex(/^[a-zA-Z0-9_-]{8,80}$/),
  listing_approved: z.string().regex(/^[a-zA-Z0-9_-]{8,80}$/),
  listing_rejected: z.string().regex(/^[a-zA-Z0-9_-]{8,80}$/),
  account_security_digilocker: z.string().regex(/^[a-zA-Z0-9_-]{8,80}$/),
}).strict().refine((mapping) => new Set(Object.values(mapping)).size === events.length);

export const environmentSchema = z.enum(["test", "production"]);
export type GatewayEnvironment = z.infer<typeof environmentSchema>;

export function gatewayEnvironment(url: string): GatewayEnvironment | undefined {
  if (!URL.canParse(url)) return;
  const project = new URL(url);
  if (project.protocol !== "https:" || project.port || project.username || project.password) return;
  if (project.hostname === "wpppxlnbzqynvhpeuavd.supabase.co") return "test";
  if (project.hostname === "kriuhwppxgxsyyrbjsau.supabase.co") return "production";
}

export const gatewaySchema = z.object({
  environment: environmentSchema,
  keys: z.object({
    mailtrap: z.string().trim().min(1).optional(),
    brevo: z.string().trim().min(1).optional(),
    loops: z.string().trim().min(1).optional(),
  }),
  loopsTemplates: templates.optional(),
});

export type GatewayConfig = z.infer<typeof gatewaySchema>;
type Message = { subject: string; html: string; text: string; loopsVariables?: Record<string, string> };
export type Outcome = {
  status: "accepted" | "deferred" | "unavailable" | "restricted" | "rejected" | "ambiguous";
  messageId: string | null;
  httpStatus: number;
  cooldown: number;
};

export function eligibleProviders(config: GatewayConfig, event: string): Provider[] {
  return providers.filter((provider) =>
    config.keys[provider] &&
    (provider !== "loops" || (config.loopsTemplates && events.some((name) => name === event)))
  );
}

export const messageIdSchema = z.string().regex(/^[A-Za-z0-9_+.=@<>:/-]{1,250}$/);
export function normalizeBrevoMessageId(value: unknown): unknown {
  return typeof value === "string" ? value.replace(/^<([^<>]+)>$/, "$1") : value;
}

const sender = { email: "notifications@notify.fairswap.in", name: "FairSwap" };
const endpoints = {
  mailtrap: "https://send.api.mailtrap.io/api/send",
  brevo: "https://api.brevo.com/v3/smtp/email",
  loops: "https://app.loops.so/api/v1/transactional",
};

export async function send(
  provider: Provider, config: GatewayConfig, attempt: string, event: string,
  recipient: string, message: Message, fetchImpl: typeof fetch,
): Promise<Outcome> {
  const key = config.keys[provider];
  const template = events.find((name) => name === event);
  if (!key || (provider === "loops" && (!template || !config.loopsTemplates || !message.loopsVariables))) {
    throw new Error("Reserved provider is not configured");
  }

  const headers: Record<string, string> = { "content-type": "application/json" };
  if (provider === "brevo") headers["api-key"] = key;
  else headers.authorization = `Bearer ${key}`;
  if (provider === "loops") headers["Idempotency-Key"] = attempt;

  const scope = `fairswap-${config.environment}`;
  const body = {
    mailtrap: {
      from: sender, to: [{ email: recipient }], subject: message.subject, html: message.html, text: message.text,
      category: scope, custom_variables: { fairswap_attempt: attempt, fairswap_environment: scope },
    },
    brevo: {
      sender, to: [{ email: recipient }], subject: message.subject,
      htmlContent: message.html, textContent: message.text, tags: [scope, attempt],
    },
    loops: {
      email: recipient, transactionalId: template && config.loopsTemplates?.[template],
      addToAudience: false, dataVariables: message.loopsVariables,
    },
  }[provider];

  let httpStatus = 0;
  try {
    const response = await fetchImpl(endpoints[provider], {
      method: "POST", headers, body: JSON.stringify(body),
      redirect: "error", signal: AbortSignal.timeout(10_000),
    });
    httpStatus = response.status;
    if (httpStatus === 429) {
      const retryAfter = response.headers.get("retry-after");
      const seconds = retryAfter && /^\d+$/.test(retryAfter) ? Number(retryAfter) :
        retryAfter ? Math.ceil((Date.parse(retryAfter) - Date.now()) / 1000) : NaN;
      return {
        status: "deferred", messageId: null, httpStatus,
        cooldown: Math.max(60, Math.min(86_400, Number.isFinite(seconds) ? seconds : 60)),
      };
    }
    if (response.ok) {
      const data = await response.json().catch(() => null);
      const parsedId = messageIdSchema.safeParse(
        provider === "mailtrap" ? data?.message_ids?.[0] : normalizeBrevoMessageId(data?.messageId),
      );
      // Brevo can accept into its own queue. A 2xx without an ID never permits failover.
      if (parsedId.success || provider === "brevo" || (provider === "loops" && data?.success === true)) {
        return { status: "accepted", messageId: parsedId.success ? parsedId.data : null, httpStatus, cooldown: 0 };
      }
    }
    // Only unequivocal authentication failure or a missing Loops template
    // confirms a safe provider-level rejection.
    if (httpStatus === 401 || (provider === "loops" && httpStatus === 404)) {
      return { status: "unavailable", messageId: null, httpStatus, cooldown: 0 };
    }
    // A permission or policy refusal cannot safely be bypassed for this job.
    if (httpStatus === 403) {
      return { status: "restricted", messageId: null, httpStatus, cooldown: 0 };
    }
    if ([400, 404, 413, 422].includes(httpStatus)) {
      return { status: "rejected", messageId: null, httpStatus, cooldown: 0 };
    }
  } catch {
    // A timeout or disconnect can happen after the provider has accepted the send.
  }
  return { status: "ambiguous", messageId: null, httpStatus, cooldown: 0 };
}
