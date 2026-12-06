import assert from "node:assert/strict";
import test from "node:test";
import { readFile, mkdtemp, writeFile, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { connect } from "node:net";
import { spawn, spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";

const load = async path => (await readFile(new URL(path, import.meta.url), "utf8")).replaceAll("\r\n", "\n");
const legacy = await load("../deploy/nginx-ip.conf");
const shard = await load("../deploy/shard-nginx.conf.template");
function location(config, selector) {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const matches = [...config.matchAll(new RegExp(`location\\s+${escaped}\\s*\\{\\r?\\n([\\s\\S]*?)\\n\\s*\\}`, "g"))];
  // The port-80 redirect is a one-line block, excluded by this pattern.
  assert.equal(matches.length, 1, `one exact block: ${selector}`);
  return matches[0][1];
}
const milliseconds = block => Number(block.match(/proxy_read_timeout (\d+)s;/)?.[1]) * 1000;

test("both shards give only the exact observation batch a 35s proxy deadline", () => {
  for (const config of [legacy, shard]) {
    const batch = location(config, "= /v1/query-orders");
    assert.equal(milliseconds(batch), 35_000);
    assert.match(batch, /proxy_pass http:\/\/127\.0\.0\.1:8080;/);
    assert.match(batch, /proxy_connect_timeout 3s;/);
    assert.equal(milliseconds(location(config, "/")), 15_000);
    assert.equal(milliseconds(location(config, "= /v1/admin/credentials")), 35_000);
    assert.doesNotMatch(config, /location\s+(?:=\s*)?\/v1\/(?:create-order|cancel-order)/);
  }
  assert.equal(shard.replaceAll("__EGRESS_IPV4__", "46.101.104.48"), legacy);
});

test("batch plus final GET fits the proxy and existing authenticated caller budget", async () => {
  const native = await load("../src/binance-live.mjs");
  const caller = await load("../../web/lib/execution/live-executor-transport.ts");
  const batchBudget = Number(native.match(/this\.now\(\) - started >= ([\d_]+)/)?.[1].replaceAll("_", ""));
  const getBudget = Number(native.match(/AbortSignal\.timeout\((\d+)\)/)?.[1]);
  const callerBudget = Number(caller.match(/path === "\/v1\/state" \? [\d_]+ : ([\d_]+)/)?.[1].replaceAll("_", ""));
  assert.ok(batchBudget > 0 && getBudget > 0);
  assert.ok(batchBudget + getBudget <= milliseconds(location(legacy, "= /v1/query-orders")) - 5000);
  assert.equal(milliseconds(location(legacy, "= /v1/query-orders")), callerBudget);
});

const nginx = process.env.COINOPS_NGINX_TEST_BINARY || "nginx";
const available = process.platform !== "win32" && spawnSync(nginx, ["-v"]).status === 0;
const listen = server => new Promise(resolve => server.listen(0, "127.0.0.1", () => resolve(server.address().port)));
async function freePort() { const server = createServer(); const port = await listen(server); await new Promise(r => server.close(r)); return port; }
async function waitForPort(port, child) {
  for (let attempt = 0; attempt < 100; attempt++) {
    assert.equal(child.exitCode, null, "isolated nginx must remain running");
    if (await new Promise(resolve => { const socket = connect(port, "127.0.0.1"); socket.once("connect", () => { socket.destroy(); resolve(true); }); socket.once("error", () => resolve(false)); })) return;
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  assert.fail("isolated nginx did not listen");
}

test("real isolated nginx: 24.053s read fails on old 15s route and succeeds on exact batch route", { skip: !available, timeout: 45_000 }, async () => {
  const directory = await mkdtemp(join(tmpdir(), "coinops-nginx-read-"));
  const upstream = createServer((request, response) => {
    assert.equal(request.headers["x-fixture-signature"], "offline-only");
    const timer = setTimeout(() => { response.writeHead(200, { "content-type": "application/json" }); response.end('{"observations":[],"fixture":true}'); }, 24_053);
    response.once("close", () => clearTimeout(timer));
  });
  let child;
  try {
    const upstreamPort = await listen(upstream), baselinePort = await freePort(), fixedPort = await freePort();
    const block = selector => location(legacy, selector).replace("http://127.0.0.1:8080", `http://127.0.0.1:${upstreamPort}`);
    const config = `pid ${directory}/nginx.pid; error_log ${directory}/error.log; events {} http { access_log off; client_body_temp_path ${directory}/body; proxy_temp_path ${directory}/proxy; server { listen 127.0.0.1:${baselinePort}; location / {${block("/")}\n} } server { listen 127.0.0.1:${fixedPort}; location = /v1/query-orders {${block("= /v1/query-orders")}\n} location / {${block("/")}\n} } }`;
    const path = join(directory, "nginx.conf"); await writeFile(path, config);
    const syntax = spawnSync(nginx, ["-p", directory, "-c", path, "-t"], { encoding: "utf8" });
    assert.equal(syntax.status, 0, syntax.stderr);
    child = spawn(nginx, ["-p", directory, "-c", path, "-g", "daemon off;"], { stdio: "ignore" });
    await waitForPort(fixedPort, child);
    const observe = async port => { const started = Date.now(); const response = await fetch(`http://127.0.0.1:${port}/v1/query-orders`, { method: "POST", headers: { "x-fixture-signature": "offline-only" }, signal: AbortSignal.timeout(35_000) }); const body = await response.text(); return { status: response.status, body, elapsed: Date.now() - started }; };
    const [old, fixed] = await Promise.all([observe(baselinePort), observe(fixedPort)]);
    assert.equal(old.status, 504);
    assert.equal(fixed.status, 200); assert.equal(JSON.parse(fixed.body).fixture, true);
    assert.ok(old.elapsed >= 14_500 && old.elapsed < fixed.elapsed);
    assert.ok(fixed.elapsed >= 24_000 && fixed.elapsed < 35_000);
    console.log(JSON.stringify({ fixture_only: true, baseline_status: old.status, baseline_ms: old.elapsed, fixed_status: fixed.status, fixed_ms: fixed.elapsed }));
  } finally {
    if (child && child.exitCode === null) { const exited = new Promise(resolve => child.once("exit", resolve)); child.kill("SIGQUIT"); await exited; }
    upstream.closeAllConnections(); await new Promise(resolve => upstream.close(resolve));
    await rm(directory, { recursive: true, force: true });
  }
});
