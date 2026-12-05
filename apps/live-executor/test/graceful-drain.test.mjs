import assert from "node:assert/strict";
import test from "node:test";
import { EventEmitter } from "node:events";
import { spawn } from "node:child_process";
import { createConnection } from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import { createGracefulExecutorServer, installExecutorDrainSignals } from "../src/graceful-server.mjs";

const deferred = () => { let resolve; const promise = new Promise(r => { resolve = r; }); return { promise, resolve }; };
const listen = server => new Promise(r => server.listen(0, "127.0.0.1", r));

test("drain preserves a pending POST response and refuses new admissions without closing active sockets", async t => {
  const entered = deferred(), finish = deferred(); let calls = 0;
  const server = createGracefulExecutorServer(async (_req, res) => { calls++; entered.resolve(); await finish.promise; res.end("SETTLED"); });
  await listen(server); t.after(async () => { finish.resolve(); await server.drain(); });
  const address = `http://127.0.0.1:${server.address().port}/order`, first = fetch(address, { method: "POST" });
  await entered.promise; const draining = server.drain(); assert.equal(server.drain(), draining);
  await assert.rejects(fetch(address, { method: "POST" }));
  assert.equal(calls, 1); assert.equal(server.drainStatus().activeHandlers, 1);
  finish.resolve(); assert.equal(await (await first).text(), "SETTLED"); await draining;
  assert.deepEqual(server.drainStatus(), { draining: true, activeHandlers: 0 });
});

test("client disconnect and response end do not release drain before financial persistence callback completes", async t => {
  const entered = deferred(), respond = deferred(), responseEnded = deferred(), persist = deferred();
  const server = createGracefulExecutorServer(async (_req, res) => {
    entered.resolve(); await respond.promise; res.end("ACK"); responseEnded.resolve(); await persist.promise;
  });
  await listen(server); t.after(async () => { respond.resolve(); persist.resolve(); await server.drain(); });
  const controller = new AbortController(), request = fetch(`http://127.0.0.1:${server.address().port}/order`, { method: "POST", signal: controller.signal });
  await entered.promise; controller.abort(); await request.catch(() => {});
  let drained = false; const stopped = server.drain().then(() => { drained = true; });
  respond.resolve(); await responseEnded.promise; await delay(10);
  assert.equal(drained, false); assert.equal(server.drainStatus().activeHandlers, 1);
  persist.resolve(); await stopped; assert.equal(drained, true);
});

test("pipelined request on an existing socket cannot enter a financial handler after drain begins", async t => {
  const entered = deferred(), finish = deferred(); let calls = 0;
  const server = createGracefulExecutorServer(async (_req, res) => { calls++; entered.resolve(); await finish.promise; res.end("FIRST"); });
  await listen(server); const socket = createConnection({ host: "127.0.0.1", port: server.address().port });
  const received = []; socket.on("data", chunk => received.push(chunk));
  const closed = new Promise((yes, no) => { socket.once("end", yes); socket.once("error", no); });
  t.after(async () => { finish.resolve(); socket.destroy(); await server.drain(); });
  socket.write("POST /one HTTP/1.1\r\nHost: localhost\r\nContent-Length: 0\r\nConnection: keep-alive\r\n\r\n");
  await entered.promise; const stopped = server.drain();
  socket.write("POST /two HTTP/1.1\r\nHost: localhost\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
  await delay(10); assert.equal(calls, 1); finish.resolve(); await stopped; await closed;
  assert.match(Buffer.concat(received).toString(), /EXECUTOR_DRAINING/); assert.equal(calls, 1);
});

test("repeated SIGTERM/SIGINT stay idempotent until drain has completed", async () => {
  const processRef = new EventEmitter(), finish = deferred(); let drains = 0, completed = 0;
  installExecutorDrainSignals({ drain: () => { drains++; return finish.promise; } }, { processRef, onDrained: () => { completed++; } });
  processRef.emit("SIGTERM"); processRef.emit("SIGTERM"); processRef.emit("SIGINT");
  assert.equal(drains, 1); assert.equal(completed, 0); assert.equal(processRef.listenerCount("SIGTERM"), 1);
  finish.resolve(); await delay(0); assert.equal(completed, 1); assert.equal(processRef.listenerCount("SIGTERM"), 0);
});

test("Linux CLI SIGTERM drains an acknowledged in-flight POST and persistence before natural process exit", { skip: process.platform !== "linux" }, async t => {
  const moduleUrl = new URL("../src/graceful-server.mjs", import.meta.url).href;
  const script = `import {createGracefulExecutorServer,installExecutorDrainSignals} from ${JSON.stringify(moduleUrl)};
    let settle;const finish=new Promise(r=>{settle=r});process.stdin.on('data',()=>settle());
    const server=createGracefulExecutorServer(async(req,res)=>{
      console.log(JSON.stringify({event:'INFLIGHT'}));await finish;
      await new Promise(r=>setTimeout(r,20));console.log(JSON.stringify({event:'PERSISTED'}));res.end('SETTLED');
    });installExecutorDrainSignals(server,{onDrained:()=>{console.log(JSON.stringify({event:'DRAINED'}));process.stdin.destroy();}});
    process.on('SIGTERM',()=>console.log(JSON.stringify({event:'DRAINING'})));
    server.listen(0,'127.0.0.1',()=>console.log(JSON.stringify({event:'READY',port:server.address().port})));`;
  const child = spawn(process.execPath, ["--input-type=module", "-e", script], { stdio: ["pipe", "pipe", "pipe"], env: { PATH: process.env.PATH } });
  const messages = [], waiters = new Map(); let buffer = "", errors = "";
  child.stderr.on("data", chunk => { errors += chunk; });
  child.stdout.on("data", chunk => { buffer += chunk; for (;;) { const at = buffer.indexOf("\n"); if (at < 0) break;
    const value = JSON.parse(buffer.slice(0, at)); buffer = buffer.slice(at + 1); messages.push(value); waiters.get(value.event)?.(value); } });
  const waitFor = event => messages.find(row => row.event === event) ?? new Promise(r => { waiters.set(event, r); });
  const exit = new Promise((yes, no) => { child.once("error", no); child.once("close", (code, signal) => yes({ code, signal })); });
  t.after(async () => { if (child.exitCode === null) { process.kill(child.pid, "SIGTERM"); child.stdin.end("SETTLE\n"); } await exit; });
  const { port } = await waitFor("READY"), response = fetch(`http://127.0.0.1:${port}/order`, { method: "POST" });
  await waitFor("INFLIGHT"); process.kill(child.pid, "SIGTERM"); await waitFor("DRAINING");
  process.kill(child.pid, "SIGTERM"); await delay(10); assert.equal(child.exitCode, null);
  await assert.rejects(fetch(`http://127.0.0.1:${port}/another`, { method: "POST" }));
  child.stdin.end("SETTLE\n"); assert.equal(await (await response).text(), "SETTLED");
  assert.deepEqual(await exit, { code: 0, signal: null }, errors);
  assert.ok(messages.findIndex(row => row.event === "PERSISTED") < messages.findIndex(row => row.event === "DRAINED"));
  assert.equal(messages.filter(row => row.event === "INFLIGHT").length, 1);
});
