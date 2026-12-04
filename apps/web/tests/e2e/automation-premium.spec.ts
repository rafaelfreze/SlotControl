import { expect, test, type Page, type TestInfo } from "@playwright/test";
import { existsSync, readFileSync } from "node:fs";
import { dirname, isAbsolute, relative, resolve } from "node:path";
import ts from "typescript";

import { AUTOMATION_FIXTURE_NOW, automationPremiumFixture } from "./fixtures/automation-premium";
import { ACCOUNT_A, ACCOUNT_B, automationOperatorFixture } from "./fixtures/automation-operator";
import type { Presentation } from "../../app/automacao/premium-automation";
import { projectLiveSlotRanks } from "../../lib/slotgain/live-slot-read-model";
import { buildPremiumEngine } from "../../app/automacao/premium-operator";
import type { FundingSummary } from "../../lib/execution/account-funding";

type View = "overview" | "live" | "shadow" | "testnet";
const views: View[] = ["overview", "live", "shadow", "testnet"];

for (const width of [390, 1440]) for (const asset of ["BTC", "SOL"] as const)
  test(`slots canônicos ${asset} em ${width}px: OPEN, NEXT, PLANNED e mês/meta separados`, async ({ page }, testInfo) => {
    const data = automationOperatorFixture();
    const engine = data.operator!.engines.find((row) => row.accountId === ACCOUNT_A && row.symbol === `${asset}BRL`)!;
    const scoped = data.operator!.engineData[engine.engineId];
    const live = scoped.liveAssetData![asset]!;
    live.slots = live.slots.map((slot, i) => ({ ...slot, entry_state: i === 1 ? "OPEN" : i === 0 ? "ARMED" : "PLANNED",
      operational_rank: i < 3 ? i + 1 : i - 2 }));
    live.monthlyGains = live.slots.map((slot) => ({ slot_number: slot.slot_number,
      lifetime_gain_count: slot.slot_number === 2 ? 4 : slot.slot_number <= 3 ? 3 : 0, monthly_gain_count: 0 }));
    scoped.liveAssetData![asset] = projectLiveSlotRanks(live, asset, asset === "BTC" ? 7 : 2, "2026-10-01T04:00:00Z");
    const projected = buildPremiumEngine(scoped, scoped.engineContext!, Date.parse(AUTOMATION_FIXTURE_NOW));
    data.operator!.engines = [projected];
    const audit = await mount(page, "live", width, 844, data);
    await page.getByRole("button", { name: "Conta", exact: true }).click();
    await page.getByRole("option").filter({ hasText: "Rafael Demo" }).click();
    await page.getByRole("button", { name: `Ver ${asset}`, exact: true }).click();
    const rows = page.getByTestId("premium-slot-row");
    expect(await rows.evaluateAll((elements) => elements.map((row) => row.getAttribute("data-slot-number"))))
      .toEqual(["2", "1", "3", "4", "5", "6"]);
    await expect(rows.nth(0)).toContainText("ABERTO");
    await expect(rows.nth(1)).toContainText("PRÓXIMA BUY");
    await expect(rows.nth(0)).toContainText("Rank operacional 1");
    await expect(rows.nth(0)).toContainText(`0/${asset === "BTC" ? 7 : 2}`);
    await expect(rows.nth(0)).toContainText("Gains totais 4");
    await screenshot(page, testInfo, `slot-order-first-${asset}-${width}`);
    await page.getByRole("button", { name: "Ver todos os 25 slots", exact: true }).click();
    await expect(rows).toHaveCount(25);
    expect(new Set(await rows.evaluateAll((elements) => elements.map((row) => row.getAttribute("data-slot-number")))).size).toBe(25);
    expect((await geometry(page)).overflow).toBe(0);
    await screenshot(page, testInfo, `slot-order-${asset}-${width}`);
    await noSideEffects(page, audit);
  });

for (const width of [390, 1440]) test(`Testnet descontinuada: somente REAL na navegação em ${width}px`, async ({ page }) => {
  const audit = await mount(page, "live", width);
  const environments = page.getByRole("navigation", { name: "Ambientes da Automação" });
  await expect(environments.getByRole("link")).toHaveText(["Real"]);
  await expect(page.getByRole("link", { name: "Testnet", exact: true })).toHaveCount(0);
  await expect(page.locator('a[href*="view=testnet"]')).toHaveCount(0);
  expect((await geometry(page)).overflow).toBe(0);
  await noSideEffects(page, audit);
});
const appRoot = process.cwd();
const entry = "app/automacao/premium-automation.tsx";
const styles = ["app/globals.css", "app/compact-redesign.css", "app/official-monitoring.css", "app/official-reports.css",
  "app/official-slots.css", "app/official-dashboard.css", "app/desktop-workspace.css",
  "app/desktop-modules.css", "app/automation-redesign.css", "app/automation-center.css",
  "app/automation-cockpit.css", "app/reports-center.css", "app/automacao/live-preparation.css",
  "app/automacao/manual-adjustments.css", "app/automacao/ath-profiles.css",
  "app/automacao/premium-automation.css", "app/automacao/asset-health.css", "app/automacao/account-funding-card.css", "app/automacao/funding-warning-awareness.css", "app/automacao/account-pause-home-panel.css"];

/** Bundle real client code, never server actions, credentials, or server loaders.
 * This follows the existing open-slot-growth-goal component test harness. */
