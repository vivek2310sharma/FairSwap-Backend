// FairSwap Edge Function: process-email-outbox
// Triggered by Database Webhook on email_outbox INSERT or scheduled batch runner

import { createClient } from "@supabase/supabase-js";
import { handleOutboxWorkerRequest, WorkerConfigSchema } from "../_shared/email-outbox-worker";
import { gatewayEnvironment } from "../_shared/email-gateway/providers.ts";
import { resolveSecretKey } from "../_shared/supabase-keys.ts";

// Global Deno declaration for type safety
declare const Deno: {
  env: {
    get(key: string): string | undefined;
  };
  serve(handler: (req: Request) => Promise<Response>): void;
};

// Edge function runner
if (typeof Deno !== "undefined" && typeof Deno.serve === "function") {
  Deno.serve(async (req: Request) => {
    // 1. Fail closed on worker configuration (no silent defaults to production values)
    const supabaseUrl = Deno.env.get("SUPABASE_URL");
    let serviceRoleKey: string;
    try {
      serviceRoleKey = resolveSecretKey({
        SUPABASE_URL: supabaseUrl,
        SUPABASE_SECRET_KEYS: Deno.env.get("SUPABASE_SECRET_KEYS"),
        SUPABASE_SERVICE_ROLE_KEY: Deno.env.get("SUPABASE_SERVICE_ROLE_KEY"),
      });
    } catch {
      return new Response(
        JSON.stringify({ error: "Missing or invalid worker configuration" }),
        { status: 500, headers: { "Content-Type": "application/json" } }
      );
    }

    const mode = Deno.env.get("EMAIL_GATEWAY_MODE");
    let gateway;
    try {
      if (mode === "active") {
        const templates = Deno.env.get("EMAIL_GATEWAY_VERIFIED_LOOPS_TEMPLATES");
        gateway = {
          environment: gatewayEnvironment(supabaseUrl ?? ""),
          keys: {
            mailtrap: Deno.env.get("MAILTRAP_API_TOKEN"),
            brevo: Deno.env.get("BREVO_API_KEY"),
            loops: Deno.env.get("LOOPS_API_KEY"),
          },
          loopsTemplates: templates ? JSON.parse(templates) : undefined,
        };
      } else if (mode === "paused") {
        return new Response(null, { status: 503 });
      } else if (mode && mode !== "legacy") {
        throw new Error("Unsupported mode");
      }
    } catch {
      return new Response("Invalid worker configuration", { status: 500 });
    }

    const rawEnv = {
      gateway,
      testRecipients: gatewayEnvironment(supabaseUrl ?? "") === "test"
        ? Deno.env.get("EMAIL_GATEWAY_TEST_RECIPIENTS")?.split(",") : undefined,
      checkGatewayActivation: true,
      accountUsageKeys: mode === "active" ? {
        mailtrap: Deno.env.get("MAILTRAP_USAGE_API_TOKEN"),
        brevo: Deno.env.get("BREVO_API_KEY"),
        resend: Deno.env.get("RESEND_USAGE_API_KEY"),
      } : undefined,
      supabaseUrl,
      supabaseServiceRoleKey: serviceRoleKey,
      resendApiKey: Deno.env.get("RESEND_API_KEY"),
      emailFrom: Deno.env.get("EMAIL_FROM"),
      siteUrl: Deno.env.get("SITE_URL"),
      emailWorkerSecret: Deno.env.get("EMAIL_WORKER_SECRET"),
    };

    const parsedConfig = WorkerConfigSchema.safeParse(rawEnv);
    if (!parsedConfig.success) {
      return new Response(
        JSON.stringify({ error: "Missing or invalid worker configuration" }),
        { status: 500, headers: { "Content-Type": "application/json" } }
      );
    }

    const config = parsedConfig.data;
    const supabase = createClient(config.supabaseUrl, config.supabaseServiceRoleKey, {
      auth: { persistSession: false, autoRefreshToken: false },
    });

    return handleOutboxWorkerRequest(req, config, supabase);
  });
}
