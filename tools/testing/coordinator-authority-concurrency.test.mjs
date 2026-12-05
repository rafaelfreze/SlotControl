import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';

const fixture = readFileSync(new URL('./coordinator-authority-fixture.sql', import.meta.url), 'utf8');
const migration = readFileSync(new URL('../../supabase/migrations/20261205191004_coinops_live_coordinator_authority.sql', import.meta.url), 'utf8');
const { COINOPS_COORDINATOR_TEST_PSQL: executable, COINOPS_COORDINATOR_TEST_PGPORT: port,
  COINOPS_COORDINATOR_TEST_PGDATABASE: database, COINOPS_COORDINATOR_TEST_PGUSER: username } = process.env;
const configured = [executable, port, database, username].some(Boolean);
const pgArgs = ['--no-psqlrc', '--no-password', '--quiet', '--tuples-only', '--no-align', '--set', 'ON_ERROR_STOP=1'];
const childEnv = name => {
  const env = { ...process.env, PGHOST: '127.0.0.1', PGPORT: port, PGDATABASE: database, PGUSER: username,
    PGCLIENTENCODING: 'UTF8', PGAPPNAME: name, PGSSLMODE: 'disable' };
  // Existing workstation SQL settings must not override the disposable
  // server or pass credentials to it.
  for (const key of ['PGHOSTADDR','PGSERVICE','PGSERVICEFILE','PGPASSWORD','PGPASSFILE','PGOPTIONS']) delete env[key];
  return env;
};
const uuid = n => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const scope = { tenant_id: uuid(1), run_id: uuid(11), trading_engine_id: uuid(12), shard_id: 'executor-01' };
const quoted = value => `'${String(value).replaceAll("'", "''")}'`;
const json = value => `${quoted(JSON.stringify(value))}::jsonb`;
const enrollment = { reconciled_after:new Date(Date.now()-60_000).toISOString(),quantity_step:0.001 };
const control = (kind, source, generation='null') =>
  `select coinops.control_live_coordinator_assignment(${quoted(kind)},${json(kind==='ENROLL'?{...scope,...enrollment}:scope)},${quoted(source)},${generation});`;
const action = (kind, { handle, ...bound }) => `select coinops.live_coordinator_authority(${quoted(kind)},${json(bound)},
  p_handle => ${handle ? quoted(handle) : 'null'});`;
const external = input => execFileSync(executable, pgArgs, { input, encoding: 'utf8', timeout: 8000,
  env: childEnv('coinops-authority-concurrency-monitor'), windowsHide: true }).trim();
const asMachine = (role, userId, sessionId) => `set role ${role};
  select set_config('request.jwt.claims',${quoted(JSON.stringify({
    role, sub:uuid(userId), session_id:uuid(sessionId), exp:Math.floor(Date.now()/1000)+3600,
    app_metadata:{coinops_machine:{tenant_id:scope.tenant_id,shard_id:scope.shard_id}},
  }))},false);`;
const ack = handle => JSON.parse(external(`${asMachine('coinops_executor_fence',44,45)}
  ${action('NATIVE_ACK',handle)}`).split('\n').at(-1));
const moveClockPastLease = () => external(`begin;
  update coinops.live_coordinator_authorities set expires_at='2000-01-01Z' where trading_engine_id=${quoted(scope.trading_engine_id)};
  select set_config('coinops.coordinator_lease_write',${quoted(scope.run_id)},true);
  update coinops.robot_v1_live_runs set lease_until='2000-01-01Z' where id=${quoted(scope.run_id)};
  commit;`);

function session(name) {
  const child = spawn(executable, pgArgs, { env: childEnv(name), windowsHide: true });
  const output = [];
  let stderr = '', waiter;
  child.stderr.on('data', data => { stderr += data; });
  const stdout = createInterface({ input: child.stdout });
  stdout.on('line', line => {
    if (waiter?.marker===line) {
      const { resolve }=waiter;
      waiter=undefined;
      resolve(output.splice(0).join('\n').trim());
    } else output.push(line);
  });
  child.on('close', code => {
    waiter?.reject(new Error(`Disposable PostgreSQL session closed ${code}: ${stderr}`));
    waiter=undefined;
  });
  let sequence=0;
  return {
    query(sql) {
      assert.equal(waiter,undefined,'a psql session must serialize its requests');
      return new Promise((resolve,reject) => {
        const marker=`coinops-done-${++sequence}`;
        waiter={marker,resolve,reject};
        child.stdin.write(`${sql}\n\\echo ${marker}\n`);
      });
    },
    async close() {
      if (child.exitCode!==null || child.signalCode!==null) return;
      await new Promise(resolve => {
        child.once('close',resolve);
        child.stdin.end();
        const timeout=setTimeout(() => child.kill(),2000);
        timeout.unref();
        child.once('close',() => clearTimeout(timeout));
      });
    },
  };
}

