import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import test from 'node:test';
const script = readFileSync(new URL('../../apps/live-executor/deploy/install-log-retention.sh',import.meta.url),'utf8');
test('diagnostic retention is bounded, idempotent and preserves executor PID/state',()=>{
  for (const value of ['--verify','--apply','SystemMaxUse=6G','SystemKeepFree=4G','MaxRetentionSec=35day',
    'EXISTING_POLICY_DIFFERS','DISK_HEADROOM_REQUIRED','EXECUTOR_PID_CHANGED']) assert.ok(script.includes(value));
  assert.doesNotMatch(script,/journalctl\s+--vacuum|systemctl (?:restart|stop) coinops|\/var\/lib\/coinops|live-executor\.env/);
});
