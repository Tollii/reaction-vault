import { execFileSync } from "node:child_process";
import { scriptLogger } from "./logger.mjs";

const ROOT_DEPLOY_FILES = new Set([
  "workspace.blood",
  "package.json",
  "package-lock.json",
  "tsconfig.json",
  "vercel.json",
]);

function isDeployRelevant(filePath) {
  const normalized = filePath.replace(/\\/g, "/").trim();

  if (!normalized) return false;

  if (ROOT_DEPLOY_FILES.has(normalized)) return true;

  if (normalized.endsWith(".md")) return false;

  if (normalized.startsWith("convex/_generated/ai/")) return false;

  return (
    normalized.startsWith("app/") ||
    normalized.startsWith("lib/") ||
    normalized.startsWith("web/") ||
    normalized.startsWith("prebuilt/") ||
    normalized.startsWith("convex/") ||
    normalized.startsWith("api/") ||
    normalized.startsWith("public/") ||
    normalized.startsWith("scripts/")
  );
}

const startMs = Date.now();
const previousSha = process.env.VERCEL_GIT_PREVIOUS_SHA?.trim();
const currentSha = process.env.VERCEL_GIT_COMMIT_SHA?.trim() || "HEAD";

const wideEvent = {
  script: "vercel-ignore-build",
  previous_sha: previousSha || undefined,
  current_sha: currentSha,
  decision: "build",
  reason: "source_changed",
  changed_count: 0,
  relevant_count: 0,
};

function finish(exitCode) {
  wideEvent.duration_ms = Date.now() - startMs;
  wideEvent.exit_code = exitCode;
  scriptLogger.info(wideEvent);
  process.exit(exitCode);
}

// First deploy on a brand-new branch/PR: always build.
if (!previousSha && process.env.VERCEL === "1") {
  wideEvent.decision = "build";
  wideEvent.reason = "initial_branch_deploy";
  finish(1);
}

const baseRef = previousSha || "HEAD^";

let changedFiles = [];

try {
  const output = execFileSync(
    "git",
    ["diff", "--name-only", baseRef, currentSha],
    { encoding: "utf8" },
  );

  changedFiles = output
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
} catch (err) {
  wideEvent.decision = "build";
  wideEvent.reason = "git_diff_failed";
  wideEvent.error = {
    type: err instanceof Error ? err.name : "Error",
    message: err instanceof Error ? err.message : String(err),
  };
  finish(1);
}

wideEvent.changed_count = changedFiles.length;

if (changedFiles.length === 0) {
  wideEvent.decision = "skip";
  wideEvent.reason = "no_changes";
  finish(0);
}

const relevant = changedFiles.filter(isDeployRelevant);

wideEvent.relevant_count = relevant.length;

if (relevant.length === 0) {
  wideEvent.decision = "skip";
  wideEvent.reason = "non_code_only";
  finish(0);
}

wideEvent.decision = "build";

wideEvent.reason = "source_changed";

wideEvent.sample_files = relevant.slice(0, 5);

finish(1);