async function waitForLock(name) {
  for (let i=0;i<30;i++) {
    if (external(`select count(*) from pg_catalog.pg_stat_activity where application_name=${quoted(name)} and wait_event_type='Lock';`)==='1') return;
    await delay(45);
  }
  assert.fail(`Expected PostgreSQL to observe an actual blocked lock in ${name}`);
}

test('independent PostgreSQL sessions serialize claims, drain and takeover, fencing stale SQL and ACKs',
  { skip: !configured && 'Requires a fresh disposable native PostgreSQL database on loopback', timeout: 30_000 }, async () => {
    assert.ok(executable && /^coinops_coordinator_fixture_[a-z0-9_]+$/.test(database ?? '')
      && /^[a-z_][a-z_0-9]+$/.test(username ?? '') && /^[0-9]{4,5}$/.test(port ?? '')
      && Number(port)>1024 && Number(port)<65536,'The fixture never targets a linked database or a shared predefined database');
    assert.equal(external("select count(*) from pg_catalog.pg_namespace where nspname in ('coinops','private','auth');"),'0');
    external(`${fixture}\n${migration}`);
    const a = session('coinops-authority-concurrency-a');
    const b = session('coinops-authority-concurrency-b');
    const c = session('coinops-authority-concurrency-c');
    try {
      external(`set role service_role; ${control('ENROLL','VERCEL')}`);
      const handle = { ...scope,owner_id:uuid(50),source:'VERCEL' };
      const first = JSON.parse(await a.query(`begin; set role service_role; ${action('ACQUIRE',handle)}`));
      assert.equal(first.state,'PREPARING');
      const contender = b.query(`set role service_role; ${action('ACQUIRE',{...handle,owner_id:uuid(51)})}`);
      void contender.catch(() => {});
      await waitForLock('coinops-authority-concurrency-b');
      await a.query('commit;');
      assert.equal(await contender,'','The losing writer sees SQL NULL after the winning lease commits');

      const active = ack(first);
      assert.equal(active.state,'ACTIVE');
      const reqHeaders=JSON.stringify({ 'x-coinops-coordinator-authority':JSON.stringify(active),
        'x-coinops-coordinator-handle':first.handle });
      await a.query(`begin; select set_config('request.headers',${quoted(reqHeaders)},true);
        update coinops.robot_v1_live_orders set status='SETTLED' where id=${quoted(uuid(13))};`);
      const drain = b.query(control('DRAIN','NODE_COORDINATOR',active.generation));
      void drain.catch(() => {});
      await waitForLock('coinops-authority-concurrency-b');
      assert.equal(external(`set role service_role;
        update coinops.robot_v1_live_orders set status='OTHER' where id=${quoted(uuid(23))} returning status;`),'OTHER');
      await a.query('commit;');
      assert.equal(JSON.parse(await drain).state,'DRAINING');
      assert.equal(external(`select status from coinops.robot_v1_live_orders where id=${quoted(uuid(13))};`),'SETTLED');

      // Keep the old request alive across expiration and the new owner.
      await a.query(`begin; select set_config('request.headers',${quoted(reqHeaders)},true);
        select id from coinops.robot_v1_live_orders where id=${quoted(uuid(13))};`);
      moveClockPastLease();
      assert.equal(JSON.parse(await b.query(control('FINISH_DRAIN','NODE_COORDINATOR',active.generation))).source,
        'NODE_COORDINATOR');
      const next = { ...scope, owner_id:uuid(52), source:'NODE_COORDINATOR' };
      const newer = JSON.parse((await b.query(`${asMachine('coinops_coordinator_writer',40,41)}
        ${action('ACQUIRE',next)}`)).split('\n').at(-1));
      assert.equal(newer.generation,2);
      assert.equal(ack(newer).state,'ACTIVE');
      await assert.rejects(a.query(`update coinops.robot_v1_live_orders set status='OLD_GENERATION' where id=${quoted(uuid(13))};`),
        /COINOPS_COORDINATOR_WRITE_AUTHORITY_LOST/);

      moveClockPastLease();
      const replacement = JSON.parse(await b.query(`begin; ${action('ACQUIRE',{...next,owner_id:uuid(53)})}`));
      assert.equal(replacement.generation,3);
      const lateAck = c.query(`${asMachine('coinops_executor_fence',44,45)} ${action('NATIVE_ACK',newer)}`);
      void lateAck.catch(() => {});
      await waitForLock('coinops-authority-concurrency-c');
      await b.query('commit;');
      await assert.rejects(lateAck,/COINOPS_COORDINATOR_WRITE_AUTHORITY_LOST/);
      assert.equal(ack(replacement).generation,3);
      assert.equal(external(`select status from coinops.robot_v1_live_orders where id=${quoted(uuid(13))};`),'SETTLED');
    } finally {
      await Promise.all([a.close(),b.close(),c.close()]);
    }
  });
