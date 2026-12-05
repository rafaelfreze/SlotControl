import "server-only";
import { randomUUID } from "node:crypto";
import { livenessScope } from "./liveness-read-server";
import { PushTransportError, sendToDevice } from "../coinops-notifications/push-server";
import { observeCronContinuity, technicalDeliveryOutcome, type DeliveryOutcome, type LivenessObserver } from "./liveness-policy";

type ClaimedDelivery = { id: string; incident_id: string; job_name: string; condition_code: string;
  endpoint: string; p256dh: string; auth_secret: string };
const LABELS: Record<string, string> = { "live-execution": "Execução LIVE", "live-monitor": "Auditoria LIVE",
  "coinops-watchdog": "Watchdog", "coinops-capacity": "Telemetria de capacidade", "coinops-push": "Notificações" };

/** This observer has its own episodes/outbox. It does not manufacture an
 * engine incident or bypass current financial Watchdog/push eligibility. */
export function observeControlPlaneCron(request: Request, observer: LivenessObserver, execute: () => Promise<Response>) {
  let scope: ReturnType<typeof livenessScope> | null = null;
  let deliveryPending = false;
  return observeCronContinuity(request, execute, {
    authorized: () => Boolean(process.env.CRON_SECRET
      && request.headers.get("authorization") === `Bearer ${process.env.CRON_SECRET}`),
    before: async () => {
      scope = livenessScope();
      const result = await scope.service.rpc("observe_operational_job_liveness", { p_tenant_id: scope.tenant, p_observer: observer });
      if (result.error) throw new Error("COINOPS_JOB_OBSERVATION_FAILED");
      deliveryPending = result.data?.delivery_pending === true;
    },
    after: async () => {
      if (!scope || !deliveryPending) return;
      const token = randomUUID();
      const claim = await scope.service.rpc("claim_operational_job_delivery", {
        p_tenant_id: scope.tenant, p_observer: observer, p_lease_token: token,
      });
      if (claim.error) throw new Error("COINOPS_JOB_DELIVERY_CLAIM_FAILED");
      if (!claim.data) return;
      const delivery = claim.data as ClaimedDelivery;
      if (!LABELS[delivery.job_name] || !/^[a-f0-9-]{36}$/i.test(delivery.id)
        || !/^[a-f0-9-]{36}$/i.test(delivery.incident_id)) throw new Error("COINOPS_JOB_DELIVERY_INVALID");
      let result: DeliveryOutcome = { outcome: "ACCEPTED", providerStatus: null };
      try {
        await sendToDevice(delivery, { title: "CoinOps — SUPERVISÃO INDISPONÍVEL",
          body: `${LABELS[delivery.job_name]}: continuidade ou duração do serviço exige verificação. As proteções financeiras não foram alteradas.`,
          url: "/automacao?tab=alerts", tag: `job:${delivery.incident_id}` }, { ttl: 180 });
      } catch (error) {
        result = technicalDeliveryOutcome(error instanceof PushTransportError && error.outcome === "REJECTED"
          ? error.statusCode ?? null : null);
      }
      // No transport retry. An uncertain ACK stays SENDING and later expires
      // to UNKNOWN, never back to a blindly replayable delivery.
      const saved = await scope.service.rpc("finish_operational_job_delivery", {
        p_tenant_id: scope.tenant, p_delivery_id: delivery.id, p_lease_token: token,
        p_outcome: result.outcome, p_provider_status: result.providerStatus,
      });
      if (saved.error) throw new Error("COINOPS_JOB_DELIVERY_ACK_FAILED");
    },
    failure: () => { console.error(JSON.stringify({ event: "COINOPS_JOB_MONITOR", code: "COINOPS_JOB_MONITOR_UNAVAILABLE", observer })); },
  });
}
