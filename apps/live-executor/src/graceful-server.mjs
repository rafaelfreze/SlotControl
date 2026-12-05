import { createServer } from "node:http";

/** No timeout races or forced socket closure: a disconnected client does not
 * mean its asynchronous financial handler or durable journal has completed. */
export function createGracefulExecutorServer(handler) {
  const active = new Set();
  let draining = false, shutdown = null;
  const server = createServer((request, response) => {
    if (draining) {
      response.writeHead(503, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", connection: "close" });
      response.end(JSON.stringify({ error: "EXECUTOR_DRAINING" })); request.resume(); return;
    }
    let work;
    try { work = Promise.resolve(handler(request, response)); }
    catch (error) { work = Promise.reject(error); }
    active.add(work);
    void work.catch(() => {
      // The canonical handler owns typed errors and evidence. An unexpected
      // rejection may only end this HTTP response, never repeat its operation.
      if (response.destroyed) return;
      try {
        if (!response.headersSent) response.writeHead(503, { "content-type": "application/json", connection: "close" });
        if (!response.writableEnded) response.end(JSON.stringify({ error: "EXECUTOR_UNAVAILABLE" }));
      } catch { /* The client may have disconnected; its operation is never repeated. */ }
    }).finally(() => { active.delete(work); });
  });
  server.drain = () => {
    if (shutdown) return shutdown;
    draining = true; // Synchronous: pipelined requests cannot enter the handler.
    shutdown = (async () => {
      const closed = new Promise(yes => server.close(error => {
        yes(error && error.code !== "ERR_SERVER_NOT_RUNNING" ? error : null);
      }));
      while (active.size) await Promise.allSettled([...active]);
      const closeError = await closed;
      if (closeError) throw closeError;
      return { status: "DRAINED" };
    })();
    return shutdown;
  };
  server.drainStatus = () => ({ draining, activeHandlers: active.size });
  return server;
}

/** CLI-only registration. Repeated signals remain idempotent while draining;
 * a second SIGTERM must not restore Node's default immediate termination. */
export function installExecutorDrainSignals(server, { processRef = process, onDrained = () => {} } = {}) {
  let stopping = false;
  const stop = () => {
    if (stopping) return;
    stopping = true;
    void server.drain().then(() => {
      processRef.removeListener("SIGTERM", stop); processRef.removeListener("SIGINT", stop);
      onDrained();
    }).catch(() => {
      processRef.exitCode = 1; // No forced exit while an operation may be alive.
    });
  };
  processRef.on("SIGTERM", stop); processRef.on("SIGINT", stop);
  return () => { processRef.removeListener("SIGTERM", stop); processRef.removeListener("SIGINT", stop); };
}
