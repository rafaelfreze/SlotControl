import { open, readFile, rename, unlink, lstat } from "node:fs/promises";
import { constants } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { assertPrivateDirectory, ExecutorRejection, ExecutorPreDispatchRejection, sha256, withWriteIdempotency } from "./security.mjs";
import { persistGenerationUnsentEvidence, readGenerationUnsentEvidence } from "./generation-unsent-evidence.mjs";

export const ENGINE_GENERATION_FENCE_PROTOCOL = 1;
const AUTHORITY_REJECTIONS = new Set(["EXECUTOR_GENERATION_AUTHORITY_UNAVAILABLE", "EXECUTOR_GENERATION_PROOF_ABSENT",
  "EXECUTOR_GENERATION_EXPIRED_OR_FENCED", "EXECUTOR_GENERATION_HANDOFF_PENDING", "EXECUTOR_GENERATION_STALE"]);
/** Constructed only inside the engine mutex after prior-claim absence has
 * been proven. A matching error string or a new transport's false POST flag
 * can never turn an older ambiguous attempt into non-submission evidence. */
export class GenerationAuthorityNotSubmitted extends ExecutorPreDispatchRejection {
  constructor(code, status = 503, evidence = null) { super(code, status); this.reason = "EXECUTOR_GENERATION_AUTHORITY"; this.evidence = evidence; }
}
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
const FIELDS = ["operator_id", "exchange_account_id", "trading_engine_id", "environment", "executor_shard_id", "symbol", "quote_asset"];
const fail = (code = "EXECUTOR_GENERATION_FENCE_DENIED", status = 503) => { throw new ExecutorRejection(code, status); };
const same = (a, b, fields) => fields.every(k => a?.[k] === b?.[k]);
const clone = value => structuredClone(value);

function nativeScope(value) {
  if (!value || !["operator_id", "exchange_account_id", "trading_engine_id"].every(k => UUID.test(value[k] ?? ""))
    || value.environment !== "REAL" || !/^executor-[0-9]{2,4}$/.test(value.executor_shard_id ?? "")
    || !/^[A-Z0-9]{4,40}$/.test(value.symbol ?? "") || !/^[A-Z0-9]{2,20}$/.test(value.quote_asset ?? ""))
    fail("EXECUTOR_GENERATION_SCOPE_DENIED", 403);
  return Object.freeze(Object.fromEntries(FIELDS.map(k => [k, value[k]])));
}
function operationIdentity(value) {
  if (!value || !["CREATE_ORDER", "CANCEL_ORDER"].includes(value.action)
    || !/^[a-zA-Z0-9:_-]{8,160}$/.test(value.client_order_id ?? "")
    || !/^[a-f0-9]{64}$/.test(value.body_sha256 ?? "")) fail("EXECUTOR_GENERATION_OPERATION_INVALID", 403);
  const recovery = value.journal_key === undefined ? {} : {
    journal_key: value.journal_key, journal_kind: value.journal_kind,
    order_id: value.order_id ?? null, only_unfilled: value.only_unfilled ?? false };
  if (value.journal_key !== undefined && (!/^[a-zA-Z0-9:_-]{8,160}$/.test(recovery.journal_key)
    || !["orders", "cancels"].includes(recovery.journal_kind)
    || recovery.order_id !== null && !/^\d+$/.test(recovery.order_id)
    || typeof recovery.only_unfilled !== "boolean")) fail("EXECUTOR_GENERATION_OPERATION_INVALID", 403);
  const origin = value.request_origin;
  if (origin !== undefined && (!/^[a-zA-Z0-9:_-]{8,160}$/.test(origin?.decision_id ?? "")
    || !/^[a-zA-Z0-9_-]{16,128}$/.test(origin?.request_nonce ?? "") || !/^[a-f0-9]{64}$/.test(origin?.body_sha256 ?? "")
    || !Number.isSafeInteger(origin?.request_timestamp))) fail("EXECUTOR_GENERATION_OPERATION_INVALID", 403);
  return Object.freeze({ action: value.action, client_order_id: value.client_order_id, body_sha256: value.body_sha256, ...recovery,
    ...(origin ? { request_origin: Object.freeze({ decision_id: origin.decision_id, request_nonce: origin.request_nonce,
      body_sha256: origin.body_sha256, request_timestamp: origin.request_timestamp }) } : {}) });
}
const sameAuthority = (a, b) => same(a, b, ["owner_id", "generation", "source", "control"])
  && same(a?.scope, b?.scope, [...FIELDS, "product_id", "tenant_id", "run_id"]);
