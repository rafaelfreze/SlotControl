import {createClient} from '@supabase/supabase-js';
import {WORKLOAD_CODE_SHA256} from '../supabase/workload-fingerprint.generated.ts';
import {COORDINATOR_DIRECT_RPCS,COORDINATOR_INSERT_RESOURCES,COORDINATOR_READ_RESOURCES,
 COORDINATOR_RESOURCE_MAP,COORDINATOR_RPC_MAP,COORDINATOR_WRITE_RESOURCES} from './scoped-client-contract.ts';

const ORIGIN='https://otdfpmsegjxpqrzisfmi.supabase.co';
const UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const reads=new Set<string>(COORDINATOR_READ_RESOURCES),writes=new Set<string>(COORDINATOR_WRITE_RESOURCES);
const inserts=new Set<string>(COORDINATOR_INSERT_RESOURCES);
const directRpcs=new Set<string>([...COORDINATOR_DIRECT_RPCS,...Object.values(COORDINATOR_RPC_MAP)]);

export type ScopedCoordinatorClientConfig={url:string;anonKey:string;tenantId:string;shardId:string;
 accessToken:()=>Promise<string>;fetcher?:typeof fetch};
export type ScopedCoordinatorClientProvider=()=>ScopedCoordinatorClientConfig;
let provider:ScopedCoordinatorClientProvider|undefined;

/** Configure once in the server coordinator bootstrap. Tokens and rotation stay
 * in the caller's private provider; this module never reads a service key. */
export function configureScopedCoordinatorClientProvider(value:ScopedCoordinatorClientProvider){
 if(typeof window!=='undefined'||typeof value!=='function'||provider)
  throw Error('COINOPS_COORDINATOR_CLIENT_CONFIGURATION_DENIED');
 provider=value;
}

function payload(token:string):Record<string,unknown>{
 try{
  if(typeof token!=='string'||token.length>32_768||token.split('.').length!==3)throw Error();
  const p:unknown=JSON.parse(Buffer.from(token.split('.')[1],'base64url').toString('utf8'));
  if(!p||typeof p!=='object'||Array.isArray(p))throw Error();
  return p as Record<string,unknown>;
 }catch{throw Error('COINOPS_COORDINATOR_TOKEN_INVALID');}
}

function validateToken(token:string,config:ScopedCoordinatorClientConfig){
 const p=payload(token),app=p.app_metadata as {coinops_machine?:Record<string,unknown>}|undefined,m=app?.coinops_machine;
 if(p.role!=='coinops_coordinator_writer'||p.iss!==ORIGIN+'/auth/v1'||p.aud!=='authenticated'
  ||!UUID.test(String(p.sub??''))||!UUID.test(String(p.session_id??''))||typeof p.exp!=='number'
  ||!Number.isSafeInteger(p.exp)||p.exp<=Math.floor(Date.now()/1000)||m?.kind!=='COORDINATOR'
  ||m.tenant_id!==config.tenantId||m.shard_id!==config.shardId||m.environment!=='REAL'||m.protocol!==1)
  throw Error('COINOPS_COORDINATOR_TOKEN_SCOPE_DENIED');
 // This decode is only a routing/privilege precheck. Supabase verifies the JWT
 // signature and SQL revalidates the active principal/session on every call.
}

function validateConfig(config:ScopedCoordinatorClientConfig){
 let url:URL;try{url=new URL(config.url);}catch{throw Error('COINOPS_COORDINATOR_PROJECT_INVALID');}
 if(url.origin!==ORIGIN||url.username||url.password||url.pathname!=='/'||url.search||url.hash
  ||!UUID.test(config.tenantId)||!/^executor-[0-9]{2,}$/.test(config.shardId)||typeof config.accessToken!=='function')
  throw Error('COINOPS_COORDINATOR_PROJECT_INVALID');
 if(typeof config.anonKey!=='string'||config.anonKey.startsWith('sb_secret_')||config.anonKey.length>32_768)
  throw Error('COINOPS_COORDINATOR_PRIVILEGED_KEY_FORBIDDEN');
 if(!config.anonKey.startsWith('sb_publishable_')&&payload(config.anonKey).role!=='anon')
  throw Error('COINOPS_COORDINATOR_PRIVILEGED_KEY_FORBIDDEN');
}

/** The native PostgREST parser keeps filters, CAS, range/count and representations
 * unchanged. SQL grants/RLS remain the authority; this allowlist is defense in
 * depth and contains no generic SQL or arbitrary function forwarding. */
