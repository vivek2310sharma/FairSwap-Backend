import type { SupabaseClient } from "@supabase/supabase-js";
import { describe, expect, it, vi } from "vitest";
import { handleOutboxWorkerRequest, processSingleJob, renderEmailTemplate, WorkerConfigSchema, type OutboxRow } from "../../supabase/functions/_shared/email-outbox-worker";
import { eligibleProviders, events, gatewaySchema, send } from "../../supabase/functions/_shared/email-gateway/providers";
import { routeEmail } from "../../supabase/functions/_shared/email-gateway/routing";
import { deliveryWebhook } from "../../supabase/functions/_shared/email-gateway/webhook";
import { refreshAccountUsage } from "../../supabase/functions/_shared/email-gateway/account-usage";

const id = "0d4474a4-bb5c-4c98-9319-dd173035a54c";
const event = "listing_approved";
const email = "example@example.invalid";
const rendered = renderEmailTemplate(event, { listing_title: "Test listing" }, "https://example.invalid", true);
const config = gatewaySchema.parse({
  environment: "test",
  keys: { mailtrap: "mock", brevo: "mock", loops: "mock" },
  loopsTemplates: Object.fromEntries(events.map((name, index) => [name, `template-${index}`])),
});
const job = { id, lock_token: id, event_type: event } as OutboxRow;
const db = (rpc: unknown) => ({ rpc } as SupabaseClient);
const ok = (data: unknown) => ({ data, error: null });

