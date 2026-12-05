import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { performance } from 'node:perf_hooks';
import test from 'node:test';
import { decodeCompactLedgerOrdersV3 } from '../../apps/web/lib/execution/compact-ledger-v3.ts';

const require = createRequire(new URL('./account-pause-sql/package.json', import.meta.url));
const { PGlite } = require('@electric-sql/pglite');
const uuid = n => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const tenant = uuid(1), foreignTenant = uuid(2), user = uuid(3), product = uuid(4);
const fixtures = [25, 50, 100].map((slots, i) => ({
  slots, count: [139, 575, 1201][i], run: uuid(slots), engine: uuid(100 + slots),
}));
const migration = name => readFileSync(new URL(`../../supabase/migrations/${name}`, import.meta.url), 'utf8');
const dictionaryKeys = ['order_configs', 'price_sources', 'priority_assignments'];
const readV4 = 'select coinops.read_live_ledger_snapshot_compact_v4($1,$2,$3,$4) as ledger';

test('V4 validates the dictionary in the current snapshot and always returns fresh scoped ledger rows', async t => {
  const db = new PGlite();
  const query = async (sql, params = []) => (await db.query(sql, params)).rows;
  const read = async ({ run, engine }, known = null, tenantId = tenant) => (await query(readV4, [run, tenantId, engine, known]))[0].ledger;
  const readV1 = async ({ run, engine }) =>
    (await query('select coinops.read_live_ledger_snapshot($1,$2,$3) ledger', [run, tenant, engine]))[0].ledger;
  const expand = (packet, dictionary = packet) => ({
    slots: packet.slots, accounts: packet.accounts, orders: decodeCompactLedgerOrdersV3({
      transport_version: 3, orders: packet.orders, order_configs: dictionary.order_configs,
      price_sources: dictionary.price_sources, priority_assignments: dictionary.priority_assignments,
    }),
  });
  try {
    await db.exec(`create schema coinops;
      create role anon; create role authenticated; create role service_role bypassrls;
      grant usage on schema coinops to anon, authenticated, service_role;
      create table coinops.robot_v1_live_runs(id uuid primary key, tenant_id uuid, trading_engine_id uuid, product_id uuid, user_id uuid);
      create table coinops.robot_v1_live_slots(run_id uuid,tenant_id uuid,trading_engine_id uuid,slot_number int, position_quantity numeric default 0);
      create table coinops.robot_v1_live_slot_accounts(product_id uuid,tenant_id uuid,user_id uuid,trading_engine_id uuid,slot_number int, balance_brl numeric default 9);
      create table coinops.robot_v1_live_orders(id int primary key,run_id uuid,tenant_id uuid,trading_engine_id uuid,
        created_at timestamptz,status text,config_snapshot jsonb, other_history jsonb);
      create index on coinops.robot_v1_live_orders(run_id,tenant_id,trading_engine_id,created_at,id);
      alter table coinops.robot_v1_live_orders enable row level security;
      grant select on all tables in schema coinops to service_role,authenticated;`);
    for (const { slots, count, run, engine } of fixtures) await db.exec(`
      insert into coinops.robot_v1_live_runs values ('${run}','${tenant}','${engine}','${product}','${user}');
      insert into coinops.robot_v1_live_slots(run_id,tenant_id,trading_engine_id,slot_number)
        select '${run}','${tenant}','${engine}',i from generate_series(${slots},1,-1) i;
      insert into coinops.robot_v1_live_slot_accounts(product_id,tenant_id,user_id,trading_engine_id,slot_number)
        select '${product}','${tenant}','${user}','${engine}',i from generate_series(${slots},1,-1) i;
      insert into coinops.robot_v1_live_slots values ('${run}','${foreignTenant}','${engine}',200,80);
      insert into coinops.robot_v1_live_slot_accounts values ('${product}','${foreignTenant}','${user}','${engine}',200,80);
      with configs as materialized (
        select rev,jsonb_build_object('revision',rev,
          'entry_price_sources',(select jsonb_object_agg(i::text,jsonb_build_object(
            'proof',repeat('fontes históricas ☀',5),'price',293.123456789::numeric))
            from generate_series(1,${slots}) i),
          'entry_priority_checkpoint',jsonb_build_object('assignments',(select jsonb_agg(
            jsonb_build_object('price',293.123456789::numeric,'rank',i,'unknown',null) order by i desc)
            from generate_series(1,${slots}) i)),
          'unknown_field',jsonb_build_array(false,null,'9007199254740993.123456789')) as value
        from generate_series(0,(${count}-1)/13) rev
      )
      insert into coinops.robot_v1_live_orders select ${slots}*10000+i,'${run}','${tenant}','${engine}',
        timestamptz '2026-12-05T12:07:00Z'+((i-1)/3)*interval '1 second','NEW',
        case i when 1 then null when 2 then 'null'::jsonb
          when 3 then '{"precision":1.00,"entry_priority_checkpoint":{"assignments":[false,null]}}'::jsonb
          when 4 then '{"precision":1.000,"entry_priority_checkpoint":{"assignments":[false,null]}}'::jsonb
          else value end,jsonb_build_object('value',i)
      from generate_series(${count},1,-1) i join configs c on c.rev=(i-1)/13;
      insert into coinops.robot_v1_live_orders values
        (${slots}*10000,'${run}','${foreignTenant}','${engine}',now(),'NEW',null,null);`);
    await db.exec(migration('20261205141500_coinops_live_ledger_snapshot.sql'));
    await db.exec(migration('20261205173548_coinops_compact_ledger_fresh_dictionary_validation.sql'));

    for (const scope of fixtures) {
      const { slots, count, run, engine } = scope;
      const firstOrderId = slots * 10000 + 1;
      await db.exec('begin read only; set local role service_role');
      const began = performance.now();
      const full = (await query('select coinops.read_live_ledger_snapshot_compact_v4($1,$2,$3) as ledger', [run, tenant, engine]))[0].ledger;
      const coldMs = Math.round(performance.now() - began);
      assert.equal(full.transport_version, 4);
      assert.deepEqual(full.dictionary_scope, { run_id: run, tenant_id: tenant, trading_engine_id: engine });
      assert.match(full.dictionary_sha256, /^[a-f0-9]{64}$/);
      assert.equal(full.dictionary_unchanged, false);
      assert.ok(dictionaryKeys.every(key => Array.isArray(full[key])));
      assert.equal(full.slots.length, slots);
      assert.equal(full.accounts.length, slots);
      assert.deepEqual(expand(full), await readV1(scope));
      assert.equal(full.orders.length, Math.min(count, 500));
      assert.notEqual(full.orders[0].config_snapshot_ref, full.orders[1].config_snapshot_ref, 'SQL NULL and JSON null have distinct dictionary refs');
      assert.notEqual(full.orders[2].config_snapshot_ref, full.orders[3].config_snapshot_ref, 'numerical scales never share a ref');
      assert.deepEqual(expand(full).orders.slice(0, 2).map(row => row.config_snapshot), [null, null]);
      assert.equal(await read(scope, full.dictionary_sha256, foreignTenant), null);
      assert.equal(await read({ ...scope, engine: uuid(999) }, full.dictionary_sha256), null);
      assert.equal(await read({ ...scope, run: uuid(999) }, full.dictionary_sha256), null);
      const afterPage = await query(`select id from coinops.robot_v1_live_orders
        where run_id=$1 and tenant_id=$2 and trading_engine_id=$3 order by created_at,id offset 500`, [run, tenant, engine]);
      assert.deepEqual([...full.orders, ...afterPage].map(row => row.id),
        Array.from({ length: count }, (_, index) => firstOrderId + index));
      await db.exec('rollback');

      await query("update coinops.robot_v1_live_orders set status='FILLED',other_history=$1 where id=$2",
        [JSON.stringify({ actual: true }), firstOrderId]);
      await query("update coinops.robot_v1_live_slots set position_quantity=0.25 where run_id=$1 and tenant_id=$2 and slot_number=1", [run, tenant]);
      await query("update coinops.robot_v1_live_slot_accounts set balance_brl=12.75 where trading_engine_id=$1 and tenant_id=$2 and slot_number=1", [engine, tenant]);

      await db.exec('begin read only; set local role service_role');
      const again = performance.now();
      const same = await read(scope, full.dictionary_sha256);
      const warmMs = Math.round(performance.now() - again);
      assert.equal(same.dictionary_unchanged, true);
      assert.equal(same.dictionary_sha256, full.dictionary_sha256);
      assert.ok(dictionaryKeys.every(key => !Object.hasOwn(same, key)));
      assert.equal(same.orders[0].status, 'FILLED');
      assert.deepEqual(same.orders[0].other_history, { actual: true });
      assert.equal(same.slots[0].position_quantity, 0.25);
      assert.equal(same.accounts[0].balance_brl, 12.75);
      assert.deepEqual(expand(same, full), await readV1(scope));
      assert.equal((await read(scope, 'invalid digest')).dictionary_unchanged, false);
      const bytes = value => Buffer.byteLength(JSON.stringify(value));
      assert.ok(bytes(same) < bytes(full));
      t.diagnostic(JSON.stringify({ slots, orders: same.orders.length, fullBytes: bytes(full), matchedBytes: bytes(same), localMs: { cold: coldMs, matched: warmMs } }));
      await db.exec('rollback');

      await query("update coinops.robot_v1_live_orders set config_snapshot=jsonb_set(config_snapshot,'{precision}','1.00000'::jsonb) where id=$1", [firstOrderId + 2]);
      const changed = await read(scope, full.dictionary_sha256);
      assert.equal(changed.dictionary_unchanged, false);
      assert.notEqual(changed.dictionary_sha256, full.dictionary_sha256);
      assert.ok(dictionaryKeys.every(key => Object.hasOwn(changed, key)));
      const [exactPrecision] = await query(`with result as (select coinops.read_live_ledger_snapshot_compact_v4($1,$2,$3) data)
        select data->'order_configs'->((data->'orders'->2->>'config_snapshot_ref')::int)->0->>'precision' as scale from result`,
      [run, tenant, engine]);
      assert.equal(exactPrecision.scale, '1.00000');
      assert.deepEqual(expand(changed), await readV1(scope));
      assert.equal((await read(scope, changed.dictionary_sha256)).dictionary_unchanged, true);
    }

    const empty = { run: uuid(908), engine: uuid(909) };
    const other = { run: uuid(910), engine: uuid(911) };
    await query('insert into coinops.robot_v1_live_runs values ($1,$2,$3,$4,$5),($6,$2,$7,$4,$5)',
      [empty.run, tenant, empty.engine, product, user, other.run, other.engine]);
    const emptyFull = await read(empty);
    assert.deepEqual(expand(emptyFull), { slots: [], accounts: [], orders: [] });
    assert.equal((await read(empty, emptyFull.dictionary_sha256)).dictionary_unchanged, true);
    const otherFull = await read(other, emptyFull.dictionary_sha256);
    assert.equal(otherFull.dictionary_unchanged, false, 'identical dictionary in foreign scope still needs a full body');
    assert.notEqual(otherFull.dictionary_sha256, emptyFull.dictionary_sha256);
    for (const role of ['authenticated', 'anon']) {
      await db.exec(`set role ${role}`);
      await assert.rejects(read(empty), error => error.code === '42501');
      await db.exec('reset role');
    }
  } finally {
    await db.close();
  }
});
