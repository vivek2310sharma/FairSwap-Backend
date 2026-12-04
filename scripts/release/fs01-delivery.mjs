import { readFileSync } from 'node:fs';
import { setupOrdinaryGoodsFixture } from '../../tests/ordinary-goods/fixture.mjs';

export const FS01 = Object.freeze({
  id: 'automatic-upload-session-rotation',
  sha256: 'd593abdcf0743396b95a501b5f6242af7a51f3123f307b60439882b71ee2f023',
  path: 'supabase/forward-migrations/automatic-upload-session-rotation/supabase/migrations/20261204180114_automatic_upload_session_rotation.sql',
  statementsSha256: '8e73e9f45101921dfb5e9c535c6e769f3dc814129f76113befe987ce1b7fd9b0',
  relation: 'app_security.retired_posting_session_ids',
  companion: 'tests/canonical-family-chooser/specialist-photo-first.mjs',
  prerequisite: '20261202120000',
  prerequisiteStatementsSha256: '011aa950d5e7b3a3fcb8ca01fa84429553d357ed4546aa016edd8c96f7722577',
});
export const fs01ProbeSql = () => readFileSync(new URL(
  '../../supabase/forward-migrations/automatic-upload-session-rotation/postflight.readonly.sql', import.meta.url,
), 'utf8');
export const FS01_POSTFLIGHT = 'supabase/forward-migrations/automatic-upload-session-rotation/postflight.readonly.sql';

export async function setupFs01Rehearsal(query) {
  await setupOrdinaryGoodsFixture(query);
  await query(readFileSync(new URL(
    '../../supabase/forward-migrations/specialist-photo-first/supabase/migrations/20261202120000_specialist_photo_first.sql',
    import.meta.url,
  ), 'utf8'));
}

export const FS01_BUDGET = Object.freeze({
  id: 'renewable-upload-session-budget',
  sha256: '20bcafe6423695589111a23b9ea788b41d85b09627a51c2936ce95ad5fbaf42b',
  path: 'supabase/forward-migrations/automatic-upload-session-rotation/supabase/migrations/20261204211000_renewable_upload_session_budget.sql',
  statementsSha256: '017c669286936c389a98482fc5d03881df5e3af361ddab118e5bde2db0876316',
  relation: 'app_security.posting_session_allocation_budgets',
  companion: 'tests/canonical-family-chooser/specialist-photo-first.mjs',
  prerequisite: '20261204180114',
  prerequisiteStatementsSha256: FS01.statementsSha256,
});
export const fs01BudgetProbeSql = () => readFileSync(new URL(
  '../../supabase/forward-migrations/automatic-upload-session-rotation/postflight.budget.readonly.sql', import.meta.url,
), 'utf8');
export const FS01_BUDGET_POSTFLIGHT = 'supabase/forward-migrations/automatic-upload-session-rotation/postflight.budget.readonly.sql';

export async function setupFs01BudgetRehearsal(query) {
  await setupFs01Rehearsal(query);
  await query(readFileSync(new URL(
    '../../supabase/forward-migrations/automatic-upload-session-rotation/supabase/migrations/20261204180114_automatic_upload_session_rotation.sql',
    import.meta.url,
  ), 'utf8'));
}
