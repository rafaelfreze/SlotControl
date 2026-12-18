"use client";
import { usePathname } from "next/navigation";
import { isInternalTraffic } from "@/vendor/marketing-internal-traffic-1.3.5/internal-traffic.mjs";
import { WebsiteCounter } from "@/vendor/marketing-1.5.1/website-counter.js";
export function PublicWebsiteCounter({
  preview = false,
}: {
  preview?: boolean;
}) {
  const pathname = usePathname();
  return <WebsiteCounter version={2} captureTrafficSourceV3={process.env.NEXT_PUBLIC_MARKETING_TRAFFIC_SOURCES_V3_ENABLED === "1"} captureAiTrafficSourceV1={process.env.NEXT_PUBLIC_MARKETING_AI_TRAFFIC_V1_ENABLED === "1"} preview={preview || isInternalTraffic()} navigationKey={pathname ?? "/"} />;
}
