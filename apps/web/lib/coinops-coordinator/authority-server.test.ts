import assert from "node:assert/strict";
import test from "node:test";
import { registerHooks } from "node:module";
import { withCoordinatorActor, withCoordinatorInvocation, coordinatorAuthority } from "./context.ts";
const hooks = registerHooks({ resolve(specifier, context, next) {
  if (specifier === "../execution/live-executor-transport.ts") return { shortCircuit: true,
    url: "data:text/javascript,export async function installLiveCoordinatorBarrier(run){return globalThis.__authorityBarrier(run)}" };
  return next(specifier, context);
} });
const { claimCoordinatedRun, renewCoordinatedRun, releaseCoordinatedRun } = await import("./authority-server.ts");
hooks.deregister();
const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const initial = { id: id(1), tenant_id: id(2), trading_engine_id: id(3), operator_id: id(4), exchange_account_id: id(5),
  status: "ACTIVE", last_reconciled_at: "old", lease_owner: null, lease_until: null };
process.env.SUPABASE_DATA_SCHEMA = "coinops"; process.env.COINOPS_SERVICE_TENANT_ID = id(2);
type BarrierGlobal = typeof globalThis & { __authorityBarrier?: (run: unknown) => Promise<void> };
const global = globalThis as BarrierGlobal;
function fixture({ assigned = "NODE_COORDINATOR", failBarrier = false, failFresh = false } = {}) {
  let reads = 0, authority: Record<string, unknown> | null = null; const actions: string[] = [];
  const service = {
    from(name: string) {
      const builder = { select() { return builder; }, eq() { return builder; },
        maybeSingle: async () => ({ data: { ...initial }, error: null }),
        single: async () => name === "trading_engines" ? ({ data: { executor_shard_id: "executor-02" }, error: null })
          : ({ data: { ...initial, status: "PAUSED", last_reconciled_at: "fresh-after-native-ack", lease_owner: authority?.owner_id,
            lease_until: authority?.expires_at }, error: failFresh ? {} : null }) };
      reads++; return builder;
    },
    async rpc(name: string, args: Record<string, unknown>) {
      if (name === "read_live_coordinator_assignment") return { data: assigned === "ABSENT" ? null : { source: assigned, state: "IDLE" }, error: null };
      const action = String(args.p_action); actions.push(action);
      if (action === "ACQUIRE") authority = { ...(args.p_scope as object), generation: 3,
        expires_at: new Date(Date.now() + 180_000).toISOString(), handle: "a".repeat(64), state: "PREPARING" };
      if (action === "ASSERT" || action === "RENEW") authority = { ...authority, state: "ACTIVE" };
      return { data: action === "RELEASE" ? { owner_id: null } : authority, error: null };
    },
  };
  global.__authorityBarrier = async () => {
    actions.push("BARRIER"); assert.equal(coordinatorAuthority()?.generation, 3);
    assert.equal(reads, 2, "financial ledger is not consumed before native ACK");
    if (failBarrier) throw Error("offline native unavailable");
  };
  return { service: service as unknown as Parameters<typeof claimCoordinatedRun>[0], actions };
}
test("native ACK precedes fresh post-claim run; renew and release preserve the exact invocation", async () => {
  const { service, actions } = fixture();
  await withCoordinatorActor("NODE_COORDINATOR", false, () => withCoordinatorInvocation(async () => {
    const claimed = await claimCoordinatedRun(service, initial.id);
    assert.equal(claimed.legacy, false); assert.equal(claimed.run?.last_reconciled_at, "fresh-after-native-ack");
    assert.equal(claimed.run?.status, "PAUSED", "never reuse pre-claim ACTIVE discovery");
    assert.ok(await renewCoordinatedRun(service, initial.id));
    assert.equal(await releaseCoordinatedRun(service, initial.id, null, true), true);
    assert.equal(coordinatorAuthority(), null);
  }));
  assert.deepEqual(actions, ["ACQUIRE", "BARRIER", "ASSERT", "RENEW", "RELEASE"]);
});
test("barrier/freshness failure releases only metadata and clears the local opaque authority", async () => {
  for (const options of [{ failBarrier: true }, { failFresh: true }]) {
    const { service, actions } = fixture(options);
    await withCoordinatorActor("NODE_COORDINATOR", false, () => withCoordinatorInvocation(async () => {
      await assert.rejects(claimCoordinatedRun(service, initial.id)); assert.equal(coordinatorAuthority(), null);
    }));
    assert.equal(actions.at(-1), "RELEASE");
  }
});
test("Node never adopts an unassigned legacy engine; primary Vercel also fails closed, and source mismatch does no work", async () => {
  const { service } = fixture({ assigned: "ABSENT" });
  await assert.rejects(withCoordinatorActor("NODE_COORDINATOR", false, () => withCoordinatorInvocation(() => claimCoordinatedRun(service, initial.id))), /ASSIGNMENT_REQUIRED/);
  process.env.COINOPS_COORDINATOR_PRIMARY_ENABLED = "true";
  try {
    await assert.rejects(withCoordinatorActor("VERCEL", false, () => withCoordinatorInvocation(() => claimCoordinatedRun(service, initial.id))), /ASSIGNMENT_REQUIRED/);
  } finally { delete process.env.COINOPS_COORDINATOR_PRIMARY_ENABLED; }
  const skipped = fixture();
  const result = await withCoordinatorActor("VERCEL", false, () => withCoordinatorInvocation(() => claimCoordinatedRun(skipped.service, initial.id)));
  assert.equal(result.run, null); assert.deepEqual(skipped.actions, []);
});