function clientModules() {
  const modules = new Map<string, string>();
  function collect(file: string): string {
    const absolute = resolve(appRoot, file);
    const id = relative(appRoot, absolute).replaceAll("\\", "/");
    if (modules.has(id)) return id;
    const source = readFileSync(absolute, "utf8");
    if (/^[\s\r\n]*["']use server["']/.test(source)) return "@boundary/actions";
    modules.set(id, "");
    const { outputText } = ts.transpileModule(source, { fileName: absolute,
      compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS,
        jsx: ts.JsxEmit.React, esModuleInterop: true } });
    const code = outputText.replace(/require\(["']([^"']+)["']\)/g, (_, imported: string) => {
      if (["react", "react-dom", "next/link", "next/image", "next/navigation", "next/dynamic"].includes(imported))
        return `require(${JSON.stringify(imported)})`;
      if (imported.endsWith(".css")) return 'require("@boundary/css")';
      if (imported === "@/lib/supabase/browser") return 'require("@boundary/supabase")';
      if (imported.endsWith("-actions") || imported.endsWith("/actions") || imported === "./actions")
        return 'require("@boundary/actions")';
      if (!imported.startsWith(".") && !imported.startsWith("@/"))
        throw new Error(`Unexpected runtime boundary ${imported} from ${id}`);
      const target = imported.startsWith("@/") ? resolve(appRoot, imported.slice(2)) : resolve(dirname(absolute), imported);
      const targetFile = [target, `${target}.tsx`, `${target}.ts`, resolve(target, "index.tsx"), resolve(target, "index.ts")]
        .find((candidate) => existsSync(candidate) && /\.[cm]?[jt]sx?$/.test(candidate));
      if (!targetFile || !isAbsolute(targetFile)) throw new Error(`Missing client dependency ${imported} from ${id}`);
      return `require(${JSON.stringify(collect(targetFile))})`;
    });
    modules.set(id, code);
    return id;
  }
  const entryId = collect(entry);
  return { entryId, code: [...modules].map(([id, code]) => `${JSON.stringify(id)}:function(require,module,exports){\n${code}\n}`).join(",\n") };
}

async function mount(page: Page, view: View, width: number, height = 960,
  data: Presentation = automationPremiumFixture(), capacityData: unknown = null, assetHealthData: unknown = null,
  watchdogData: unknown = null, engineControlData: unknown = null, fundingData: unknown = null, pauseData: unknown = null,
  navigationFixture?: { query: string; alert: unknown; deferAlert?: boolean }) {
  const browserErrors: string[] = [], requests: string[] = [];
  page.on("pageerror", (error) => browserErrors.push(error.message));
  page.on("console", (message) => { if (message.type() === "error") browserErrors.push(message.text()); });
  await page.route("**/*", async (route) => { requests.push(route.request().url()); await route.abort(); });
  if (engineControlData || fundingData || pauseData || navigationFixture) {
    // The real control center constructs same-origin URLs. Give this fixture
    // a loopback origin via interception, without starting/contacting a server.
    await page.route(/^http:\/\/127\.0\.0\.1:39999\/(?:\?.*)?$/, route => route.fulfill({ contentType: "text/html", body: "<!doctype html><html><body></body></html>" }));
    await page.goto(`http://127.0.0.1:39999/${navigationFixture?.query ?? ""}`);
  }
  await page.setViewportSize({ width, height });
  await page.clock.setFixedTime(new Date(AUTOMATION_FIXTURE_NOW));
  const css = styles.filter((file) => existsSync(resolve(appRoot, file))).map((file) => readFileSync(resolve(appRoot, file), "utf8")).join("\n");
  await page.setContent(`<!doctype html><html lang="pt-BR"><head><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover"><style>${css}</style></head><body><div id="premium-fixture-root"></div></body></html>`);
  // setContent runs on about:blank, where Web Crypto may omit randomUUID.
  await page.evaluate(() => { if (!crypto.randomUUID) Object.defineProperty(crypto, "randomUUID", {
    value: () => "00000000-0000-4000-8000-000000000001" }); });
  await page.addScriptTag({ path: resolve(appRoot, "node_modules/react/umd/react.production.min.js") });
  await page.addScriptTag({ path: resolve(appRoot, "node_modules/react-dom/umd/react-dom.production.min.js") });
  const bundle = clientModules();
  await page.addScriptTag({ content: `(() => {
    const React = window.React;
    const capacityFixture = ${JSON.stringify(capacityData)};
    const assetHealthFixture = ${JSON.stringify(assetHealthData)};
    const watchdogFixture = ${JSON.stringify(watchdogData)};
    const engineFixture = ${JSON.stringify(engineControlData)};
    const fundingFixture = ${JSON.stringify(fundingData)};
    const pauseFixture = ${JSON.stringify(pauseData)};
    const navigationFixture = ${JSON.stringify(navigationFixture ?? null)};
    window.__fixtureEngineCommands = [];
    window.__fixturePauseCommands = [];
    window.__fixturePauseInFlight = 0;
    window.__fixturePauseMaxInFlight = 0;
    window.__fixtureReads = [];
    window.__fixtureReleaseAlert = async () => {};
    window.fetch = async (url, settings) => {
      window.__fixtureReads.push(String(url));
      if (String(url).startsWith('/api/coinops-push?alert=') && navigationFixture) {
        const response = { ok: true, json: async () => ({ alert: navigationFixture.alert }) };
        // Deliberately ignores AbortSignal: a completed transport may still
        // deliver JSON after selection changes, so production needs its guard.
        if (navigationFixture.deferAlert) return new Promise(resolve => {
          window.__fixtureReleaseAlert = async () => {
            resolve(response);
            await new Promise(done => setTimeout(done, 0));
          };
        });
        return response;
      }
      if (String(url).startsWith('/api/coinops-account-pause') && pauseFixture) {
        if (!settings?.body) return { ok: true, json: async () => pauseFixture.snapshot };
        const command = JSON.parse(settings.body); window.__fixturePauseCommands.push(command);
        window.__fixturePauseInFlight++;
        window.__fixturePauseMaxInFlight = Math.max(window.__fixturePauseMaxInFlight, window.__fixturePauseInFlight);
        await new Promise(resolve => setTimeout(resolve, 20));
        window.__fixturePauseInFlight--;
        if (command.action === 'PAUSE_ENGINE' && command.engineId === pauseFixture.failEngineId)
          return { ok: false, json: async () => ({ error: 'COINOPS_PAUSE_UNCONFIRMED_SYNTHETIC' }) };
        return { ok: true, json: async () => ({ ...pauseFixture.snapshot,
          hidden: command.action === 'HIDE_PAUSED' ? true : command.action === 'SHOW' ? false : pauseFixture.snapshot.hidden }) };
      }
      if (String(url).includes('/api/coinops-engine-control') && engineFixture) {
        if (!settings?.body) return { ok: true, json: async () => engineFixture.inventory };
        const command = JSON.parse(settings.body); window.__fixtureEngineCommands.push(command);
        const response = command.action === 'APPEND_OPTIONS' ? { options: engineFixture.options }
          : command.action === 'APPEND_PREVIEW' ? engineFixture.preview : null;
        return { ok: Boolean(response), json: async () => response || { error: 'WRITE_DISABLED_IN_UI_FIXTURE' } };
      }
      const data = String(url).startsWith('/api/coinops-live-balances?') ? fundingFixture
        : String(url).startsWith('/api/coinops-asset-health?') ? assetHealthFixture
        : String(url) === '/api/coinops-capacity' ? capacityFixture
        : String(url) === '/api/coinops-watchdog' ? watchdogFixture : null;
      return { ok: Boolean(data), json: async () => data ?? {} };
    };
    window.WebSocket = class { static OPEN = 1; readyState = 1; close() {} };
    const modules = {${bundle.code}};
    const cache = {};
    window.__fixtureActions = [];
    const disabledAction = (name) => (...args) => { window.__fixtureActions.push(name); throw new Error('Server action disabled in UI fixture: ' + name); };
    const boundaries = {
      react: React,
      'react-dom': { ...window.ReactDOM, useFormStatus: () => ({ pending: false }) },
      'next/dynamic': { __esModule: true, default: (loader, options) => {
        const Lazy = React.lazy(() => loader().then((value) => ({ default: value.default || value })));
        return (props) => React.createElement(React.Suspense, { fallback: options?.loading ? React.createElement(options.loading) : null }, React.createElement(Lazy, props));
      } },
      'next/link': { __esModule: true, default: ({ children, prefetch, ...props }) => React.createElement('a', props, children) },
      'next/image': { __esModule: true, default: ({ priority, fill, unoptimized, ...props }) => React.createElement('img', props) },
      'next/navigation': { usePathname: () => '/automacao', useSearchParams: () => new URLSearchParams('view=${view}'),
        useRouter: () => ({ refresh: () => {}, push: () => {}, replace: () => {} }) },
      '@boundary/css': {},
      '@boundary/supabase': { createClient: () => ({
        channel: () => ({ on() { return this; }, subscribe() { return this; } }),
        removeChannel: async () => {},
      }) },
      '@boundary/actions': new Proxy({}, { get: (_, name) => name === '__esModule' ? false : disabledAction(String(name)) }),
    };
    function require(id) {
      if (Object.prototype.hasOwnProperty.call(boundaries,id)) return boundaries[id];
      if (cache[id]) return cache[id].exports;
      if (!modules[id]) throw new Error('Unregistered client dependency: '+id);
      const module = { exports: {} }; cache[id] = module;
      modules[id](require,module,module.exports); return module.exports;
    }
    document.documentElement.dataset.submissions = '0';
    document.addEventListener('submit', (event) => { event.preventDefault(); document.documentElement.dataset.submissions = String(Number(document.documentElement.dataset.submissions)+1); }, true);
    document.addEventListener('click', (event) => { if (event.target.closest('a[href]')) event.preventDefault(); }, true);
    const { PremiumAutomation } = require(${JSON.stringify(bundle.entryId)});
    const panel = (label) => React.createElement('section', { 'aria-label': label }, React.createElement('h2',null,label),
      React.createElement('p',null,'Painel sintético; nenhuma operação será enviada.'),
      React.createElement('label',null,'Valor de demonstração',React.createElement('input',{defaultValue:'1',type:'number'})));
    const root = window.ReactDOM.createRoot(document.getElementById('premium-fixture-root'));
    window.__fixtureRender = (data) => root.render(React.createElement(PremiumAutomation,{
      view:${JSON.stringify(view)},data,userLabel:'Rafael Demo',
      strategyPanel:panel('Estratégia e parâmetros'),adjustmentsPanel:panel('Ajustes manuais')
    }));
    window.__fixtureRender(${JSON.stringify(data)});
  })();` });
  await page.waitForTimeout(100);
  expect(browserErrors).toEqual([]);
  await expect(page.locator("#premium-fixture-root")).toContainText("CoinOps");
  return { browserErrors, requests };
}

async function renderSnapshot(page: Page, data: Presentation) {
  await page.evaluate((next) => (window as unknown as { __fixtureRender: (data: Presentation) => void }).__fixtureRender(next), data);
}

async function chooseAccount(page: Page, label: string) {
  await page.getByRole("button", { name: "Conta", exact: true }).click();
  await page.getByRole("listbox", { name: "Contas encontradas", exact: true }).getByRole("option").filter({ hasText: label }).click();
}

async function expectAllAccountsHome(page: Page) {
  await expect(page.getByRole("button", { name: "Conta", exact: true })).toContainText("Todos");
  await expect(page.getByLabel("Mercado", { exact: true })).toHaveValue("ALL");
  await expect(page.locator(".px-account-card")).toHaveCount(2);
  for (const selector of [".px-account-pause", '[data-testid="account-funding-card"]', ".px-kpis",
    "#premium-operations", ".px-assets", ".px-account-slots"]) await expect(page.locator(selector)).toHaveCount(0);
  await expect(page.getByRole("dialog")).toHaveCount(0);
  expect((await geometry(page)).overflow).toBe(0);
}

for (const width of [390, 1440]) test(`regressão visual: Todos remove painéis da conta após A/B e snapshots ${width}px`, async ({ page }, testInfo) => {
  const data = automationOperatorFixture();
  const audit = await mount(page, "live", width, 900, data, null, null, null, null,
    { balances: [], funding: [], unavailable: 1 });
  for (const [index, label] of ["Rafael Demo", "Conta B Demo", "Rafael Demo"].entries()) {
    await chooseAccount(page, label);
    await expect(page.getByRole("region", { name: `Pausa e visibilidade · ${label}`, exact: true })).toBeVisible();
    await expect(page.getByTestId("account-funding-card")).toBeVisible();
    await expect(page.locator(".px-kpis")).toHaveCount(1);
    await expect(page.locator("#premium-operations")).toHaveCount(1);
    await page.getByLabel("Mercado", { exact: true }).selectOption("BTCBRL");
    await page.getByRole("tab", { name: "Histórico de operações", exact: true }).click();
    await renderSnapshot(page, { ...data, snapshotAt: new Date(Date.parse(AUTOMATION_FIXTURE_NOW) + index * 1_000).toISOString() });
    await chooseAccount(page, "Todos");
    await expectAllAccountsHome(page);
    await renderSnapshot(page, { ...data, snapshotAt: new Date(Date.parse(AUTOMATION_FIXTURE_NOW) + (index + 1) * 1_000).toISOString() });
    await expectAllAccountsHome(page);
  }
  await chooseAccount(page, "Conta B Demo");
  await expect(page.getByRole("tab", { name: /^Posições abertas/, selected: true })).toBeVisible();
  await chooseAccount(page, "Todos");
  await expectAllAccountsHome(page);
  await screenshot(page, testInfo, `account-panels-cleared-${width}`);
  await noSideEffects(page, audit);
});

for (const width of [390, 1440]) test(`regressão visual: Início retorna a Todos e limpa estado de conta e alerta ${width}px`, async ({ page }, testInfo) => {
  const data = automationOperatorFixture();
  data.operator!.selection = { accountId: ACCOUNT_A, symbol: "BTCBRL" };
  const engineId = data.operator!.engines.find((engine) => engine.accountId === ACCOUNT_A && engine.symbol === "BTCBRL")!.engineId;
  const alertId = "40000000-0000-4000-8000-000000000001";
  const audit = await mount(page, "live", width, 900, data, null, null, null, null,
    { balances: [], funding: [], unavailable: 1 }, null,
    { query: `?account=${ACCOUNT_A}&market=BTCBRL&engine=${engineId}&tab=alerts&alert=${alertId}`,
      alert: { account: "Rafael Demo", symbol: "BTCBRL", severity: "WARNING", reason: "ALERTA_SINTETICO_DEEP_LINK",
        openedAt: AUTOMATION_FIXTURE_NOW, resolvedAt: null } });
  await expect(page.getByRole("tab", { name: /^Alertas/, selected: true })).toBeVisible();
  await expect(page.locator(".px-alert-list")).toContainText("ALERTA_SINTETICO_DEEP_LINK");
  await page.getByRole("button", { name: "Ver BTC", exact: true }).click();
  await page.getByRole("button", { name: "Detalhes do slot 1", exact: true }).click();
  await expect(page.getByRole("dialog")).toContainText("Slot #1");
  await page.keyboard.press("Escape");
  await page.getByRole("button", { name: "Início", exact: true }).click();
  await expectAllAccountsHome(page);
  await chooseAccount(page, "Rafael Demo");
  await expect(page.getByRole("tab", { name: /^Posições abertas/, selected: true })).toBeVisible();
  await page.getByRole("tab", { name: /^Alertas/, exact: false }).click();
  await expect(page.locator(".px-alert-list")).not.toContainText("ALERTA_SINTETICO_DEEP_LINK");
  await page.getByRole("button", { name: "Início", exact: true }).click();
  await expectAllAccountsHome(page);
  await screenshot(page, testInfo, `home-state-reset-${width}`);
  await noSideEffects(page, audit);
});

for (const width of [390, 1440]) test(`regressão visual: ordem de entrada não muda por gains ou rank ${width}px`, async ({ page }, testInfo) => {
  const data = automationOperatorFixture();
  const engine = data.operator!.engines.find((row) => row.accountId === ACCOUNT_A && row.symbol === "BTCBRL")!;
  data.operator!.engines = [engine];
  engine.slots = engine.slots.map((slot): typeof slot => ({ ...slot, rank: 26 - slot.number,
    gains: slot.number === 5 ? 12 : slot.number === 2 ? 4 : 0, monthlyGains: slot.number === 5 ? 3 : 0,
    state: slot.number <= 5 ? "OPEN" : slot.number === 6 ? "NEXT_BUY" : "PLANNED",
    label: slot.number <= 5 ? "ABERTO" : slot.number === 6 ? "PRÓXIMA BUY" : "PLANEJADO",
    tone: slot.number <= 5 ? "open" : slot.number === 6 ? "armed" : "planned",
    eligible: true, targetReached: false })).reverse();
  engine.openCount = 5; engine.nextCount = 1; engine.plannedCount = 19;
  const audit = await mount(page, "live", width, 900, data);
  await chooseAccount(page, "Rafael Demo");
  await page.getByRole("button", { name: "Ver BTC", exact: true }).click();
  const rows = page.getByTestId("premium-slot-row");
  const numbers = () => rows.evaluateAll((elements) => elements.map((row) => row.getAttribute("data-slot-number")));
  expect(await numbers()).toEqual(["1", "2", "3", "4", "5", "6"]);
  await expect(rows.nth(0)).toHaveAttribute("data-operational-rank", "25");
  await expect(rows.nth(4)).toContainText("Gains totais 12");
  await expect(rows.nth(5)).toContainText("PRÓXIMA BUY");
  await page.getByRole("button", { name: "Ver todos os 25 slots", exact: true }).click();
  const entryOrder = ["1", "2", "3", "4", "5", "6", ...Array.from({ length: 19 }, (_, index) => String(25 - index))];
  expect(await numbers()).toEqual(entryOrder);
  await page.getByLabel("Ordenação dos slots", { exact: true }).selectOption("gain_desc");
  await expect(rows.first()).toHaveAttribute("data-slot-number", "5");
  await page.getByLabel("Ordenação dos slots", { exact: true }).selectOption("entry");
  expect(await numbers()).toEqual(entryOrder);
  expect((await geometry(page)).overflow).toBe(0);
  await screenshot(page, testInfo, `entry-order-preserved-${width}`);
  await noSideEffects(page, audit);
});

test("regressão visual: resposta tardia do alerta de A nunca aparece na conta B", async ({ page }) => {
  const data = automationOperatorFixture();
  data.operator!.selection = { accountId: ACCOUNT_A, symbol: "BTCBRL" };
  const audit = await mount(page, "live", 390, 900, data, null, null, null, null,
    { balances: [], funding: [], unavailable: 1 }, null,
    { query: `?account=${ACCOUNT_A}&market=BTCBRL&tab=alerts&alert=40000000-0000-4000-8000-000000000002`,
      deferAlert: true,
      alert: { account: "Rafael Demo", symbol: "BTCBRL", severity: "WARNING", reason: "ALERTA_TARDIO_EXCLUSIVO_A",
        openedAt: AUTOMATION_FIXTURE_NOW, resolvedAt: null } });
  expect(await page.evaluate(() => (window as unknown as { __fixtureReads: string[] }).__fixtureReads
    .filter((url) => url.startsWith("/api/coinops-push?alert=")))).toHaveLength(1);
  await chooseAccount(page, "Conta B Demo");
  await page.evaluate(async () => (window as unknown as { __fixtureReleaseAlert: () => Promise<void> }).__fixtureReleaseAlert());
  await page.getByRole("tab", { name: /^Alertas/ }).click();
  const alerts = page.locator(".px-alert-list");
  await expect(alerts).toContainText("Conta B Demo");
  await expect(alerts).not.toContainText("Rafael Demo");
  await expect(alerts).not.toContainText("ALERTA_TARDIO_EXCLUSIVO_A");
  await expect(alerts.locator('[role="status"]')).toHaveCount(0);
  await noSideEffects(page, audit);
});

test("regressão visual: detalhe aberto acompanha snapshot sem trocar ownership do slot", async ({ page }) => {
  const data = automationOperatorFixture();
  const engine = data.operator!.engines.find((row) => row.accountId === ACCOUNT_A && row.symbol === "BTCBRL")!;
  data.operator!.engines = [engine];
  const audit = await mount(page, "live", 390, 900, data);
  await chooseAccount(page, "Rafael Demo");
  await page.getByRole("button", { name: "Ver BTC", exact: true }).click();
  await page.getByRole("button", { name: "Detalhes do slot 1", exact: true }).click();
  const dialog = page.getByRole("dialog");
  const field = (name: string) => dialog.locator("dl > div").filter({ has: page.locator("dt", { hasText: new RegExp(`^${name}$`) }) }).locator("dd");
  await expect(field("Gains totais")).toHaveText("0");
  const next = structuredClone(data);
  const refreshed = next.operator!.engines[0].slots.find((slot) => slot.number === 1)!;
  refreshed.gains = 9; refreshed.monthlyGains = 2; refreshed.balance = 37.41;
  refreshed.orders = [{ ...refreshed.orders[0], id: `${engine.engineId}:tp-refreshed`, status: "NEW" }];
  await renderSnapshot(page, next);
  await expect(dialog).toContainText("Slot #1");
  await expect(field("Gains totais")).toHaveText("9");
  await expect(field("Gains mês / meta")).toHaveText("2/7");
  await expect(field("Valor atual do slot")).toContainText("37,41");
  await expect(dialog).toContainText(`${engine.engineId}:tp-refreshed`);
  await noSideEffects(page, audit);
});

for (const width of [390, 1440]) test(`multi-engine append existente, mesmo SOLBRL, roteamento 03 e preview sem escrita ${width}px`, async ({ page }, testInfo) => {
  const evidence = { physicalSlots: 25, open: 1, residentTp: 1, nextBuy: 1, recent: true, clean: true };
  const engineFixture = {
    inventory: { accounts: [{ id: ACCOUNT_A, display_name: "Rafael Demo", status: "ACTIVE", kill_switch: false,
      is_legacy_default: true, credentialValidated: true, environment: "REAL", executor_shard_id: "executor-02" }],
    engines: ["executor-02", "executor-03"].map((shard, index) => ({ id: `20000000-0000-4000-8000-00000000000${index + 1}`,
      exchange_account_id: ACCOUNT_A, symbol: "SOLBRL", quote_asset: "BRL", executor_shard_id: shard,
      environment: "REAL", status: "ACTIVE", kill_switch: false, hard_cap_quote: 100, slot_count: 25, created_at: `2026-10-0${index + 1}T12:00:00Z`,
      operational: true, ready: false, evidence, run: { id: `run-${index}`, status: "ACTIVE", last_error: null,
        last_reconciled_at: AUTOMATION_FIXTURE_NOW }, profile: null })) },
    options: [{ shardId: "executor-02", ip: "203.0.113.2", capacityCode: "CAPACITY_REQUIRED", credential: "VALIDATED" },
      { shardId: "executor-03", ip: "203.0.113.3", capacityCode: "CAPACITY_OK", credential: "VALIDATED" }],
    preview: { previewHash: "a".repeat(64), status: "PREVIEW_NO_ORDER", executorIp: "203.0.113.3", quote: "BRL",
      free: 300, allocatedCapital: 200, availableCapital: 100, capital: 100,
      engines: [{ symbol: "SOLBRL", slotCount: 25, validSlots: 25, minimumCapital: 80, monthlyTarget: 2,
        firstEntry: 100, firstTp: 105.5, nextBuy: 97, currentPrice: 100, minNotional: 1 }] },
  };
  const audit = await mount(page, "live", width, 844, automationOperatorFixture(), null, null, null, engineFixture);
  await page.getByRole("button", { name: "Estratégia", exact: true }).first().click();
  const dialog = page.getByRole("dialog");
  await dialog.getByLabel("Conta Binance para motores").selectOption(ACCOUNT_A);
  await expect(dialog).toContainText("SOLBRL · Motor 1 · Executor 02");
  await expect(dialog).toContainText("SOLBRL · Motor 2 · Executor 03");
  await dialog.getByRole("button", { name: "+ Adicionar motor", exact: true }).click();
  await expect(dialog.getByLabel("Executor do novo motor")).toHaveValue("executor-03");
  await expect(dialog.getByLabel("Executor do novo motor").locator('option[value="executor-02"]')).toHaveAttribute("disabled", "");
  await dialog.getByLabel("Capital adicional do novo motor").fill("100,00");
  await dialog.getByRole("button", { name: "Pré-visualizar novo motor · sem ordens", exact: true }).click();
  await expect(dialog.getByLabel("Preview do motor adicional")).toContainText("25/25 executáveis");
  await expect(dialog).toContainText("INACTIVE");
  await screenshot(page, testInfo, `multi-engine-append-preview-${width}`);
  expect((await geometry(page)).overflow).toBeLessThanOrEqual(1);
  const commands = await page.evaluate(() => (window as unknown as { __fixtureEngineCommands: Array<{ action: string; shardId: string; engines: Array<{ asset: string }> }> }).__fixtureEngineCommands);
  expect(commands.map(command => command.action)).toEqual(["APPEND_OPTIONS", "APPEND_PREVIEW"]);
  expect(commands[1].shardId).toBe("executor-03"); expect(commands[1].engines[0].asset).toBe("SOL");
  expect(audit.browserErrors).toEqual([]); expect(audit.requests).toEqual([]);
  await dialog.getByRole("button", { name: "Fechar novo motor", exact: true }).click();
  await expect(dialog.getByLabel("Preview do motor adicional")).toHaveCount(0);
});

for (const width of [390, 1440]) test(`100 slots visual isolado: R$11, estratégia individual e preview invalidável ${width}px`, async ({ page }, testInfo) => {
  const engineFixture = {
    inventory: { accounts: [{ id: ACCOUNT_A, display_name: "Rafael Demo", status: "ACTIVE", kill_switch: false,
      is_legacy_default: true, credentialValidated: true, environment: "REAL", executor_shard_id: "executor-02" }],
      engines: [{ id: "20000000-0000-4000-8000-000000000001", exchange_account_id: ACCOUNT_A,
        symbol: "SOLBRL", quote_asset: "BRL", executor_shard_id: "executor-02", environment: "REAL",
        status: "ACTIVE", kill_switch: false, hard_cap_quote: 275, slot_count: 25, operational: true, ready: false,
        evidence: { physicalSlots: 25, open: 1, residentTp: 1, nextBuy: 1, recent: true, clean: true },
        run: { id: "existing-run", status: "ACTIVE", last_error: null, last_reconciled_at: AUTOMATION_FIXTURE_NOW }, profile: null }] },
    options: [{ shardId: "executor-03", ip: "203.0.113.3", capacityCode: "CAPACITY_OK", credential: "VALIDATED" }],
    preview: { previewHash: "b".repeat(64), status: "PREVIEW_NO_ORDER", executorIp: "203.0.113.3", quote: "BRL",
      free: 1375, allocatedCapital: 275, availableCapital: 1100, capital: 1100,
      engines: [{ symbol: "SOLBRL", slotCount: 100, validSlots: 100, minimumCapital: 1090, monthlyTarget: 3,
        firstEntry: 530, firstTp: 545.9, nextBuy: 524.7, currentPrice: 530, minNotional: 10 }] },
  };
  const audit = await mount(page, "live", width, 844, automationOperatorFixture(), null, null, null, engineFixture);
  await page.getByRole("button", { name: "Estratégia", exact: true }).first().click();
  const dialog = page.getByRole("dialog");
  await dialog.getByLabel("Conta Binance para motores").selectOption(ACCOUNT_A);
  await dialog.getByRole("button", { name: "+ Adicionar motor", exact: true }).click();
  await expect(dialog.getByLabel("Quantidade de slots")).toHaveValue("25");
  await dialog.getByLabel("Quantidade de slots").fill("100");
  await dialog.getByLabel("Capital por slot (opcional)").fill("11");
  await expect(dialog.getByLabel("Capital adicional do novo motor")).toHaveValue("1100.00");
  await expect(dialog.getByLabel("Executor do novo motor")).toHaveValue("");
  await dialog.getByLabel("Gain %", { exact: true }).fill("3");
  await dialog.getByLabel("Queda normal %", { exact: true }).fill("1");
  await dialog.getByLabel("Queda pós-ATH %", { exact: true }).fill("2");
  await dialog.getByLabel("Meta por slot/mês", { exact: true }).fill("3");
  await dialog.getByRole("button", { name: "Atualizar capacidade · sem ordens", exact: true }).click();
  await expect(dialog.getByLabel("Executor do novo motor")).toHaveValue("executor-03");
  await dialog.getByRole("button", { name: "Pré-visualizar novo motor · sem ordens", exact: true }).click();
  const preview = dialog.getByLabel("Preview do motor adicional");
  await expect(preview).toContainText("100 slots · 100/100 executáveis");
  await expect(preview).toContainText("meta 3/slot/mês");
  await expect(dialog.getByLabel("Queda normal %", { exact: true })).toHaveValue("1");
  await expect(dialog.getByLabel("Queda pós-ATH %", { exact: true })).toHaveValue("2");
  await expect(dialog.getByLabel("Gain %", { exact: true })).toHaveValue("3");
  expect((await geometry(page)).overflow).toBeLessThanOrEqual(1);
  expect(await dialog.locator(".px-drawer-body").evaluate((node) => node.scrollWidth - node.clientWidth)).toBeLessThanOrEqual(1);
  await screenshot(page, testInfo, `engine-100-preview-${width}`);
  await dialog.getByLabel("Quantidade de slots").fill("99");
  await expect(preview).toHaveCount(0);
  await expect(dialog.getByRole("button", { name: "Confirmar e preparar motor INACTIVE", exact: true })).toHaveCount(0);
  await expect(dialog.getByLabel("Capital adicional do novo motor")).toHaveValue("1089.00");
  await expect(dialog.getByLabel("Executor do novo motor")).toHaveValue("");
  const commands = await page.evaluate(() => (window as unknown as { __fixtureEngineCommands: Array<{
    action: string; slotCount?: number; shardId?: string; engines?: Array<Record<string, unknown>> }> }).__fixtureEngineCommands);
  expect(commands.map((command) => command.action)).toEqual(["APPEND_OPTIONS", "APPEND_OPTIONS", "APPEND_PREVIEW"]);
  expect(commands[1].slotCount).toBe(100);
  expect(commands[2].shardId).toBe("executor-03");
  expect(commands[2].engines).toEqual([{ asset: "SOL", capital: "1100.00", perSlotQuote: "11",
    slotCount: 100, gainPercent: "3", spacingPercent: "1", postAthPercent: "2", monthlyTarget: 3 }]);
  expect(commands.some((command) => command.action === "APPEND_PROVISION")).toBe(false);
  await noSideEffects(page, audit);
});

test("100 slots sem certificação mostra motivo real e não habilita preview ou criação", async ({ page }, testInfo) => {
  const fixture = { inventory: { accounts: [{ id: ACCOUNT_A, display_name: "Rafael Demo", status: "ACTIVE",
    kill_switch: false, is_legacy_default: true, credentialValidated: true, environment: "REAL",
    executor_shard_id: "executor-02" }], engines: [] }, options: [{ shardId: "executor-03",
    ip: "203.0.113.3", capacityCode: "CAPACITY_UNKNOWN", capacityReason: "SLOT_WORKLOAD_UNCERTIFIED",
    credential: "VALIDATED", projectedPercent: 10 }], preview: null };
  const audit = await mount(page, "live", 390, 844, automationOperatorFixture(), null, null, null, fixture);
  await page.getByRole("button", { name: "Estratégia", exact: true }).first().click();
  const dialog = page.getByRole("dialog");
  await dialog.getByLabel("Conta Binance para motores").selectOption(ACCOUNT_A);
  await dialog.getByRole("button", { name: "+ Adicionar motor", exact: true }).click();
  await dialog.getByLabel("Quantidade de slots").fill("100");
  await dialog.getByLabel("Capital por slot (opcional)").fill("11");
  await dialog.getByRole("button", { name: "Atualizar capacidade · sem ordens", exact: true }).click();
  await expect(dialog).toContainText("A carga de 100 slots ainda não está certificada");
  await expect(dialog).toContainText("Isso não significa que o executor esteja lotado");
  await expect(dialog.getByLabel("Executor do novo motor").locator('option[value="executor-03"]')).toHaveAttribute("disabled", "");
  await expect(dialog.getByRole("button", { name: "Pré-visualizar novo motor · sem ordens", exact: true })).toBeDisabled();
  await expect(dialog.getByRole("button", { name: "Confirmar e preparar motor INACTIVE", exact: true })).toHaveCount(0);
  expect((await geometry(page)).overflow).toBeLessThanOrEqual(1);
  await screenshot(page, testInfo, "engine-100-uncertified-390");
  const commands = await page.evaluate(() => (window as unknown as { __fixtureEngineCommands: Array<{ action: string }> }).__fixtureEngineCommands);
  expect(commands.map((command) => command.action)).toEqual(["APPEND_OPTIONS", "APPEND_OPTIONS"]);
  await noSideEffects(page, audit);
});

for (const width of [320, 360, 375, 390, 430, 1280]) {
  test(`asset health compact cards and closable drawer ${width}px`, async ({ page }, testInfo) => {
    const assets = Object.fromEntries((["BTC", "SOL"] as const).map((asset) => [asset, {
      asset, status: "HEALTHY", previousStatus: null, healthyIndicators: 4, totalIndicators: 5,
      summary: "A rede está funcionando normalmente nas métricas acompanhadas.", reasons: ["Produção de blocos recente e regular"],
      categories: ["NETWORK", "SECURITY", "DEVELOPMENT", "LIQUIDITY", "ECOSYSTEM"].map((category) => ({ category,
        status: "HEALTHY", healthy: 1, total: 1, summary: "Evidência recente disponível." })),
      metrics: [], sources: [{ id: "fixture", name: "Fonte de demonstração", url: "https://example.com", fetchedAt: AUTOMATION_FIXTURE_NOW, status: "HEALTHY" }],
      trigger: "FRESH_EVIDENCE", evaluatedAt: AUTOMATION_FIXTURE_NOW, validUntil: "2026-09-24T13:00:00Z",
      criticalSinceByMetric: {}, coverage: { available: 4, expected: 5, missingCategories: [], unavailableOptional: 1 },
      history: [{ status: "HEALTHY", evaluatedAt: AUTOMATION_FIXTURE_NOW, reasons: ["Sem deterioração estrutural detectada."] }],
    }]));
    const audit = await mount(page, "live", width, 844, automationOperatorFixture(), null, {
      generatedAt: AUTOMATION_FIXTURE_NOW, collector: { status: "HEALTHY", lastRunAt: AUTOMATION_FIXTURE_NOW, nextExpectedAt: "2026-09-24T12:30:00Z" }, assets,
      binance: { asset: "BINANCE", status: "HEALTHY", previousStatus: null, evaluatedAt: AUTOMATION_FIXTURE_NOW,
        validUntil: "2026-09-24T13:00:00Z", summary: "Spot público observado.", reasons: [], metrics: [{
          key: "executor:fixture", label: "executor-fixture", category: "API_COINOPS", indicatorClass: "COMPLEMENTARY",
          status: "HEALTHY", value: { version: "fixture-version", errorsLast5m: 0, weightPerMin: 2646,
            reconciliationAgeMs: 25160, reconciliationP95Ms: 25160 }, reason: "Executor observado separadamente.",
          source: { id: "coinops-fixture", name: "Telemetria CoinOps", url: "/automacao", independenceGroup: "coinops-executors" },
          fetchedAt: AUTOMATION_FIXTURE_NOW, metricAt: AUTOMATION_FIXTURE_NOW, ttlSeconds: 300, confidence: "HIGH",
        }], sources: [],
        trigger: "PUBLIC_SPOT_OBSERVED", failureSinceByMetric: {}, history: [] },
    });
    await expect(page.locator(".px-market-chart .ah-badge")).toHaveCount(3);
    const cards = await page.locator(".px-market-chart").evaluateAll((elements) => elements.map((element) => {
      const box = element.getBoundingClientRect(); return { x: box.x, y: box.y, right: box.right };
    }));
    expect(cards).toHaveLength(3);
    expect(await page.locator(".px-market-chart h3").allTextContents()).toEqual(["BTC/USDT", "BINANCE", "SOL/USDT"]);
    expect(Math.max(...cards.map((card) => card.y)) - Math.min(...cards.map((card) => card.y))).toBeLessThan(2);
    expect(cards[2].right).toBeLessThanOrEqual(width);
    const btc = page.getByRole("button", { name: /Saúde do ativo Bitcoin: SAUDÁVEL/ });
    await expect(btc).toBeVisible();
    await expect(btc).toHaveCSS("color", "rgb(56, 215, 165)");
    expect((await btc.boundingBox())!.height).toBeLessThanOrEqual(55);
    if (width <= 600) {
      const clippedBadges = await page.locator(".px-market-chart .ah-badge>span>span:nth-child(2)").evaluateAll((elements) =>
        elements.filter((element) => element.scrollWidth > element.clientWidth + 1).length);
      expect(clippedBadges, `status completo nos três cards em ${width}px`).toBe(0);
    }
    expect((await geometry(page)).overflow).toBeLessThanOrEqual(1);
    await page.screenshot({ path: testInfo.outputPath(`asset-health-cards-${width}.png`) });
    await btc.click();
    const dialog = page.getByRole("dialog", { name: "Saúde do Ativo — Bitcoin" });
    await expect(dialog).toBeVisible();
    await expect(dialog.getByRole("heading", { name: "Por que está neste status?" })).toBeVisible();
    await dialog.getByLabel("Período do histórico de saúde").selectOption("90");
    await expect(dialog).toContainText("Sem deterioração estrutural detectada.");
    await dialog.locator(".px-drawer-body").evaluate((element) => { element.scrollTop = element.scrollHeight; });
    const close = dialog.getByRole("button", { name: "Fechar", exact: true });
    await expect(close).toBeVisible();
    const box = await close.boundingBox();
    expect(box!.y).toBeGreaterThanOrEqual(0);
    expect(box!.y + box!.height).toBeLessThanOrEqual(844);
    await page.screenshot({ path: testInfo.outputPath(`asset-health-${width}.png`) });
    await close.click();
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await page.getByRole("button", { name: /Saúde do ativo Solana: SAUDÁVEL/ }).click();
    await expect(page.getByRole("dialog", { name: "Saúde do Ativo — Solana" })).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await page.getByRole("button", { name: /Saúde da Binance: SAUDÁVEL/ }).click();
    const binanceDialog = page.getByRole("dialog", { name: "Saúde da Binance" });
    await expect(binanceDialog).toContainText("Reservas / custódia");
    await expect(binanceDialog).toContainText("peso 2.646/min · 0 erros em 5 min · reconciliação há 25 s");
    await expect(binanceDialog).not.toContainText("fixture-version");
    const drawerOverflow = await binanceDialog.locator(".px-drawer-body").evaluate((element) => element.scrollWidth - element.clientWidth);
    expect(drawerOverflow, `Binance drawer em ${width}px`).toBeLessThanOrEqual(1);
    await page.screenshot({ path: testInfo.outputPath(`binance-health-${width}.png`) });
    await page.keyboard.press("Escape");
    await expect(page.getByRole("dialog")).toHaveCount(0);
    const healthReads = await page.evaluate(() => (window as unknown as { __fixtureReads: string[] }).__fixtureReads.filter((url) => url.startsWith("/api/coinops-asset-health")));
    expect(healthReads).toEqual(["/api/coinops-asset-health?days=30", "/api/coinops-asset-health?days=90"]);
    await noSideEffects(page, audit);
  });
}

test("Binance health card remains visible when BTC quote is unavailable", async ({ page }) => {
  const data = automationOperatorFixture();
  if (data.operator) data.operator.engines = data.operator.engines.filter((engine) => engine.symbol !== "BTCUSDT");
  const audit = await mount(page, "live", 320, 844, data);
  expect(await page.locator(".px-market-chart h3").allTextContents()).toEqual(["BINANCE", "SOL/USDT"]);
  await noSideEffects(page, audit);
});

async function geometry(page: Page) {
  return page.evaluate(() => ({
    overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
    bodyOverflow: document.body.scrollWidth - document.body.clientWidth,
    invalidSvg: [...document.querySelectorAll("svg")].some((svg) => /NaN|Infinity/.test(svg.innerHTML)),
    smallText: [...document.querySelectorAll<HTMLElement>("h1,h2,h3,button,th,td")]
      .filter((element) => element.getBoundingClientRect().width > 0 && parseFloat(getComputedStyle(element).fontSize) < 10)
      .map((element) => element.textContent?.slice(0, 50)),
  }));
}

async function noSideEffects(page: Page, audit: Awaited<ReturnType<typeof mount>>) {
  expect(audit.browserErrors).toEqual([]);
  expect(audit.requests).toEqual([]);
  await expect(page.locator("html")).toHaveAttribute("data-submissions", "0");
  expect(await page.evaluate(() => (window as unknown as { __fixtureActions: string[] }).__fixtureActions)).toEqual([]);
}

async function screenshot(page: Page, testInfo: TestInfo, name: string) {
  const path = testInfo.outputPath(`${name}.png`);
  await page.screenshot({ path, fullPage: true, animations: "disabled" });
  await testInfo.attach(name, { path, contentType: "image/png" });
  const viewportPath = testInfo.outputPath(`${name}-viewport.png`);
  await page.screenshot({ path: viewportPath, fullPage: false, animations: "disabled" });
  await testInfo.attach(`${name}-viewport`, { path: viewportPath, contentType: "image/png" });
  const layout = await page.evaluate(() => {
    const selectors = [".px-asset", ".px-asset-facts", ".px-asset-facts span", ".px-asset-facts strong", ".px-asset-facts small",
      ".px-position-table tbody tr", ".px-position-table td", ".px-position-table button", ".px-metric", ".px-metric small",
      ".px-bottom-nav", ".px-toolbar", ".px-toolbar button"];
    return Object.fromEntries(selectors.map((selector) => [selector, [...document.querySelectorAll<HTMLElement>(selector)].slice(0, 8).map((element) => {
      const { width, height, top, bottom } = element.getBoundingClientRect();
      const style = getComputedStyle(element);
      return { text: element.textContent?.slice(0, 50), width, height, top, bottom,
        fontSize: style.fontSize, lineHeight: style.lineHeight, padding: style.padding,
        minHeight: style.minHeight, display: style.display, whiteSpace: style.whiteSpace };
    })]));
  });
  await testInfo.attach(`${name}-geometry`, { body: JSON.stringify(layout, null, 2), contentType: "application/json" });
  if (process.env.PREMIUM_GEOMETRY === "1") console.log(name, JSON.stringify(Object.fromEntries(
    Object.entries(layout).map(([selector, elements]) => [selector, elements.slice(0, selector.endsWith("td") ? 8 : 1)])
  )));
}

test("mobile fixa apenas logo e LIVE; filtros, abas e saúde rolam sem barra inferior", async ({ page }, testInfo) => {
  const audit = await mount(page, "live", 390, 844);
  const topbar = page.locator(".px-topbar");
  await expect(topbar).toBeVisible();
  const safeAreaCover = await topbar.evaluate((element) => {
    const style = getComputedStyle(element, "::before");
    return { content: style.content, position: style.position, background: style.backgroundColor };
  });
  expect(safeAreaCover).toEqual({ content: '""', position: "fixed", background: "rgb(3, 11, 19)" });
  await expect(page.locator(".px-bottom-nav")).toHaveCount(0);
  await page.screenshot({ path: testInfo.outputPath("mobile-logo-fixa-topo.png") });
  const before = await topbar.boundingBox();
  await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
  await expect.poll(() => page.evaluate(() => window.scrollY)).toBeGreaterThan(300);
  const after = await topbar.boundingBox();
  expect(Math.abs(after!.y - before!.y)).toBeLessThanOrEqual(1);
  for (const selector of [".px-context-bar", ".px-toolbar", ".px-mobile-health-strip"]) {
    const box = await page.locator(selector).boundingBox();
    expect(box!.y + box!.height).toBeLessThan(0);
  }
  await expect(topbar.getByText("CoinOps")).toBeVisible();
  await expect(topbar.getByText("LIVE", { exact: true })).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath("mobile-logo-fixa-scroll.png") });
  await expect(page.getByLabel("Saúde da operação Live")).toContainText("Executor ONLINE");
  await expect(page.getByLabel("Saúde da operação Live")).toContainText("Binance CONECTADA");
  await expect(page.getByLabel("Saúde da operação Live")).toContainText("Estratégia ATIVA");
  await noSideEffects(page, audit);
});

