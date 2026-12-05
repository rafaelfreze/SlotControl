import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { lstat, link, mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { coordinatorSessionTarget } from "./coordinator-session-envelope.mjs";
import { prepareCoordinatorRuntimeHost, runtimeHostPlan } from "./prepare-coordinator-runtime-host.mjs";

const uuid = id => `00000000-0000-4000-8000-${String(id).padStart(12, "0")}`;
const ownHmac = "offline_fixture_hmac_".repeat(3);
const fixtureToken = "SESSION_BODY_MUST_NOT_BE_READ";
const input = { shardId: "executor-01", tenantId: uuid(1), writerUid: uuid(2), fenceUid: uuid(3), runtimeSha: "a".repeat(40),
  publicApiKey: "sb_publishable_offline_fixture_test" };
const native = "/etc/coinops/live-executor.env", coordinator = "/etc/coinops/live-coordinator.env";
const writer = coordinatorSessionTarget("COORDINATOR", "executor-01"), fence = coordinatorSessionTarget("EXECUTOR_FENCE", "executor-01");

async function fixture(t, { shardId = input.shardId, nativeMore = "", omitNativeShard = false, identity, metadata } = {}) {
  const temp = await mkdtemp(join(await realpath(tmpdir()), "coinops-runtime-host-fixture-"));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const path = logical => join(temp, ...logical.split("/").filter(Boolean));
  const chosen = coordinatorSessionTarget("COORDINATOR", shardId);
  const shardLine = omitNativeShard ? "" : `COINOPS_EXECUTOR_SHARD_ID=${shardId}\r\n`;
  const original = Buffer.from(`  # original comment\r\n${shardLine}LIVE_EXECUTOR_EGRESS_IP='${chosen.ip}'\r\n`
    + `COINOPS_EXECUTOR_HMAC_SECRET="${ownHmac}"\r\nBINANCE_API_SECRET=never-copy-this-fixture\r\nOTHER_SETTING=preserve_me${nativeMore}`);
  const write = async (logical, body) => {
    await mkdir(dirname(path(logical)), { recursive: true });
    await writeFile(path(logical), body);
  };
  await write("/etc/passwd", "root:x:0:0:root:/root:/bin/bash\ncoinops-coordinator:x:901:902::/x:/usr/sbin/nologin\ncoinops-executor:x:903:904::/y:/usr/sbin/nologin\n");
  await write("/etc/group", "root:x:0:\ncoinops-coordinator:x:902:\ncoinops-executor:x:904:\n");
  await write(writer.path, fixtureToken);
  await write(fence.path, fixtureToken);
  await write(native, original);
  const virtual = new Map([
    [path("/etc/coinops"), { uid: 0, gid: 904, mode: 0o750 }],
    [path(native), { uid: 0, gid: 0, mode: 0o600 }],
    [path(coordinator), { uid: 0, gid: 902, mode: 0o640 }],
    ...[[writer.path, 901, 902], [fence.path, 903, 904]].flatMap(([p, uid, gid]) => [
      [path(p), { uid, gid, mode: 0o600 }], [dirname(path(p)), { uid, gid, mode: 0o700 }],
      [dirname(dirname(path(p))), { uid, gid, mode: 0o700 }],
    ]),
  ]);
  const changes = [];
  const deps = { path, identity: () => identity ?? { platform: "linux", uid: 0, addresses: [chosen.ip] },
    metadata: (target, stat) => metadata?.(target, { nlink: stat.nlink, ...virtual.get(target) })
      ?? { nlink: stat.nlink, ...(virtual.get(target) ?? { uid: 0, gid: 0, mode: 0o644 }) },
    setMetadata: async (_handle, info) => { changes.push(info); }, syncDirectory: async () => {} };
  return { deps, original, path, changes, write, run: overrides => prepareCoordinatorRuntimeHost({ ...input, shardId, ...overrides }, deps) };
}

test("default CLI emits public plan without requiring stdin, host setup or private reads", () => {
  const file = fileURLToPath(new URL("./prepare-coordinator-runtime-host.mjs", import.meta.url));
  const output = JSON.parse(execFileSync(process.execPath, [file], { encoding: "utf8", input: "bad stdin", timeout: 3000 }));
  assert.deepEqual(output, runtimeHostPlan());
  assert.equal(JSON.stringify(output).includes(ownHmac), false);
});

test("Executor 01 preserves exact native bytes and prepares only the own local coordinator", async t => {
  const f = await fixture(t);
  const result = await f.run();
  assert.deepEqual(result, { status: "LOCAL_RUNTIME_ENV_VERIFIED", shard_id: "executor-01", native_existing_bytes_preserved: true,
    native_bindings_appended: 4, coordinator_env: "CREATED", session_metadata_verified: true,
    session_bodies_read: false, services_restarted: false });
  const nativeCurrent = await readFile(f.path(native));
  assert.ok(nativeCurrent.subarray(0, f.original.length).equals(f.original));
  assert.deepEqual(nativeCurrent.subarray(f.original.length).toString().slice(1).trim().split("\n"), [
    `COINOPS_FENCE_SESSION_PATH=${fence.path}`, `COINOPS_FENCE_PRINCIPAL_ID=${input.fenceUid}`,
    `COINOPS_SERVICE_TENANT_ID=${input.tenantId}`, `NEXT_PUBLIC_SUPABASE_ANON_KEY=${input.publicApiKey}`,
  ]);
  const coordinatorText = await readFile(f.path(coordinator), "utf8");
  assert.match(coordinatorText, /^COINOPS_COORDINATOR_MODE=LIVE$/m);
  assert.match(coordinatorText, /^LIVE_EXECUTOR_BASE_URL=https:\/\/46\.101\.104\.48$/m);
  assert.match(coordinatorText, /^LIVE_EXECUTOR_VALIDATED_VERSION=a{40}$/m);
  assert.ok(coordinatorText.includes(`COINOPS_EXECUTOR_HMAC_SECRET=${ownHmac}\n`));
  assert.doesNotMatch(coordinatorText, /BINANCE_API|COINOPS_EXECUTOR_02|CRON_SECRET|SERVICE_ROLE|SESSION_PATH|BUNDLE_SHA256|COINOPS_COORDINATOR_RELEASE/);
  assert.equal((await readFile(f.path(fence.path), "utf8")), fixtureToken);
  assert.equal(JSON.stringify(result).includes(ownHmac), false);
  assert.deepEqual(f.changes, [{ uid: 0, mode: 0o600, gid: 0 }, { uid: 0, gid: 902, mode: 0o640 }]);
  const before = await lstat(f.path(native));
  const again = await f.run();
  assert.equal(again.native_bindings_appended, 0);
  assert.equal(again.coordinator_env, "MATCHED");
  assert.equal((await lstat(f.path(native))).ino, before.ino);
  assert.deepEqual(await readdir(dirname(f.path(native))), ["live-coordinator.env", "live-executor.env"]);
});

test("Executor 02 writes only the own shard JSON as a single-quoted systemd value", async t => {
  const f = await fixture(t, { shardId: "executor-02" });
  await f.run();
  const out = await readFile(f.path(coordinator), "utf8");
  const row = /^COINOPS_EXECUTOR_02_CONFIG_JSON='(.*)'$/m.exec(out);
  assert.deepEqual(JSON.parse(row[1]), { egressIp: "164.90.223.159", baseUrl: "https://164.90.223.159",
    hmacSecret: ownHmac, validatedVersion: input.runtimeSha });
  assert.doesNotMatch(out, /LIVE_EXECUTOR_EGRESS_IP|LIVE_EXECUTOR_BASE_URL|COINOPS_EXECUTOR_HMAC_SECRET|COINOPS_EXECUTOR_SHARDS_JSON/);
});

test("only the fixed Executor 01 binding accepts the legacy native env without a shard field", async t => {
  const first = await fixture(t, { omitNativeShard: true });
  assert.equal((await first.run()).status, "LOCAL_RUNTIME_ENV_VERIFIED");
  const prepared = await readFile(first.path(native));
  assert.ok(prepared.subarray(0, first.original.length).equals(first.original));
  assert.doesNotMatch(prepared.toString(), /COINOPS_EXECUTOR_SHARD_ID/);

  const wrongIp = await fixture(t, { omitNativeShard: true });
  await wrongIp.write(native, wrongIp.original.toString().replace("46.101.104.48", "203.0.113.1"));
  await assert.rejects(wrongIp.run(), /NATIVE_SCOPE_DENIED/);
  assert.deepEqual(wrongIp.changes, []);

  const second = await fixture(t, { shardId: "executor-02", omitNativeShard: true });
  await assert.rejects(second.run(), /NATIVE_SCOPE_DENIED/);
  assert.deepEqual(await readFile(second.path(native)), second.original);
  assert.deepEqual(second.changes, []);
});

test("foreign host, foreign API key or extra private input cannot reach a write", async t => {
  const f = await fixture(t, { identity: { platform: "linux", uid: 0, addresses: ["164.90.223.159"] } });
  await assert.rejects(f.run(), /HOST_IDENTITY_DENIED/);
  await assert.rejects(f.run({ publicApiKey: "sb_secret_offline_fixture" }), /INPUT_INVALID/);
  await assert.rejects(f.run({ executorHmac: ownHmac }), /INPUT_INVALID/);
  assert.deepEqual(await readFile(f.path(native)), f.original);
  assert.deepEqual(f.changes, []);
});

test("differing native binding or differing coordinator environment is preserved", async t => {
  const first = await fixture(t, { nativeMore: `\nCOINOPS_FENCE_PRINCIPAL_ID=${uuid(999)}` });
  await assert.rejects(first.run(), /NATIVE_BINDING_DIFFERS/);
  assert.deepEqual(await readFile(first.path(native)), first.original);
  const second = await fixture(t);
  await second.write(coordinator, "NODE_ENV=someone_else\n");
  await assert.rejects(second.run(), /COORDINATOR_ENV_DIFFERS/);
  assert.deepEqual(await readFile(second.path(native)), second.original);
  assert.equal(await readFile(second.path(coordinator), "utf8"), "NODE_ENV=someone_else\n");
});

test("hardlinks, session-owner mismatch and symlinked environment ancestors fail closed", async t => {
  const linked = await fixture(t);
  await link(linked.path(native), linked.path("/etc/coinops/other.env"));
  await assert.rejects(linked.run(), /PRIVATE_PATH_DENIED/);
  const foreign = await fixture(t, { metadata: (target, info) => target.includes("authority-auth") && target.endsWith("session.json")
    ? { ...info, uid: 901 } : undefined });
  await assert.rejects(foreign.run(), /PRIVATE_PATH_DENIED/);
  const junction = await fixture(t);
  const alias = junction.path("/etc/alias");
  await symlink(junction.path("/etc/coinops"), alias, process.platform === "win32" ? "junction" : "dir");
  const deps = { ...junction.deps, path: logical => logical.startsWith("/etc/coinops/")
    ? join(alias, logical.split("/").at(-1)) : junction.path(logical) };
  await assert.rejects(prepareCoordinatorRuntimeHost(input, deps), /PRIVATE_DIRECTORY_DENIED/);
});

test("a write-stage failure leaves production-shaped files untouched and removes private staging copies", async t => {
  const f = await fixture(t);
  const deps = { ...f.deps, setMetadata: async (_handle, meta) => {
    if (meta.mode === 0o640) throw Error("FIXTURE_MODE_FAILURE");
  } };
  await assert.rejects(prepareCoordinatorRuntimeHost(input, deps), /FIXTURE_MODE_FAILURE/);
  assert.deepEqual(await readFile(f.path(native)), f.original);
  assert.deepEqual(await readdir(dirname(f.path(native))), ["live-executor.env"]);
});

test("interruption after the native replacement resumes without appending a second set of bindings", async t => {
  const f = await fixture(t);
  const deps = { ...f.deps, syncDirectory: async () => { throw Error("FIXTURE_DIRECTORY_SYNC_FAILURE"); } };
  await assert.rejects(prepareCoordinatorRuntimeHost(input, deps), /FIXTURE_DIRECTORY_SYNC_FAILURE/);
  assert.deepEqual(await readdir(dirname(f.path(native))), ["live-executor.env"]);
  const previousNative = await readFile(f.path(native));
  assert.ok(previousNative.subarray(0, f.original.length).equals(f.original));
  const result = await f.run();
  assert.equal(result.native_bindings_appended, 0);
  assert.equal(result.coordinator_env, "CREATED");
  assert.deepEqual(await readFile(f.path(native)), previousNative);
});

test("the latest local native file wins if it changes during preparation", async t => {
  const f = await fixture(t);
  const external = Buffer.concat([f.original, Buffer.from("\nOTHER_DEVICE_SETTING=expected\n")]);
  const deps = { ...f.deps, setMetadata: async (_handle, info) => {
    if (info.mode === 0o640) await f.write(native, external);
  } };
  await assert.rejects(prepareCoordinatorRuntimeHost(input, deps), /PRIVATE_PATH_CHANGED/);
  assert.deepEqual(await readFile(f.path(native)), external);
  assert.deepEqual(await readdir(dirname(f.path(native))), ["live-executor.env"]);
});
