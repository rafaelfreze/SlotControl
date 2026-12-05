import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { createCoordinatorAuthorityReader } from '../../apps/live-executor/src/coordinator-authority-reader.mjs';
import { createEngineGenerationFence, recoverExactWriteJournal } from '../../apps/live-executor/src/engine-generation-fence.mjs';
import { sha256, withWriteIdempotency } from '../../apps/live-executor/src/security.mjs';

const { COINOPS_COORDINATOR_TEST_PSQL: psql, COINOPS_COORDINATOR_TEST_PGPORT: port,
  COINOPS_COORDINATOR_TEST_PGDATABASE: database, COINOPS_COORDINATOR_TEST_PGUSER: username } = process.env;
const configured = [psql, port, database, username].some(Boolean);
const uuid = n => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const scope = { tenant_id: uuid(1), run_id: uuid(11), trading_engine_id: uuid(12), shard_id: 'executor-01' };
const nativeScope = { operator_id: uuid(3), exchange_account_id: uuid(4), trading_engine_id: scope.trading_engine_id,
  environment:'REAL', executor_shard_id:scope.shard_id,symbol:'SOLBRL',quote_asset:'BRL' };
const quote = value => `'${String(value).replaceAll("'", "''")}'`;
const json = value => `${quote(JSON.stringify(value))}::jsonb`;
const deferred = () => { let resolve; const promise = new Promise(r => { resolve = r; }); return { promise, resolve }; };
const sql = input => {
  const env = { ...process.env, PGHOST: '127.0.0.1', PGPORT: port, PGDATABASE: database, PGUSER: username,
    PGAPPNAME: 'coinops-distributed-fixture', PGSSLMODE: 'disable' };
  for (const key of ['PGHOSTADDR','PGSERVICE','PGSERVICEFILE','PGPASSWORD','PGPASSFILE','PGOPTIONS']) delete env[key];
  return execFileSync(psql, ['-X','-w','-qAt','-v','ON_ERROR_STOP=1'],
    { input, encoding:'utf8',env,timeout:4000,windowsHide:true }).toString().trimEnd();
};
const scalar = input => {
  const raw = sql(input);
  return raw ? JSON.parse(raw) : null;
};
const claims = (role,sub,session) => ({ role,sub:uuid(sub),session_id:uuid(session),exp:Math.floor(Date.now()/1000)+3600,
  app_metadata:{coinops_machine:{tenant_id:scope.tenant_id,shard_id:scope.shard_id}} });
const nodeClaims = claims('coinops_coordinator_writer',40,41);
const nativeClaims = claims('coinops_executor_fence',44,45);
const bindRole = token => `set role ${token.role};
  set request.method='POST';
  set request.jwt.claims=${quote(JSON.stringify(token))};`;
const scopeOnly = ({ handle, ...rest }) => rest;
const authority = (role, action, bound, handle) => scalar(`${role}
  select coinops.live_coordinator_authority(${quote(action)},${json(bound)},p_handle=>${handle ? quote(handle) : 'null'});`);
const control = (action, bound, target, generation=null) => scalar(`set role service_role;
  select coinops.control_live_coordinator_assignment(${quote(action)},${json(bound)},${quote(target)},${generation ?? 'null'});`);
const expireLease = () => sql(`begin;
  update coinops.live_coordinator_authorities set expires_at='2000-01-01Z' where trading_engine_id=${quote(scope.trading_engine_id)};
  set local coinops.coordinator_lease_write=${quote(scope.run_id)};
  update coinops.robot_v1_live_runs set lease_until='2000-01-01Z' where id=${quote(scope.run_id)}; commit;`);
const operation = n => {
  const clientOrderId = `C2-fixture-${n}-B-0123456789ab`;
  const body = JSON.stringify({ clientOrderId });
  return { body,descriptor:{ action:'CREATE_ORDER',client_order_id:clientOrderId,body_sha256:sha256(body),
    journal_key:`TEST_NATIVE_CREATE_ORDER:${n}`,journal_kind:'orders' } };
};

