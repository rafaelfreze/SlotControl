#!/usr/bin/env node
/** VPS-only receiver. No network, Auth administration, trading, shell, sudo or
 * service control. Default CLI mode is an offline public plan. */
import {constants as C} from 'node:fs';
import {lstat,open,mkdir,link,unlink,rename,realpath} from 'node:fs/promises';
import {dirname,parse,join,resolve,posix} from 'node:path';
import {userInfo,networkInterfaces} from 'node:os';
import {createHash,createPrivateKey,createPublicKey,createDecipheriv,generateKeyPairSync,privateDecrypt,constants,randomUUID} from 'node:crypto';
import {pathToFileURL} from 'node:url';
import {validateMachineSession} from '../../apps/web/lib/coinops-coordinator/scoped-auth-session.ts';
import {coordinatorSessionTarget,validateCoordinatorEnvelopeBinding,samePublicJson,UUID_PATTERN,SHA256_PATTERN} from './coordinator-session-envelope.mjs';

const fail=code=>{throw Error('COINOPS_RECEIVER_'+code);};
const nativeIdentity=()=>({platform:process.platform,uid:process.getuid?.(),username:userInfo().username,
 addresses:Object.values(networkInterfaces()).flat().filter(x=>x&&(x.family==='IPv4'||x.family===4)).map(x=>x.address)});
