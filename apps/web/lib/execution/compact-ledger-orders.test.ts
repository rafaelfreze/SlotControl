import assert from "node:assert/strict";
import test from "node:test";
import { decodeCompactLedgerOrders } from "./compact-ledger-orders.ts";

test("lossless config dictionary preserves every field, JSON/null and independent objects", () => {
  const config = { version: 4, levels: [1, 2], recovery: null };
  const input = { transport_version: 2, order_configs: [config, null],
    orders: [{ id: "a", price: "0.00000001", config_snapshot_ref: 0 },
      { id: "b", price: "2.20", config_snapshot_ref: 0 }, { id: "c", config_snapshot_ref: 1 }] };
  const output = decodeCompactLedgerOrders<Record<string, unknown>>(input);
  assert.deepEqual(output, [{ id: "a", price: "0.00000001", config_snapshot: config },
    { id: "b", price: "2.20", config_snapshot: config }, { id: "c", config_snapshot: null }]);
  (output[0].config_snapshot as typeof config).levels.push(3);
  assert.deepEqual((output[1].config_snapshot as typeof config).levels, [1, 2]);
  assert.deepEqual(config.levels, [1, 2]);
});

test("invalid or truncated dictionary fails closed, never invents an order or fallback", () => {
  const good = { transport_version: 2, orders: [{ id: "a", config_snapshot_ref: 0 }], order_configs: [{}] };
  for (const value of [undefined, 1, "2", null])
    assert.throws(() => decodeCompactLedgerOrders({ ...good, transport_version: value }), /LEDGER_INCOMPLETE/);
  for (const ref of [-1, 0.5, 1, "0", null, undefined, NaN, Infinity])
    assert.throws(() => decodeCompactLedgerOrders({ ...good, orders: [{ config_snapshot_ref: ref }] }), /LEDGER_INCOMPLETE/);
  for (const orders of [null, {}, [null], [[]], [{ config_snapshot: {}, config_snapshot_ref: 0 }], Array(501).fill(good.orders[0])])
    assert.throws(() => decodeCompactLedgerOrders({ ...good, orders }), /LEDGER_INCOMPLETE/);
  for (const configs of [null, {}, [], Array(501).fill({})])
    assert.throws(() => decodeCompactLedgerOrders({ ...good, order_configs: configs }), /LEDGER_INCOMPLETE/);
  assert.deepEqual(decodeCompactLedgerOrders({ transport_version: 2, orders: [], order_configs: [] }), []);
});
