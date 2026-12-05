import assert from "node:assert/strict";
import test from "node:test";
import { decodeCompactLedgerOrdersV3 } from "./compact-ledger-v3.ts";
import { decodeCompactLedgerOrdersV4, knownLiveLedgerDictionarySha256, withLiveLedgerDictionaryScope,
  type LiveLedgerDictionaryScope } from "./live-ledger-dictionary-scope.ts";

const scope: LiveLedgerDictionaryScope = { run_id: "run-a", tenant_id: "tenant", trading_engine_id: "engine-a" };
const other = { run_id: "run-b", tenant_id: "other-tenant", trading_engine_id: "engine-b" };
const sha = "a".repeat(64), nextSha = "b".repeat(64);
type Order = { id: string; status: string; executed_quantity: string; cumulative_quote: string;
  config_snapshot: { rate: number; future: { parts: unknown[] }; entry_price_sources: { ["__proto__"]: { proof: string } };
    entry_priority_checkpoint: { assignments: Array<{ facts: string[] } | null> } } };
function full(identity = scope, hash = sha, rate = .02) {
  return { transport_version: 4, dictionary_scope: { ...identity }, dictionary_sha256: hash, dictionary_unchanged: false,
    slots: [{ slot_number: 1, entry_state: "PLANNED", position_quantity: "0" }],
    accounts: [{ slot_number: 1, capital_quote: "15.12", fee_quote: "0" }],
    orders: [0,0].map((_ref,index) => ({ id: `order-${index}`, ...identity, status: "NEW", executed_quantity: "0", cumulative_quote: "0", config_snapshot_ref: 0 })),
    order_configs: [[{ rate, decimal: "9007199254740993.123456789", future: { parts: [false,null,{}] },
      entry_priority_checkpoint: { period: "2026-12" } },[0,1],[0,1,0]]],
    price_sources: [["__proto__",{ proof: "own", unknown: [false,null] }],["slot-1",null]],
    priority_assignments: [{ facts: ["historical"] },null] };
}
function unchanged(packet = full()) {
  const { order_configs: _configs, price_sources: _sources, priority_assignments: _assignments, ...rest } = packet;
  return { ...rest, dictionary_unchanged: true };
}
const decode = (packet: unknown, identity = scope, known: string | null = null) => decodeCompactLedgerOrdersV4<Order>(packet,identity,known);
const bad = (work: () => unknown) => assert.throws(work,/^Error: COINOPS_LIVE_LEDGER_INCOMPLETE$/);

test("cold full V4 is equivalent to V3 without ALS and never installs a global dictionary", () => {
  const packet = full();
  assert.equal(knownLiveLedgerDictionarySha256(scope),null);
  assert.deepEqual(decode(packet),decodeCompactLedgerOrdersV3({...packet,transport_version:3}));
  assert.equal(knownLiveLedgerDictionarySha256(scope),null);
  bad(() => decode(unchanged(packet),scope,sha));
});

test("only configuration is reused after a fresh matching proof; fills/status/capital remain from the new packet", async () => {
  await withLiveLedgerDictionaryScope(scope,async () => {
    assert.equal(knownLiveLedgerDictionarySha256(scope),null);
    const first = full();decode(first);
    assert.equal(knownLiveLedgerDictionarySha256(scope),sha);
    const fresh = unchanged(full());
    fresh.orders[0]!.status="FILLED";fresh.orders[0]!.executed_quantity="1.25";fresh.orders[0]!.cumulative_quote="630.12";
    fresh.slots[0]!.entry_state="OPEN";fresh.slots[0]!.position_quantity="1.25";fresh.accounts[0]!.fee_quote=".63";
    const result=decode(fresh,scope,sha);
    assert.equal(result[0]!.status,"FILLED");assert.equal(result[0]!.executed_quantity,"1.25");assert.equal(result[0]!.cumulative_quote,"630.12");
    assert.equal(fresh.slots[0]!.entry_state,"OPEN");assert.equal(fresh.accounts[0]!.fee_quote,".63");
    assert.equal(first.orders[0]!.status,"NEW");assert.equal(first.slots[0]!.position_quantity,"0");
    assert.deepEqual(result[0]!.config_snapshot.entry_priority_checkpoint.assignments,[{facts:["historical"]},null,{facts:["historical"]}]);
  });
  assert.equal(knownLiveLedgerDictionarySha256(scope),null);
});

