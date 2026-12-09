import { execFileSync } from "node:child_process";
import path from "node:path";

const deployKey = process.env.CONVEX_DEPLOY_KEY?.trim() || "";
const vercelEnv = process.env.VERCEL_ENV || "local";
const branch = process.env.VERCEL_GIT_COMMIT_REF || "";

if (deployKey && (vercelEnv === "production" || vercelEnv === "preview")) {
  const modeLabel =
    vercelEnv === "preview"
      ? `preview${branch ? ` (branch: ${branch})` : ""}`
      : "production";

  console.log(
    `CONVEX_DEPLOY_KEY detected on Vercel ${modeLabel}: deploying Convex backend and building frontend...`,
  );

  const convexCli = path.resolve("node_modules/convex/bin/main.js");
  const args = [
    convexCli,
    "deploy",
    "--cmd",
    "npm run build",
    "--cmd-url-env-var-name",
    "VITE_CONVEX_URL",
  ];

  // Ensure Convex preview deployment matches the PR/branch name cleanly
  if (vercelEnv === "preview" && branch && deployKey.startsWith("preview:")) {
    args.push("--preview-name", branch);
  }

  execFileSync(process.execPath, args, { stdio: "inherit" });
} else {
  if (vercelEnv === "production" || vercelEnv === "preview") {
    console.log(
      `Skipping Convex backend deploy on Vercel ${vercelEnv} (add CONVEX_DEPLOY_KEY for ${vercelEnv} in Vercel env vars to deploy Convex automatically). Building frontend...`,
    );
  }
  const viteBin = path.resolve("node_modules/vite/bin/vite.js");
  execFileSync(process.execPath, [viteBin, "build"], { stdio: "inherit" });
}
