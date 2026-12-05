import assert from "node:assert/strict";
import test from "node:test";
import { createRequire, registerHooks } from "node:module";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { sha256, bundlePath } from "../src/bundle-integrity.mjs";

// Runs the published public modules, including the default dynamic transport.
// Only the final fetch is simulated; no provider session, DB, executor or I/O
// can leave this process. Never constructs the financial coordinator adapter.
const app=fileURLToPath(new URL("..",import.meta.url));
const bundle=process.env.COINOPS_COMPILED_TEST_BUNDLE?resolve(process.env.COINOPS_COMPILED_TEST_BUNDLE):null;
const sdk=createRequire(resolve(app,"../web/package.json")).resolve("@supabase/supabase-js");
const id=n=>`00000000-0000-4000-8000-${String(n).padStart(12,"0")}`;
const jwt=(claims)=>"fixture."+Buffer.from(JSON.stringify(claims)).toString("base64url")+".signature";

test("published default transport preserves one ALS authority for compact GET and engine-gate PATCH",
 {skip:!bundle&&"Requires explicit public COMMITTED bundle via COINOPS_COMPILED_TEST_BUNDLE"},async()=>{
  const manifest=JSON.parse(await readFile(resolve(bundle,"bundle-manifest.json"),"utf8"));
  assert.equal(manifest.source_status,"COMMITTED");
  const names=manifest.files.filter(item=>item.path.endsWith("coinops-coordinator/context.mjs"));assert.equal(names.length,1);
  for(const item of manifest.files)assert.equal(sha256(await readFile(bundlePath(bundle,item.path))),item.sha256);
  const loader=registerHooks({resolve(specifier,context,next){
    if(specifier==="@supabase/supabase-js")return{url:pathToFileURL(sdk).href,shortCircuit:true};
    return next(specifier,context);
  }});
  const before=globalThis.fetch,seen=[];
  globalThis.fetch=async(input,init)=>{
    const request=new Request(input,init),url=new URL(request.url);
    assert.equal(url.origin,"https://otdfpmsegjxpqrzisfmi.supabase.co");
    seen.push({path:url.pathname,method:request.method,headers:request.headers,body:await request.text()});
    return request.method==="PATCH"?new Response(null,{status:204}):Response.json({fixture:true});
  };
  try{
    const context=await import(pathToFileURL(bundlePath(bundle,"canonical/apps/web/lib/coinops-coordinator/context.mjs")).href);
    const {createScopedCoordinatorClient}=await import(pathToFileURL(bundlePath(bundle,"canonical/apps/web/lib/coinops-coordinator/scoped-client.mjs")).href);
    const authority={run_id:id(11),tenant_id:id(1),trading_engine_id:id(12),shard_id:"executor-01",owner_id:id(70),
      generation:1,source:"NODE_COORDINATOR",control:false,expires_at:new Date(Date.now()+60_000).toISOString(),handle:"a".repeat(64)};
    const config={url:"https://otdfpmsegjxpqrzisfmi.supabase.co",anonKey:"sb_publishable_offline",
      tenantId:id(1),shardId:"executor-01",accessToken:async()=>jwt({role:"coinops_coordinator_writer",sub:id(40),session_id:id(41),
        aud:"authenticated",iss:"https://otdfpmsegjxpqrzisfmi.supabase.co/auth/v1",exp:Math.floor(Date.now()/1000)+3600,
        app_metadata:{coinops_machine:{kind:"COORDINATOR",tenant_id:id(1),shard_id:"executor-01",environment:"REAL",protocol:1}}})};
    await context.withCoordinatorActor("NODE_COORDINATOR",false,()=>context.withCoordinatorInvocation(async()=>{
      const client=createScopedCoordinatorClient(undefined,()=>config);
      await Promise.resolve();context.setCoordinatorAuthority(authority);
      const rpc=await client.rpc("read_live_ledger_snapshot_compact_v4",{p_run_id:id(11),p_tenant_id:id(1),p_engine_id:id(12)},{get:true});
      assert.equal(rpc.error,null);
      const gate=await client.from("trading_engines").update({kill_switch:true}).eq("id",id(12)).eq("operator_id",id(3)).eq("exchange_account_id",id(5));
      assert.equal(gate.error,null);
    }));
    assert.equal(seen.length,2);
    assert.deepEqual(seen.map(row=>[row.path,row.method]),[
      ["/rest/v1/rpc/coordinator_read_live_ledger_snapshot_compact_v4","GET"],["/rest/v1/trading_engines","PATCH"]]);
    for(const request of seen){
      assert.deepEqual(JSON.parse(request.headers.get("x-coinops-coordinator-authority")),context.authorityScope(authority));
      assert.equal(request.headers.get("x-coinops-coordinator-handle"),authority.handle);
      assert.equal(request.headers.get("x-coinops-tenant-id"),id(1));
      assert.match(request.headers.get("x-coinops-workload-sha256"),/^[a-f0-9]{64}$/);
    }
    assert.deepEqual(JSON.parse(seen[1].body),{kill_switch:true});
    assert.equal(context.coordinatorAuthority(),null,"authority does not escape its invocation");
  }finally{globalThis.fetch=before;loader.deregister();}
});
