// Real PG17 connections/transaction barriers. Never accepts a URL or live target.
import assert from 'node:assert/strict';
import {readFileSync,readdirSync} from 'node:fs';
import {randomUUID} from 'node:crypto';
import {resolve} from 'node:path';
import {installPostingFixture} from '../../scripts/ci/posting-v2-fixture.mjs';
import {NativeFixture,literal} from './native-adapter.mjs';
const db=new NativeFixture(...process.argv.slice(2));let checks=0;const u=randomUUID(),other=randomUUID();
const context=(owner=u,name='posting_client')=>({owner,role:'authenticated',name});
const sql=(id,op,media=null)=>`select public.posting_v2_session(${literal(id)},${literal(op)},${literal(media)}) as value`;
const call=async(id,op,owner=u,name='posting_client')=>(await db.query(sql(id,op),[],context(owner,name))).rows[0].value;
const count=async(owner=u)=>(await db.query(`select count(*)::int as n from public.posting_upload_sessions where owner_id=$1 and state in ('open','finalizing') and expires_at>now()`,[owner])).rows[0].n;
const row=async id=>(await db.query('select * from public.posting_upload_sessions where id=$1',[id])).rows[0];
const blanks=async(owner=u)=>{const ids=[];for(let i=0;i<5;i++){const result=await call(randomUUID(),'create_empty',owner);ids.push(result.session.id);await db.exec(`update public.posting_upload_sessions set created_at=now()-interval '${10-i} minutes' where id=${literal(result.session.id)}`);}return ids;};
const hold=async(body,name,owner=u)=>{const handle=db.start(body,context(owner,name),true);await db.wait(handle,r=>r.state==='idle in transaction');return handle;};
const test=async(label,fn)=>{await db.exec('delete from public.posting_upload_sessions');await fn();checks++;console.log(`ok ${checks} - ${label}`);};
try {
 const version=await db.verify();await installPostingFixture(db);
 await db.exec(readFileSync(resolve('supabase/forward-migrations/posting-v2/session-recovery/supabase/migrations/20261101234604_posting_v212_session_recovery.sql'),'utf8'));
 await db.exec(readFileSync(resolve('supabase/forward-migrations/posting-v2/activation/supabase/migrations/20261025135152_activate_posting_v2_mobiles.sql'),'utf8'));
 if(process.argv[4]==='--accessories-v1'){const folder=resolve('supabase/forward-migrations/accessories-v1/foundation/supabase/migrations');await db.exec(readFileSync(resolve(folder,readdirSync(folder).find(f=>f.endsWith('.sql'))),'utf8'));}
 await db.exec(`insert into auth.users values(${literal(u)}),(${literal(other)})`);
 await test('two connections create different sessions at capacity and retire the oldest distinct blanks',async()=>{
  const ids=await blanks();const a=randomUUID(),b=randomUUID();const held=await hold(sql(a,'create'),'posting_create_a');
  const waiting=db.start(sql(b,'create'),context(u,'posting_create_b'));const blocked=await db.blocked(waiting,held);assert.equal(blocked.wait_event,'advisory');
  assert.equal(await count(),5);assert.equal((await row(ids[0])).state,'open'); // uncommitted retirement is invisible
  await held.finish();await waiting.done;assert.equal(await count(),5);assert.equal((await row(ids[0])).state,'expired');assert.equal((await row(ids[1])).state,'expired');
  assert.equal((await row(a)).state,'open');assert.equal((await row(b)).state,'open');
 });
 await test('same-id concurrent lost-response retries retire one victim and reuse one listing id',async()=>{
  const ids=await blanks();const id=randomUUID();const held=await hold(sql(id,'create'),'posting_retry_a');const waiting=db.start(sql(id,'create'),context(u,'posting_retry_b'));
  await db.blocked(waiting,held);await held.finish();const retry=JSON.parse(await waiting.done);assert.equal(retry.session.id,id);assert.equal(retry.session.listing_id,(await row(id)).listing_id);
  assert.equal((await row(ids[0])).state,'expired');assert.equal((await row(ids[1])).state,'open');assert.equal(await count(),5);
 });
 await test('one eligible slot permits one winner; the blocked sixth request returns PT429',async()=>{
  const ids=await blanks();for(const id of ids.slice(1))await call(id,'claim_draft');const a=randomUUID(),b=randomUUID();
  const held=await hold(sql(a,'create'),'posting_single_a');const waiting=db.start(sql(b,'create'),context(u,'posting_single_b'));await db.blocked(waiting,held);
  await held.finish();await assert.rejects(waiting.done,e=>e.code==='PT429');assert.equal(await count(),5);assert.equal(await row(b),undefined);assert.equal((await row(a)).state,'open');
 });
 await test('committed draft claim wins before rotation; next-oldest blank is selected',async()=>{
  const ids=await blanks();const held=await hold(sql(ids[0],'claim_draft'),'posting_claim_a');const created=randomUUID();const waiting=db.start(sql(created,'create'),context(u,'posting_claim_b'));
  await db.blocked(waiting,held);await held.finish();await waiting.done;assert.equal((await row(ids[0])).draft_protected,true);assert.equal((await row(ids[0])).state,'open');assert.equal((await row(ids[1])).state,'expired');
 });
 await test('rotation wins before a competing claim; stale client receives expiry',async()=>{
  const ids=await blanks();const held=await hold(sql(randomUUID(),'create'),'posting_rotate_a');const waiting=db.start(sql(ids[0],'claim_draft'),context(u,'posting_rotate_b'));
  await db.blocked(waiting,held);await held.finish();await assert.rejects(waiting.done,e=>e.code==='PT410');assert.equal(await count(),5);
 });
 await test('rolled-back allocation restores its victim before a waiting claim proceeds',async()=>{
  const ids=await blanks();const created=randomUUID();const held=await hold(sql(created,'create'),'posting_rollback_a');const waiting=db.start(sql(ids[0],'claim_draft'),context(u,'posting_rollback_b'));
  await db.blocked(waiting,held);await held.finish(false);await waiting.done;assert.equal(await row(created),undefined);assert.equal((await row(ids[0])).state,'open');assert.equal((await row(ids[0])).draft_protected,true);assert.equal(await count(),5);
 });
 await test('concurrent empty request nonce is idempotent across independent connections',async()=>{
  const nonce=randomUUID();const held=await hold(sql(nonce,'create_empty'),'posting_empty_a');const waiting=db.start(sql(nonce,'create_empty'),context(u,'posting_empty_b'));
  await db.blocked(waiting,held);const first=JSON.parse(await held.finish());const second=JSON.parse(await waiting.done);assert.equal(first.session.id,second.session.id);assert.notEqual(first.session.id,nonce);assert.equal(await count(),1);
 });
 await test('different sellers do not share a capacity lock or retire each other sessions',async()=>{
  const own=await blanks();const theirs=await blanks(other);const held=await hold(sql(randomUUID(),'create'),'posting_owner_a');
  const result=await Promise.race([call(randomUUID(),'create',other,'posting_owner_b'),new Promise((_,reject)=>{const t=setTimeout(()=>reject(Error('Cross-owner lock blocked independent seller')),3000);t.unref();})]);
  assert.equal(result.session.owner_id,other);assert.equal((await row(theirs[0])).state,'expired');assert.equal((await row(own[0])).state,'open');await held.finish();assert.equal(await count(),5);assert.equal(await count(other),5);
 });
 await test('RLS and RPC ownership isolate a foreign claim, release and creation attempt',async()=>{
  const ids=await blanks();for(const operation of ['claim_draft','abandon_empty','create'])await assert.rejects(()=>call(ids[0],operation,other),e=>e.code==='42501');
  assert.equal((await db.query('select count(*)::int as n from public.posting_upload_sessions',[],context(other))).rows[0].n,0);
  await assert.rejects(()=>db.start('update public.posting_upload_sessions set draft_protected=false',context()).done,e=>e.code==='42501');
  assert.equal((await call(null,'list_recovery',other)).sessions.length,0);assert.equal(await count(),5);
 });
 await test('an upload row lock protects media before a waiting rotation rechecks its candidate',async()=>{
  const ids=await blanks();const media=randomUUID();const held=await hold(sql(ids[0],'reserve',media),'posting_media_a');const created=randomUUID();const waiting=db.start(sql(created,'create'),context(u,'posting_media_b'));
  const blocked=await db.blocked(waiting,held);assert.notEqual(blocked.wait_event,'advisory'); // reserve holds a row, not the seller advisory lock
  await held.finish();await waiting.done;assert.equal((await row(ids[0])).state,'open');assert.equal((await row(ids[0])).draft_protected,true);assert.equal((await row(ids[1])).state,'expired');
  assert.equal((await db.query('select state from public.posting_staged_media where id=$1',[media])).rows[0].state,'uploading');assert.equal(await count(),5);
 });
 await test('media completion plus concurrent allocation preserves ready photos and object inventory',async()=>{
  const ids=await blanks();const media=randomUUID();const reserved=(await db.query(sql(ids[0],'reserve',media),[],context())).rows[0].value;
  const attempt=reserved.media[0].attempt;await db.exec(`insert into storage.objects values('posting-staged',${literal(u+'/'+ids[0]+'/'+media+'/'+attempt+'/medium.webp')})`);
  const complete=`select public.posting_v2_media_ready(${literal(ids[0])},${literal(media)},${literal(attempt)},100,10,10)`;
  const held=db.start(complete,{owner:u,role:'service_role',jwt:'{"role":"service_role"}',name:'posting_complete_a'},true);await db.wait(held,r=>r.state==='idle in transaction');
  await call(randomUUID(),'create',u,'posting_complete_b');await held.finish();assert.equal((await row(ids[0])).state,'open');assert.equal((await db.query('select state from public.posting_staged_media where id=$1',[media])).rows[0].state,'ready');assert.equal((await db.query('select count(*)::int as n from storage.objects')).rows[0].n,1);
 });
 await test('failed replacement is atomic and leaves original sessions and media intact',async()=>{
  const ids=await blanks();await assert.rejects(()=>call(null,'create'),e=>e.code==='23502');for(const id of ids)assert.equal((await row(id)).state,'open');assert.equal(await count(),5);
 });
 await test('meaningful, unknown, removed-media and finalizing work cannot be automatically rotated',async()=>{
  const ids=await blanks();await call(ids[0],'claim_draft');await call(ids[1],'create');await call(ids[2],'read');
  const media=randomUUID();await db.query(sql(ids[3],'reserve',media),[],context());await db.query(sql(ids[3],'remove',media),[],context());await call(ids[4],'prepare');
  await assert.rejects(()=>call(randomUUID(),'create'),e=>e.code==='PT429');assert.equal(await count(),5);assert.equal((await row(ids[4])).state,'finalizing');
  assert.equal((await db.query('select state from public.posting_staged_media where id=$1',[media])).rows[0].state,'removed');
 });
 // #444: load the reviewed migration on top of the reduced posting schema with
 // the two private dependency tables defined with their real columns.
 await db.exec(`create table if not exists app_security.specialist_photo_receipts(
  session_id uuid primary key,listing_id uuid not null unique references public.listings on delete cascade,
  owner_id uuid not null,chooser text not null,category_id uuid not null,version_id uuid not null,payload_hash bytea not null);
  create table if not exists app_security.listing_edit_photo_sessions(
  session_id uuid primary key references public.posting_upload_sessions on delete cascade,
  binding_key uuid not null unique default gen_random_uuid(),
  listing_id uuid not null references public.listings on delete cascade,owner_id uuid not null,
  expected_revision integer not null check(expected_revision>=0),created_at timestamptz not null default now());`);
 await db.exec(readFileSync(resolve('supabase/forward-migrations/upload-session-rotation-cleanup/supabase/migrations/20261208210000_upload_session_rotation_cleanup.sql'),'utf8'));
 const addSession=async(id,owner,state,minutes,expiresOffset="now()+interval '1 hour'",cleanupOffset="now()+interval '1 hour'")=>db.exec(
  `insert into public.posting_upload_sessions(id,owner_id,state,created_at,expires_at,cleanup_after) values(${literal(id)},${literal(owner)},'${state}',now()-interval '${minutes} minutes',${expiresOffset},${cleanupOffset})`);
 const stageMedia=async(id,state,lease,fileSize=5242880)=>db.exec(
  `insert into public.posting_staged_media(id,session_id,state,lease_until,file_size,width,height) values(gen_random_uuid(),${literal(id)},'${state}',${lease},${fileSize===null?'null':fileSize},64,64)`);
 const rotationState=async id=>(await db.query('select state,cleanup_after<=now() as due,expires_at<=now() as expired from public.posting_upload_sessions where id=$1',[id])).rows[0];
 const room=(owner,name)=>db.start(`select app_security.make_posting_session_room(${literal(owner)},false)`,{name}).done;

 await test('#444 rotation expires the oldest safely eligible session, keeps protected work and makes rotated media immediately cleanup-eligible',async()=>{
  const rotationOwner=randomUUID();await db.exec(`insert into auth.users values(${literal(rotationOwner)})`);
  const oldest=randomUUID(),uploading=randomUUID(),finalizing=randomUUID(),editing=randomUUID(),newest=randomUUID();
  // Six expired sessions retain small staged media with a future cleanup deadline.
  for(let i=0;i<6;i++){const legacy=randomUUID();await addSession(legacy,rotationOwner,'expired',2880,"now()-interval '1 day'","now()+interval '20 hours'");await stageMedia(legacy,'ready',"now()-interval '1 minute'",1024);}
  await addSession(oldest,rotationOwner,'open',10);await stageMedia(oldest,'ready',"now()-interval '1 minute'",1024);
  await addSession(uploading,rotationOwner,'open',9);await stageMedia(uploading,'uploading',"now()+interval '2 minutes'",1024);
  await addSession(finalizing,rotationOwner,'finalizing',8);
  await addSession(editing,rotationOwner,'open',7);
  const listing=randomUUID();await db.exec(`insert into public.listings(id,seller_id) values(${literal(listing)},${literal(rotationOwner)})`);
  await db.exec(`insert into app_security.listing_edit_photo_sessions(session_id,listing_id,owner_id,expected_revision) values(${literal(editing)},${literal(listing)},${literal(rotationOwner)},0)`);
  await addSession(newest,rotationOwner,'open',6);
  await room(rotationOwner,'posting_rotate_444');
  const rotated=await rotationState(oldest);
  assert.equal(rotated.state,'expired');assert.equal(rotated.expired,true);assert.equal(rotated.due,true);
  assert.equal((await rotationState(uploading)).state,'open');
  assert.equal((await rotationState(finalizing)).state,'finalizing');
  assert.equal((await rotationState(editing)).state,'open');
  assert.equal((await rotationState(newest)).state,'open');
  assert.equal((await rotationState(newest)).due,false);
  const claim=(await db.query("select public.posting_v2_cleanup('claim') as claimed",[],{role:'service_role',jwt:'{"role":"service_role"}'})).rows[0].claimed;
  assert.deepEqual(claim.map(entry=>entry.id),[oldest]);assert.equal(claim[0].submitted,false);assert.equal(claim[0].media.length,1);
 });

 await test('#444 rotation fails closed for a concurrent connection and never rotates protected work',async()=>{
  const owner=randomUUID();await db.exec(`insert into auth.users values(${literal(owner)})`);
  const first=randomUUID(),second=randomUUID(),uploading=randomUUID(),finalizing=randomUUID(),editing=randomUUID();
  await addSession(first,owner,'open',10);await stageMedia(first,'ready',"now()-interval '1 minute'",1024);
  await addSession(second,owner,'open',9);await stageMedia(second,'ready',"now()-interval '1 minute'",1024);
  await addSession(uploading,owner,'open',8);await stageMedia(uploading,'uploading',"now()+interval '2 minutes'",1024);
  await addSession(finalizing,owner,'finalizing',7);
  await addSession(editing,owner,'open',6);
  const listing=randomUUID();await db.exec(`insert into public.listings(id,seller_id) values(${literal(listing)},${literal(owner)})`);
  await db.exec(`insert into app_security.listing_edit_photo_sessions(session_id,listing_id,owner_id,expected_revision) values(${literal(editing)},${literal(listing)},${literal(owner)},0)`);
  const holder=db.start(`select app_security.make_posting_session_room(${literal(owner)},false)`,{name:'posting_rotate_444_a'},true);
  await db.wait(holder,r=>r.state==='idle in transaction');
  await assert.rejects(()=>room(owner,'posting_rotate_444_b'),e=>e.code==='PT429');
  await holder.finish();
  const rotated=await rotationState(first);
  assert.equal(rotated.state,'expired');assert.equal(rotated.due,true);
  assert.equal((await rotationState(second)).state,'open');
  assert.equal((await rotationState(uploading)).state,'open');
  assert.equal((await rotationState(finalizing)).state,'finalizing');
  assert.equal((await rotationState(editing)).state,'open');
  await addSession(randomUUID(),owner,'open',5);
  await room(owner,'posting_rotate_444_c');
  const next=await rotationState(second);
  assert.equal(next.state,'expired');assert.equal(next.due,true);
  assert.equal((await rotationState(uploading)).state,'open');
  assert.equal((await rotationState(finalizing)).state,'finalizing');
  assert.equal((await rotationState(editing)).state,'open');
  const blocked=randomUUID();await db.exec(`insert into auth.users values(${literal(blocked)})`);
  const leased=randomUUID(),removed=randomUUID(),finalizingBlocked=randomUUID(),committed=randomUUID(),protectedEdit=randomUUID();
  await addSession(leased,blocked,'open',10);await stageMedia(leased,'uploading',"now()+interval '2 minutes'",1024);
  await addSession(removed,blocked,'open',9);await stageMedia(removed,'removed',"now()+interval '2 minutes'",1024);
  await addSession(finalizingBlocked,blocked,'finalizing',8);
  await addSession(committed,blocked,'open',7);
  const committedListing=randomUUID();await db.exec(`insert into public.listings(id,seller_id) values(${literal(committedListing)},${literal(blocked)})`);
  await db.exec(`update public.posting_upload_sessions set listing_id=${literal(committedListing)} where id=${literal(committed)}`);
  await addSession(protectedEdit,blocked,'open',6);
  const editListing=randomUUID();await db.exec(`insert into public.listings(id,seller_id) values(${literal(editListing)},${literal(blocked)})`);
  await db.exec(`insert into app_security.listing_edit_photo_sessions(session_id,listing_id,owner_id,expected_revision) values(${literal(protectedEdit)},${literal(editListing)},${literal(blocked)},0)`);
  await assert.rejects(()=>room(blocked,'posting_rotate_444_blocked'),e=>e.code==='PT429');
  for(const id of [leased,removed,committed,protectedEdit])assert.equal((await rotationState(id)).state,'open');
  assert.equal((await rotationState(finalizingBlocked)).state,'finalizing');
  const receiptOwner=randomUUID();await db.exec(`insert into auth.users values(${literal(receiptOwner)})`);
  const receipted=randomUUID(),receiptFinalizing=randomUUID(),receiptCommitted=randomUUID(),receiptEdit=randomUUID(),receiptLeased=randomUUID();
  await addSession(receipted,receiptOwner,'open',10);
  const receiptListing=randomUUID();await db.exec(`insert into public.listings(id,seller_id) values(${literal(receiptListing)},${literal(receiptOwner)})`);
  await db.exec(`insert into app_security.specialist_photo_receipts(session_id,listing_id,owner_id,chooser,category_id,version_id,payload_hash) values(${literal(receipted)},${literal(receiptListing)},${literal(receiptOwner)},'v2-cars',gen_random_uuid(),gen_random_uuid(),decode('00','hex'))`);
  await addSession(receiptFinalizing,receiptOwner,'finalizing',9);
  await addSession(receiptCommitted,receiptOwner,'open',8);
  const receiptCommittedListing=randomUUID();await db.exec(`insert into public.listings(id,seller_id) values(${literal(receiptCommittedListing)},${literal(receiptOwner)})`);
  await db.exec(`update public.posting_upload_sessions set listing_id=${literal(receiptCommittedListing)} where id=${literal(receiptCommitted)}`);
  await addSession(receiptEdit,receiptOwner,'open',7);
  const receiptEditListing=randomUUID();await db.exec(`insert into public.listings(id,seller_id) values(${literal(receiptEditListing)},${literal(receiptOwner)})`);
  await db.exec(`insert into app_security.listing_edit_photo_sessions(session_id,listing_id,owner_id,expected_revision) values(${literal(receiptEdit)},${literal(receiptEditListing)},${literal(receiptOwner)},0)`);
  await addSession(receiptLeased,receiptOwner,'open',6);await stageMedia(receiptLeased,'uploading',"now()+interval '2 minutes'",1024);
  await assert.rejects(()=>room(receiptOwner,'posting_rotate_444_receipt'),e=>e.code==='PT429');
  for(const id of [receipted,receiptCommitted,receiptEdit])assert.equal((await rotationState(id)).state,'open');
  assert.equal((await rotationState(receiptFinalizing)).state,'finalizing');
  assert.equal((await rotationState(receiptLeased)).state,'open');
 });

 await test('#444 cleanup-backlog limit (256 MiB) excludes active/submitted work, enforces limit below 5 active sessions, and recovers after cleanup',async()=>{
  const storageOwner=randomUUID();await db.exec(`insert into auth.users values(${literal(storageOwner)})`);
  // 2 active sessions holding 50 MiB + 1 submitted session holding 25 MiB (excluded from backlog).
  for(let i=0;i<2;i++){const activeId=randomUUID();await addSession(activeId,storageOwner,'open',10);for(let p=0;p<5;p++)await stageMedia(activeId,'ready',"now()-interval '1 minute'");}
  const submittedListing=randomUUID();await db.exec(`insert into public.listings(id,seller_id) values(${literal(submittedListing)},${literal(storageOwner)})`);
  const submittedSession=randomUUID();
  await db.exec(`insert into public.posting_upload_sessions(id,owner_id,state,listing_id,submitted_at,created_at,expires_at,cleanup_after) values(${literal(submittedSession)},${literal(storageOwner)},'submitted',${literal(submittedListing)},now(),now()-interval '1 hour',now()-interval '30 minutes',now()+interval '1 hour')`);
  for(let p=0;p<5;p++)await stageMedia(submittedSession,'ready',"now()-interval '1 minute'");
  // 8 expired sessions: 7 * 7 * 5 MiB (245 MiB) + 1 * 2 * 5 MiB (10 MiB) = 255 MiB < 256 MiB.
  const firstExpired=randomUUID();
  await addSession(firstExpired,storageOwner,'expired',2880,"now()-interval '1 day'","now()-interval '1 second'");
  for(let p=0;p<2;p++)await stageMedia(firstExpired,'ready',"now()-interval '1 minute'");
  for(let i=0;i<7;i++){
   const expId=randomUUID();await addSession(expId,storageOwner,'expired',2880,"now()-interval '1 day'","now()+interval '20 hours'");
   for(let p=0;p<7;p++)await stageMedia(expId,'ready',"now()-interval '1 minute'");
  }
  // Below 256 MiB succeeds even with 330 MiB total across active + submitted + expired.
  await room(storageOwner,'posting_backlog_below');
  assert.equal(await count(storageOwner),2);
  // Pushing expired backlog to 260 MiB (>= 256 MiB) rejects even with < 5 active sessions.
  await stageMedia(firstExpired,'ready',"now()-interval '1 minute'");
  await assert.rejects(()=>room(storageOwner,'posting_backlog_expired_reject'),e=>e.code==='PT429'&&/UPLOAD_SESSION_LIMIT/.test(e.message));
  // Cleanup drains firstExpired (15 MiB -> 245 MiB backlog), allowing allocation again.
  const svc={owner:storageOwner,role:'service_role',jwt:'{"role":"service_role"}',name:'posting_cleanup_444'};
  const claimed1=(await db.query("select public.posting_v2_cleanup('claim') as c",[],svc)).rows[0].c;
  assert.deepEqual(claimed1.map(x=>x.id),[firstExpired]);
  await db.query("select public.posting_v2_cleanup('ack',$1)",[firstExpired],svc);
  await room(storageOwner,'posting_backlog_after_ack');
  // Naturally expired session (state still 'finalizing', expires_at <= now()) + NULL size also triggers rejection < 5 active sessions.
  const naturalExpired=randomUUID();
  await addSession(naturalExpired,storageOwner,'finalizing',120,"now()-interval '1 minute'","now()-interval '1 second'");
  await stageMedia(naturalExpired,'ready',"now()-interval '1 minute'");
  await stageMedia(naturalExpired,'ready',"now()-interval '1 minute'");
  await stageMedia(naturalExpired,'ready',"now()-interval '1 minute'",null);
  await assert.rejects(()=>room(storageOwner,'posting_backlog_natural_reject'),e=>e.code==='PT429'&&/UPLOAD_SESSION_LIMIT/.test(e.message));
  // Cleanup drains the naturally expired session and allocation succeeds again.
  const claimed2=(await db.query("select public.posting_v2_cleanup('claim') as c",[],svc)).rows[0].c;
  assert.deepEqual(claimed2.map(x=>x.id),[naturalExpired]);
  await db.query("select public.posting_v2_cleanup('ack',$1)",[naturalExpired],svc);
  await room(storageOwner,'posting_backlog_after_natural_ack');
 });
 console.log(JSON.stringify({status:'PASS',postgres_version_num:version,checks,transport:'independent psql backends, private Unix socket',barriers:'observed pg_stat_activity lock waits; explicit commit/rollback',observations:db.observations}));
} finally {db.close();}
