import assert from "node:assert/strict";
import { performance } from "node:perf_hooks";
import { readFileSync } from "node:fs";
import test from "node:test";
import { createDataIoScope, runWithDataIoScope, closeDataIoScope, dataIoCategory,
  startDataIoRequest, observeDataIoResponse } from "./data-io-telemetry.ts";
import { fetchOperationalData } from "./no-store-fetch.ts";
import { observeOperationalJob, type JobAudit } from "../coinops-observability/job-audit.ts";

const endpoint = "https://otdfpmsegjxpqrzisfmi.supabase.co/rest/v1/robot_v1_live_orders?private=never-store";
const options: RequestInit = { headers: { "accept-profile": "coinops" } };
test("restricted coordinator wrappers retain the canonical ledger/routing categories without storing identifiers", () => {
  for (const [resource, category] of [["rpc/coordinator_read_live_ledger_snapshot_compact_v4", "LEDGER"],
    ["coordinator_slot_gain_totals", "LEDGER"], ["rpc/coordinator_read_executor_engine_binding", "ROUTING"],
    ["coordinator_account_executor_connections", "ROUTING"], ["coordinator_executor_shards", "ROUTING"]])
    assert.equal(dataIoCategory(`https://otdfpmsegjxpqrzisfmi.supabase.co/rest/v1/${resource}?private=never-store`, options), category);
});
const bytes = (text: string) => new TextEncoder().encode(text);
const metric = async <T,>(work: () => Promise<T>) => {
  const scope = createDataIoScope(), result = await runWithDataIoScope(scope, work);
  return { result, summary: closeDataIoScope(scope) };
};
async function mocked<T>(fetcher: typeof fetch, work: () => Promise<T>) {
  const previous = globalThis.fetch;globalThis.fetch = fetcher;
  try { return await work(); } finally { globalThis.fetch = previous; }
}

test("counts actual decoded UTF8 chunks, never Content-Length/compressed billing bytes; preserves HTTP metadata", async () => {
  const content = "{\"texto\":\"á😀\"}", original = new Response(content, { status: 206, statusText: "Partial Content",
    headers: { "content-type": "application/json", "content-encoding": "gzip", "content-length": "3", "content-range": "0-0/1" } });
  Object.defineProperties(original, { url: { value: "https://fixture.invalid/final" }, redirected: { value: true }, type: { value: "basic" } });
  Object.defineProperty(original, "clone", { value: () => { throw new Error("Instrumentation must not clone"); } });
  await mocked(async () => original, async () => {
    const { result, summary } = await metric(async () => {
      const response = await fetchOperationalData(endpoint, options);
      assert.equal(response.status, 206);assert.equal(response.statusText, "Partial Content");assert.equal(response.headers, original.headers);
      assert.equal(response.url, original.url);assert.equal(response.redirected, true);assert.equal(response.type, "basic");
      assert.equal(response.bodyUsed, false);const result = await response.json();assert.equal(response.bodyUsed, true);return result;
    });
    assert.deepEqual(result, { texto: "á😀" });
    assert.equal(summary?.metric, "decoded_payload_bytes");assert.equal(summary?.categories.LEDGER?.decoded_payload_bytes, bytes(content).byteLength);
    assert.deepEqual(summary?.categories.LEDGER, { requests: 1, responses: 1, request_errors: 0, decoded_payload_bytes: bytes(content).byteLength,
      completed: 1, cancelled: 0, body_errors: 0, unmeasured: 0, open_responses: 0 });
    assert.doesNotMatch(JSON.stringify(summary), /private|never-store|fixture|headers|texto/);
  });
});

test("lazy stream does not prefetch, clone or copy a payload chunk", async () => {
  const scope = createDataIoScope(), chunk = bytes("same chunk");let pulls = 0;
  const original = new Response(new ReadableStream<Uint8Array>({ pull(controller) { pulls++;controller.enqueue(chunk); } }, { highWaterMark: 0 }));
  await runWithDataIoScope(scope, async () => {
    const response = observeDataIoResponse(original, startDataIoRequest(endpoint, options));
    await Promise.resolve();assert.equal(pulls, 0);assert.equal(original.body?.locked, false);
    const reader = response.body!.getReader(), observed = await reader.read();
    assert.equal(observed.value, chunk);await Promise.resolve();assert.equal(pulls, 1);
    await reader.cancel();
  });
  assert.equal(closeDataIoScope(scope)?.categories.LEDGER?.cancelled, 1);
});

test("consumer clones preserve metadata and count the upstream payload only once", async () => {
  await mocked(async () => {
    const response = new Response("payload");Object.defineProperty(response, "url", { value: "https://fixture.invalid/final" });return response;
  }, async () => {
    const { summary } = await metric(async () => {
      const response = await fetchOperationalData(endpoint, options), clone = response.clone();
      assert.equal(clone.url, response.url);assert.equal(clone.headers, response.headers);
      assert.deepEqual(await Promise.all([response.text(), clone.text()]), ["payload", "payload"]);
    });
    assert.equal(summary?.categories.LEDGER?.decoded_payload_bytes, 7);assert.equal(summary?.categories.LEDGER?.responses, 1);
  });
});

