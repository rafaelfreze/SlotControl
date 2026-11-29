#!/usr/bin/env node
/**
 * Vercel: exit 0 skips; exit 1 builds. No dependencies, network or credentials.
 * Compare the last SUCCESSFUL deployment of this project/branch, never HEAD^.
 * An unavailable base (including shallow clones), uncertainty or manual redeploy
 * always builds. Reviewed operational documents only; never all Markdown.
 * When a document becomes a runtime/build/training input, remove it below.
 * https://vercel.com/docs/project-configuration/vercel-json#ignorecommand
 * https://vercel.com/docs/environment-variables/system-environment-variables#vercel_git_previous_sha
 */
import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

// Exact files reviewed against application sources, configuration and prebuilds.
// New/unreviewed docs and every JSON/asset/source/configuration change build.
export const OPERATIONAL_DOCUMENTS = Object.freeze([
  "AGENTS.md",
  "docs/COINOPS_50_ACCOUNTS_AUDIT.md"
]);
const reviewedDocuments = new Set(OPERATIONAL_DOCUMENTS);
const SHA = /^[a-f0-9]{40}$/i;
const build = reason => ({ ignore: false, reason, changedFiles: 0 });

export function classifyChanges(output) {
  if (typeof output !== "string" || !output.endsWith("\0")) return build("empty-or-invalid-diff");
  const fields = output.slice(0, -1).split("\0");
  if (!fields.length || fields.length % 2) return build("empty-or-invalid-diff");
  for (let i = 0; i < fields.length; i += 2) {
    // Deletions, renames, copies, type changes and unknown statuses stay builds.
    if (!["A", "M"].includes(fields[i]) || !reviewedDocuments.has(fields[i + 1])) {
      return build("runtime-or-unreviewed-change");
    }
  }
  return { ignore: true, reason: "reviewed-operational-documents-only", changedFiles: fields.length / 2 };
}

function executeGit(args, cwd) {
  return spawnSync("git", args, {
    cwd, encoding: "utf8", windowsHide: true, timeout: 5000,
    maxBuffer: 2 * 1024 * 1024, shell: false,
  });
}

export function decideBuild({ env = process.env, cwd = process.cwd(), runGit = executeGit } = {}) {
  try {
    if (env.ONPLAY_FORCE_VERCEL_BUILD === "1") return build("explicit-force-build");
    const previous = env.VERCEL_GIT_PREVIOUS_SHA;
    const current = env.VERCEL_GIT_COMMIT_SHA;
    if (env.VERCEL !== "1" || env.VERCEL_GIT_PROVIDER !== "github"
      || !SHA.test(previous ?? "") || !SHA.test(current ?? "")
      || /^0+$/.test(previous) || /^0+$/.test(current)) return build("missing-or-invalid-deployment-metadata");
    if (previous.toLowerCase() === current.toLowerCase()) return build("same-commit-redeploy");
    const head = runGit(["rev-parse", "--verify", "HEAD"], cwd);
    if (head.status !== 0 || head.stdout.trim().toLowerCase() !== current.toLowerCase()) return build("checkout-mismatch");
    const dirty = runGit(["status", "--porcelain", "--untracked-files=no"], cwd);
    if (dirty.status !== 0 || dirty.stdout.trim()) return build("modified-or-unavailable-checkout");
    const ancestor = runGit(["merge-base", "--is-ancestor", previous, current], cwd);
    if (ancestor.status !== 0) return build("unavailable-or-divergent-base");
    const diff = runGit(["diff", "--name-status", "--no-renames", "--no-ext-diff", "--no-color", "-z", previous, current, "--"], cwd);
    if (diff.status !== 0) return build("diff-unavailable");
    return classifyChanges(diff.stdout);
  } catch {
    // A diagnostic failure must never prevent a required deployment.
    return build("inspection-failed");
  }
}

export function main() {
  const result = decideBuild();
  console.log(`[onplay-build] ${result.ignore ? "SKIP" : "BUILD"}: ${result.reason}; reviewed changes=${result.changedFiles}`);
  return result.ignore ? 0 : 1;
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) process.exitCode = main();