test("private template copy/freeze never freezes input or aliases mutable decoded orders", () => {
  withLiveLedgerDictionaryScope(scope,() => {
    const source=full(),first=decode(source);
    assert.equal(Object.isFrozen(source.order_configs),false);assert.equal(Object.isFrozen(first[0]!.config_snapshot),false);
    (source.order_configs[0]![0] as {rate:number}).rate=.99;
    (source.price_sources[0]![1] as {proof:string}).proof="input-mutated";
    first[0]!.config_snapshot.future.parts.push("first-mutated");
    first[0]!.config_snapshot.entry_price_sources["__proto__"].proof="first-mutated";
    first[0]!.config_snapshot.entry_priority_checkpoint.assignments[0]!.facts.push("first-mutated");
    assert.deepEqual(first[0]!.config_snapshot.entry_priority_checkpoint.assignments[2]!.facts,["historical"]);
    assert.deepEqual(first[1]!.config_snapshot.future.parts,[false,null,{}]);
    const next=decode(unchanged(full()),scope,sha);
    assert.equal(next[0]!.config_snapshot.rate,.02);assert.equal(next[0]!.config_snapshot.entry_price_sources["__proto__"].proof,"own");
    assert.deepEqual(next[0]!.config_snapshot.future.parts,[false,null,{}]);
    assert.equal(Object.getPrototypeOf(next[0]!.config_snapshot.entry_price_sources),Object.prototype);
  });
});

test("a changed config needs a complete new dictionary and replaces the single cached page", () => {
  withLiveLedgerDictionaryScope(scope,() => {
    decode(full());
    const changed=full(scope,nextSha,.03);assert.equal(decode(changed,scope,sha)[0]!.config_snapshot.rate,.03);
    assert.equal(knownLiveLedgerDictionarySha256(scope),nextSha);
    bad(() => decode(unchanged(full()),scope,sha));
    assert.equal(decode(unchanged(changed),scope,nextSha)[0]!.config_snapshot.rate,.03);
  });
});

test("transient GET outage cannot substitute financial rows; next fresh proof may reuse unchanged configuration", async () => {
  await withLiveLedgerDictionaryScope(scope,async () => {
    decode(full());const outage=new Error("HTTP 503");
    await assert.rejects(Promise.reject(outage),error => error===outage);
    assert.equal(knownLiveLedgerDictionarySha256(scope),sha);
    bad(() => decode({transport_version:4,dictionary_unchanged:true},scope,sha));
    const fresh=unchanged(full());fresh.orders[1]!.status="CANCELED";
    assert.equal(decode(fresh,scope,sha)[1]!.status,"CANCELED");
  });
});

test("hash/context/absence/ref mismatches fail closed without falling back to previous rows", () => {
  withLiveLedgerDictionaryScope(scope,() => {
    decode(full());
    const omitted=unchanged();
    for(const packet of [
      {...omitted,transport_version:3},{...omitted,dictionary_sha256:null},{...omitted,dictionary_sha256:"A".repeat(64)},
      {...omitted,dictionary_sha256:nextSha},{...omitted,dictionary_unchanged:"true"},
      {...omitted,dictionary_scope:{...scope,run_id:"wrong"}},{...omitted,dictionary_scope:{...scope,tenant_id:"wrong"}},
      {...omitted,dictionary_scope:{...scope,trading_engine_id:"wrong"}},{...omitted,dictionary_scope:{...scope,extra:"foreign"}},
      {...omitted,order_configs:undefined},{...omitted,price_sources:[]},{...omitted,priority_assignments:null},
      {...omitted,orders:[{config_snapshot_ref:999}]},{...omitted,orders:[{config_snapshot_ref:-1}]},
      {...omitted,orders:[{config_snapshot_ref:"0"}]},{...omitted,orders:[{config_snapshot_ref:0,config_snapshot:null}]},
      {...omitted,orders:undefined},{...omitted,slots:undefined},{...omitted,accounts:null},
    ])bad(() => decode(packet,scope,sha));
    bad(() => decode(omitted,scope,null));bad(() => decode(omitted,scope,nextSha));
    bad(() => decode(omitted,scope,"bad hash"));
    assert.equal(knownLiveLedgerDictionarySha256(scope),sha);
    assert.equal(decode(unchanged(),scope,sha)[0]!.status,"NEW");
  });
});

