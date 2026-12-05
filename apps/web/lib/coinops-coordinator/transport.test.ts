import assert from "node:assert/strict";
import test from "node:test";
import { createHash } from "node:crypto";
import { installLiveCoordinatorBarrier, createLiveExecutorOrder, cancelLiveExecutorOrder, readLiveGenerationUnsentOrder } from "../execution/live-executor-transport.ts";
import { signAccountOrderUnsentProof, AccountOrderNotSubmitted } from "../execution/account-order-unsent-proof.ts";
import { withCoordinatorActor, withCoordinatorInvocation, setCoordinatorAuthority } from "./context.ts";
const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const engine = { operator_id: uuid(1), exchange_account_id: uuid(2), trading_engine_id: uuid(3), symbol: "SOLUSDT", quote_asset: "USDT" };
const target = { shardId: "executor-02", base: "https://203.0.113.2", ip: "203.0.113.2", secret: "isolated-hmac-fixture-".repeat(3) };
const authority = { run_id: uuid(4), tenant_id: uuid(5), trading_engine_id: uuid(3), shard_id: target.shardId,
  owner_id: uuid(6), generation: 8, source: "NODE_COORDINATOR" as const, control: false,
  expires_at: new Date(Date.now() + 180000).toISOString(), handle: "a".repeat(64) };
const context = <T>(work: () => Promise<T>) => withCoordinatorActor("NODE_COORDINATOR", false,
  () => withCoordinatorInvocation(() => { setCoordinatorAuthority({ ...authority }); return work(); }));

test("Executor02 barrier uses a UUID request, independent opaque header and nested exact ACK", async () => {
  let calls = 0;
  await context(() => installLiveCoordinatorBarrier(engine, async (_url, init) => {
    calls++; const body = JSON.parse(String(init?.body)), headers = new Headers(init?.headers);
    assert.match(body.request_id, /^[a-f0-9-]{36}$/); assert.equal(body.decision_id, body.request_id);
    assert.equal(body.idempotency_key, `GENERATION_BARRIER:${body.request_id}`);
    assert.equal(headers.get("x-coinops-coordinator-authority"), authority.handle);
    assert.equal(String(init?.body).includes(authority.handle), false); assert.equal(init?.redirect, "error");
    return Response.json({ protocol: 1, scope: { ...engine, environment: "REAL", executor_shard_id: target.shardId,
      run_id: authority.run_id, tenant_id: authority.tenant_id }, owner_id: authority.owner_id,
      generation: authority.generation, source: authority.source, control: false, settled: true, barrier_sequence: 1 });
  }, async () => target));
  assert.equal(calls, 1);
  await assert.rejects(context(() => installLiveCoordinatorBarrier(engine, async () => Response.json({
    protocol: 1, scope: { ...engine, environment: "REAL", executor_shard_id: "executor-01" }, settled: true,
  }), async () => target)), /NATIVE_ACK_REQUIRED|SCOPE_MISMATCH|SHARD_MISMATCH/);
});

