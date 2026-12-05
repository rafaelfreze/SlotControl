import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { resolve, join } from "node:path";
import { createMachineSessionProvider, validateMachineSession } from "./scoped-auth-session.ts";

const uid = "00000000-0000-4000-8000-000000000001", tenant = "00000000-0000-4000-8000-000000000002";
const identity = { role: "coinops_coordinator_writer" as const, tenantId: tenant, principalId: uid, shardId: "executor-02" };
const token = (exp: number, patch: Record<string, unknown> = {}) => ["eyJhbGciOiJIUzI1NiJ9", Buffer.from(JSON.stringify({
  role: identity.role, sub: uid, session_id: "00000000-0000-4000-8000-000000000003", aud: "authenticated",
  iss: "https://otdfpmsegjxpqrzisfmi.supabase.co/auth/v1", iat: exp - 3600, exp,
  app_metadata: { coinops_machine: { kind: "COORDINATOR", tenant_id: tenant, shard_id: "executor-02", environment: "REAL", protocol: 1 } },
  ...patch })).toString("base64url"), "ZmFrZS1zaWduYXR1cmU"].join(".");
const pair = (exp: number, refresh = "a1b2c3d4e5f6") => ({ access_token: token(exp), refresh_token: refresh });
async function fixture(work: (file: string) => Promise<void>) {
  const parent = resolve("test-results/coinops-v7-session"); await mkdir(parent, { recursive: true });
  const folder = await mkdtemp(join(parent, "session-"));
  try { await work(join(folder, "session.json")); } finally { await rm(folder, { recursive: true, force: true }); }
}

test("restricted machine sessions reject a service key, another role, tenant, principal or environment", () => {
  const good = pair(Math.floor(Date.now() / 1000) + 3600);
  assert.equal(validateMachineSession(good, identity).session.access_token, good.access_token);
  for (const patch of [{ role: "service_role" }, { role: "authenticated" }, { sub: tenant }, { iss: "https://foreign.invalid/auth/v1" },
    { app_metadata: { coinops_machine: { tenant_id: tenant, shard_id: "executor-01" } } }])
    assert.throws(() => validateMachineSession({ ...good, access_token: token(4_000_000_000, patch) }, identity), /SESSION_INVALID/);
});

test("native Auth twelve-character refresh tokens pass for writer and fence, while eleven characters fail closed", () => {
  for (const role of ["coinops_coordinator_writer", "coinops_executor_fence"] as const) {
    const settings = { ...identity, role };
    const access = token(Math.floor(Date.now() / 1000) + 3600, { role,
      app_metadata: { coinops_machine: { kind: role === "coinops_coordinator_writer" ? "COORDINATOR" : "EXECUTOR_FENCE",
        tenant_id: tenant, shard_id: "executor-02", environment: "REAL", protocol: 1 } } });
    const session = { access_token: access, refresh_token: "a1b2c3d4e5f6" };
    assert.equal(session.refresh_token.length, 12);
    assert.deepEqual(validateMachineSession(session, settings).session, session);
    assert.throws(() => validateMachineSession({ ...session, refresh_token: session.refresh_token.slice(0, 11) }, settings), /SESSION_INVALID/);
  }
});

test("refresh is single-flight; replacement is persisted before the new token is returned, and survives restart", async () => fixture(async file => {
  const now = Date.now(), old = pair(Math.floor(now / 1000) + 20), next = pair(Math.floor(now / 1000) + 3600, "offline-refresh-token-child");
  await writeFile(file, JSON.stringify(old), { mode: 0o600 }); let requests = 0;
  const fetcher: typeof fetch = async (url, init) => {
    requests++; assert.equal(String(url), "https://otdfpmsegjxpqrzisfmi.supabase.co/auth/v1/token?grant_type=refresh_token");
    assert.equal(init?.redirect, "error"); assert.equal(JSON.parse(String(init?.body)).refresh_token, old.refresh_token);
    await new Promise(resolve => setTimeout(resolve, 5)); return Response.json(next);
  };
  const settings = { ...identity, file, publicKey: "sb_publishable_offline", now: () => now, fetcher };
  const provider = createMachineSessionProvider(settings);
  const tokens = await Promise.all(Array.from({ length: 10 }, () => provider.accessToken()));
  assert.equal(requests, 1); assert.ok(tokens.every(value => value === next.access_token));
  assert.deepEqual(JSON.parse(await readFile(file, "utf8")), next);
  assert.equal(await createMachineSessionProvider({ ...settings, fetcher: async () => assert.fail("Unexpired persisted token needs no Auth call") }).accessToken(), next.access_token);
}));