function context(deps={}){
 return {identity:deps.identity??nativeIdentity,mapPath:deps.mapPath??(p=>p),metadata:deps.metadata??((p,s)=>s),
  checkpoint:deps.checkpoint??(async()=>{}),generate:deps.generate??(()=>generateKeyPairSync('rsa',{modulusLength:3072})),
  syncDirectory:deps.syncDirectory??syncDirectory,publishNoReplace:deps.publishNoReplace??link,now:deps.now??Date.now};
}
function paths(expected,ctx){
 const target=coordinatorSessionTarget(expected.kind,expected.shardId);
 if(!UUID_PATTERN.test(expected.requestId??''))fail('REQUEST_INVALID');
 const directory=posix.dirname(target.path),base=posix.dirname(directory);
 return {target,base:ctx.mapPath(base),directory:ctx.mapPath(directory),session:ctx.mapPath(target.path),
  marker:ctx.mapPath(posix.join(directory,'session.provision.json')),
  key:ctx.mapPath(posix.join(directory,`recipient.${expected.requestId}.private.pem`)),
  pub:ctx.mapPath(posix.join(directory,`recipient.${expected.requestId}.public.pem`))};
}
function executionIdentity(p,ctx){
 const who=ctx.identity();
 if(who.platform!=='linux'||!Number.isInteger(who.uid)||who.uid===0||who.username!==p.target.owner
  ||!Array.isArray(who.addresses)||!who.addresses.includes(p.target.ip))fail('HOST_IDENTITY_DENIED');
 return who;
}
async function maybeStat(path){try{return await lstat(path);}catch(e){if(e.code==='ENOENT')return null;throw e;}}
function privateMetadata(path,stat,who,ctx,directory=false){
 const info=ctx.metadata(path,stat);
 if(stat.isSymbolicLink()||!(directory?stat.isDirectory():stat.isFile())||!directory&&(info.nlink??stat.nlink)!==1
  ||info.uid!==who.uid||(info.mode&0o777)!==(directory?0o700:0o600))fail('PRIVATE_PATH_DENIED');
}
async function protectedDirectory(p,who,ctx,create){
 // Validate EVERY ancestor without following links; only the dedicated service
 // base/child must be 0700. /var and /var/lib remain existing system directories.
 const root=parse(p.directory).root,parts=p.directory.slice(root.length).split(/[\\/]/).filter(Boolean);
 let cursor=root;
 for(const part of parts){
  cursor=join(cursor,part);let info=await maybeStat(cursor);
  if(!info&&create&&cursor===p.directory){await mkdir(cursor,{mode:0o700}).catch(e=>{if(e.code!=='EEXIST')throw e;});info=await maybeStat(cursor);}
  if(!info||!info.isDirectory()||info.isSymbolicLink())fail('PARENT_PATH_DENIED');
  if(cursor===p.base||cursor===p.directory)privateMetadata(cursor,info,who,ctx,true);
 }
 if(await realpath(p.directory)!==p.directory)fail('PARENT_PATH_DENIED');
}
async function privateBytes(path,who,ctx,max=30_000){
 const info=await maybeStat(path);if(!info)return null;
 privateMetadata(path,info,who,ctx);if(info.size>max)fail('PRIVATE_FILE_TOO_LARGE');
 const fd=await open(path,C.O_RDONLY|(C.O_NOFOLLOW??0));
 try{
  const checked=await fd.stat();privateMetadata(path,checked,who,ctx);
  if(checked.ino!==info.ino||checked.dev!==info.dev||checked.size>max)fail('PRIVATE_PATH_CHANGED');
  return await fd.readFile();
 }finally{await fd.close();}
}
async function privateJson(path,who,ctx,max=30_000){
 const bytes=await privateBytes(path,who,ctx,max);if(bytes===null)return null;
 try{return JSON.parse(bytes.toString('utf8'));}catch{fail('PRIVATE_JSON_INVALID');}finally{bytes.fill(0);}
}
async function syncDirectory(path){const fd=await open(path,'r');try{await fd.sync();}finally{await fd.close();}}
async function atomicPublish(path,bytes,who,ctx,replace=false){
 const temp=path+'.'+randomUUID()+'.tmp';let fd;let published=false;
 try{
  fd=await open(temp,C.O_WRONLY|C.O_CREAT|C.O_EXCL|(C.O_NOFOLLOW??0),0o600);
  await fd.writeFile(bytes);await fd.sync();privateMetadata(temp,await fd.stat(),who,ctx);await fd.close();fd=null;
  if(replace){await rename(temp,path);published=true;}
  else{
   try{await ctx.publishNoReplace(temp,path);published=true;}catch(e){if(e.code!=='EEXIST')throw e;}
   await unlink(temp);
  }
  await ctx.syncDirectory(dirname(path));return published;
 }finally{if(fd)await fd.close().catch(()=>{});await unlink(temp).catch(e=>{if(e.code!=='ENOENT')throw e;});}
}
const fingerprint=key=>createHash('sha256').update(createPublicKey(key).export({type:'spki',format:'der'})).digest('hex');
function publicFingerprint(key){return createHash('sha256').update(key.export({type:'spki',format:'der'})).digest('hex');}
async function recipientKey(p,who,ctx){
 const bytes=await privateBytes(p.key,who,ctx,16_384);if(!bytes)fail('RECIPIENT_KEY_MISSING');
 try{
  const key=createPrivateKey(bytes),bits=key.asymmetricKeyDetails?.modulusLength;
  if(key.asymmetricKeyType!=='rsa'||!Number.isInteger(bits)||bits<2048||bits>8192)fail('RECIPIENT_KEY_INVALID');
  return key;
 }catch{fail('RECIPIENT_KEY_INVALID');}finally{bytes.fill(0);}
}

/** Generate an ephemeral recipient only on the actual reviewed target user/IP.
 * Return PUBLIC material only. Existing private/public files are never replaced. */