test('real PostgreSQL leases and native barriers fence delayed POST and recover one lost ACK by exact owned GET',
  { skip: !configured && 'Requires a fresh disposable native PostgreSQL database on loopback', timeout: 30_000 }, async t => {
    assert.ok(psql && /^coinops_coordinator_fixture_[a-z0-9_]+$/.test(database ?? '')
      && /^[a-z_][a-z_0-9]+$/.test(username ?? '') && /^[0-9]{4,5}$/.test(port ?? '')
      && Number(port)>1024 && Number(port)<65536,'The test must never use a linked database');
    assert.equal(sql("select count(*) from pg_catalog.pg_namespace where nspname in ('coinops','private','auth');"),'0');
    const fixture = readFileSync(new URL('./coordinator-authority-fixture.sql',import.meta.url),'utf8');
    const migration = readFileSync(new URL('../../supabase/migrations/20261205191004_coinops_live_coordinator_authority.sql',
      import.meta.url),'utf8');
    sql(`${fixture}\n${migration}`);
    const directory = await mkdtemp(join(tmpdir(),'coinops-distributed-fixture-'));
    t.after(async () => {
      assert.equal(dirname(resolve(directory)),resolve(tmpdir()));
      assert.ok(basename(directory).startsWith('coinops-distributed-fixture-'));
      await rm(directory,{ recursive:true,force:true });
    });
    const accepted = new Map();
    let posts=0,queries=0;
    const mock = createServer(async (req,res) => {
      if (req.method==='POST') {
        const chunks=[];
        for await (const chunk of req) chunks.push(chunk);
        const {clientOrderId}=JSON.parse(Buffer.concat(chunks).toString('utf8'));
        posts++;
        const order={clientOrderId,orderId:String(posts),symbol:nativeScope.symbol,side:'BUY',status:'NEW'};
        accepted.set(clientOrderId,order);
        if (req.url==='/lost-ack') { req.socket.destroy();return; }
        res.writeHead(201,{'content-type':'application/json'});
        res.end(JSON.stringify(order));
        return;
      }
      queries++;
      const clientOrderId = new URL(req.url,'http://localhost').searchParams.get('client_order_id');
      res.writeHead(200,{'content-type':'application/json'});
      res.end(JSON.stringify(accepted.get(clientOrderId)??null));
    });
    await new Promise(r=>mock.listen(0,'127.0.0.1',r));
    t.after(() => new Promise(r=>{ mock.closeAllConnections();mock.close(r); }));
    const endpoint = `http://127.0.0.1:${mock.address().port}`;
    const reader = createCoordinatorAuthorityReader({ publicApiKey:'sb_publishable_offline_fixture',
      tenantId:scope.tenant_id,shardId:scope.shard_id,
      getAccessToken:async()=>`fixture.${Buffer.from(JSON.stringify(nativeClaims)).toString('base64url')}.fixture`,
      fetcher:async(url,init)=>{
        assert.equal(init.method,'POST');
        assert.equal(init.headers['content-profile'],'coinops');
        const name = new URL(url).pathname;
        const input = JSON.parse(init.body);
        const role = bindRole(nativeClaims);
        if (name==='/rest/v1/rpc/read_live_coordinator_authority')
          return Response.json(scalar(`${role} select coinops.read_live_coordinator_authority(
            ${json(input.p_scope)},${quote(input.p_handle)},${quote(input.p_phase)});`));
        assert.equal(name,'/rest/v1/rpc/live_coordinator_authority');
        assert.equal(input.p_action,'NATIVE_ACK');
        return Response.json(authority(role,input.p_action,input.p_scope,input.p_handle));
      },
    });
    const fence = createEngineGenerationFence({ directory,verifyPermit:reader.verifyPermit });
    const installation = async (candidate,recover) => {
      const ack=await fence.barrier(nativeScope,candidate.handle,recover);
      assert.equal(await reader.acknowledge({scope:ack.scope,permit:candidate.handle,ack}),true);
      return ack;
    };
    const runOrder = (lease,order,path) => fence.execute(nativeScope,lease.handle,order.descriptor,context=>withWriteIdempotency({
      directory:join(directory,'orders'),key:order.descriptor.journal_key,bodyHash:order.descriptor.body_sha256,
      recover:async()=>null,
      execute:async()=>{
        await context.beforeDispatch();
        context.assertDispatchReady();
        const result = await fetch(endpoint+path,{ method:'POST',body:order.body,signal:AbortSignal.timeout(3000) });
        return result.json();
      },
    }));

    const enrolled=control('ENROLL',{...scope,quantity_step:0.001,reconciled_after:new Date(Date.now()-60_000).toISOString()},'VERCEL');
    assert.equal(enrolled.generation,0);
    const oldLease=authority('set role service_role;','ACQUIRE',{...scope,owner_id:uuid(61),source:'VERCEL',control:true});
    assert.equal((await installation(oldLease)).generation,1);
    const entered=deferred(), unblocked=deferred();
    const delayed=fence.execute(nativeScope,oldLease.handle,operation(1).descriptor,async context=>{
      entered.resolve();
      await unblocked.promise;
      await context.beforeDispatch();
      context.assertDispatchReady();
      assert.fail('the delayed former owner must never enter physical POST');
    });
    void delayed.catch(()=>{});
    await entered.promise;
    const nodeRole=bindRole(nodeClaims);
    let barrier;
    try {
      expireLease();
      assert.equal(control('DRAIN',scope,'NODE_COORDINATOR',1).state,'DRAINING');
      assert.equal(control('FINISH_DRAIN',scope,'NODE_COORDINATOR',1).source,'NODE_COORDINATOR');
      const nodeLease=authority(nodeRole,'ACQUIRE',{...scope,owner_id:uuid(62),source:'NODE_COORDINATOR',control:false});
      assert.equal(nodeLease.state,'PREPARING');
      barrier=installation(nodeLease);
      void barrier.catch(()=>{});
      assert.equal(await reader.verifyPermit({scope:nativeScope,permit:nodeLease.handle,phase:'ACTIVE'}),null);
      unblocked.resolve();
      await assert.rejects(delayed,/GENERATION_(PROOF_ABSENT|EXPIRED_OR_FENCED)/);
      assert.equal((await barrier).generation,2);
      assert.equal(posts,0);
      const newOrder=operation(2);
      assert.equal((await runOrder(nodeLease,newOrder,'/accepted')).result.clientOrderId,newOrder.descriptor.client_order_id);
      assert.equal(posts,1);
      const lost=operation(3);
      await assert.rejects(runOrder(nodeLease,lost,'/lost-ack'),/fetch failed/);
      assert.equal(posts,2);
      assert.equal((await fence.inspect(nativeScope)).pending.operation.client_order_id,lost.descriptor.client_order_id);

      expireLease();
      const next=authority(nodeRole,'ACQUIRE',{...scope,owner_id:uuid(63),source:'NODE_COORDINATOR',control:false});
      const restarted=createEngineGenerationFence({ directory,verifyPermit:reader.verifyPermit });
      await assert.rejects(restarted.barrier(nativeScope,next.handle),/AMBIGUOUS_OPERATION/);
      const ack=await restarted.barrier(nativeScope,next.handle,pending=>recoverExactWriteJournal({
        directory:join(directory,'orders'),key:pending.operation.journal_key,bodyHash:pending.operation.body_sha256,
        symbol:nativeScope.symbol,clientOrderId:pending.operation.client_order_id,recoverable:order=>order.status==='NEW',
        query:async()=>(await fetch(`${endpoint}/order?client_order_id=${encodeURIComponent(pending.operation.client_order_id)}`)).json(),
      }));
      assert.equal(await reader.acknowledge({scope:ack.scope,permit:next.handle,ack}),true);
      assert.equal(ack.generation,3);
      assert.equal((await restarted.inspect(nativeScope)).pending,null);
      assert.equal((await runOrder(next,lost,'/lost-ack')).replayed,true);
      assert.equal(posts,2,'only one submission for each unique order');
      assert.equal(queries,1,'one owned venue read settles the uncertain transport');
      assert.equal(authority(nodeRole,'RELEASE',scopeOnly(next),next.handle).state,'IDLE');
    } finally {
      unblocked.resolve();
      await Promise.allSettled([delayed,barrier]);
    }
  });
