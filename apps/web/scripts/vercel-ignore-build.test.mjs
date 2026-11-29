import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { after, test } from "node:test";
import { classifyChanges, decideBuild, OPERATIONAL_DOCUMENTS } from "./vercel-ignore-build.mjs";

const diff = changes => changes.flatMap(([status, file]) => [status, file]).join("\0") + "\0";
const documents = OPERATIONAL_DOCUMENTS.map(file => ["M", file]);

test("only explicitly reviewed operational documents may skip", () => {
  const result = classifyChanges(diff(documents));
  assert.equal(result.ignore, true);
  assert.equal(result.changedFiles, documents.length);
  assert.equal(new Set(OPERATIONAL_DOCUMENTS).size, OPERATIONAL_DOCUMENTS.length);
  assert.ok(OPERATIONAL_DOCUMENTS.every(file => file.endsWith(".md") && !file.includes("*")));
});

for (const file of ["src/app/page.tsx", "package.json", "package-lock.json", "vercel.json", "next.config.ts", "apps/live-executor/src/index.ts", "vendor/package.tgz", "docs/brand/demo.json", "docs/help-center/runtime.md", "src/content/training.md", "docs/new-unreviewed-runbook.md", "supabase/migrations/change.sql"]) {
  test(`mixed change still builds: ${file}`, () => {
    assert.equal(classifyChanges(diff([...documents, ["M", file]])).ignore, false);
  });
}

for (const status of ["D", "T", "R100", "C100", "U", "?"]) {
  test(`non-add/modify status builds: ${status}`, () => {
    assert.equal(classifyChanges(diff([[status, "AGENTS.md"]])).ignore, false);
  });
}

test("new reviewed documents can skip; arbitrary Markdown cannot", () => {
  assert.equal(classifyChanges(diff([["A", "AGENTS.md"]])).ignore, true);
  assert.equal(classifyChanges(diff([["A", "docs/not-reviewed.md"]])).ignore, false);
});

test("invalid/empty/NUL-incomplete diffs build", () => {
  for (const value of ["", "M\0", "M\0AGENTS.md", "M\0AGENTS.md\0M\0", null]) {
    assert.equal(classifyChanges(value).ignore, false);
  }
  assert.equal(classifyChanges(diff([["M", "AGENTS.md\nother.ts"]])).ignore, false);
});

const fixture = mkdtempSync(join(tmpdir(), "onplay-vercel-ignore-test-"));
const hooks = join(fixture, "empty-hooks"); mkdirSync(hooks);
const git = args => execFileSync("git", ["-c", "user.name=OnPlay Offline Test", "-c", "user.email=offline@example.invalid", "-c", "commit.gpgsign=false", "-c", `core.hooksPath=${hooks}`, ...args], { cwd: fixture, encoding: "utf8", windowsHide: true, stdio: ["ignore", "pipe", "pipe"] }).trim();
const put = (file, contents) => { mkdirSync(dirname(join(fixture, file)), { recursive: true }); writeFileSync(join(fixture, file), contents); };
const commit = () => { git(["add", "--all"]); git(["commit", "-m", "offline fixture"]); return git(["rev-parse", "HEAD"]); };
git(["init", "-b", "main"]);
git(["config", "core.autocrlf", "false"]);
put("AGENTS.md", "Operational instructions\n"); put("src/app.ts", "export const value = 1;\n");
const initial = commit();
put("src/app.ts", "export const value = 2;\n"); const runtime = commit();
put("AGENTS.md", "Updated operational instructions\n"); const current = commit();
const env = { VERCEL: "1", VERCEL_GIT_PROVIDER: "github", VERCEL_GIT_PREVIOUS_SHA: runtime, VERCEL_GIT_COMMIT_SHA: current };

after(() => {
  assert.equal(dirname(resolve(fixture)), resolve(tmpdir()));
  assert.ok(basename(fixture).startsWith("onplay-vercel-ignore-test-"));
  rmSync(fixture, { recursive: true, force: true });
});

