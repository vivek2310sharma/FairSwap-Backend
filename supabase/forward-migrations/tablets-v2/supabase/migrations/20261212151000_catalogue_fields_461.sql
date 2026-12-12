begin;
set local lock_timeout = '5s';
set local statement_timeout = '30s';

-- India-market identities and options are documented in the #461 field matrix.
-- Preserve every existing catalogue row, including its UUID and variant hints.
insert into public.tablet_brands_v1 (name, aliases, sort_order)
values ('IRA by Wishtel', array['IRA', 'Wishtel'], 49)
on conflict (lower(btrim(name))) do nothing;

with seed (brand, name, aliases, sort_order, family, generation, screen_inches, storage, connectivity) as (
  values
    ('Apple', 'iPad Air 11-inch (M4)', array['iPad Air M4 11', 'iPad Air 11 M4'], 280,
      'iPad Air', 'M4 / 2026', '11', array['128 GB','256 GB','512 GB','1 TB'], array['wifi','five_g']),
    ('Apple', 'iPad Air 13-inch (M4)', array['iPad Air M4 13', 'iPad Air 13 M4'], 281,
      'iPad Air', 'M4 / 2026', '13', array['128 GB','256 GB','512 GB','1 TB'], array['wifi','five_g']),
    ('Samsung', 'Galaxy Tab S10 Lite', array['SM-X400','SM-X406B'], 282,
      'Galaxy Tab S', '2025', '10.9', array['128 GB','256 GB'], array['wifi','five_g']),
    ('IRA by Wishtel', 'IRA Duo Pro', array['Wishtel Duo Pro','IRA Duo Pro 4G'], 283,
      'IRA Duo', 'Not specified', '10.4', array['64 GB'], array['lte']),
    ('IRA by Wishtel', 'IRA Duo Pro 5G', array['Wishtel Duo Pro 5G'], 284,
      'IRA Duo', 'Not specified', '12', array['128 GB'], array['five_g'])
)
insert into public.tablet_models_v1 (brand_id, name, aliases, sort_order, family, generation, screen_inches, storage, connectivity)
select b.id, s.name, s.aliases, s.sort_order, s.family, s.generation, s.screen_inches,
       s.storage || array['Not sure'], s.connectivity || array['unknown']
from seed s join public.tablet_brands_v1 b on b.name = s.brand
on conflict (brand_id, lower(btrim(name))) do nothing;

insert into public.tablet_models_v1 (brand_id, name, sort_order, other, family, generation, screen_inches, storage, connectivity)
select id, 'Other model', 2147483647, true, 'Seller-declared', 'Not specified', 'Not specified',
       array['16 GB','32 GB','64 GB','128 GB','256 GB','512 GB','1 TB','2 TB','Not sure'],
       array['wifi','lte','five_g','unknown']
from public.tablet_brands_v1 where name = 'IRA by Wishtel'
on conflict (brand_id) where other do nothing;

-- Extend the current definitions in place so saved sessions and answers retain
-- their category/revision binding. Old submissions can omit both fields.
with additions (slug, field) as (
  values
    ('v2-laptops', '{"key":"storage_type","label":"Storage type","kind":"text","required":false,"choices":["SSD","HDD","eMMC","Mixed","Other","Unknown"]}'::jsonb),
    ('v2-books', '{"key":"binding","label":"Book binding","kind":"text","required":false,"choices":["Paperback","Hardcover","Spiral-bound","Other","Unknown"]}'::jsonb),
    ('v2-textbooks-exam-prep', '{"key":"binding","label":"Book binding","kind":"text","required":false,"choices":["Paperback","Hardcover","Spiral-bound","Other","Unknown"]}'::jsonb)
)
update app_security.ordinary_goods_contracts_v3 g
set fields = g.fields || jsonb_build_array(a.field)
from additions a
where g.slug = a.slug and not exists (
  select from jsonb_array_elements(g.fields) f where f->>'key' = a.field->>'key'
);

commit;