function validAuthority(proof, scope) {
  return proof?.protocol === 1 && ["ACTIVE", "BARRIER_PENDING"].includes(proof.phase)
    && same(proof.scope, scope, FIELDS)
    && ["product_id", "tenant_id", "run_id"].every(k => UUID.test(proof.scope?.[k] ?? ""))
    && UUID.test(proof.owner_id ?? "") && Number.isSafeInteger(proof.generation) && proof.generation >= 1 && typeof proof.control === "boolean"
    && /^[A-Z][A-Z0-9_]{2,40}$/.test(proof.source ?? "")
    && Number.isFinite(Date.parse(proof.observed_at)) && Number.isFinite(Date.parse(proof.expires_at));
}
function validateState(state, scope) {
  if (state.protocol !== 1 || !same(state.scope, scope, FIELDS) || !Number.isSafeInteger(state.sequence)
    || state.sequence < 0 || state.authority !== null && !validAuthority(state.authority, scope)
    || state.pending !== null && (!state.pending || !UUID.test(state.pending.dispatch_id ?? "")
      || !Number.isFinite(Date.parse(state.pending.prepared_at))
      || state.pending.authority !== null && !validAuthority(state.pending.authority, scope)))
    fail("EXECUTOR_GENERATION_STATE_INVALID");
  if (state.pending !== null) {
    try { operationIdentity(state.pending.operation); } catch { fail("EXECUTOR_GENERATION_STATE_INVALID"); }
  }
}

async function privateText(file) {
  const metadata = await lstat(file).catch(error => { if (error.code === "ENOENT") return null; throw error; });
  if (!metadata) return null;
  if (!metadata.isFile() || metadata.nlink !== 1 || process.platform !== "win32" && (metadata.mode & 0o077))
    fail("EXECUTOR_GENERATION_STATE_INVALID");
  try {
    const handle = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    try { return await handle.readFile("utf8"); } finally { await handle.close(); }
  } catch { fail("EXECUTOR_GENERATION_STATE_INVALID"); }
}
async function privateJson(file) {
  const text = await privateText(file);
  try { return text === null ? null : JSON.parse(text); } catch { fail("EXECUTOR_GENERATION_STATE_INVALID"); }
}

/** Existing write journal + exact fresh owned Binance GET. Never retries the
 * financial action; the only mutation is canonical idempotency settlement. */