test("lost Auth reply keeps the persisted parent; serialized later refresh uses official parent recovery without admin credentials", async () => fixture(async file => {
  let clock = Date.now(), calls = 0; const old = pair(Math.floor(clock / 1000) + 30), next = pair(Math.floor(clock / 1000) + 3600, "offline-child-token");
  await writeFile(file, JSON.stringify(old), { mode: 0o600 });
  const provider = createMachineSessionProvider({ ...identity, file, publicKey: "sb_publishable_offline", now: () => clock,
    fetcher: async (_url, init) => {
      calls++; assert.equal(JSON.parse(String(init?.body)).refresh_token, old.refresh_token);
      if (calls === 1) throw Error("offline lost refresh ACK"); return Response.json(next);
    } });
  assert.equal(await provider.accessToken(), old.access_token); assert.equal(calls, 1);
  assert.equal(await provider.accessToken(), old.access_token); assert.equal(calls, 1, "bounded backoff, no request burst");
  assert.deepEqual(JSON.parse(await readFile(file, "utf8")), old);
  clock += 6000; assert.equal(await provider.accessToken(), next.access_token); assert.equal(calls, 2);
  assert.equal(provider.status().refresh_uncertain, false);
}));

test("Auth 429/503 never changes privilege or erases a valid token; expiry fails closed and invalid replacement is terminal", async () => fixture(async file => {
  let clock = Date.now(), calls = 0; const old = pair(Math.floor(clock / 1000) + 15);
  await writeFile(file, JSON.stringify(old), { mode: 0o600 });
  const provider = createMachineSessionProvider({ ...identity, file, publicKey: "sb_publishable_offline", now: () => clock,
    fetcher: async () => { calls++; return new Response("", { status: calls === 1 ? 429 : 503 }); } });
  assert.equal(await provider.accessToken(), old.access_token);
  clock += 20_000; await assert.rejects(provider.accessToken(), /REFRESH_UNCERTAIN/);
  assert.deepEqual(JSON.parse(await readFile(file, "utf8")), old);
  const invalid = createMachineSessionProvider({ ...identity, file, publicKey: "sb_publishable_offline", now: () => clock,
    fetcher: async () => Response.json({ ...old, access_token: token(Math.floor(clock / 1000) + 3600, { role: "service_role" }) }) });
  await assert.rejects(invalid.accessToken(), /SESSION_INVALID/); await assert.rejects(invalid.accessToken(), /SESSION_INVALID/);
}));

test("Auth 408 is finite uncertainty: expired access never escapes and a later retry uses the persisted parent", async () => fixture(async file => {
  let clock=Date.now(),calls=0;
  const old=pair(Math.floor(clock/1000)+30),next=pair(Math.floor(clock/1000)+3600,"offline-408-recovered-child");
  await writeFile(file,JSON.stringify(old),{mode:0o600});
  const provider=createMachineSessionProvider({...identity,file,publicKey:"sb_publishable_offline",now:()=>clock,
    fetcher:async(_url,init)=>{
      calls++;assert.equal(JSON.parse(String(init?.body)).refresh_token,old.refresh_token);
      return calls<=2?new Response("",{status:408}):Response.json(next);
    }});
  assert.equal(await provider.accessToken(),old.access_token);assert.equal(provider.status().refresh_uncertain,true);
  assert.equal(await provider.accessToken(),old.access_token);assert.equal(calls,1,"no burst inside five-second backoff");
  clock+=31_000;await assert.rejects(provider.accessToken(),/REFRESH_UNCERTAIN/);assert.equal(calls,2);
  await assert.rejects(provider.accessToken(),/REFRESH_DEFERRED/);assert.equal(calls,2);
  assert.deepEqual(JSON.parse(await readFile(file,"utf8")),old);
  clock+=6000;assert.equal(await provider.accessToken(),next.access_token);assert.equal(calls,3);
  assert.deepEqual(JSON.parse(await readFile(file,"utf8")),next);assert.equal(provider.status().refresh_uncertain,false);
}));
