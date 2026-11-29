// Point 7: source pins are the exact normalized installed definitions, with only the reviewed parity changes.
export const DATABASE_PARITY_ID = 'post-ad-database-parity-v1';
export const DATABASE_PARITY_SCOPE = 'post-ad-database-parity-v1';
const bodies = [
  [
    "app_security.impl_record_media_processing_result(uuid,jsonb,jsonb,text,text)",
    "c19228e3e689d3f0a19b1a52630f8bdb2b6d4b2c2a01e27d7daa8f01f7ae9040",
    "18baf9d375d3ae099032987af5538fc55d0456625455318dccaa6b0ba7c93775"
  ],
  [
    "app_security.test_submission_child_change()",
    "edbae8bd6e03065aef3ff9744a331186da16fc675bd82d7bf0e648fdddceb624",
    null
  ],
  [
    "app_security.production_submission_child_change()",
    null,
    "c9685cddeb5345b28c41ca1a4d1f444a6cf9525ef90f8d0579e9fcd8dd753d05"
  ],
  [
    "app_security.impl_submit_test_family(uuid,integer)",
    "b9f34e87f0bacd3ece1f3c59f182d51e441d2a8e118350847eb3b96f47fefca6",
    null
  ],
  [
    "app_security.impl_submit_production_family(uuid,integer)",
    null,
    "f21340011c7e6b52165f145bec441b3f75c11a745dbb380b30d6e662985dbf1f"
  ],
  [
    "app_security.test_submission_lifecycle()",
    "86258e104eae0f03183f209d121fe94a7dd7cecb1c76517f95b1e7e8638f09d1",
    null
  ],
  [
    "app_security.production_submission_lifecycle()",
    null,
    "aae328e88c2630000b304f08008cf4f3d5487ddf907c0bf0cafa6a9b00386261"
  ],
  [
    "app_security.submission_family(uuid,uuid)",
    "321992e6803a93d0bcb7554edebde7fd6a74a91bf75185c9e5435915fe28e5ca",
    null
  ],
  [
    "app_security.production_submission_family(uuid,uuid)",
    null,
    "321992e6803a93d0bcb7554edebde7fd6a74a91bf75185c9e5435915fe28e5ca"
  ],
  [
    "public.handle_listing_media_after_processing_update()",
    "d6a0fc114113ad229f2896c917d58356af62dccf8dc7c04f45367476288e88f3",
    "d6a0fc114113ad229f2896c917d58356af62dccf8dc7c04f45367476288e88f3"
  ],
  [
    "app_security.trigger_listing_media_rereview(uuid)",
    "23b5500787ef89ba06da9e537a57accfaca389c08de413c88bc16156e762fb9f",
    "23b5500787ef89ba06da9e537a57accfaca389c08de413c88bc16156e762fb9f"
  ]
];
const internalOnly = [
  "app_security.vehicle_listing_guard()",
  "app_security.car_listing_guard()",
  "app_security.property_listing_guard()",
  "app_security.vehicle_context_complete()",
  "app_security.car_context_complete()",
  "app_security.property_context_complete()",
  "app_security.validate_vehicle_answers(jsonb,jsonb,jsonb)",
  "app_security.validate_car_answers(jsonb,jsonb,jsonb)",
  "app_security.validate_property_components(jsonb,jsonb,text,jsonb)",
  "app_security.generate_listing_slug(text)"
];
const messages = [
  [
    "app_security.vehicle_listing_guard()",
    "Two-wheeler status transition not authorized"
  ],
  [
    "app_security.car_listing_guard()",
    "Car status transition not authorized"
  ],
  [
    "app_security.property_listing_guard()",
    "Property status transition not authorized"
  ],
  [
    "app_security.vehicle_context_complete()",
    "Atomic vehicle context/category required; context/category mismatch"
  ],
  [
    "app_security.car_context_complete()",
    "Atomic car context/category required; context/category mismatch"
  ]
];
export function databaseParityPostflightSql(environment) {
  if (!['FairSwapTest','FairSwapProd'].includes(environment)) throw new Error('DATABASE_PARITY_INVALID_ENVIRONMENT');
  const index = environment === 'FairSwapTest' ? 1 : 2;
  const quote = value => "'" + value.replaceAll("'", "''") + "'";
  const signature = value => 'pg_catalog.to_regprocedure(' + quote(value) + ')';
  const acl = (sig, allowed) => ['public','anon','authenticated','service_role'].map(role =>
    (allowed.includes(role) ? '' : 'not ') + 'pg_catalog.has_function_privilege(' + quote(role) + ',' + signature(sig) + ",'EXECUTE')").join(' and ');
  const digest = "pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(pg_catalog.replace(p.prosrc,E'\\r\\n',E'\\n'),'UTF8')),'hex')";
  const hashes = bodies.filter(row=>row[index]!==null).map(row =>
    'exists(select 1 from pg_catalog.pg_proc p where p.oid=' + signature(row[0]) +
    ' and p.prosecdef and p.proconfig @> ARRAY[\'search_path=""\']::text[] and ' + digest + '=' + quote(row[index]) + ')');
  const absent = bodies.filter(row=>row[index]===null).map(row=>signature(row[0])+' is null');
  const internalGrants = internalOnly.map(sig=>'('+signature(sig)+' is not null and '+acl(sig,[])+')');
  const messageChecks = messages.map(([sig,msg])=>'exists(select 1 from pg_catalog.pg_proc p where p.oid='+signature(sig)+' and pg_catalog.strpos(p.prosrc,'+quote(msg)+')>0)');
  const mediaImpl = 'app_security.impl_record_media_processing_result(uuid,jsonb,jsonb,text,text)';
  const mediaRpc = 'public.record_media_processing_result(uuid,jsonb,jsonb,text,text)';
  const adminImpl = 'app_security.impl_admin_revoke_verification(uuid,text)';
  const adminRpc = 'public.admin_revoke_verification(uuid,text)';
  const sellerImpl = 'app_security.impl_seller_submit_listing(uuid)';
  const sellerRpc = 'public.seller_submit_listing(uuid)';
  const familyRpc = index===1 ? 'public.seller_submit_listing(uuid,integer)' : 'public.seller_submit_family_listing(uuid,integer)';
  const wrapper = (rpc, impl, definer) =>
    'exists(select 1 from pg_catalog.pg_proc w join pg_catalog.pg_proc i on w.proowner=i.proowner where w.oid=' +
    signature(rpc) + ' and i.oid=' + signature(impl) + ' and ' + (definer ? '' : 'not ') +
    'w.prosecdef and i.prosecdef and pg_catalog.strpos(w.prosrc,' +
    quote(impl.split('(')[0] + '(') + ')>0)';
  return "begin read only; set local statement_timeout='15s'; select jsonb_build_object(" +
    "'exact_bodies_and_environment',("+[...hashes,...absent].join(' and ')+"),"+
    "'media_worker_acl',("+acl(mediaImpl,['service_role'])+" and "+acl(mediaRpc,['service_role'])+" and "+wrapper(mediaRpc,mediaImpl,true)+"),"+
    "'admin_wrapper_acl',("+acl(adminImpl,['service_role'])+" and "+acl(adminRpc,['authenticated','service_role'])+" and "+wrapper(adminRpc,adminImpl,true)+"),"+
    "'seller_acl',("+acl(sellerImpl,['authenticated'])+" and "+acl(sellerRpc,['authenticated'])+" and "+acl(familyRpc,['authenticated'])+" and "+wrapper(sellerRpc,sellerImpl,false)+"),"+
    "'internal_grants',("+internalGrants.join(' and ')+"),"+
    "'standardized_messages',("+messageChecks.join(' and ')+"),"+
    "'review_invalidation_trigger',exists(select 1 from pg_catalog.pg_trigger t join pg_catalog.pg_attribute a on a.attrelid=t.tgrelid and a.attname='processing_status' where t.tgrelid='public.listing_media'::pg_catalog.regclass and t.tgname='trg_listing_media_after_processing_update' and t.tgfoid='public.handle_listing_media_after_processing_update()'::pg_catalog.regprocedure and t.tgtype=17 and t.tgenabled in ('O','A') and t.tgqual is null and t.tgnargs=0 and t.tgattr::text=a.attnum::text)); commit;";
}
export const DATABASE_PARITY_POSTFLIGHT_KEYS = Object.freeze(['exact_bodies_and_environment','media_worker_acl','admin_wrapper_acl','seller_acl','internal_grants','standardized_messages','review_invalidation_trigger']);
