type SourceRun = { run_id: string; trading_engine_id: string; shard_id: string };
type Candidate = { run: { id: string; trading_engine_id: string }; shardId: string };
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;

/** Treat discovery failures as operations visibility failures, never as
 * authority. An empty, valid reply is the normal all-Node case. */
export async function loadCoordinatorRollbackRuns({ primary, authority, read }: {
  primary: boolean; authority: boolean;
  read: () => PromiseLike<{ data: unknown; error: unknown }>;
}): Promise<{ runs: SourceRun[]; error: boolean }> {
  if (!primary) return { runs: [], error: false };
  if (!authority) return { runs: [], error: true };
  try {
    const { data, error } = await read();
    if (error || !Array.isArray(data)) return { runs: [], error: true };
    const engines = new Set<string>();
    const runs: SourceRun[] = [];
    for (const row of data) {
      if (!row || !uuid.test(row.run_id) || !uuid.test(row.trading_engine_id)
        || !/^executor-\d{2}$/.test(row.shard_id) || engines.has(row.trading_engine_id))
        return { runs: [], error: true };
      engines.add(row.trading_engine_id);
      runs.push({ run_id: row.run_id, trading_engine_id: row.trading_engine_id, shard_id: row.shard_id });
    }
    return { runs, error: false };
  } catch {
    return { runs: [], error: true };
  }
}

/** Require agreement with Watchdog's current run/engine/shard identity. The
 * canonical worker independently acquires Vercel-only write authority. */
export function planCoordinatorRollback<T extends Candidate>(runs: SourceRun[], current: T[], stale: T[],
  availableShards: ReadonlySet<string>, minute = 0) {
  const currentByRun = new Map(current.map(item => [item.run.id, item]));
  const byShard = new Map<string, T[]>();
  for (const row of runs) {
    const item = currentByRun.get(row.run_id);
    if (!item || item.run.trading_engine_id !== row.trading_engine_id || item.shardId !== row.shard_id
      || !availableShards.has(row.shard_id)) continue;
    const group = byShard.get(row.shard_id) ?? [];
    group.push(item);
    byShard.set(row.shard_id, group);
  }
  const rollback = [...byShard.values()].flatMap(group => {
    const offset = fairPoolOffset(group.length, minute);
    return [...group.slice(offset), ...group.slice(0, offset)];
  });
  const assigned = new Set(rollback.map(item => item.run.trading_engine_id));
  return { rollback, stale: stale.filter(item => !assigned.has(item.run.trading_engine_id)) };
}
import { fairPoolOffset } from "../execution/bounded-engine-map.ts";

