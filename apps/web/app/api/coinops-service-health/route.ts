import { readControlPlaneHealth } from "@/lib/coinops-observability/liveness-read-server";
import { serviceHealthResponse } from "@/lib/coinops-observability/liveness-policy";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const preferredRegion = "gru1";
export const maxDuration = 5;

/** Public uptime status only. No tenant, engine, order, balance or error payload. */
export async function GET() {
  return serviceHealthResponse(readControlPlaneHealth);
}