for (const width of [320, 360, 375, 390, 430, 1440]) test(`performance: drawers e seletor imediato em ${width}px`, async ({ page }, testInfo) => {
  const data = automationOperatorFixture();
  data.operator!.selection = { accountId: ACCOUNT_A, symbol: "ALL" };
  const audit = await mount(page, "live", width, 900, data);
  const timings: Record<string, number> = {};
  for (const name of ["Estratégia", "Ajustes", "Configurações"]) {
    timings[name] = await page.evaluate(async (label) => {
      const trigger = Array.from(document.querySelectorAll<HTMLButtonElement>(".px-toolbar button"))
        .find((button) => button.textContent?.trim() === label)!;
      const start = performance.now();
      trigger.click();
      do {
        await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
      } while (!document.querySelector("dialog[open]") && performance.now() - start < 1_000);
      if (!document.querySelector("dialog[open]")) throw new Error("Drawer structure did not open");
      await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
      return performance.now() - start;
    }, name);
    await expect(page.locator(".px-drawer[open]").last()).toBeVisible();
    expect(timings[name], `${name}: click to visible structure`).toBeLessThan(100);
    await page.getByRole("button", { name: "Fechar", exact: true }).last().click();
  }
  timings.seletor = await page.evaluate(async () => {
    const start = performance.now();
    (document.querySelector(".px-scope-filters .px-account-selector-trigger") as HTMLButtonElement).click();
    await new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
    return performance.now() - start;
  });
  const input = page.locator(".px-scope-filters .px-account-selector-popover input");
  await expect(input).toBeVisible();
  if (width <= 430) expect(await input.evaluate((node) => parseFloat(getComputedStyle(node).fontSize))).toBeGreaterThanOrEqual(16);
  expect(timings.seletor).toBeLessThan(100);
  await input.fill("Conta B");
  await page.locator(".px-scope-filters .px-account-selector-results button").filter({ hasText: "Conta B Demo" }).click();
  await expect(page.locator(".px-scope-filters .px-account-selector-trigger")).toContainText("Conta B Demo");
  expect((await geometry(page)).overflow).toBe(0);
  await expect(page.getByRole("link", { name: "Custos & Operação", exact: true }).first()).toHaveAttribute("href", /account=10000000-0000-4000-8000-000000000002/);
  expect(audit.browserErrors).toEqual([]);
  await testInfo.attach("local-interaction-timings", { body: JSON.stringify({ width, timings, scope: "synthetic component fixture; not production INP" }), contentType: "application/json" });
  console.log(`COINOPS_LOCAL_UI_TIMING ${JSON.stringify({ width, timings })}`);
});

