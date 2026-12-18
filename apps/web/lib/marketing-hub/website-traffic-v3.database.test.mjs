process.on('uncaughtException',error=>{console.error(JSON.stringify({message:error.message,code:error.code,where:error.where,expected:error.expected,actual:error.actual}));process.exit(1);});
import {readFileSync}from'node:fs';import{pathToFileURL}from'node:url';import{resolve}from'node:path';import{randomUUID}from'node:crypto';import assert from'node:assert/strict';
import{appendWebsiteTrafficSourceExport}from'../../vendor/marketing-1.5.1/website-traffic-source.js';
import{serveEpochExport}from'../../vendor/marketing-1.5.1/epoch-server.js';import{signWebsiteRead}from'../../vendor/marketing-1.5.1/website-server.js';
const{PGlite}=await import(process.env.PGLITE_MODULE_PATH?pathToFileURL(resolve(process.env.PGLITE_MODULE_PATH,'dist/index.js')).href:'@electric-sql/pglite');const db=new PGlite();
try{
 await db.exec(`create role anon;create role authenticated;create role service_role bypassrls;create schema extensions;create schema coinops;
 create function extensions.gen_random_bytes(n int) returns bytea language sql as $$select decode(repeat('11',n),'hex')$$;
 -- Local deterministic crypto fixture only; no provider/production credentials.
 create function extensions.hmac(data bytea,key bytea,algorithm text) returns bytea language sql as $$select decode(md5(encode(data,'hex')||encode(key,'hex')),'hex')$$;
 grant usage on schema coinops,extensions to service_role;`);
 await db.exec(readFileSync(new URL('../../../../supabase/migrations/20261120130556_coinops_platform_measurement_v2.sql',import.meta.url),'utf8').replace(/\r\n/g,'\n'));
 const epoch=randomUUID();await db.query("insert into coinops.marketing_measurement_epochs(id,external_tenant,active,effective_at) values($1,'platform',true,statement_timestamp()-interval '1 hour')",[epoch]);
 const scope=(await db.query("select (effective_at at time zone 'America/Campo_Grande')::date::text day_key,to_char(effective_at at time zone 'UTC','YYYY-MM-DD\"T\"HH24:MI:SS.US\"Z\"') effective from coinops.marketing_measurement_epochs where id=$1",[epoch])).rows[0];
 const make=()=>({version:2,eventId:randomUUID(),occurredAt:new Date().toISOString(),eventName:'contact_intent',pagePath:'/',detail:'whatsapp',channel:'other',campaign:'',device:'desktop',consent:'unknown',identityScope:'document',sessionToken:randomUUID(),qualification:{activeMs:0,interaction:'contact'}});
 const core=async v=>(await db.query('select coinops.record_marketing_activity_v2($1,$2) ok',['platform',JSON.stringify(v)])).rows[0].ok;
 const write=async(v,tenant='platform')=>(await db.query('select coinops.record_website_traffic_source_v3($1,$2) ok',[tenant,JSON.stringify(v)])).rows[0].ok;
 const total=async table=>Number((await db.query('select coalesce(sum(events),0) n from coinops.'+table)).rows[0].n);
 const snapArgs=['platform',scope.day_key,scope.day_key,epoch,scope.effective,2];
 const detail=async(args=snapArgs)=>(await db.query('select coinops.get_website_traffic_sources_v3($1,$2,$3,$4,$5,$6) value',args)).rows[0].value;
 const legacy={...make(),eventName:'page_view',detail:''};delete legacy.qualification;assert.equal(await core(legacy),true);const before=await total('marketing_activity_v2_daily');
 const coreDefinitions=async()=>(await db.query("select md5(pg_get_functiondef('coinops.record_marketing_activity_v2(text,jsonb)'::regprocedure)) writer,md5(pg_get_functiondef('coinops.marketing_measurement_snapshot_v2(text,date,date,uuid,timestamptz,integer)'::regprocedure)) snapshot")).rows[0];
 const definitionsBefore=await coreDefinitions();
 await db.exec(readFileSync(new URL('../../../../supabase/migrations/20261218190600_coinops_website_traffic_sources_v3.sql',import.meta.url),'utf8').replace(/\r\n/g,'\n'));
 assert.deepEqual(await coreDefinitions(),definitionsBefore,'core writer and snapshot definitions unchanged');assert.equal(await total('marketing_activity_v2_daily'),before);assert.equal(await total('website_traffic_sources_daily_v3'),0);assert.equal(await detail(),null);
 await db.exec('set role service_role');
 for(const [source,consent]of[['chatgpt_referral','unknown'],['perplexity_referral','declined'],['copilot_referral','accepted']]){
  const ai={...make(),consent,identityScope:consent==='accepted'?'tab':'document',trafficSourceV3:{source,evidence:'referrer'}};
  assert.equal(await write(ai),true);assert.equal(await write(ai),true);assert.equal(await write({...ai,eventId:randomUUID()}),true);
  for(const invalid of [{...ai,trafficSourceV3:{source,evidence:'utm'}},{...ai,trafficSourceV3:{source,evidence:'referrer',prompt:'private'}},{...ai,channel:'google_ads'}])assert.equal(await write({...invalid,eventId:randomUUID(),sessionToken:randomUUID()}),false);
 }
 assert.equal(await total('website_traffic_sources_daily_v3'),6);assert.equal(await total('marketing_activity_v2_daily'),before+6);
 assert.equal(await write({...make(),trafficSourceV3:{source:'chatgpt_referral',evidence:'referrer'}},'foreign'),false);
 await assert.rejects(detail(['foreign',...snapArgs.slice(1)]));await assert.rejects(detail(['platform',scope.day_key,scope.day_key,randomUUID(),scope.effective,2]));
 const earlier=new Date(new Date(scope.day_key+'T12:00:00Z').getTime()-86400000).toISOString().slice(0,10);
 assert.equal(await detail(['platform',earlier,earlier,epoch,scope.effective,2]),null,'before cutover is unavailable, never fabricated zero');
 const observed=await detail();assert.equal(observed.rows.length,3);assert.equal(observed.totals.sessions,3);assert.equal(observed.totals.intents,3);assert.equal(observed.totals.pageviews,0);assert.ok(observed.rows.every(r=>r.channel==='unknown'&&r.evidence==='referrer'));
 const rollback={...make(),trafficSourceV3:{source:'chatgpt_referral',evidence:'referrer'}};
 await db.exec('reset role;revoke insert on coinops.website_traffic_sources_daily_v3 from service_role;set role service_role');await assert.rejects(write(rollback));assert.equal(await total('marketing_activity_v2_daily'),before+6);
 await db.exec('reset role;grant insert on coinops.website_traffic_sources_daily_v3 to service_role;set role service_role');assert.equal(await write(rollback),true);
 const standalone=make();assert.equal(await core(standalone),true);assert.equal(await total('website_traffic_sources_daily_v3'),8,'transaction context restored: untagged core stays outside source subset');
 const secret='local-fixture-secret-at-least-thirty-two',path='/api/marketing-hub/export-v2';const input={operation:'snapshot',externalTenant:'platform',from:scope.day_key,to:scope.day_key,epochId:epoch,effectiveAt:scope.effective,instrumentationVersion:2},body=JSON.stringify(input);
 const sourceDb={rpc:async(name,args)=>{if(name==='consume_marketing_hub_nonce')return{data:true,error:null};const keys=['p_external_tenant','p_from','p_to','p_epoch_id','p_effective_at','p_instrumentation_version'];return{data:(await db.query('select coinops.'+name+'($1,$2,$3,$4,$5,$6) value',keys.map(k=>args[k]))).rows[0].value,error:null};}};
 const request=new Request('https://example.invalid'+path,{method:'POST',headers:{...signWebsiteRead('coinops',secret,path,body),'content-type':'application/json','x-onplay-reader':'central'},body});
 const authorized=await serveEpochExport(request,'coinops',sourceDb,secret);assert.equal(authorized.status,200);const response=await appendWebsiteTrafficSourceExport(authorized,sourceDb,true),result=await response.json();
 assert.equal(result.attributionV1.rows[0].channel,'other');assert.equal(result.attributionV1.totals.intents,5);assert.equal(result.attributionV1.trafficSourcesV3.totals.intents,4);assert.match(response.headers.get('cache-control'),/no-store/);assert.ok(!JSON.stringify(result).includes('sessionToken'));
 for(const role of['anon','authenticated']){await db.exec('reset role;set role '+role);await assert.rejects(write(rollback));await assert.rejects(detail());await assert.rejects(db.query('select * from coinops.website_traffic_sources_daily_v3'));}
 console.log('coinops: native writer/epoch unchanged, history unknown, replay/delta/implicit qualification/rollback/tenant/grants/HMAC export passed');
}finally{await db.close();}
