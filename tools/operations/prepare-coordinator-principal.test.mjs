import assert from 'node:assert/strict';
import {createDecipheriv,createHash,generateKeyPairSync,privateDecrypt,constants} from 'node:crypto';
import test from 'node:test';
import {prepareCoordinatorPrincipal,provisionPlan,recipientPublicKey} from './prepare-coordinator-principal.mjs';

// Entirely synthetic clients/session and an ephemeral in-memory recipient. No
// CLI subprocess, remote request, key lookup, filesystem secret or SSH is used.
const id=n=>`00000000-0000-4000-8000-${String(n).padStart(12,'0')}`;
const plan={authUid:id(90),email:'fixture-machine@example.invalid',tenantId:id(1),shardId:'executor-02',kind:'EXECUTOR_FENCE',requestId:id(100)};
const pair=generateKeyPairSync('rsa',{modulusLength:2048});
const publicKeyPem=pair.publicKey.export({type:'spki',format:'pem'});
const recipientSha256=createHash('sha256').update(pair.publicKey.export({type:'spki',format:'der'})).digest('hex');
const options={publicKeyPem,recipientSha256};

function fixture({existing=false,active=false,createUnknown=false,controlUnknown=false,createAbsent=false,wrongTarget=false}={}){
 let user=null,principal=null,envelope=null,session=null,password=null;
 const calls={loaded:0,created:0,login:0,getUser:0,written:0,controlled:0};
 const p=provisionPlan(plan);
 const makeUser=attrs=>({id:p.authUid,email:p.email,role:attrs.role,aud:'authenticated',user_metadata:attrs.user_metadata,app_metadata:attrs.app_metadata});
 const metadata={coinops_machine:{kind:p.kind,tenant_id:p.tenantId,shard_id:p.shardId,environment:'REAL',protocol:1},
  coinops_machine_provisioning:{protocol:1,request_id:p.requestId,managed_by:'coinops-coordinator-provision-v1'}};
 if(existing)user=makeUser({role:p.role,user_metadata:{},app_metadata:metadata});
 const state=status=>({protocol:1,auth_uid:p.authUid,kind:p.kind,tenant_id:p.tenantId,shard_id:p.shardId,environment:'REAL',status});
 if(active)principal=state('ACTIVE');
 const admin={auth:{admin:{
  async getUserById(uid){assert.equal(uid,p.authUid);return user?{data:{user},error:null}:{data:{user:null},error:{status:404}};},
  async createUser(attrs){calls.created++;assert.equal(attrs.id,p.authUid);password=attrs.password;
   assert.match(password,/^Aa1!/);assert.ok(password.length<=72);assert.deepEqual(attrs.user_metadata,{});
   if(!createAbsent)user=makeUser(attrs);
   return createUnknown||createAbsent?{data:{user:null},error:{status:503}}:{data:{user},error:null};}
 }},async rpc(name,args){
  if(name==='read_coordinator_provisioning_target')return {data:{protocol:1,principal_control_protocol:1,project_ref:'otdfpmsegjxpqrzisfmi',
   schema:'coinops',environment:'REAL',tenant_id:p.tenantId,shard_id:p.shardId,egress_ipv4:wrongTarget?'192.0.2.1':p.targetIp,enabled:true},error:null};
  if(name==='read_coordinator_principal')return {data:principal,error:null};
  assert.equal(name,'control_coordinator_principal');calls.controlled++;assert.equal(args.p_status,'DISABLED');
  assert.ok(envelope,'ciphertext must be written before registry mutation');principal=state('DISABLED');
  return controlUnknown?{data:null,error:{status:503}}:{data:principal,error:null};
 }};
 const publicClient={auth:{
  async signInWithPassword(args){calls.login++;assert.equal(args.password,password);assert.equal(args.email,p.email);
   const exp=Math.floor(Date.now()/1000)+3600;
   const payload={sub:p.authUid,session_id:id(101),aud:'authenticated',role:p.role,exp,iat:Math.floor(Date.now()/1000),
    iss:'https://otdfpmsegjxpqrzisfmi.supabase.co/auth/v1',app_metadata:metadata};
   session={access_token:'fixture.'+Buffer.from(JSON.stringify(payload)).toString('base64url')+'.signature',
    refresh_token:'fixture-refresh-token-only',expires_at:exp,token_type:'bearer'};
   return {data:{session},error:null};},
  async getUser(token){calls.getUser++;assert.equal(token,session.access_token);return {data:{user},error:null};}
 }};
 const deps={readCiphertext:async()=>envelope,loadClients:async()=>{calls.loaded++;return {admin,publicClient};},
  writeCiphertext:async value=>{calls.written++;envelope=value;}};
 return {calls,deps,get envelope(){return envelope;},get session(){return session;},get password(){return password;},
  tamperUser:f=>{user=f(user);},setEnvelope:v=>{envelope=v;}};
}

