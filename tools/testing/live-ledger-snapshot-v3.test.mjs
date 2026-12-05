import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { performance } from 'node:perf_hooks';
import test from 'node:test';
import { gzipSync } from 'node:zlib';
import { decodeCompactLedgerOrdersV3 } from '../../apps/web/lib/execution/compact-ledger-v3.ts';

const require = createRequire(new URL('./account-pause-sql/package.json', import.meta.url));
const { PGlite } = require('@electric-sql/pglite');
const uuid = n => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const tenant = uuid(1), otherTenant = uuid(2), user = uuid(3), product = uuid(4);
const fixtures = [
  { slots: 25, orders: 139, run: uuid(25), engine: uuid(125) },
  { slots: 50, orders: 575, run: uuid(50), engine: uuid(150) },
  { slots: 100, orders: 1201, run: uuid(100), engine: uuid(200) },
];
const migrationNames = [
  '20261205141500_coinops_live_ledger_snapshot.sql',
  '20261205162500_coinops_compact_ledger_snapshot.sql',
  '20261205163200_coinops_compact_ledger_ranked_dictionary.sql',
  '20261205165553_coinops_compact_ledger_structural_dictionary.sql',
];
const rpcNames = ['read_live_ledger_snapshot', 'read_live_ledger_snapshot_compact', 'read_live_ledger_snapshot_compact_v3'];

