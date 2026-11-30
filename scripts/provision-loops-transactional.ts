import { closeSync, openSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { escapeHtml, renderEmailTemplate } from "../supabase/functions/_shared/email-outbox-worker.ts";
import { events } from "../supabase/functions/_shared/email-gateway/providers.ts";

const fixtureOrigin = "https://fairswap-template.invalid";
const fixtureTitle = "FAIRSWAP_TEMPLATE_TITLE";
const fixtureReason = "FAIRSWAP_TEMPLATE_REASON";
const fixtureRevision = 987654321;
const logo = "https://images.vialoops.com/cmx2ewjt01q5a0kyh0vmjrfqy/cmx2gaoec1unw015qyj1pfveu.png";
const actionLabels = {
  listing_submitted_for_review: "Review Listing",
  listing_approved: "View Your Live Listing",
  listing_rejected: "Update Your Listing",
  account_security_digilocker: "Go to My Account",
};

const plan = events.map((event) => {
  const { subject, text, loopsVariables } = renderEmailTemplate(event, {
    listing_title: fixtureTitle, revision: fixtureRevision, rejection_reason: fixtureReason,
  }, fixtureOrigin, true);
  const actionUrl = loopsVariables?.actionUrl;
  if (!actionUrl) throw new Error("Canonical template action missing");
  const blocks = text.split("\n\n").filter((block) => !block.startsWith("Subject:"));
  const body = blocks.map((block, index) => {
    if (block.includes(actionUrl)) {
      return `<Button href="{data.actionUrl}" bgColor="#065f46">${actionLabels[event]}</Button>`;
    }
    const content = escapeHtml(block.replace(/\nSubject: [^\n]+/, ""))
      .replaceAll(fixtureTitle, "{data.title}").replaceAll(fixtureReason, "{data.reason}")
      .replaceAll(String(fixtureRevision), "{data.revision}");
    if (index === 0) return `<H1>${content}</H1>`;
    return content.split("\n").map((line) => `<Paragraph>${line}</Paragraph>`).join("\n");
  });
  return {
    event, name: `FairSwap Communication Gateway V1 / ${event}`,
    variables: Object.keys(loopsVariables).sort(),
    subject: subject.replaceAll(fixtureTitle, "{data.title}"),
    lmx: [`<Image src="${logo}" alt="FairSwap" />`, ...body].join("\n"),
  };
});

function normalizeLmx(value: string): string {
  return value
    .replace(/^<Style\b[^>]*\/>\s*/, "")
    .replace(/(<Image\b[^>]*?)\s+width="600"(\s*\/>)/g, "$1$2")
    .replaceAll("&quot;", "\"")
    .replace(/>\s+</g, "><")
    .trim();
}

const id = z.string().regex(/^[A-Za-z0-9_-]{8,80}$/);
const resource = z.object({
  id, name: z.string(), draftEmailMessageId: id.nullable(), publishedEmailMessageId: id.nullable(),
  dataVariables: z.array(z.string()), draftEmailMessageContentRevisionId: id.nullable().optional(),
});
const message = z.object({ contentRevisionId: id, lmx: z.string(), subject: z.string(),
  fromName: z.string(), fromEmail: z.string() });
const pageSchema = z.object({
  data: z.array(resource), pagination: z.object({ nextCursor: z.string().nullable() }),
});

async function run() {
  const args = process.argv.slice(2);
  const apply = args.includes("--apply");
  const publish = args.includes("--publish");
  if (args.some((arg) => !["--apply", "--publish", "--dry-run"].includes(arg)) ||
    (publish && !apply) || (apply && args.includes("--dry-run"))) {
    throw new Error("Use --dry-run, --apply, or --apply --publish");
  }
  if (!apply) {
    console.log(JSON.stringify(plan, null, 2));
    return;
  }
  const key = process.env.LOOPS_API_KEY;
  if (!key) throw new Error("LOOPS_API_KEY is required");

  async function api(path: string, data?: object) {
    const response = await fetch(`https://app.loops.so/api/v1${path}`, {
      method: data ? "POST" : "GET",
      headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
      body: data ? JSON.stringify(data) : undefined,
      redirect: "error", signal: AbortSignal.timeout(15_000),
    });
    if (!response.ok) throw new Error(`Loops Content API returned HTTP ${response.status}`);
    return response.json();
  }

  // Serialize local provisioning. After an interrupted create, run again only
  // once the previous request has settled so the name lookup can find it.
  const lock = join(tmpdir(), "fairswap-loops-transactional-v1.lock");
  const descriptor = openSync(lock, "wx", 0o600);
  try {
    const existing: z.infer<typeof resource>[] = [];
    const seen = new Set<string>();
    let cursor: string | null = null;
    do {
      const parameters = new URLSearchParams({ perPage: "50" });
      if (cursor) parameters.set("cursor", cursor);
      const page = pageSchema.parse(await api(`/transactional-emails?${parameters}`));
      existing.push(...page.data);
      cursor = page.pagination.nextCursor;
      if (cursor && seen.has(cursor)) throw new Error("Loops pagination repeated a cursor");
      if (cursor) seen.add(cursor);
    } while (cursor);

    const mapping: Record<string, string> = {};
    for (const item of plan) {
      const matches = existing.filter((template) => template.name === item.name);
      if (matches.length > 1) throw new Error(`Duplicate template names for ${item.event}`);
      let template = matches[0];
      if (!template) template = resource.parse(await api("/transactional-emails", { name: item.name }));
      const path = `/transactional-emails/${template.id}`;
      if (!template.publishedEmailMessageId) {
        const draftId = id.parse(template.draftEmailMessageId);
        const messagePath = `/email-messages/${draftId}`;
        const revision = template.draftEmailMessageContentRevisionId ??
          message.parse(await api(messagePath)).contentRevisionId;
        await api(messagePath, {
          expectedRevisionId: revision, subject: item.subject, fromName: "FairSwap",
          fromEmail: "notifications", emailFormat: "styled", lmx: item.lmx,
        });
        if (!publish) continue;
        await api(`${path}/publish`, {});
        template = resource.parse(await api(path));
      }
      const publishedId = id.parse(template.publishedEmailMessageId);
      const published = message.parse(await api(`/email-messages/${publishedId}`));
      if (published.subject !== item.subject || published.fromName !== "FairSwap" ||
        published.fromEmail !== "notifications" ||
        normalizeLmx(published.lmx) !== normalizeLmx(item.lmx) ||
        JSON.stringify([...template.dataVariables].sort()) !== JSON.stringify(item.variables)) {
        throw new Error(`Published template needs review for ${item.event}`);
      }
      mapping[item.event] = template.id;
    }
    if (Object.keys(mapping).length === events.length) console.log(JSON.stringify(mapping, null, 2));
  } finally {
    closeSync(descriptor);
    unlinkSync(lock);
  }
}

run().catch((error: unknown) => {
  // Zod and network errors may contain unsanitized provider fields.
  const message = error instanceof Error && /^(Use |LOOPS_API_KEY |Loops Content API |Duplicate template |Published template |Loops pagination )/.test(error.message)
    ? error.message : "Loops provisioning failed";
  console.error(message);
  process.exitCode = 1;
});
