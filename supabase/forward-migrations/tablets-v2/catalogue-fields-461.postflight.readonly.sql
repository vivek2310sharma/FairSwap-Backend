begin read only;
set local statement_timeout = '15s';

with expected (brand, model, storage, connectivity) as (
  values
    ('Apple','iPad Air 11-inch (M4)',array['128 GB','256 GB','512 GB','1 TB','Not sure'],array['wifi','five_g','unknown']),
    ('Apple','iPad Air 13-inch (M4)',array['128 GB','256 GB','512 GB','1 TB','Not sure'],array['wifi','five_g','unknown']),
    ('Samsung','Galaxy Tab S10 Lite',array['128 GB','256 GB','Not sure'],array['wifi','five_g','unknown']),
    ('IRA by Wishtel','IRA Duo Pro',array['64 GB','Not sure'],array['lte','unknown']),
    ('IRA by Wishtel','IRA Duo Pro 5G',array['128 GB','Not sure'],array['five_g','unknown'])
), goods (slug, field, choices) as (
  values
    ('v2-laptops','storage_type','["SSD","HDD","eMMC","Mixed","Other","Unknown"]'::jsonb),
    ('v2-books','binding','["Paperback","Hardcover","Spiral-bound","Other","Unknown"]'::jsonb),
    ('v2-textbooks-exam-prep','binding','["Paperback","Hardcover","Spiral-bound","Other","Unknown"]'::jsonb)
)
select jsonb_build_object(
  'tablet_catalogue', (select count(*) = 5
    from expected e
    join public.tablet_brands_v1 b on b.name = e.brand
    join public.tablet_models_v1 m on m.brand_id = b.id and m.name = e.model
    where not m.other and m.storage = e.storage and m.connectivity = e.connectivity)
  and (select count(*) = 1 from public.tablet_models_v1 m
    join public.tablet_brands_v1 b on b.id = m.brand_id
    where b.name = 'IRA by Wishtel' and b.aliases @> array['IRA','Wishtel'] and m.other),
  'ordinary_goods_fields', (select count(*) = 3 from goods e
    join app_security.ordinary_goods_contracts_v3 g on g.slug = e.slug
    cross join lateral jsonb_array_elements(g.fields) f
    where f->>'key' = e.field and f->>'kind' = 'text' and f->'required' = 'false'::jsonb and f->'choices' = e.choices)
)::text;

commit;
