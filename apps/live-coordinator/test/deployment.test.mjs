import test from "node:test";
import { execFileSync } from "node:child_process";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, readdir, writeFile, rm } from "node:fs/promises";
import { resolve, join, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";
import { DEPLOYMENT, parseDeploymentArgs, deploymentMetadata, inspectPublicArtifact, deployCoordinator, hashPublicFile } from "../deploy/install-release.mjs";
import { serviceRuntimePreflight } from "../deploy/runtime-preflight.mjs";

const root=resolve(fileURLToPath(new URL("..",import.meta.url)),"test-results"),revision="a".repeat(40);
const hash=value=>createHash("sha256").update(value).digest("hex");
async function fixture(t,change=()=>{}) {
  await mkdir(root,{recursive:true});const dir=await mkdtemp(join(root,"deployment-"));
  t.after(async()=>{if(!dir.startsWith(root+sep))throw Error("UNSAFE_TEST_CLEANUP");await rm(dir,{recursive:true,force:true});});
  const pkg={name:"coinops-live-coordinator-runtime",version:"0.1.0",private:true,type:"module",dependencies:{}};
  const lock={lockfileVersion:3,packages:{"":{name:pkg.name,dependencies:{}}}};
  const files=new Map([["package.json",JSON.stringify(pkg)], ["package-lock.json",JSON.stringify(lock)],
    ["canonical/adapter.mjs","export const COORDINATOR_ADAPTER_PROTOCOL=2;export function createCoordinatorAdapter(){throw Error('MUST_NOT_CONSTRUCT');}\n"],
    ["runtime/src/runner.mjs","throw Error('MUST_NOT_START');\n"]]);
  change(files);
  for(const[path,bytes]of files){await mkdir(resolve(dir,path,".."),{recursive:true});await writeFile(join(dir,path),bytes);}
  const manifest={protocol:1,revision,node_version:"v24.21.0",source_status:"COMMITTED",entry:"canonical/adapter.mjs",
    files:[...files].map(([path,bytes])=>({path,bytes:Buffer.byteLength(bytes),sha256:hash(bytes)}))};
  const raw=JSON.stringify(manifest);await writeFile(join(dir,"bundle-manifest.json"),raw);
  return{dir,manifest,hash:hash(raw),files};
}

test("installer defaults to a public, exact shard/SHA/hash plan without starting or writing anything",async t=>{
  const f=await fixture(t);const args=parseDeploymentArgs(["--revision",revision,"--manifest-sha256",f.hash,"--shard","executor-02","--bundle",f.dir]);
  assert.equal(args.action,"prepare-only");const before=await readdir(f.dir,{recursive:true});
  const result=await deployCoordinator(args);
  assert.equal(result.status,"PREPARED_NO_CHANGES");assert.equal(result.ip,"164.90.223.159");
  assert.equal(result.release,`/opt/coinops-coordinator/releases/${revision}`);
  assert.deepEqual(await readdir(f.dir,{recursive:true}),before);
  assert.throws(()=>parseDeploymentArgs(["--install","--revision",revision,"--manifest-sha256",f.hash,"--shard","executor-02"]),/BUNDLE_REQUIRED/);
  for(const extra of [["--promote","--rollback"],["--shard","executor-03"],["--session","/tmp/unsafe"]])
    assert.throws(()=>parseDeploymentArgs(["--revision",revision,"--manifest-sha256",f.hash,"--shard","executor-02",...extra]),/ARGUMENT_INVALID|TARGET_INVALID/);
});

test("public artifact refuses payload extras, lock scripts are not executed, and Next/private registries fail closed",async t=>{
  const f=await fixture(t);await inspectPublicArtifact(f.dir,revision,f.hash,{nodeVersion:"v24.21.0"});
  await writeFile(join(f.dir,".env"),"SECRET_MUST_NOT_BE_IMPORTED");
  await assert.rejects(inspectPublicArtifact(f.dir,revision,f.hash,{nodeVersion:"v24.21.0"}),/EXTRA_FILE/);
  const invalid=await fixture(t,files=>{const pkg=JSON.parse(files.get("package.json"));pkg.dependencies={next:"14.2.35"};files.set("package.json",JSON.stringify(pkg));});
  await assert.rejects(inspectPublicArtifact(invalid.dir,revision,invalid.hash,{nodeVersion:"v24.21.0"}),/LOCK_INVALID/);
  const privateLock=await fixture(t,files=>{const lock=JSON.parse(files.get("package-lock.json"));lock.packages["node_modules/tslib"]={version:"1",integrity:"sha512-ZmFrZQ==",resolved:"https://private.invalid/file"};files.set("package-lock.json",JSON.stringify(lock));});
  await assert.rejects(inspectPublicArtifact(privateLock.dir,revision,privateLock.hash,{nodeVersion:"v24.21.0"}),/LOCK_INVALID/);
  await assert.rejects(inspectPublicArtifact(f.dir,revision,"b".repeat(64),{nodeVersion:"v24.21.0"}),/TRUST_FAILED/);
});

test("actual-user preflight imports public adapter without constructing it, calling runner, loading env or network",async t=>{
  const f=await fixture(t),originalFetch=globalThis.fetch;
  const result=await serviceRuntimePreflight({bundle:f.dir,revision,manifestSha256:f.hash,nodeVersion:"v24.21.0"});
  assert.equal(result.status,"SERVICE_USER_READ_IMPORT_PASS");assert.equal(globalThis.fetch,originalFetch);
  await assert.rejects(serviceRuntimePreflight({bundle:f.dir,revision,manifestSha256:f.hash,nodeVersion:"v24.21.0",
    importer:async()=>{await fetch("https://must-not-contact.invalid");}}),/PREFLIGHT_NETWORK_FORBIDDEN/);
  assert.equal(globalThis.fetch,originalFetch);
  await assert.rejects(serviceRuntimePreflight({bundle:f.dir,revision,manifestSha256:f.hash,nodeVersion:"v24.0.0"}),/SERVICE_TARGET_INVALID/);
  await assert.rejects(serviceRuntimePreflight({bundle:f.dir,revision:"b".repeat(40),manifestSha256:f.hash,nodeVersion:"v24.21.0"}),/RELEASE_MISMATCH/);
});

test("fixture protocol or corrupt bundle never passes deployment preflight; no fallback executes it",async t=>{
  const f=await fixture(t,files=>files.set("canonical/adapter.mjs","export const COORDINATOR_ADAPTER_PROTOCOL=1;export const createCoordinatorAdapter=()=>{};"));
  await assert.rejects(serviceRuntimePreflight({bundle:f.dir,revision,manifestSha256:f.hash,nodeVersion:"v24.21.0"}),/ADAPTER_INVALID/);
  await writeFile(join(f.dir,"runtime/src/runner.mjs"),"throw Error('TAMPERED');");
  await assert.rejects(inspectPublicArtifact(f.dir,revision,f.hash,{nodeVersion:"v24.21.0"}),/INTEGRITY_FAILED/);
});

test("release metadata holds no provider credential and cannot redirect session or inject a shell line",()=>{
  const metadata=deploymentMetadata(revision,"b".repeat(64));
  assert.equal(metadata.split("\n").filter(Boolean).length,3);
  assert.match(metadata,/COINOPS_COORDINATOR_SESSION_PATH=\/var\/lib\/coinops-live-coordinator\/auth\/session.json/);
  assert.doesNotMatch(metadata,/SERVICE_ROLE|HMAC|BINANCE|JWT_SECRET|refresh_token|access_token/);
  assert.throws(()=>deploymentMetadata(`${revision}\nEVIL=true`,"b".repeat(64)),/TARGET_INVALID/);
});

test("systemd service preserves fencing drain, owns one flock, denies native private state and has no unproved memory cap",async()=>{
  const service=await readFile(new URL("../deploy/coinops-live-coordinator.service",import.meta.url),"utf8");
  for(const line of ["User=coinops-coordinator","Group=coinops-coordinator","TimeoutStopSec=infinity","SendSIGKILL=no",
    "Restart=on-failure","RestartSec=15s","ProtectSystem=strict","NoNewPrivileges=true","CapabilityBoundingSet=",
    "ReadWritePaths=/var/lib/coinops-live-coordinator","UMask=0077"])
    assert.ok(service.split("\n").includes(line),line);
  assert.match(service,/flock --no-fork --nonblock \/var\/lib\/coinops-live-coordinator\/coordinator.lock .*runner.mjs --run/);
  assert.match(service,/InaccessiblePaths=.*-\/opt\/coinops .*?-\/var\/lib\/coinops-live-executor/);
  assert.match(service,/ExecStartPre=\/usr\/bin\/env -i PATH=\/usr\/bin:\/bin/);
  assert.doesNotMatch(service,/MemoryMax=|MemoryHigh=|CPUQuota=|SUPABASE_SERVICE_ROLE_KEY|\/usr\/local\/bin\/node|KillSignal=SIGKILL/);
  assert.equal(DEPLOYMENT.node,"/usr/local/lib/coinops-coordinator/node-v24.21.0/bin/node");
  assert.equal(DEPLOYMENT.nodeSha256,"7fde7b8afa198da66257f42ee2001d874c7355631e6d1579a5fb5ef1f246df4c");
});


test("public binary hashing is complete, rejects missing files and stays bounded for 128 MiB",async t=>{
  const f=await fixture(t),path=join(f.dir,"public-binary-fixture"),chunk=Buffer.alloc(1024*1024,0x5a);
  const expected=createHash("sha256");
  const file=await import("node:fs/promises").then(fs=>fs.open(path,"w"));
  try{for(let i=0;i<128;i++){await file.write(chunk);expected.update(chunk);}}finally{await file.close();}
  const script='import {hashPublicFile} from '+JSON.stringify(new URL("../deploy/install-release.mjs",import.meta.url).href)
    +';const before=process.memoryUsage().rss;const digest=await hashPublicFile(process.argv[1]);'
    +'console.log(JSON.stringify({digest,delta:Math.max(process.memoryUsage().rss,process.resourceUsage().maxRSS*1024)-before}));';
  const result=JSON.parse(execFileSync(process.execPath,["--input-type=module","-e",script,path],{encoding:"utf8"}));
  assert.equal(result.digest,expected.digest("hex"));assert.ok(result.delta<64*1024*1024,JSON.stringify(result));
  await writeFile(path,"changed");assert.equal(await hashPublicFile(path),hash("changed"));
  await assert.rejects(hashPublicFile(join(f.dir,"absent")),{code:"ENOENT"});
});
