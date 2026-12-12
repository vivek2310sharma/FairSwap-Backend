import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { verifyRemotePostflight } from '../../scripts/release/reusable-supabase-release.mjs';

const migration = 'supabase/forward-migrations/specialist-photo-first/supabase/migrations/20261202120000_specialist_photo_first.sql';
const photoParity = 'supabase/forward-migrations/post-ad-staging-parity/supabase/migrations/20261130110000_post_ad_family_photo_parity.sql';

export async function verifySpecialistPhotoFirst(db) {
  const scalar = async (sql, args) => Object.values((await db.query(sql, args)).rows[0])[0];
  const owner = randomUUID();
  const other = randomUUID();
  const city = randomUUID();
  const locality = randomUUID();
  await db.exec(`
    alter table public.listings alter column seller_id set default auth.uid();
    insert into public.app_system_settings(setting_key,setting_value) values('identity_verification_required','true');
    create function app_security.enforce_verified_actor(uuid,boolean) returns void language plpgsql as $$
    begin
      if current_setting('request.identity',true) is distinct from 'verified' then
        raise exception 'IDENTITY_VERIFICATION_REQUIRED';
      end if;
    end $$;
    create or replace function auth.jwt() returns jsonb language sql as $$
      select jsonb_build_object('role',current_setting('role',true))
    $$;
  `);
  await db.exec(readFileSync(photoParity, 'utf8'));
  await db.exec(readFileSync(migration, 'utf8'));
  const postflight = 'supabase/forward-migrations/specialist-photo-first/postflight.readonly.sql';
  const checks = (await db.exec(readFileSync(postflight, 'utf8'))).find(result => result.rows.length).rows[0].jsonb_build_object;
  assert.equal(Object.keys(checks).length, 5);
  assert.ok(Object.values(checks).every(Boolean));
  for (const environment of ['FairSwapTest','FairSwapProd']) {
    assert.deepEqual(await verifyRemotePostflight(environment, 'specialist-photo-first', 'fixture', {}, (_cmd,args) => {
      assert.equal(args.at(-1), readFileSync(postflight, 'utf8'));
      return JSON.stringify(checks);
    }), checks);
  }
  await assert.rejects(() => verifyRemotePostflight('FairSwapProd', 'specialist-photo-first', 'fixture', {},
    () => JSON.stringify({ ...checks, exact_active_paths: false })), /POSTFLIGHT_FAILED/);
  await db.query('insert into auth.users values($1),($2)', [owner, other]);
  await db.query("insert into public.cities values($1,true,'Synthetic city','Synthetic state')", [city]);
  await db.query("insert into public.localities values($1,$2,true,'Synthetic locality')", [locality, city]);
  await db.query("insert into public.postal_pincode_localities values('560034',$1)", [locality]);

  const paths = (await db.query(`
    select 'v2-cars' chooser,c.category_id,c.version_id,c.source_path,c.fields,null::text basis from public.car_category_contracts c
    union all
    select 'v2-motorcycles-scooters',c.category_id,c.version_id,c.source_path,c.fields,null from public.vehicle_category_contracts c
    union all
    select case when c.source_path->>1='Residential for Rent' then 'v2-houses-apartments'
      when c.source_path->>2='Flatmates & Shared Rooms' then 'v2-flatmates-shared-rooms'
      else 'v2-pg-hostels-guest-houses' end,c.category_id,c.version_id,c.source_path,c.fields,c.definition->>'basis'
      from public.property_category_contracts c
    order by chooser,source_path
  `)).rows;
  assert.equal(paths.length, 28);
  const completed = new Set();

  const actor = async (id, verified = true) => {
    await db.exec('reset role; set role authenticated');
    await db.query("select set_config('request.user',$1,false),set_config('request.identity',$2,false)", [id, verified ? 'verified' : 'required']);
  };
  const upload = async (snapshot, media) => {
    const attempt = snapshot.media.find(photo => photo.id === media).attempt;
    await db.exec('set role service_role');
    assert.equal(await scalar('select public.posting_v2_media_ready($1,$2,$3,1024,64,64)', [snapshot.session.id, media, attempt]), true);
    await db.exec('reset role');
  };

  const first = paths[0];
  const call = (id, operation, media = null, selected = null) =>
    scalar('select public.specialist_photo_session($1,$2,$3,$4,$5,$6,$7)',
      [id, first.chooser, first.category_id, first.version_id, operation, media, selected]);
  await actor(owner);
  const slots = [];
  for (let i=0; i<5; i++) slots.push((await call(randomUUID(), 'create')).session.id);
  await assert.rejects(() => call(randomUUID(), 'create'), /UPLOAD_SESSION_LIMIT/);
  const photo = randomUUID();
  await upload(await call(slots[0], 'reserve', photo), photo);
  await actor(owner);
  assert.equal((await call(slots[0], 'prepare', null, [photo])).session.state, 'finalizing');
  assert.equal((await call(slots[0], 'retire')).session.state, 'expired');
  await assert.rejects(() => call(slots[0], 'prepare', null, [photo]), /UPLOAD_SESSION_EXPIRED/);
  assert.equal(await scalar('select count(*)::int from public.posting_staged_media where id=$1', [photo]), 1);
  slots.push((await call(randomUUID(), 'create')).session.id);
  await assert.rejects(() => call(randomUUID(), 'create'), /UPLOAD_SESSION_LIMIT/);
  for (const slot of slots) await call(slot, 'retire');

  await db.exec('reset role');
  await db.exec(readFileSync('supabase/forward-migrations/automatic-upload-session-rotation/supabase/migrations/20261204180114_automatic_upload_session_rotation.sql', 'utf8'));
  await db.exec(readFileSync('supabase/forward-migrations/automatic-upload-session-rotation/supabase/migrations/20261204211000_renewable_upload_session_budget.sql', 'utf8'));
  const rotationOwner = randomUUID();
  await db.query('insert into auth.users values($1)', [rotationOwner]);
  const goodsSlug = await scalar('select slug from app_security.ordinary_goods_contracts_v3 where enabled order by slug limit 1');
  const goods = (id, operation) => scalar('select public.ordinary_goods_session_v3($1,$2,$3)', [goodsSlug, id, operation]);
  await actor(rotationOwner);
  const specialistIds = [];
  const nonces = [];
  for (let i = 0; i < 4; i++) {
    nonces.push(randomUUID());
    specialistIds.push((await call(nonces[i], 'create')).session.id);
  }
  const goodsId = (await goods(randomUUID(), 'create')).session.id;
  const [uploading, finalizing, oldestEligible, last] = specialistIds;
  const leasedPhoto = randomUUID();
  await call(uploading, 'reserve', leasedPhoto);
  const preparedPhoto = randomUUID();
  await upload(await call(finalizing, 'reserve', preparedPhoto), preparedPhoto);
  await actor(rotationOwner);
  await call(finalizing, 'prepare', null, [preparedPhoto]);
  const readyPhoto = randomUUID();
  await upload(await call(oldestEligible, 'reserve', readyPhoto), readyPhoto);
  await db.query(
    "update public.posting_upload_sessions set created_at=now()-ordinality*interval '1 minute' from unnest($1::uuid[]) with ordinality as ordered(id, ordinality) where posting_upload_sessions.id=ordered.id",
    [[last, goodsId, oldestEligible, finalizing, uploading]],
  );
  const originalCleanup = await scalar('select cleanup_after from public.posting_upload_sessions where id=$1', [oldestEligible]);
  await actor(rotationOwner);
  await db.exec('reset role');
  await assert.rejects(() => scalar(
    "select app_security.impl_posting_session_core_v1($1,'create_empty',null,(select category_id from app_security.ordinary_goods_contracts_v3 where slug=$2))",
    [randomUUID(), goodsSlug],
  ), /UPLOAD_SESSION_LIMIT/);
  await actor(rotationOwner);
  assert.equal((await call(oldestEligible, 'read')).media[0].state, 'ready');
  assert.equal((await goods(goodsId, 'read')).session.state, 'open');
  const sixthRequest = randomUUID();
  const sixth = (await goods(sixthRequest, 'create')).session.id;
  assert.equal((await goods(sixthRequest, 'create')).session.id, sixth);
  await assert.rejects(() => call(oldestEligible, 'read'), /UPLOAD_SESSION_EXPIRED/);
  assert.equal((await call(uploading, 'read')).media[0].state, 'uploading');
  assert.equal((await call(finalizing, 'read')).session.state, 'finalizing');
  const seventhRequest = randomUUID();
  const seventh = (await call(seventhRequest, 'create')).session.id;
  assert.equal((await call(seventhRequest, 'create')).session.id, seventh);
  await assert.rejects(() => goods(goodsId, 'read'), /UPLOAD_SESSION_EXPIRED/);
  await actor(other);
  await assert.rejects(() => call(oldestEligible, 'read'), /UPLOAD_SESSION_UNAVAILABLE/);
  await db.exec('reset role');
  assert.equal(await scalar("select count(*)::int from public.posting_upload_sessions where owner_id=$1 and state in ('open','finalizing')", [rotationOwner]), 5);
  assert.deepEqual(await scalar('select cleanup_after from public.posting_upload_sessions where id=$1', [oldestEligible]), originalCleanup);
  await db.exec('set role service_role');
  assert.equal((await scalar("select public.posting_v2_cleanup('claim')")).some(entry => entry.id === oldestEligible), false);
  await db.exec('reset role');
  await db.query("update public.posting_upload_sessions set cleanup_after=now()-interval '1 second' where id=any($1::uuid[])", [[oldestEligible, goodsId]]);
  await db.exec('set role service_role');
  const rotated = (await scalar("select public.posting_v2_cleanup('claim')")).find(entry => entry.id === oldestEligible);
  assert.equal(rotated.submitted, false);
  assert.deepEqual(rotated.media.map(media => media.id), [readyPhoto]);
  await scalar("select public.posting_v2_cleanup('ack',$1)", [oldestEligible]);
  await scalar("select public.posting_v2_cleanup('ack',$1)", [goodsId]);
  await actor(rotationOwner);
  await assert.rejects(() => call(nonces[2], 'create'), /UPLOAD_SESSION_EXPIRED/);
  await assert.rejects(() => goods(goodsId, 'create'), /UPLOAD_SESSION_EXPIRED/);
  await assert.rejects(() => goods(goodsId, 'read'), /UPLOAD_SESSION_EXPIRED/);
  await db.exec('reset role');
  const cappedOwner = randomUUID();
  await db.query('insert into auth.users values($1)', [cappedOwner]);
  await actor(cappedOwner);
  const lastLive = (await goods(randomUUID(), 'create')).session.id;
  await db.exec('reset role');
  const oldReplayId = randomUUID();
  await db.query(
    'insert into app_security.retired_posting_session_ids(id,owner_id,tablet,protected) select gen_random_uuid(),$1,false,false from generate_series(1,9999)',
    [cappedOwner],
  );
  await db.query(
    'insert into app_security.retired_posting_session_ids(id,owner_id,tablet,protected) values($1,$2,false,false)',
    [oldReplayId, cappedOwner],
  );
  const protectedId = randomUUID();
  await db.query('insert into app_security.retired_posting_session_ids(id,owner_id,tablet,protected) values($1,$2,false,true)', [protectedId, cappedOwner]);
  await actor(cappedOwner);
  assert.equal((await goods(lastLive, 'create')).session.id, lastLive);
  // 10,000+ retired history rows no longer permanently block allocation when budget remains.
  const postHistoryId = (await goods(randomUUID(), 'create')).session.id;
  assert.ok(postHistoryId && postHistoryId !== lastLive);
  await db.exec('reset role');
  // Deleting a session retains all replay identifiers (no pruning) even past 2,000+ retired rows.
  await db.query("update public.posting_upload_sessions set created_at=now()-interval '31 days', cleanup_after=now()-interval '1 second' where id=$1", [postHistoryId]);
  await db.exec('set role service_role');
  await scalar("select public.posting_v2_cleanup('claim')");
  await scalar("select public.posting_v2_cleanup('ack',$1)", [postHistoryId]);
  await db.exec('reset role');
  assert.equal(await scalar('select count(*)::int from app_security.retired_posting_session_ids where owner_id=$1 and not protected', [cappedOwner]), 10001);
  assert.equal(await scalar('select count(*)::int from app_security.retired_posting_session_ids where owner_id=$1 and protected and id=$2', [cappedOwner, protectedId]), 1);
  await actor(cappedOwner);
  await assert.rejects(() => goods(oldReplayId, 'create'), /UPLOAD_SESSION_EXPIRED/);
  await assert.rejects(() => goods(postHistoryId, 'create'), /UPLOAD_SESSION_EXPIRED/);
  await assert.rejects(() => goods(protectedId, 'create'), /UPLOAD_SESSION_PROTECTED/);
  await db.exec('reset role');
  // Exhausting the renewable allocation budget blocks new sessions but preserves live idempotent retries.
  await db.query('update app_security.posting_session_allocation_budgets set tokens = 0, refilled_at = now() where owner_id = $1', [cappedOwner]);
  await actor(cappedOwner);
  assert.equal((await goods(lastLive, 'create')).session.id, lastLive);
  await assert.rejects(() => goods(randomUUID(), 'create'), /UPLOAD_SESSION_HISTORY_LIMIT/);
  await assert.rejects(() => scalar('select count(*) from app_security.retired_posting_session_ids'), /permission denied/);
  await assert.rejects(() => scalar('select count(*) from app_security.posting_session_allocation_budgets'), /permission denied/);
  // Advancing the refill clock renews the allocation budget (50/24h => 1 token per 1728s).
  await db.exec('reset role');
  await db.query("update app_security.posting_session_allocation_budgets set refilled_at = now() - interval '30 minutes' where owner_id = $1", [cappedOwner]);
  await actor(cappedOwner);
  assert.ok((await goods(randomUUID(), 'create')).session.id);
  await db.exec('reset role');
  await db.query('delete from auth.users where id=$1', [cappedOwner]);
  assert.equal(await scalar('select count(*)::int from app_security.retired_posting_session_ids where owner_id=$1', [cappedOwner]), 0);
  assert.equal(await scalar('select count(*)::int from app_security.posting_session_allocation_budgets where owner_id=$1', [cappedOwner]), 0);
  await db.query("update public.posting_upload_sessions set cleanup_after=now()-interval '1 second' where id=$1", [lastLive]);
  await db.exec('set role service_role');
  await scalar("select public.posting_v2_cleanup('claim')");
  await scalar("select public.posting_v2_cleanup('ack',$1)", [lastLive]);
  await db.exec('reset role');
  assert.equal(await scalar('select count(*)::int from app_security.retired_posting_session_ids where owner_id=$1', [cappedOwner]), 0);
  assert.equal(await scalar('select count(*)::int from public.posting_upload_sessions where id=$1', [lastLive]), 0);
  await actor(cappedOwner);
  await assert.rejects(() => goods(lastLive, 'create'), /UPLOAD_SESSION_UNAVAILABLE|Eligible account/);
  await db.exec('reset role');
  console.log('PASS: speculative preparation preserves drafts, replay history is bounded and private, and account deletion leaves cleanup available.');
  console.log('PASS: shared sixth/seventh rotation, retry, lease and submission protection, owner isolation, cleanup and replay.');

  if (db.connect) {
    const concurrent = await db.connect();
    const nonce = randomUUID();
    const allocate = (connection, request) => connection.query(
      'select public.ordinary_goods_session_v3($1,$2,$3) result', [goodsSlug, request, 'create'],
    ).then(({rows}) => rows[0].result.session.id);
    try {
      await actor(rotationOwner);
      await concurrent.query("set role authenticated");
      await concurrent.query("select set_config('request.user',$1,false),set_config('request.identity','verified',false)", [rotationOwner]);
      await db.exec('begin');
      let retry;
      let original;
      try {
        original = await allocate(db, nonce);
        retry = allocate(concurrent, nonce);
        // Observe the second connection waiting on the first transaction's seller lock.
        for (let attempt = 0; attempt < 100; attempt++) {
          const waiting = await scalar(
            'select cardinality(pg_blocking_pids($1)) > 0', [concurrent.processID],
          );
          if (waiting) break;
          if (attempt === 99) assert.fail('Simultaneous retry never waited on the seller lock');
          await new Promise(resolve => setTimeout(resolve, 10));
        }
      } finally {
        await db.exec('commit');
      }
      assert.equal(await retry, original);
      const allocated = await Promise.all([allocate(db, randomUUID()), allocate(concurrent, randomUUID())]);
      assert.equal(new Set(allocated).size, 2);
    } finally {
      await concurrent.end();
      await db.exec('reset role');
    }
    assert.equal(await scalar("select count(*)::int from public.posting_upload_sessions where owner_id=$1 and state in ('open','finalizing')", [rotationOwner]), 5);
    console.log('PASS: simultaneous retry and distinct allocations on two PostgreSQL connections.');
  }

  // ---- #444: upload session rotation & 256 MiB cleanup-backlog safeguard ---
  await db.exec('reset role');
  await db.exec(readFileSync('supabase/forward-migrations/upload-session-rotation-cleanup/supabase/migrations/20261210100000_upload_session_rotation_cleanup.sql', 'utf8'));
  const cleanupPostflight = 'supabase/forward-migrations/upload-session-rotation-cleanup/postflight.readonly.sql';
  const cleanupChecks = (await db.exec(readFileSync(cleanupPostflight, 'utf8'))).find(result => result.rows.length).rows[0].jsonb_build_object;
  assert.equal(Object.keys(cleanupChecks).length, 10);
  assert.ok(Object.values(cleanupChecks).every(Boolean));
  for (const environment of ['FairSwapTest', 'FairSwapProd']) {
    assert.deepEqual(await verifyRemotePostflight(environment, 'upload-session-rotation-cleanup', 'fixture', {}, (_cmd, args) => {
      assert.equal(args.at(-1), readFileSync(cleanupPostflight, 'utf8'));
      return JSON.stringify(cleanupChecks);
    }), cleanupChecks);
  }
  await assert.rejects(() => verifyRemotePostflight('FairSwapProd', 'upload-session-rotation-cleanup', 'fixture', {},
    () => JSON.stringify({ ...cleanupChecks, rotation_enforces_backlog_limit: false })), /REUSABLE_RELEASE_UPLOAD_SESSION_ROTATION_CLEANUP_POSTFLIGHT_FAILED/);

  const backlogOwner = randomUUID();
  await db.query('insert into auth.users values($1)', [backlogOwner]);
  for (let i = 0; i < 6; i++) {
    const legacyId = randomUUID();
    await db.query(
      "insert into public.posting_upload_sessions(id,owner_id,state,created_at,expires_at,cleanup_after) values($1,$2,'expired',now()-interval '2 days',now()-interval '1 day',now()+interval '20 hours')",
      [legacyId, backlogOwner]);
    await db.query(
      "insert into public.posting_staged_media(id,session_id,state,attempt,lease_until,file_size,width,height) values($1,$2,'ready',$3,now()-interval '1 minute',1024,64,64)",
      [randomUUID(), legacyId, randomUUID()]);
  }
  await actor(backlogOwner);
  const backlogSessions = [];
  for (let i = 0; i < 5; i++) {
    const sessionId = (await call(randomUUID(), 'create')).session.id;
    const photoId = randomUUID();
    await upload(await call(sessionId, 'reserve', photoId), photoId);
    await actor(backlogOwner);
    backlogSessions.push(sessionId);
  }
  await db.exec('reset role');
  await db.query(
    "update public.posting_upload_sessions set created_at=now()-ordinality*interval '1 minute' from unnest($1::uuid[]) with ordinality as ordered(id, ordinality) where posting_upload_sessions.id=ordered.id",
    [[...backlogSessions].reverse()]);
  await actor(backlogOwner);
  assert.ok((await call(randomUUID(), 'create')).session.id);
  await db.exec('reset role');
  // Six expired sessions still retain staged media and the oldest safely
  // eligible active session is rotated with immediate cleanup eligibility.
  assert.equal(await scalar('select state from public.posting_upload_sessions where id=$1', [backlogSessions[0]]), 'expired');
  assert.equal(await scalar("select count(*)::int from public.posting_upload_sessions where owner_id=$1 and state in ('open','finalizing') and expires_at>now()", [backlogOwner]), 5);
  assert.equal(await scalar('select cleanup_after <= now() from public.posting_upload_sessions where id=$1', [backlogSessions[0]]), true);
  await db.exec('set role service_role');
  const backlogClaim = (await scalar("select public.posting_v2_cleanup('claim')")).find(entry => entry.id === backlogSessions[0]);
  assert.ok(backlogClaim);
  assert.equal(backlogClaim.submitted, false);
  assert.equal(backlogClaim.media.length, 1);
  await db.exec('reset role');
  // An existing-ad photo edit session belongs to a saved server listing and is
  // never rotated, so the next eligible session is rotated instead.
  await db.exec(`create table if not exists app_security.listing_edit_photo_sessions (
    session_id uuid primary key, listing_id uuid not null, owner_id uuid not null)`);
  await db.query('insert into app_security.listing_edit_photo_sessions(session_id,listing_id,owner_id) values($1,$2,$3)',
    [backlogSessions[1], randomUUID(), backlogOwner]);
  await actor(backlogOwner);
  assert.ok((await call(randomUUID(), 'create')).session.id);
  await db.exec('reset role');
  assert.equal(await scalar('select state from public.posting_upload_sessions where id=$1', [backlogSessions[1]]), 'open');
  assert.equal(await scalar('select count(*)::int from public.posting_staged_media where session_id=$1', [backlogSessions[1]]), 1);
  assert.equal(await scalar('select state from public.posting_upload_sessions where id=$1', [backlogSessions[2]]), 'expired');
  assert.equal(await scalar('select cleanup_after <= now() from public.posting_upload_sessions where id=$1', [backlogSessions[2]]), true);

  // Real behavioral 256 MiB cleanup-backlog safeguard (server-controlled, no GUC).
  const storageOwner = randomUUID();
  await db.query('insert into auth.users values($1)', [storageOwner]);
  const insertSizedMedia = async (sessionId, count, fileSize = 5242880) => {
    for (let i = 0; i < count; i++) {
      await db.query(
        "insert into public.posting_staged_media(id,session_id,state,attempt,lease_until,file_size,width,height) values($1,$2,'ready',$3,now()-interval '1 minute',$4,64,64)",
        [randomUUID(), sessionId, randomUUID(), fileSize]);
    }
  };
  // 2 genuinely active sessions holding 50 MiB (excluded from backlog).
  for (let i = 0; i < 2; i++) {
    const activeId = randomUUID();
    await db.query(
      "insert into public.posting_upload_sessions(id,owner_id,state,created_at,expires_at,cleanup_after) values($1,$2,'open',now()-interval '10 minutes',now()+interval '1 hour',now()+interval '1 hour')",
      [activeId, storageOwner]);
    await insertSizedMedia(activeId, 5, 5242880);
  }
  // 1 submitted session holding 25 MiB (excluded from backlog).
  const submittedListing = randomUUID();
  const submittedSession = randomUUID();
  await db.query(
    "insert into public.posting_upload_sessions(id,owner_id,state,listing_id,submitted_at,created_at,expires_at,cleanup_after) values($1,$2,'submitted',$3,now(),now()-interval '1 hour',now()-interval '30 minutes',now()+interval '1 hour')",
    [submittedSession, storageOwner, submittedListing]);
  await insertSizedMedia(submittedSession, 5, 5242880);
  // 8 expired sessions: 7 with 7 * 5 MiB = 245 MiB, plus 1 with 2 * 5 MiB = 10 MiB => 255 MiB < 256 MiB.
  const firstExpired = randomUUID();
  await db.query(
    "insert into public.posting_upload_sessions(id,owner_id,state,created_at,expires_at,cleanup_after) values($1,$2,'expired',now()-interval '2 days',now()-interval '1 day',now()-interval '1 second')",
    [firstExpired, storageOwner]);
  await insertSizedMedia(firstExpired, 2, 5242880);
  for (let i = 0; i < 7; i++) {
    const expId = randomUUID();
    await db.query(
      "insert into public.posting_upload_sessions(id,owner_id,state,created_at,expires_at,cleanup_after) values($1,$2,'expired',now()-interval '2 days',now()-interval '1 day',now()+interval '20 hours')",
      [expId, storageOwner]);
    await insertSizedMedia(expId, 7, 5242880);
  }
  // Total stored across active + submitted + expired = 330 MiB > 256 MiB, while backlog = 255 MiB < 256 MiB.
  // Allocation succeeds below the backlog limit.
  await actor(storageOwner);
  assert.ok((await call(randomUUID(), 'create')).session.id);
  await db.exec('reset role');
  assert.equal(await scalar("select count(*)::int from public.posting_upload_sessions where owner_id=$1 and state in ('open','finalizing') and expires_at>now()", [storageOwner]), 3);

  // Pushing expired backlog to 260 MiB (>= 256 MiB) rejects allocation even with < 5 active sessions.
  await insertSizedMedia(firstExpired, 1, 5242880);
  await actor(storageOwner);
  await assert.rejects(() => call(randomUUID(), 'create'), /UPLOAD_SESSION_LIMIT/);

  // Cleanup removes firstExpired (15 MiB), dropping backlog to 245 MiB < 256 MiB, and allocation succeeds again.
  await db.exec('set role service_role');
  const firstClaim = (await scalar("select public.posting_v2_cleanup('claim')")).find(entry => entry.id === firstExpired);
  assert.ok(firstClaim);
  assert.equal(firstClaim.media.length, 3);
  await scalar("select public.posting_v2_cleanup('ack',$1)", [firstExpired]);
  await actor(storageOwner);
  assert.ok((await call(randomUUID(), 'create')).session.id);
  await db.exec('reset role');
  assert.equal(await scalar("select count(*)::int from public.posting_upload_sessions where owner_id=$1 and state in ('open','finalizing') and expires_at>now()", [storageOwner]), 4);

  // A naturally expired session whose state has not yet changed to 'expired'
  // (plus NULL file_size counted at the 5 MiB ceiling) also counts toward the limit.
  const naturalExpired = randomUUID();
  await db.query(
    "insert into public.posting_upload_sessions(id,owner_id,state,created_at,expires_at,cleanup_after) values($1,$2,'finalizing',now()-interval '2 hours',now()-interval '1 minute',now()-interval '1 second')",
    [naturalExpired, storageOwner]);
  await insertSizedMedia(naturalExpired, 2, 5242880);
  await insertSizedMedia(naturalExpired, 1, null);
  await actor(storageOwner);
  await assert.rejects(() => call(randomUUID(), 'create'), /UPLOAD_SESSION_LIMIT/);

  // Once cleanup removes the naturally expired session, allocation succeeds again.
  await db.exec('set role service_role');
  const naturalClaim = (await scalar("select public.posting_v2_cleanup('claim')")).find(entry => entry.id === naturalExpired);
  assert.ok(naturalClaim);
  assert.equal(naturalClaim.media.length, 3);
  await scalar("select public.posting_v2_cleanup('ack',$1)", [naturalExpired]);
  await actor(storageOwner);
  assert.ok((await call(randomUUID(), 'create')).session.id);
  await db.exec('reset role');
  console.log('PASS: #444 rotation, edit-session protection, and 256 MiB cleanup-backlog safeguard behavioral checks.');




  // At the audited shape (five protected sessions with ready media), only the
  // speculative blank allocation is expected to fail. Each genuine allocator
  // can rotate another safe session and reserve its first photo.
  await db.exec(readFileSync('supabase/forward-migrations/posting-v2/activation/supabase/migrations/20261025135152_activate_posting_v2_mobiles.sql', 'utf8'));
  await db.exec(readFileSync('supabase/forward-migrations/tablets-v1/activation/supabase/migrations/20261102170611_activate_tablets_v1.sql', 'utf8'));
  const mixedOwner = randomUUID();
  await db.query('insert into auth.users values($1)', [mixedOwner]);
  const phone = (id, operation, mediaId = null) =>
    scalar('select public.posting_v2_session($1,$2,$3)', [id, operation, mediaId]);
  for (let i = 0; i < 5; i++) {
    await actor(mixedOwner);
    const id = (await phone(randomUUID(), 'create')).session.id;
    const mediaId = randomUUID();
    await upload(await phone(id, 'reserve', mediaId), mediaId);
    await db.query("update public.posting_upload_sessions set created_at=now()-$2::int*interval '1 minute' where id=$1", [id, 10 - i]);
  }
  await actor(mixedOwner);
  await assert.rejects(() => phone(randomUUID(), 'create_empty'), /UPLOAD_SESSION_LIMIT/);
  const genuineAllocators = [
    phone,
    (id, operation, mediaId = null) => operation === 'reserve'
      ? phone(id, operation, mediaId)
      : scalar('select public.tablet_v1_session($1,$2)', [id, operation]),
    (id, operation, mediaId = null) => scalar('select public.wearable_v1_session($1,$2,$3)', [id, operation, mediaId]),
    (id, operation, mediaId = null) => scalar('select public.ordinary_goods_session_v3($1,$2,$3,$4)', [goodsSlug, id, operation, mediaId]),
    call,
  ];
  for (const [index, allocate] of genuineAllocators.entries()) {
    await actor(mixedOwner);
    const request = randomUUID();
    const operation = index === 1 || index === 2 ? 'acquire_draft' : 'create';
    const id = (await allocate(request, operation)).session.id;
    assert.equal((await allocate(request, operation)).session.id, id);
    const mediaId = randomUUID();
    await upload(await allocate(id, 'reserve', mediaId), mediaId);
    assert.equal(await scalar("select count(*)::int from public.posting_upload_sessions where owner_id=$1 and state='open'", [mixedOwner]), 5);
  }
  assert.equal(await scalar("select count(*)::int from public.posting_upload_sessions where owner_id=$1 and state='expired' and cleanup_after <= now()", [mixedOwner]), 5);
  console.log('PASS: speculative capacity rejected, genuine phone, tablet, wearable, goods and specialist uploads rotated eligible protected sessions.');

  const validationMigration = 'supabase/forward-migrations/posting-validation/supabase/migrations/20261212120000_posting_validation.sql';
  await db.exec(readFileSync(validationMigration, 'utf8'));
  const postflightSql = readFileSync('supabase/forward-migrations/posting-validation/postflight.readonly.sql', 'utf8');
  const postingValidationChecks = (await db.exec(postflightSql)).find(result => result.rows.length).rows[0].jsonb_build_object;
  assert.ok(Object.values(postingValidationChecks).every(Boolean));
  await verifyRemotePostflight('FairSwapTest', 'posting-validation', 'fixture', {}, () => JSON.stringify(postingValidationChecks));
  await assert.rejects(() => verifyRemotePostflight('FairSwapProd', 'posting-validation', 'fixture', {},
    () => JSON.stringify({ ...postingValidationChecks, storage_write_guard: false })), /POSTFLIGHT_FAILED/);

  for (const path of paths) {
    const { chooser, category_id, version_id, source_path, fields, basis } = path;
    const nonce = randomUUID();
    const media = [randomUUID(), randomUUID()];
    const binding = [nonce, chooser, category_id, version_id];
    const session = (operation, mediaId = null, selected = null, args = binding) =>
      scalar('select public.specialist_photo_session($1,$2,$3,$4,$5,$6,$7)', [...args, operation, mediaId, selected]);
    const property = source_path[0] === 'Property';
    const group = property ? 'property' : chooser;
    const wrongChooser = property ? (chooser === 'v2-houses-apartments' ? 'v2-pg-hostels-guest-houses' : 'v2-houses-apartments') : 'v2-houses-apartments';
    await actor(owner, false);
    await assert.rejects(() => session('create'), /IDENTITY_VERIFICATION_REQUIRED/);
    await actor(owner);
    await assert.rejects(() => session('create', null, null, [nonce, wrongChooser, category_id, version_id]), /SPECIALIST_CATEGORY_UNAVAILABLE/);
    await assert.rejects(() => session('create', null, null, [nonce, chooser, category_id, randomUUID()]), /SPECIALIST_CATEGORY_UNAVAILABLE/);
    const opened = await session('create');
    const listingId = opened.session.listing_id;
    const rejectLegacySubmissions = async () => {
      for (const rpc of ['submit_mobile_v2','submit_accessory_v1','submit_tablet_v1','submit_wearable_v1','ordinary_goods_submit_v3']) {
        await assert.rejects(() => scalar(`select public.${rpc}($1::jsonb)`, [{ session_id: opened.session.id, selection: { category: 'mobiles', subcategory: 'mobile-phones', version: 2 }, plan_id: 'free-v1' }]),
          /UPLOAD_SESSION_UNAVAILABLE/);
      }
    };
    const sessionId = opened.session.id;
    assert.notEqual(sessionId, nonce);
    assert.deepEqual((await session('create')).session, opened.session);
    binding[0] = sessionId;
    await rejectLegacySubmissions();
    await assert.rejects(() => scalar("select public.posting_v2_session($1,'read')", [sessionId]), /UPLOAD_SESSION_UNAVAILABLE/);
    await actor(other);
    await assert.rejects(() => session('read'), /UPLOAD_SESSION_UNAVAILABLE/);
    await assert.rejects(() => session('create'), /UPLOAD_SESSION_UNAVAILABLE/);

    if (completed.has(group)) {
      await actor(owner);
      assert.equal((await session('retire')).session.state, 'expired');
      await assert.rejects(() => session('read'), /UPLOAD_SESSION_EXPIRED/);
      continue;
    }
    await actor(owner);
    await assert.rejects(() => session('prepare', null, media), /SPECIALIST_INVALID_MEDIA_OR_CATEGORY/);
    const removed = randomUUID();
    await session('reserve', removed);
    await session('remove', removed);
    for (const id of media) {
      const reserved = await session('reserve', id);
      await assert.rejects(() => session('prepare', null, media), /SPECIALIST_INVALID_MEDIA_OR_CATEGORY/);
      await upload(reserved, id);
      await actor(owner);
    }
    await assert.rejects(() => session('prepare', null, [media[0]]), /SPECIALIST_INVALID_MEDIA_OR_CATEGORY/);
    await assert.rejects(() => session('prepare', null, [media[0], media[0]]), /SPECIALIST_INVALID_MEDIA_OR_CATEGORY/);
    assert.equal((await session('prepare', null, media)).session.state, 'finalizing');

    const answers = property ? {} : Object.fromEntries(
      ['year','km_driven',...fields.filter(f => ['fuel_type','transmission','powertrain'].includes(f))]
        .map(field => [field, { state: 'unknown' }])
    );
    const listing = {
      title: 'Synthetic specialist listing', description: 'Synthetic safe listing description',
      category_id, city_id: city, locality_id: locality, pin_code: '560034',
      condition: property ? null : 'good', price_type: property ? null : 'fixed',
      price_paise: property ? null : 150000, category_attributes: answers,
    };
    const details = property
      ? { currency: 'INR', period: 'month', basis: basis ?? 'advertised_room', rent: { state: 'known', amount_paise: 250000 } }
      : { mode: 'not_listed', brand_text: 'Synthetic Brand', model_text: 'Synthetic Model' };
    const order = [...media].reverse();
    const submit = (data = listing) => scalar('select public.specialist_photo_submit($1,$2,$3,$4,$5,$6,$7,$8)', [
      ...binding, data, details, null, order,
    ]);
    await assert.rejects(() => submit(), /SPECIALIST_PHOTO_NOT_PREPARED/);
    assert.equal(await scalar('select count(*)::int from public.listings where id=$1', [listingId]), 0);
    await db.exec('reset role');
    for (const id of media) for (const variant of ['original','thumb','medium','large']) {
      await db.query('insert into storage.objects values($1,$2)', [
        variant === 'original' ? 'listing-originals' : 'listing-derivatives', `${listingId}/${id}/${variant}.webp`,
      ]);
    }
    await actor(owner);
    await assert.rejects(() => submit({ ...listing, description: 'short' }), /Complete a title and description/);
    assert.equal(await scalar('select count(*)::int from public.listings where id=$1', [listingId]), 0);
    if (property && fields.includes('floor') && fields.includes('total_floors')) {
      await assert.rejects(() => submit({ ...listing, category_attributes: { floor: 4, total_floors: 3 } }),
        /Floor level cannot exceed the total number of floors/);
      assert.equal(await scalar('select count(*)::int from public.listings where id=$1', [listingId]), 0);
      listing.category_attributes = { floor: -1, total_floors: 3 };
    }
    assert.deepEqual(await submit(), { listing_id: listingId });
    assert.deepEqual(await submit(), { listing_id: listingId });
    await rejectLegacySubmissions();
    await assert.rejects(() => submit({ ...listing, title: 'An unrelated edit' }), /SPECIALIST_ALREADY_SUBMITTED/);
    assert.equal(await scalar('select status from public.listings where id=$1', [listingId]), 'pending_review');
    assert.equal(await scalar('select cover_photo_id from public.listings where id=$1', [listingId]), order[0]);
    await db.exec('reset role');
    assert.deepEqual(await scalar('select array_agg(id order by display_order) from public.listing_media where listing_id=$1', [listingId]), order);
    await db.query("update public.posting_upload_sessions set cleanup_after=now()-interval '1 second' where id=$1", [sessionId]);
    await db.exec('set role service_role');
    const claim = (await scalar("select public.posting_v2_cleanup('claim')")).find(item => item.id === sessionId);
    assert.equal(claim.submitted, true);
    assert.deepEqual(new Set(claim.attached), new Set(media));
    await scalar("select public.posting_v2_cleanup('ack',$1)", [sessionId]);
    await actor(owner);
    assert.equal((await session('read')).session.state, 'submitted');
    assert.deepEqual(await submit(), { listing_id: listingId });
    await rejectLegacySubmissions();
    await actor(other);
    await assert.rejects(() => session('read'), /UPLOAD_SESSION_UNAVAILABLE/);
    if (completed.size === 0) {
      await actor(owner);
      const oldId = (await goods(randomUUID(), 'create')).session.id;
      await db.exec('reset role');
      await db.query(
        "update public.posting_upload_sessions set state='submitted',listing_id=$1,submitted_at=now(),cleanup_after=now()-interval '1 second' where id=$2",
        [listingId, oldId],
      );
      await db.exec('set role service_role');
      const legacyClaim = (await scalar("select public.posting_v2_cleanup('claim')")).find(item => item.id === oldId);
      assert.equal(legacyClaim.submitted, true);
      assert.deepEqual(new Set(legacyClaim.attached), new Set(media));
      await scalar("select public.posting_v2_cleanup('ack',$1)", [oldId]);
      await actor(owner);
      assert.equal((await goods(oldId, 'read')).session.listing_id, listingId);
      await assert.rejects(() => goods(oldId, 'create'), /UPLOAD_SESSION_PROTECTED/);
      await actor(other);
      await assert.rejects(() => goods(oldId, 'read'), /UPLOAD_SESSION_UNAVAILABLE/);
      await db.exec('reset role');
      assert.equal(await scalar('select count(*)::int from public.listings where id=$1', [listingId]), 1);
    }
    completed.add(group);
  }
  assert.equal(completed.size, 3);
  await db.exec('reset role');
  console.log('PASS: specialist binding for 28 paths and atomic photo-to-private-submission for Cars, Two-wheelers and Property.');
}