for (const width of [1024, 1440, 1920]) test(`contexto desktop não sobrepõe topo em ${width}px`, async ({ page }) => {
  const audit = await mount(page, "live", width, 900);
  const topbar = await page.locator(".px-topbar").boundingBox();
  const context = await page.locator(".px-context-bar").boundingBox();
  const toolbar = await page.locator(".px-toolbar").boundingBox();
  expect(topbar && context && toolbar).toBeTruthy();
  if (width <= 1450) expect(context!.y).toBeGreaterThanOrEqual(topbar!.y + topbar!.height - 1);
  else {
    expect(context!.y).toBeGreaterThanOrEqual(topbar!.y);
    expect(context!.y + context!.height).toBeLessThanOrEqual(topbar!.y + topbar!.height + 1);
  }
  expect(toolbar!.y).toBeGreaterThanOrEqual(context!.y + context!.height - 1);
  expect((await geometry(page)).overflow).toBe(0);
  await noSideEffects(page, audit);
});

for (const view of views) for (const width of [1440, 390]) {
  test(`${view}: screenshot ${width >= 1024 ? "desktop" : "mobile"} e render sem efeitos colaterais`, async ({ page }, testInfo) => {
    const audit = await mount(page, view, width, width < 1024 ? 844 : 1000);
    await expect(page.getByText(view === "live" || view === "overview" ? "BTC/BRL" : "BTC/USDC", { exact: true }).first()).toBeVisible();
    if (view === "overview") {
      await expect(page.locator(".px-overview-card")).toHaveCount(3);
      await expect(page.locator(".px-kpis")).toHaveCount(0);
      await expect(page.locator(".px-position-table")).toHaveCount(0);
    } else {
      await expect(page.getByRole("tab", { name: "Próximas BUYs (2)", exact: true })).toBeVisible();
      await expect(page.locator(".px-asset-facts > div:last-child").first()).toContainText("Slot #3");
    }
    expect(await geometry(page)).toEqual({ overflow: 0, bodyOverflow: 0, invalidSvg: false, smallText: [] });
    await screenshot(page, testInfo, `automation-${view}-${width}`);
    await noSideEffects(page, audit);
  });
}

test("quatro ambientes sem overflow na matriz mobile e desktop", async ({ page }) => {
  test.setTimeout(120_000);
  for (const view of views) {
    const audit = await mount(page, view, 360);
    for (const width of [360, 390, 430, 1024, 1280, 1440, 1920]) {
      await page.setViewportSize({ width, height: 960 });
      expect(await geometry(page), `${view} em ${width}px`).toEqual({ overflow: 0, bodyOverflow: 0, invalidSvg: false, smallText: [] });
    }
    await noSideEffects(page, audit);
  }
});

for (const width of [360, 390, 430, 1024, 1280, 1440, 1920]) {
  test(`workspace full-width e navegação global em ${width}px`, async ({ page }, testInfo) => {
    const audit = await mount(page, "live", width, width < 761 ? 844 : 1000);
    const content = page.locator(".px-dashboard");
    const layout = await content.boundingBox();
    expect(layout).not.toBeNull();
    const rightMargin = width - (layout!.x + layout!.width);
    expect(layout!.x).toBeGreaterThanOrEqual(width < 761 ? 14 : 16);
    expect(layout!.x).toBeLessThanOrEqual(24);
    expect(rightMargin).toBeGreaterThanOrEqual(width < 761 ? 14 : 16);
    expect(rightMargin).toBeLessThanOrEqual(24);
    await expect(page.getByRole("link", { name: "CoinOps · Automação", exact: true })).toHaveAttribute("href", "/automacao");
    const trigger = page.getByRole("button", { name: "Navegação do CoinOps", exact: true });
    const navigation = page.getByRole("navigation", { name: "Áreas do CoinOps", exact: true });
    const triggerFrame = await trigger.boundingBox();
    expect(triggerFrame!.width).toBeGreaterThanOrEqual(44);
    expect(triggerFrame!.height).toBeGreaterThanOrEqual(44);
    await expect(trigger).toHaveAttribute("aria-expanded", "false");
    await expect(navigation).not.toBeVisible();
    await screenshot(page, testInfo, `workspace-live-${width}`);
    await trigger.click();
    await expect(trigger).toHaveAttribute("aria-expanded", "true");
    await expect(navigation).toBeVisible();
    const links = navigation.getByRole("link");
    await expect(links).toHaveCount(8);
    expect(await links.evaluateAll((elements) => elements.map((element) => element.getAttribute("href"))))
      .toEqual(["/automacao", "/slots", "/plano-crescimento", "/historico", "/relatorios", "/ciclos", "/alertas", "/config"]);
    for (const href of ["automacao", "slots", "plano-crescimento", "historico", "relatorios", "ciclos", "alertas", "config"])
      expect(existsSync(resolve(appRoot, "app", href, "page.tsx")), `Rota real /${href}`).toBe(true);
    const navigationFrame = await navigation.boundingBox();
    const environments = page.getByLabel("Ambientes da Automação", { exact: true });
    const toolbar = page.getByLabel("Ferramentas da Automação", { exact: true });
    expect((await toolbar.boundingBox())!.y).toBeGreaterThanOrEqual(navigationFrame!.y + navigationFrame!.height);
    await expect(environments).toBeVisible();
    await expect(toolbar).toBeVisible();
    await expect(environments.getByRole("link")).toHaveCount(4);
    await expect(toolbar.getByRole("button")).toHaveCount(6);
    await expect(toolbar.getByRole("link")).toHaveCount(1);
    expect(await links.evaluateAll((elements) => elements.every((element) => element.getBoundingClientRect().height >= 44))).toBe(true);
    expect((await geometry(page)).overflow).toBe(0);
    await screenshot(page, testInfo, `workspace-menu-${width}`);
    await links.first().focus();
    await page.keyboard.press("Escape");
    await expect(navigation).not.toBeVisible();
    await expect(trigger).toBeFocused();
    await expect(trigger).toHaveAttribute("aria-expanded", "false");
    await trigger.click();
    await page.getByRole("heading", { name: "Sistema Operacional", exact: true }).click();
    await expect(navigation).not.toBeVisible();
    await trigger.click();
    await links.filter({ hasText: "Automação" }).click();
    await expect(navigation).not.toBeVisible();
    expect((await geometry(page)).overflow).toBe(0);
    await noSideEffects(page, audit);
  });
}

test("ambientes e filtros compartilham faixa central no desktop", async ({ page }, testInfo) => {
  const audit = await mount(page, "live", 1024);
  const environments = page.getByRole("navigation", { name: "Ambientes da Automação" });
  const filters = page.getByLabel("Filtros da operação");
  for (const width of [1024, 1280, 1440, 1920]) {
    await page.setViewportSize({ width, height: 960 });
    const nav = (await environments.boundingBox())!;
    const scope = (await filters.boundingBox())!;
    expect(Math.abs(nav.y + nav.height / 2 - scope.y - scope.height / 2), `${width}px: alinhamento vertical`).toBeLessThan(3);
    expect(Math.abs((nav.x + scope.x + scope.width) / 2 - width / 2), `${width}px: grupo centralizado`).toBeLessThan(3);
    expect(nav.x + nav.width).toBeLessThan(scope.x);
    expect((await geometry(page)).overflow).toBe(0);
    if (width === 1440) await screenshot(page, testInfo, "automation-context-row-desktop");
  }
  await page.setViewportSize({ width: 390, height: 844 });
  const nav = (await environments.boundingBox())!;
  const scope = (await filters.boundingBox())!;
  expect(nav.y + nav.height).toBeLessThanOrEqual(scope.y);
  expect((await geometry(page)).overflow).toBe(0);
  await screenshot(page, testInfo, "automation-context-row-mobile");
  await noSideEffects(page, audit);
});

test("toolbar e detalhes preservam navegação sem submeter ações", async ({ page }, testInfo) => {
  const audit = await mount(page, "live", 390, 844);
  const initialOverflow = await page.evaluate(() => document.documentElement.style.overflow);
  const assertDrawerFrame = async () => {
    const frame = await page.getByRole("dialog").evaluate((dialog) => {
      const rect = dialog.getBoundingClientRect();
      return { left: rect.left, right: rect.right, viewport: document.documentElement.clientWidth,
        overflow: document.documentElement.style.overflow };
    });
    expect(frame.left).toBeGreaterThanOrEqual(0);
    expect(frame.right).toBeLessThanOrEqual(frame.viewport);
    expect(frame.overflow).toBe("hidden");
  };
  const assertScrollRestored = async () => {
    await expect.poll(() => page.evaluate(() => document.documentElement.style.overflow)).toBe(initialOverflow);
  };
  for (const label of [/^Estratégia$/, /^Ajustes$/, /^Configurações$/]) {
    await page.getByRole("button", { name: label }).first().click();
    await expect(page.getByRole("dialog")).toBeVisible();
    await assertDrawerFrame();
    expect((await geometry(page)).overflow).toBe(0);
    await page.getByRole("dialog").getByRole("button", { name: /fechar/i }).click();
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await assertScrollRestored();
  }
  await page.getByLabel("Conta", { exact: true }).selectOption({ index: 1 });
  await page.getByRole("button", { name: /Ver BTC/i }).first().click();
  await expect(page.getByRole("dialog")).toBeVisible();
  const engineSwitchLayout = await page.locator(".px-asset-switch").evaluate((element) => {
    const buttons = Array.from(element.querySelectorAll("button")).map((button) => button.getBoundingClientRect());
    return { display: getComputedStyle(element).display,
      stacked: buttons.length < 2 || buttons[1]!.top >= buttons[0]!.bottom,
      fullWidth: buttons.length === 0 || buttons.every((button) => button.width >= element.getBoundingClientRect().width - 1) };
  });
  expect(engineSwitchLayout).toEqual({ display: "grid", stacked: true, fullWidth: true });
  await screenshot(page, testInfo, "automation-mobile-asset-details");
  await page.getByRole("button", { name: "Ver todos os 25 slots", exact: true }).click();
  await expect(page.getByTestId("premium-slot-row")).toHaveCount(25);
  await page.getByRole("button", { name: "Detalhes do slot 1", exact: true }).click();
  await expect(page.getByRole("dialog")).toContainText("Rafael · BTCBRL · Slot #1");
  await expect(page.getByRole("dialog")).toContainText("synthetic-live-tp-BTC-1");
  await assertDrawerFrame();
  expect((await geometry(page)).overflow).toBe(0);
  await screenshot(page, testInfo, "automation-mobile-slot-details");
  await page.locator(".px-drawer-body").evaluate((element) => { element.scrollTop = element.scrollHeight; });
  const closeButton = page.getByRole("dialog").getByRole("button", { name: /fechar/i });
  await expect(closeButton).toBeVisible();
  const closeFrame = await closeButton.evaluate((button) => {
    const rect = button.getBoundingClientRect();
    return { top: rect.top, bottom: rect.bottom, viewport: document.documentElement.clientHeight };
  });
  expect(closeFrame.top).toBeGreaterThanOrEqual(0);
  expect(closeFrame.bottom).toBeLessThanOrEqual(closeFrame.viewport);
  await closeButton.click();
  await assertScrollRestored();
  for (const label of [/Próximas BUYs/i, /Histórico de operações/i, /^Alertas/]) {
    await page.getByRole("tab", { name: label }).first().click();
    expect((await geometry(page)).overflow).toBe(0);
  }
  await noSideEffects(page, audit);
});