test("malformed new full dictionaries never poison the prior valid template", () => {
  withLiveLedgerDictionaryScope(scope,() => {
    decode(full());
    const cyclic=full(scope,nextSha);(cyclic.order_configs[0]![0] as Record<string,unknown>).cycle=cyclic.order_configs[0]![0];
    const nonJson=full(scope,nextSha);(nonJson.order_configs[0]![0] as Record<string,unknown>).date=new Date();
    const accessor=full(scope,nextSha);Object.defineProperty(accessor.order_configs[0]![0],"getter",{enumerable:true,get(){throw new Error("must not execute");}});
    for(const packet of [
      {...full(scope,nextSha),order_configs:null},{...full(scope,nextSha),priority_assignments:undefined},
      {...full(scope,nextSha),orders:Array.from({length:501},() => ({config_snapshot_ref:0}))},
      {...full(scope,nextSha),slots:Array.from({length:101},() => ({}))},
      {...full(scope,nextSha),order_configs:Array.from({length:501},() => [null,null,null])},
      {...full(scope,nextSha),price_sources:Array.from({length:50001},() => ["key",null])},
      {...full(scope,nextSha),priority_assignments:Array.from({length:50001},() => null)},
      {...full(scope,nextSha),order_configs:[[{},[999],null]]},cyclic,nonJson,accessor,
    ])bad(() => decode(packet,scope,sha));
    assert.equal(knownLiveLedgerDictionarySha256(scope),sha);
    assert.equal(decode(unchanged(),scope,sha)[0]!.config_snapshot.rate,.02);
  });
});

test("different invocation/run/tenant/engine contexts never share a hash-only global cache", async () => {
  let readyA: () => void = () => {},readyB: () => void = () => {};
  const aReady=new Promise<void>(resolve => {readyA=resolve;}),bReady=new Promise<void>(resolve => {readyB=resolve;});
  await Promise.all([
    withLiveLedgerDictionaryScope(scope,async () => {
      decode(full(scope,sha,.02));readyA();await bReady;
      assert.equal(decode(unchanged(full(scope,sha,.02)),scope,sha)[0]!.config_snapshot.rate,.02);
      bad(() => knownLiveLedgerDictionarySha256(other));bad(() => decode(full(other),other));
      let called=false;bad(() => withLiveLedgerDictionaryScope(other,() => {called=true;}));assert.equal(called,false);
      assert.equal(withLiveLedgerDictionaryScope(scope,() => knownLiveLedgerDictionarySha256(scope)),sha);
    }),
    withLiveLedgerDictionaryScope(other,async () => {
      // Same hash is deliberately forged as an isolation fixture. The real SQL
      // hashes the namespace too; isolation does not depend on hash uniqueness.
      decode(full(other,sha,.04),other);readyB();await aReady;
      assert.equal(decode(unchanged(full(other,sha,.04)),other,sha)[0]!.config_snapshot.rate,.04);
    }),
  ]);
  withLiveLedgerDictionaryScope(scope,() => {assert.equal(knownLiveLedgerDictionarySha256(scope),null);bad(() => decode(unchanged(),scope,sha));});
});

test("scope completion/failure clears templates from late async descendants", async () => {
  let release: () => void=() => {},child: Promise<void> = Promise.resolve();
  const later=new Promise<void>(resolve => {release=resolve;});
  await withLiveLedgerDictionaryScope(scope,async () => {
    decode(full());
    child=later.then(() => {
      assert.equal(knownLiveLedgerDictionarySha256(scope),null);
      bad(() => decode(unchanged(),scope,sha));
      assert.equal(decode(full())[0]!.status,"NEW");assert.equal(knownLiveLedgerDictionarySha256(scope),null);
    });
  });
  release();await child;
  const failure=new Error("original callback failure");
  await assert.rejects(withLiveLedgerDictionaryScope(scope,async () => {decode(full());throw failure;}),error => error===failure);
  assert.equal(knownLiveLedgerDictionarySha256(scope),null);
  assert.throws(() => withLiveLedgerDictionaryScope(scope,() => {decode(full());throw failure;}),error => error===failure);
});

test("one 500-order page and JSON null/unknown config values remain V3-equivalent", () => {
  const packet=full();packet.orders=Array.from({length:500},(_,index) => ({...packet.orders[0]!,id:`order-${index}`}));
  withLiveLedgerDictionaryScope(scope,() => {
    const first=decode(packet);assert.equal(first.length,500);
    assert.deepEqual(first,decodeCompactLedgerOrdersV3({...packet,transport_version:3}));
    assert.deepEqual(decode(unchanged(packet),scope,sha),first);
  });
});