export async function recoverExactWriteJournal({ directory, key, bodyHash, symbol, clientOrderId, query, recoverable }) {
  const stem = join(directory, sha256(key)), completed = await privateJson(`${stem}.json`), pending = await privateText(`${stem}.pending`);
  if (!completed && pending === null || completed && completed.bodyHash !== bodyHash || pending !== null && pending !== bodyHash)
    fail("EXECUTOR_GENERATION_RECOVERY_JOURNAL_UNPROVEN");
  const order = await query();
  if (!order || !recoverable(order)) fail("EXECUTOR_WRITE_OUTCOME_UNKNOWN");
  if (order.symbol !== symbol || order.clientOrderId !== clientOrderId || !/^\d+$/.test(order.orderId ?? "")
    || completed && (completed.result?.symbol !== symbol || completed.result?.clientOrderId !== clientOrderId
      || completed.result?.orderId !== order.orderId))
    fail("EXECUTOR_GENERATION_AMBIGUOUS_OPERATION");
  const settled = await withWriteIdempotency({ directory, key, bodyHash, recover: async () => order,
    execute: async () => fail("EXECUTOR_GENERATION_RECOVERY_DISPATCH_FORBIDDEN") });
  if (!settled.replayed) fail("EXECUTOR_GENERATION_RECOVERY_JOURNAL_UNPROVEN");
  return { result: order, replayed: true };
}
async function durableReplace(file, value) {
  const temporary = `${file}.${process.pid}.${randomUUID()}.tmp`;
  const handle = await open(temporary, "wx", 0o600);
  try { await handle.writeFile(JSON.stringify(value)); await handle.sync(); } finally { await handle.close(); }
  await rename(temporary, file);
  // Linux service state is durable across power loss, not only process restart.
  if (process.platform !== "win32") {
    const directory = await open(join(file, ".."), "r");
    try { await directory.sync(); } finally { await directory.close(); }
  }
}

async function diskLock(file) {
  if (process.platform !== "linux") {
    let handle;
    try { handle = await open(file, "wx", 0o600); }
    catch (error) { if (error.code === "EEXIST") fail("EXECUTOR_GENERATION_BUSY_OR_ORPHANED", 409); throw error; }
    await handle.writeFile(JSON.stringify({ pid: process.pid })); await handle.sync();
    return async () => { await handle.close(); await unlink(file); };
  }
  // Never unlink this inode: another native process could already be waiting
  // on it. Kernel flock is released even if the parent dies; intent is durable.
  const handle = await open(file, constants.O_RDWR | constants.O_CREAT | constants.O_NOFOLLOW, 0o600);
  const info = await handle.stat();
  await handle.close();
  if (!info.isFile() || info.nlink !== 1 || info.mode & 0o077) fail("EXECUTOR_GENERATION_STATE_INVALID");
  const child = spawn("/usr/bin/flock", ["--nonblock", "--exclusive", file,
    "/bin/sh", "-c", "printf 'COINOPS_FENCE_LOCKED\\n'; cat >/dev/null"], { stdio: ["pipe", "pipe", "pipe"] });
  let stderr = ""; child.stderr.on("data", chunk => { stderr = (stderr + chunk).slice(-256); });
  const exited = new Promise((yes, no) => { child.once("error", no); child.once("close", code => yes(code)); });
  let buffer = "", timer;
  const acquired = new Promise((yes, no) => {
    child.stdout.on("data", chunk => { buffer += chunk; if (buffer === "COINOPS_FENCE_LOCKED\n") yes();
      else if (buffer.length > 64) no(new Error("LOCK_PROTOCOL_INVALID")); });
    exited.then(code => no(new ExecutorRejection(code === 1 ? "EXECUTOR_GENERATION_BUSY_OR_ORPHANED" : "EXECUTOR_GENERATION_LOCK_UNAVAILABLE", 503)), no);
    timer = setTimeout(() => no(new ExecutorRejection("EXECUTOR_GENERATION_LOCK_UNAVAILABLE", 503)), 2000);
  });
  try { await acquired; }
  catch (error) { child.stdin.end(); await exited.catch(() => {}); throw error; }
  finally { clearTimeout(timer); }
  return async () => { child.stdin.end(); if (await exited !== 0) fail("EXECUTOR_GENERATION_LOCK_UNAVAILABLE"); };
}

/** Local barrier and financial serializer. The injected verifier MUST be a
 * restricted, fresh, read-only control-plane check; caller HMAC/flags are not
 * authority. No verifier means no installation and no fenced dispatch.
 *
 * Every native financial path, including legacy traffic, must enter execute().
 * A barrier invalidates queued pre-handoff work immediately, then waits for the
 * current operation (including idempotency persistence/recovery) to settle.
 * Files are indexed by engine alone so a forged tenant cannot evade a marker.
 */
