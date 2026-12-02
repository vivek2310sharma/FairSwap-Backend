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
    completed.add(group);
  }
  assert.equal(completed.size, 3);
  await db.exec('reset role');
  console.log('PASS: specialist binding for 28 paths and atomic photo-to-private-submission for Cars, Two-wheelers and Property.');
}
