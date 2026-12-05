#!/usr/bin/env node
/** Prepare only the local executor/coordinator environment files. No service,
 * network, session-body or financial operation occurs here. */
import { constants } from "node:fs";
import { link, lstat, open, realpath, rename, unlink } from "node:fs/promises";
import { createHash, randomUUID } from "node:crypto";
import { networkInterfaces } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { COORDINATOR_ORIGIN, COORDINATOR_PROJECT, coordinatorSessionTarget, UUID_PATTERN } from "./coordinator-session-envelope.mjs";

const NAME = "COINOPS_RUNTIME_HOST_";
const fail = code => { throw Error(NAME + code); };
const nativePath = "/etc/coinops/live-executor.env";
const coordinatorPath = "/etc/coinops/live-coordinator.env";
const maxEnvBytes = 128 * 1024;
const publicFields = ["shardId", "tenantId", "writerUid", "fenceUid", "runtimeSha", "publicApiKey"];
const sha = bytes => createHash("sha256").update(bytes).digest("hex");
const mode = row => row.mode & 0o7777;
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const readKey = key => {
  if (typeof key !== "string" || key.length > 4096) return false;
  if (/^sb_publishable_[A-Za-z0-9_-]+$/.test(key)) return true;
  if (!/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(key)) return false;
  try {
    const payload = JSON.parse(Buffer.from(key.split(".")[1], "base64url"));
    return payload.role === "anon" && payload.ref === COORDINATOR_PROJECT;
  } catch { return false; }
};

export const runtimeHostPlan = () => ({ status: "PLAN_ONLY_NO_PRIVATE_READ_OR_WRITE", product: "CoinOps",
  environment: "REAL", project_ref: COORDINATOR_PROJECT, schema: "coinops", executor_shards: ["executor-01", "executor-02"],
  native_env: nativePath, coordinator_env: coordinatorPath, execute: "--execute", stdin_fields: [...publicFields],
  services_restarted: false, session_bodies_read: false });

function metadata(input) {
  if (!input || typeof input !== "object" || Array.isArray(input)
    || Object.keys(input).length !== publicFields.length || publicFields.some(key => !Object.hasOwn(input, key))
    || !["executor-01", "executor-02"].includes(input.shardId)
    || ![input.tenantId, input.writerUid, input.fenceUid].every(value => typeof value === "string" && UUID_PATTERN.test(value))
    || new Set([input.tenantId, input.writerUid, input.fenceUid]).size !== 3
    || typeof input.runtimeSha !== "string" || !/^[a-f0-9]{40}$/.test(input.runtimeSha) || !readKey(input.publicApiKey))
    fail("INPUT_INVALID");
  return input;
}

function hostIdentity() {
  return { platform: process.platform, uid: process.getuid?.(),
    addresses: Object.values(networkInterfaces()).flat().filter(row => row && (row.family === "IPv4" || row.family === 4))
      .map(row => row.address) };
}

async function statMaybe(path) {
  try { return await lstat(path); }
  catch (error) { if (error.code === "ENOENT") return null; throw error; }
}

function checkedFile(row, path, ctx, uid, expectedMode, gid) {
  const info = row && ctx.metadata(path, row);
  if (!row?.isFile() || row.isSymbolicLink() || (info.nlink ?? row.nlink) !== 1
    || info.uid !== uid || mode(info) !== expectedMode || gid !== undefined && info.gid !== gid) fail("PRIVATE_PATH_DENIED");
  return info;
}

async function regularBytes(path, ctx, expected, maximum = maxEnvBytes) {
  const initial = await statMaybe(path);
  if (!initial) return null;
  checkedFile(initial, path, ctx, expected.uid, expected.mode, expected.gid);
  if (initial.size > maximum) fail("PRIVATE_FILE_TOO_LARGE");
  const file = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const seen = await file.stat();
    const stat = checkedFile(seen, path, ctx, expected.uid, expected.mode, expected.gid);
    if (seen.dev !== initial.dev || seen.ino !== initial.ino || seen.size > maximum) fail("PRIVATE_PATH_CHANGED");
    const bytes = await file.readFile();
    const final = await file.stat();
    if (bytes.length !== seen.size || final.size !== seen.size || final.mtimeMs !== seen.mtimeMs) {
      bytes.fill(0);
      fail("PRIVATE_PATH_CHANGED");
    }
    return { bytes, stat, raw: seen };
  } finally { await file.close(); }
}