describe("communication gateway", () => {
  it("sends through the Mailtrap live API with attempt correlation", async () => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(Response.json({ success: true, message_ids: ["mailtrap-123"] }));
    expect(await send("mailtrap", config, id, event, email, rendered, fetcher))
      .toMatchObject({ status: "accepted", messageId: "mailtrap-123" });
    const [url, options] = fetcher.mock.calls[0];
    expect(url).toBe("https://send.api.mailtrap.io/api/send");
    expect(JSON.parse(String(options?.body))).toEqual({
      from: { email: "notifications@notify.fairswap.in", name: "FairSwap" }, to: [{ email }],
      subject: rendered.subject, html: rendered.html, text: rendered.text, category: "fairswap-test",
      custom_variables: { fairswap_attempt: id, fairswap_environment: "fairswap-test" },
    });
  });

  it("handles Brevo acceptance including its retry queue", async () => {
    for (const response of [Response.json({ messageId: "<brevo@example.invalid>" }, { status: 201 }), new Response(null, { status: 202 })]) {
      const fetcher = vi.fn<typeof fetch>().mockResolvedValue(response);
      expect((await send("brevo", config, id, event, email, rendered, fetcher)).status).toBe("accepted");
      const [url, options] = fetcher.mock.calls[0];
      expect(url).toBe("https://api.brevo.com/v3/smtp/email");
      expect(JSON.parse(String(options?.body))).toMatchObject({ htmlContent: rendered.html, textContent: rendered.text, tags: ["fairswap-test", id] });
    }
  });

  it("sends Loops data variables with idempotency and audience enrollment disabled", async () => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(Response.json({ success: true }));
    expect(await send("loops", config, id, event, email, rendered, fetcher))
      .toMatchObject({ status: "accepted", messageId: null });
    const [url, options] = fetcher.mock.calls[0];
    expect(url).toBe("https://app.loops.so/api/v1/transactional");
    expect(new Headers(options?.headers).get("Idempotency-Key")).toBe(id);
    expect(JSON.parse(String(options?.body))).toMatchObject({
      transactionalId: "template-1", addToAudience: false,
      dataVariables: { title: "Test listing", actionUrl: "https://example.invalid/account/listings" },
    });
  });

  it("requires a complete verified Loops mapping for supported events", () => {
    expect(eligibleProviders({ environment: "test", keys: config.keys }, event)).toEqual(["mailtrap", "brevo"]);
    expect(eligibleProviders(config, "unknown")).toEqual(["mailtrap", "brevo"]);
    expect(gatewaySchema.safeParse({ environment: "test", keys: config.keys, loopsTemplates: { [event]: "template-1" } }).success).toBe(false);
  });

  it("persists the 429 before routing to the next provider", async () => {
    const rpc = vi.fn().mockResolvedValueOnce(ok({ status: "reserved", provider: "mailtrap", attempt: id }))
      .mockResolvedValueOnce(ok(true))
      .mockResolvedValueOnce(ok({ status: "reserved", provider: "brevo", attempt: id }))
      .mockResolvedValueOnce(ok(true));
    const fetcher = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(null, { status: 429, headers: { "retry-after": "120" } }))
      .mockResolvedValueOnce(Response.json({ messageId: "brevo-123" }, { status: 201 }));
    expect(await routeEmail(db(rpc), job, "listing", config, email, rendered, fetcher))
      .toMatchObject({ success: true, providerMessageId: "brevo-123" });
    expect(rpc.mock.calls[1][1]).toMatchObject({ p_status: "deferred", p_cooldown: 120 });
    expect(rpc.mock.calls[2][1].p_eligible).toEqual(["brevo", "loops"]);
    expect(rpc.mock.invocationCallOrder[1]).toBeLessThan(fetcher.mock.invocationCallOrder[1]);
  });

  it("keeps exhausted jobs queued without selecting Resend", async () => {
    const rpc = vi.fn().mockResolvedValue(ok({ status: "deferred" }));
    const fetcher = vi.fn<typeof fetch>();
    expect(await routeEmail(db(rpc), job, "listing", config, email, rendered, fetcher))
      .toEqual({ success: false, error: "deferred" });
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("does not resend after lost acceptance persistence", async () => {
    const rpc = vi.fn().mockResolvedValueOnce(ok({ status: "reserved", provider: "mailtrap", attempt: id }))
      .mockRejectedValueOnce(new Error("lost database response"))
      .mockResolvedValueOnce(ok({ status: "ambiguous" }));
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(Response.json({ message_ids: ["mailtrap-123"] }));
    await expect(routeEmail(db(rpc), job, "listing", config, email, rendered, fetcher)).rejects.toThrow();
    expect(await routeEmail(db(rpc), job, "listing", config, email, rendered, fetcher))
      .toMatchObject({ error: "ambiguous" });
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it("blocks legacy Resend dispatch after recorded gateway activation", async () => {
    const rpc = vi.fn().mockResolvedValue(ok(true));
    const fetcher = vi.fn<typeof fetch>();
    const request = new Request("https://example.invalid/process-email-outbox", {
      method: "POST", headers: { "x-email-worker-secret": "mock" }, body: "{}",
    });
    const response = await handleOutboxWorkerRequest(request, {
      checkGatewayActivation: true, supabaseUrl: "https://example.invalid", supabaseServiceRoleKey: "mock",
      resendApiKey: "mock", emailFrom: "example@example.invalid", siteUrl: "https://example.invalid",
      emailWorkerSecret: "mock",
    }, db(rpc), fetcher);
    expect(response.status).toBe(500);
    expect(rpc.mock.calls).toEqual([["email_gateway_activated", { p_activate: false, p_environment: null, p_eligible: [] }]]);
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("holds transport failures and undocumented responses as ambiguous", async () => {
    const fetcher = vi.fn<typeof fetch>().mockRejectedValueOnce(new Error("transport"))
      .mockResolvedValueOnce(new Response(null, { status: 503 }))
      .mockResolvedValueOnce(Response.json({ success: true }));
    for (const httpStatus of [0, 503, 200]) {
      expect(await send("mailtrap", config, id, event, email, rendered, fetcher))
        .toMatchObject({ status: "ambiguous", httpStatus });
    }
  });

  it("treats provider restriction errors as terminal for the job", async () => {
    const rpc = vi.fn().mockResolvedValueOnce(ok({ status: "reserved", provider: "mailtrap", attempt: id }))
      .mockResolvedValueOnce(ok(true));
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(new Response("not retained", { status: 403 }));
    expect(await routeEmail(db(rpc), job, "listing", config, email, rendered, fetcher))
      .toMatchObject({ error: "restricted" });
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it("authenticates before parsing and ignores unsupported provider callbacks", async () => {
    const rpc = vi.fn();
    const request = (provider: string) => new Request(`https://example.invalid/email-delivery-webhook/${provider}`, {
      method: "POST", headers: { authorization: "Basic wrong" }, body: "invalid",
    });
    expect((await deliveryWebhook(request("mailtrap"), db(rpc), { environment: "test", mailtrap: "Basic right" })).status).toBe(401);
    expect((await deliveryWebhook(request("loops"), db(rpc), { environment: "test" })).status).toBe(404);
    expect(rpc).not.toHaveBeenCalled();
  });

  it("normalizes Mailtrap JSONL bounce and Brevo complaint without retaining payload fields", async () => {
    const rpc = vi.fn().mockResolvedValue(ok(true));
    const mailtrap = new Request("https://example.invalid/email-delivery-webhook/mailtrap", {
      method: "POST", headers: { authorization: "Basic mock", "content-type": "application/jsonl" },
      body: JSON.stringify({ event: "bounce", message_id: "mailtrap-123", email, sending_stream: "transactional", custom_variables: { fairswap_attempt: id, fairswap_environment: "fairswap-test" } }),
    });
    const brevo = new Request("https://example.invalid/email-delivery-webhook/brevo", {
      method: "POST", headers: { "x-email-gateway-webhook-secret": "mock" },
      body: JSON.stringify({ event: "spam", "message-id": "<brevo@example.invalid>", email, tag: JSON.stringify(["fairswap-test", id]) }),
    });
    const credentials = { environment: "test" as const, mailtrap: "Basic mock", brevo: "mock" };
    expect((await deliveryWebhook(mailtrap, db(rpc), credentials)).status).toBe(200);
    expect((await deliveryWebhook(brevo, db(rpc), credentials)).status).toBe(200);
    expect(rpc.mock.calls).toEqual([
      ["record_email_gateway_event", { p_provider: "mailtrap", p_message_id: "mailtrap-123", p_attempt: id, p_status: "bounced" }],
      ["record_email_gateway_event", { p_provider: "brevo", p_message_id: "brevo@example.invalid", p_attempt: id, p_status: "complained" }],
    ]);
  });

  it("requests callback redelivery after a database failure", async () => {
    const rpc = vi.fn().mockResolvedValue({ data: null, error: {} });
    const request = new Request("https://example.invalid/email-delivery-webhook/brevo", {
      method: "POST", headers: { "x-email-gateway-webhook-secret": "mock" },
      body: JSON.stringify({ event: "delivered", "message-id": "brevo-123", tags: ["fairswap-test"] }),
    });
    expect((await deliveryWebhook(request, db(rpc), { environment: "test", brevo: "mock" })).status).toBe(503);
  });

  it("suspends confirmed credential and missing-template failures before safe failover", async () => {
    const rpc = vi.fn().mockResolvedValueOnce(ok({ status: "reserved", provider: "mailtrap", attempt: id }))
      .mockResolvedValueOnce(ok(true))
      .mockResolvedValueOnce(ok({ status: "reserved", provider: "brevo", attempt: id }))
      .mockResolvedValueOnce(ok(true));
    const fetcher = vi.fn<typeof fetch>().mockResolvedValueOnce(new Response(null, { status: 401 }))
      .mockResolvedValueOnce(Response.json({ messageId: "accepted-123" }, { status: 201 }))
      .mockResolvedValueOnce(new Response(null, { status: 404 }));
    expect(await routeEmail(db(rpc), job, "listing", config, email, rendered, fetcher))
      .toMatchObject({ success: true });
    expect(rpc.mock.calls[1][1]).toMatchObject({ p_status: "unavailable", p_http_status: 401 });
    expect(rpc.mock.calls[2][1].p_eligible).toEqual(["brevo", "loops"]);
    expect(await send("loops", config, id, event, email, rendered, fetcher))
      .toMatchObject({ status: "unavailable", httpStatus: 404 });
  });

  it("rejects activation with an invalid project, quota environment, or provider configuration", async () => {
    const rpc = vi.fn();
    const fetcher = vi.fn<typeof fetch>();
    for (const [url, gateway] of [
      ["https://example.invalid", config],
      ["https://kriuhwppxgxsyyrbjsau.supabase.co", config],
      ["https://wpppxlnbzqynvhpeuavd.supabase.co", { environment: "test", keys: { loops: "mock" } }],
    ] as const) {
      const response = await handleOutboxWorkerRequest(new Request("https://example.invalid"), {
        checkGatewayActivation: true, supabaseUrl: url, supabaseServiceRoleKey: "mock",
        emailFrom: email, siteUrl: "https://example.invalid", emailWorkerSecret: "mock", gateway,
        testRecipients: [email],
      }, db(rpc), fetcher);
      expect(response.status).toBe(500);
    }
    expect(rpc).not.toHaveBeenCalled();
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("rejects unauthenticated callbacks and discards foreign or unscoped events for both providers", async () => {
    const rpc = vi.fn();
    const credentials = { environment: "test" as const, brevo: "mock", mailtrap: "Basic mock" };
    const brevo = (headers: Record<string, string>, tags: string[]) =>
      new Request("https://example.invalid/email-delivery-webhook/brevo", {
        method: "POST", headers,
        body: JSON.stringify({ event: "spam", "message-id": "known-id", tags }),
      });
    expect((await deliveryWebhook(brevo({ authorization: "Basic mock" }, ["fairswap-test"]), db(rpc), credentials)).status).toBe(401);
    expect((await deliveryWebhook(brevo({ "x-email-gateway-webhook-secret": "mock" },
      ["fairswap-production", id]), db(rpc), credentials)).status).toBe(200);
    const mailtrap = new Request("https://example.invalid/email-delivery-webhook/mailtrap", {
      method: "POST", headers: { authorization: "Basic mock" },
      body: JSON.stringify({ events: [{ event: "bounce", message_id: "known-id",
        sending_stream: "transactional", custom_variables: { fairswap_attempt: id },
      }] }),
    });
    expect((await deliveryWebhook(mailtrap, db(rpc), credentials)).status).toBe(200);
    expect(rpc).not.toHaveBeenCalled();
  });

  it("restricts both active and legacy FairSwapTest sends to configured recipients", async () => {
    const testConfig = {
      supabaseUrl: "https://wpppxlnbzqynvhpeuavd.supabase.co", supabaseServiceRoleKey: "mock",
      resendApiKey: "mock", emailFrom: email, siteUrl: "https://example.invalid", emailWorkerSecret: "mock",
    };
    expect(WorkerConfigSchema.safeParse(testConfig).success).toBe(false);
    expect(WorkerConfigSchema.safeParse({ ...testConfig, testRecipients: [" "] }).success).toBe(false);
    for (const gateway of [undefined, config]) {
      const rpc = vi.fn().mockResolvedValue(ok(true));
      const getUserById = vi.fn().mockResolvedValue(ok({ user: { email: "other@example.invalid" } }));
      const client = { rpc, auth: { admin: { getUserById } } } as unknown as SupabaseClient;
      const fetcher = vi.fn<typeof fetch>();
      const parsed = WorkerConfigSchema.parse({ ...testConfig, gateway, testRecipients: [" EXAMPLE@EXAMPLE.INVALID "] });
      expect(await processSingleJob(client, { ...job, payload: {} }, parsed, fetcher))
        .toEqual({ success: false, error: "TEST_RECIPIENT_NOT_ALLOWED" });
      expect(rpc).toHaveBeenCalledWith("fail_email_outbox_job", expect.objectContaining({
        p_error_code: "TEST_RECIPIENT_NOT_ALLOWED", p_is_permanent: true,
      }));
      expect(fetcher).not.toHaveBeenCalled();

      getUserById.mockResolvedValue(ok({ user: { email } }));
      if (gateway) rpc.mockResolvedValueOnce(ok({ status: "reserved", provider: "mailtrap", attempt: id }));
      fetcher.mockResolvedValue(Response.json({ id: "accepted", message_ids: ["accepted"] }));
      expect((await processSingleJob(client, { ...job, payload: {} }, parsed, fetcher)).success).toBe(true);
      expect(fetcher).toHaveBeenCalledTimes(1);
    }
  });

  it("reports only validated provider account counters", async () => {
    const rpc = vi.fn().mockResolvedValueOnce(ok(["resend"])).mockResolvedValue(ok(null));
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(Response.json({
      emails: { daily: { used: 1, limit: 100 }, monthly: { used: 14, limit: 3000 } }, ignored: "irrelevant",
    }));
    await refreshAccountUsage(db(rpc), { resend: "mock" }, fetcher);
    expect(fetcher.mock.calls[0][0]).toBe("https://api.resend.com/usage");
    expect(rpc.mock.calls[1]).toEqual(["store_email_gateway_account_usage", {
      p_provider: "resend", p_daily_used: 1, p_daily_limit: 100,
      p_period_used: 14, p_period_limit: 3000, p_plan_credits: null,
    }]);
  });
});
