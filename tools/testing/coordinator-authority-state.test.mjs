import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import test from 'node:test';

const require = createRequire(new URL('./account-pause-sql/package.json', import.meta.url));
const { PGlite } = require('@electric-sql/pglite');
const { pgcrypto } = require('@electric-sql/pglite/contrib/pgcrypto');
const fixture = readFileSync(new URL('./coordinator-authority-fixture.sql', import.meta.url), 'utf8');
const migration = readFileSync(new URL('../../supabase/migrations/20261205191004_coinops_live_coordinator_authority.sql', import.meta.url), 'utf8');
const uuid = n => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const web = 'service_role', node = 'coinops_coordinator_writer', native = 'coinops_executor_fence';
const scope = { tenant_id: uuid(1), run_id: uuid(11), trading_engine_id: uuid(12), shard_id: 'executor-01' };
const nativeScope = { trading_engine_id: scope.trading_engine_id, executor_shard_id: scope.shard_id,
  operator_id: uuid(3), exchange_account_id: uuid(4), symbol: 'SOLBRL', quote_asset: 'BRL', environment: 'REAL' };
const begin = { ...scope, owner_id: uuid(31), source: 'VERCEL' };
const oldOrder = uuid(13);
const denied = error => error?.code === '42501';
const enrollment = { reconciled_after:new Date(Date.now()-60_000).toISOString(),quantity_step:0.001 };

