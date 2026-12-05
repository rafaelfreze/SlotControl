import assert from 'node:assert/strict';
import test from 'node:test';
import {createScopedCoordinatorClient,type ScopedCoordinatorClientConfig} from './scoped-client.ts';
import {COORDINATOR_RPC_MAP} from './scoped-client-contract.ts';
import {WORKLOAD_CODE_SHA256} from '../supabase/workload-fingerprint.generated.ts';

const id=(n:number)=>`00000000-0000-4000-8000-${String(n).padStart(12,'0')}`;
const token=(p:Record<string,unknown>)=>Buffer.from('{}').toString('base64url')+'.'+Buffer.from(JSON.stringify(p)).toString('base64url')+'.fixture';
const jwt=(extra:Record<string,unknown>={})=>token({role:'coinops_coordinator_writer',iss:'https://otdfpmsegjxpqrzisfmi.supabase.co/auth/v1',
 aud:'authenticated',sub:id(40),session_id:id(41),exp:Math.floor(Date.now()/1000)+3600,
 app_metadata:{coinops_machine:{kind:'COORDINATOR',tenant_id:id(1),shard_id:'executor-01',environment:'REAL',protocol:1}},...extra});
type Seen={url:URL;headers:Headers;method:string;body:string;signal:AbortSignal|null;cache:RequestCache};
function fixture(overrides:Partial<ScopedCoordinatorClientConfig>={}){
 const seen:Seen[]=[];let tokens=0;
 const fetcher:typeof fetch=async(input,init)=>{
  const r=new Request(input,init);seen.push({url:new URL(r.url),headers:r.headers,method:r.method,
   body:await r.text(),signal:r.signal,cache:r.cache});
  return new Response(JSON.stringify([{id:'ok',status:'NEW'}]),{status:200,headers:{'content-type':'application/json'}});
 };
 const config:ScopedCoordinatorClientConfig={url:'https://otdfpmsegjxpqrzisfmi.supabase.co',anonKey:token({role:'anon'}),
  tenantId:id(1),shardId:'executor-01',accessToken:async()=>{tokens++;return jwt();},fetcher,...overrides};
 return {client:()=>createScopedCoordinatorClient(undefined,()=>config),config,seen,tokens:()=>tokens};
}

test('scoped client maps only known wrappers/views and preserves request/response semantics',async()=>{
 const f=fixture(),c=f.client(),controller=new AbortController();
 const r=await c.from('robot_v1_slot_gain_totals').select('slot_number,lifetime_gain_count')
  .eq('trading_engine_id',id(12)).order('slot_number').range(0,24).abortSignal(controller.signal);
 assert.equal(r.error,null);assert.deepEqual(r.data,[{id:'ok',status:'NEW'}]);
 assert.equal(f.seen[0].url.pathname,'/rest/v1/coordinator_slot_gain_totals');
 assert.equal(f.seen[0].url.searchParams.get('trading_engine_id'),'eq.'+id(12));
 assert.equal(f.seen[0].url.searchParams.get('limit'),'25');
 assert.equal(f.seen[0].headers.get('accept-profile'),'coinops');
 assert.equal(f.seen[0].headers.get('x-coinops-tenant-id'),id(1));
 assert.equal(f.seen[0].headers.get('x-coinops-workload-sha256'),WORKLOAD_CODE_SHA256);
 assert.match(f.seen[0].headers.get('x-client-info')??'',/^coinops-server\/(?:[a-f0-9]{40}|unversioned)$/);
 assert.equal(f.seen[0].cache,'no-store');assert.ok(f.tokens()>0);
 await c.rpc('read_live_ledger_snapshot_compact_v4',{p_run_id:id(11),p_tenant_id:id(1),p_engine_id:id(12)},{get:true});
 assert.equal(f.seen[1].url.pathname,'/rest/v1/rpc/'+COORDINATOR_RPC_MAP.read_live_ledger_snapshot_compact_v4);
 assert.equal(f.seen[1].method,'GET');
 const p=await c.from('robot_v1_live_events').upsert({run_id:id(11),event_key:'fixture'},
  {onConflict:'run_id,event_key',ignoreDuplicates:true});
 assert.equal(p.error,null);assert.equal(f.seen[2].method,'POST');
 assert.equal(JSON.parse(f.seen[2].body).run_id,id(11));
 assert.match(f.seen[2].headers.get('prefer')??'',/resolution=ignore-duplicates/);
 controller.abort();assert.equal(f.seen[0].signal?.aborted,true);
});