test("partial cancellation forwards the original reason and records incomplete consumption", async () => {
  const reason = { private: "cancel-reason" };let observedReason: unknown;
  await mocked(async () => new Response(new ReadableStream<Uint8Array>({ pull(c) { c.enqueue(bytes("1234")); },
    cancel(value) { observedReason = value; } }, { highWaterMark: 0 })), async () => {
    const { summary } = await metric(async () => {
      const reader = (await fetchOperationalData(endpoint, options)).body!.getReader();await reader.read();await reader.cancel(reason);
    });
    assert.equal(observedReason, reason);assert.equal(summary?.categories.LEDGER?.decoded_payload_bytes, 4);
    assert.equal(summary?.categories.LEDGER?.cancelled, 1);assert.equal(summary?.categories.LEDGER?.completed, 0);
  });
});

test("cancellation racing a pending source read settles without a diagnostic stream error", async () => {
  const scope = createDataIoScope();let cancellations = 0;
  const source = new Response(new ReadableStream<Uint8Array>({ cancel() { cancellations++; } }, { highWaterMark: 0 }));
  await runWithDataIoScope(scope, async () => {
    const response = observeDataIoResponse(source, startDataIoRequest(endpoint, options));
    const reader = response.body!.getReader(), pending = reader.read();
    await Promise.resolve();await reader.cancel("stop");assert.equal((await pending).done, true);
  });
  const result = closeDataIoScope(scope)?.categories.LEDGER;
  assert.equal(cancellations, 1);assert.equal(result?.cancelled, 1);assert.equal(result?.body_errors, 0);
});

test("request errors/body aborts retain identity, signal/method/headers and cache no-store without retry", async () => {
  const controller = new AbortController(), failure = new Error("private transport failure");let requests = 0;
  const headers = new Headers({ "content-profile": "coinops" });
  await mocked(async (_input, init) => {
    requests++;assert.equal(init?.signal, controller.signal);assert.equal(init?.method, "POST");assert.equal(init?.headers, headers);
    assert.equal(init?.body, "request-body");assert.equal(init?.cache, "no-store");throw failure;
  }, async () => {
    const { summary } = await metric(async () => {
      await assert.rejects(fetchOperationalData(endpoint, { method: "POST", headers, body: "request-body", signal: controller.signal, cache: "force-cache" }), e => e === failure);
    });
    assert.equal(requests, 1);assert.equal(summary?.categories.LEDGER?.request_errors, 1);assert.equal(summary?.categories.LEDGER?.responses, 0);
  });
  const abort = new DOMException("cancelled", "AbortError");
  await mocked(async () => new Response(new ReadableStream<Uint8Array>({ start(c) { c.enqueue(bytes("12"));c.error(abort); } })), async () => {
    const { summary } = await metric(async () => { await assert.rejects((await fetchOperationalData(endpoint, options)).text(), e => e === abort); });
    assert.equal(summary?.categories.LEDGER?.body_errors, 1);assert.equal(summary?.categories.LEDGER?.completed, 0);
  });
});

test("no active context, other host/schema and opaque/unsupported responses retain business behavior", async () => {
  const original = new Response("unmodified");
  await mocked(async () => original, async () => { assert.equal(await fetchOperationalData(endpoint, options), original); });
  assert.equal(dataIoCategory(endpoint, { headers: { "accept-profile": "public" } }), null);
  assert.equal(dataIoCategory(endpoint.replace("otdfpmsegjxpqrzisfmi", "other-product"), options), null);
  assert.equal(dataIoCategory(endpoint, {}), null);
  assert.equal(dataIoCategory(new Request(endpoint, options), { headers: { "accept-profile": "public" } }), null);
  const scope = createDataIoScope();
  await runWithDataIoScope(scope, async () => {
    const response = Response.error();assert.equal(observeDataIoResponse(response, startDataIoRequest(endpoint, options)), response);
  });
  // Native error responses have a null body: no invented payload bytes.
  assert.equal(closeDataIoScope(scope)?.categories.LEDGER?.decoded_payload_bytes, 0);
});