test('assignment, canonical lease, native barrier, write fencing, drain and rollback compose without reopening a retired generation', async () => {
  const db = new PGlite({ extensions: { pgcrypto } });
  const query = async (sql, params = []) => (await db.query(sql, params)).rows;
  const rpc = async (command, params) => (await query(command, params))[0].result;
  const action = (kind, { handle=null, ...bound }, outcome=null, reconciled=false) =>
    rpc('select coinops.live_coordinator_authority($1,$2,$3,$4,$5) as result', [kind, JSON.stringify(bound), outcome, reconciled, handle]);
  const control = (kind, target, generation=null, extraScope={}) =>
    rpc('select coinops.control_live_coordinator_assignment($1,$2,$3,$4) as result',
      [kind, JSON.stringify({...scope,...(kind==='ENROLL'?enrollment:{}),...extraScope}), target, generation]);
  const assignment = value => rpc('select coinops.read_live_coordinator_assignment($1) as result',[JSON.stringify(value)]);
  const proof = ({ handle=null }, phase='ACTIVE', native=nativeScope) =>
    rpc('select coinops.read_live_coordinator_authority($1,$2,$3) as result', [JSON.stringify(native), handle, phase]);
  const setRole = async (role, overrides={}) => {
    await db.exec(`reset role; set role ${role}`);
    const uid = role===native ? uuid(44) : uuid(40);
    const sid = role===native ? uuid(45) : uuid(41);
    const claims = { role, sub: uid, session_id: sid, exp: Math.floor(Date.now()/1000)+3600,
      app_metadata: { coinops_machine: { tenant_id: scope.tenant_id, shard_id: scope.shard_id } }, ...overrides };
    await query("select set_config('request.jwt.claims',$1,false)", [JSON.stringify(claims)]);
    await query("select set_config('request.headers','{}',false)");
    await query("select set_config('request.method','POST',false),set_config('request.path','',false)");
  };
  const bind = ({ handle, ...bound }) => query("select set_config('request.headers',$1,false)",
    [JSON.stringify({ 'x-coinops-coordinator-authority': JSON.stringify(bound), 'x-coinops-coordinator-handle': handle })]);
  const mark = async (status, order=oldOrder) => (await query('update coinops.robot_v1_live_orders set status=$1 where id=$2 returning status',[status,order]))[0]?.status;
  try {
    await db.exec(fixture);
    await db.exec(migration);
    await setRole(web);
    assert.equal(await mark('LEGACY'), 'LEGACY');
    assert.equal(await mark('LEGACY', uuid(23)), 'LEGACY');
    await query("update coinops.robot_v1_live_runs set lease_owner=$1,lease_until=clock_timestamp()+interval '1 minute' where id=$2",[uuid(90),scope.run_id]);
    await assert.rejects(control('ENROLL','VERCEL'), /ENROLL_NOT_DRAINED/);
    await query('update coinops.robot_v1_live_runs set lease_owner=null,lease_until=null where id=$1',[scope.run_id]);
    await mark('NEW');
    await assert.rejects(control('ENROLL','VERCEL',null,{quantity_step:null}),/ENROLL_EVIDENCE_REQUIRED/);
    await query("update coinops.robot_v1_live_events set observed_at='2000-01-01Z' where run_id=$1",[scope.run_id]);
    await assert.rejects(control('ENROLL','VERCEL'),/ENROLL_RECONCILIATION_REQUIRED/);
    await query('update coinops.robot_v1_live_events set observed_at=(select last_reconciled_at from coinops.robot_v1_live_runs where id=$1) where run_id=$1',[scope.run_id]);
    await query("insert into coinops.robot_v1_strategy_decisions values($1,$2,$3,'REAL','CREATE_TP','PENDING')",
      [scope.trading_engine_id,scope.tenant_id,scope.run_id]);
    await assert.rejects(control('ENROLL','VERCEL'),/ENROLL_UNSETTLED/);
    await query("update coinops.robot_v1_strategy_decisions set result='COMPLETED'");
    await mark('PREPARED');
    await assert.rejects(control('ENROLL','VERCEL'),/ENROLL_UNSETTLED/);
    await mark('NEW');
    await mark('CANCELED',uuid(17));
    await assert.rejects(control('ENROLL','VERCEL'),/ENROLL_TP_UNPROVEN/);
    await mark('NEW',uuid(17));
    await assert.rejects(control('ENROLL','VERCEL',null,{quantity_step:0.0001}),/ENROLL_TP_UNPROVEN/);
    await query("update coinops.robot_v1_live_orders set client_order_id='FOREIGN' where id=$1",[uuid(17)]);
    await assert.rejects(control('ENROLL','VERCEL'),/ENROLL_UNSETTLED/);
    await query("update coinops.robot_v1_live_orders set client_order_id='C2-fixture-171' where id=$1",[uuid(17)]);
    assert.equal(await assignment(scope),null);
    const enrolled = await control('ENROLL','VERCEL');
    assert.equal(enrolled.state,'IDLE');
    assert.equal(enrolled.generation,0);
    await assert.rejects(mark('WITHOUT_AUTHORITY'),denied);
    await assert.rejects(query("update coinops.robot_v1_live_runs set lease_owner=$1,lease_until=clock_timestamp()+interval '1 minute' where id=$2",
      [uuid(95),scope.run_id]),denied);
    assert.equal(await mark('UNCHANGED_LEGACY',uuid(23)), 'UNCHANGED_LEGACY');
    await assert.rejects(query('update coinops.live_coordinator_authorities set assigned_source=$1',[ 'NODE_COORDINATOR' ]),denied);

    // Closing a BUY gate must work even if there is no valid claimant;
    // the admin exception cannot simultaneously edit exposure or reopen.
    await assert.rejects(query('update coinops.trading_engines set kill_switch=true,hard_cap_quote=101 where id=$1',
      [scope.trading_engine_id]),denied);
    await query('update coinops.trading_engines set kill_switch=true where id=$1',[scope.trading_engine_id]);
    await query('update coinops.trading_engines set kill_switch=true where id=$1',[scope.trading_engine_id]);
    await query('update coinops.robot_v1_live_preparations set kill_switch=true where trading_engine_id=$1',[scope.trading_engine_id]);
    await assert.rejects(query('update coinops.trading_engines set kill_switch=false where id=$1',[scope.trading_engine_id]),denied);
    await assert.rejects(query('update coinops.robot_v1_live_preparations set kill_switch=false where trading_engine_id=$1',
      [scope.trading_engine_id]),denied);

    const batch = uuid(101);
    const profile = uuid(102);
    const draft = { scope: { parameterKey:'gain_rate', applyPolicy:'NEXT_CYCLE_ONLY' }, engines:[{
      engine_id:scope.trading_engine_id, expected_run_id:scope.run_id, expected_profile_id:profile,
      expected_version:1, expected_regime:'NORMAL', expected_value:0.05, new_value:0.06,
    }] };
    await query('insert into coinops.strategy_bulk_batches(id,product_id,tenant_id,user_id,operator_id,created_by,request_payload) values($1,$2,$3,$4,$5,$4,$6)',
      [batch,uuid(2),scope.tenant_id,uuid(5),uuid(3),JSON.stringify(draft)]);
    const queue = (gain=0.06,status='PENDING') => query(`insert into coinops.strategy_bulk_engine_updates
      (trading_engine_id,tenant_id,run_id,batch_id,product_id,user_id,operator_id,exchange_account_id,symbol,quote_asset,
       profile_id,strategy_version_before,strategy_version_after,parameter_key,apply_policy,old_values,new_values,status)
      values($1,$2,$3,$4,$5,$6,$7,$8,'SOLBRL','BRL',$9,1,2,'gain_rate','NEXT_CYCLE_ONLY','{"gain_rate":0.05}',$10,$11)`,
    [scope.trading_engine_id,scope.tenant_id,scope.run_id,batch,uuid(2),uuid(5),uuid(3),uuid(4),profile,JSON.stringify({gain_rate:gain}),status]);
    const setPending = value => query('update coinops.trading_engines set strategy_config_pending=$1 where id=$2',[value,scope.trading_engine_id]);
    await assert.rejects(queue(),denied);
    await query("select set_config('request.path','/rpc/admit_strategy_bulk_next',false)");
    await assert.rejects(setPending(true),denied);
    await assert.rejects(queue(0.07),denied);
    await assert.rejects(queue(0.06,'APPLIED'),denied);
    await db.exec('begin');
    await queue();
    await setPending(true);
    await db.exec('commit');
    await assert.rejects(setPending(false),denied);
    await assert.rejects(query("update coinops.strategy_bulk_engine_updates set status='APPLIED'"),denied);

    const preparing = await action('ACQUIRE',begin);
    assert.equal(preparing.state,'PREPARING');
    assert.equal(preparing.generation,1);
    assert.match(preparing.handle,/^[0-9a-f]{64}$/);
    assert.equal(await action('ACQUIRE',begin),null);
    assert.equal((await action('ACQUIRE',preparing)).expires_at,preparing.expires_at);
    assert.equal((await action('ACQUIRE',preparing)).handle,undefined);
    assert.equal(await action('ACQUIRE',{...begin,owner_id:uuid(32)}),null);
    assert.equal(await action('RENEW',preparing),null);
    await assert.rejects(action('ASSERT',preparing),denied);
    await assert.rejects(proof(preparing),denied);
    await bind(preparing);
    await assert.rejects(mark('EARLY'),denied);
    await assert.rejects(action('NATIVE_ACK',preparing),denied);

    await setRole(native,{session_id:uuid(99)});
    await assert.rejects(proof(preparing,'PREPARING'),denied);
    await setRole(native);
    await query("select set_config('request.method','GET',false)");
    await assert.rejects(proof(preparing,'PREPARING'),denied);
    await query("select set_config('request.method','POST',false)");
    assert.equal(await proof(preparing),null);
    assert.equal(await proof({ handle:'f'.repeat(64) },'PREPARING'),null);
    assert.equal(await proof(preparing,'PREPARING',{...nativeScope, symbol:'BTCBRL'}),null);
    const barrier = await proof(preparing,'PREPARING');
    assert.equal(barrier.phase,'BARRIER_PENDING');
    assert.equal(barrier.product_id,uuid(2));
    assert.equal(barrier.symbol,'SOLBRL');
    assert.ok(Date.parse(barrier.observed_at)<=Date.now());
    assert.equal(barrier.handle,undefined);
    const ack = await action('NATIVE_ACK',{...barrier,handle:preparing.handle});
    assert.equal(ack.handle,undefined);
    const active = { ...ack, handle:preparing.handle };
    assert.equal(active.state,'ACTIVE');
    assert.equal((await action('NATIVE_ACK',preparing)).generation,active.generation);
    assert.equal((await proof(active)).phase,'ACTIVE');
    assert.equal(await proof(active,'PREPARING'),null);

    await setRole(web);
    assert.equal((await action('ASSERT',active)).expires_at,active.expires_at);
    await assert.rejects(action('ASSERT',{...active,handle:'f'.repeat(64)}),denied);
    await bind({ ...active, handle:'f'.repeat(64) });
    await assert.rejects(mark('FORGED_HANDLE'),denied);
    await bind(active);
    assert.equal(await mark('ACTIVE'), 'ACTIVE');
    await setPending(false);
    await query("update coinops.strategy_bulk_engine_updates set status='APPLIED'");
    await assert.rejects(query('update coinops.robot_v1_live_orders set trading_engine_id=$1 where id=$2',[uuid(22),oldOrder]), /MUTATION_SCOPE_INVALID/);
    const renewed = { ...(await action('RENEW',active)), handle:active.handle };
    assert.ok(Date.parse(renewed.expires_at)>=Date.parse(active.expires_at));
    await assert.rejects(control('DRAIN','NODE_COORDINATOR',active.generation,{require_idle:true}),/HANDOFF_NOT_DRAINED/);
    assert.equal((await assignment(scope)).state,'ACTIVE');
    assert.equal((await control('DRAIN','NODE_COORDINATOR',active.generation)).state,'DRAINING');
    assert.equal(await action('RENEW',renewed),null);
    await setRole(native);
    assert.equal(await proof(renewed),null);
    await setRole(web);
    await bind(renewed);
    await assert.rejects(control('FINISH_DRAIN','NODE_COORDINATOR',active.generation),/HANDOFF_NOT_DRAINED/);
    // The old acknowledgement may be settled while its lease drains, but the
    // native READ above no longer authorizes another exchange dispatch.
    assert.equal(await mark('SETTLED_WHILE_DRAINING'), 'SETTLED_WHILE_DRAINING');
    assert.equal((await action('RELEASE',renewed,null,true)).state,'DRAINING');
    await assert.rejects(action('RELEASE',renewed),denied);
    const assigned = await control('FINISH_DRAIN','NODE_COORDINATOR',active.generation);
    assert.equal(assigned.source,'NODE_COORDINATOR');
    assert.equal(await action('ACQUIRE',begin),null);
    await assert.rejects(action('ACQUIRE',{...begin,source:'NODE_COORDINATOR'}),denied);

    const controlPending=await action('ACQUIRE',{...begin,owner_id:uuid(36),control:true});
    assert.equal(controlPending.generation,2);
    assert.equal(controlPending.source,'VERCEL');
    assert.equal(controlPending.assigned_source,'NODE_COORDINATOR');
    await setRole(node);
    await assert.rejects(action('ACQUIRE',{...begin,source:'NODE_COORDINATOR',control:true}),/ACTION_INVALID/);
    assert.equal(await action('ACQUIRE',{...begin,source:'NODE_COORDINATOR'}),null);
    await setRole(native);
    assert.equal((await action('NATIVE_ACK',controlPending)).state,'ACTIVE');
    await setRole(web);
    await bind(controlPending);
    assert.equal(await mark('CONTROL'),'CONTROL');
    assert.equal((await action('RELEASE',controlPending)).state,'IDLE');

    await setRole(node);
    await assert.rejects(control('DRAIN','VERCEL',active.generation),denied);
    assert.equal((await assignment(scope)).source,'NODE_COORDINATOR');
    assert.equal((await assignment(scope)).handle,undefined);
    await assert.rejects(assignment({...scope,shard_id:'executor-02'}),denied);
    await assert.rejects(query('select * from coinops.robot_v1_live_orders'),denied);
    const nodePending=await action('ACQUIRE',{...begin,owner_id:uuid(33),source:'NODE_COORDINATOR'});
    assert.equal(nodePending.generation,3);
    await setRole(native);
    await assert.rejects(action('NATIVE_ACK',active),denied);
    assert.equal((await action('NATIVE_ACK',nodePending)).state,'ACTIVE');
    await setRole(web);
    await bind(renewed);
    await assert.rejects(mark('STALE_WEB'),denied);
    assert.equal((await control('DRAIN','VERCEL',nodePending.generation)).state,'DRAINING');

    // Advance the fixture's canonical lease and authority past wall time
    // without sleeping three minutes. Uses only the isolated test superuser.
    await db.exec('reset role');
    await query("update coinops.live_coordinator_authorities set expires_at='2000-01-01Z' where trading_engine_id=$1",[scope.trading_engine_id]);
    await db.exec('begin');
    await query("select set_config('coinops.coordinator_lease_write',$1,true)",[scope.run_id]);
    await query("update coinops.robot_v1_live_runs set lease_until='2000-01-01Z' where id=$1",[scope.run_id]);
    await db.exec('commit');
    await setRole(node);
    await assert.rejects(action('RELEASE',nodePending),denied);
    await assert.rejects(action('RENEW',nodePending),denied);
    await setRole(web);
    const rolledBack = await control('FINISH_DRAIN','VERCEL',nodePending.generation);
    assert.equal(rolledBack.source,'VERCEL');
    const afterRollback = await action('ACQUIRE',{...begin,owner_id:uuid(34)});
    assert.equal(afterRollback.generation,4);
    await setRole(native);
    assert.equal(await proof(nodePending),null);
    assert.equal((await action('NATIVE_ACK',afterRollback)).state,'ACTIVE');
    assert.equal((await proof(afterRollback)).generation,4);

    // The canonical restart creates only a same-engine successor with no
    // lease. Its initial slots/event may be seeded in the same transaction.
    await setRole(web);
    await bind(afterRollback);
    const successor = uuid(55);
    const createSuccessor = (id, owner=null, quote='BRL') => query(`
      insert into coinops.robot_v1_live_runs(id,tenant_id,trading_engine_id,status,product_id,operator_id,
        exchange_account_id,symbol,quote_asset,previous_run_id,lease_owner,lease_until)
      values($1,$2,$3,'ACTIVE',$4,$5,$6,'SOLBRL',$7,$8,$9::uuid,
        case when $9::uuid is not null then clock_timestamp()+interval '1 minute' end)`,
    [id,scope.tenant_id,scope.trading_engine_id,uuid(2),uuid(3),uuid(4),quote,scope.run_id,owner]);
    await assert.rejects(createSuccessor(successor),/MUTATION_SCOPE_INVALID/);
    await db.exec('begin');
    await query("update coinops.robot_v1_live_runs set status='COMPLETED' where id=$1",[scope.run_id]);
    await createSuccessor(successor);
    await query('insert into coinops.robot_v1_live_slots(tenant_id,run_id,ordinal) values($1,$2,1)',[scope.tenant_id,successor]);
    await query('insert into coinops.robot_v1_live_events(trading_engine_id,tenant_id,run_id) values($1,$2,$3)',
      [scope.trading_engine_id,scope.tenant_id,successor]);
    await db.exec('commit');
    await assert.rejects(query('insert into coinops.robot_v1_live_slots(tenant_id,run_id,ordinal) values($1,$2,2)',
      [scope.tenant_id,successor]),/MUTATION_SCOPE_INVALID/);
    await assert.rejects(query('insert into coinops.robot_v1_live_orders values($1,$2,$3,$4,\'NEW\')',
      [uuid(56),scope.trading_engine_id,scope.tenant_id,successor]),/MUTATION_SCOPE_INVALID/);
    assert.equal((await action('RELEASE',afterRollback)).state,'IDLE');
    const nextLease = await action('ACQUIRE',{...begin,run_id:successor,owner_id:uuid(57)});
    assert.equal(nextLease.generation,5);
    await setRole(native);
    assert.equal((await proof(nextLease,'PREPARING')).run_id,successor);
    assert.equal((await action('NATIVE_ACK',nextLease)).state,'ACTIVE');
    await setRole(web);
    assert.equal((await action('RELEASE',nextLease)).state,'IDLE');
    const nextScope = {run_id:successor,require_idle:true};
    assert.equal((await control('DRAIN','NODE_COORDINATOR',nextLease.generation,nextScope)).state,'DRAINING');
    assert.equal((await control('FINISH_DRAIN','NODE_COORDINATOR',nextLease.generation,nextScope)).source,'NODE_COORDINATOR');
  } finally {
    await db.close();
  }
});