test('scoped client never sends a privileged, expired or foreign token/key',async()=>{
 for(const bad of [jwt({role:'service_role'}),jwt({exp:1}),jwt({iss:'https://foreign.supabase.co/auth/v1'}),
  jwt({app_metadata:{coinops_machine:{kind:'COORDINATOR',tenant_id:id(30),shard_id:'executor-01',environment:'REAL',protocol:1}}})]){
  const f=fixture({accessToken:async()=>bad});
  const r=await f.client().from('robot_v1_live_orders').select('*');
  assert.ok(r.error);assert.match(r.error.message,/TOKEN_SCOPE_DENIED/);assert.equal(f.seen.length,0);
 }
 for(const anonKey of [token({role:'service_role'}),'sb_secret_fixture']){
  const f=fixture({anonKey});assert.throws(()=>f.client(),/PRIVILEGED_KEY_FORBIDDEN/);assert.equal(f.seen.length,0);
 }
 for(const url of ['https://other.supabase.co','http://otdfpmsegjxpqrzisfmi.supabase.co','https://otdfpmsegjxpqrzisfmi.supabase.co/?x=1'])
  assert.throws(()=>fixture({url}).client(),/PROJECT_INVALID/);
});

test('unknown RPCs, schema changes and non-allowlisted mutations fail before transport',async()=>{
 const f=fixture(),c=f.client();
 for(const op of [()=>c.rpc('control_live_coordinator_assignment',{}),()=>c.rpc('seed_robot_v1_live_slot_accounts',{}),
  ()=>c.from('operators').update({kill_switch:false}),()=>c.from('robot_v1_live_orders').delete(),
  ()=>c.from('account_executor_connections').update({status:'ACTIVE'}),()=>c.schema('public').from('operators').select('*')]){
  const r=await op();assert.ok(r.error);assert.match(r.error.message,/DENIED/);
 }
 assert.equal(f.seen.length,0);
});

test('fresh account-budget probe connection/IP reads preserve exact filters through restricted views',async()=>{
 const f=fixture(),c=f.client();
 await c.from('account_executor_connections').select('operator_id,exchange_account_id,executor_shard_id,environment,credential_ref,status,validation_evidence')
  .eq('exchange_account_id',id(5)).eq('operator_id',id(3)).eq('executor_shard_id','executor-01').eq('environment','REAL').single();
 await c.from('executor_shards').select('id,egress_ipv4,enabled').eq('id','executor-01').single();
 assert.equal(f.seen.length,2);
 assert.equal(f.seen[0].url.pathname,'/rest/v1/coordinator_account_executor_connections');
 assert.equal(f.seen[0].url.searchParams.get('exchange_account_id'),'eq.'+id(5));
 assert.equal(f.seen[0].url.searchParams.get('executor_shard_id'),'eq.executor-01');
 assert.equal(f.seen[0].url.searchParams.get('environment'),'eq.REAL');
 assert.equal(f.seen[1].url.pathname,'/rest/v1/coordinator_executor_shards');
 assert.equal(f.seen[1].url.searchParams.get('id'),'eq.executor-01');
});

