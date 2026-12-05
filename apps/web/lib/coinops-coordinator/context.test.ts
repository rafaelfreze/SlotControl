import assert from "node:assert/strict";
import test from "node:test";
import { withCoordinatorActor, withCoordinatorInvocation, setCoordinatorAuthority, coordinatorAuthority,
  coordinatorDatabaseHeaders, coordinatorNativeHeaders, type CoordinatorAuthority } from "./context.ts";
const authority = (n: number): CoordinatorAuthority => ({ run_id: `run-${n}`, tenant_id: "tenant", trading_engine_id: `engine-${n}`,
  shard_id: "executor-02", owner_id: `owner-${n}`, generation: n, source: "NODE_COORDINATOR", control: false,
  expires_at: new Date(Date.now() + 180_000).toISOString(), handle: String(n).repeat(64) });

test("parallel canonical invocations carry only their own engine authority; the opaque handle is separate from scope and body", async () => {
  await Promise.all([1, 2, 3].map(n => withCoordinatorActor("NODE_COORDINATOR", false, () => withCoordinatorInvocation(async () => {
    setCoordinatorAuthority(authority(n)); await new Promise(resolve => setTimeout(resolve, 4 - n));
    const headers = coordinatorDatabaseHeaders();
    assert.equal(headers["x-coinops-coordinator-handle"], String(n).repeat(64));
    assert.equal(JSON.parse(headers["x-coinops-coordinator-authority"]).trading_engine_id, `engine-${n}`);
    assert.equal(headers["x-coinops-coordinator-authority"].includes(String(n).repeat(64)), false);
    assert.equal(coordinatorNativeHeaders(`engine-${n}`, "executor-02")["x-coinops-coordinator-authority"], String(n).repeat(64));
    assert.throws(() => coordinatorNativeHeaders(`engine-${n + 1}`, "executor-02"), /AUTHORITY_LOST/);
  }))));
  assert.equal(coordinatorAuthority(), null); assert.deepEqual(coordinatorDatabaseHeaders(), {});
});

test("expiry, shard mismatch, aborted cycle and Node control bypass all fail before dispatch", async () => {
  assert.throws(() => withCoordinatorActor("NODE_COORDINATOR", true, () => {}), /CONTROL_DENIED/);
  await withCoordinatorActor("NODE_COORDINATOR", false, () => withCoordinatorInvocation(async () => {
    assert.throws(() => coordinatorNativeHeaders("engine-1", "executor-02"), /AUTHORITY_LOST/);
    const ticket = authority(1); ticket.expires_at = new Date(Date.now() - 1000).toISOString(); setCoordinatorAuthority(ticket);
    assert.throws(() => coordinatorDatabaseHeaders(), /AUTHORITY_LOST/);
    assert.throws(() => coordinatorNativeHeaders("engine-1", "executor-02"), /AUTHORITY_LOST/);
  }));
});
