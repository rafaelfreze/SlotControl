import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import test from 'node:test';

const requireFixture = createRequire(new URL('./account-pause-sql/package.json', import.meta.url));
const { PGlite } = requireFixture('@electric-sql/pglite');
const { pgcrypto } = requireFixture('@electric-sql/pglite/contrib/pgcrypto');
const load = name => readFileSync(new URL('../../' + name, import.meta.url), 'utf8');
const id = n => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const handle = 'a'.repeat(64);
const scopeId = id(12), oldId = id(11), lease = id(70);
const signature = 'uuid,text,numeric,numeric,numeric,text,integer,jsonb,text,text,jsonb,uuid';
const correction = 'supabase/migrations/20261209132500_fix_coordinator_restart_subtransaction.sql';

// Reuse the existing real catalog schema, identity/authority triggers, machine
// principal and RLS setup without importing (and rerunning) its test cases.
// Only synthetic settled rows are seeded before enrollment. No authorization
// function/trigger is replaced, disabled or mocked by this regression.
const fixtureTest = load('tools/testing/coordinator-invoker-triggers.test.mjs');
const setupStart = fixtureTest.indexOf('async function setup(){');
const setupEnd = fixtureTest.indexOf('\nasync function login(', setupStart);
assert.ok(setupStart >= 0 && setupEnd > setupStart, 'Existing catalog setup must remain identifiable');
const extraSeed = `
   delete from coinops.robot_v1_live_orders where run_id='${oldId}';
   update coinops.robot_v1_live_runs set anchor_price=100,gain_rate=.055,entry_spacing=.03,
    entry_regime='NORMAL',config_version=1,strategy_version='fixture-v1' where id='${oldId}';
   update coinops.robot_v1_live_preparations set live_enabled=true where trading_engine_id='${scopeId}';
   update coinops.robot_v1_live_slots set entry_state='CLOSED',position_quantity=0
    where run_id='${oldId}';
   insert into coinops.robot_v1_live_slots(run_id,product_id,tenant_id,user_id,operator_id,
    exchange_account_id,trading_engine_id,quote_asset,slot_number,entry_state,position_quantity,
    target_buy_price,entry_reference_price,operational_rank,operation_sequence)
    select '${oldId}','${id(2)}','${id(1)}','${id(4)}','${id(3)}','${id(5)}','${scopeId}',
     'BRL',n,'PLANNED',0,100,100,n,1 from generate_series(2,25) n;
   insert into coinops.robot_v1_live_slot_accounts(product_id,tenant_id,user_id,asset,slot_number,
    operator_id,exchange_account_id,trading_engine_id,quote_asset,balance_brl,gain_count)
    select '${id(2)}','${id(1)}','${id(4)}','SOL',n,'${id(3)}','${id(5)}','${scopeId}',
     'BRL',15,0 from generate_series(1,25) n;
   insert into coinops.robot_v1_live_orders(id,run_id,slot_id,product_id,tenant_id,user_id,
    operator_id,exchange_account_id,trading_engine_id,quote_asset,slot_number,side,purpose,status,
    operation_sequence,requested_quantity,executed_quantity,trades_reconciled)
    values('${id(24)}','${id(21)}','${id(23)}','${id(2)}','${id(1)}','${id(4)}','${id(3)}',
     '${id(5)}','${id(22)}','BRL',1,'SELL','TP','NEW',1,1,0,false);
`;
const enrollmentMarker = '   insert into private.coordinator_principals';
const setupSource = fixtureTest.slice(setupStart, setupEnd);
assert.equal(setupSource.split(enrollmentMarker).length, 2, 'Seed only before authority enrollment');
const catalogSetup = new Function('PGlite', 'load', 'id', 'handle',
  setupSource.replace(enrollmentMarker, extraSeed + enrollmentMarker) + '\nreturn setup;')
  (class extends PGlite { constructor() { super({ extensions: { pgcrypto } }); } }, load, id, handle);