test('offline plan and recipient checks reject foreign/ambiguous scope before loading a client',async()=>{
 assert.equal(provisionPlan(plan).role,'coinops_executor_fence');
 for(const delta of [{authUid:'bad'},{kind:'service_role'},{requestId:'bad'},{shardId:'foreign'},{email:'bad'}])
  assert.throws(()=>provisionPlan({...plan,...delta}),/PLAN_INVALID/);
 const f=fixture();
 await assert.rejects(prepareCoordinatorPrincipal(plan,{...options,recipientSha256:'0'.repeat(64)},f.deps),/FINGERPRINT_MISMATCH/);
 assert.equal(f.calls.loaded,0);assert.equal(f.calls.created,0);
 const wrong=fixture({wrongTarget:true});await assert.rejects(prepareCoordinatorPrincipal(plan,options,wrong.deps),/BASELINE_TARGET_MISMATCH/);
 assert.equal(wrong.calls.created,0);assert.equal(wrong.calls.login,0);
 assert.throws(()=>recipientPublicKey(pair.privateKey.export({type:'pkcs8',format:'pem'}),recipientSha256),/RECIPIENT_INVALID/);
});

test('official-flow adapter prepares exactly one scoped native user and encrypts only its technical session',async()=>{
 const f=fixture(),result=await prepareCoordinatorPrincipal(plan,options,f.deps);
 assert.equal(result.status,'PREPARED_DISABLED_REQUIRES_DESTINATION_READBACK');
 assert.deepEqual(f.calls,{loaded:1,created:1,login:1,getUser:1,written:1,controlled:1});
 assert.equal(result.privileged_key_delivered,false);assert.equal(result.orders_submitted,0);
 const e=f.envelope,key=privateDecrypt({key:pair.privateKey,padding:constants.RSA_PKCS1_OAEP_PADDING,oaepHash:'sha256'},Buffer.from(e.wrapped_key,'base64'));
 const decipher=createDecipheriv('aes-256-gcm',key,Buffer.from(e.iv,'base64'));
 decipher.setAAD(Buffer.from(JSON.stringify(e.binding)));decipher.setAuthTag(Buffer.from(e.tag,'base64'));
 const payload=JSON.parse(Buffer.concat([decipher.update(Buffer.from(e.ciphertext,'base64')),decipher.final()]).toString());
 assert.deepEqual(payload,f.session);
 assert.deepEqual(Object.keys(payload).sort(),['access_token','expires_at','refresh_token','token_type']);
 const encoded=JSON.stringify(e);assert.equal(encoded.includes(f.session.access_token),false);assert.equal(encoded.includes(f.session.refresh_token),false);
 assert.equal(encoded.includes(f.password),false);assert.equal('api_key' in payload,false);assert.equal('service_role_key' in payload,false);
 const retry=await prepareCoordinatorPrincipal(plan,options,f.deps);
 assert.equal(retry.status,'EXISTING_CIPHERTEXT_REQUIRES_DESTINATION_READBACK');assert.equal(f.calls.loaded,1);
 key.fill(0);
});

test('ambiguous creation/control replies are read back without another create, password reset or mutation retry',async()=>{
 for(const args of [{createUnknown:true},{controlUnknown:true},{createUnknown:true,controlUnknown:true}]){
  const f=fixture(args);const result=await prepareCoordinatorPrincipal(plan,options,f.deps);
  assert.equal(result.status,'PREPARED_DISABLED_REQUIRES_DESTINATION_READBACK');assert.equal(f.calls.created,1);assert.equal(f.calls.controlled,1);
 }
 const f=fixture({createAbsent:true});await assert.rejects(prepareCoordinatorPrincipal(plan,options,f.deps),/AUTH_CREATE_UNCONFIRMED/);
 assert.equal(f.calls.created,1);assert.equal(f.calls.login,0);assert.equal(f.calls.written,0);
});

test('existing active identity is preserved; existing unknown session is never reset or replaced',async()=>{
 const live=fixture({existing:true,active:true});
 assert.equal((await prepareCoordinatorPrincipal(plan,options,live.deps)).status,'ALREADY_ACTIVE_PRESERVED');
 assert.equal(live.calls.created,0);assert.equal(live.calls.login,0);assert.equal(live.calls.controlled,0);
 const unknown=fixture({existing:true});
 await assert.rejects(prepareCoordinatorPrincipal(plan,options,unknown.deps),/AUTH_EXISTS_WITHOUT_CIPHERTEXT/);
 assert.equal(unknown.calls.created,0);assert.equal(unknown.calls.login,0);assert.equal(unknown.calls.controlled,0);
 const foreign=fixture({existing:true});foreign.tamperUser(u=>({...u,email:'foreign@example.invalid'}));
 await assert.rejects(prepareCoordinatorPrincipal(plan,options,foreign.deps),/AUTH_IDENTITY_MISMATCH/);
 assert.equal(foreign.calls.created,0);
});

test('ciphertext retry is bound to recipient/UID/shard/request and a disk failure cannot activate a principal',async()=>{
 const f=fixture();await prepareCoordinatorPrincipal(plan,options,f.deps);
 f.setEnvelope({...f.envelope,binding:{...f.envelope.binding,shard_id:'executor-01'}});
 await assert.rejects(prepareCoordinatorPrincipal(plan,options,f.deps),/EXISTING_CIPHERTEXT_MISMATCH/);
 assert.equal(f.calls.loaded,1);
 const disk=fixture();disk.deps.writeCiphertext=async()=>{throw Error('fixture write failed');};
 await assert.rejects(prepareCoordinatorPrincipal(plan,options,disk.deps),/fixture write failed/);
 assert.equal(disk.calls.controlled,0);assert.equal(disk.calls.created,1);
});