export function createEngineGenerationFence({ directory, journalRoot = join(directory, ".."), evidenceSecret = null,
  verifyPermit = null, now = Date.now, verificationTimeoutMs = 4000 }) {
  if (typeof directory !== "string" || !directory || !Number.isSafeInteger(verificationTimeoutMs)
    || verificationTimeoutMs < 1 || verificationTimeoutMs > 5000) fail("EXECUTOR_GENERATION_CONFIG_INVALID");
  const queues = new Map(), epochs = new Map(), barriers = new Set();
  const paths = scope => ({ file: join(directory, `${scope.trading_engine_id}.json`), lock: join(directory, `${scope.trading_engine_id}.lock`) });
  function serial(scope, work) {
    const key = scope.trading_engine_id, previous = queues.get(key) ?? Promise.resolve();
    const result = previous.catch(() => {}).then(work);
    queues.set(key, result);
    void result.finally(() => { if (queues.get(key) === result) queues.delete(key); }).catch(() => {});
    return result;
  }
  async function exclusive(scope, work) {
    await assertPrivateDirectory(directory);
    const { file, lock } = paths(scope);
    const releaseLock = await diskLock(lock);
    try {
      let state = await privateJson(file);
      if (!state) state = { protocol: 1, scope, sequence: 0, authority: null, pending: null };
      validateState(state, scope);
      return await work(state, value => durableReplace(file, value));
    } finally { await releaseLock(); }
  }
  async function verified(scope, permit, phase) {
    if (typeof verifyPermit !== "function" || permit === null || permit === undefined)
      fail("EXECUTOR_GENERATION_AUTHORITY_UNAVAILABLE");
    const controller = new AbortController();
    let timer;
    try {
      const timeout = new Promise((_, reject) => { timer = setTimeout(() => {
        controller.abort(); reject(new ExecutorRejection("EXECUTOR_GENERATION_AUTHORITY_UNAVAILABLE", 503));
      }, verificationTimeoutMs); });
      const proof = clone(await Promise.race([verifyPermit({ scope, permit, phase, signal: controller.signal }), timeout]));
      if (proof === null) fail("EXECUTOR_GENERATION_PROOF_ABSENT");
      const at = now(), observed = Date.parse(proof?.observed_at), expires = Date.parse(proof?.expires_at);
      if (!validAuthority(proof, scope) || proof.phase !== phase
        || observed > at || at - observed > 2000 || expires <= at || expires - at > 180_000)
        fail("EXECUTOR_GENERATION_PROOF_INVALID");
      return proof;
    } catch (error) {
      if (error instanceof ExecutorRejection) throw error;
      fail("EXECUTOR_GENERATION_AUTHORITY_UNAVAILABLE");
    } finally { clearTimeout(timer); }
  }
  async function barrier(value, permit, recoverPending = null) {
    const scope = nativeScope(value), key = scope.trading_engine_id;
    if (barriers.has(key)) fail("EXECUTOR_GENERATION_HANDOFF_PENDING", 409);
    barriers.add(key); epochs.set(key, (epochs.get(key) ?? 0) + 1);
    try { return await serial(scope, () => exclusive(scope, async (state, save) => {
      let proof;
      try { proof = await verified(scope, permit, "BARRIER_PENDING"); }
      catch (error) {
        if (error.code !== "EXECUTOR_GENERATION_PROOF_ABSENT" || !state.authority) throw error;
        proof = await verified(scope, permit, "ACTIVE");
        if (!sameAuthority(state.authority, proof)) fail("EXECUTOR_GENERATION_STALE", 409);
      }
      if (state.authority && (proof.generation < state.authority.generation
        || proof.generation === state.authority.generation && !sameAuthority(state.authority, proof)))
        fail("EXECUTOR_GENERATION_STALE", 409);
      if (state.pending !== null) {
        if (typeof recoverPending !== "function" || !await recoverPending(clone(state.pending)))
          fail("EXECUTOR_GENERATION_AMBIGUOUS_OPERATION");
        state.pending = null; await save(state);
      }
      const replayed = state.authority !== null && sameAuthority(state.authority, proof);
      if (!replayed) {
        state.authority = proof; state.sequence++;
        await save(state);
      }
      return { protocol: 1, scope: clone(proof.scope), owner_id: proof.owner_id, generation: proof.generation, source: proof.source, control: proof.control,
        barrier_sequence: state.sequence, replayed, settled: true, observed_at: new Date(now()).toISOString() };
    })); } finally { barriers.delete(key); }
  }
  async function execute(value, permit, descriptor, work, recoverPending = null) {
    const scope = nativeScope(value), operation = operationIdentity(descriptor), key = scope.trading_engine_id;
    const epoch = epochs.get(key) ?? 0, queuedDuringHandoff = barriers.has(key);
    return serial(scope, () => exclusive(scope, async (state, save) => {
      let proof = null, prepared = false, attempted = false;
      const priorClaimAbsent = state.pending === null && operation.journal_key !== undefined
        && await privateText(join(journalRoot, operation.journal_kind, `${sha256(operation.journal_key)}.pending`)) === null
        && await privateText(join(journalRoot, operation.journal_kind, `${sha256(operation.journal_key)}.json`)) === null;
      const rejectAuthority = error => {
        if (priorClaimAbsent && !attempted && state.authority && operation.request_origin
          && error instanceof ExecutorRejection && AUTHORITY_REJECTIONS.has(error.code)) {
          const evidence = persistGenerationUnsentEvidence({ directory, secret: evidenceSecret, scope,
            authority: state.authority, operation, errorCode: error.code, now: now() });
          throw new GenerationAuthorityNotSubmitted(error.code, error.status, evidence);
        }
        throw error;
      };
      if (queuedDuringHandoff || barriers.has(key) || (epochs.get(key) ?? 0) !== epoch)
        rejectAuthority(new ExecutorRejection("EXECUTOR_GENERATION_HANDOFF_PENDING", 409));
      if (state.authority) {
        try {
          proof = await verified(scope, permit, "ACTIVE");
          if (!sameAuthority(state.authority, proof)) fail("EXECUTOR_GENERATION_STALE", 409);
        } catch (error) { rejectAuthority(error); }
      } else if (permit !== null && permit !== undefined) fail("EXECUTOR_GENERATION_NOT_INSTALLED", 409);
      if (state.pending !== null) {
        if (!same(state.pending.operation, operation, ["action", "client_order_id", "body_sha256"])
          || typeof recoverPending !== "function") fail("EXECUTOR_GENERATION_AMBIGUOUS_OPERATION");
        const recovered = await recoverPending();
        if (recovered === null || recovered === undefined) fail("EXECUTOR_GENERATION_AMBIGUOUS_OPERATION");
        state.pending = null; await save(state);
        return recovered;
      }
      const assertDispatchReady = () => {
        const at = now();
        if ((epochs.get(key) ?? 0) !== epoch || barriers.has(key)
          || proof && (Date.parse(proof.expires_at) <= at || at - Date.parse(proof.observed_at) > 2000))
          rejectAuthority(new ExecutorPreDispatchRejection("EXECUTOR_GENERATION_EXPIRED_OR_FENCED", 503));
        if (!prepared || attempted) throw new ExecutorPreDispatchRejection("EXECUTOR_GENERATION_DISPATCH_INVALID", 503);
        attempted = true;
      };
      const beforeDispatch = async () => {
        if (prepared) throw new ExecutorPreDispatchRejection("EXECUTOR_GENERATION_DISPATCH_INVALID", 503);
        if (state.authority) {
          try {
            proof = await verified(scope, permit, "ACTIVE");
            if (!sameAuthority(state.authority, proof)) fail("EXECUTOR_GENERATION_STALE", 409);
          } catch (error) { rejectAuthority(error); }
        }
        if ((epochs.get(key) ?? 0) !== epoch || barriers.has(key))
          rejectAuthority(new ExecutorPreDispatchRejection("EXECUTOR_GENERATION_EXPIRED_OR_FENCED", 503));
        state.pending = { operation, authority: proof, dispatch_id: randomUUID(), prepared_at: new Date(now()).toISOString() };
        await save(state); prepared = true;
      };
      try {
        const result = await work(Object.freeze({ beforeDispatch, assertDispatchReady }));
        if (prepared) { state.pending = null; await save(state); }
        return result;
      } catch (error) {
        // No physical fetch was started in this invocation; only our own new
        // sidecar can be removed. Existing order/cancel journals never change.
        if (prepared && !attempted) { state.pending = null; await save(state); }
        throw error;
      }
    }));
  }
  async function inspect(value) {
    const scope = nativeScope(value), state = await privateJson(paths(scope).file);
    if (state) validateState(state, scope);
    return state ? clone(state) : null;
  }
  async function readUnsent(value, permit, input, queryOwned) {
    const scope = nativeScope(value);
    if (!input || !["CREATE_ORDER", "CANCEL_ORDER"].includes(input.action)
      || !/^[a-zA-Z0-9_-]{1,36}$/.test(input.clientOrderId ?? "")
      || !/^[a-zA-Z0-9:_-]{8,160}$/.test(input.decisionId ?? "")
      || input.originBodyHash !== undefined && !/^[a-f0-9]{64}$/.test(input.originBodyHash))
      fail("EXECUTOR_GENERATION_OPERATION_INVALID", 403);
    return serial(scope, () => exclusive(scope, async state => {
      if (!state.authority) {
        // Absence is distinguishable from damaged/lost authority. A genuine
        // legacy engine with no durable generation evidence may use its old
        // attestation; an existing record without its marker remains closed.
        readGenerationUnsentEvidence({ directory, secret: evidenceSecret, scope, ...input });
        fail("EXECUTOR_GENERATION_AMBIGUOUS_OPERATION");
      }
      if (state.pending !== null) fail("EXECUTOR_GENERATION_AMBIGUOUS_OPERATION");
      const proof = await verified(scope, permit, "ACTIVE");
      if (!sameAuthority(state.authority, proof)) fail("EXECUTOR_GENERATION_STALE", 409);
      const evidence = readGenerationUnsentEvidence({ directory, secret: evidenceSecret, scope: proof.scope, ...input });
      const stem = join(journalRoot, evidence.journal_kind, sha256(evidence.journal_key));
      await assertPrivateDirectory(join(journalRoot, evidence.journal_kind));
      const absent = async () => {
        if (await privateText(`${stem}.pending`) !== null || await privateText(`${stem}.json`) !== null)
          fail("EXECUTOR_GENERATION_RECOVERY_JOURNAL_UNPROVEN");
      };
      await absent();
      // Persistently fence delayed envelopes before and after the exact GET.
      // CREATE and CANCEL check this timestamp at their final native boundary.
      const previousFence = await privateText(`${stem}.fence`);
      if (previousFence !== null && !Number.isSafeInteger(Number(previousFence)))
        fail("EXECUTOR_GENERATION_UNSENT_INVALID");
      await durableReplace(`${stem}.fence`, Math.max(now(), Number(previousFence ?? 0)));
      const observed = await queryOwned(evidence);
      if (input.action === "CREATE_ORDER" ? observed !== null
        : !observed || String(observed.orderId) !== evidence.order_id)
        fail("EXECUTOR_GENERATION_UNSENT_ORDER_EXISTS", 409);
      await absent();
      const confirmed = await verified(scope, permit, "ACTIVE");
      if (!sameAuthority(proof, confirmed)) fail("EXECUTOR_GENERATION_STALE", 409);
      return evidence;
    }));
  }
  return Object.freeze({ barrier, execute, inspect, readUnsent });
}
