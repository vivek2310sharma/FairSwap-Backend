import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const migrationPath = resolve(
  import.meta.dirname,
  "../../supabase/forward-migrations/batch-photo-edits/supabase/migrations/20261206120000_batch_photo_edits.sql"
);
const postflightPath = resolve(
  import.meta.dirname,
  "../../supabase/forward-migrations/batch-photo-edits/postflight.readonly.sql"
);

describe("FS-15 batch photo edits migration contract", () => {
  const sql = readFileSync(migrationPath, "utf8");
  const postflight = readFileSync(postflightPath, "utf8");

  it("uses the required hardening header and transaction wrapper", () => {
    expect(sql).toMatch(/^begin;\s+set local lock_timeout = '5s';\s+set local statement_timeout = '30s';/i);
    expect(sql.trimEnd()).toMatch(/commit;$/i);
  });

  it("secures private tables with RLS and revokes all privileges", () => {
    for (const table of [
      "app_security.listing_edit_photo_sessions",
      "app_security.listing_edit_batch_receipts",
      "app_security.listing_batch_save_locks",
    ]) {
      expect(sql).toContain(`alter table ${table} enable row level security;`);
      expect(sql).toContain(table);
    }
    expect(sql).toContain("from public, anon, authenticated, service_role;");
  });

  it("binds edit sessions to owner, listing, and expected_revision and shares the 5-session rotation room", () => {
    expect(sql).toContain("perform app_security.make_posting_session_room(u, false);");
    expect(sql).toContain("LISTING_REVISION_CONFLICT");
    expect(sql).toContain("EDIT_SESSION_ALREADY_SUBMITTED");
    expect(sql).toContain("impl_posting_v2_cleanup");
  });

  it("does not reactivate or reference retired Moderation V2", () => {
    expect(sql).not.toMatch(/app_moderation_v2/i);
    expect(sql).not.toMatch(/moderation_v2_enabled/i);
    expect(postflight).toContain("v1_moderation_triggers_active");
    expect(postflight).toContain("v2_triggers_still_disabled");
  });
});
