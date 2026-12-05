import { failedDataIoRequest, observeDataIoResponse, startDataIoRequest } from "./data-io-telemetry.ts";

/** Operational rows must never enter Next's persistent fetch cache. */
export async function fetchOperationalData(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const observation = startDataIoRequest(input, init);
  let response: Response;
  try { response = await fetch(input, { ...init, cache: "no-store" }); }
  catch (error) { failedDataIoRequest(observation); throw error; }
  return observeDataIoResponse(response, observation);
}
