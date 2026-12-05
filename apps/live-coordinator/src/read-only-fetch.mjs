/** SHADOW can observe only. Even GET-equivalent executor POSTs are excluded:
 * shadow must use the dedicated canonical reader and never a trading secret. */
export function readOnlyFetch(fetcher) {
  if (typeof fetcher !== "function") throw Error("COORDINATOR_FETCH_INVALID");
  return async function fetchReadOnly(input, init) {
    const method = String(init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase();
    if (!["GET", "HEAD"].includes(method)) throw Error("COORDINATOR_SHADOW_WRITE_FORBIDDEN");
    return fetcher(input, { ...init, cache: "no-store" });
  };
}