export async function prepareSessionRecipient(expected,deps={}){
 const ctx=context(deps),p=paths(expected,ctx),who=executionIdentity(p,ctx);
 await protectedDirectory(p,who,ctx,true);
 let keyExists=await maybeStat(p.key),pubExists=await maybeStat(p.pub);
 if(!keyExists&&pubExists){
  const marker=await privateJson(p.marker,who,ctx);
  if(marker?.state!=='COMMITTED'||marker.binding?.request_id!==expected.requestId)fail('RECIPIENT_STATE_INCOMPLETE');
  const pub=await privateBytes(p.pub,who,ctx,16_384);try{
   const publicKey=createPublicKey(pub),sha=publicFingerprint(publicKey);
   if(sha!==marker.recipient_sha256)fail('RECIPIENT_FINGERPRINT_MISMATCH');
   return {public_key_pem:publicKey.export({type:'spki',format:'pem'}),public_key_sha256:sha};
  }finally{pub?.fill(0);}
 }
 if(!keyExists){
  const old=await privateJson(p.marker,who,ctx);
  if(old||await maybeStat(p.session))fail('EXISTING_SESSION_PRESERVED');
  const pair=ctx.generate(),bytes=Buffer.from(pair.privateKey.export({type:'pkcs8',format:'pem'}));
  try{await atomicPublish(p.key,bytes,who,ctx);}finally{bytes.fill(0);}
 }
 const key=await recipientKey(p,who,ctx),publicKey=createPublicKey(key),pem=publicKey.export({type:'spki',format:'pem'});
 await atomicPublish(p.pub,Buffer.from(pem),who,ctx);
 const stored=await privateBytes(p.pub,who,ctx,16_384);
 try{if(publicFingerprint(createPublicKey(stored))!==publicFingerprint(publicKey))fail('RECIPIENT_FINGERPRINT_MISMATCH');}
 finally{stored?.fill(0);}
 return {public_key_pem:pem,public_key_sha256:publicFingerprint(publicKey)};
}

function envelopeHeader(envelope,expected){
 const keys=['algorithm','binding','ciphertext','iv','recipient_sha256','tag','version','wrapped_key'];
 if(!envelope||!samePublicJson(Object.keys(envelope).sort(),keys)||envelope.version!==1
  ||envelope.algorithm!=='RSA-OAEP-SHA256+A256GCM'||!SHA256_PATTERN.test(expected.recipientSha256??'')
  ||envelope.recipient_sha256!==expected.recipientSha256)fail('ENVELOPE_INVALID');
 return validateCoordinatorEnvelopeBinding(envelope.binding,expected);
}
function base64(value,size,max=size){
 if(typeof value!=='string'||value.length>Math.ceil(max/3)*4||!value.length||!/^[A-Za-z0-9+/]+={0,2}$/.test(value))fail('ENVELOPE_INVALID');
 const bytes=Buffer.from(value,'base64');
 if(bytes.length<size||bytes.length>max||bytes.toString('base64')!==value)fail('ENVELOPE_INVALID');return bytes;
}
function normalizedSession(value,binding){
 if(!value||typeof value!=='object'||Array.isArray(value)
  ||Object.keys(value).some(k=>!['access_token','refresh_token','expires_at','token_type'].includes(k)))fail('SESSION_INVALID');
 const target=coordinatorSessionTarget(binding.kind,binding.shard_id);
 let parsed,claims;try{
  parsed=validateMachineSession(value,{role:target.role,tenantId:binding.tenant_id,shardId:binding.shard_id,principalId:binding.auth_uid});
  claims=JSON.parse(Buffer.from(value.access_token.split('.')[1],'base64url').toString());
 }catch{fail('SESSION_INVALID');}
 if(claims.aud!=='authenticated'||value.token_type!==undefined&&value.token_type!=='bearer'
  ||value.expires_at!==undefined&&value.expires_at*1000!==parsed.expiresAt
  ||value.refresh_token.startsWith('sb_'))fail('SESSION_INVALID');
 try{const refreshClaims=JSON.parse(Buffer.from(value.refresh_token.split('.')[1]??'','base64url').toString());
  if(['service_role','supabase_admin'].includes(refreshClaims.role))fail('PRIVILEGED_TOKEN_DENIED');
 }catch(e){if(e.message==='COINOPS_RECEIVER_PRIVILEGED_TOKEN_DENIED')throw e;}
 return parsed.session;
}
const encryptedDigest=envelope=>{
 const sorted=v=>v&&typeof v==='object'?Object.fromEntries(Object.keys(v).sort().map(k=>[k,sorted(v[k])])):v;
 return createHash('sha256').update(JSON.stringify(sorted(envelope))).digest('hex');
};
function matchingMarker(marker,binding,envelope){
 if(!marker||marker.version!==1||!['PENDING','COMMITTED'].includes(marker.state)
  ||!samePublicJson(marker.binding,binding)||marker.recipient_sha256!==envelope.recipient_sha256
  ||marker.envelope_sha256!==encryptedDigest(envelope)||!Number.isFinite(Date.parse(marker.created_at)))fail('MARKER_MISMATCH');
}
async function cleanupRecipient(p,expected,who,ctx){
 if(!await maybeStat(p.key))return;
 const key=await recipientKey(p,who,ctx);if(fingerprint(key)!==expected.recipientSha256)fail('RECIPIENT_FINGERPRINT_MISMATCH');
 const info=await lstat(p.key);privateMetadata(p.key,info,who,ctx);await unlink(p.key);await ctx.syncDirectory(p.directory);
}
async function commitMarker(p,marker,who,ctx){
 if(marker.state==='COMMITTED')return;
 await atomicPublish(p.marker,Buffer.from(JSON.stringify({...marker,state:'COMMITTED'})),who,ctx,true);
}

