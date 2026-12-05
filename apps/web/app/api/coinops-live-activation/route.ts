import { NextRequest, NextResponse } from "next/server";

import { loadLiveEngineExecutorStatus } from "@/lib/execution/live-executor-health";
import { resolveOperatorEngine } from "@/lib/execution/operator-context-server";
import type { EngineSelection } from "@/lib/execution/operator-context";
import { prepareLiveCycle } from "@/lib/execution/robot-v1-live-server";
import { getCoinOpsServiceTenantId, getSupabaseDataSchema } from "@/lib/supabase/env";
import { createServiceRoleClient } from "@/lib/supabase/service-role";
import { createClient } from "@/lib/supabase/server";
import { reserveEngineCapacity } from "@/lib/coinops-capacity/capacity-server";
import { activateCoordinatedCycle, assertCoordinatedActiveRetry } from "@/lib/coinops-coordinator/activation-server";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const responseHeaders = { "cache-control": "no-store" };

/** One-time owner-scoped staging/activation. No arbitrary order parameters are
 * accepted from the browser; Binance writes remain in the cron + ledger path. */
export async function POST(request: NextRequest) {
  if (process.env.VERCEL_ENV !== "production"
    || request.nextUrl.hostname !== "cripto-flax.vercel.app"
    || request.headers.get("origin") !== request.nextUrl.origin
    || request.headers.get("content-type")?.split(";")[0] !== "application/json")
    return NextResponse.json({ error: "LIVE_ACTIVATION_ORIGIN_DENIED" },
      { status: 403, headers: responseHeaders });
  if (getSupabaseDataSchema() !== "coinops" || !getCoinOpsServiceTenantId())
    return NextResponse.json({ error: "LIVE_ACTIVATION_SCOPE_DENIED" },
      { status: 503, headers: responseHeaders });
  const payload = await request.json().catch(() => null) as { asset?: unknown; action?: unknown;
    exchange_account_id?: string; trading_engine_id?: string } | null;
  if (!payload || !["BTC", "SOL"].includes(String(payload.asset))
    || !["PREPARE", "ACTIVATE"].includes(String(payload.action)))
    return NextResponse.json({ error: "LIVE_ACTIVATION_REQUEST_INVALID" },
      { status: 400, headers: responseHeaders });
  const db = createClient();
  const user = (await db.auth.getUser()).data.user;
  if (!user) return NextResponse.json({ error: "AUTH_REQUIRED" }, { status: 401, headers: responseHeaders });
  const tenantId = getCoinOpsServiceTenantId()!;
  const scope = await db.from("strategies").select("product_id")
    .eq("tenant_id", tenantId).eq("user_id", user.id).limit(1).maybeSingle();
  if (scope.error || !scope.data)
    return NextResponse.json({ error: "PRODUCT_SCOPE_REQUIRED" }, { status: 403, headers: responseHeaders });
  if (payload.action === "ACTIVATE" && process.env.COINOPS_LIVE_CRON_ENABLED !== "true")
    return NextResponse.json({ error: "LIVE_CRON_GATE_NOT_READY" },
      { status: 503, headers: responseHeaders });
  try {
    const asset = payload.asset as "BTC" | "SOL";
    const selection: EngineSelection = { environment: "REAL", asset,
      exchange_account_id: payload.exchange_account_id, trading_engine_id: payload.trading_engine_id };
    const engine = await resolveOperatorEngine(db, { product_id: scope.data.product_id,
      tenant_id: tenantId, user_id: user.id }, selection);
    const health = await loadLiveEngineExecutorStatus(engine);
    if (payload.action === "PREPARE" && health.gate !== "LIVE_EXECUTOR_READY"
      || payload.action === "ACTIVATE" && health.gate !== "LIVE_EXECUTOR_ACTIVE")
      return NextResponse.json({ error: "LIVE_EXECUTOR_GATE_NOT_READY", gate: health.gate },
        { status: 503, headers: responseHeaders });
    if (payload.action === "PREPARE") {
      const cycleId = await prepareLiveCycle(user.id, asset, selection);
      return NextResponse.json({ status: "PREPARED", asset, cycle_id: cycleId },
        { headers: responseHeaders });
    }
    const service = createServiceRoleClient();
    const run = await service.from("robot_v1_live_runs").select("id,status,product_id")
      .eq("tenant_id", tenantId).eq("user_id", user.id).eq("trading_engine_id", engine.trading_engine_id)
      .in("status", ["PREPARING", "ACTIVE"]).maybeSingle();
    if (run.error || !run.data || run.data.product_id !== scope.data.product_id)
      throw new Error("COINOPS_LIVE_ACTIVATION_RUN_UNAVAILABLE");
    if (run.data.status === "ACTIVE") {
      await assertCoordinatedActiveRetry(service, run.data.id, engine);
      return NextResponse.json({ status: "ALREADY_ACTIVE", asset, cycle_id: run.data.id }, { headers: responseHeaders });
    }
    await reserveEngineCapacity(service, engine.trading_engine_id, engine.exchange_account_id);
    const activated = await activateCoordinatedCycle(service, run.data.id, engine);
    if (activated.error || !activated.data || activated.data.id !== run.data.id
      || activated.data.status !== "ACTIVE")
      throw new Error("COINOPS_LIVE_ACTIVATION_FAILED");
    return NextResponse.json({ status: "ACTIVE", asset, cycle_id: run.data.id },
      { headers: responseHeaders });
  } catch (error) {
    const code = error instanceof Error && /^COINOPS_[A-Z0-9_]+$/.test(error.message)
      ? error.message : "COINOPS_LIVE_ACTIVATION_FAILED";
    return NextResponse.json({ error: code }, { status: 503, headers: responseHeaders });
  }
}