test('account-global probe release uses an explicit typed RPC; original PATCH is denied',async()=>{
 const f=fixture();
 const r=await f.client().rpc('coordinator_release_account_order_budget_probe',
  {p_operator_id:id(3),p_account_id:id(5),p_lease_owner:id(80)});
 assert.equal(r.error,null);assert.equal(f.seen.length,1);
 assert.equal(f.seen[0].url.pathname,'/rest/v1/rpc/coordinator_release_account_order_budget_probe');
 assert.equal(f.seen[0].method,'POST');assert.equal(f.seen[0].url.search,'');
 assert.deepEqual(JSON.parse(f.seen[0].body),{p_operator_id:id(3),p_account_id:id(5),p_lease_owner:id(80)});
 const bad=await f.client().from('account_order_budget_probe_leases').update({expires_at:new Date().toISOString(),lease_owner:id(99)})
  .eq('operator_id',id(3)).eq('exchange_account_id',id(5)).eq('lease_owner',id(80));
 assert.match(bad.error?.message??'',/RESOURCE_DENIED/);assert.equal(f.seen.length,1);
});

test('parallel clients keep independent native tokens, shards and response bodies',async()=>{
 const a=fixture(),b=fixture({shardId:'executor-02',accessToken:async()=>jwt({sub:id(44),session_id:id(45),
  app_metadata:{coinops_machine:{kind:'COORDINATOR',tenant_id:id(1),shard_id:'executor-02',environment:'REAL',protocol:1}}})});
 await Promise.all([a.client().from('robot_v1_live_runs').select('*'),b.client().from('robot_v1_live_runs').select('*')]);
 const decode=(s:Seen)=>JSON.parse(Buffer.from(s.headers.get('authorization')!.split('.')[1],'base64url').toString());
 assert.equal(decode(a.seen[0]).sub,id(40));assert.equal(decode(b.seen[0]).sub,id(44));
 assert.notEqual(a.seen[0].headers.get('authorization'),b.seen[0].headers.get('authorization'));
 const f=fixture({fetcher:async()=>new Response('{"ok":true}',{status:200})});
 const response=await f.client().from('robot_v1_live_orders').select('*');assert.equal(response.error,null);
 assert.deepEqual(response.data,{ok:true});
});

test('transport preserves native response cloning and never retries a financial POST',async()=>{
 let calls=0;let clone:Response|undefined;
 const f=fixture({fetcher:async()=>{
  calls++;const response=new Response('{"code":"FIXTURE_UNAVAILABLE","message":"fixture"}',
   {status:503,headers:{'content-type':'application/json','x-fixture':'preserved'}});
  clone=response.clone();return response;
 }});
 const r=await f.client().rpc('prepare_robot_v1_live_order',{p_run_id:id(11),p_slot_id:id(13)});
 assert.equal(r.status,503);assert.equal(calls,1);assert.equal(clone?.headers.get('x-fixture'),'preserved');
 assert.deepEqual(await clone!.json(),{code:'FIXTURE_UNAVAILABLE',message:'fixture'});
 assert.throws(()=>f.client().auth,/CLIENT_API_DENIED/);
 assert.throws(()=>f.client().realtime,/CLIENT_API_DENIED/);
});

test('compiled workload and release attribution replace caller headers',async()=>{
 const old=process.env.COINOPS_COORDINATOR_RELEASE,oldWeb=process.env.VERCEL_GIT_COMMIT_SHA;
 try{
  process.env.COINOPS_COORDINATOR_RELEASE='c'.repeat(40);delete process.env.VERCEL_GIT_COMMIT_SHA;
  const f=fixture();await f.client().from('robot_v1_live_runs').select('id')
   .setHeader('x-coinops-workload-sha256','caller').setHeader('x-client-info','caller');
  assert.equal(f.seen[0].headers.get('x-coinops-workload-sha256'),WORKLOAD_CODE_SHA256);
  assert.equal(f.seen[0].headers.get('x-client-info'),'coinops-server/'+'c'.repeat(40));
 }finally{
  if(old===undefined)delete process.env.COINOPS_COORDINATOR_RELEASE;else process.env.COINOPS_COORDINATOR_RELEASE=old;
  if(oldWeb===undefined)delete process.env.VERCEL_GIT_COMMIT_SHA;else process.env.VERCEL_GIT_COMMIT_SHA=oldWeb;
 }
});
