import assert from "node:assert/strict";
import test from "node:test";
import { createFixture } from "./fixtures/financial-io.mjs";

const setup = () => {
  const fixture = createFixture({ count: 18, ioMs: 0, strategyVersion: "OFFLINE_V4", priorityPolicy: "OFFLINE_POLICY",
    clientId: (run, asset, slot, operation, side, revision, scope) => `${scope.trading_engine_id}:${slot}:${side}` });
  const run = fixture.tables.robot_v1_live_runs[0], client = fixture.createClient();
  const read = (known = null, patch = {}) => client.rpc("read_live_ledger_snapshot_compact_v4", {
    p_run_id: run.id, p_tenant_id: run.tenant_id, p_engine_id: run.trading_engine_id,
    p_known_dictionary_sha256: known, ...patch }, { get: true });
  return { fixture, run, client, read };
};
const dictionaryKeys = ["order_configs", "price_sources", "priority_assignments"];

test("V4 first read returns an authoritative scoped full dictionary and fresh financial rows", async () => {
  const { fixture, run, read } = setup(), { data } = await read();
  assert.equal(data.transport_version, 4); assert.equal(data.dictionary_unchanged, false);
  assert.match(data.dictionary_sha256, /^[a-f0-9]{64}$/);
  assert.deepEqual(data.dictionary_scope, { run_id: run.id, tenant_id: run.tenant_id, trading_engine_id: run.trading_engine_id });
  assert.equal(data.slots.length, 25); assert.equal(data.accounts.length, 25); assert.equal(data.orders.length, 50);
  for (const key of dictionaryKeys) assert.ok(Array.isArray(data[key]));
  assert.notEqual(data.slots, fixture.ledgers.get(run.id).slots); assert.equal(fixture.stats.full_dictionary_reads, 1);
});

test("same dictionary proof omits all three keys while updated slot/order/account facts stay fresh", async () => {
  const { fixture, run, read } = setup(), first = (await read()).data, ledger = fixture.ledgers.get(run.id);
  ledger.slots[0].position_quantity = .75; ledger.accounts[0].balance_brl = 102;
  ledger.orders[1].status = "PARTIALLY_FILLED"; ledger.orders[1].executed_quantity = .25; ledger.orders[1].cumulative_quote = 26.375;
  const { data } = await read(first.dictionary_sha256);
  assert.equal(data.dictionary_unchanged, true); assert.equal(data.dictionary_sha256, first.dictionary_sha256);
  for (const key of dictionaryKeys) assert.equal(Object.hasOwn(data, key), false, key);
  assert.equal(data.slots[0].position_quantity, .75); assert.equal(data.accounts[0].balance_brl, 102);
  assert.equal(data.orders[1].status, "PARTIALLY_FILLED"); assert.equal(data.orders[1].executed_quantity, .25);
  data.slots[0].position_quantity = 999; assert.equal(ledger.slots[0].position_quantity, .75);
  assert.equal(fixture.stats.dictionary_reuses, 1);
});

test("changed or unknown dictionary returns a complete replacement, preserving heterogeneous snapshots", async () => {
  const { fixture, run, read } = setup(), first = (await read()).data;
  const order = fixture.ledgers.get(run.id).orders[1];
  order.config_snapshot = { ...order.config_snapshot, gain_rate: .03 };
  const changed = (await read(first.dictionary_sha256)).data;
  assert.equal(changed.dictionary_unchanged, false); assert.notEqual(changed.dictionary_sha256, first.dictionary_sha256);
  assert.equal(changed.order_configs.length, 2); assert.notEqual(changed.orders[0].config_snapshot_ref, changed.orders[1].config_snapshot_ref);
  const unknown = (await read("0".repeat(64))).data;
  assert.equal(unknown.dictionary_unchanged, false); for (const key of dictionaryKeys) assert.ok(Array.isArray(unknown[key]));
});

test("tenant/run/engine mismatch and malformed proof never produce an accepted snapshot", async () => {
  const { read } = setup();
  for (const patch of [{ p_tenant_id: "foreign" }, { p_run_id: "foreign" }, { p_engine_id: "foreign" }])
    await assert.rejects(read(null, patch), /OFFLINE_RPC_SCOPE_MISMATCH/);
  for (const proof of ["", "INVALID", "A".repeat(64), "0".repeat(63)])
    await assert.rejects(read(proof), /OFFLINE_DICTIONARY_PROOF_INVALID/);
});

test("a foreign-engine digest cannot omit a dictionary and the new namespace remains exact", async () => {
  const { fixture, read, client } = setup(), first = (await read()).data, other = fixture.tables.robot_v1_live_runs[1];
  const { data } = await client.rpc("read_live_ledger_snapshot_compact_v4", { p_run_id: other.id,
    p_tenant_id: other.tenant_id, p_engine_id: other.trading_engine_id, p_known_dictionary_sha256: first.dictionary_sha256 }, { get: true });
  assert.notEqual(data.dictionary_sha256, first.dictionary_sha256);
  assert.equal(data.dictionary_unchanged, false);
  assert.deepEqual(data.dictionary_scope, { run_id: other.id, tenant_id: other.tenant_id, trading_engine_id: other.trading_engine_id });
  assert.notDeepEqual(data.dictionary_scope, first.dictionary_scope);
  assert.ok(data.slots.every(row => row.trading_engine_id === other.trading_engine_id));
});
