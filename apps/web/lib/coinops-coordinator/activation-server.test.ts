import assert from "node:assert/strict";
import test from "node:test";
import { activateCoordinatedCycle, assertCoordinatedActiveRetry } from "./activation-server.ts";
const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const engine = { trading_engine_id: id(1), executor_shard_id: "executor-02" };
process.env.SUPABASE_DATA_SCHEMA = "coinops"; process.env.COINOPS_SERVICE_TENANT_ID = id(2);
type Service = Parameters<typeof activateCoordinatedCycle>[0];
test("new activation is canonical before cutover and atomic pristine activation/assignment after cutover", async () => {
  const calls: Array<{ name: string; args: unknown }> = [];
  const service = { rpc: async (name: string, args: unknown) => { calls.push({ name, args }); return { data: { id: id(3), status: "ACTIVE" }, error: null }; } } as unknown as Service;
  delete process.env.COINOPS_COORDINATOR_PRIMARY_ENABLED;
  await activateCoordinatedCycle(service, id(3), engine);
  assert.deepEqual(calls.pop(), { name: "activate_robot_v1_live_cycle", args: { p_run_id: id(3) } });
  process.env.COINOPS_COORDINATOR_PRIMARY_ENABLED = "true";
  delete process.env.COINOPS_DISTRIBUTED_AUTHORITY_ENABLED;
  await assert.rejects(activateCoordinatedCycle(service, id(3), engine), /PRIMARY_NOT_READY/);
  process.env.COINOPS_DISTRIBUTED_AUTHORITY_ENABLED = "true";
  try {
    await activateCoordinatedCycle(service, id(3), engine);
    assert.deepEqual(calls.pop(), { name: "activate_and_enroll_live_coordinator", args: { p_run_id: id(3),
      p_tenant_id: id(2), p_engine_id: engine.trading_engine_id, p_shard_id: "executor-02" } });
  } finally { delete process.env.COINOPS_COORDINATOR_PRIMARY_ENABLED; delete process.env.COINOPS_DISTRIBUTED_AUTHORITY_ENABLED; }
});
test("ALREADY_ACTIVE only reads its exact assignment and never adopts legacy or another shard", async () => {
  process.env.COINOPS_COORDINATOR_PRIMARY_ENABLED = "true"; process.env.COINOPS_DISTRIBUTED_AUTHORITY_ENABLED = "true";
  try {
    for (const data of [null, { source: "NODE_COORDINATOR", tenant_id: id(2), trading_engine_id: id(1), shard_id: "executor-01" }]) {
      const service = { rpc: async (name: string) => { assert.equal(name, "read_live_coordinator_assignment"); return { data, error: null }; } } as unknown as Service;
      await assert.rejects(assertCoordinatedActiveRetry(service, id(3), engine), /ASSIGNMENT_REQUIRED/);
    }
    for (const source of ["VERCEL", "NODE_COORDINATOR"]) {
      const service = { rpc: async () => ({ data: { source, tenant_id: id(2), trading_engine_id: id(1), shard_id: "executor-02" }, error: null }) } as unknown as Service;
      await assertCoordinatedActiveRetry(service, id(3), engine);
    }
  } finally { delete process.env.COINOPS_COORDINATOR_PRIMARY_ENABLED; delete process.env.COINOPS_DISTRIBUTED_AUTHORITY_ENABLED; }
});
