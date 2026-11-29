begin;
select plan(7);

-- Fixture users & listing
do $$
declare
  v_owner uuid := '11111111-1111-4111-8111-111111111111';
  v_other uuid := '22222222-2222-4222-8222-222222222222';
  v_city uuid;
  v_books uuid := 'c0ba9c51-8d6a-5c81-99e1-6be9c60a8fc5';
  v_listing uuid := '33333333-3333-4333-8333-333333333333';
begin
  insert into auth.users (id, email) values (v_owner, 'owner-qa@example.com'), (v_other, 'other-qa@example.com')
    on conflict (id) do nothing;
  select id into v_city from public.cities where is_active = true limit 1;
  insert into public.listings (id, seller_id, category_id, city_id, title, description, condition, price_type, price_paise, category_attributes, status)
  values (
    v_listing, v_owner, v_books, v_city,
    'Clean Code Book', 'Paperback in good condition for testing.',
    'good', 'fixed', 35000,
    '{"book_title":"Clean Code","safety_confirmed":true,"defects":""}'::jsonb,
    'draft'
  ) on conflict (id) do nothing;
end $$;

-- 1. Anonymous caller is rejected with 42501
set local role anon;
select set_config('request.jwt.claims', '{}', true);
select throws_ok(
  $$select public.get_seller_ordinary_goods_context('33333333-3333-4333-8333-333333333333'::uuid)$$,
  '42501',
  null,
  'Anonymous caller cannot read ordinary goods context'
);

-- 2. Non-owner authenticated caller is rejected with 42501
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"22222222-2222-4222-8222-222222222222","role":"authenticated"}', true);
select throws_ok(
  $$select public.get_seller_ordinary_goods_context('33333333-3333-4333-8333-333333333333'::uuid)$$,
  '42501',
  null,
  'Non-owner cannot read ordinary goods context'
);

-- 3. Owner authenticated caller receives authoritative contract
select set_config('request.jwt.claims', '{"sub":"11111111-1111-4111-8111-111111111111","role":"authenticated"}', true);
select is(
  (public.get_seller_ordinary_goods_context('33333333-3333-4333-8333-333333333333'::uuid))->>'slug',
  'v2-books',
  'Owner receives authoritative v2-books ordinary goods context'
);

-- 4. QA-02: General non-powered goods succeed without power_safe
reset role;
select lives_ok(
  $$select app_security.validate_ordinary_goods_v3(
    'c0ba9c51-8d6a-5c81-99e1-6be9c60a8fc5'::uuid,
    'Clean Code Book',
    'Paperback in good readable condition.',
    'good', 'fixed', 35000,
    '{"book_title":"Clean Code","safety_confirmed":true,"defects":""}'::jsonb
  )$$,
  'Non-powered v2-books passes validation without power_safe'
);

-- 5. QA-02: Electrical goods require power_safe = true
select throws_ok(
  $$select app_security.validate_ordinary_goods_v3(
    '4413f628-e2e9-50b2-aea0-ade25c179d96'::uuid,
    'Front Load Washer',
    'Working washing machine in good condition.',
    'good', 'fixed', 1500000,
    '{"capacity":7,"safety_confirmed":true,"defects":""}'::jsonb
  )$$,
  '22023',
  'ORDINARY_GOODS_INVALID_DETAILS',
  'Electrical v2-washing-machines requires power_safe=true'
);

-- 6. QA-12: Free pet rehoming allows explicit free-only negations ("no adoption fee")
select lives_ok(
  $$select app_security.validate_ordinary_goods_v3(
    '6e800b53-63b2-54a6-b153-6ed48a7bb549'::uuid,
    'Friendly Indie Dog',
    'Healthy vaccinated dog for free adoption with no adoption fee.',
    null, 'free', 0,
    '{"pet_type":"Dog adoption","breed":"Indie","age":"2 years","health_status":"Vaccinated","rehoming_reason":"Relocating","adoption_terms":"Free adoption to a caring home","safety_confirmed":true,"power_safe":true,"defects":""}'::jsonb
  )$$,
  'Free pet rehoming with no adoption fee phrasing succeeds'
);

-- 7. QA-12: Commercial pet sale remains blocked
select throws_ok(
  $$select app_security.validate_ordinary_goods_v3(
    '6e800b53-63b2-54a6-b153-6ed48a7bb549'::uuid,
    'Labrador Puppy',
    'Purebred puppy for sale with kennel papers.',
    null, 'free', 0,
    '{"pet_type":"Puppy adoption","breed":"Labrador","age":"3 months","health_status":"Vaccinated","rehoming_reason":"Breeder","adoption_terms":"Free adoption to a caring home","safety_confirmed":true,"power_safe":true,"defects":""}'::jsonb
  )$$,
  '22023',
  'PET_REHOMING_COMMERCIAL_FORBIDDEN',
  'Commercial pet sales remain strictly blocked'
);

select * from finish();
rollback;
