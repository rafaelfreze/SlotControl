import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import test from 'node:test';

const require = createRequire(new URL('./account-pause-sql/package.json', import.meta.url));
const { PGlite } = require('@electric-sql/pglite');
const migration = readFileSync(new URL('../../supabase/migrations/20261205141500_coinops_live_ledger_snapshot.sql', import.meta.url), 'utf8');
const uuid = n => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const [run, otherRun, tenant, otherTenant, engine, otherEngine, user, product] = Array.from({ length: 8 }, (_, i) => uuid(i + 1));
const snapshot = 'select coinops.read_live_ledger_snapshot($1,$2,$3) as ledger';

test('snapshot preserves REST selection, peeking at no more than 500 orders, with service-only scope', async () => {
  const db = new PGlite();
  try {
    const query = async (text, params = []) => (await db.query(text, params)).rows;
    const read = async (id = run, tenantId = tenant, engineId = engine) =>
      (await query(snapshot, [id, tenantId, engineId]))[0].ledger;
    await db.exec(`create schema coinops;
    create role anon; create role authenticated; create role service_role bypassrls;
    grant usage on schema coinops to anon, authenticated, service_role;
    create table coinops.robot_v1_live_runs(id uuid primary key, tenant_id uuid, trading_engine_id uuid, product_id uuid, user_id uuid);
    create table coinops.robot_v1_live_slots(run_id uuid, tenant_id uuid, trading_engine_id uuid, slot_number int);
    create table coinops.robot_v1_live_slot_accounts(product_id uuid, tenant_id uuid, user_id uuid, trading_engine_id uuid, slot_number int);
    create table coinops.robot_v1_live_orders(id int primary key, run_id uuid, tenant_id uuid, trading_engine_id uuid, created_at timestamptz, status text);
    insert into coinops.robot_v1_live_runs values ('${run}','${tenant}','${engine}','${product}','${user}'),
      ('${otherRun}','${tenant}','${otherEngine}','${product}','${user}');
    insert into coinops.robot_v1_live_slots select '${run}','${tenant}','${engine}',i from generate_series(25,1,-1) i;
    insert into coinops.robot_v1_live_slots values ('${run}','${otherTenant}','${engine}',1), ('${otherRun}','${tenant}','${otherEngine}',1);
    insert into coinops.robot_v1_live_slot_accounts select '${product}','${tenant}','${user}','${engine}',i from generate_series(25,1,-1) i;
    insert into coinops.robot_v1_live_slot_accounts values ('${product}','${tenant}','${user}','${otherEngine}',1);
    insert into coinops.robot_v1_live_orders select i,'${run}','${tenant}','${engine}',make_timestamptz(2026,12,5,0,0,i%10,'UTC'),'NEW' from generate_series(1201,1,-1) i;
    insert into coinops.robot_v1_live_orders values (1300,'${otherRun}','${tenant}','${otherEngine}',now(),'NEW');
    alter table coinops.robot_v1_live_orders enable row level security;
    grant select on all tables in schema coinops to service_role,authenticated;`);
    await db.exec(migration);
    await db.exec('set role service_role');
    const ledger = await read();
    const ids = ledger.orders.map(o => o.id);
    assert.equal(ids.length, 500);
    const oldOrders = await query('select id from coinops.robot_v1_live_orders where run_id=$1 and tenant_id=$2 and trading_engine_id=$3 order by created_at,id limit 500', [run, tenant, engine]);
    assert.deepEqual(ids, oldOrders.map(o => o.id));
    const numbers = Array.from({ length: 25 }, (_, index) => index + 1);
    assert.deepEqual(ledger.slots.map(s => s.slot_number), numbers);
    assert.deepEqual(ledger.accounts.map(a => a.slot_number), numbers);
    assert.equal(await read(run, otherTenant, engine), null);
    assert.equal(await read(run, tenant, otherEngine), null);
    assert.deepEqual((await read(otherRun, tenant, otherEngine)).orders.map(o => o.id), [1300]);
    await db.exec('reset role');
    await query("update coinops.robot_v1_live_orders set status='FILLED' where id=$1", [ids[0]]);
    assert.equal((await read()).orders[0].status, 'FILLED');
    for (const role of ['authenticated', 'anon']) {
      await db.exec(`set role ${role}`);
      await assert.rejects(read(), error => error.code === '42501');
      await db.exec('reset role');
    }
    assert.equal((await query("select count(*)::int as total from coinops.robot_v1_live_orders"))[0].total, 1202);
  } finally {
    await db.close();
  }
});
