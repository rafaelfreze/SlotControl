import { AsyncLocalStorage } from "node:async_hooks";

export type CoordinatorActor = "VERCEL" | "NODE_COORDINATOR";
export type CoordinatorAuthority = {
  run_id: string; tenant_id: string; trading_engine_id: string; shard_id: string;
  owner_id: string; generation: number; source: CoordinatorActor; control: boolean;
  expires_at: string; handle: string;
};
type Invocation = { actor: CoordinatorActor; control: boolean; signal?: AbortSignal; authority: CoordinatorAuthority | null };
const invocations = new AsyncLocalStorage<Invocation>();
const actors = new AsyncLocalStorage<Pick<Invocation, "actor" | "control" | "signal">>();

/** A partition is scheduling, never authority. Every financial run still claims
 * its own generation in PostgreSQL and crosses the executor's durable barrier. */
export function withCoordinatorActor<T>(actor: CoordinatorActor, control: boolean, work: () => T, signal?: AbortSignal): T {
  if (actor === "NODE_COORDINATOR" && control) throw Error("COINOPS_COORDINATOR_CONTROL_DENIED");
  return actors.run({ actor, control, signal }, work);
}
export function withCoordinatorInvocation<T>(work: () => T): T {
  const actor = actors.getStore() ?? { actor: "VERCEL" as const, control: true };
  // Stop/deadline prevents the NEXT engine from being claimed. A claimed
  // financial pass drains its own reconciler/lease; aborting it halfway through
  // TP protection would manufacture an ambiguous operation during shutdown.
  return invocations.run({ ...actor, signal: undefined, authority: null }, work);
}
export function coordinatorActor() {
  return invocations.getStore() ?? actors.getStore() ?? { actor: "VERCEL" as const, control: true };
}
export function coordinatorAuthority(): CoordinatorAuthority | null { return invocations.getStore()?.authority ?? null; }
export function setCoordinatorAuthority(authority: CoordinatorAuthority | null) {
  const current = invocations.getStore();
  if (!current) throw Error("COINOPS_COORDINATOR_INVOCATION_REQUIRED");
  current.authority = authority;
}
export function coordinatorEnabled() {
  return process.env.COINOPS_DISTRIBUTED_AUTHORITY_ENABLED === "true"
    || coordinatorActor().actor === "NODE_COORDINATOR";
}
export function authorityScope(authority: CoordinatorAuthority) {
  const { handle: _handle, expires_at: _expires, ...scope } = authority;
  return scope;
}
export function coordinatorDatabaseHeaders(): Record<string, string> {
  const authority = coordinatorAuthority();
  if (!authority) return {};
  coordinatorActor().signal?.throwIfAborted();
  if (Date.parse(authority.expires_at) <= Date.now()) throw Error("COINOPS_COORDINATOR_WRITE_AUTHORITY_LOST");
  return { "x-coinops-coordinator-authority": JSON.stringify(authorityScope(authority)),
    "x-coinops-coordinator-handle": authority.handle };
}
export function coordinatorNativeHeaders(engineId: string, shardId: string): Record<string, string> {
  const authority = coordinatorAuthority();
  if (!authority) {
    if (coordinatorActor().actor === "NODE_COORDINATOR") throw Error("COINOPS_COORDINATOR_WRITE_AUTHORITY_LOST");
    return {};
  }
  coordinatorActor().signal?.throwIfAborted();
  if (authority.trading_engine_id !== engineId || authority.shard_id !== shardId
    || Date.parse(authority.expires_at) <= Date.now()) throw Error("COINOPS_COORDINATOR_WRITE_AUTHORITY_LOST");
  return { "x-coinops-coordinator-authority": authority.handle };
}
