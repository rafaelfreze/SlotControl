import { NextRequest, NextResponse } from "next/server";
import { auditOperationalCron } from "@/lib/coinops-observability/job-audit-server";
import { observeControlPlaneCron } from "@/lib/coinops-observability/liveness-server";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const preferredRegion = "gru1";
export const maxDuration = 60;

async function runCron(request: NextRequest) {
  if (!process.env.CRON_SECRET || request.headers.get("authorization") !== `Bearer ${process.env.CRON_SECRET}`)
    return NextResponse.json({ error: "UNAUTHORIZED" }, { status: 401 });
  try {
    const [operations, capacity] = await Promise.allSettled([
      import("@/lib/coinops-notifications/push-server").then(module => module.dispatchOperationalPush()),
      import("@/lib/coinops-capacity/capacity-push").then(module => module.dispatchCapacityPush()),
    ]);
    if (operations.status === "rejected" || capacity.status === "rejected")
      throw new Error("COINOPS_PUSH_DISPATCH_FAILED");
    return NextResponse.json({ operations: operations.value, capacity: capacity.value },
      { headers: { "cache-control": "no-store" } });
  } catch (error) {
    const code = error instanceof Error && /^COINOPS_PUSH_[A-Z0-9_]+$/.test(error.message)
      ? error.message : "COINOPS_PUSH_DISPATCH_FAILED";
    console.error(JSON.stringify({ event: "COINOPS_PUSH_CRON", code }));
    return NextResponse.json({ error: code }, { status: 503, headers: { "cache-control": "no-store" } });
  }
}

export async function GET(request: NextRequest) {
  return auditOperationalCron(request, "coinops-push", () =>
    observeControlPlaneCron(request, "coinops-push", () => runCron(request)));
}