test('V3 exactly reconstructs the full ledger and page boundaries for 25, 50 and 100 physical slots', async t => {
  const db = new PGlite();
  try {
    await db.exec(`create schema coinops;
      create role anon; create role authenticated; create role service_role bypassrls;
      grant usage on schema coinops to anon, authenticated, service_role;
      create table coinops.robot_v1_live_runs(id uuid primary key, tenant_id uuid, trading_engine_id uuid, product_id uuid, user_id uuid);
      create table coinops.robot_v1_live_slots(run_id uuid, tenant_id uuid, trading_engine_id uuid, slot_number int);
      create table coinops.robot_v1_live_slot_accounts(product_id uuid, tenant_id uuid, user_id uuid, trading_engine_id uuid, slot_number int);
      create table coinops.robot_v1_live_orders(id int primary key, run_id uuid, tenant_id uuid, trading_engine_id uuid,
        created_at timestamptz, status text, config_snapshot jsonb);
      create index on coinops.robot_v1_live_orders(run_id,tenant_id,trading_engine_id,created_at,id);
      alter table coinops.robot_v1_live_orders enable row level security;
      grant select on all tables in schema coinops to service_role,authenticated;`);
    for (const { slots, orders, run, engine } of fixtures) await db.exec(`
      insert into coinops.robot_v1_live_runs values ('${run}','${tenant}','${engine}','${product}','${user}');
      insert into coinops.robot_v1_live_slots select '${run}','${tenant}','${engine}',i from generate_series(${slots},1,-1) i;
      insert into coinops.robot_v1_live_slots values ('${run}','${otherTenant}','${engine}',1);
      insert into coinops.robot_v1_live_slot_accounts
        select '${product}','${tenant}','${user}','${engine}',i from generate_series(${slots},1,-1) i;
      insert into coinops.robot_v1_live_slot_accounts values ('${product}','${otherTenant}','${user}','${engine}',1);
      with configs as materialized (
        select rev,jsonb_build_object(
          'config_version',4,
          'recent_revision',rev,
          'entry_price_sources',(select jsonb_object_agg(lpad(i::text,36,'s'),jsonb_build_object(
            'engine_id','${engine}','slot_id',lpad(i::text,36,'s'),'run_id','${run}',
            'price',case when i=rev%${slots}+1 then 293.123456781::numeric else 293.123456789::numeric end,
            'plan_id',repeat('a',64),'source_origin','GRID')) from generate_series(1,${slots}) i),
          'entry_priority_checkpoint',jsonb_build_object('plan_id',repeat('b',58)||rev::text,
            'assignments',(select jsonb_agg(jsonb_build_object('id',lpad(i::text,36,'a'), 'rank',i,
              'price',case when i=rev%${slots}+1 then 293.123456781::numeric else 293.123456789::numeric end,
              'sourceId',lpad(i::text,36,'f'),'sourceOrigin','GRID','future_field',null) order by i desc)
              from generate_series(1,${slots}) i)),
          'unknown_field',jsonb_build_array('história ☀',false,null,'9007199254740993.123456789')) as doc
        from generate_series(0,(${orders}-1)/7) rev
      )
      insert into coinops.robot_v1_live_orders
        select ${slots}*10000+i,'${run}','${tenant}','${engine}',timestamptz '2026-12-05T12:07:00Z'+((i-1)/3)*interval '1 second','NEW',
          case i when 1 then null when 2 then 'null'::jsonb
            when 3 then jsonb_build_object('entry_price_sources',null,'entry_priority_checkpoint',jsonb_build_object('assignments',null))
            when 4 then jsonb_build_object('entry_price_sources','{}'::jsonb,'entry_priority_checkpoint',jsonb_build_object('assignments','[]'::jsonb))
            when 5 then jsonb_build_object('entry_price_sources',(select jsonb_object_agg(k,k) from generate_series(1,101) k),
              'entry_priority_checkpoint',jsonb_build_object('assignments',(select jsonb_agg(k) from generate_series(1,101) k)))
            else doc end
        from generate_series(${orders},1,-1) i join configs c on c.rev=(i-1)/7;
      insert into coinops.robot_v1_live_orders values (${slots}*10000,'${run}','${otherTenant}','${engine}',now(),'NEW',null);`);
    for (const name of migrationNames) await db.exec(readFileSync(new URL(`../../supabase/migrations/${name}`, import.meta.url), 'utf8'));
    const query = async (sql, params = []) => (await db.query(sql, params)).rows;
    const read = async (name, run, engine, tenantId = tenant) =>
      (await query(`select coinops.${name}($1,$2,$3) as ledger`, [run, tenantId, engine]))[0].ledger;
    await db.exec('set role service_role');

    for (const { slots, orders, run, engine } of fixtures) {
      const legacy = await read(rpcNames[0], run, engine);
      const v2 = await read(rpcNames[1], run, engine);
      const v3 = await read(rpcNames[2], run, engine);
      assert.deepEqual({ slots: v3.slots, accounts: v3.accounts, orders: decodeCompactLedgerOrdersV3(v3) }, legacy);
      assert.equal(v3.slots.length, slots);
      assert.equal(v3.accounts.length, slots);
      assert.equal(v3.orders.length, Math.min(orders, 500));
      assert.ok(v3.price_sources.length > 0 && v3.priority_assignments.length > 0);
      assert.equal(await read(rpcNames[2], run, engine, otherTenant), null);
      assert.equal(await read(rpcNames[2], run, uuid(999)), null);
      assert.equal(await read(rpcNames[2], uuid(999), engine), null);
      const overflow = await query(`select id from coinops.robot_v1_live_orders
        where run_id=$1 and tenant_id=$2 and trading_engine_id=$3 order by created_at,id offset 500`, [run, tenant, engine]);
      assert.deepEqual([...v3.orders, ...overflow].map(row => row.id),
        Array.from({ length: orders }, (_, index) => slots * 10000 + index + 1));

      // Read inside PostgreSQL as well, before JS conversion, to verify exact
      // numeric values, unknown JSON fields, object keys and ordinality.
      const [equivalence] = await query(`
        with packet as materialized (select coinops.read_live_ledger_snapshot_compact_v3($1,$2,$3) p),
        copies as (
          select p,o.value,o.ordinality,p->'order_configs'->((o.value->>'config_snapshot_ref')::int) parts
          from packet cross join lateral jsonb_array_elements(p->'orders') with ordinality o
        ), sources as (
          select *,case when jsonb_typeof(parts->1)='array' then jsonb_set(parts->0,'{entry_price_sources}',
            coalesce((select jsonb_object_agg(p->'price_sources'->(ref.value::text::int)->>0,
              p->'price_sources'->(ref.value::text::int)->1) from jsonb_array_elements(parts->1) ref),'{}'::jsonb))
            else parts->0 end body from copies
        ), reconstructed as (
          select jsonb_agg((value-'config_snapshot_ref')||jsonb_build_object('config_snapshot',
            case when jsonb_typeof(parts->2)='array' then jsonb_set(body,'{entry_priority_checkpoint,assignments}',
              coalesce((select jsonb_agg(p->'priority_assignments'->(ref.value::text::int) order by ref.ordinality)
                from jsonb_array_elements(parts->2) with ordinality ref),'[]'::jsonb))
            else body end) order by ordinality) as orders
          from sources
        )
        select (select orders from reconstructed)=coinops.read_live_ledger_snapshot($1,$2,$3)->'orders' as exact
      `, [run, tenant, engine]);
      assert.equal(equivalence.exact, true);

      const encoded = [v2, v3].map(value => Buffer.from(JSON.stringify(value)));
      assert.ok(encoded[1].length < encoded[0].length * 0.70, 'fixture contains meaningful structural reuse');
      const times = { v2: [], v3: [] };
      for (const [label, name] of [['v2', rpcNames[1]], ['v3', rpcNames[2]], ['v3', rpcNames[2]], ['v2', rpcNames[1]]]) {
        const start = performance.now();
        await query(`select octet_length(coinops.${name}($1,$2,$3)::text) as bytes`, [run, tenant, engine]);
        times[label].push(Math.round(performance.now() - start));
      }
      t.diagnostic(JSON.stringify({ slots, firstPage: v3.orders.length, v2Bytes: encoded[0].length, v3Bytes: encoded[1].length,
        gzipBytes: encoded.map(value => gzipSync(value).length), localSqlMs: times }));
    }

    const { run, engine } = fixtures[0];
    await db.exec('reset role');
    await query('update coinops.robot_v1_live_orders set status=$1 where id=$2', ['FILLED', 250001]);
    assert.equal((await read(rpcNames[2], run, engine)).orders[0].status, 'FILLED');
    for (const role of ['authenticated', 'anon']) {
      await db.exec(`set role ${role}`);
      await assert.rejects(read(rpcNames[2], run, engine), error => error.code === '42501');
      await db.exec('reset role');
    }
  } finally {
    await db.close();
  }
});
