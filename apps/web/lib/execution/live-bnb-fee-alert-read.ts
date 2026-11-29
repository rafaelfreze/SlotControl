import type { createServiceRoleClient } from "../supabase/service-role";

type Client = ReturnType<typeof createServiceRoleClient>;
type Scope = { id: string; trading_engine_id: string; exchange_account_id: string };
type Alert = { alert_key: string; code: string; resolved_at: string | null };

/** One fresh observation of the two diagnostic keys for this entry check.
 * No balances, permissions or order proofs are cached or shared across runs.
 * UNIQUE(trading_engine_id, alert_key) bounds the result to two rows. */
export async function readLiveBnbFeeAlerts(client: Client, run: Scope) {
  const readKey = `LIVE_RUN:${run.id}:BNB_FEE_READ`;
  const alertKey = `LIVE_RUN:${run.id}:BNB_FEE_BALANCE`;
  const result = await client.from("robot_v1_live_alerts").select("alert_key,code,resolved_at")
    .eq("trading_engine_id", run.trading_engine_id).eq("exchange_account_id", run.exchange_account_id)
    .in("alert_key", [readKey, alertKey]).limit(3);
  if (result.error || !Array.isArray(result.data))
    throw new Error("COINOPS_LIVE_BNB_FEE_BALANCE_ALERT_UNAVAILABLE");
  const byKey = new Map<string, Alert>();
  for (const row of result.data as Alert[]) {
    if (![readKey, alertKey].includes(row.alert_key) || byKey.has(row.alert_key))
      throw new Error("COINOPS_LIVE_BNB_FEE_BALANCE_ALERT_UNAVAILABLE");
    byKey.set(row.alert_key, row);
  }
  const checkpoint = byKey.get(readKey);
  return { readKey, alertKey,
    readCheckpoint: checkpoint?.resolved_at === null ? checkpoint : null,
    prior: byKey.get(alertKey) ?? null };
}
