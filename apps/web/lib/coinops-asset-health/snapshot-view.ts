import { DAILY_ASSET_HEALTH_WINDOW_MS } from "./collector-policy";
import { deriveAssetHealth } from "./rules";
import type { AssetHealthSnapshot, DailyHealthEvaluation } from "./types";

export function dailyHealthEvaluation<T>(snapshot: { status: T; evaluatedAt: string }, now: Date): DailyHealthEvaluation<T> | undefined {
  const evaluatedAt = Date.parse(snapshot.evaluatedAt);
  const displayUntil = evaluatedAt + DAILY_ASSET_HEALTH_WINDOW_MS;
  if (!Number.isFinite(evaluatedAt) || evaluatedAt > now.getTime() || displayUntil <= now.getTime()) return undefined;
  return { status: snapshot.status, evaluatedAt: snapshot.evaluatedAt, displayUntil: new Date(displayUntil).toISOString() };
}

/** Page reads can invalidate stale evidence, never manufacture a new structural decision. */
export function snapshotForDisplay(snapshot: AssetHealthSnapshot, now: Date): AssetHealthSnapshot {
  const view = deriveAssetHealth({ asset: snapshot.asset, metrics: snapshot.metrics, now, previous: snapshot });
  const expires = Date.parse(snapshot.validUntil);
  const evaluatedAt = Date.parse(snapshot.evaluatedAt);
  const engineStale = !Number.isFinite(expires) || expires <= now.getTime()
    || !Number.isFinite(evaluatedAt) || evaluatedAt > now.getTime();
  const insufficient = engineStale || view.status === "INSUFFICIENT_DATA";
  const reasons = engineStale ? ["A avaliação persistida expirou. Aguardando o coletor server-side; isso não significa risco estrutural do ativo."]
    : view.status === "INSUFFICIENT_DATA" ? view.reasons : snapshot.reasons;
  return { ...snapshot, metrics: view.metrics, sources: view.sources, categories: view.categories,
    healthyIndicators: view.healthyIndicators, totalIndicators: view.totalIndicators, coverage: view.coverage,
    status: insufficient ? "INSUFFICIENT_DATA" : snapshot.status, summary: reasons[0], reasons,
    validUntil: engineStale ? snapshot.validUntil : new Date(Math.min(expires, Date.parse(view.validUntil))).toISOString() };
}
