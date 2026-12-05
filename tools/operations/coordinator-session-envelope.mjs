// Pure public wire contract; contains no credential loading, process execution,
// network client or filesystem access. Sender and VPS receiver share this map.
export const COORDINATOR_PROJECT='otdfpmsegjxpqrzisfmi';
export const COORDINATOR_ORIGIN=`https://${COORDINATOR_PROJECT}.supabase.co`;
export const UUID_PATTERN=/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
export const SHA256_PATTERN=/^[a-f0-9]{64}$/;
const ips=Object.freeze({'executor-01':'46.101.104.48','executor-02':'164.90.223.159'});
export function coordinatorSessionTarget(kind,shardId){
 if(!['COORDINATOR','EXECUTOR_FENCE'].includes(kind)||!Object.hasOwn(ips,shardId??''))
  throw Error('COINOPS_RECEIVER_TARGET_INVALID');
 const writer=kind==='COORDINATOR';
 return Object.freeze({ip:ips[shardId],owner:writer?'coinops-coordinator':'coinops-executor',
  role:writer?'coinops_coordinator_writer':'coinops_executor_fence',
  path:writer?'/var/lib/coinops-live-coordinator/auth/session.json':'/var/lib/coinops-live-executor/authority-auth/session.json'});
}
export function coordinatorEnvelopeBinding(p){
 const target=coordinatorSessionTarget(p.kind,p.shardId);
 return {protocol:1,project_ref:COORDINATOR_PROJECT,schema:'coinops',environment:'REAL',auth_uid:p.authUid,
  tenant_id:p.tenantId,shard_id:p.shardId,kind:p.kind,request_id:p.requestId,
  target_ip:target.ip,target_owner:target.owner,target_session_path:target.path};
}
export function samePublicJson(a,b){
 const sorted=v=>Array.isArray(v)?v.map(sorted):v&&typeof v==='object'?
  Object.fromEntries(Object.keys(v).sort().map(k=>[k,sorted(v[k])])):v;
 return JSON.stringify(sorted(a))===JSON.stringify(sorted(b));
}
export function validateCoordinatorEnvelopeBinding(value,expected){
 if(!expected||![expected.authUid,expected.tenantId,expected.requestId].every(v=>UUID_PATTERN.test(v??''))
  ||!samePublicJson(value,coordinatorEnvelopeBinding(expected)))throw Error('COINOPS_RECEIVER_BINDING_INVALID');
 return Object.freeze({...value});
}
