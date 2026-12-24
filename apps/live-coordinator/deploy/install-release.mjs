import { execFileSync } from "node:child_process";
import { createReadStream } from "node:fs";
import { readFile, mkdir, lstat, realpath, readdir, link, rename, symlink, chmod, chown, open } from "node:fs/promises";
import { resolve, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";
import { networkInterfaces } from "node:os";
import { verifyBundle } from "../src/bundle-integrity.mjs";

export const DEPLOYMENT = Object.freeze({ user: "coinops-coordinator", group: "coinops-coordinator",
  base: "/opt/coinops-coordinator", state: "/var/lib/coinops-live-coordinator",
  env: "/etc/coinops/live-coordinator.env", unit: "coinops-live-coordinator.service",
  support: "/usr/local/lib/coinops-coordinator", nodeVersion: "v24.21.0",
  nodeSha256: "7fde7b8afa198da66257f42ee2001d874c7355631e6d1579a5fb5ef1f246df4c",
  node: "/usr/local/lib/coinops-coordinator/node-v24.21.0/bin/node",
  session: "/var/lib/coinops-live-coordinator/auth/session.json" });
const source = dirname(fileURLToPath(import.meta.url));
const digest = value => createHash("sha256").update(value).digest("hex");
const fail = code => { throw Error(code); };
const cleanEnv = () => ({ PATH: `${dirname(DEPLOYMENT.node)}:/usr/bin:/bin`, LANG: "C", LC_ALL: "C" });
const run = (name, args, options = {}) => execFileSync(name, args, { stdio: ["ignore", "pipe", "pipe"],
  encoding: "utf8", env: cleanEnv(), maxBuffer: 1_000_000, ...options });
const exists = async path => lstat(path).then(() => true, error => error.code === "ENOENT" ? false : Promise.reject(error));
const fileMode = info => info.mode & 0o777;
const supportRelease = revision => join(DEPLOYMENT.support,"releases",revision);
const HOSTS=Object.freeze({"executor-01":"46.101.104.48","executor-02":"164.90.223.159"});
async function syncDirectory(path) { const fd=await open(path,"r");try{await fd.sync();}finally{await fd.close();} }
function identity() {
  const uid = Number(run("/usr/bin/id", ["-u", DEPLOYMENT.user]).trim());
  const gid = Number(run("/usr/bin/id", ["-g", DEPLOYMENT.user]).trim());
  const groups = run("/usr/bin/id", ["-G", DEPLOYMENT.user]).trim().split(/\s+/).map(Number);
  if (!Number.isSafeInteger(uid) || uid === 0 || !Number.isSafeInteger(gid) || groups.some(group => group !== gid))
    fail("COORDINATOR_SERVICE_IDENTITY_INVALID");
  return { uid, gid };
}
export function parseDeploymentArgs(args) {
  const result = { action: "prepare-only" };
  let action = false;
  for (let i = 0; i < args.length; i++) {
    if (["--prepare-only", "--install", "--promote", "--rollback", "--check"].includes(args[i])) {
      if (action) fail("COORDINATOR_DEPLOY_ARGUMENT_INVALID"); action = true; result.action = args[i].slice(2);
    } else if (["--bundle", "--revision", "--manifest-sha256", "--shard"].includes(args[i]) && args[i + 1]) {
      const key = args[i].slice(2); if (result[key]) fail("COORDINATOR_DEPLOY_ARGUMENT_INVALID"); result[key] = args[++i];
    } else fail("COORDINATOR_DEPLOY_ARGUMENT_INVALID");
  }
  if (!/^[a-f0-9]{40}$/.test(result.revision ?? "") || !/^[a-f0-9]{64}$/.test(result["manifest-sha256"] ?? "")
    || !Object.hasOwn(HOSTS,result.shard ?? ""))
    fail("COORDINATOR_DEPLOY_TARGET_INVALID");
  if (result.action === "install" && !result.bundle) fail("COORDINATOR_DEPLOY_BUNDLE_REQUIRED");
  return Object.freeze(result);
}
export function deploymentMetadata(revision, manifestSha256) {
  if (!/^[a-f0-9]{40}$/.test(revision ?? "") || !/^[a-f0-9]{64}$/.test(manifestSha256 ?? ""))
    fail("COORDINATOR_DEPLOY_TARGET_INVALID");
  return `COINOPS_COORDINATOR_RELEASE=${revision}\nCOINOPS_COORDINATOR_BUNDLE_SHA256=${manifestSha256}\nCOINOPS_COORDINATOR_SESSION_PATH=${DEPLOYMENT.session}\n`;
}
export async function inspectPublicArtifact(bundle, revision, manifestSha256, { nodeVersion = process.version, installed = false } = {}) {
  const proof = await verifyBundle(bundle, { expectedManifestSha256: manifestSha256, requireTrustedHash: true, nodeVersion });
  if (nodeVersion !== DEPLOYMENT.nodeVersion || proof.manifest.revision !== revision) fail("COORDINATOR_DEPLOY_RELEASE_MISMATCH");
  const wanted = new Set(["bundle-manifest.json", ...proof.manifest.files.map(file => file.path)]);
  if (installed) wanted.add("deployment.env");
  const directories = new Set([""]);
  for (const path of wanted) { let parent = dirname(path).replaceAll("\\", "/"); while (parent !== ".") {
    directories.add(parent); parent = dirname(parent).replaceAll("\\", "/");
  } }
  async function walk(relative = "") {
    const path = join(bundle, relative), info = await lstat(path);
    if (info.isSymbolicLink() || !info.isDirectory()) fail("COORDINATOR_DEPLOY_ARTIFACT_INVALID");
    for (const name of await readdir(path)) {
      const child = relative ? `${relative}/${name}` : name;
      if (installed && child === "node_modules") {
        const dependencies=await lstat(join(bundle,child));
        if(!dependencies.isDirectory() || dependencies.isSymbolicLink()) fail("COORDINATOR_DEPLOY_ARTIFACT_INVALID");
        continue;
      }
      if (directories.has(child)) await walk(child);
      else if (!wanted.has(child)) fail("COORDINATOR_DEPLOY_EXTRA_FILE");
      else { const row = await lstat(join(bundle, child)); if (!row.isFile() || row.isSymbolicLink() || row.nlink !== 1)
        fail("COORDINATOR_DEPLOY_ARTIFACT_INVALID"); }
    }
  }
  await walk();
  const pkg = JSON.parse(await readFile(join(bundle, "package.json"), "utf8"));
  const lock = JSON.parse(await readFile(join(bundle, "package-lock.json"), "utf8"));
  if (pkg.name !== "coinops-live-coordinator-runtime" || pkg.private !== true || pkg.type !== "module"
    || Object.keys(pkg.dependencies ?? {}).some(name => name !== "@supabase/supabase-js")
    || lock.lockfileVersion !== 3 || !lock.packages || lock.packages[""]?.name !== pkg.name
    || JSON.stringify(lock.packages[""]?.dependencies ?? {}) !== JSON.stringify(pkg.dependencies ?? {}))
    fail("COORDINATOR_DEPLOY_LOCK_INVALID");
  for (const [path, row] of Object.entries(lock.packages)) {
    if (!path) continue;
    if (!/^node_modules\/(?:@supabase\/[a-z-]+|[a-z][a-z0-9-]*)(?:\/node_modules\/(?:@[a-z0-9-]+\/)?[a-z][a-z0-9-]*)*$/.test(path)
      || /(?:^|\/)node_modules\/(?:next|react|typescript)(?:\/|$)/.test(path)
      || row.link || typeof row.version !== "string" || typeof row.integrity !== "string"
      || !/^sha(?:256|384|512)-[a-zA-Z0-9+/=]+$/.test(row.integrity)
      || typeof row.resolved !== "string" || !row.resolved.startsWith("https://registry.npmjs.org/"))
      fail("COORDINATOR_DEPLOY_LOCK_INVALID");
  }
  if (installed && await readFile(join(bundle, "deployment.env"), "utf8") !== deploymentMetadata(revision, manifestSha256))
    fail("COORDINATOR_DEPLOY_METADATA_INVALID");
  return proof;
}
async function safeDirectory(path, mode = 0o755, uid = 0, gid = 0) {
  // Never traverse an unexpected symlink, including a public parent directory.
  if (path !== "/") await safeAncestor(dirname(path));
  if (!await exists(path)) {
    await mkdir(path, { mode });
    // SSH may run with umask077. Only the newly created, public/explicitly
    // scoped directory is normalized; private runtime directories stay0700.
    await chmod(path,mode); await syncDirectory(dirname(path));
  }
  const info = await lstat(path);
  if (!info.isDirectory() || info.isSymbolicLink() || info.uid !== uid || info.gid !== gid || fileMode(info) !== mode)
    fail("COORDINATOR_DEPLOY_DIRECTORY_OWNERSHIP");
}
async function safeAncestor(path) {
  if (path === "/") return;
  await safeAncestor(dirname(path)); const info = await lstat(path);
  if (!info.isDirectory() || info.isSymbolicLink() || info.uid !== 0 || (fileMode(info) & 0o022))
    fail("COORDINATOR_DEPLOY_PARENT_INVALID");
}
async function publicFile(path, bytes, mode = 0o644) {
  if (await exists(path)) {
    const info = await lstat(path);
    if (!info.isFile() || info.isSymbolicLink() || info.uid !== 0 || fileMode(info) !== mode
      || !Buffer.from(await readFile(path)).equals(Buffer.from(bytes))) fail("COORDINATOR_DEPLOY_EXISTING_FILE_MISMATCH");
    return;
  }
  const fd = await open(path, "wx", mode);
  try { await fd.chmod(mode); await fd.writeFile(bytes); await fd.sync(); } finally { await fd.close(); }
  await syncDirectory(dirname(path));
}
// Public binary integrity must not allocate two complete Node binaries on a
// 1 GiB trading host. Stream both hashes; bootstrap copying remains explicit.
export async function hashPublicFile(path) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest("hex");
}
async function provisionPublicNode() {
  const original = await realpath(process.execPath), info = await lstat(original);
  if (process.version !== DEPLOYMENT.nodeVersion || process.arch !== "x64" || !info.isFile() || fileMode(info) & 0o022
    || (fileMode(info)&0o555)!==0o555)
    fail("COORDINATOR_DEPLOY_NODE_INVALID");
  if (await hashPublicFile(original) !== DEPLOYMENT.nodeSha256) fail("COORDINATOR_DEPLOY_NODE_INVALID");
  for (const path of [DEPLOYMENT.support, join(DEPLOYMENT.support, "node-v24.21.0"), dirname(DEPLOYMENT.node)]) await safeDirectory(path);
  if (!await exists(DEPLOYMENT.node)) {
    // Archive owners may be numeric upstream UIDs. Never chown/chmod the
    // executor's shared inode. Only root-owned code may be hardlinked; all
    // other sources are copied from these exact pinned, already-read bytes.
    if (info.uid === 0) { await link(original, DEPLOYMENT.node); await syncDirectory(dirname(DEPLOYMENT.node)); }
    else await publicFile(DEPLOYMENT.node, await readFile(original), 0o755);
  }
  const target = await lstat(DEPLOYMENT.node);
  if (!target.isFile() || target.isSymbolicLink() || target.uid !== 0 || target.mode & 0o022
    || await hashPublicFile(DEPLOYMENT.node) !== DEPLOYMENT.nodeSha256
    || run(DEPLOYMENT.node, ["--version"]).trim() !== DEPLOYMENT.nodeVersion) fail("COORDINATOR_DEPLOY_NODE_INVALID");
}
async function preflight(release, revision, hash) {
  return run("/usr/sbin/runuser", ["-u", DEPLOYMENT.user, "-g", DEPLOYMENT.group, "--", "/usr/bin/env", "-i",
    "PATH=/usr/bin:/bin", DEPLOYMENT.node, join(supportRelease(revision), "deploy/runtime-preflight.mjs"), release, revision, hash]);
}
async function privateRuntimePrerequisites(who,shard) {
  for (const [path, mode, uid, gid, directory] of [[DEPLOYMENT.state,0o700,who.uid,who.gid,true],
    [dirname(DEPLOYMENT.session),0o700,who.uid,who.gid,true], [DEPLOYMENT.session,0o600,who.uid,who.gid,false],
    [DEPLOYMENT.env,0o640,0,who.gid,false]]) {
    const info = await lstat(path);
    if (info.isSymbolicLink() || info.isDirectory() !== directory || !directory && (!info.isFile() || info.nlink !== 1)
      || info.uid !== uid || info.gid !== gid || fileMode(info) !== mode) fail("COORDINATOR_DEPLOY_PRIVATE_PERMISSIONS");
  }
  // Inspect names only; never source, echo, copy, or pass this file to an import
  // preflight. The release/session metadata file loaded last is public.
  const lines = (await readFile(DEPLOYMENT.env, "utf8")).split(/\r?\n/).filter(line => line.trim() && !line.trim().startsWith("#"));
  const names = lines.map(line => /^([A-Z][A-Z0-9_]*)=/.exec(line)?.[1] ?? fail("COORDINATOR_DEPLOY_ENV_FORMAT"));
  if (names.length !== new Set(names).size || names.some(name => /(?:SERVICE_ROLE|SECRET_KEY|JWT_SECRET|SIGNING|BINANCE_API|CRON_SECRET)/.test(name)
    || ["NODE_OPTIONS", "LD_PRELOAD", "LD_LIBRARY_PATH", "PATH", "HOME"].includes(name))) fail("COORDINATOR_DEPLOY_PRIVILEGED_ENV_DENIED");
  const shardLine=lines.find(line=>line.startsWith("COINOPS_COORDINATOR_SHARD_ID="));
  if(![shard,`'${shard}'`,`"${shard}"`].includes(shardLine?.slice("COINOPS_COORDINATOR_SHARD_ID=".length)))
    fail("COORDINATOR_DEPLOY_ENV_SHARD_MISMATCH");
}
async function install(options, release) {
  if (!await exists("/var/lib/coinops-live-coordinator")) {
    try { identity(); } catch {
      run("/usr/sbin/useradd", ["--system", "--user-group", "--home-dir", DEPLOYMENT.state, "--shell", "/usr/sbin/nologin", DEPLOYMENT.user]);
    }
  }
  const who = identity();
  for (const path of [DEPLOYMENT.state, dirname(DEPLOYMENT.session)]) {
    if (!await exists(path)) { await mkdir(path, { mode:0o700 }); await chown(path,who.uid,who.gid); }
    const info = await lstat(path);
    if (info.isSymbolicLink() || !info.isDirectory() || info.uid !== who.uid || info.gid !== who.gid || fileMode(info) !== 0o700)
      fail("COORDINATOR_DEPLOY_PRIVATE_PERMISSIONS");
  }
  await provisionPublicNode();
  for (const path of [DEPLOYMENT.base, join(DEPLOYMENT.base,"releases"), release]) await safeDirectory(path);
  const hash = options["manifest-sha256"];
  if (await exists(join(release,"deployment.env"))) {
    await inspectPublicArtifact(release,options.revision,hash,{installed:true}); await preflight(release,options.revision,hash);
    return { status:"ALREADY_INSTALLED_NOT_ACTIVATED", revision:options.revision };
  }
  if (await exists(join(DEPLOYMENT.base,"current")) && await realpath(join(DEPLOYMENT.base,"current")) === release)
    fail("COORDINATOR_DEPLOY_ACTIVE_RELEASE_IMMUTABLE");
  const proof = await inspectPublicArtifact(options.bundle,options.revision,hash);
  for (const file of [{path:"bundle-manifest.json"},...proof.manifest.files]) {
    const target=join(release,file.path); const parents=[];
    for(let p=dirname(target);p!==release;p=dirname(p)) parents.unshift(p);
    for(const parent of parents) await safeDirectory(parent);
    await publicFile(target,await readFile(join(options.bundle,file.path)));
  }
  const support=supportRelease(options.revision);
  for(const path of [join(DEPLOYMENT.support,"releases"),support,join(support,"deploy"),join(support,"src")]) await safeDirectory(path);
  await publicFile(join(support,"deploy/runtime-preflight.mjs"),await readFile(join(source,"runtime-preflight.mjs")));
  await publicFile(join(support,"src/bundle-integrity.mjs"),await readFile(join(source,"../src/bundle-integrity.mjs")));
  // No application or provider environment reaches npm. Public lock/integrity
  // only; lifecycle scripts/audit/funding are disabled, no Next dependency.
  const cache="/var/cache/coinops-coordinator-npm"; await safeDirectory(cache,0o700);
  const globalNpmConfig=join(DEPLOYMENT.support,"empty-global.npmrc");
  await publicFile(globalNpmConfig,Buffer.alloc(0));
  run("/usr/bin/env",["-i",`PATH=${cleanEnv().PATH}`,`HOME=${cache}`,"NPM_CONFIG_USERCONFIG=/dev/null",`NPM_CONFIG_GLOBALCONFIG=${globalNpmConfig}`,
    `NPM_CONFIG_CACHE=${cache}`,"NPM_CONFIG_REGISTRY=https://registry.npmjs.org/", "/usr/local/bin/npm",
    "ci","--ignore-scripts","--omit=dev","--no-audit","--no-fund"],{cwd:release});
  await preflight(release,options.revision,hash);
  // Unit install is explicit but never enables, starts, restarts or points the
  // current symlink to this release. Existing native services stay untouched.
  const unit=await readFile(join(source,DEPLOYMENT.unit));
  const unitPath=join("/etc/systemd/system",DEPLOYMENT.unit);
  if(await exists(unitPath)) {
    if(!Buffer.from(await readFile(unitPath)).equals(unit)) fail("COORDINATOR_DEPLOY_UNIT_REVIEW_REQUIRED");
  } else await publicFile(unitPath,unit);
  run("/usr/bin/systemctl",["daemon-reload"]);
  // Last durable marker: a retry before this point resumes the same immutable
  // source safely; a completed install does not reinstall npm under a worker.
  await publicFile(join(release,"deployment.env"),deploymentMetadata(options.revision,hash));
  return {status:"INSTALLED_NOT_ACTIVATED",revision:options.revision};
}
async function promote(options,release) {
  const who=identity(),hash=options["manifest-sha256"];
  await inspectPublicArtifact(release,options.revision,hash,{installed:true});
  await privateRuntimePrerequisites(who,options.shard); await preflight(release,options.revision,hash);
  const current=join(DEPLOYMENT.base,"current");
  if(await exists(current)) { const info=await lstat(current); if(!info.isSymbolicLink() || info.uid!==0) fail("COORDINATOR_DEPLOY_CURRENT_INVALID");
    const previous=await realpath(current); if(!/^\/opt\/coinops-coordinator\/releases\/[a-f0-9]{40}$/.test(previous)) fail("COORDINATOR_DEPLOY_CURRENT_INVALID"); }
  const installedUser=run("/usr/bin/systemctl",["show",DEPLOYMENT.unit,"--property=User","--value"]).trim();
  if(installedUser!==DEPLOYMENT.user) fail("COORDINATOR_DEPLOY_UNIT_IDENTITY_INVALID");
  // May wait indefinitely for canonical drain. Do not time out, KILL, expire a
  // lease, retry trading, or modify the engine authority to speed this up.
  run("/usr/bin/systemctl",["stop",DEPLOYMENT.unit]);
  const state=run("/usr/bin/systemctl",["show",DEPLOYMENT.unit,"--property=ActiveState","--value"]).trim();
  if(!["inactive","failed"].includes(state)) fail("COORDINATOR_DEPLOY_NOT_DRAINED");
  const temporary=join(DEPLOYMENT.base,`.current-${process.pid}`);
  await symlink(release,temporary); await rename(temporary,current);
  const directory=await open(DEPLOYMENT.base,"r"); try { await directory.sync(); } finally { await directory.close(); }
  run("/usr/bin/systemctl",["start",DEPLOYMENT.unit]);
  // Start acceptance is not a financial/health certificate. The operator must
  // read readiness/authority/reconciliation through the official control plane.
  return {status:options.action==="rollback"?"ROLLBACK_STARTED_REQUIRES_CONTROL_PLANE_READBACK":"STARTED_REQUIRES_CONTROL_PLANE_READBACK",revision:options.revision};
}
export async function deployCoordinator(options) {
  if(!["prepare-only","install","promote","rollback","check"].includes(options?.action)
    || !/^[a-f0-9]{40}$/.test(options?.revision ?? "") || !/^[a-f0-9]{64}$/.test(options?.["manifest-sha256"] ?? "")
    || !Object.hasOwn(HOSTS,options?.shard ?? "")) fail("COORDINATOR_DEPLOY_TARGET_INVALID");
  const release=`${DEPLOYMENT.base}/releases/${options.revision}`;
  if(options.bundle) await inspectPublicArtifact(options.bundle,options.revision,options["manifest-sha256"],
    {nodeVersion:options.action==="prepare-only"?DEPLOYMENT.nodeVersion:process.version});
  if(options.action==="prepare-only") return {status:"PREPARED_NO_CHANGES",revision:options.revision,release,
    shard:options.shard,ip:HOSTS[options.shard],
    requires:"root install; restricted session; same-host private env; explicit promotion and control-plane readback"};
  if(process.platform!=="linux" || typeof process.getuid!=="function" || process.getuid()!==0 || process.version!==DEPLOYMENT.nodeVersion)
    fail("COORDINATOR_DEPLOY_ROOT_LINUX_NODE_REQUIRED");
  if(!Object.values(networkInterfaces()).flat().some(row=>row?.address===HOSTS[options.shard]))
    fail("COORDINATOR_DEPLOY_HOST_SHARD_MISMATCH");
  if(options.action==="install") return install(options,release);
  if(options.action==="check") {
    await inspectPublicArtifact(release,options.revision,options["manifest-sha256"],{installed:true});
    await privateRuntimePrerequisites(identity(),options.shard); await preflight(release,options.revision,options["manifest-sha256"]);
    return {status:"LOCAL_PREFLIGHT_PASS_NOT_FINANCIAL_CERTIFICATION",revision:options.revision};
  }
  return promote(options,release);
}

if(process.argv[1] && resolve(process.argv[1])===fileURLToPath(import.meta.url)) {
  try { process.stdout.write(JSON.stringify(await deployCoordinator(parseDeploymentArgs(process.argv.slice(2))))+"\n"); }
  catch { process.stderr.write("COORDINATOR_DEPLOY_FAILED\n"); process.exitCode=1; }
}