async function setup() {
  const db = await catalogSetup();
  try {
    await db.exec(`create schema extensions; create extension pgcrypto with schema extensions;
      insert into private.coordinator_principals(auth_uid,kind,tenant_id,shard_id,status)
        values('${id(44)}','EXECUTOR_FENCE','${id(1)}','executor-01','ACTIVE');
      insert into auth.sessions(id,user_id) values('${id(45)}','${id(44)}');`);
    const source = load('supabase/migrations/20261016161550_configurable_live_engine_slots.sql');
    const canonical = source.match(/CREATE OR REPLACE FUNCTION coinops\.restart_robot_v1_live_cycle\([\s\S]*?\$function\$\s*;/)?.[0];
    assert.ok(canonical, 'Exercise the actual canonical rollover body');
    await db.exec(canonical);
    await db.exec(`revoke all on function coinops.restart_robot_v1_live_cycle(${signature})
      from public,anon,authenticated,coinops_coordinator_writer,coinops_executor_fence;
      grant execute on function coinops.restart_robot_v1_live_cycle(${signature}) to service_role;
      alter table coinops.robot_v1_live_runs add unique(previous_run_id);
      alter table coinops.robot_v1_live_slots alter column entry_state set default 'PLANNED';
      alter table coinops.robot_v1_live_slots alter column position_quantity set default 0;
      alter table coinops.robot_v1_live_slots alter column operation_sequence set default 1;`);
    return db;
  } catch (error) { await db.close(); throw error; }
}

async function login(db, { headers = {}, claims = {}, scope = {} } = {}) {
  await db.exec('reset role');
  const authority = (await db.query(`select private.coinops_coordinator_payload(a) as a
    from coinops.live_coordinator_authorities a where trading_engine_id='${scopeId}'`)).rows[0].a;
  const identity = { iss: 'https://otdfpmsegjxpqrzisfmi.supabase.co/auth/v1', aud: 'authenticated',
    sub: id(40), session_id: id(41), role: 'coinops_coordinator_writer', exp: Math.floor(Date.now() / 1000) + 3600,
    app_metadata: { coinops_machine: { kind: 'COORDINATOR', tenant_id: id(1), shard_id: 'executor-01',
      environment: 'REAL', protocol: 1 } }, ...claims };
  await db.query(`select set_config('request.jwt.claims',$1,false),
    set_config('request.jwt.claim.role','coinops_coordinator_writer',false),
    set_config('request.headers',$2,false),set_config('request.method','POST',false)`,
  [JSON.stringify(identity), JSON.stringify({ 'x-coinops-coordinator-authority': JSON.stringify({ ...authority, ...scope }),
    'x-coinops-coordinator-handle': handle, ...headers })]);
  await db.exec('set role coinops_coordinator_writer');
}
async function admin(db, sql, params = []) {
  await db.exec('reset role'); return (await db.query(sql, params)).rows;
}
const plans = Array.from({ length: 25 }, (_, index) => ({ slot_number: index + 1,
  target_buy_price: Number((100 * .97 ** index).toFixed(8)), operational_rank: index + 1,
  post_ath_group: index < 15 ? 'PRIMARY' : 'RESERVE', post_ath_group_rank: index < 15 ? index + 1 : index - 14 }));
const parameters = () => [oldId, 'RESET:fixture-canonical-cycle-closed', 100, .055, .03, 'NORMAL', 1,
  JSON.stringify({ slot_count: 25 }), 'fixture-transition', '2026-12', JSON.stringify(plans), lease];
const call = (db, patch = {}) => {
  const p = parameters(); for (const [index, value] of Object.entries(patch)) p[Number(index)] = value;
  return db.query(`select result.* from coinops.coordinator_restart_robot_v1_live_cycle(
    $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) result`, p);
};
const currentLegacyRole = async db => (await db.query("select current_setting('request.jwt.claim.role',true) as role")).rows[0].role;
async function assertRolledBack(db) {
  assert.equal(await currentLegacyRole(db), 'coinops_coordinator_writer');
  const state = await admin(db, `select status,completed_at,(select count(*)::int
    from coinops.robot_v1_live_runs where previous_run_id='${oldId}') successors
    from coinops.robot_v1_live_runs where id='${oldId}'`);
  assert.equal(state[0].status, 'ACTIVE'); assert.equal(state[0].completed_at, null);
  assert.equal(state[0].successors, 0);
}

test('canonical cycle restart: subtransaction regression, restricted authority and rollback', async t => {
  const db = await setup();
  try {
    await t.test('old real wrapper rejects successor slots atomically because xmin is a subtransaction', async () => {
      await login(db);
      await assert.rejects(call(db), /COINOPS_COORDINATOR_MUTATION_SCOPE_INVALID/);
      await assertRolledBack(db);
      assert.equal((await admin(db, `select count(*)::int n from coinops.robot_v1_live_slots where run_id='${oldId}'`))[0].n, 25);
    });
    await db.exec('reset role'); await db.exec(load(correction));
    await t.test('new wrapper retains exact scope, principal, generation, handle and lease gates', async () => {
      for (const options of [{ scope: { generation: 999 } }, { scope: { shard_id: 'executor-02' } },
        { headers: { 'x-coinops-coordinator-handle': 'b'.repeat(64) } },
        { claims: { app_metadata: { coinops_machine: { kind: 'COORDINATOR', tenant_id: id(99),
          shard_id: 'executor-01', environment: 'REAL', protocol: 1 } } } }]) {
        await login(db, options);
        await assert.rejects(call(db), /COINOPS_COORDINATOR_(WRITE_AUTHORITY_LOST|PRINCIPAL_DENIED)/);
        await assertRolledBack(db);
      }
      await login(db); await assert.rejects(call(db, { 0: id(21) }), /COINOPS_COORDINATOR_RPC_SCOPE_DENIED/);
      await assertRolledBack(db);
      await login(db); await assert.rejects(call(db, { 11: id(99) }), /COINOPS_COORDINATOR_RPC_SCOPE_DENIED/);
      await assertRolledBack(db);
      const [authority] = await admin(db, `select expires_at from coinops.live_coordinator_authorities where trading_engine_id='${scopeId}'`);
      await admin(db, `update coinops.live_coordinator_authorities set expires_at=clock_timestamp()-interval '1 second' where trading_engine_id='${scopeId}'`);
      await login(db); await assert.rejects(call(db), /COINOPS_COORDINATOR_WRITE_AUTHORITY_LOST/);
      await assertRolledBack(db);
      await admin(db, `update coinops.live_coordinator_authorities set expires_at=$1 where trading_engine_id='${scopeId}'`, [authority.expires_at]);
    });
    await t.test('error before INSERT restores legacy JWT role and preserves predecessor', async () => {
      await login(db); await assert.rejects(call(db, { 2: -1 }), /COINOPS_LIVE_RESET_GATE_FAILED/);
      await assertRolledBack(db);
    });
    await t.test('error after successor INSERT rolls back body and legacy JWT role without a handler', async () => {
      await db.exec(`reset role;
        create function private.fixture_fail_restart_slot() returns trigger language plpgsql as $$
        begin if new.run_id<>'${oldId}' and current_setting('fixture.fail_restart_slot',true)='yes'
          then raise exception 'FIXTURE_FAILURE_AFTER_SUCCESSOR_INSERT'; end if; return new; end;$$;
        create trigger zz_fixture_fail_restart_slot before insert on coinops.robot_v1_live_slots
          for each row execute function private.fixture_fail_restart_slot();
        select set_config('fixture.fail_restart_slot','yes',false);`);
      await login(db); await assert.rejects(call(db), /FIXTURE_FAILURE_AFTER_SUCCESSOR_INSERT/);
      await assertRolledBack(db);
      await db.query("select set_config('fixture.fail_restart_slot','no',false)");
    });
    let successor;
    await t.test('fixed actual RPC creates one successor and 25 same-engine slots; uncertain response replay is idempotent', async () => {
      await login(db);
      for (const [action, slot, operation, notional, priority, reason, expected] of [
        ['COMPLETE_CYCLE', id(13), 'fixture-operation', null, 80, 'LAST_OPEN_POSITION_CLOSED', 'COMPLETED'],
        ['REANCHOR', null, null, 375, 70, 'REBUILD_AFTER_OWNED_PENDING_BUY_CANCELLATION', 'READY_FOR_INITIAL_MARKET'],
      ]) await db.query(`insert into coinops.robot_v1_strategy_decisions(product_id,tenant_id,user_id,operator_id,
        exchange_account_id,trading_engine_id,environment,asset,decision_id,strategy_version,cycle_id,
        slot_id,operation_id,operation_sequence,action_type,target_price,target_notional,priority,reason,
        expected_next_state)
        values($1,$2,$3,$4,$5,$6,'REAL','SOL',$7,'fixture-v1',$8,$9,$10,1,$11,null,$12,$13,$14,$15)`,
      [id(2), id(1), id(4), id(3), id(5), scopeId, 'fixture-' + action, oldId, slot, operation, action, notional, priority, reason, JSON.stringify(expected)]);
      await db.query(`update coinops.robot_v1_strategy_decisions set result='DISPATCHED',dispatched_at=clock_timestamp()
        where trading_engine_id=$1 and cycle_id=$2 and decision_id in('fixture-COMPLETE_CYCLE','fixture-REANCHOR')`, [scopeId, oldId]);
      await db.exec('begin');
      const first = (await call(db)).rows[0]; successor = first.id;
      assert.ok(successor && successor !== oldId); assert.equal(first.previous_run_id, oldId);
      // Observe before COMMIT: transaction-end GUC reset cannot mask a missing
      // explicit success-path restoration in the actual wrapper.
      assert.equal(await currentLegacyRole(db), 'coinops_coordinator_writer');
      await db.exec('commit');
      assert.equal((await call(db)).rows[0].id, successor);
      await assert.rejects(call(db, { 1: 'RESET:conflicting-fixture-cycle-key' }), /COINOPS_LIVE_RESET_IDEMPOTENCY_CONFLICT/);
      const rows = await admin(db, `select count(*)::int n from coinops.robot_v1_live_runs where previous_run_id='${oldId}'`);
      assert.equal(rows[0].n, 1);
      const slots = await admin(db, `select slot_number,trading_engine_id,tenant_id,run_id,position_quantity
        from coinops.robot_v1_live_slots where run_id=$1 order by slot_number`, [successor]);
      assert.deepEqual(slots.map(s => s.slot_number), Array.from({ length: 25 }, (_, i) => i + 1));
      assert.ok(slots.every(s => s.trading_engine_id === scopeId && s.tenant_id === id(1) && Number(s.position_quantity) === 0));
      assert.equal((await admin(db, 'select count(*)::int n from coinops.robot_v1_live_events where run_id=$1', [successor]))[0].n, 1);
      assert.equal((await admin(db, `select count(*)::int n from coinops.robot_v1_live_orders where run_id='${id(21)}'`))[0].n, 1);
    });
    await t.test('old generation cannot insert any order on successor or another shard; RLS remains active', async () => {
      await login(db);
      const sibling = await db.query(`update coinops.robot_v1_live_preparations set kill_switch=true
        where trading_engine_id='${id(22)}' returning id`);
      assert.equal(sibling.rows.length, 0);
      const [slot] = (await db.query('select id from coinops.robot_v1_live_slots where run_id=$1 order by slot_number limit 1', [successor])).rows;
      await assert.rejects(db.query(`insert into coinops.robot_v1_live_orders(run_id,slot_id,product_id,
        tenant_id,user_id,trading_engine_id,operator_id,exchange_account_id,quote_asset,slot_number,
        side,purpose,status,operation_sequence) values($1,$2,$3,$4,$5,$6,$7,$8,'BRL',1,'BUY','INITIAL','PREPARED',1)`,
      [successor, slot.id, id(2), id(1), id(4), scopeId, id(3), id(5)]), /permission denied for table robot_v1_live_orders/);
      // The real owner-executed canonical wrapper must also reject the old
      // run authority, even though its body has privileges to write orders.
      await assert.rejects(db.query(`select coinops.coordinator_prepare_robot_v1_live_order(
        $1,$2,'BUY','INITIAL',1,'fixture-successor-buy',null,15,null,'fixture-decision',$3)`,
      [successor, slot.id, lease]), /COINOPS_COORDINATOR_RPC_SCOPE_DENIED/);
      assert.equal((await db.query('select count(*)::int n from coinops.robot_v1_live_orders where run_id=$1', [successor])).rows[0].n, 0);
      assert.equal((await admin(db, `select run_id,generation from coinops.live_coordinator_authorities where trading_engine_id='${scopeId}'`))[0].run_id, oldId);
    });
    await t.test('same predecessor authority completes logical markers after RPC commit and releases before new generation', async () => {
      await login(db);
      const oldHeaders = (await db.query("select current_setting('request.headers') as headers")).rows[0].headers;
      const oldScope = JSON.parse(JSON.parse(oldHeaders)['x-coinops-coordinator-authority']);
      const before = (await db.query(`select decision_id,dispatched_at,created_at from coinops.robot_v1_strategy_decisions
        where trading_engine_id=$1 and cycle_id=$2 order by decision_id`, [scopeId, oldId])).rows;
      const completed = await db.query(`update coinops.robot_v1_strategy_decisions set result='COMPLETED',
        completed_at=clock_timestamp(),error=null,observed_next_state=$1 where product_id=$2 and tenant_id=$3
        and user_id=$4 and operator_id=$5 and exchange_account_id=$6 and trading_engine_id=$7
        and cycle_id=$8 and environment='REAL' and decision_id in('fixture-COMPLETE_CYCLE','fixture-REANCHOR')
        and result<>'COMPLETED' returning decision_id,dispatched_at,created_at`,
      [JSON.stringify({ next_cycle_id: successor, state: 'COMPLETED' }), id(2), id(1), id(4), id(3), id(5), scopeId, oldId]);
      assert.equal(completed.rows.length, 2);
      assert.deepEqual(completed.rows.sort((a, b) => a.decision_id.localeCompare(b.decision_id)), before);
      assert.equal((await db.query("select current_setting('request.headers') as headers")).rows[0].headers, oldHeaders);
      const released = (await db.query("select coinops.live_coordinator_authority('RELEASE',$1,null,false,$2) result",
        [JSON.stringify(oldScope), handle])).rows[0].result;
      assert.equal(released.state, 'IDLE'); assert.equal(released.owner_id, null);
      await assert.rejects(call(db), /COINOPS_COORDINATOR_WRITE_AUTHORITY_LOST/);
      const acquired = (await db.query("select coinops.live_coordinator_authority('ACQUIRE',$1) result",
        [JSON.stringify({ tenant_id: id(1), trading_engine_id: scopeId, run_id: successor,
          shard_id: 'executor-01', owner_id: id(71), source: 'NODE_COORDINATOR', control: false })])).rows[0].result;
      assert.equal(acquired.state, 'PREPARING'); assert.equal(acquired.generation, Number(oldScope.generation) + 1);
      const { handle: freshHandle, ...freshScope } = acquired;
      const nativeClaims = { iss: 'https://otdfpmsegjxpqrzisfmi.supabase.co/auth/v1', aud: 'authenticated',
        sub: id(44), session_id: id(45), role: 'coinops_executor_fence', exp: Math.floor(Date.now() / 1000) + 3600,
        app_metadata: { coinops_machine: { kind: 'EXECUTOR_FENCE', tenant_id: id(1), shard_id: 'executor-01', environment: 'REAL', protocol: 1 } } };
      await db.exec('reset role');
      await db.query("select set_config('request.jwt.claims',$1,false)", [JSON.stringify(nativeClaims)]);
      await db.exec('set role coinops_executor_fence');
      const activated = (await db.query("select coinops.live_coordinator_authority('NATIVE_ACK',$1,null,false,$2) result",
        [JSON.stringify(freshScope), freshHandle])).rows[0].result;
      assert.equal(activated.state, 'ACTIVE'); assert.equal(activated.run_id, successor);
      await login(db, { headers: JSON.parse(oldHeaders) });
      await assert.rejects(db.query(`select coinops.coordinator_prepare_robot_v1_live_order(
        $1,$2,'BUY','INITIAL',1,'fixture-stale-generation',null,15,null,'fixture-decision',$3)`,
      [oldId, id(13), lease]), /COINOPS_COORDINATOR_WRITE_AUTHORITY_LOST/);
      assert.equal((await db.query('select count(*)::int n from coinops.robot_v1_live_orders where run_id=$1', [successor])).rows[0].n, 0);
      assert.equal((await admin(db, `select count(*)::int n from coinops.robot_v1_live_orders where run_id='${id(21)}' and status='NEW'`))[0].n, 1);
    });
  } finally { await db.close(); }
});