async function localUsers(ctx, names) {
  const load = async logical => {
    const path = ctx.path(logical), row = await lstat(path), info = ctx.metadata(path, row);
    if (!row.isFile() || row.isSymbolicLink() || info.uid !== 0 || mode(info) & 0o022) fail("SERVICE_USER_DENIED");
    const file = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    try {
      const opened = await file.stat();
      if (opened.ino !== row.ino || opened.dev !== row.dev || opened.size > maxEnvBytes) fail("SERVICE_USER_DENIED");
      return (await file.readFile("utf8")).split(/\r?\n/).map(line => line.split(":"));
    } finally { await file.close(); }
  };
  const [passwd, group] = await Promise.all([load("/etc/passwd"), load("/etc/group")]);
  const users = names.map(name => {
    const people = passwd.filter(row => row[0] === name), groups = group.filter(row => row[0] === name);
    const uid = Number(people[0]?.[2]), gid = Number(groups[0]?.[2]);
    if (people.length !== 1 || groups.length !== 1 || !Number.isSafeInteger(uid) || uid <= 0
      || !Number.isSafeInteger(gid) || gid <= 0 || Number(people[0][3]) !== gid) fail("SERVICE_USER_DENIED");
    return { uid, gid };
  });
  if (new Set(users.map(user => user.uid)).size !== names.length || new Set(users.map(user => user.gid)).size !== names.length)
    fail("SERVICE_USER_DENIED");
  return users;
}

async function sessionMetadata(logical, user, ctx) {
  const path = ctx.path(logical), folder = dirname(path);
  if (await realpath(folder) !== folder) fail("PRIVATE_PATH_DENIED");
  for (const dir of [dirname(folder), folder]) {
    const row = await lstat(dir), info = ctx.metadata(dir, row);
    if (!row.isDirectory() || row.isSymbolicLink() || info.uid !== user.uid || info.gid !== user.gid || mode(info) !== 0o700)
      fail("PRIVATE_PATH_DENIED");
  }
  checkedFile(await lstat(path), path, ctx, user.uid, 0o600, user.gid);
}