export function createScopedCoordinatorClient(requestTimeoutMs?:number,override?:ScopedCoordinatorClientProvider){
 if(typeof window!=='undefined')throw Error('COINOPS_COORDINATOR_SERVER_ONLY');
 const config=(override??provider)?.();
 if(!config)throw Error('COINOPS_COORDINATOR_CLIENT_UNCONFIGURED');
 validateConfig(config);
 if(requestTimeoutMs!==undefined&&(!Number.isSafeInteger(requestTimeoutMs)||requestTimeoutMs<1||requestTimeoutMs>300_000))
  throw Error('COINOPS_COORDINATOR_TIMEOUT_INVALID');
 const transport:typeof fetch=config.fetcher??(async(input,init)=>
  (await import('../supabase/no-store-fetch.ts')).fetchOperationalData(input,init));
 const release=[process.env.VERCEL_GIT_COMMIT_SHA,process.env.COINOPS_COORDINATOR_RELEASE]
  .find(value=>/^[a-f0-9]{40}$/i.test(value??''))?.toLowerCase()??'unversioned';
 const guardedFetch:typeof fetch=async(input,init)=>{
  try{
  const request=new Request(input,init),url=new URL(request.url),method=request.method.toUpperCase();
  if(url.origin!==ORIGIN||url.username||url.password)throw Error('COINOPS_COORDINATOR_PROJECT_INVALID');
  const headers=new Headers(request.headers);
  for(const header of ['accept-profile','content-profile']){
   if(headers.has(header)&&headers.get(header)!=='coinops')throw Error('COINOPS_COORDINATOR_SCHEMA_DENIED');
  }
  const authorization=headers.get('authorization');
  if(!authorization?.startsWith('Bearer '))throw Error('COINOPS_COORDINATOR_TOKEN_INVALID');
  validateToken(authorization.slice(7),config);
  if(headers.get('apikey')!==config.anonKey)throw Error('COINOPS_COORDINATOR_PRIVILEGED_KEY_FORBIDDEN');
  headers.set('x-coinops-tenant-id',config.tenantId);
  headers.set('x-coinops-workload-sha256',WORKLOAD_CODE_SHA256);
  headers.set('x-client-info','coinops-server/'+release);
  const body:BodyInit|null=request.body;
  const rpc=url.pathname.match(/^\/rest\/v1\/rpc\/([a-z_0-9]+)$/);
  const table=url.pathname.match(/^\/rest\/v1\/([a-z_0-9]+)$/);
  if(rpc){
   const name=COORDINATOR_RPC_MAP[rpc[1]]??rpc[1];
   if(!directRpcs.has(name)||!['GET','POST','HEAD'].includes(method))throw Error('COINOPS_COORDINATOR_RPC_DENIED');
   url.pathname='/rest/v1/rpc/'+name;
  }else if(table){
   const name=table[1];
    const allowed=['GET','HEAD'].includes(method)?reads.has(name):method==='PATCH'?writes.has(name):method==='POST'?inserts.has(name):false;
    if(!allowed)throw Error('COINOPS_COORDINATOR_RESOURCE_DENIED');
    url.pathname='/rest/v1/'+(COORDINATOR_RESOURCE_MAP[name]??name);
  }else throw Error('COINOPS_COORDINATOR_RESOURCE_DENIED');
  const signal=requestTimeoutMs?AbortSignal.any([request.signal,AbortSignal.timeout(requestTimeoutMs)]):request.signal;
  // Construct from Request to preserve stream/body, signal, method and headers.
  // Financial requests/responses are not decoded, cloned, buffered, cached or
  // logged by this transport. Probe release uses its explicit typed RPC.
  return transport(url,{method,headers,
   body:body??undefined,signal,cache:'no-store',redirect:'error',
   ...(body instanceof ReadableStream?{duplex:'half'}:{})} as RequestInit);
  }catch(error){
   if(error instanceof Error&&/^COINOPS_COORDINATOR_[A-Z_]+$/.test(error.message))
    return Response.json({code:error.message,message:error.message,details:null,hint:null},{status:403});
   throw error;
  }
 };
 const client=createClient(config.url,config.anonKey,{db:{schema:'coinops'},
  // Invalid/unavailable tokens never reach SDK Realtime's eager initialization.
  // A null token produces a denied Data API request above, without an SDK GET
  // retry loop caused by treating a deterministic scope error as a network error.
  accessToken:async()=>{try{const token=await config.accessToken();validateToken(token,config);return token;}catch{return null;}},
  global:{fetch:guardedFetch},auth:{persistSession:false,autoRefreshToken:false,detectSessionInUrl:false}});
 return new Proxy(client,{get(target,key){
  if(key==='then')return undefined;
  if(!['from','rpc','schema'].includes(String(key)))throw Error('COINOPS_COORDINATOR_CLIENT_API_DENIED');
  const value=Reflect.get(target,key);return typeof value==='function'?value.bind(target):value;
 }});
}
