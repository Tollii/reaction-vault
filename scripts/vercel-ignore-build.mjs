import { execFileSync } from "node:child_process";

const ROOT_DEPLOY_FILES = new Set([
  "index.html",
  "package.json",
  "package-lock.json",
  "vite.config.ts",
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
    normalized.startsWith("src/") ||
    normalized.startsWith("convex/") ||
    normalized.startsWith("api/") ||
    normalized.startsWith("public/") ||
    normalized.startsWith("scripts/")
  );
}

const previousSha = process.env.VERCEL_GIT_PREVIOUS_SHA?.trim();
const currentSha = process.env.VERCEL_GIT_COMMIT_SHA?.trim() || "HEAD";

// First deploy on a brand-new branch/PR: always build.
if (!previousSha && process.env.VERCEL === "1") {
  console.log("Initial deployment for this branch: proceeding with build.");
  process.exit(1);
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
  console.log(
    `Could not diff ${baseRef}..${currentSha} (${err instanceof Error ? err.message : "unknown error"}); proceeding with build.`,
  );
  process.exit(1);
}

if (changedFiles.length === 0) {
  console.log("No file changes detected; skipping deploy.");
  process.exit(0);
}

const relevant = changedFiles.filter(isDeployRelevant);

if (relevant.length === 0) {
  console.log(
    `Only non-code files changed (${changedFiles.length} file${changedFiles.length === 1 ? "" : "s"}); skipping Vercel and Convex deploy.`,
  );
  process.exit(0);
}

console.log(
  `Source changes detected (${relevant.slice(0, 5).join(", ")}${relevant.length > 5 ? `, +${relevant.length - 5} more` : ""}); proceeding with build.`,
);
process.exit(1);
