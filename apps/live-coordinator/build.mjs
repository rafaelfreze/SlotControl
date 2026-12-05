import { createRequire } from "node:module";
import { execFileSync } from "node:child_process";
import { readFile, writeFile, mkdir, readdir } from "node:fs/promises";
import { resolve, dirname, posix } from "node:path";
import { fileURLToPath } from "node:url";
import { sha256, bundlePath } from "./src/bundle-integrity.mjs";

const ALLOWED = ["apps/web/lib/execution/", "apps/web/lib/supabase/", "apps/web/lib/coinops-watchdog/",
  "apps/web/lib/coinops-coordinator/", "apps/web/lib/coinops-observability/"];
const EXT = ["", ".ts", ".mjs", ".js", "/index.ts", "/index.mjs", "/index.js"];
const PUBLIC_FILE = /\.(?:ts|mjs|js)$/;
const checked = path => {
  if (typeof path !== "string" || path.includes("\\") || path.startsWith("/")
    || path.split("/").some(p => !p || p.startsWith("."))
    || !ALLOWED.some(prefix => path.startsWith(prefix)) || !PUBLIC_FILE.test(path)
    || /(?:^|\/)(?:node_modules|\.git|\.env|vault|credentials|test-results)(?:\/|$)/.test(path)
    || /\.(?:test|spec)\./.test(path)) throw Error("COORDINATOR_SOURCE_DENIED");
  return path;
};
const emittedPath = path => `canonical/${path.replace(/\.(?:ts|js)$/, ".mjs")}`;

/** Minimal frozen npm graph from the existing app lock. Never copies private
 * config, node_modules, Next, scripts or a second manually-maintained version. */
export function runtimeLock(appLock, externals) {
  if (appLock.lockfileVersion !== 3 || !appLock.packages) throw Error("COORDINATOR_LOCK_INVALID");
  const packages = {}, dependencies = {};
  function find(name, from = "") {
    let current = from;
    for (;;) {
      const candidate = `${current ? `${current}/` : ""}node_modules/${name}`;
      if (appLock.packages[candidate]) return candidate;
      const at = current.lastIndexOf("/node_modules/");
      if (at >= 0) current = current.slice(0, at);
      else if (current) current = ""; else throw Error("COORDINATOR_LOCK_DEPENDENCY_MISSING");
    }
  }
  function include(key) {
    if (packages[key]) return;
    const source = appLock.packages[key];
    if (!source || source.link || !source.version || !source.integrity
      || typeof source.resolved !== "string" || !source.resolved.startsWith("https://registry.npmjs.org/")
      || /node_modules\/(?:next|react|typescript)(?:\/|$)/.test(key)) throw Error("COORDINATOR_LOCK_PACKAGE_DENIED");
    packages[key] = structuredClone(source);
    delete packages[key].dev; delete packages[key].devOptional;
    for (const name of Object.keys({ ...source.dependencies, ...source.optionalDependencies })) include(find(name, key));
    for (const name of Object.keys(source.peerDependencies ?? {})) {
      if (source.peerDependenciesMeta?.[name]?.optional !== true) include(find(name, key));
    }
  }
  for (const name of [...externals].sort()) {
    if (name !== "@supabase/supabase-js") throw Error("COORDINATOR_EXTERNAL_DENIED");
    const key = find(name); dependencies[name] = appLock.packages[key].version; include(key);
  }
  const pkg = { name: "coinops-live-coordinator-runtime", version: "0.1.0", private: true, type: "module",
    engines: { node: ">=24 <25" }, scripts: { start: "node runtime/src/runner.mjs --run" }, dependencies };
  return { packageJson: pkg, packageLock: { name: pkg.name, version: pkg.version, lockfileVersion: 3, requires: true,
    packages: { "": { name: pkg.name, version: pkg.version, dependencies, engines: pkg.engines },
      ...Object.fromEntries(Object.entries(packages).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)) } } };
}

