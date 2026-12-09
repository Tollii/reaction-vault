import { execFileSync } from "node:child_process";
import path from "node:path";

const hasConvexDeployKey = Boolean(process.env.CONVEX_DEPLOY_KEY?.trim());
const isVercelProduction = process.env.VERCEL_ENV === "production";

if (hasConvexDeployKey && isVercelProduction) {
  console.log(
    "CONVEX_DEPLOY_KEY detected on Vercel production: deploying Convex backend and building frontend...",
  );
  const convexCli = path.resolve("node_modules/convex/bin/main.js");
  execFileSync(
    process.execPath,
    [convexCli, "deploy", "--cmd", "npm run build"],
    { stdio: "inherit" },
  );
} else {
  if (isVercelProduction && !hasConvexDeployKey) {
    console.log(
      "Skipping automatic Convex backend deploy (add CONVEX_DEPLOY_KEY in Vercel env vars to deploy Convex on every push). Building frontend...",
    );
  }
  execFileSync("npm", ["run", "build"], {
    stdio: "inherit",
    shell: true,
  });
}