test("concurrent invocations and late/other-shard consumers never share counters", async () => {
  const first = createDataIoScope(), second = createDataIoScope();let release: () => void = () => {};
  const wait = new Promise<void>(resolve => { release = resolve; });
  await mocked(async input => new Response(String(input).includes("first") ? "111" : "2222222"), async () => {
    await Promise.all([
      runWithDataIoScope(first, async () => { const response = await fetchOperationalData(`${endpoint}&shard=first`, options);await wait;await response.text(); }),
      runWithDataIoScope(second, async () => { await (await fetchOperationalData(`${endpoint}&shard=second`, options)).text();release(); }),
    ]);
  });
  assert.equal(closeDataIoScope(first)?.categories.LEDGER?.decoded_payload_bytes, 3);
  assert.equal(closeDataIoScope(second)?.categories.LEDGER?.decoded_payload_bytes, 7);
  const lateScope = createDataIoScope();let late: Response;
  await mocked(async () => new Response("late"), async () => { late = await runWithDataIoScope(lateScope, () => fetchOperationalData(endpoint, options)); });
  const closed = closeDataIoScope(lateScope);assert.equal(closed?.categories.LEDGER?.open_responses, 1);
  await late!.text();assert.deepEqual(closeDataIoScope(lateScope), closed);
});

test("a broken diagnostic counter cannot break body consumption", async () => {
  const scope = createDataIoScope();
  await runWithDataIoScope(scope, async () => {
    const response = observeDataIoResponse(new Response("business survives"), startDataIoRequest(endpoint, options));
    Object.freeze(scope.categories.LEDGER);assert.equal(await response.text(), "business survives");
  });
});

test("authenticated job adds telemetry to the existing single audit, excluding its own persistence", async () => {
  const saved: JobAudit[] = [];let calls = 0;
  const req = new Request("https://fixture.invalid", { headers: { authorization: "Bearer fixture" } });
  await mocked(async () => { calls++;return new Response("12345"); }, async () => {
    await observeOperationalJob(req, "live-execution", async () => {
      await (await fetchOperationalData(endpoint, options)).text();return Response.json({ status: "COMPLETED" });
    }, { authorized: r => r.headers.get("authorization") === "Bearer fixture",
      persist: async value => { saved.push(value);await (await fetchOperationalData(endpoint, options)).text(); }, failure: () => assert.fail("unexpected audit failure") });
  });
  assert.equal(calls, 2);assert.equal(saved.length, 1);assert.equal(saved[0].data_io?.categories.LEDGER?.requests, 1);
  assert.equal(saved[0].data_io?.categories.LEDGER?.decoded_payload_bytes, 5);
  const unauthorized: JobAudit[] = [];
  await mocked(async () => new Response("no context"), async () => {
    await observeOperationalJob(new Request("https://fixture.invalid"), "live-execution", async () => {
      await (await fetchOperationalData(endpoint, options)).text();return new Response(null, { status: 401 });
    }, { authorized: () => false, persist: async value => { unauthorized.push(value); }, failure: () => {} });
  });
  assert.equal(unauthorized.length, 0);
  const source = readFileSync(new URL("./service-role.ts", import.meta.url), "utf8");assert.match(source, /x-client-info.*coinops-server/);
});

test("streaming fixture measures overhead without allocating a second full payload", async t => {
  const chunk = new Uint8Array(64 * 1024), size = 32 * 1024 * 1024, repeats = 9;
  async function consume(measured: boolean) {
    let chunks = 0, reads = 0, maximumAhead = 0;
    const original = new Response(new ReadableStream<Uint8Array>({ pull(c) {
      if (chunks * chunk.byteLength >= size) { c.close();return; }
      chunks++;maximumAhead = Math.max(maximumAhead, chunks - reads);c.enqueue(chunk);
    } }, { highWaterMark: 0 }));
    const scope = createDataIoScope(), started = performance.now();
    await runWithDataIoScope(scope, async () => {
      const response = measured ? observeDataIoResponse(original, startDataIoRequest(endpoint, options)) : original;
      const reader = response.body!.getReader();
      for (;;) { const item = await reader.read();if (item.done)break;assert.equal(item.value, chunk);reads++; }
    });
    const elapsed = performance.now() - started, summary = closeDataIoScope(scope);
    assert.equal(maximumAhead, 1);if (measured)assert.equal(summary?.categories.LEDGER?.decoded_payload_bytes, size);
    return elapsed;
  }
  await consume(false);await consume(true);
  const baseline: number[] = [], observed: number[] = [];
  for (let i = 0; i < repeats; i++) { baseline.push(await consume(false));observed.push(await consume(true)); }
  const median = (values: number[]) => [...values].sort((a,b) => a-b)[Math.floor(values.length/2)];
  t.diagnostic(JSON.stringify({ fixture_bytes_per_run: size, repeats, baseline_median_ms: Number(median(baseline).toFixed(3)), observed_median_ms: Number(median(observed).toFixed(3)),
    overhead_median_ms_per_mib: Number(((median(observed) - median(baseline)) / (size / 1024 ** 2)).toFixed(4)), max_unconsumed_chunks: 1,
    additional_full_payload_buffers: 0, metric: "decoded_payload_bytes_not_billable_egress" }));
});
