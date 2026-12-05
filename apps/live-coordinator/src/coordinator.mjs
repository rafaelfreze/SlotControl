import { randomUUID } from "node:crypto";
import { AUTHORITY_SOURCE, COORDINATOR_PROTOCOL, COORDINATOR_FIXTURE_PROTOCOL, validateAuthority, validateScope } from "./config.mjs";

const codeOf = error => error instanceof Error && /^(?:COINOPS|COORDINATOR)_[A-Z0-9_]{1,100}$/.test(error.message)
  ? error.message : "COORDINATOR_CYCLE_FAILED";
const safeStatus = value => typeof value === "string" && /^[A-Z][A-Z0-9_]{0,79}$/.test(value) ? value : "COMPLETED";

/** Scheduling only. No strategy, balance, order, cancellation or recovery is
 * implemented here. Canonical adapter owns every financial and SQL boundary. */
export function createCoordinator({ config, adapter, ownerId = randomUUID(), now = Date.now,
  event = () => {}, timers = { setTimeout, clearTimeout } }) {
  const scope = validateScope(config.scope);
  const perEngine = adapter?.protocol === COORDINATOR_PROTOCOL;
  if (!["SHADOW", "LIVE"].includes(config.mode) || !/^[a-f0-9]{40}$/.test(config.release ?? "")
    || !Number.isSafeInteger(config.intervalMs) || config.intervalMs < 1
    || !Number.isSafeInteger(config.cycleTimeoutMs) || config.cycleTimeoutMs < 1
    || !perEngine && (!Number.isSafeInteger(config.renewEveryMs) || config.renewEveryMs < 1)
    || ![COORDINATOR_PROTOCOL, COORDINATOR_FIXTURE_PROTOCOL].includes(adapter?.protocol)
    || config.mode === "SHADOW" && typeof adapter.observe !== "function")
    throw Error("COORDINATOR_ADAPTER_INVALID");
  if (config.mode === "LIVE" && (adapter.capabilities?.financialFencing !== 1
    || adapter.capabilities?.nativeGenerationFencing !== 1 || adapter.capabilities?.scopedDatabaseCredential !== 1
    || typeof adapter.execute !== "function" || typeof adapter.assertLiveReadiness !== "function"
    || (perEngine ? adapter.capabilities?.sharedAuthority !== 1
      : adapter.fixtureOnly !== true || ["acquire", "renew", "assert", "release"].some(name => typeof adapter.authority?.[name] !== "function"))))
    throw Error("COORDINATOR_FENCING_REQUIRED");
  let phase = "IDLE", inFlight = null, scheduler = null, controller = null, running = false, stopping = false;
  let cycles = 0, lastStatus = null;
  function emit(type, fields = {}) {
    // Raw errors, authority tickets, owner/tenant/account IDs and reports never
    // enter logs. The adapter persists its own scoped operational evidence.
    try { event({ event: type, shard: scope.shardId, mode: config.mode, release: config.release, ...fields }); }
    catch { /* Telemetry cannot repeat or interrupt financial work. */ }
  }
  async function cycle() {
    let authority = null, authorityHandle = null, renewTimer = null, renewal = null, outcome = "FAILED", closing = false, finalResult = null;
    controller = new AbortController();
    const deadline = timers.setTimeout(() => controller.abort(Error("COORDINATOR_CYCLE_TIMEOUT")), config.cycleTimeoutMs);
    const abort = reason => { if (!controller.signal.aborted) controller.abort(reason); };
    const checkAborted = () => { if (controller.signal.aborted) throw controller.signal.reason; };
    const renew = () => {
      if (closing || stopping || controller.signal.aborted || !authority) return;
      renewal = (async () => {
        try {
          const value = validateAuthority(await adapter.authority.renew({ scope, authority: authorityHandle,
            signal: controller.signal }), scope, ownerId, now());
          if (value.generation !== authority.generation || Date.parse(value.expiresAt) < Date.parse(authority.expiresAt))
            throw Error("COORDINATOR_AUTHORITY_LOST");
          authority = value;
        } catch (error) { abort(error); emit("COORDINATOR_AUTHORITY_LOST", { code: codeOf(error) }); }
      })().finally(() => {
        renewal = null;
        if (!closing && !stopping && !controller.signal.aborted) renewTimer = timers.setTimeout(renew, config.renewEveryMs);
      });
    };
    try {
      if (config.mode === "SHADOW") {
        phase = "OBSERVING";
        const result = await adapter.observe({ scope, release: config.release, signal: controller.signal });
        checkAborted(); outcome = safeStatus(result?.status); return finalResult = { status: outcome };
      }
      if (await adapter.assertLiveReadiness({ scope, release: config.release, signal: controller.signal }) !== true)
        throw Error("COORDINATOR_LIVE_NOT_CERTIFIED");
      checkAborted();
      if (perEngine) {
        // Protocol2 delegates the explicit partition to the canonical loop.
        // It claims/renews/barriers/releases each engine itself. A shard-wide
        // ticket here would be fictitious authority and must never be created.
        phase = "EXECUTING";
        const result = await adapter.execute({ scope, release: config.release,
          source: AUTHORITY_SOURCE, signal: controller.signal });
        checkAborted(); outcome = safeStatus(result?.status); return finalResult = { status: outcome };
      }
      phase = "ACQUIRING";
      const acquired = await adapter.authority.acquire({ scope, ownerId, source: AUTHORITY_SOURCE,
        release: config.release, signal: controller.signal });
      if (acquired === null) { outcome = "STANDBY"; return finalResult = { status: outcome }; }
      authority = validateAuthority(acquired, scope, ownerId, now());
      // Identity is immutable; the expiry accessor observes successful renewals
      // without caching financial state or changing the generation mid-cycle.
      authorityHandle = Object.freeze({ tenantId: authority.tenantId, shardId: authority.shardId,
        ownerId, generation: authority.generation, source: authority.source,
        get expiresAt() { return authority.expiresAt; } });
      checkAborted();
      if (await adapter.authority.assert({ scope, authority: authorityHandle, signal: controller.signal }) !== true)
        throw Error("COORDINATOR_AUTHORITY_LOST");
      checkAborted();
      renewTimer = timers.setTimeout(renew, config.renewEveryMs);
      phase = "EXECUTING";
      const result = await adapter.execute({ scope, release: config.release, authority: authorityHandle,
        source: AUTHORITY_SOURCE, signal: controller.signal });
      checkAborted(); outcome = safeStatus(result?.status); return finalResult = { status: outcome };
    } catch (error) {
      outcome = codeOf(error); emit("COORDINATOR_CYCLE_ERROR", { code: outcome });
      return finalResult = { status: "FAILED", code: outcome };
    } finally {
      closing = true;
      timers.clearTimeout(deadline); if (renewTimer !== null) timers.clearTimeout(renewTimer);
      // A timeout/lease loss requests cancellation but never abandons execute.
      // Release and a subsequent tick wait for every in-flight operation.
      if (renewal) await renewal;
      if (authorityHandle) {
        phase = "RELEASING";
        try { await adapter.authority.release({ scope, authority: authorityHandle, outcome,
          signal: AbortSignal.timeout(Math.min(30_000, config.cycleTimeoutMs)) }); }
        catch (error) {
          emit("COORDINATOR_RELEASE_FAILED", { code: codeOf(error) }); outcome = "COORDINATOR_RELEASE_FAILED";
          if (finalResult?.status !== "FAILED") Object.assign(finalResult, { status: "FAILED", code: outcome });
        }
      }
      cycles++; lastStatus = outcome; phase = stopping ? "STOPPED" : "IDLE"; controller = null;
    }
  }
  function tick() {
    if (stopping) return Promise.resolve({ status: "DRAINING" });
    if (inFlight) return Promise.resolve({ status: "TICK_ALREADY_RUNNING" });
    inFlight = cycle().finally(() => { inFlight = null; }); return inFlight;
  }
  async function scheduledCycle() {
    if (!running || stopping) return;
    const began = now();
    try { await tick(); }
    finally {
      if (running && !stopping) {
        // Start one fresh pass after an overrun has fully drained. Elapsed
        // intervals are never replayed, and the timer yields before that pass.
        const elapsed = Math.max(0, now() - began);
        scheduler = timers.setTimeout(scheduledCycle, Math.max(0, config.intervalMs - elapsed));
      }
    }
  }
  return {
    tick,
    start() { if (running || stopping) return; running = true;
      scheduler = timers.setTimeout(scheduledCycle, config.intervalMs); emit("COORDINATOR_STARTED"); },
    async stop(reason = "COORDINATOR_DRAIN_REQUESTED") {
      stopping = true; running = false; phase = "DRAINING";
      if (scheduler !== null) timers.clearTimeout(scheduler);
      controller?.abort(Error(reason));
      if (inFlight) await inFlight;
      phase = "STOPPED"; emit("COORDINATOR_DRAINED"); return { status: "DRAINED" };
    },
    status() { return { phase, mode: config.mode, shard: scope.shardId, cycles, lastStatus,
      running, inFlight: inFlight !== null, stopping }; },
  };
}
