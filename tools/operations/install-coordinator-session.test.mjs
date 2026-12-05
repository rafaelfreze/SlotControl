import assert from 'node:assert/strict';
import {mkdtemp,mkdir,rm,lstat,realpath,writeFile,readFile,readdir,link,rename,symlink,unlink,copyFile,open} from 'node:fs/promises';
import {constants as FS} from 'node:fs';
import {resolve,join,dirname,basename} from 'node:path';
import {fileURLToPath} from 'node:url';
import {generateKeyPairSync,createCipheriv,randomBytes,publicEncrypt,constants} from 'node:crypto';
import test from 'node:test';
import {prepareSessionRecipient,installCoordinatorSession,verifyCoordinatorSession} from './install-coordinator-session.mjs';
import {sealCoordinatorSession,provisionPlan,recipientPublicKey} from './prepare-coordinator-principal.mjs';
import {coordinatorEnvelopeBinding} from './coordinator-session-envelope.mjs';

const id=n=>`00000000-0000-4000-8000-${String(n).padStart(12,'0')}`;
const testBase=resolve(process.env.COINOPS_RECEIVER_TEST_ROOT??fileURLToPath(new URL('../testing/',import.meta.url)));
const pair=generateKeyPairSync('rsa',{modulusLength:2048});
const initial={authUid:id(90),tenantId:id(1),requestId:id(100),shardId:'executor-02',kind:'COORDINATOR',email:'fixture-machine@example.invalid'};
function session(plan,refresh='a1b2c3d4e5f6',patch={}){
 const claims={sub:plan.authUid,session_id:id(110),role:plan.role,aud:'authenticated',iat:Math.floor(Date.now()/1000),
  exp:Math.floor(Date.now()/1000)+3600,iss:'https://otdfpmsegjxpqrzisfmi.supabase.co/auth/v1',
  app_metadata:{coinops_machine:{kind:plan.kind,tenant_id:plan.tenantId,shard_id:plan.shardId,environment:'REAL',protocol:1}},...patch};
 return {access_token:'fixture.'+Buffer.from(JSON.stringify(claims)).toString('base64url')+'.signature',refresh_token:refresh,
  token_type:'bearer',expires_at:claims.exp};
}
async function fixture(input={}){
 const root=await mkdtemp(join(testBase,'.receiver-fixture-')),plan=provisionPlan({...initial,...input});
 const mapPath=p=>resolve(root,...p.split('/').filter(Boolean));
 const dir=mapPath(dirname(plan.targetSessionPath)),base=dirname(dir),bad=new Map(),syncs=[];
 await mkdir(base,{recursive:true,mode:0o700});
 // Windows cannot prove Linux UID/mode/fsync semantics. Those policy inputs are
 // simulated here; concrete path, crypto, inode/hardlink and replay tests use
 // actual workspace files. Production CLI has NO way to inject these adapters.
 const physicalUid=process.platform==='linux'&&process.getuid()>0?process.getuid():1000;
 const deps={mapPath,identity:()=>({platform:'linux',uid:physicalUid,username:plan.targetOwner,addresses:[plan.targetIp]}),
  metadata:(p,stat)=>({uid:process.platform==='linux'&&process.getuid()>0?stat.uid:1000,
   mode:process.platform==='linux'?stat.mode:stat.isDirectory()?0o700:0o600,...(bad.get(p)??{})}),
  syncDirectory:async p=>{syncs.push(p);if(process.platform==='linux'){const fd=await open(p,'r');try{await fd.sync();}finally{await fd.close();}}},generate:()=>pair,
  // Windows sandbox disallows hardlink creation. Linux uses the real CAS;
  // Windows exercises equivalent noclobber behavior, not its kernel primitive.
  publishNoReplace:process.platform==='win32'?(a,b)=>copyFile(a,b,FS.COPYFILE_EXCL):link};
 let prepared;try{prepared=await prepareSessionRecipient(plan,deps);}catch(error){
  assert.equal(dirname(root),testBase);assert.ok(basename(root).startsWith('.receiver-fixture-'));await rm(root,{recursive:true});throw error;
 }
 const expected={...plan,recipientSha256:prepared.public_key_sha256};
 const key=recipientPublicKey(prepared.public_key_pem,prepared.public_key_sha256);
 const sealed=sealCoordinatorSession(plan,session(plan),key,prepared.public_key_sha256);
 const paths={dir,session:mapPath(plan.targetSessionPath),marker:join(dir,'session.provision.json'),
  key:join(dir,`recipient.${plan.requestId}.private.pem`),pub:join(dir,`recipient.${plan.requestId}.public.pem`)};
 return {root,plan,expected,deps,sealed,paths,bad,syncs,key,prepared,async close(){
  assert.equal(dirname(root),testBase);assert.ok(basename(root).startsWith('.receiver-fixture-'));
  assert.equal(await realpath(root),root);assert.equal((await lstat(root)).isSymbolicLink(),false);
  await rm(root,{recursive:true});
 }};
}
function rawSeal(f,payload){
 const aes=randomBytes(32),iv=randomBytes(12),binding=coordinatorEnvelopeBinding(f.plan),cipher=createCipheriv('aes-256-gcm',aes,iv);
 cipher.setAAD(Buffer.from(JSON.stringify(binding)));const bytes=Buffer.concat([cipher.update(JSON.stringify(payload)),cipher.final()]);
 const result={version:1,algorithm:'RSA-OAEP-SHA256+A256GCM',binding,recipient_sha256:f.expected.recipientSha256,
  wrapped_key:publicEncrypt({key:f.key,padding:constants.RSA_PKCS1_OAEP_PADDING,oaepHash:'sha256'},aes).toString('base64'),
  iv:iv.toString('base64'),tag:cipher.getAuthTag().toString('base64'),ciphertext:bytes.toString('base64')};aes.fill(0);return result;
}