test("durable generation rejection is scoped to the current run and original decision, never a missing-order inference", async () => {
  for (const variant of ["valid", "foreign-run", "foreign-decision", "wrong-origin", "not-found", "corrupt", "timeout"]) {
    let calls = 0;
    const work = () => context(() => readLiveGenerationUnsentOrder(engine, "owned-initial", "fixture-initial-decision", "CREATE_ORDER",
      async (_url, init) => {
        calls++; const raw = String(init?.body), input = JSON.parse(raw), headers = new Headers(init?.headers);
        assert.equal(headers.get("x-coinops-coordinator-authority"), authority.handle);
        assert.equal(input.origin_decision_id, input.decision_id);
        assert.equal(input.idempotency_key, `GENERATION_UNSENT:${input.request_id}`);
        if (variant === "timeout") throw Error("isolated lost reply");
        if (variant === "not-found" || variant === "corrupt") return Response.json({ error: variant === "not-found"
          ? "EXECUTOR_GENERATION_UNSENT_NOT_FOUND" : "EXECUTOR_GENERATION_UNSENT_INVALID" }, { status: variant === "not-found" ? 404 : 503 });
        const scope = { ...engine, executor_shard_id: target.shardId, environment: "REAL", clientOrderId: input.clientOrderId,
          decision_id: input.decision_id, request_nonce: headers.get("x-coinops-nonce")!,
          reason: "EXECUTOR_GENERATION_AUTHORITY" as const, action: "CREATE_ORDER" as const,
          error_code: "EXECUTOR_GENERATION_AUTHORITY_UNAVAILABLE", origin_body_sha256: "c".repeat(64),
          origin_run_id: variant === "foreign-run" ? uuid(99) : authority.run_id,
          origin_decision_id: variant === "foreign-decision" ? "foreign-decision" : input.decision_id };
        if (variant === "foreign-decision") {
          // A tampered receipt cannot pass HMAC verification merely because
          // the caller supplies the correct query identity.
          const replacementScope = { ...scope, origin_decision_id: input.decision_id };
          const good = signAccountOrderUnsentProof(target.secret, replacementScope, createHash("sha256").update(raw).digest("hex"));
          const receipt = JSON.parse(Buffer.from(good.receipt, "base64url").toString()); receipt.origin_decision_id = "foreign-decision";
          return Response.json({ ...engine, environment: "REAL", executor_shard_id: target.shardId,
            origin_body_sha256: scope.origin_body_sha256, unsent_proof: { ...good, receipt: Buffer.from(JSON.stringify(receipt)).toString("base64url") } });
        }
        const proof = signAccountOrderUnsentProof(target.secret, scope, createHash("sha256").update(raw).digest("hex"));
        return Response.json({ ...engine, environment: "REAL", executor_shard_id: target.shardId,
          origin_body_sha256: variant === "wrong-origin" ? "d".repeat(64) : scope.origin_body_sha256, unsent_proof: proof });
      }, async () => target));
    await assert.rejects(work(), error => variant === "valid" ? error instanceof AccountOrderNotSubmitted
      && error.receipt.origin_run_id === authority.run_id && error.receipt.origin_decision_id === "fixture-initial-decision"
      : !(error instanceof AccountOrderNotSubmitted));
    assert.equal(calls, 1);
  }
});

test("only exact generation HMAC receipts prove CREATE or CANCEL unsent; no financial request is retried", async () => {
  for (const action of ["CREATE_ORDER", "CANCEL_ORDER"] as const) {
    for (const variant of ["valid", "wrong-action", "wrong-error", "bare-error", "timeout"]) {
      let calls = 0;
      const run = () => context(async () => {
        const fetcher: typeof fetch = async (_url, init) => {
          calls++; if (variant === "timeout") throw Error("isolated network timeout");
          const raw = String(init?.body), body = JSON.parse(raw), headers = new Headers(init?.headers);
          const proofScope = { ...engine, executor_shard_id: target.shardId, environment: "REAL", clientOrderId: body.clientOrderId,
            decision_id: body.decision_id, request_nonce: headers.get("x-coinops-nonce")!,
            reason: "EXECUTOR_GENERATION_AUTHORITY" as const,
            action: variant === "wrong-action" ? action === "CREATE_ORDER" ? "CANCEL_ORDER" as const : "CREATE_ORDER" as const : action,
            error_code: variant === "wrong-error" ? "EXECUTOR_GENERATION_STALE" : "EXECUTOR_GENERATION_AUTHORITY_UNAVAILABLE" };
          const proof = signAccountOrderUnsentProof(target.secret, proofScope, createHash("sha256").update(raw).digest("hex"));
          return Response.json({ error: "EXECUTOR_GENERATION_AUTHORITY_UNAVAILABLE",
            ...(variant === "bare-error" ? {} : { unsent_proof: proof }) }, { status: 503 });
        };
        return action === "CREATE_ORDER" ? createLiveExecutorOrder({ clientOrderId: "owned-new-buy", side: "BUY", purpose: "ENTRY" },
          engine, "fixture-generation-decision", fetcher, async () => target)
          : cancelLiveExecutorOrder({ symbol: engine.symbol, clientOrderId: "owned-next-buy", orderId: "123", onlyUnfilled: true },
            engine, fetcher, async () => target);
      });
      await assert.rejects(run(), error => variant === "valid" ? error instanceof AccountOrderNotSubmitted
        && error.receipt.action === action && error.receipt.reason === "EXECUTOR_GENERATION_AUTHORITY"
        : !(error instanceof AccountOrderNotSubmitted));
      assert.equal(calls, 1);
    }
  }
});
