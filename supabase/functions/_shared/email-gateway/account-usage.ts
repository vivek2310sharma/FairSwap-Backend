import type { SupabaseClient } from "@supabase/supabase-js";
import { z } from "zod";

const counter = z.number().int().nonnegative().max(2_147_483_647);
const resendWindow = z.object({ used: counter, limit: counter.nullable() });
const schemas = {
  resend: z.object({ emails: z.object({ daily: resendWindow, monthly: resendWindow }) }).transform(
    ({ emails }) => ({
      p_daily_used: emails.daily.used, p_daily_limit: emails.daily.limit,
      p_period_used: emails.monthly.used, p_period_limit: emails.monthly.limit,
    }),
  ),
  mailtrap: z.object({
    sending: z.object({ usage: z.object({
      sent_messages_count: z.object({ current: counter, limit: counter.nullable() }),
    }) }),
  }).transform(({ sending }) => ({
    p_period_used: sending.usage.sent_messages_count.current,
    p_period_limit: sending.usage.sent_messages_count.limit,
  })),
  brevo: z.object({ plan: z.array(z.object({ type: z.string(), creditsType: z.string(), credits: counter })) })
    .transform(({ plan }) => ({
      p_plan_credits: plan.find((item) => item.type === "free" && item.creditsType === "sendLimit")?.credits,
    })),
};
const endpoints = {
  resend: "https://api.resend.com/usage",
  mailtrap: "https://mailtrap.io/api/billing/usage",
  brevo: "https://api.brevo.com/v3/account",
};
type Account = keyof typeof endpoints;

export async function refreshAccountUsage(
  db: SupabaseClient, keys: Partial<Record<Account, string>>, fetchImpl: typeof fetch,
) {
  const configured = (Object.keys(endpoints) as Account[]).filter((provider) => keys[provider]);
  if (!configured.length) return;
  let claimed;
  try {
    claimed = await db.rpc("claim_email_gateway_usage_refresh", { p_providers: configured });
  } catch {
    return;
  }
  if (claimed.error || !Array.isArray(claimed.data)) return;
  await Promise.all(configured.filter((provider) => claimed.data.includes(provider)).map(async (provider) => {
    try {
      const key = keys[provider];
      const response = await fetchImpl(endpoints[provider], {
        headers: provider === "brevo" ? { "api-key": key! } : { authorization: `Bearer ${key}` },
        redirect: "error", signal: AbortSignal.timeout(3_000),
      });
      if (!response.ok) return;
      const usage = schemas[provider].safeParse(await response.json());
      if (!usage.success || Object.values(usage.data).every((value) => value == null)) return;
      await db.rpc("store_email_gateway_account_usage", {
        p_provider: provider, p_daily_used: null, p_daily_limit: null, p_period_used: null,
        p_period_limit: null, p_plan_credits: null, ...usage.data,
      });
    } catch {
      // Monitoring is best effort. Keep the timestamp of the last successful snapshot.
    }
  }));
}
