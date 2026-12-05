#!/usr/bin/env node
/** Preparation utility. Default is offline PLAN_ONLY. Actual execution is a
 * separate reviewed operation; this file is not imported by any live worker.
 * Central API keys exist only in this short-lived process, never in an envelope,
 * file, command argument, log or destination executor. No trading API is used. */
import {execFileSync} from 'node:child_process';
import {createCipheriv,createHash,createPublicKey,constants,publicEncrypt,randomBytes} from 'node:crypto';
import {readFile,writeFile,lstat,access} from 'node:fs/promises';
import {constants as fsConstants} from 'node:fs';
import {createRequire} from 'node:module';
import {dirname,resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {coordinatorSessionTarget,coordinatorEnvelopeBinding} from './coordinator-session-envelope.mjs';

const PROJECT='otdfpmsegjxpqrzisfmi',ORIGIN=`https://${PROJECT}.supabase.co`;
const UUID=/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
const SHA=/^[a-f0-9]{64}$/;
const fail=code=>{throw Error('COINOPS_PROVISION_'+code);};
const equal=(a,b)=>JSON.stringify(a)===JSON.stringify(b);
const fields={COORDINATOR:'coinops_coordinator_writer',EXECUTOR_FENCE:'coinops_executor_fence'};

export function provisionPlan(input){
 if(!input||!UUID.test(input.authUid??'')||!UUID.test(input.tenantId??'')||!UUID.test(input.requestId??'')
  ||!Object.hasOwn(fields,input.kind)||!['executor-01','executor-02'].includes(input.shardId??'')
  ||typeof input.email!=='string'||input.email.length>254||!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(input.email))fail('PLAN_INVALID');
 const target=coordinatorSessionTarget(input.kind,input.shardId);
 return Object.freeze({protocol:1,projectRef:PROJECT,schema:'coinops',environment:'REAL',
  authUid:input.authUid.toLowerCase(),tenantId:input.tenantId.toLowerCase(),requestId:input.requestId.toLowerCase(),
  shardId:input.shardId,kind:input.kind,email:input.email.toLowerCase(),role:fields[input.kind],
  targetIp:target.ip,targetOwner:target.owner,targetSessionPath:target.path});
}
const machine=p=>({kind:p.kind,tenant_id:p.tenantId,shard_id:p.shardId,environment:'REAL',protocol:1});
const binding=coordinatorEnvelopeBinding;
const marker=p=>({protocol:1,request_id:p.requestId,managed_by:'coinops-coordinator-provision-v1'});
function canonical(value){
 if(Array.isArray(value))return value.map(canonical);
 if(value&&typeof value==='object')return Object.fromEntries(Object.keys(value).sort().map(k=>[k,canonical(value[k])]));
 return value;
}
const sameJson=(a,b)=>equal(canonical(a),canonical(b));

export function recipientPublicKey(pem,expectedSha256){
 if(typeof pem!=='string'||pem.length>16_384||!pem.startsWith('-----BEGIN PUBLIC KEY-----')||!SHA.test(expectedSha256??''))fail('RECIPIENT_INVALID');
 let key;try{key=createPublicKey(pem);}catch{fail('RECIPIENT_INVALID');}
 const bits=key.asymmetricKeyDetails?.modulusLength;
 if(key.asymmetricKeyType!=='rsa'||!Number.isInteger(bits)||bits<2048||bits>8192)fail('RECIPIENT_INVALID');
 const digest=createHash('sha256').update(key.export({type:'spki',format:'der'})).digest('hex');
 if(digest!==expectedSha256)fail('RECIPIENT_FINGERPRINT_MISMATCH');
 return key;
}

function verifiedUser(user,p){
 if(!user||user.id!==p.authUid||user.email?.toLowerCase()!==p.email||user.role!==p.role||user.aud!=='authenticated'
  ||!sameJson(user.app_metadata?.coinops_machine,machine(p))
  ||!sameJson(user.app_metadata?.coinops_machine_provisioning,marker(p))
  ||Object.hasOwn(user.user_metadata??{},'onplay_product'))fail('AUTH_IDENTITY_MISMATCH');
}
function verifiedState(state,p){
 if(state===null)return;
 if(!state||state.protocol!==1||state.auth_uid!==p.authUid||state.kind!==p.kind||state.tenant_id!==p.tenantId
  ||state.shard_id!==p.shardId||state.environment!=='REAL'||!['ACTIVE','DISABLED'].includes(state.status))fail('PRINCIPAL_BINDING_MISMATCH');
}
function sessionPayload(session,p){
 let claims;try{claims=JSON.parse(Buffer.from(session?.access_token?.split('.')[1]??'','base64url').toString());}catch{fail('SESSION_INVALID');}
 if(!session||session.token_type!=='bearer'||typeof session.refresh_token!=='string'||session.refresh_token.length<12||session.refresh_token.length>8192
  ||claims.sub!==p.authUid||claims.role!==p.role||claims.iss!==ORIGIN+'/auth/v1'||claims.aud!=='authenticated'
  ||!UUID.test(claims.session_id??'')||!Number.isSafeInteger(claims.exp)||!Number.isSafeInteger(claims.iat)||claims.exp<=Math.floor(Date.now()/1000)
  ||session.expires_at!==claims.exp||!sameJson(claims.app_metadata?.coinops_machine,machine(p)))fail('SESSION_INVALID');
 return {access_token:session.access_token,refresh_token:session.refresh_token,expires_at:session.expires_at,token_type:'bearer'};
}

export function sealCoordinatorSession(plan,session,key,recipientSha256){
 const payload=sessionPayload(session,plan),context=binding(plan),aad=Buffer.from(JSON.stringify(context));
 const encryptionKey=randomBytes(32),iv=randomBytes(12),plaintext=Buffer.from(JSON.stringify(payload));
 try{
  const cipher=createCipheriv('aes-256-gcm',encryptionKey,iv);cipher.setAAD(aad);
  const ciphertext=Buffer.concat([cipher.update(plaintext),cipher.final()]);
  return {version:1,algorithm:'RSA-OAEP-SHA256+A256GCM',binding:context,recipient_sha256:recipientSha256,
   wrapped_key:publicEncrypt({key,padding:constants.RSA_PKCS1_OAEP_PADDING,oaepHash:'sha256'},encryptionKey).toString('base64'),
   iv:iv.toString('base64'),tag:cipher.getAuthTag().toString('base64'),ciphertext:ciphertext.toString('base64')};
 }finally{encryptionKey.fill(0);plaintext.fill(0);}
}

/** Injected clients/storage make every state transition testable offline. The
 * caller must verify the recipient fingerprint independently at the destination.
 * Only DISABLED registration is prepared; activation follows destination readback
 * in the reviewed control-plane procedure, never this credential utility. */
export async function prepareCoordinatorPrincipal(planInput,options,deps){
 const plan=provisionPlan(planInput),key=recipientPublicKey(options.publicKeyPem,options.recipientSha256);
 const existing=await deps.readCiphertext();
 if(existing!==null){
  if(existing?.version!==1||existing.algorithm!=='RSA-OAEP-SHA256+A256GCM'
   ||!sameJson(existing.binding,binding(plan))||existing.recipient_sha256!==options.recipientSha256
   ||typeof existing.ciphertext!=='string'||typeof existing.wrapped_key!=='string')fail('EXISTING_CIPHERTEXT_MISMATCH');
  return {status:'EXISTING_CIPHERTEXT_REQUIRES_DESTINATION_READBACK',kind:plan.kind,shard_id:plan.shardId,changed:false};
 }
 // No privileged client/key is requested until the recipient and output have
 // passed all offline checks. Nothing below may print a response or SDK error.
 const {admin,publicClient}=await deps.loadClients(plan);
 const target=await admin.rpc('read_coordinator_provisioning_target',{p_tenant_id:plan.tenantId,p_shard_id:plan.shardId});
 if(target.error||target.data?.protocol!==1||target.data.principal_control_protocol!==1
  ||target.data.project_ref!==PROJECT||target.data.schema!=='coinops'||target.data.environment!=='REAL'
  ||target.data.tenant_id!==plan.tenantId||target.data.shard_id!==plan.shardId
  ||target.data.egress_ipv4!==plan.targetIp||target.data.enabled!==true)fail('BASELINE_TARGET_MISMATCH');
 const getState=async()=>{
  const r=await admin.rpc('read_coordinator_principal',{p_auth_uid:plan.authUid});
  if(r.error)fail('PRINCIPAL_READ_UNAVAILABLE');verifiedState(r.data,plan);return r.data;
 };
 const state=await getState();
 const observed=await admin.auth.admin.getUserById(plan.authUid);
 if(observed.error&&observed.error.status!==404)fail('AUTH_READ_UNAVAILABLE');
 if(state?.status==='ACTIVE'){
  if(observed.error||!observed.data?.user)fail('ACTIVE_BINDING_AUTH_UNAVAILABLE');
  verifiedUser(observed.data.user,plan);
  return {status:'ALREADY_ACTIVE_PRESERVED',kind:plan.kind,shard_id:plan.shardId,changed:false};
 }
 if(observed.data?.user){
  verifiedUser(observed.data.user,plan);
  // Passwords/refresh tokens cannot be read back. Never reset an existing user
  // or mint another account on retry when its prior session outcome is unknown.
  fail('AUTH_EXISTS_WITHOUT_CIPHERTEXT_REQUIRES_READBACK');
 }
 if(state!==null)fail('BINDING_EXISTS_WITHOUT_AUTH_REQUIRES_REVIEW');
 const password='Aa1!'+randomBytes(48).toString('base64url');
 const created=await admin.auth.admin.createUser({id:plan.authUid,email:plan.email,password,role:plan.role,email_confirm:true,
  user_metadata:{},app_metadata:{coinops_machine:machine(plan),coinops_machine_provisioning:marker(plan)}});
 let user=created.data?.user;
 if(created.error||!user){
  // One creation attempt only. Its deterministic UID is read back before any
  // continuation; a different email/UID/account is never adopted or overwritten.
  const readback=await admin.auth.admin.getUserById(plan.authUid);
  if(readback.error||!readback.data?.user)fail('AUTH_CREATE_UNCONFIRMED');user=readback.data.user;
 }
 verifiedUser(user,plan);
 const login=await publicClient.auth.signInWithPassword({email:plan.email,password});
 if(login.error||!login.data?.session)fail('NATIVE_LOGIN_UNCONFIRMED');
 sessionPayload(login.data.session,plan);
 // Auth's own endpoint verifies the issued signature/session; a local decode
 // alone never certifies a native token or installs a new binding.
 const authenticated=await publicClient.auth.getUser(login.data.session.access_token);
 if(authenticated.error)fail('NATIVE_TOKEN_VERIFICATION_FAILED');verifiedUser(authenticated.data?.user,plan);
 const envelope=sealCoordinatorSession(plan,login.data.session,key,options.recipientSha256);
 await deps.writeCiphertext(envelope); // Ciphertext exists BEFORE any local/SSH delivery.
 const args={p_auth_uid:plan.authUid,p_kind:plan.kind,p_tenant_id:plan.tenantId,p_shard_id:plan.shardId,p_status:'DISABLED'};
 const controlled=await admin.rpc('control_coordinator_principal',args);
 const final=controlled.error?await getState():controlled.data;
 verifiedState(final,plan);
 if(final?.status!=='DISABLED')fail('PRINCIPAL_CONTROL_UNCONFIRMED');
 return {status:'PREPARED_DISABLED_REQUIRES_DESTINATION_READBACK',kind:plan.kind,shard_id:plan.shardId,
  changed:true,orders_submitted:0,privileged_key_delivered:false};
}

// This loader is called ONLY by an explicitly reviewed future --execute. Do
// not invoke it in a dry run/test. CLI stdout stays in process memory; stderr,
// exceptions, SDK clients and key objects are never returned to the CLI logger.
async function officialClientsInMemory(plan){
 let source;
 try{source=execFileSync('supabase.exe',['projects','api-keys','--remote='+PROJECT,'--reveal','--output-format','json'],
  {encoding:'utf8',env:{...process.env,DO_NOT_TRACK:'1'},stdio:['ignore','pipe','pipe'],timeout:15_000,maxBuffer:2_000_000});}
 catch{fail('CENTRAL_KEY_ACCESS_FAILED');}
 let parsed;try{parsed=JSON.parse(source);}catch{fail('CENTRAL_KEY_FORMAT_INVALID');}source=undefined;
 const keys=Array.isArray(parsed)?parsed:parsed?.keys??parsed?.apiKeys??parsed?.data;
 if(!Array.isArray(keys))fail('CENTRAL_KEY_FORMAT_INVALID');
 const value=r=>r?.api_key??r?.apiKey??r?.key;
 const secret=keys.filter(r=>r.name==='service_role').map(value),anon=keys.filter(r=>r.name==='anon').map(value);
 if(secret.length!==1||anon.length!==1||typeof secret[0]!=='string'||typeof anon[0]!=='string')fail('CENTRAL_KEY_SELECTION_AMBIGUOUS');
 const require=createRequire(new URL('../../apps/web/package.json',import.meta.url)),{createClient}=require('@supabase/supabase-js');
 const boundedFetch=async(input,init)=>{
  const url=new URL(input instanceof Request?input.url:String(input));
  const method=(init?.method??(input instanceof Request?input.method:'GET')).toUpperCase();
  const allowed=(url.pathname==='/auth/v1/admin/users'&&method==='POST')
   ||(url.pathname==='/auth/v1/admin/users/'+plan.authUid&&method==='GET')
   ||(url.pathname==='/auth/v1/token'&&url.searchParams.get('grant_type')==='password'&&method==='POST')
   ||(url.pathname==='/auth/v1/user'&&method==='GET')
   ||(['/rest/v1/rpc/read_coordinator_principal','/rest/v1/rpc/control_coordinator_principal',
    '/rest/v1/rpc/read_coordinator_provisioning_target'].includes(url.pathname)&&method==='POST');
  if(url.origin!==ORIGIN||url.username||url.password||!allowed)fail('TRANSPORT_SCOPE_DENIED');
  return fetch(input,{...init,redirect:'error',cache:'no-store',signal:init?.signal?
   AbortSignal.any([init.signal,AbortSignal.timeout(10_000)]):AbortSignal.timeout(10_000)});
 };
 const options={db:{schema:'coinops'},global:{fetch:boundedFetch,headers:{'x-coinops-tenant-id':plan.tenantId,
  'x-coinops-principal-request-id':plan.requestId}},auth:{persistSession:false,autoRefreshToken:false,detectSessionInUrl:false}};
 return {admin:createClient(ORIGIN,secret[0],options),publicClient:createClient(ORIGIN,anon[0],options)};
}

async function main(){
 const argv=process.argv.slice(2),options=new Map();
 if(argv.includes('--help'))return {status:'OFFLINE_USAGE',required:['--uid','--email','--tenant','--shard','--kind','--request-id'],
  offline:'--prepare-only (default)',execution:'--execute --reviewed-workload-sha256 --recipient-public-key --recipient-key-sha256 --ciphertext-output',
  note:'Execution requires prior review; never prints or writes central keys or plaintext sessions.'};
 for(let i=0;i<argv.length;i++){
  if(['--execute','--execute-reviewed','--prepare-only','--dry-run'].includes(argv[i])){options.set(argv[i],true);continue;}
  if(!['--uid','--email','--tenant','--shard','--kind','--request-id','--reviewed-workload-sha256',
   '--recipient-public-key','--recipient-key-sha256','--ciphertext-output'].includes(argv[i]))fail('ARGUMENTS_INVALID');
  if(!argv[i].startsWith('--')||!argv[i+1]||argv[i+1].startsWith('--'))fail('ARGUMENTS_INVALID');
  options.set(argv[i],argv[++i]);
 }
 const plan=provisionPlan({authUid:options.get('--uid'),email:options.get('--email'),tenantId:options.get('--tenant'),
  shardId:options.get('--shard'),kind:options.get('--kind'),requestId:options.get('--request-id')});
 const execute=options.get('--execute-reviewed')||options.get('--execute');
 if(execute&&(options.get('--prepare-only')||options.get('--dry-run')))fail('ARGUMENTS_INVALID');
 if(!execute)return {status:'PLAN_ONLY_NO_NETWORK_OR_WRITES',kind:plan.kind,shard_id:plan.shardId,
  project_ref:PROJECT,schema:'coinops',target_ip:plan.targetIp,target_owner:plan.targetOwner,target_session_path:plan.targetSessionPath,orders_submitted:0};
 const generated=await readFile(new URL('../../apps/web/lib/supabase/workload-fingerprint.generated.ts',import.meta.url),'utf8');
 const workload=generated.match(/WORKLOAD_CODE_SHA256 = "([a-f0-9]{64})"/)?.[1];
 if(!workload||options.get('--reviewed-workload-sha256')!==workload)fail('REVIEWED_WORKLOAD_REQUIRED');
 const publicPath=resolve(String(options.get('--recipient-public-key')??'')),output=resolve(String(options.get('--ciphertext-output')??''));
 if(!/\.(?:public|pub)\.pem$/i.test(publicPath)||!output.endsWith('.sealed.json'))fail('OUTPUT_SCOPE_INVALID');
 const info=await lstat(publicPath);if(!info.isFile()||info.isSymbolicLink()||info.size>16_384)fail('RECIPIENT_INVALID');
 await access(dirname(output),fsConstants.W_OK);
 const publicKeyPem=await readFile(publicPath,'utf8'),recipientSha256=options.get('--recipient-key-sha256');
 return prepareCoordinatorPrincipal(plan,{publicKeyPem,recipientSha256},{loadClients:officialClientsInMemory,
  readCiphertext:async()=>{
   let info;try{info=await lstat(output);}catch(e){if(e.code==='ENOENT')return null;fail('CIPHERTEXT_READ_FAILED');}
   if(!info.isFile()||info.isSymbolicLink()||info.size>65_536)fail('EXISTING_CIPHERTEXT_MISMATCH');
   try{return JSON.parse(await readFile(output,'utf8'));}catch{fail('EXISTING_CIPHERTEXT_MISMATCH');}
  },writeCiphertext:async envelope=>{
   try{await writeFile(output,JSON.stringify(envelope)+'\n',{flag:'wx',mode:0o600});}catch{fail('CIPHERTEXT_WRITE_FAILED');}
  }});
}
if(process.argv[1]&&pathToFileURL(resolve(process.argv[1])).href===import.meta.url){
 main().then(result=>process.stdout.write(JSON.stringify(result)+'\n')).catch(error=>{
  const code=error instanceof Error&&/^COINOPS_PROVISION_[A-Z0-9_]+$/.test(error.message)?error.message:'COINOPS_PROVISION_FAILED';
  process.stderr.write(code+'\n');process.exitCode=1;
 });
}
