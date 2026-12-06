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
const routes = [
  ["/v1/query-orders", 35], ["/v1/query-order", 35], ["/v1/trades", 35],
  ["/v1/observe-order", 35], ["/v1/health", 35], ["/v1/reconciliation", 35],
  ["/v1/state", 30], ["/v1/admin/snapshot", 30], ["/v1/admin/order-budget", 25],
];

test("both shards extend only the exact reviewed observation routes", () => {
  for (const config of [legacy, shard]) {
    for (const [path, seconds] of routes) {
      const block = location(config, "= " + path);
      assert.equal(milliseconds(block), seconds * 1000, path);
      assert.match(block, /proxy_pass http:\/\/127\.0\.0\.1:8080;/);
      assert.match(block, /proxy_connect_timeout 3s;/);
    }
    assert.deepEqual([...config.matchAll(/location = ([^\s{]+) \{/g)].map(m => m[1]).sort(),
      [...routes.map(([path]) => path), "/v1/admin/credentials"].sort());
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

test("proxy margins preserve the existing 25s/20s clients and short health/capacity callers", async () => {
  const number = text => Number(text.replaceAll("_", ""));
  const caller = await load("../../web/lib/execution/live-executor-transport.ts");
  const state = number(caller.match(/path === "\/v1\/state" \? ([\d_]+)/)[1]);
  const admin = number((await load("../../web/lib/execution/operator-executor-admin.ts")).match(/AbortSignal\.timeout\(([\d_]+)\)/)[1]);
  const budget = number((await load("../../web/lib/execution/account-order-budget-server.ts")).match(/AbortSignal\.timeout\(Math\.min\(([\d_]+)/)[1]);
  assert.equal(milliseconds(location(legacy, "= /v1/state")), state + 5000);
  assert.equal(milliseconds(location(legacy, "= /v1/admin/snapshot")), admin + 5000);
  assert.equal(milliseconds(location(legacy, "= /v1/admin/order-budget")), budget + 5000);
  for (const path of ["../../web/lib/execution/live-executor-health.ts", "../../web/lib/coinops-capacity/capacity-server.ts"]) {
    const deadline = number((await load(path)).match(/AbortSignal\.timeout\(([\d_]+)\)/)[1]);
    assert.ok(deadline < milliseconds(location(legacy, "/")));
  }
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

test("real isolated nginx: slow reads complete, exact routing and client aborts remain enforced", { skip: !available, timeout: 45_000 }, async () => {
  const directory = await mkdtemp(join(tmpdir(), "coinops-nginx-read-"));
  const upstream = createServer((request, response) => {
    assert.equal(request.headers["x-fixture-signature"], "offline-only");
    const url = new URL(request.url, "http://fixture.invalid");
    const timer = setTimeout(() => { response.writeHead(200, { "content-type": "application/json" }); response.end(JSON.stringify({ fixture: true, path: url.pathname })); }, Number(url.searchParams.get("delay")));
    response.once("close", () => clearTimeout(timer));
  });
  let child;
  try {
    const upstreamPort = await listen(upstream), baselinePort = await freePort(), fixedPort = await freePort();
    const block = selector => location(legacy, selector).replace("http://127.0.0.1:8080", `http://127.0.0.1:${upstreamPort}`);
    const exact = routes.map(([path]) => `location = ${path} {${block("= " + path)}\n}`).join("\n");
    const config = `pid ${directory}/nginx.pid; error_log ${directory}/error.log; events {} http { access_log off; client_body_temp_path ${directory}/body; proxy_temp_path ${directory}/proxy; server { listen 127.0.0.1:${baselinePort}; location / {${block("/")}\n} } server { listen 127.0.0.1:${fixedPort}; ${exact} location / {${block("/")}\n} } }`;
    const path = join(directory, "nginx.conf"); await writeFile(path, config);
    const syntax = spawnSync(nginx, ["-p", directory, "-c", path, "-t"], { encoding: "utf8" });
    assert.equal(syntax.status, 0, syntax.stderr);
    child = spawn(nginx, ["-p", directory, "-c", path, "-g", "daemon off;"], { stdio: "ignore" });
    await waitForPort(fixedPort, child);
    const observe = async (port, path, delay, timeout) => { const started = Date.now(); const response = await fetch(`http://127.0.0.1:${port}${path}?delay=${delay}`, { method: "POST", headers: { "x-fixture-signature": "offline-only" }, signal: AbortSignal.timeout(timeout) }); const body = await response.text(); return { path, status: response.status, body, elapsed: Date.now() - started }; };
    const cases = [
      ["/v1/query-order", 16_000, 35_000], ["/v1/trades", 32_000, 35_000],
      ["/v1/observe-order", 32_000, 35_000], ["/v1/health", 16_000, 35_000],
      ["/v1/reconciliation", 16_000, 35_000], ["/v1/state", 24_000, 25_000],
      ["/v1/admin/snapshot", 24_000, 25_000], ["/v1/admin/order-budget", 17_000, 20_000],
    ];
    const [old, suffix, fixed] = await Promise.all([
      observe(baselinePort, "/v1/state", 24_000, 25_000),
      observe(fixedPort, "/v1/query-order/unreviewed", 16_000, 35_000),
      Promise.all(cases.map(async ([path, delay, timeout]) => {
        const result = await observe(fixedPort, path, delay, timeout);
        assert.equal(result.status, 200, path);
        assert.deepEqual(JSON.parse(result.body), { fixture: true, path });
        assert.ok(result.elapsed >= delay - 50 && result.elapsed < timeout);
        return { path, status: result.status, elapsed: result.elapsed };
      })),
      ...[["/v1/state", 26_000, 25_000], ["/v1/admin/snapshot", 26_000, 25_000], ["/v1/admin/order-budget", 21_000, 20_000]]
        .map(async ([path, delay, timeout]) => { await assert.rejects(observe(fixedPort, path, delay, timeout), error => error.name === "TimeoutError"); }),
    ]);
    assert.equal(old.status, 504); assert.equal(suffix.status, 504);
    assert.ok(old.elapsed >= 14_500 && old.elapsed < 24_000);
    console.log(JSON.stringify({ fixture_only: true, baseline_status: old.status, baseline_ms: old.elapsed, unreviewed_suffix_status: suffix.status, client_abort_cases: 3, fixed }));
  } finally {
    if (child && child.exitCode === null) { const exited = new Promise(resolve => child.once("exit", resolve)); child.kill("SIGQUIT"); await exited; }
    upstream.closeAllConnections(); await new Promise(resolve => upstream.close(resolve));
    await rm(directory, { recursive: true, force: true });
  }
});