for (const width of [320, 390, 768, 1280]) {
  test(`histórico de operações mantém campos legíveis e sem sobreposição em ${width}px`, async ({ page }, testInfo) => {
    const audit = await mount(page, "live", width, 844, automationOperatorFixture());
    await page.getByLabel("Conta", { exact: true }).selectOption({ index: 1 });
    await page.getByRole("tab", { name: "Histórico de operações" }).click();
    const rows = page.locator(".px-history-row");
    await expect(rows.first()).toBeVisible();
    const layout = await rows.evaluateAll((elements) => elements.map((row) => {
      const parent = row.getBoundingClientRect();
      const cells = [".px-history-identity", ".px-history-kind", ".px-history-amount", ".px-history-status", ".px-history-time"]
        .map((selector) => row.querySelector(selector)!.getBoundingClientRect());
      const within = cells.every((cell) => cell.left >= parent.left - 1 && cell.right <= parent.right + 1);
      const overlaps = cells.some((cell, index) => cells.slice(index + 1).some((other) =>
        cell.left < other.right - 1 && cell.right > other.left + 1 &&
        cell.top < other.bottom - 1 && cell.bottom > other.top + 1));
      return { within, overlaps };
    }));
    expect(layout.length).toBeGreaterThan(0);
    expect(layout.every((row) => row.within && !row.overlaps)).toBe(true);
    await expect(rows.first()).toContainText(/Slot #\d+/);
    await expect(rows.first()).toContainText(/BUY|SELL/);
    expect((await geometry(page)).overflow).toBeLessThanOrEqual(1);
    await rows.first().screenshot({ path: testInfo.outputPath(`operation-history-${width}.png`) });
    await noSideEffects(page, audit);
  });
}

test("rascunhos de estratégia e ajustes sobrevivem ao fechamento e à troca de drawer", async ({ page }) => {
  const audit = await mount(page, "live", 390, 844);
  for (const [buttonLabel, panelLabel, draft] of [
    ["Estratégia", "Estratégia e parâmetros", "12"],
    ["Ajustes", "Ajustes manuais", "35"],
  ]) {
    const trigger = page.getByRole("button", { name: buttonLabel, exact: true });
    await trigger.click();
    const input = page.getByRole("dialog").getByRole("spinbutton", { name: "Valor de demonstração" });
    await input.fill(draft);
    await expect(page.locator(`section[aria-label="${panelLabel}"] input`)).toHaveCount(1);
    await page.keyboard.press("Escape");
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await expect(trigger).toBeFocused();
    await page.getByRole("button", { name: "Simulador", exact: true }).click();
    await expect(page.getByRole("dialog")).toContainText("Simuladores isolados");
    await page.keyboard.press("Escape");
    await trigger.click();
    await expect(input).toHaveValue(draft);
    await expect(page.locator(`section[aria-label="${panelLabel}"] input`)).toHaveCount(1);
    await page.getByRole("dialog").getByRole("button", { name: "Fechar", exact: true }).click();
    await expect(trigger).toBeFocused();
  }
  await noSideEffects(page, audit);
});

test("tabs operacionais seguem Arrow Home End com foco e painel acessíveis", async ({ page }) => {
  const audit = await mount(page, "live", 1440, 1000);
  const tabs = page.getByRole("tablist", { name: "Operações", exact: true }).getByRole("tab");
  const panel = page.getByRole("tabpanel");
  const expectSelected = async (index: number) => {
    await expect(tabs.nth(index)).toBeFocused();
    await expect(tabs.nth(index)).toHaveAttribute("aria-selected", "true");
    await expect(tabs.nth(index)).toHaveAttribute("tabindex", "0");
    await expect(tabs.nth(index)).toHaveAttribute("aria-controls", "px-operations-content");
    await expect(panel).toHaveAttribute("aria-labelledby", (await tabs.nth(index).getAttribute("id"))!);
    await expect(page.getByRole("tab", { selected: true })).toHaveCount(1);
    expect(await tabs.evaluateAll((elements) => elements.filter((element) => element.getAttribute("tabindex") === "0").length)).toBe(1);
  };
  await tabs.first().focus();
  await expectSelected(0);
  await page.keyboard.press("ArrowRight");
  await expectSelected(1);
  await expect(panel).toContainText("RESIDENTE NA BINANCE");
  await page.keyboard.press("End");
  await expectSelected(3);
  await page.keyboard.press("ArrowRight");
  await expectSelected(0);
  await page.keyboard.press("ArrowLeft");
  await expectSelected(3);
  await page.keyboard.press("Home");
  await expectSelected(0);
  await noSideEffects(page, audit);
});

test("ciclo ACTIVE não apresenta LIVE verde quando o executor está sem saúde", async ({ page }) => {
  for (const view of ["live", "overview"] as const) {
    const data = automationPremiumFixture();
    data.livePreparation!.executor.health!.healthy = false;
    data.livePreparation!.executor.gate = "ATTENTION";
    const audit = await mount(page, view, 390, 844, data);
    await expect(page.locator(".px-live")).toHaveText("LIVE · ATENÇÃO");
    await expect(page.locator(".px-live")).not.toHaveClass(/is-live/);
    await expect(page.locator(".px-alert-banner")).toBeVisible();
    await noSideEffects(page, audit);
  }
});

for (const width of [390, 1440]) test(`multi-account: A/B quatro mercados em ${width}px`, async ({ page }, testInfo) => {
  const audit = await mount(page, "live", width, 900, automationOperatorFixture());
  await expect(page.getByRole("navigation", { name: "Ambientes da Automação" }).getByRole("link")).toHaveText(["Real"]);
  const toolbar = page.getByTestId("premium-toolbar");
  for (const label of ["Operações", "Simulador", "Relatórios"]) {
    await expect(toolbar.getByRole("button", { name: label, exact: true })).toHaveCount(0);
    await expect(toolbar.getByRole("link", { name: label, exact: true })).toHaveCount(0);
  }
  expect(await page.locator(".px-market-overview").evaluate((element) =>
    element.parentElement?.firstElementChild === element)).toBe(true);
  await expect(page.locator("[data-engine-id]")).toHaveCount(8);
  await expect(page.locator(".px-market-chart")).toHaveCount(2);
  await expect(page.locator(".px-market-chart h3")).toHaveText(["BTC/USDT", "SOL/USDT"]);
  await expect(page.getByText("Cotações por moeda", { exact: true })).toHaveCount(0);
  await expect(page.locator(".px-account-engine-row")).toHaveCount(8);
  await expect(page.locator(".px-asset")).toHaveCount(0);
  await expect(page.locator(".px-kpis")).toHaveCount(0);
  for (const viewport of [320, 360, 375, 390, 430, 1024, 1440]) {
    await page.setViewportSize({ width: viewport, height: 900 });
    expect((await geometry(page)).overflow).toBe(0);
  }
  await page.setViewportSize({ width, height: 900 });
  await screenshot(page, testInfo, `operator-all-${width}`);
  await page.getByLabel("Conta", { exact: true }).selectOption(ACCOUNT_A);
  await expect(page.locator("[data-engine-id]")).toHaveCount(4);
  await expect(page.locator(".px-market-chart")).toHaveCount(0);
  await expect(page.locator(".px-asset")).toHaveCount(4);
  await page.getByLabel("Mercado", { exact: true }).selectOption("BTCUSDT");
  await expect(page.locator("[data-engine-id]")).toHaveCount(1);
  await expect(page.locator(".px-engine-owner")).toHaveText("Rafael Demo · BTCUSDT");
  await expect(page.locator(".px-kpis")).not.toContainText("R$");
  await page.getByRole("button", { name: "Ver BTC", exact: true }).click();
  await expect(page.getByRole("dialog")).toContainText("BTC/USDT");
  await expect(page.getByTestId("premium-slot-row")).toHaveCount(6);
  await page.getByRole("button", { name: "Análise completa, histórico e detalhes técnicos →" }).click();
  await expect(page.getByLabel("Auditoria do motor nativo")).toContainText("Rafael Demo · REAL · BTCUSDT");
  await expect(page.getByLabel("Auditoria do motor nativo")).toContainText("USDT");
  await expect(page.getByLabel("Auditoria do motor nativo")).not.toContainText("R$");
  await page.getByRole("button", { name: /fechar/i }).click();
  await page.getByLabel("Conta", { exact: true }).selectOption(ACCOUNT_B);
  await page.getByLabel("Mercado", { exact: true }).selectOption("BTCBRL");
  await expect(page.locator("[data-engine-id]")).toHaveCount(1);
  await expect(page.locator(".px-engine-owner")).toHaveText("Conta B Demo · BTCBRL");
  await expect(page.locator(".px-engine-owner")).not.toContainText("Rafael");
  await page.evaluate(() => window.scrollTo(0, 0));
  await screenshot(page, testInfo, `operator-b-btcbrl-${width}`);
  await noSideEffects(page, audit);
});

test("visão Todos pagina motores a cada 10 sem duplicar gráficos de moeda", async ({ page }) => {
  const fixture = automationOperatorFixture();
  const originals = fixture.operator!.engines.slice(0, 4);
  for (let index = 0; index < 4; index++) {
    const engineId = `20000000-0000-4000-8000-${String(100 + index).padStart(12, "0")}`;
    const clone = { ...originals[index], engineId };
    fixture.operator!.engines.push(clone);
    fixture.operator!.engineData[engineId] = fixture.operator!.engineData[originals[index].engineId];
  }
  const audit = await mount(page, "live", 390, 844, fixture);
  await expect(page.locator(".px-market-chart")).toHaveCount(2);
  await expect(page.locator(".px-market-chart h3")).toHaveText(["BTC/USDT", "SOL/USDT"]);
  await expect(page.locator(".px-account-engine-row")).toHaveCount(10);
  const mobileRow = page.locator(".px-account-engine-row").first();
  await expect(mobileRow).toContainText("Rafael Demo · BTC/BRL");
  expect((await mobileRow.boundingBox())?.height ?? Infinity).toBeLessThan(80);
  await page.getByRole("button", { name: /Ver mais motores/ }).click();
  await expect(page.locator(".px-account-engine-row")).toHaveCount(12);
  await page.getByLabel("Conta", { exact: true }).selectOption(ACCOUNT_B);
  await expect(page.locator(".px-market-chart")).toHaveCount(0);
  await expect(page.locator(".px-asset")).toHaveCount(4);
  await noSideEffects(page, audit);
});

test("infraestrutura resume executores em linhas expansíveis no mobile e desktop", async ({ page }) => {
  const base = { action: "SCALE_OUT", binanceWeightCurrent: 2679, binanceWeightAverage: 3190,
    binanceWeightPeak: 4555, binanceLimit: 6000, binancePercent: 75.9,
    cpuPercent: 2.6, ramUsedMb: 180, schedulerBacklog: 0, reconciliationAgeMs: 27000,
    heartbeatAt: AUTOMATION_FIXTURE_NOW, observedAt: AUTOMATION_FIXTURE_NOW, reservedWeight: 0, canAddEngine: false,
    canAddTwoEngineAccount: false, warningsMuted: true, alerts: [] };
  const audit = await mount(page, "live", 320, 844, automationOperatorFixture(), { shards: [
    { ...base, id: "executor-01", state: "CAPACITY_LIMIT", egressIp: "46.101.104.48",
      accountCount: 4, engineCount: 7 },
    { ...base, id: "executor-02", state: "WARNING", egressIp: "192.0.2.2",
      accountCount: 2, engineCount: 2, canAddEngine: true, warningsMuted: false },
  ] });
  await expect(page.locator(".px-capacity-shard")).toHaveCount(2);
  for (const width of [320, 360, 390, 430]) {
    await page.setViewportSize({ width, height: 844 });
    await expect(page.locator(".px-capacity-details").first()).toBeHidden();
    await expect(page.locator(".px-capacity-details").last()).toBeHidden();
    expect((await page.locator(".px-capacity-shard").first().boundingBox())?.height ?? Infinity).toBeLessThan(100);
    expect((await geometry(page)).overflow).toBe(0);
  }
  await page.locator("#infra-executor-01 .px-capacity-expand").click();
  await expect(page.locator("#infra-details-executor-01")).toBeVisible();
  await expect(page.locator("#infra-details-executor-02")).toBeHidden();
  await page.keyboard.press("Escape");
  await page.locator("#infra-executor-02 .px-capacity-expand").click();
  await expect(page.locator("#infra-details-executor-01")).toBeHidden();
  await expect(page.locator("#infra-details-executor-02")).toBeVisible();
  await page.setViewportSize({ width: 1440, height: 900 });
  await expect(page.locator("#infra-details-executor-01")).toBeHidden();
  await expect(page.locator("#infra-details-executor-02")).toBeVisible();
  await page.getByRole("dialog").getByRole("button", { name: "Fechar", exact: true }).click();
  await expect(page.locator(".px-capacity-details").first()).toBeHidden();
  await expect(page.locator(".px-capacity-details").last()).toBeHidden();
  const infrastructure = await page.locator("#coinops-infrastructure").boundingBox();
  const market = await page.locator(".px-market-chart").first().boundingBox();
  expect(infrastructure?.height).toBe(market?.height);
  await noSideEffects(page, audit);
});

test("capacity admission exposes exact math and reserve without overflow or live actions", async ({ page }, testInfo) => {
  const admission = { code: "CAPACITY_OK", reason: "SUSTAINED_HEADROOM_AVAILABLE", projected_weight: 3300,
    projected_percent: 55, admission_limit_weight: 3900, recovery_headroom_weight: 2100,
    remaining_weight: 600, observed_weight: 2400, sustained_weight:2400, reserved_weight: 0, incremental_weight: 900,
    pressure_phase: "TRANSIENT_SPIKE", additional_engines: 1, healthy_seconds: 600,
    telemetry: { weight_samples: 15, minimum_weight_samples: 15, observed_at: AUTOMATION_FIXTURE_NOW,
      weight_observed_at: AUTOMATION_FIXTURE_NOW, heartbeat_at: AUTOMATION_FIXTURE_NOW,
      timing: "FRESH", decision_matches_sample: true },
    policy: { version: "capacity-v3-20260930",reopen_ratio:.60,reopen_healthy_seconds:600,
      minimum_weight_samples: 15, telemetry_max_age_seconds: 120,
      binance_limit: 6000, admission_ratio: .65, recovery_ratio: .35, incremental_weight: 900,
      incremental_source: "CONSERVATIVE_UNCALIBRATED", peak_hold_minutes: 15 } };
  const shard = { id: "executor-02", state: "OBSERVE", action: "NONE", binanceWeightCurrent: 2100,
    binanceWeightAverage: 2400, binanceWeightPeak: 5100, binanceLimit: 6000, binancePercent: 40,
    cpuPercent: 2.5, ramUsedMb: 149, schedulerBacklog: 0, reconciliationAgeMs: 26000,
    egressIp: "192.0.2.2", heartbeatAt: AUTOMATION_FIXTURE_NOW, reservedWeight: 0,
    accountCount: 6, engineCount: 6, canAddEngine: true, canAddTwoEngineAccount: false,
    warningsMuted: false, alerts: [], admission, dualEngineAdmission: { ...admission,
      code: "CAPACITY_REQUIRED", reason: "SUSTAINED_PROJECTION_ABOVE_ADMISSION_LIMIT",
      projected_weight: 4200, projected_percent: 70, incremental_weight: 1800, additional_engines: 0 } };
  const audit = await mount(page, "live", 320, 844, automationOperatorFixture(), { shards: [shard] });
  // Todos exposes capacity inspectors without treating OBSERVE as a fault.
  await page.locator("#infra-executor-02 .px-capacity-expand").click();
  const details = page.locator("#infra-details-executor-02");
  await expect(page.locator("#infra-executor-02 .px-capacity-heading")).toContainText("OBSERVE");
  await expect(details).toContainText("+1 motor: SIM — pressão sustentada 40.0%, projeção 55.0%");
  await expect(details).toContainText("+2 motores: NÃO — pressão sustentada 40.0%, projeção 70.0%");
  await expect(details).toContainText("2400 sustentado (média de 15 min) + 0 reservado + 900 estimado = 3300 / 3900 permitido");
  await expect(details).toContainText("reabre após 10 min até 60%");
  await expect(details).toContainText("OBSERVE é monitoramento");
  await expect(details).toContainText("2100 weight/min, descontada uma única vez");
  await expect(details).toContainText("ainda não é p95 medido");
  await expect(details).toContainText("Amostras Binance 15/15");
  await expect(details).toContainText("Admissão exige 15 amostras reais");
  await expect(details).toContainText("600s de estabilidade");
  for (const width of [320, 1280]) {
    await page.setViewportSize({ width, height: 900 });
    await expect(details).toBeVisible();
    expect((await geometry(page)).overflow).toBe(0);
  }
  await screenshot(page, testInfo, "capacity-canonical-admission");
  await noSideEffects(page, audit);
});

test("executor tem texto legível e linha inteira clicável por mouse toque e teclado", async ({ page }, testInfo) => {
  const shard = { id: "executor-01", state: "HEALTHY", action: "NONE", accountCount: 4, engineCount: 7,
    observedAt: AUTOMATION_FIXTURE_NOW, heartbeatAt: AUTOMATION_FIXTURE_NOW, alerts: [],
    canAddEngine: true, canAddTwoEngineAccount: false, binanceWeightCurrent: 1800,
    binanceWeightAverage: 1800, binanceWeightPeak: 2400, binanceLimit: 6000,
    reservedWeight: 0, egressIp: "192.0.2.1" };
  const audit = await mount(page, "live", 1920, 1080, automationOperatorFixture(), { shards: [shard] });
  const summary = page.locator("#infra-executor-01 .px-capacity-summary");
  const details = page.locator("#infra-details-executor-01");
  for (const width of [1920, 1280, 390, 320]) {
    await page.setViewportSize({ width, height: 900 });
    const typography = await summary.locator("strong").evaluate((element) => ({
      size: parseFloat(getComputedStyle(element).fontSize),
      clipped: element.scrollWidth > element.clientWidth + 1,
    }));
    expect(typography.size).toBe(13);
    expect(typography.clipped).toBe(false);
    const row = await summary.boundingBox();
    const card = await page.locator("#infra-executor-01").boundingBox();
    expect(row?.width).toBe(card?.width);
    expect(row?.height ?? 0).toBeGreaterThanOrEqual(40);
    const originalTop = await page.locator(".px-overview-top").boundingBox();
    // Click the name itself, not only the old chevron target.
    await summary.locator("strong").click();
    await expect(details).toBeVisible();
    await expect(summary).toHaveAttribute("aria-expanded", "true");
    await expect(summary).toHaveAttribute("aria-controls", "infra-details-executor-01");
    await expect(summary).toHaveAttribute("aria-haspopup", "dialog");
    await expect(page.getByRole("dialog")).toHaveAccessibleName("Executor 01 · HEALTHY");
    expect(await page.locator(".px-overview-top").boundingBox()).toEqual(originalTop);
    expect(await summary.locator("button, a, input").count()).toBe(0);
    await page.keyboard.press("Escape");
    await expect(details).toBeHidden();
    await expect(summary).toBeFocused();
    await summary.press("Enter");
    await expect(details).toBeVisible();
    await page.getByRole("dialog").getByRole("button", { name: "Fechar", exact: true }).click();
    await expect(summary).toBeFocused();
    // Availability text is also inside the same clickable target.
    await summary.locator(".px-capacity-availability").click();
    await expect(details).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(details).toBeHidden();
    expect((await geometry(page)).overflow).toBe(0);
    if (width === 1920 || width === 390) await screenshot(page, testInfo, `executor-readable-${width}`);
  }
  await noSideEffects(page, audit);
});

test("healthy executor with a forming admission window explains temporary denial without a full-capacity claim", async ({ page }) => {
  const admission = { code: "CAPACITY_UNKNOWN", reason: "CAPACITY_TELEMETRY_MISSING_OR_STALE",
    projected_weight: 1572, projected_percent: 26.2, admission_limit_weight: 3900,
    recovery_headroom_weight: 2100, remaining_weight: 2328, observed_weight: 672,
    sustained_weight: 672, reserved_weight: 0, incremental_weight: 900, pressure_phase: "UNKNOWN", additional_engines: 0,
    telemetry: { weight_samples: 14, minimum_weight_samples: 15, observed_at: AUTOMATION_FIXTURE_NOW,
      weight_observed_at: AUTOMATION_FIXTURE_NOW, heartbeat_at: AUTOMATION_FIXTURE_NOW,
      timing: "FRESH", decision_matches_sample: true },
    policy: { version: "capacity-v3-20260930", reopen_ratio: .60, reopen_healthy_seconds: 600,
      minimum_weight_samples: 15, telemetry_max_age_seconds: 120, binance_limit: 6000,
      admission_ratio: .65, recovery_ratio: .35, incremental_weight: 900,
      incremental_source: "CONSERVATIVE_UNCALIBRATED", peak_hold_minutes: 15 } };
  const shard = { id: "executor-03", state: "HEALTHY", action: "NONE", accountCount: 1, engineCount: 2,
    observedAt: AUTOMATION_FIXTURE_NOW, heartbeatAt: AUTOMATION_FIXTURE_NOW, alerts: [],
    canAddEngine: false, canAddTwoEngineAccount: false, binanceWeightCurrent: 667,
    binanceWeightAverage: 672, binanceWeightPeak: 720, binanceLimit: 6000, binancePercent: 11.2,
    cpuPercent: 1, ramUsedMb: 136, schedulerBacklog: 0, reconciliationAgeMs: 24000,
    reservedWeight: 0, egressIp: "192.0.2.3", warningsMuted: false, admission, dualEngineAdmission: admission };
  const audit = await mount(page, "live", 390, 844, automationOperatorFixture(), { shards: [shard] });
  const badge = page.locator("#infra-executor-03 .px-capacity-availability");
  await expect(badge).toHaveText("+1 NÃO");
  await expect(badge).toHaveAttribute("title", /validação da telemetria\/janela pendente; 14\/15 amostras reais/);
  await badge.click();
  const details = page.locator("#infra-details-executor-03");
  await expect(details).toContainText("Amostras Binance 14/15 · janela em formação");
  await expect(details).toContainText("600s de estabilidade");
  await expect(details).not.toContainText("Sem espaço");
  await expect(details).not.toContainText("Capacidade atingida");
  for (const width of [390, 1440]) {
    await page.setViewportSize({ width, height: 900 });
    expect((await geometry(page)).overflow).toBe(0);
    await expect(badge).toHaveText("+1 NÃO");
  }
  await noSideEffects(page, audit);
});

test("desktop inicial alinha seletores, mostra espaço disponível e reúne monitoramento à direita", async ({ page }, testInfo) => {
  const shard = { id: "executor-01", state: "HEALTHY", action: "OBSERVE",
    binanceWeightCurrent: 642, binanceWeightAverage: 654, binanceWeightPeak: 748,
    binanceLimit: 6000, binancePercent: 12.5, egressIp: "192.0.2.10",
    cpuPercent: 0.7, ramUsedMb: 111, schedulerBacklog: 0, reconciliationAgeMs: 26000,
    heartbeatAt: AUTOMATION_FIXTURE_NOW, observedAt: AUTOMATION_FIXTURE_NOW, reservedWeight: 0, accountCount: 2,
    engineCount: 2, canAddEngine: true, canAddTwoEngineAccount: true,
    admissionReason: "HEALTHY", warningsMuted: false, alerts: [] };
  const audit = await mount(page, "live", 1920, 1080, automationOperatorFixture(), { shards: [shard] }, null, {
    status: "HEALTHY", checkedAt: AUTOMATION_FIXTURE_NOW, activeCriticalAlerts: 0,
    engines: { healthy: 13, recovering: 0, blocked: 0, stale: 0 },
    executors: { healthy: 2, total: 2 }, lastIncident: null, autoRecoveries24h: 0,
  });
  const context = page.locator(".px-context-bar");
  await expect(context.getByRole("navigation", { name: "Ambientes da Automação" })).toBeVisible();
  await expect(context.getByRole("navigation", { name: "Ferramentas da Automação" })).toBeVisible();
  const environments = await context.locator(".px-environments").boundingBox();
  const toolbar = await context.locator(".px-toolbar").boundingBox();
  expect(Math.abs((environments?.y ?? 0) - (toolbar?.y ?? 100))).toBeLessThan(10);
  expect(toolbar?.x ?? 0).toBeGreaterThan((environments?.x ?? 0) + (environments?.width ?? 0));
  const quotes = await page.locator(".px-market-overview").boundingBox();
  expect(Math.abs((quotes?.x ?? 0) * 2 + (quotes?.width ?? 0) - 1920)).toBeLessThan(4);
  await expect(page.locator(".px-market-chart h3")).toHaveText(["BTC/USDT", "BINANCE", "SOL/USDT"]);
  await expect(page.locator(".px-capacity-shard")).toHaveCount(1);
  await expect(page.locator(".px-capacity-availability")).toHaveText("+1 SIM");
  await expect(page.getByText("Atualizando confirmação dos executores…", { exact: false })).toHaveCount(0);
  for (const width of [1280, 1440, 1920]) {
    await page.setViewportSize({ width, height: 1080 });
    const account = await page.getByRole("button", { name: "Conta", exact: true }).boundingBox();
    const market = await page.getByLabel("Mercado", { exact: true }).boundingBox();
    expect(account?.height).toBe(market?.height);
    expect(account?.width).toBe(market?.width);
    expect(account?.y).toBe(market?.y);
    const quotes = await page.locator(".px-market-overview").boundingBox();
    const monitoring = await page.locator(".px-overview-status").boundingBox();
    const infrastructure = await page.locator("#coinops-infrastructure").boundingBox();
    const coin = await page.locator(".px-market-chart").first().boundingBox();
    expect(monitoring?.x ?? 0).toBeGreaterThan((quotes?.x ?? 0) + (quotes?.width ?? 0));
    expect(monitoring?.y).toBe(quotes?.y);
    expect(Math.abs((monitoring?.height ?? 0) - (coin?.height ?? 0))).toBeLessThan(5);
    expect(Math.abs((monitoring?.width ?? 0) - (coin?.width ?? 0))).toBeLessThan(8);
    expect(infrastructure?.y).toBe(coin?.y);
    expect(Math.abs((infrastructure?.height ?? 0) - (coin?.height ?? 0))).toBeLessThan(2);
    expect(Math.abs((infrastructure?.width ?? 0) - (coin?.width ?? 0))).toBeLessThan(8);
    expect((await geometry(page)).overflow).toBe(0);
  }
  await expect(page.getByRole("complementary", { name: "Monitoramento operacional" }).getByRole("region", { name: "Watchdog CoinOps" })).toContainText("HEALTHY");
  expect((await geometry(page)).overflow).toBe(0);
  await screenshot(page, testInfo, "desktop-unified-topbar");
  await noSideEffects(page, audit);
});

test("desktop inicial prioriza falha à esquerda e mantém detalhes e mobile acessíveis", async ({ page }, testInfo) => {
  const healthy = { id: "executor-01", state: "HEALTHY", action: "NONE", accountCount: 4, engineCount: 7,
    observedAt: AUTOMATION_FIXTURE_NOW, heartbeatAt: AUTOMATION_FIXTURE_NOW, alerts: [],
    binanceWeightCurrent: 1800, binanceWeightAverage: 1800, binanceWeightPeak: 2400, binanceLimit: 6000,
    binancePercent: 30, cpuPercent: 2, ramUsedMb: 150, schedulerBacklog: 0, reconciliationAgeMs: 20000,
    egressIp: "192.0.2.1", reservedWeight: 0, canAddEngine: true, canAddTwoEngineAccount: true };
  const audit = await mount(page, "live", 1440, 900, automationOperatorFixture(), { shards: [healthy,
    { ...healthy, id: "executor-02", state: "OFFLINE", heartbeatAt: null, accountCount: 6, engineCount: 6 },
  ] });
  await expect(page.locator(".px-capacity-shard")).toHaveCount(2);
  await expect(page.locator(".px-capacity-shard").first()).toHaveAttribute("id", "infra-executor-02");
  await expect(page.locator("#infra-executor-02")).toContainText("OFFLINE");
  const executor = await page.locator("#coinops-infrastructure").boundingBox();
  const coin = await page.locator(".px-market-chart").first().boundingBox();
  expect(executor?.y).toBe(coin?.y);
  expect(executor?.height).toBe(coin?.height);
  expect(Math.abs((executor?.width ?? 0) - (coin?.width ?? 0))).toBeLessThan(8);
  await expect(page.locator(".px-watchdog")).toHaveAttribute("data-status", "INDISPONÍVEL");
  await screenshot(page, testInfo, "desktop-attention-only");
  await page.locator("#infra-executor-02 .px-capacity-expand").click();
  await expect(page.locator("#infra-details-executor-02")).toBeVisible();
  for (const width of [320, 390, 1024]) {
    await page.setViewportSize({ width, height: 900 });
    expect((await geometry(page)).overflow).toBe(0);
    await expect(page.locator("#infra-details-executor-02")).toBeVisible();
  }
  await page.keyboard.press("Escape");
  const topBeforeWatchdog = await page.locator(".px-overview-top").boundingBox();
  const watchdogButton = page.locator(".px-watchdog-summary");
  await watchdogButton.click();
  await expect(page.getByRole("dialog", { name: "Watchdog · INDISPONÍVEL", exact: true })).toBeVisible();
  await expect(page.locator(".px-watchdog-details")).toContainText("indisponível");
  expect(await page.locator(".px-overview-top").boundingBox()).toEqual(topBeforeWatchdog);
  await page.getByRole("dialog").getByRole("button", { name: "Fechar", exact: true }).click();
  await expect(watchdogButton).toBeFocused();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await noSideEffects(page, audit);
});

test("desktop inicial não oculta telemetria ausente nem transforma OBSERVE em falha", async ({ page }) => {
  const base = { action: "NONE", observedAt: AUTOMATION_FIXTURE_NOW, heartbeatAt: AUTOMATION_FIXTURE_NOW,
    accountCount: 0, engineCount: 0, alerts: [], canAddEngine: true, canAddTwoEngineAccount: false };
  const audit = await mount(page, "live", 1440, 900, automationOperatorFixture(), { shards: [
    { ...base, id: "executor-03", state: "OBSERVE" },
    { ...base, id: "executor-04", state: "HEALTHY", observedAt: null },
  ] });
  await expect(page.locator("#infra-executor-03")).toHaveCount(1);
  await expect(page.locator(".px-capacity-shard")).toHaveCount(2);
  await expect(page.locator(".px-capacity-shard").first()).toHaveAttribute("id", "infra-executor-04");
  await expect(page.locator("#infra-executor-04 .px-capacity-availability")).toHaveText("Verificar");
  expect((await geometry(page)).overflow).toBe(0);
  await noSideEffects(page, audit);
});

test("home compacta limita cinco executores e trinta contas por lote", async ({ page }, testInfo) => {
  const data = automationOperatorFixture();
  for (let index = 3; index <= 31; index++) data.operator!.accounts.push({
    id: `10000000-0000-4000-8000-${String(index).padStart(12, "0")}`,
    displayName: `Conta ${index} Nome longo de demonstração`, status: "ACTIVE", killSwitch: false,
  });
  const base = { state: "HEALTHY", action: "NONE", accountCount: 0, engineCount: 0,
    observedAt: AUTOMATION_FIXTURE_NOW, heartbeatAt: AUTOMATION_FIXTURE_NOW, alerts: [],
    canAddEngine: false, canAddTwoEngineAccount: false };
  const shards = Array.from({ length: 8 }, (_, index) => ({ ...base, id: `executor-0${index + 1}` }));
  shards[7].state = "OFFLINE";
  const audit = await mount(page, "live", 1920, 1080, data, { shards });
  await expect(page.locator(".px-capacity-shard")).toHaveCount(5);
  await expect(page.locator(".px-capacity-shard").first()).toHaveAttribute("id", "infra-executor-08");
  await expect(page.locator(".px-account-grid--list .px-account-card")).toHaveCount(30);
  for (const [width, columns] of [[1920, 10], [1440, 8], [760, 4], [390, 2], [320, 2]]) {
    await page.setViewportSize({ width, height: 1080 });
    const layout = await page.locator(".px-account-grid--list").evaluate((element) =>
      getComputedStyle(element).gridTemplateColumns.split(" ").length);
    expect(layout).toBe(columns);
    expect((await geometry(page)).overflow).toBe(0);
    const clipped = await page.locator(".px-account-card").evaluateAll((cards) => cards.flatMap((card) =>
      Array.from(card.querySelectorAll("strong, .px-badge, .px-account-counts")))
      .filter((element) => element.scrollWidth > element.clientWidth + 1).length);
    expect(clipped).toBe(0);
    if (width === 390 || width === 1920) await screenshot(page, testInfo, `compact-home-${width}`);
  }
  await page.getByRole("button", { name: "Ver mais contas (1 restantes)" }).click();
  await expect(page.locator(".px-account-grid--list .px-account-card")).toHaveCount(31);
  await noSideEffects(page, audit);
});

for (const width of [390, 1440]) test(`indicadores financeiros somente dentro da conta em ${width}px`, async ({ page }, testInfo) => {
  const audit = await mount(page, "live", width, 900, automationOperatorFixture());
  const balanceReads = () => page.evaluate(() =>
    (window as unknown as { __fixtureReads: string[] }).__fixtureReads.filter((url) => url.startsWith("/api/coinops-live-balances")));
  await expect(page.locator(".px-kpis")).toHaveCount(0);
  await expect(page.locator(".px-account-card")).toHaveCount(2);
  expect(await balanceReads()).toEqual([]);
  await page.getByRole("button", { name: "Conta", exact: true }).click();
  await page.getByRole("option").filter({ hasText: "Rafael Demo" }).click();
  const metrics = page.locator(".px-kpis .px-metric");
  await expect(metrics).toHaveCount(5);
  await expect(metrics.locator(":scope > span")).toHaveText([
    "Saldo livre · Binance", "Capital em posições", "P&L realizado · acumulado", "Exposição total", "Limites por conta / moeda",
  ]);
  expect(await balanceReads()).toEqual([`/api/coinops-live-balances?account=${ACCOUNT_A}&funding=1`]);
  await page.getByLabel("Mercado", { exact: true }).selectOption("BTCUSDT");
  await expect(page.locator(".px-kpis")).toContainText("USDT");
  await expect(page.locator(".px-kpis")).not.toContainText("R$");
  await page.getByRole("button", { name: "Conta", exact: true }).click();
  await page.getByRole("option", { name: "Todos", exact: true }).click();
  await expect(page.locator(".px-kpis")).toHaveCount(0);
  expect((await balanceReads()).some((url) => url.includes("account=ALL"))).toBe(false);
  expect((await geometry(page)).overflow).toBe(0);
  await screenshot(page, testInfo, `home-account-only-metrics-${width}`);
  await noSideEffects(page, audit);
});

for (const width of [390, 1440]) test(`saldo da operação completa e mensagem sem ordens em ${width}px`, async ({ page }, testInfo) => {
  const data = automationOperatorFixture();
  const affected = data.operator!.engines.find((engine) => engine.accountId === ACCOUNT_A && engine.symbol === "SOLBRL")!;
  affected.alerts = [{ code: "COINOPS_LIVE_QUOTE_BALANCE_INSUFFICIENT", severity: "WARNING", at: AUTOMATION_FIXTURE_NOW }];
  affected.health = { healthy: false, tone: "attention", label: "AGUARDANDO SALDO", reason: "Saldo Spot insuficiente." };
  const summary: FundingSummary = { accountId: ACCOUNT_A, accountName: "Rafael Demo", currency: "BRL", engineCount: 2,
    slotCount: 50, status: "SHORTFALL", observedAt: AUTOMATION_FIXTURE_NOW, ledgerTarget: 725, pending: 20,
    configuredCap: 725, positionCost: 50, buyReserved: 25, spotFree: 170, spotLocked: 25,
    cashRequired: 670, deficit: 500, coverage: 245, bnbFree: 0.00000988, bnbStatus: "LOW", issues: [] };
  const funding = { balances: [{ accountId: ACCOUNT_A, currency: "BRL", free: 170, locked: 25, observedAt: AUTOMATION_FIXTURE_NOW }],
    unavailable: 0, funding: [summary] };
  const audit = await mount(page, "live", width, 900, data, null, null, null, null, funding);
  await expect(page.getByTestId("account-funding-card")).toHaveCount(0);
  await page.getByRole("button", { name: "Verificar saldo completo · Rafael Demo", exact: true }).click();
  const card = page.getByTestId("account-funding-card");
  await expect(card).toContainText("FALTA SALDO SPOT");
  await expect(card).toContainText("R$ 670,00");
  await expect(card).toContainText("R$ 500,00");
  await expect(card).toContainText("2 motor(es) · 50 slots");
  await expect(card).toContainText("Reserva BNB Spot abaixo");
  const reads = () => page.evaluate(() => (window as unknown as { __fixtureReads: string[] }).__fixtureReads
    .filter((url) => url.startsWith("/api/coinops-live-balances")));
  expect(await reads()).toEqual([`/api/coinops-live-balances?account=${ACCOUNT_A}&funding=1`]);
  await page.getByLabel("Mercado", { exact: true }).selectOption("BTCBRL");
  await expect(card).toContainText("2 motor(es) · 50 slots");
  expect(await reads()).toHaveLength(1);
  await page.getByRole("button", { name: "Ver detalhes e mensagem para o cliente" }).click();
  const dialog = page.getByRole("dialog", { name: "Rafael Demo · saldo da operação completa" });
  await expect(dialog).toBeVisible();
  await expect(dialog).toContainText("Aportes pendentes · ainda não aplicados");
  await expect(dialog).toContainText("Posições já financiadas · custo de entrada");
  await expect(dialog).toContainText("Leitura pontual e não atômica");
  await expect(dialog.getByLabel("Mensagem para o cliente BRL")).toHaveValue(/Faltam 500,00 BRL/);
  await page.evaluate(() => Object.defineProperty(navigator, "clipboard", { configurable: true,
    value: { writeText: async (value: string) => { (window as unknown as { __copiedFunding: string }).__copiedFunding = value; } } }));
  await dialog.getByRole("button", { name: "Copiar mensagem para o cliente" }).click();
  await expect(dialog).toContainText("Mensagem copiada. Nenhuma mensagem foi enviada.");
  const touchHeights = await dialog.getByRole("button").evaluateAll((buttons) => buttons.map((button) => button.getBoundingClientRect().height));
  expect(Math.min(...touchHeights)).toBeGreaterThanOrEqual(44);
  expect((await geometry(page)).overflow).toBe(0);
  await screenshot(page, testInfo, `full-account-funding-${width}`);
  await dialog.getByRole("button", { name: "Fechar", exact: true }).click();
  await expect(dialog).not.toBeVisible();
  await noSideEffects(page, audit);
});

test("saldo completo incompleto nunca apresenta zero nem afirma cobertura", async ({ page }) => {
  const data = automationOperatorFixture();
  data.operator!.selection = { accountId: ACCOUNT_A, symbol: "ALL" };
  const incomplete: FundingSummary = { accountId: ACCOUNT_A, accountName: "Rafael Demo", currency: "USDT", engineCount: 2,
    slotCount: 50, status: "INCOMPLETE", observedAt: AUTOMATION_FIXTURE_NOW, ledgerTarget: null, pending: null,
    configuredCap: null, positionCost: null, buyReserved: null, spotFree: null, spotLocked: null,
    cashRequired: null, deficit: null, coverage: null, bnbFree: null, bnbStatus: "UNKNOWN", issues: ["SPOT_STALE_OR_UNAVAILABLE"] };
  const audit = await mount(page, "live", 390, 900, data, null, null, null, null, { balances: [], unavailable: 1, funding: [incomplete] });
  await expect(page.getByTestId("account-funding-card")).toContainText("VERIFICAÇÃO INCOMPLETA");
  await expect(page.getByTestId("account-funding-card")).not.toContainText("0,00 USDT");
  await page.getByRole("button", { name: "Ver detalhes e mensagem para o cliente" }).click();
  const dialog = page.getByRole("dialog", { name: "Rafael Demo · saldo da operação completa" });
  await expect(dialog).toContainText("não é possível afirmar cobertura nem déficit total");
  await expect(dialog.getByLabel("Mensagem para o cliente USDT")).toHaveValue(/incompleta/);
  expect((await geometry(page)).overflow).toBe(0);
  await noSideEffects(page, audit);
});

test("saldo completo expirado não copia um valor como confirmação atual", async ({ page }) => {
  const data = automationOperatorFixture();
  data.operator!.selection = { accountId: ACCOUNT_A, symbol: "ALL" };
  const covered: FundingSummary = { accountId: ACCOUNT_A, accountName: "Rafael Demo", currency: "BRL", engineCount: 2,
    slotCount: 50, status: "COVERED", observedAt: AUTOMATION_FIXTURE_NOW, ledgerTarget: 725, pending: 0,
    configuredCap: 725, positionCost: 50, buyReserved: 25, spotFree: 650, spotLocked: 25,
    cashRequired: 650, deficit: 0, coverage: 725, bnbFree: 0.001, bnbStatus: "AVAILABLE", issues: [] };
  const audit = await mount(page, "live", 390, 900, data, null, null, null, null, { balances: [], unavailable: 0, funding: [covered] });
  await page.getByRole("button", { name: "Ver detalhes e mensagem para o cliente" }).click();
  const dialog = page.getByRole("dialog", { name: "Rafael Demo · saldo da operação completa" });
  await page.clock.setFixedTime(new Date(Date.parse(AUTOMATION_FIXTURE_NOW) + 31_000));
  await page.evaluate(() => Object.defineProperty(navigator, "clipboard", { configurable: true,
    value: { writeText: async () => { (window as unknown as { __fundingCopyAttempts: number }).__fundingCopyAttempts = 1; } } }));
  await dialog.getByRole("button", { name: "Copiar mensagem para o cliente" }).click();
  await expect(dialog).toContainText("A leitura expirou. Atualize antes de copiar um valor de reposição.");
  expect(await page.evaluate(() => (window as unknown as { __fundingCopyAttempts?: number }).__fundingCopyAttempts ?? 0)).toBe(0);
  await noSideEffects(page, audit);
});

for (const width of [390, 1440]) test(`aviso de saldo reconhecido aparece somente na conta em ${width}px`, async ({ page }, testInfo) => {
  const data = automationOperatorFixture();
  const affected = data.operator!.engines.find((engine) => engine.accountId === ACCOUNT_A && engine.symbol === "SOLBRL")!;
  const bnbHold = width === 390;
  affected.alerts = [{ code: bnbHold ? "COINOPS_LIVE_BNB_FEE_RESERVE_MISSING" : "COINOPS_LIVE_QUOTE_BALANCE_INSUFFICIENT",
    severity: "WARNING", at: AUTOMATION_FIXTURE_NOW }];
  affected.health = { healthy: false, tone: "attention", label: bnbHold ? "AGUARDANDO BNB" : "AGUARDANDO SALDO",
    reason: bnbHold ? "A reserva de BNB para taxas está abaixo do mínimo." : "O saldo Spot em BRL está abaixo do necessário para a próxima compra." };
  affected.activeIssueCount = 1;
  data.operator!.engines = [affected]; data.operator!.accounts = data.operator!.accounts.filter((account) => account.id === ACCOUNT_A);
  const audit = await mount(page, "live", width, 900, data, null, null, null, null, { balances: [], funding: [], unavailable: 1 });
  const ack = page.getByRole("button", { name: "Já avisei a pessoa · ocultar aviso · Rafael Demo · SOLBRL", exact: true });
  await expect(page.locator(".px-alert-banner")).toContainText(affected.health.label);
  await expect(ack).toBeVisible();
  await ack.click();
  await expect(page.locator(".px-alert-banner")).toHaveCount(0);
  await expect(page.getByText("Aviso conhecido", { exact: true })).toHaveCount(0);
  await expect(page.locator(".px-live")).not.toContainText("ATENÇÃO");
  await expect(page.locator(".px-account-card .px-badge")).toHaveText("OPERACIONAL");
  await page.locator(".px-account-card").click();
  await expect(page.locator(".px-alert-banner")).toContainText(affected.health.label);
  await expect(page.getByText("Aviso reconhecido neste navegador.", { exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "Reexibir aviso no início", exact: true })).toBeVisible();
  await screenshot(page, testInfo, `funding-awareness-${width}`);
  expect((await geometry(page)).overflow).toBe(0);
  await noSideEffects(page, audit);
  const same = await mount(page, "live", width, 900, data, null, null, null, null, { balances: [], funding: [], unavailable: 1 });
  await expect(page.locator(".px-alert-banner")).toHaveCount(0);
  await page.locator(".px-account-card").click();
  await page.getByRole("button", { name: "Reexibir aviso no início", exact: true }).click();
  await expect(ack).toBeVisible();
  await ack.click();
  affected.alerts[0].at = new Date(Date.parse(AUTOMATION_FIXTURE_NOW) + 60_000).toISOString();
  const next = await mount(page, "live", width, 900, data, null, null, null, null, { balances: [], funding: [], unavailable: 1 });
  await expect(ack).toBeVisible();
  await noSideEffects(page, same); await noSideEffects(page, next);
});

test("ciente do saldo nunca oculta incidente crítico ou leitura desconhecida", async ({ page }) => {
  const data = automationOperatorFixture();
  const affected = data.operator!.engines.find((engine) => engine.accountId === ACCOUNT_A && engine.symbol === "SOLBRL")!;
  affected.alerts = [{ code: "COINOPS_LIVE_QUOTE_BALANCE_INSUFFICIENT", severity: "WARNING", at: AUTOMATION_FIXTURE_NOW },
    { code: "COINOPS_LIVE_SUBMISSION_OUTCOME_UNKNOWN", severity: "CRITICAL", at: AUTOMATION_FIXTURE_NOW }];
  affected.health = { healthy: false, tone: "error", label: "REVISAR LIVE", reason: "COINOPS_LIVE_SUBMISSION_OUTCOME_UNKNOWN" };
  affected.activeIssueCount = 2;
  data.operator!.engines = [affected];
  const audit = await mount(page, "live", 390, 900, data, null, null, null, null, { balances: [], funding: [], unavailable: 1 });
  await page.getByRole("button", { name: "Já avisei a pessoa · ocultar aviso · Rafael Demo · SOLBRL", exact: true }).click();
  await expect(page.locator(".px-alert-banner")).toContainText("COINOPS_LIVE_SUBMISSION_OUTCOME_UNKNOWN");
  await expect(page.locator(".px-live")).toContainText("ATENÇÃO");
  await noSideEffects(page, audit);
  affected.alerts = [{ code: "COINOPS_LIVE_BNB_FEE_BALANCE_UNAVAILABLE", severity: "WARNING", at: AUTOMATION_FIXTURE_NOW }];
  affected.health.reason = "COINOPS_LIVE_BNB_FEE_BALANCE_UNAVAILABLE"; affected.activeIssueCount = 1;
  const read = await mount(page, "live", 390, 900, data, null, null, null, null, { balances: [], funding: [], unavailable: 1 });
  await expect(page.getByRole("button", { name: /Já avisei a pessoa/ })).toHaveCount(0);
  await expect(page.locator(".px-alert-banner")).toContainText("COINOPS_LIVE_BNB_FEE_BALANCE_UNAVAILABLE");
  await noSideEffects(page, read);
});

for (const width of [390, 1440]) test(`pausa protegida oculta conta na Home mas conserva seletor e posições ${width}px`, async ({ page }, testInfo) => {
  const data = automationOperatorFixture();
  data.operator!.engines = data.operator!.engines.filter((engine) => engine.currency === "BRL");
  const hidden = data.operator!.engines.filter((engine) => engine.accountId === ACCOUNT_A);
  data.operator!.engines.filter((engine) => engine.accountId === ACCOUNT_B).forEach((engine) => {
    engine.health = { healthy: true, tone: "ok", label: "OPERACIONAL", reason: "Fixture protegida." };
    engine.exposure = 20; engine.cap = 275; engine.status = "ACTIVE"; engine.killSwitch = false;
  });
  hidden.forEach((engine) => { engine.status = "PAUSED"; engine.killSwitch = true; engine.entryPauseProtected = true;
    engine.health = { healthy: false, tone: "ok", label: "PAUSADO · POSIÇÕES PROTEGIDAS", reason: "TPs reconciliados." };
    engine.alerts = [{ code: "COINOPS_LIVE_QUOTE_BALANCE_INSUFFICIENT", severity: "WARNING", at: AUTOMATION_FIXTURE_NOW }];
    engine.activeIssueCount = 1;
  });
  data.operator!.accountHomePreferences = [{ accountId: ACCOUNT_A, hidden: true, updatedAt: AUTOMATION_FIXTURE_NOW }];
  const snapshot = { accountId: ACCOUNT_A, hidden: true, canHide: true, engines: hidden.map((engine) => ({
    engineId: engine.engineId, symbol: engine.symbol, executorShardId: engine.executorShardId ?? "executor-02",
    runId: engine.cycleId, runStatus: "PAUSED" })) };
  const audit = await mount(page, "live", width, 900, data, null, null, null, null,
    { balances: [], funding: [], unavailable: 1 }, { snapshot });
  await expect(page.locator(".px-account-card").filter({ hasText: "Rafael Demo" })).toHaveCount(0);
  await expect(page.locator(".px-alert-banner")).toHaveCount(0);
  await expect(page.getByRole("status", { name: "Avisos de saldo conhecidos" })).toHaveCount(0);
  await expect(page.locator(".px-live")).toHaveText("LIVE");
  await page.getByRole("button", { name: "Conta", exact: true }).click();
  const option = page.getByRole("option").filter({ hasText: "Rafael Demo" });
  await expect(option).toContainText("Compras pausadas"); await option.click();
  const panel = page.getByRole("region", { name: "Pausa e visibilidade · Rafael Demo" });
  await expect(panel).toContainText("Novas compras pausadas");
  await expect(page.locator(".px-asset").first()).toContainText("PAUSADO");
  await expect(page.getByText("Capital em posições", { exact: true })).toBeVisible();
  await expect(page.locator(".px-live")).toHaveText("COMPRAS PAUSADAS");
  await panel.getByRole("button", { name: "Reexibir na tela inicial · sem retomar compras" }).click();
  await expect(panel).toContainText("Isso não retoma novas compras");
  const shown = await page.evaluate(() => (window as unknown as { __fixturePauseCommands: Array<Record<string, unknown>> }).__fixturePauseCommands);
  expect(shown.map(({ requestId, ...command }) => {
    expect(requestId).toMatch(/^[0-9a-f-]{36}$/i); return command;
  })).toEqual([{ action: "SHOW", accountId: ACCOUNT_A }]);
  expect((await geometry(page)).overflow).toBe(0); await screenshot(page, testInfo, `account-paused-hidden-${width}`);
  await noSideEffects(page, audit);
});

test("pausa oculta nunca esconde TP sem proteção, ownership ambíguo ou leitura stale", async ({ page }) => {
  for (const reason of ["TP ausente", "COINOPS_LIVE_SUBMISSION_OUTCOME_UNKNOWN", "Reconciliação stale"]) {
    const data = automationOperatorFixture();
    data.operator!.engines = data.operator!.engines.filter((engine) => engine.accountId === ACCOUNT_A && engine.symbol === "SOLBRL");
    const engine = data.operator!.engines[0]; engine.status = "PAUSED"; engine.killSwitch = true; engine.entryPauseProtected = false;
    engine.health = { healthy: false, tone: "error", label: "REVISAR LIVE", reason }; engine.activeIssueCount = 1;
    data.operator!.accountHomePreferences = [{ accountId: ACCOUNT_A, hidden: true, updatedAt: AUTOMATION_FIXTURE_NOW }];
    const audit = await mount(page, "live", 390, 900, data);
    await expect(page.locator(".px-account-card").filter({ hasText: "Rafael Demo" })).toBeVisible();
    await expect(page.locator(".px-alert-banner")).toContainText(reason);
    await expect(page.locator(".px-live")).toContainText("ATENÇÃO"); await noSideEffects(page, audit);
  }
});

for (const width of [390, 1440]) test(`pausar conta confirma antes de chamadas sequenciais e só oculta ao final ${width}px`, async ({ page }) => {
  const data = automationOperatorFixture();
  data.operator!.engines = data.operator!.engines.filter((engine) => engine.accountId === ACCOUNT_A && engine.currency === "BRL");
  const snapshot = { accountId: ACCOUNT_A, hidden: false, canHide: false, engines: data.operator!.engines.map((engine, index) => ({
    engineId: engine.engineId, symbol: "SOLBRL", executorShardId: index ? "executor-03" : "executor-02",
    runId: engine.cycleId, runStatus: "ACTIVE" })) };
  const audit = await mount(page, "live", width, 900, data, null, null, null, null,
    { balances: [], funding: [], unavailable: 1 }, { snapshot });
  await page.getByRole("button", { name: "Conta", exact: true }).click();
  await page.getByRole("option").filter({ hasText: "Rafael Demo" }).click();
  const button = page.getByRole("button", { name: "Pausar novas compras e ocultar da tela inicial", exact: true });
  expect(await page.evaluate(() => (window as unknown as { __fixtureReads: string[] }).__fixtureReads
    .filter((url) => url.startsWith("/api/coinops-account-pause")))).toEqual([]);
  page.once("dialog", dialog => dialog.dismiss()); await button.click();
  expect(await page.evaluate(() => (window as unknown as { __fixturePauseCommands: unknown[] }).__fixturePauseCommands)).toEqual([]);
  page.once("dialog", dialog => dialog.accept());
  // Same event turn double-click: the synchronous in-flight guard fences the
  // second dispatch before React has rendered the disabled button.
  await page.evaluate(() => { const target = Array.from(document.querySelectorAll<HTMLButtonElement>("button"))
    .find((item) => item.textContent === "Pausar novas compras e ocultar da tela inicial")!;
    target.click(); target.click(); });
  await expect(page.getByRole("region", { name: "Pausa e visibilidade · Rafael Demo" })).toContainText("Conta oculta da tela inicial");
  const commands = await page.evaluate(() => (window as unknown as { __fixturePauseCommands: Array<Record<string, unknown>> }).__fixturePauseCommands);
  expect(new Set(commands.map((command) => command.requestId)).size).toBe(commands.length);
  expect(commands.map(({ requestId, ...command }) => {
    expect(requestId).toMatch(/^[0-9a-f-]{36}$/i); return command;
  })).toEqual([...snapshot.engines.map((engine) => ({ action: "PAUSE_ENGINE", accountId: ACCOUNT_A,
    engineId: engine.engineId, runId: engine.runId })), { action: "HIDE_PAUSED", accountId: ACCOUNT_A,
    expectedEngineIds: snapshot.engines.map((engine) => engine.engineId) }]);
  expect(await page.evaluate(() => (window as unknown as { __fixturePauseMaxInFlight: number }).__fixturePauseMaxInFlight)).toBe(1);
  await noSideEffects(page, audit);
});

test("pausa parcial ou motor sem run não oculta nem tenta repetir operação financeira", async ({ page }) => {
  for (const missingRun of [false, true]) {
    const data = automationOperatorFixture();
    data.operator!.engines = data.operator!.engines.filter((engine) => engine.accountId === ACCOUNT_A && engine.currency === "BRL");
    const snapshot = { accountId: ACCOUNT_A, hidden: false, canHide: false, engines: data.operator!.engines.map((engine, index) => ({
      engineId: engine.engineId, symbol: engine.symbol, executorShardId: "executor-02",
      runId: missingRun && index === 1 ? null : engine.cycleId, runStatus: missingRun && index === 1 ? null : "ACTIVE" })) };
    const audit = await mount(page, "live", 390, 900, data, null, null, null, null,
      { balances: [], funding: [], unavailable: 1 }, { snapshot, failEngineId: snapshot.engines[1].engineId });
    await page.getByRole("button", { name: "Conta", exact: true }).click();
    await page.getByRole("option").filter({ hasText: "Rafael Demo" }).click();
    page.once("dialog", dialog => dialog.accept());
    await page.getByRole("button", { name: "Pausar novas compras e ocultar da tela inicial", exact: true }).click();
    await expect(page.getByRole("alert")).toContainText("Pausa e ocultação não confirmadas");
    const commands = await page.evaluate(() => (window as unknown as { __fixturePauseCommands: Array<{ action: string }> }).__fixturePauseCommands);
    expect(commands).toHaveLength(missingRun ? 0 : 2);
    expect(commands.some((command) => command.action === "HIDE_PAUSED")).toBe(false);
    await noSideEffects(page, audit);
  }
});

test("Home com todos os motores pausados não inventa operação ativa nem perde observação do executor", async ({ page }) => {
  const data = automationOperatorFixture();
  data.operator!.accounts = data.operator!.accounts.filter((account) => account.id === ACCOUNT_A);
  data.operator!.engines = data.operator!.engines.filter((engine) => engine.accountId === ACCOUNT_A && engine.currency === "BRL");
  data.operator!.engines.forEach((engine) => { engine.status = "PAUSED"; engine.killSwitch = true; engine.entryPauseProtected = true;
    engine.health = { healthy: false, tone: "ok", label: "PAUSADO · POSIÇÕES PROTEGIDAS", reason: "TPs reconciliados." };
    const scoped = data.operator!.engineData[engine.engineId];
    if (scoped.livePreparation?.executor) scoped.livePreparation.executor = { ...scoped.livePreparation.executor,
      gate: "LIVE_EXECUTOR_PROTECTED", health: { ...scoped.livePreparation.executor.health!, healthy: true,
        binance_connectivity: "OK", kill_switch: true } };
  });
  data.operator!.accountHomePreferences = [{ accountId: ACCOUNT_A, hidden: true, updatedAt: AUTOMATION_FIXTURE_NOW }];
  const audit = await mount(page, "live", 390, 900, data);
  await expect(page.locator(".px-account-card")).toHaveCount(0);
  await expect(page.locator(".px-alert-banner")).toHaveCount(0);
  await expect(page.locator(".px-live")).toHaveText("COMPRAS PAUSADAS");
  await expect(page.getByRole("region", { name: "Sistema operacional", exact: true })).toContainText("PAUSADA");
  await expect(page.getByLabel("Saúde da operação Live")).toContainText("Executor ONLINE");
  await page.getByRole("button", { name: "Conta", exact: true }).click();
  await expect(page.getByRole("option").filter({ hasText: "Rafael Demo" })).toBeVisible();
  await noSideEffects(page, audit);
});

test("conta saudável oculta infraestrutura mas falha continua visível", async ({ page }) => {
  const data = automationOperatorFixture();
  // The fixture's USDT engines are deliberately in monitoring; healthy case uses its healthy BRL account.
  data.operator!.engines = data.operator!.engines.filter((engine) => engine.currency === "BRL");
  const healthy = { id: "executor-01", state: "HEALTHY", action: "NONE", accountCount: 4, engineCount: 7,
    observedAt: AUTOMATION_FIXTURE_NOW, heartbeatAt: AUTOMATION_FIXTURE_NOW, alerts: [],
    canAddEngine: true, canAddTwoEngineAccount: false };
  const watchdog = { status: "HEALTHY", checkedAt: AUTOMATION_FIXTURE_NOW, activeCriticalAlerts: 0,
    engines: { healthy: 8, recovering: 0, blocked: 0, stale: 0 }, executors: { healthy: 1, total: 1 },
    lastIncident: null, autoRecoveries24h: 0 };
  for (const width of [390, 1440]) {
    const audit = await mount(page, "live", width, 900, data, { shards: [healthy] }, null, watchdog);
    await page.getByRole("button", { name: "Conta", exact: true }).click();
    await page.getByRole("option").filter({ hasText: "Rafael Demo" }).click();
    await expect(page.locator(".px-capacity-shard")).toHaveCount(0);
    await expect(page.getByRole("region", { name: "Watchdog CoinOps" })).toHaveCount(0);
    await expect(page.getByRole("region", { name: "Sistema operacional", exact: true })).toHaveCount(0);
    await expect(page.getByText("Saldo livre · Binance", { exact: true })).toBeVisible();
    expect((await geometry(page)).overflow).toBe(0);
    await noSideEffects(page, audit);
  }
  const audit = await mount(page, "live", 390, 900, data, {
    shards: [{ ...healthy, state: "OFFLINE", heartbeatAt: null }],
  }, null, { ...watchdog, status: "BLOCKED_SAFE" });
  await page.getByRole("button", { name: "Conta", exact: true }).click();
  await page.getByRole("option").filter({ hasText: "Rafael Demo" }).click();
  await expect(page.locator(".px-capacity-shard")).toContainText("OFFLINE");
  await expect(page.getByRole("region", { name: "Watchdog CoinOps" })).toContainText("BLOCKED_SAFE");
  await noSideEffects(page, audit);
});

test("multi-account: Todos nunca seleciona mutação e troca de conta descarta preview/rascunho", async ({ page }) => {
  const audit = await mount(page, "live", 390, 844, automationOperatorFixture());
  await page.getByRole("button", { name: "Estratégia", exact: true }).first().click();
  await expect(page.getByRole("dialog")).toContainText("Selecione uma conta e um mercado específicos");
  await expect(page.getByRole("dialog").getByLabel("Valor de demonstração")).toHaveCount(0);
  await page.getByRole("button", { name: /fechar/i }).click();
  await page.getByLabel("Conta", { exact: true }).selectOption(ACCOUNT_A);
  await page.getByLabel("Mercado", { exact: true }).selectOption("BTCBRL");
  await page.getByRole("button", { name: "Estratégia", exact: true }).first().click();
  await page.getByRole("dialog").getByLabel("Estratégia e parâmetros", { exact: true }).getByLabel("Valor de demonstração").fill("77");
  await page.getByRole("button", { name: /fechar/i }).click();
  await page.getByLabel("Conta", { exact: true }).selectOption(ACCOUNT_B);
  await page.getByLabel("Mercado", { exact: true }).selectOption("BTCBRL");
  await page.getByRole("button", { name: "Estratégia", exact: true }).first().click();
  await expect(page.getByRole("dialog").getByLabel("Estratégia e parâmetros", { exact: true }).getByLabel("Valor de demonstração")).toHaveValue("1");
  await noSideEffects(page, audit);
});

test("onboarding é explícito, sem secrets nem PASS inventado e não executa no render", async ({ page }) => {
  const audit = await mount(page, "live", 390, 844, automationOperatorFixture());
  await page.getByRole("button", { name: "Abrir menu da conta", exact: true }).click();
  await page.getByRole("button", { name: "Contas e onboarding", exact: true }).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog).toContainText("46.101.104.48");
  await expect(dialog).toContainText("PENDING");
  await expect(dialog.locator('input[type="password"],input[type="checkbox"]')).toHaveCount(0);
  await dialog.locator("summary").filter({ hasText: "Preparar nova conta/motor inativo" }).click();
  await expect(dialog.getByRole("button", { name: "Salvar rascunho inativo" })).toBeVisible();
  await expect(dialog).toContainText("kill switch ON");
  expect((await geometry(page)).overflow).toBe(0);
  await noSideEffects(page, audit);
});
