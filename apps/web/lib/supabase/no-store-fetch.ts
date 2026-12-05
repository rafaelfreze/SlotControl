import { failedDataIoRequest, observeDataIoResponse, startDataIoRequest } from "./data-io-telemetry.ts";
import { coordinatorDatabaseHeaders } from "../coinops-coordinator/context.ts";

/** Operational rows must never enter Next's persistent fetch cache. */
export async function fetchOperationalData(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const url = new URL(input instanceof Request ? input.url : String(input));
  const leaseControl = url.pathname === "/rest/v1/rpc/live_coordinator_authority";
  const authority = url.origin === "https://otdfpmsegjxpqrzisfmi.supabase.co" && url.pathname.startsWith("/rest/v1/")
    && !leaseControl ? coordinatorDatabaseHeaders() : {};
  if (Object.keys(authority).length) {
    const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
    for (const [name, value] of Object.entries(authority)) headers.set(name, value);
    init = { ...init, headers, redirect: "error" };
  }
  const observation = startDataIoRequest(input, init);
  let response: Response;
  try { response = await fetch(input, { ...init, cache: "no-store" }); }
  catch (error) { failedDataIoRequest(observation); throw error; }
  return observeDataIoResponse(response, observation);
}
