begin;
set local lock_timeout='5s';
set local statement_timeout='30s';

-- FS-05 (#446): capacity becomes optional for the three powered home-appliance
-- leaves. Only capacity.required changes: labels, kinds, min/max and every other
-- field property are preserved, and contract revisions are untouched so existing
-- sessions, frozen payloads and listings stay compatible. The existing
-- app_security.validate_ordinary_goods_v3 already accepts an absent optional
-- field while still enforcing min/max when a value is present.
update app_security.ordinary_goods_contracts_v3
   set fields = '[{"key":"brand","label":"Brand","required":false,"kind":"text"},{"key":"model","label":"Model","required":false,"kind":"text"},{"key":"capacity","label":"Capacity (litres)","required":false,"kind":"number","min":1.0,"max":2000.0},{"key":"door_type","label":"Door type","required":false,"kind":"text"}]'::jsonb
 where slug = 'v2-refrigerators';

update app_security.ordinary_goods_contracts_v3
   set fields = '[{"key":"brand","label":"Brand","required":false,"kind":"text"},{"key":"model","label":"Model","required":false,"kind":"text"},{"key":"capacity","label":"Load capacity (kg)","required":false,"kind":"number","min":1.0,"max":100.0},{"key":"load_type","label":"Load type","required":false,"kind":"text"}]'::jsonb
 where slug = 'v2-washing-machines';

update app_security.ordinary_goods_contracts_v3
   set fields = '[{"key":"brand","label":"Brand","required":false,"kind":"text"},{"key":"model","label":"Model","required":false,"kind":"text"},{"key":"capacity","label":"Cooling capacity (tonnes)","required":false,"kind":"number","min":0.1,"max":25.0},{"key":"unit_type","label":"Unit type","required":false,"kind":"text"}]'::jsonb
 where slug = 'v2-air-conditioners';

commit;