function readNativeEnv(bytes, selectedNames) {
  const env = new Map(), keys = new Set();
  let content;
  try { content = utf8.decode(bytes); } catch { fail("NATIVE_ENV_FORMAT"); }
  if (content.includes("\0") || content.startsWith("\uFEFF")) fail("NATIVE_ENV_FORMAT");
  for (const line of content.split(/\r?\n/)) {
    if (!line.trim() || /^\s*[#;]/.test(line)) continue;
    const match = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=([^\r]*)$/.exec(line);
    if (!match || keys.has(match[1])) fail("NATIVE_ENV_FORMAT");
    const [, key, raw] = match;
    keys.add(key);
    const value = raw.trim(), quote = value[0];
    if (value.endsWith("\\") || (["'", '"'].includes(quote) && (value.length < 2 || !value.endsWith(quote))))
      fail("NATIVE_ENV_FORMAT");
    if (selectedNames.has(key)) {
      const scalar = ["'", '"'].includes(quote) ? value.slice(1, -1) : value;
      if (!/^[A-Za-z0-9_.+/=-]+$/.test(scalar)) fail("NATIVE_ENV_FORMAT");
      env.set(key, scalar);
    }
  }
  return env;
}

function coordinatorBytes(input, targetIp, secret) {
  const entries = {
    NODE_ENV: "production",
    COINOPS_COORDINATOR_MODE: "LIVE",
    COINOPS_COORDINATOR_LIVE_ENABLED: "true",
    COINOPS_DISTRIBUTED_AUTHORITY_ENABLED: "true",
    COINOPS_LIVE_CRON_ENABLED: "true",
    COINOPS_COORDINATOR_SHARD_ID: input.shardId,
    COINOPS_COORDINATOR_PRINCIPAL_ID: input.writerUid,
    COINOPS_SERVICE_TENANT_ID: input.tenantId,
    SUPABASE_DATA_SCHEMA: "coinops",
    NEXT_PUBLIC_SUPABASE_URL: COORDINATOR_ORIGIN,
    NEXT_PUBLIC_SUPABASE_ANON_KEY: input.publicApiKey,
  };
  const baseUrl = `https://${targetIp}`;
  if (input.shardId === "executor-01") Object.assign(entries, {
    LIVE_EXECUTOR_BASE_URL: baseUrl, LIVE_EXECUTOR_EGRESS_IP: targetIp,
    COINOPS_EXECUTOR_HMAC_SECRET: secret, LIVE_EXECUTOR_VALIDATED_VERSION: input.runtimeSha,
  });
  else entries.COINOPS_EXECUTOR_02_CONFIG_JSON = `'${JSON.stringify({
    egressIp: targetIp, baseUrl, hmacSecret: secret, validatedVersion: input.runtimeSha,
  })}'`;
  return Buffer.from(Object.entries(entries).map(([key, value]) => `${key}=${value}\n`).join(""));
}

async function stageFile(path, bytes, info, ctx) {
  const temp = join(dirname(path), `.coinops-runtime-host-${randomUUID()}.pending`);
  const fd = await open(temp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0), 0o600);
  let prepared = false;
  try {
    await fd.writeFile(bytes);
    await ctx.setMetadata(fd, info);
    await fd.sync();
    prepared = true;
    return temp;
  } finally {
    await fd.close();
    if (!prepared) await unlink(temp);
  }
}

async function syncDirectory(path) {
  const fd = await open(path, constants.O_RDONLY | (constants.O_DIRECTORY ?? 0));
  try { await fd.sync(); } finally { await fd.close(); }
}

/** Local-root entry. Dependency substitutions are only available to imports
 * in the tests; no command-line or environment switch enables fixture paths. */
export async function prepareCoordinatorRuntimeHost(input, deps = {}) {
  metadata(input);
  const ctx = { path: deps.path ?? (path => path), identity: deps.identity ?? hostIdentity,
    metadata: deps.metadata ?? ((_path, row) => row), syncDirectory: deps.syncDirectory ?? syncDirectory,
    setMetadata: deps.setMetadata ?? (async (fd, info) => { await fd.chown(info.uid, info.gid); await fd.chmod(info.mode); }) };
  const writer = coordinatorSessionTarget("COORDINATOR", input.shardId), fence = coordinatorSessionTarget("EXECUTOR_FENCE", input.shardId);
  const host = ctx.identity();
  const siblingIp = coordinatorSessionTarget("COORDINATOR", input.shardId === "executor-01" ? "executor-02" : "executor-01").ip;
  if (host.platform !== "linux" || host.uid !== 0 || !host.addresses?.includes(writer.ip) || host.addresses.includes(siblingIp))
    fail("HOST_IDENTITY_DENIED");

  const native = ctx.path(nativePath), coordinator = ctx.path(coordinatorPath), parent = dirname(native);
  const verifyParent = async () => {
    const row = await lstat(parent), info = ctx.metadata(parent, row);
    if (!row.isDirectory() || row.isSymbolicLink() || info.uid !== 0 || mode(info) & 0o022
      || await realpath(parent) !== parent) fail("PRIVATE_DIRECTORY_DENIED");
    return row;
  };
  const rootParent = await verifyParent();
  const [writerUser, fenceUser] = await localUsers(ctx, [writer.owner, fence.owner]);
  await Promise.all([sessionMetadata(writer.path, writerUser, ctx), sessionMetadata(fence.path, fenceUser, ctx)]);
  const nativeMetadata = { uid: 0, mode: 0o600 }, coordinatorMetadata = { uid: 0, gid: writerUser.gid, mode: 0o640 };
  const source = await regularBytes(native, ctx, nativeMetadata);
  if (!source) fail("NATIVE_ENV_REQUIRED");
  let nextNative, nextCoordinator, nativeTemp, coordinatorTemp;
  try {
    const bindings = {
      COINOPS_FENCE_SESSION_PATH: fence.path,
      COINOPS_FENCE_PRINCIPAL_ID: input.fenceUid,
      COINOPS_SERVICE_TENANT_ID: input.tenantId,
      NEXT_PUBLIC_SUPABASE_ANON_KEY: input.publicApiKey,
    };
    const scopeNames = ["COINOPS_EXECUTOR_SHARD_ID", "LIVE_EXECUTOR_EGRESS_IP", "COINOPS_EXECUTOR_HMAC_SECRET"];
    const env = readNativeEnv(source.bytes, new Set([...scopeNames, ...Object.keys(bindings)]));
    // The original Executor 01 predates the explicit shard field. Match the
    // legacy deploy contract only after verifying its fixed native IP.
    const legacyDefault = input.shardId === "executor-01" && !env.has(scopeNames[0]);
    if ((!legacyDefault && env.get(scopeNames[0]) !== input.shardId) || env.get(scopeNames[1]) !== writer.ip)
      fail("NATIVE_SCOPE_DENIED");
    const secret = env.get(scopeNames[2]);
    if (typeof secret !== "string" || secret.length < 32 || secret.length > 512) fail("NATIVE_SECRET_UNAVAILABLE");
    const additions = [];
    for (const [key, value] of Object.entries(bindings)) {
      if (env.has(key) && env.get(key) !== value) fail("NATIVE_BINDING_DIFFERS");
      if (!env.has(key)) additions.push(`${key}=${value}\n`);
    }
    const originalHash = sha(source.bytes);
    nextNative = additions.length ? Buffer.concat([source.bytes, Buffer.from(`${source.bytes.at(-1) === 10 ? "" : "\n"}${additions.join("")}`)]) : source.bytes;
    nextCoordinator = coordinatorBytes(input, writer.ip, secret);
    const existing = await regularBytes(coordinator, ctx, coordinatorMetadata);
    if (existing) {
      const matches = existing.bytes.equals(nextCoordinator);
      existing.bytes.fill(0);
      if (!matches) fail("COORDINATOR_ENV_DIFFERS");
    }
    if (additions.length) nativeTemp = await stageFile(native, nextNative, { ...nativeMetadata, gid: source.stat.gid }, ctx);
    if (!existing) coordinatorTemp = await stageFile(coordinator, nextCoordinator, coordinatorMetadata, ctx);
    const currentParent = await verifyParent(), current = await regularBytes(native, ctx, nativeMetadata);
    const unchanged = current && current.raw.dev === source.raw.dev && current.raw.ino === source.raw.ino && current.stat.gid === source.stat.gid
      && sha(current.bytes) === originalHash;
    current?.bytes.fill(0);
    if (!unchanged || currentParent.dev !== rootParent.dev || currentParent.ino !== rootParent.ino) fail("PRIVATE_PATH_CHANGED");
    if (coordinatorTemp && await statMaybe(coordinator)) fail("COORDINATOR_ENV_DIFFERS");
    if (nativeTemp) {
      await rename(nativeTemp, native);
      nativeTemp = undefined;
      await ctx.syncDirectory(parent);
    }
    if (coordinatorTemp) {
      await link(coordinatorTemp, coordinator);
      await unlink(coordinatorTemp);
      coordinatorTemp = undefined;
      await ctx.syncDirectory(parent);
    }
    let nativeProof, coordinatorProof;
    try {
      nativeProof = await regularBytes(native, ctx, { ...nativeMetadata, gid: source.stat.gid });
      coordinatorProof = await regularBytes(coordinator, ctx, coordinatorMetadata);
      if (!nativeProof?.bytes.equals(nextNative) || sha(nativeProof.bytes.subarray(0, source.bytes.length)) !== originalHash
        || !coordinatorProof?.bytes.equals(nextCoordinator)) fail("READBACK_FAILED");
    } finally { nativeProof?.bytes.fill(0); coordinatorProof?.bytes.fill(0); }
    return { status: "LOCAL_RUNTIME_ENV_VERIFIED", shard_id: input.shardId, native_existing_bytes_preserved: true,
      native_bindings_appended: additions.length, coordinator_env: existing ? "MATCHED" : "CREATED",
      session_metadata_verified: true, session_bodies_read: false, services_restarted: false };
  } finally {
    source.bytes.fill(0);
    nextNative?.fill(0);
    nextCoordinator?.fill(0);
    if (nativeTemp) await unlink(nativeTemp).catch(() => {});
    if (coordinatorTemp) await unlink(coordinatorTemp).catch(() => {});
  }
}

async function main(args) {
  if (args.length === 0 || args.length === 1 && args[0] === "--plan") return runtimeHostPlan();
  if (args.length !== 1 || args[0] !== "--execute") fail("ARGUMENT_INVALID");
  const chunks = [];
  let bytes = 0;
  for await (const chunk of process.stdin) {
    bytes += chunk.length;
    if (bytes > 8192) fail("INPUT_INVALID");
    chunks.push(chunk);
  }
  let input;
  try { input = JSON.parse(Buffer.concat(chunks)); } catch { fail("INPUT_INVALID"); }
  return prepareCoordinatorRuntimeHost(input);
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  try { console.log(JSON.stringify(await main(process.argv.slice(2)))); }
  catch (error) {
    const code = /^COINOPS_RUNTIME_HOST_[A-Z_]+$/.test(error.message) ? error.message : `${NAME}FAILED`;
    console.error(JSON.stringify({ status: "FAILED", code }));
    process.exitCode = 1;
  }
}
