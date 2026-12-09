import { execFileSync } from "node:child_process";
import path from "node:path";
import { scriptLogger } from "./logger.mjs";

const startMs = Date.now();
const deployKey = process.env.CONVEX_DEPLOY_KEY?.trim() || "";
const vercelEnv = process.env.VERCEL_ENV || "local";
const branch = process.env.VERCEL_GIT_COMMIT_REF || "";

const wideEvent = {
  script: "vercel-build",
  vercel_env: vercelEnv,
  has_convex_deploy_key: Boolean(deployKey),
  deploy_convex: false,
  outcome: "success",
};

try {
  if (deployKey && (vercelEnv === "production" || vercelEnv === "preview")) {
    wideEvent.deploy_convex = true;
    wideEvent.convex_target =
      vercelEnv === "preview" ? "preview" : "production";

    const convexCli = path.resolve("node_modules/convex/bin/main.js");

    const args = [
      convexCli,
      "deploy",
      "--cmd",
      "npm run build",
      "--cmd-url-env-var-name",
      "VITE_CONVEX_URL",
    ];

    if (vercelEnv === "preview" && branch && deployKey.startsWith("preview:")) {
      args.push("--preview-name", branch);
      wideEvent.preview_name = branch;
    }

    execFileSync(process.execPath, args, { stdio: "inherit" });
  } else {
    wideEvent.convex_skip_reason =
      vercelEnv === "production" || vercelEnv === "preview"
        ? "missing_deploy_key"
        : "local_build";
    const viteBin = path.resolve("node_modules/vite/bin/vite.js");
    execFileSync(process.execPath, [viteBin, "build"], { stdio: "inherit" });
  }
} catch (err) {
  wideEvent.outcome = "error";
  wideEvent.error = {
    type: err instanceof Error ? err.name : "Error",
    message: err instanceof Error ? err.message : String(err),
  };
  wideEvent.duration_ms = Date.now() - startMs;
  scriptLogger.error(wideEvent);
  process.exit(1);
}

wideEvent.duration_ms = Date.now() - startMs;

scriptLogger.info(wideEvent);