test("real Git range skips docs-only since the successful deployment", () => {
  assert.equal(decideBuild({ cwd: fixture, env }).ignore, true);
});

test("runtime change followed by docs still builds when runtime was never deployed", () => {
  assert.equal(decideBuild({ cwd: fixture, env: { ...env, VERCEL_GIT_PREVIOUS_SHA: initial } }).ignore, false);
});

test("nested application roots inspect repository-wide build inputs", () => {
  const nested = join(fixture, "apps", "web"); mkdirSync(nested, { recursive: true });
  assert.equal(decideBuild({ cwd: nested, env }).ignore, true);
  assert.equal(decideBuild({ cwd: nested, env: { ...env, VERCEL_GIT_PREVIOUS_SHA: initial } }).ignore, false);
});

test("missing/invalid metadata and first branch deployment build without inspecting Git", () => {
  for (const patch of [{ VERCEL: undefined }, { VERCEL_GIT_PROVIDER: "other" }, { VERCEL_GIT_PREVIOUS_SHA: "" }, { VERCEL_GIT_PREVIOUS_SHA: "HEAD^" }, { VERCEL_GIT_PREVIOUS_SHA: "0".repeat(40) }, { VERCEL_GIT_COMMIT_SHA: "HEAD;echo invalid" }]) {
    assert.equal(decideBuild({ env: { ...env, ...patch }, runGit: () => { throw Error("must not execute"); } }).ignore, false);
  }
});

test("same-commit manual redeploy and explicit force build are preserved", () => {
  assert.equal(decideBuild({ cwd: fixture, env: { ...env, VERCEL_GIT_PREVIOUS_SHA: current } }).ignore, false);
  assert.equal(decideBuild({ cwd: fixture, env: { ...env, ONPLAY_FORCE_VERCEL_BUILD: "1" } }).ignore, false);
});

test("unavailable shallow-history base and checkout mismatch build", () => {
  assert.equal(decideBuild({ cwd: fixture, env: { ...env, VERCEL_GIT_PREVIOUS_SHA: "f".repeat(40) } }).ignore, false);
  assert.equal(decideBuild({ cwd: fixture, env: { ...env, VERCEL_GIT_COMMIT_SHA: initial } }).ignore, false);
});

test("divergent previous deployment builds", () => {
  git(["checkout", "-b", "divergent", initial]); put("separate.txt", "unrelated\n"); const divergent = commit(); git(["checkout", "main"]);
  assert.equal(decideBuild({ cwd: fixture, env: { ...env, VERCEL_GIT_PREVIOUS_SHA: divergent } }).ignore, false);
});

test("modified checkout builds and leaves user content untouched", () => {
  put("AGENTS.md", "unsaved change\n");
  assert.equal(decideBuild({ cwd: fixture, env }).ignore, false);
  put("AGENTS.md", "Updated operational instructions\n");
});

test("Git failures always permit the build", () => {
  assert.equal(decideBuild({ env, runGit: () => ({ status: 128, stdout: "" }) }).ignore, false);
  assert.equal(decideBuild({ env, runGit: () => { throw Error("Git unavailable"); } }).ignore, false);
});

test("CLI returns zero to skip and one to build; no application build runs", () => {
  const script = fileURLToPath(new URL("./vercel-ignore-build.mjs", import.meta.url));
  const run = patch => spawnSync(process.execPath, [script], { cwd: fixture, env: { ...process.env, ...env, ONPLAY_FORCE_VERCEL_BUILD: "", ...patch }, encoding: "utf8", windowsHide: true });
  const skipped = run({});
  assert.equal(skipped.status, 0, JSON.stringify({ stdout: skipped.stdout, stderr: skipped.stderr, error: skipped.error?.message }));
  assert.equal(run({ VERCEL_GIT_PREVIOUS_SHA: initial }).status, 1);
  assert.equal(run({ ONPLAY_FORCE_VERCEL_BUILD: "1" }).status, 1);
});