/** Never overwrites a session. A pending receipt makes crash recovery explicit;
 * replays validate current identity and preserve already-rotated refresh tokens.
 * No local decode constitutes backend signature validation or LIVE readiness. */
export async function installCoordinatorSession(envelope,expected,deps={}){
 const binding=envelopeHeader(envelope,expected),ctx=context(deps),p=paths(expected,ctx),who=executionIdentity(p,ctx);
 await protectedDirectory(p,who,ctx,false);
 let marker=await privateJson(p.marker,who,ctx),current=await privateJson(p.session,who,ctx);
 if(marker){
  matchingMarker(marker,binding,envelope);
  if(current){normalizedSession(current,binding);await commitMarker(p,marker,who,ctx);await cleanupRecipient(p,expected,who,ctx);
   return {status:'REPLAY_PRESERVED',kind:binding.kind,shard_id:binding.shard_id,session_replaced:false};}
  if(marker.state==='COMMITTED')fail('COMMITTED_SESSION_MISSING');
 }else if(current)fail('UNSCOPED_EXISTING_SESSION');
 const key=await recipientKey(p,who,ctx);if(fingerprint(key)!==expected.recipientSha256)fail('RECIPIENT_FINGERPRINT_MISMATCH');
 let secret,plaintext,session;
 try{
  secret=privateDecrypt({key,padding:constants.RSA_PKCS1_OAEP_PADDING,oaepHash:'sha256'},base64(envelope.wrapped_key,key.asymmetricKeyDetails.modulusLength/8));
  if(secret.length!==32)fail('ENVELOPE_INVALID');
  const decipher=createDecipheriv('aes-256-gcm',secret,base64(envelope.iv,12));
  decipher.setAAD(Buffer.from(JSON.stringify(binding)));decipher.setAuthTag(base64(envelope.tag,16));
  plaintext=Buffer.concat([decipher.update(base64(envelope.ciphertext,1,30_000)),decipher.final()]);
  if(plaintext.length>30_000)fail('SESSION_INVALID');
  session=normalizedSession(JSON.parse(plaintext.toString('utf8')),binding);
 }catch{fail('DECRYPT_OR_SESSION_INVALID');}finally{secret?.fill(0);plaintext?.fill(0);}
 if(!marker){
  const pending={version:1,state:'PENDING',binding,recipient_sha256:envelope.recipient_sha256,
   envelope_sha256:encryptedDigest(envelope),created_at:new Date(ctx.now()).toISOString()};
  await atomicPublish(p.marker,Buffer.from(JSON.stringify(pending)),who,ctx);
  marker=await privateJson(p.marker,who,ctx);matchingMarker(marker,binding,envelope);
 }
 await ctx.checkpoint('AFTER_PENDING');
 const encoded=Buffer.from(JSON.stringify(session));
 try{await atomicPublish(p.session,encoded,who,ctx);}finally{encoded.fill(0);}
 current=await privateJson(p.session,who,ctx);normalizedSession(current,binding);
 await ctx.checkpoint('AFTER_SESSION');
 await commitMarker(p,marker,who,ctx);await cleanupRecipient(p,expected,who,ctx);
 return {status:'INSTALLED_REQUIRES_CONTROL_PLANE_READBACK',kind:binding.kind,shard_id:binding.shard_id,
  session_replaced:false,local_scope_verified:true,backend_verified:false,orders_submitted:0};
}