test('recipient preparation returns only public material and an exact retry keeps the key',async()=>{
 const f=await fixture();try{
  assert.deepEqual(Object.keys(f.prepared).sort(),['public_key_pem','public_key_sha256']);
  const before=await readFile(f.paths.key);
  const again=await prepareSessionRecipient(f.plan,f.deps);
  assert.deepEqual(again,f.prepared);assert.deepEqual(await readFile(f.paths.key),before);
  assert.ok(f.syncs.length>=2);assert.equal((await readdir(f.paths.dir)).some(x=>x.endsWith('.tmp')),false);
 }finally{await f.close();}
});

test('twelve-character native refresh installs atomically for writer/fence and preserves a refreshed session on replay',async()=>{
 for(const kind of ['COORDINATOR','EXECUTOR_FENCE']){
  const f=await fixture({kind});try{
   const r=await installCoordinatorSession(f.sealed,f.expected,f.deps);
   assert.equal(r.backend_verified,false);assert.equal(r.orders_submitted,0);assert.equal(r.session_replaced,false);
   const saved=JSON.parse(await readFile(f.paths.session,'utf8'));
   assert.deepEqual(Object.keys(saved).sort(),['access_token','refresh_token']);
   assert.equal(saved.refresh_token,'a1b2c3d4e5f6');assert.equal(saved.refresh_token.length,12);
   await assert.rejects(lstat(f.paths.key),{code:'ENOENT'});
   const markerBefore=await readFile(f.paths.marker,'utf8');assert.equal(JSON.parse(markerBefore).state,'COMMITTED');
   const next=session(f.plan,'fixture-refreshed-token');await writeFile(f.paths.session,JSON.stringify(next));
   const current=await readFile(f.paths.session,'utf8');
   assert.equal((await installCoordinatorSession(f.sealed,f.expected,f.deps)).status,'REPLAY_PRESERVED');
   assert.equal(await readFile(f.paths.session,'utf8'),current);assert.equal(await readFile(f.paths.marker,'utf8'),markerBefore);
   assert.equal((await verifyCoordinatorSession(f.expected,f.deps)).status,'LOCAL_SCOPE_VERIFIED');
   const publicAgain=await prepareSessionRecipient(f.plan,f.deps);assert.deepEqual(publicAgain,f.prepared);
   assert.equal((await readdir(f.paths.dir)).some(x=>x.endsWith('.tmp')),false);
  }finally{await f.close();}
 }
});

test('wrong binding, recipient, GCM, scope and privileged payload fail without installing',async()=>{
 const f=await fixture();try{
  await assert.rejects(installCoordinatorSession(f.sealed,{...f.expected,tenantId:id(2)},f.deps),/BINDING/);
  await assert.rejects(installCoordinatorSession({...f.sealed,recipient_sha256:'0'.repeat(64)},f.expected,f.deps),/ENVELOPE/);
  await assert.rejects(installCoordinatorSession({...f.sealed,tag:Buffer.alloc(16).toString('base64')},f.expected,f.deps),/DECRYPT/);
  for(const payload of [session(f.plan,'fixture-refresh-bad',{role:'service_role'}),
   session(f.plan,'fixture-refresh-bad',{sub:id(91)}),{...session(f.plan),service_role_key:'fixture-forbidden'},
   {...session(f.plan),refresh_token:'sb_secret_fixture-forbidden'},session(f.plan,'a1b2c3d4e5f')])
   await assert.rejects(installCoordinatorSession(rawSeal(f,payload),f.expected,f.deps),/DECRYPT_OR_SESSION/);
  await assert.rejects(lstat(f.paths.session),{code:'ENOENT'});await assert.rejects(lstat(f.paths.marker),{code:'ENOENT'});
  assert.ok(await lstat(f.paths.key));
 }finally{await f.close();}
});

