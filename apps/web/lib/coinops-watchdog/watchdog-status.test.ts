import test from 'node:test';
import assert from 'node:assert/strict';
import { aggregateWatchdogStatus, confirmedDashboardBlocks, type WatchdogCheck } from './watchdog-status.ts';
const now = Date.parse('2026-09-27T00:01:00Z');
const check: WatchdogCheck = { shard_id: 'executor-01', checked_at: new Date(now - 10_000).toISOString(),
  shard_state: 'HEALTHY', healthy_engines: 7, recovering_engines: 0, blocked_engines: 0, stale_engines: 0 };
test('live critical alert overrides a healthy sample before next watchdog tick', () => {
  assert.equal(aggregateWatchdogStatus(['executor-01'], [check], 0, now).status, 'HEALTHY');
  assert.equal(aggregateWatchdogStatus(['executor-01'], [check], 1, now).status, 'ATTENTION');
});
test('missing, old, invalid and future telemetry cannot claim health', () => {
  assert.equal(aggregateWatchdogStatus([], [], 0, now).status, 'STALE');
  assert.equal(aggregateWatchdogStatus(['executor-01', 'executor-02'], [check], 0, now).status, 'STALE');
  for (const checked_at of ['bad', new Date(now - 180_000).toISOString(), new Date(now + 60_000).toISOString()])
    assert.equal(aggregateWatchdogStatus(['executor-01'], [{ ...check, checked_at }], 0, now).status, 'STALE');
});
test('multi-shard freshness displays the oldest required check, not freshest sibling', () => {
  const old = { ...check, shard_id: 'executor-02', checked_at: new Date(now - 120_000).toISOString(),
    healthy_engines: 1, blocked_engines: 1, shard_state: 'BLOCKED' };
  const result = aggregateWatchdogStatus(['executor-01', 'executor-02'], [check, old], 1, now);
  assert.equal(result.status, 'ATTENTION');
  assert.equal(result.checkedAt, old.checked_at);
  assert.equal(result.engines.blocked, 1);
  assert.equal(result.executors.healthy, 1);
});

test('capacity pressure keeps an executor operationally healthy while admission stays separate', () => {
  const capacityLimited = { ...check, shard_id: 'executor-01', shard_state: 'CAPACITY_LIMIT' };
  const capacityWarning = { ...check, shard_id: 'executor-02', shard_state: 'CAPACITY_WARNING' };
  const result = aggregateWatchdogStatus(['executor-01', 'executor-02'],
    [capacityLimited, capacityWarning], 0, now);
  assert.equal(result.status, 'HEALTHY');
  assert.deepEqual(result.executors, { healthy: 2, total: 2 });
});

test('an operational shard failure still makes watchdog attention', () => {
  const offline = { ...check, shard_state: 'OFFLINE' };
  const result = aggregateWatchdogStatus(['executor-01'], [offline], 0, now);
  assert.equal(result.status, 'ATTENTION');
  assert.deepEqual(result.executors, { healthy: 0, total: 1 });
});

test('protected deliberate pauses are counted separately and do not create fleet attention', () => {
  const result = aggregateWatchdogStatus(['executor-01'], [{ ...check, healthy_engines: 6, paused_engines: 1 }], 0, now);
  assert.equal(result.status, 'HEALTHY');
  assert.equal(result.engines.healthy, 6);
  assert.equal(result.engines.paused, 1);
  assert.equal(result.engines.blocked, 0);
  assert.equal(aggregateWatchdogStatus(['executor-01'], [check], 0, now).engines.paused, 0);
  assert.equal(aggregateWatchdogStatus(['executor-01'], [{ ...check, paused_engines: 1 }], 1, now).status, 'ATTENTION');
});

const blocked = { ...check, shard_state: 'BLOCKED', blocked_engines: 1 };
const incident = { incident_id: 'incident-1', shard_id: check.shard_id, engine_id: 'motor-1', account_id: 'account-1',
  market: 'SOLBRL', severity: 'CRITICAL', detected_condition: 'WATCHDOG_ORDER_OUTCOME_UNKNOWN', state_after: 'BLOCKED',
  result: 'OPEN', opened_at: new Date(now - 180_000).toISOString(), last_seen_at: check.checked_at,
  resolved_at: null as string | null, engine: { operator_id: 'operator-1', exchange_account_id: 'account-1',
    executor_shard_id: check.shard_id, status: 'ACTIVE', environment: 'REAL', symbol: 'SOLBRL' } };

test('Home escalates a fresh confirmed block and an unresolved TP protection failure', () => {
  assert.equal(confirmedDashboardBlocks([incident], [blocked], 'operator-1', now)[0]?.validUntil, now + 140_000);
  assert.equal(confirmedDashboardBlocks([{ ...incident, opened_at: new Date(now - 25_000).toISOString(),
    result: 'BLOCKED_SAFE' }], [blocked], 'operator-1', now).length, 1);
  assert.equal(confirmedDashboardBlocks([{ ...incident, state_after: 'DEGRADED',
    detected_condition: 'WATCHDOG_TP_MISSING' }], [blocked], 'operator-1', now).length, 1);
  assert.equal(confirmedDashboardBlocks([{ ...incident, engine_id: null, account_id: null, engine: null,
    state_after: 'OFFLINE', detected_condition: 'EXECUTOR_OFFLINE' }], [{ ...check, shard_state: 'OFFLINE' }], 'operator-1', now).length, 1);
});

test('Recovery, stale or mismatched evidence, other operators and diagnostics stay out of the home alerts', () => {
  const hidden = [
    { ...incident, result: 'RECOVERING' },
    { ...incident, resolved_at: check.checked_at },
    { ...incident, opened_at: check.checked_at },
    { ...incident, last_seen_at: new Date(now - 20_000).toISOString() },
    { ...incident, severity: 'WARNING' },
    { ...incident, state_after: 'DEGRADED' },
    { ...incident, market: 'BTCBRL' },
    { ...incident, engine: { ...incident.engine, status: 'DISABLED' } },
  ];
  assert.deepEqual(confirmedDashboardBlocks(hidden, [blocked], 'operator-1', now), []);
  assert.deepEqual(confirmedDashboardBlocks([incident], [blocked], 'operator-2', now), []);
  assert.deepEqual(confirmedDashboardBlocks([incident], [check], 'operator-1', now), []);
  assert.deepEqual(confirmedDashboardBlocks([incident], [blocked], 'operator-1', now + 140_000), []);
});