export async function verifyCoordinatorSession(expected,deps={}){
 const ctx=context(deps),p=paths(expected,ctx),who=executionIdentity(p,ctx);
 await protectedDirectory(p,who,ctx,false);
 const marker=await privateJson(p.marker,who,ctx);if(marker?.state!=='COMMITTED')fail('INSTALLATION_INCOMPLETE');
 validateCoordinatorEnvelopeBinding(marker.binding,expected);
 if(expected.recipientSha256&&marker.recipient_sha256!==expected.recipientSha256)fail('MARKER_MISMATCH');
 const current=await privateJson(p.session,who,ctx);normalizedSession(current,marker.binding);
 return {status:'LOCAL_SCOPE_VERIFIED',kind:expected.kind,shard_id:expected.shardId,backend_verified:false,orders_submitted:0};
}

async function main(){
 const argv=process.argv.slice(2),args=new Map(),flags=new Set(['--execute','--prepare-recipient','--install','--verify','--plan']);
 if(argv.includes('--help'))return {status:'OFFLINE_USAGE',flags:[...flags],required:['--kind','--shard','--request-id'],
  install:['--auth-uid','--tenant','--recipient-key-sha256','ciphertext JSON on stdin'],note:'Run as expected target UID; no network/ACTIVE/trading action.'};
 for(let i=0;i<argv.length;i++){
  if(flags.has(argv[i])){args.set(argv[i],true);continue;}
  if(!['--kind','--shard','--request-id','--auth-uid','--tenant','--recipient-key-sha256'].includes(argv[i])||!argv[i+1])fail('ARGUMENTS_INVALID');
  args.set(argv[i],argv[++i]);
 }
 const expected={kind:args.get('--kind'),shardId:args.get('--shard'),requestId:args.get('--request-id'),
  authUid:args.get('--auth-uid'),tenantId:args.get('--tenant'),recipientSha256:args.get('--recipient-key-sha256')};
 const target=coordinatorSessionTarget(expected.kind,expected.shardId);
 const modes=['--prepare-recipient','--install','--verify'].filter(k=>args.get(k));if(modes.length>1)fail('ARGUMENTS_INVALID');
 if(args.get('--plan')||!modes.length||modes[0]!=='--verify'&&!args.get('--execute'))
  return {status:'PLAN_ONLY_NO_PRIVATE_READ_OR_WRITE',target_ip:target.ip,target_owner:target.owner,target_session_path:target.path};
 if(args.get('--prepare-recipient'))return prepareSessionRecipient(expected);
 if(args.get('--verify'))return verifyCoordinatorSession(expected);
 let size=0,chunks=[];for await(const bytes of process.stdin){size+=bytes.length;if(size>65_536)fail('ENVELOPE_TOO_LARGE');chunks.push(bytes);}
 let envelope;try{envelope=JSON.parse(Buffer.concat(chunks).toString('utf8'));}catch{fail('ENVELOPE_INVALID');}chunks=[];
 return installCoordinatorSession(envelope,expected);
}
if(process.argv[1]&&pathToFileURL(resolve(process.argv[1])).href===import.meta.url){
 main().then(value=>process.stdout.write(JSON.stringify(value)+'\n')).catch(error=>{
  const code=error instanceof Error&&/^COINOPS_RECEIVER_[A-Z0-9_]+$/.test(error.message)?error.message:'COINOPS_RECEIVER_FAILED';
  process.stderr.write(code+'\n');process.exitCode=1;
 });
}
