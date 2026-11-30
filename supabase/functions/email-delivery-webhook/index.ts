import { createClient } from "@supabase/supabase-js";
import { resolveSecretKey } from "../_shared/supabase-keys.ts";
import { gatewayEnvironment } from "../_shared/email-gateway/providers.ts";
import { deliveryWebhook } from "../_shared/email-gateway/webhook.ts";

declare const Deno: {
  env: { get(key: string): string | undefined };
  serve(handler: (request: Request) => Promise<Response>): void;
};

if (typeof Deno !== "undefined" && typeof Deno.serve === "function") {
  Deno.serve(async (request) => {
    try {
      const env = {
        SUPABASE_URL: Deno.env.get("SUPABASE_URL"),
        SUPABASE_SECRET_KEYS: Deno.env.get("SUPABASE_SECRET_KEYS"),
        SUPABASE_SERVICE_ROLE_KEY: Deno.env.get("SUPABASE_SERVICE_ROLE_KEY"),
      };
      if (!env.SUPABASE_URL) return new Response(null, { status: 503 });
      const environment = gatewayEnvironment(env.SUPABASE_URL);
      if (!environment) return new Response(null, { status: 503 });
      const db = createClient(env.SUPABASE_URL, resolveSecretKey(env), {
        auth: { persistSession: false, autoRefreshToken: false },
      });
      const mailtrap = Deno.env.get("EMAIL_WEBHOOK_MAILTRAP_BASIC");
      return await deliveryWebhook(request, db, {
        environment,
        mailtrap: Deno.env.get("EMAIL_WEBHOOK_MAILTRAP_ISOLATION_VERIFIED") === "true" && mailtrap
          ? `Basic ${mailtrap}` : undefined,
        brevo: Deno.env.get("EMAIL_WEBHOOK_BREVO_ISOLATION_VERIFIED") === "true"
          ? Deno.env.get("EMAIL_WEBHOOK_BREVO_SECRET") : undefined,
      });
    } catch {
      return new Response(null, { status: 503 });
    }
  });
}
