begin;
set local lock_timeout = '5s';
set local statement_timeout = '30s';

-- Staging parity: require all uploaded photos (1..8) on vehicle/property ads
-- to be processed (processing_status = 'ready') before submission, matching Production.
do $$
declare
  def text;
  needle text := 'if total>8 or ready<1 then raise exception using errcode=''22023'',message=''Submit with at least one ready photo and no more than eight photos''; end if;';
  replacement text := 'if total not between 1 and 8 or total<>ready then raise exception using errcode=''22023'',message=''Submit with one to eight fully processed photos''; end if;';
begin
  if pg_catalog.to_regprocedure('app_security.impl_submit_test_family(uuid,integer)') is null then
    return;
  end if;
  def := replace(pg_catalog.pg_get_functiondef('app_security.impl_submit_test_family(uuid,integer)'::regprocedure), E'\r\n', E'\n');
  if position(replacement in def) > 0 then
    return;
  end if;
  if (length(def) - length(replace(def, needle, ''))) <> length(needle) then
    raise exception 'POST_AD_FAMILY_PHOTO_PARITY_DRIFT';
  end if;
  def := replace(def, needle, replacement);
  execute def;
end $$;

commit;