test('UID/name/IP, private permissions and hardlinks cannot be bypassed',async()=>{
 const f=await fixture();try{
  for(const patch of [{uid:0},{username:'root'},{addresses:['192.0.2.1']}])
   await assert.rejects(installCoordinatorSession(f.sealed,f.expected,{...f.deps,identity:()=>({...f.deps.identity(),...patch})}),/HOST_IDENTITY/);
  f.bad.set(f.paths.dir,{mode:0o755});await assert.rejects(installCoordinatorSession(f.sealed,f.expected,f.deps),/PRIVATE_PATH/);f.bad.clear();
  f.bad.set(f.paths.key,{mode:0o644});await assert.rejects(installCoordinatorSession(f.sealed,f.expected,f.deps),/PRIVATE_PATH/);f.bad.clear();
  if(process.platform==='win32'){
   // Windows validates the policy input; Linux exercises an actual hardlink.
   f.bad.set(f.paths.key,{nlink:2});await assert.rejects(installCoordinatorSession(f.sealed,f.expected,f.deps),/PRIVATE_PATH/);f.bad.clear();
  }else{
   const hardlink=join(f.paths.dir,'fixture-hardlink.pem');await link(f.paths.key,hardlink);
   await assert.rejects(installCoordinatorSession(f.sealed,f.expected,f.deps),/PRIVATE_PATH/);await unlink(hardlink);
  }
  f.bad.set(f.paths.key,{uid:1001});await assert.rejects(installCoordinatorSession(f.sealed,f.expected,f.deps),/PRIVATE_PATH/);f.bad.clear();
 }finally{await f.close();}
});

test('symlinked private parent is rejected before a key/session is read',async t=>{
 const f=await fixture();try{
  const real=f.paths.dir+'-real';await rename(f.paths.dir,real);
  try{await symlink(real,f.paths.dir,process.platform==='win32'?'junction':'dir');}
  catch(e){if(['EPERM','EACCES'].includes(e.code)){t.skip('Host cannot create a symlink fixture.');return;}throw e;}
  await assert.rejects(installCoordinatorSession(f.sealed,f.expected,f.deps),/PARENT_PATH/);
  await unlink(f.paths.dir);await rename(real,f.paths.dir);
 }finally{await f.close();}
});

test('pending receipts recover both crash boundaries without replacing a current token',async()=>{
 for(const phase of ['AFTER_PENDING','AFTER_SESSION']){
  const f=await fixture();try{
   await assert.rejects(installCoordinatorSession(f.sealed,f.expected,{...f.deps,checkpoint:async p=>{if(p===phase)throw Error('fixture crash');}}),/fixture crash/);
   assert.equal(JSON.parse(await readFile(f.paths.marker,'utf8')).state,'PENDING');
   if(phase==='AFTER_SESSION')await writeFile(f.paths.session,JSON.stringify(session(f.plan,'fixture-refreshed-after-crash')));
   await installCoordinatorSession(f.sealed,f.expected,f.deps);
   assert.equal(JSON.parse(await readFile(f.paths.marker,'utf8')).state,'COMMITTED');
   const current=JSON.parse(await readFile(f.paths.session,'utf8'));
   assert.equal(current.refresh_token,phase==='AFTER_SESSION'?'fixture-refreshed-after-crash':'a1b2c3d4e5f6');
  }finally{await f.close();}
 }
});

test('unknown existing sessions/markers and changed requests are never overwritten',async()=>{
 const f=await fixture();try{
  const old=JSON.stringify(session(f.plan,'fixture-existing-session'));await writeFile(f.paths.session,old,{mode:0o600});
  await assert.rejects(installCoordinatorSession(f.sealed,f.expected,f.deps),/UNSCOPED_EXISTING/);
  assert.equal(await readFile(f.paths.session,'utf8'),old);await unlink(f.paths.session);
  await installCoordinatorSession(f.sealed,f.expected,f.deps);
  const marker=await readFile(f.paths.marker,'utf8');
  const nextPlan=provisionPlan({...initial,requestId:id(101)}),nextExpected={...nextPlan,recipientSha256:f.expected.recipientSha256};
  const next=sealCoordinatorSession(nextPlan,session(nextPlan),f.key,f.expected.recipientSha256);
  await assert.rejects(installCoordinatorSession(next,nextExpected,f.deps),/MARKER/);
  assert.equal(await readFile(f.paths.marker,'utf8'),marker);
  await unlink(f.paths.session);await assert.rejects(installCoordinatorSession(f.sealed,f.expected,f.deps),/COMMITTED_SESSION_MISSING/);
 }finally{await f.close();}
});
