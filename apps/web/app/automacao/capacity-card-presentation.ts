type Observation = {
  state: string; observedAt: string | null; heartbeatAt: string | null;
  alerts: Array<{ code: string }>;
};

function freshObservation(shard: Observation, now: number): boolean {
  return [shard.observedAt, shard.heartbeatAt].every((value) => {
    const age = now - Date.parse(value ?? "");
    return age >= -5_000 && age <= 120_000;
  });
}

/** Presentation only: never changes admission, collection or engine execution. */
export function executorNeedsAttention(shard: Observation, now: number): boolean {
  return !["HEALTHY", "OBSERVE"].includes(shard.state)
    || !freshObservation(shard, now) || shard.alerts.length > 0;
}

/** Home selection only. Admission remains the persisted server decision. */
export function selectOverviewExecutors<T extends Observation & { id: string; canAddEngine: boolean }>(
  shards: readonly T[], now: number,
): T[] {
  return shards.filter((shard) => shard.canAddEngine && freshObservation(shard, now))
    .sort((left, right) => left.id.localeCompare(right.id, undefined, { numeric: true }))
    .slice(0, 5);
}