export async function buildPublicBundle({ repositoryRoot, entry, output, revision, workingTree = false, sources,
  sourceOverrides, runtimeSources, appLock, ts, nodeVersion = process.version }) {
  if (!/^[a-f0-9]{40}$/.test(revision ?? "") || !/^v24\./.test(nodeVersion)) throw Error("COORDINATOR_BUILD_TARGET_INVALID");
  checked(entry);
  const entries = await readdir(output).catch(error => error.code === "ENOENT" ? [] : Promise.reject(error));
  if (entries.length) throw Error("COORDINATOR_OUTPUT_NOT_EMPTY");
  const read = async path => {
    checked(path);
    if (sourceOverrides?.has(path)) {
      if (!workingTree) throw Error("COORDINATOR_SOURCE_OVERRIDE_NOT_COMMITTED");
      return sourceOverrides.get(path);
    }
    if (sources) { if (!sources.has(path)) throw Error("COORDINATOR_SOURCE_MISSING"); return sources.get(path); }
    if (workingTree) return readFile(bundlePath(repositoryRoot, path), "utf8");
    return execFileSync("git", ["show", `${revision}:${path}`], { cwd: repositoryRoot, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
  };
  const files = new Map(), externals = new Set(), emitted = new Set(); let totalSourceBytes = 0;
  async function dependency(specifier, from) {
    if (specifier === "server-only") { files.set("canonical/server-only.mjs", Buffer.from("export {};\n")); return "canonical/server-only.mjs"; }
    if (specifier === "next" || specifier.startsWith("next/")) throw Error("COORDINATOR_NEXT_FRAMEWORK_FORBIDDEN");
    if (specifier.startsWith("node:")) {
      const privateSessionIo = from === "apps/web/lib/coinops-coordinator/scoped-auth-session.ts"
        && ["node:fs", "node:fs/promises", "node:path"].includes(specifier);
      if (!privateSessionIo && !["node:crypto", "node:async_hooks", "node:net", "node:util", "node:timers/promises"].includes(specifier))
        throw Error("COORDINATOR_NODE_IMPORT_DENIED");
      return null;
    }
    if (!specifier.startsWith(".") && !specifier.startsWith("@/")) {
      if (specifier !== "@supabase/supabase-js") throw Error("COORDINATOR_EXTERNAL_DENIED");
      externals.add(specifier); return null;
    }
    const base = specifier.startsWith("@/") ? `apps/web/${specifier.slice(2)}` : posix.join(posix.dirname(from), specifier);
    if (base.startsWith("../")) throw Error("COORDINATOR_SOURCE_DENIED");
    for (const suffix of EXT) {
      const candidate = base + suffix;
      if (!PUBLIC_FILE.test(candidate)) continue;
      try { await read(candidate); await visit(candidate); return emittedPath(candidate); }
      catch (error) {
        if (["COORDINATOR_SOURCE_MISSING", "ENOENT"].includes(error.code ?? error.message)
          || error.status === 128) continue;
        throw error;
      }
    }
    throw Error("COORDINATOR_DEPENDENCY_UNRESOLVED");
  }
  async function visit(path) {
    if (emitted.has(path)) return; emitted.add(path);
    if (emitted.size > 256) throw Error("COORDINATOR_GRAPH_TOO_LARGE");
    const raw = await read(path); totalSourceBytes += Buffer.byteLength(raw);
    if (totalSourceBytes > 10_000_000) throw Error("COORDINATOR_GRAPH_TOO_LARGE");
    const transformed = path.endsWith(".ts") ? ts.transpileModule(raw, { compilerOptions: {
      module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022, sourceMap: false, removeComments: false,
    }, fileName: path }).outputText : raw;
    const ast = ts.createSourceFile(path, transformed, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS), imports = [];
    function scan(node) {
      if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier) imports.push(node.moduleSpecifier);
      if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
        if (node.arguments.length !== 1 || !ts.isStringLiteral(node.arguments[0])) throw Error("COORDINATOR_DYNAMIC_IMPORT_DENIED");
        imports.push(node.arguments[0]);
      }
      if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === "require")
        throw Error("COORDINATOR_REQUIRE_DENIED");
      ts.forEachChild(node, scan);
    }
    scan(ast); const replacements = [];
    for (const literal of imports) {
      if (!ts.isStringLiteral(literal)) throw Error("COORDINATOR_IMPORT_INVALID");
      const target = await dependency(literal.text, path);
      if (target) {
        let relative = posix.relative(posix.dirname(emittedPath(path)), target);
        if (!relative.startsWith(".")) relative = `./${relative}`;
        replacements.push({ start: literal.getStart(ast), end: literal.end, text: JSON.stringify(relative) });
      }
    }
    let code = transformed;
    for (const item of replacements.sort((a, b) => b.start - a.start)) code = code.slice(0, item.start) + item.text + code.slice(item.end);
    files.set(emittedPath(path), Buffer.from(code));
  }
  await visit(entry);
  const runtimeDirectory = resolve(repositoryRoot, "apps/live-coordinator/src");
  const runtimeNames = runtimeSources ? [...runtimeSources.keys()]
    : workingTree ? (await readdir(runtimeDirectory)).filter(name => name.endsWith(".mjs"))
      : execFileSync("git", ["ls-tree", "-r", "--name-only", revision, "apps/live-coordinator/src"],
        { cwd: repositoryRoot, encoding: "utf8" }).trim().split(/\r?\n/).filter(Boolean)
        .map(path => path.slice("apps/live-coordinator/src/".length));
  if (!runtimeNames.includes("runner.mjs") || runtimeNames.some(name => !/^[a-z0-9-]+\.mjs$/.test(name)))
    throw Error("COORDINATOR_RUNTIME_SOURCE_INVALID");
  for (const name of runtimeNames.sort()) files.set(`runtime/src/${name}`, runtimeSources ? runtimeSources.get(name)
    : workingTree ? await readFile(resolve(runtimeDirectory, name))
      : execFileSync("git", ["show", `${revision}:apps/live-coordinator/src/${name}`],
        { cwd: repositoryRoot, stdio: ["ignore", "pipe", "ignore"] }));
  const lock = runtimeLock(appLock, externals);
  files.set("package.json", Buffer.from(JSON.stringify(lock.packageJson, null, 2) + "\n"));
  files.set("package-lock.json", Buffer.from(JSON.stringify(lock.packageLock, null, 2) + "\n"));
  await mkdir(output, { recursive: true });
  const manifest = { protocol: 1, revision, source_status: workingTree ? "WORKING_TREE" : "COMMITTED",
    node_version: nodeVersion, entry: emittedPath(entry), source_modules: emitted.size, source_bytes: totalSourceBytes,
    files: [...files].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([path, bytes]) => ({ path, bytes: bytes.length, sha256: sha256(bytes) })) };
  for (const [path, bytes] of files) { const target = bundlePath(output, path); await mkdir(dirname(target), { recursive: true }); await writeFile(target, bytes); }
  const bytes = JSON.stringify(manifest, null, 2) + "\n"; await writeFile(resolve(output, "bundle-manifest.json"), bytes);
  return { manifest, manifestSha256: sha256(bytes), bytes: manifest.files.reduce((sum, item) => sum + item.bytes, 0) };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const args = process.argv.slice(2), options = {};
    for (let i = 0; i < args.length; i++) {
      if (args[i] === "--working-tree" && !options.workingTree) options.workingTree = true;
      else if (["--entry", "--out", "--revision", "--node-version"].includes(args[i]) && args[i + 1] && !options[args[i].slice(2)]) options[args[i].slice(2)] = args[++i];
      else throw Error("COORDINATOR_ARGUMENT_INVALID");
    }
    if (!options.entry || !options.out || !options.revision) throw Error("COORDINATOR_ARGUMENT_INVALID");
    const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
    const require = createRequire(resolve(root, "apps/web/package.json")), ts = require("typescript");
    const appLock = JSON.parse(options.workingTree ? await readFile(resolve(root, "apps/web/package-lock.json"), "utf8")
      : execFileSync("git", ["show", `${options.revision}:apps/web/package-lock.json`], { cwd: root, encoding: "utf8" }));
    const fleet = JSON.parse(options.workingTree ? await readFile(resolve(root, "apps/live-executor/deploy/fleet-release.json"), "utf8")
      : execFileSync("git", ["show", `${options.revision}:apps/live-executor/deploy/fleet-release.json`], { cwd: root, encoding: "utf8" }));
    const result = await buildPublicBundle({ repositoryRoot: root, entry: options.entry, output: resolve(options.out),
      revision: options.revision, workingTree: options.workingTree === true, appLock, ts,
      nodeVersion: options["node-version"] ?? fleet.node_version });
    process.stdout.write(JSON.stringify({ status: "BUNDLE_CREATED", revision: options.revision,
      source_status: result.manifest.source_status, manifest_sha256: result.manifestSha256,
      files: result.manifest.files.length, bytes: result.bytes }) + "\n");
  } catch { process.stderr.write("COORDINATOR_BUILD_FAILED\n"); process.exitCode = 1; }
}
