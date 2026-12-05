import assert from "node:assert/strict";
import test from "node:test";
import { decodeCompactLedgerOrdersV3 } from "./compact-ledger-v3.ts";

function fixture() {
  const config = {
    decimalText: "9007199254740993.123456789",
    futureField: { note: "Histórico 🧾", parts: [false, null, {}] },
    entry_priority_checkpoint: { committed_at: "2026-12-05T12:07:00Z" },
  };
  return {
    transport_version: 3,
    orders: [0, 0, 1, 2, 3].map((ref, id) => ({ id, run_id: "run-a", config_snapshot_ref: ref })),
    order_configs: [
      [config, [0, 1], [0, 1, 0]],
      [{ entry_priority_checkpoint: {}, entry_price_sources: null }, null, []],
      [null, null, null],
      [{ entry_price_sources: [] }, null, null],
    ],
    price_sources: [["__proto__", { proof: "own" }], ["slot-1", null]],
    priority_assignments: [{ price: 293, facts: ["direct"] }, null],
  };
}

test("V3 preserves ordered assignments, null/absent, unfamiliar fields and arbitrary JSON object keys", () => {
  const decoded = decodeCompactLedgerOrdersV3(fixture());
  assert.deepEqual(decoded, [
    ...[0, 1].map((id) => ({
      id, run_id: "run-a", config_snapshot: {
        decimalText: "9007199254740993.123456789",
        futureField: { note: "Histórico 🧾", parts: [false, null, {}] },
        entry_priority_checkpoint: { committed_at: "2026-12-05T12:07:00Z",
          assignments: [{ price: 293, facts: ["direct"] }, null, { price: 293, facts: ["direct"] }] },
        entry_price_sources: { ["__proto__"]: { proof: "own" }, "slot-1": null },
      },
    })),
    { id: 2, run_id: "run-a", config_snapshot: { entry_priority_checkpoint: { assignments: [] }, entry_price_sources: null } },
    { id: 3, run_id: "run-a", config_snapshot: null },
    { id: 4, run_id: "run-a", config_snapshot: { entry_price_sources: [] } },
  ]);
  assert.equal(Object.hasOwn(fixture().order_configs[0]![0]!, "entry_price_sources"), false);
});

test("every reconstructed order and repeated assignment is isolated from sibling identities", () => {
  const packed = fixture();
  const [first, second] = decodeCompactLedgerOrdersV3<{ config_snapshot: {
    futureField: { parts: unknown[] };
    entry_price_sources: { ["__proto__"]: { proof: string } };
    entry_priority_checkpoint: { assignments: Array<{ facts: string[] } | null> };
  } }>(packed);
  first!.config_snapshot.futureField.parts.push("unexpected");
  first!.config_snapshot.entry_price_sources["__proto__"].proof = "changed";
  first!.config_snapshot.entry_priority_checkpoint.assignments[0]!.facts.push("changed");
  assert.deepEqual(first!.config_snapshot.entry_priority_checkpoint.assignments[2]!.facts, ["direct"]);
  assert.deepEqual(second!.config_snapshot.entry_priority_checkpoint.assignments[0]!.facts, ["direct"]);
  assert.equal(second!.config_snapshot.entry_price_sources["__proto__"].proof, "own");
  assert.deepEqual(second!.config_snapshot.futureField.parts, [false, null, {}]);
  assert.deepEqual(packed, fixture());
});

test("wrong version, missing rows, corrupt references and conflicting paths fail closed", () => {
  for (const packed of [
    { ...fixture(), transport_version: 2 },
    { ...fixture(), orders: Array.from({ length: 501 }, () => null) },
    { ...fixture(), orders: [{ config_snapshot_ref: 0, config_snapshot: null }] },
    { ...fixture(), orders: [{ config_snapshot_ref: -1 }] },
    { ...fixture(), orders: [{ config_snapshot_ref: 0.1 }] },
    { ...fixture(), orders: [{ config_snapshot_ref: "0" }] },
    { ...fixture(), orders: [{}] },
    { ...fixture(), order_configs: [[{}, [], null], undefined] },
    { ...fixture(), order_configs: [[{}, [], []]] },
    { ...fixture(), order_configs: [[{ entry_price_sources: null }, [], null]] },
    { ...fixture(), order_configs: [[{}, [0, 0], null]] },
    { ...fixture(), order_configs: [[{}, [2], null]] },
    { ...fixture(), order_configs: [[{ entry_priority_checkpoint: { assignments: [] } }, null, []]] },
    { ...fixture(), order_configs: [[{ entry_priority_checkpoint: {} }, null, [2]]] },
    { ...fixture(), order_configs: [[{}, Array.from({ length: 101 }, () => 0), null]] },
    { ...fixture(), price_sources: [[0, { proof: "foreign" }]] },
    { ...fixture(), price_sources: Array.from({ length: 50_001 }, () => null) },
    { ...fixture(), priority_assignments: null },
  ]) assert.throws(() => decodeCompactLedgerOrdersV3(packed), /COINOPS_LIVE_LEDGER_INCOMPLETE/);
});
