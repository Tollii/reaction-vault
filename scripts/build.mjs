import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { scriptLogger } from "./logger.mjs";

const rootDir = process.cwd();
const distDir = path.join(rootDir, "dist");
const assetsDir = path.join(distDir, "assets");
const prebuiltDir = path.join(rootDir, "prebuilt");

function loadDotEnv(filePath) {
  if (!fs.existsSync(filePath)) return;
  for (const line of fs.readFileSync(filePath, "utf8").split("\n")) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eq = trimmed.indexOf("=");
    if (eq <= 0) continue;
    const key = trimmed.slice(0, eq).trim();
    let val = trimmed.slice(eq + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    if (!process.env[key]) process.env[key] = val;
  }
}

function commandExists(cmd) {
  try {
    execFileSync("which", [cmd], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

function buildWasmIfAvailable() {
  const hasBlood = commandExists("blood");
  const hasWasmLd = Boolean(process.env.BLOOD_WASM_LD) || commandExists("wasm-ld");

  fs.mkdirSync(prebuiltDir, { recursive: true });
  const vaultPrebuilt = path.join(prebuiltDir, "vault.wasm");
  const otelOut = path.join(rootDir, "api", "otel_proxy.wasm");

  if (hasBlood && hasWasmLd) {
    const t0 = performance.now();
    execFileSync(
      "blood",
      ["build", "vault", "--target", "wasm32-unknown-unknown", "--emit", "cdylib", "--opt", "z", "--lto", "full", "-o", vaultPrebuilt],
      { stdio: "inherit" },
    );
    execFileSync(
      "blood",
      ["build", "otel", "--target", "wasm32-unknown-unknown", "--emit", "cdylib", "--opt", "z", "--lto", "full", "-o", otelOut],
      { stdio: "inherit" },
    );
    scriptLogger.info({
      script: "build",
      step: "blood_compile",
      duration_ms: Math.round(performance.now() - t0),
    });
  } else if (fs.existsSync(vaultPrebuilt) && fs.existsSync(otelOut)) {
    scriptLogger.info({
      script: "build",
      step: "blood_prebuilt",
    });
  } else {
    throw new Error("Blood toolchain (blood + wasm-ld) is required to compile WebAssembly artifacts.");
  }

  return vaultPrebuilt;
}

function copyFileEnsured(src, dest) {
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.copyFileSync(src, dest);
}

loadDotEnv(path.join(rootDir, ".env.local"));
loadDotEnv(path.join(rootDir, ".env"));

const tStart = performance.now();
const vaultWasm = buildWasmIfAvailable();

fs.rmSync(distDir, { recursive: true, force: true });
fs.mkdirSync(assetsDir, { recursive: true });

// Copy compiled Blood WASM + Blood/Switchblade CSS + thin JS adapters from lib/
copyFileEnsured(vaultWasm, path.join(assetsDir, "vault.wasm"));
copyFileEnsured(path.join(rootDir, "web", "styles.css"), path.join(assetsDir, "styles.css"));
copyFileEnsured(path.join(rootDir, "web", "main.js"), path.join(assetsDir, "main.js"));
copyFileEnsured(path.join(rootDir, "lib", "dom", "host.js"), path.join(assetsDir, "lib", "dom", "host.js"));
copyFileEnsured(path.join(rootDir, "lib", "convex", "transport.js"), path.join(assetsDir, "lib", "convex", "transport.js"));
copyFileEnsured(path.join(rootDir, "lib", "media", "browser.js"), path.join(assetsDir, "lib", "media", "browser.js"));

// Copy public assets
const publicDir = path.join(rootDir, "public");
if (fs.existsSync(publicDir)) {
  for (const name of fs.readdirSync(publicDir)) {
    copyFileEnsured(path.join(publicDir, name), path.join(distDir, name));
  }
}

// Render index.html with runtime Convex URL injected
const convexUrl = (process.env.VITE_CONVEX_URL || process.env.CONVEX_URL || "").trim();
const htmlTemplate = fs.readFileSync(path.join(rootDir, "web", "index.html"), "utf8");
const renderedHtml = htmlTemplate.replace("__CONVEX_URL__", convexUrl);
fs.writeFileSync(path.join(distDir, "index.html"), renderedHtml, "utf8");

scriptLogger.info({
  script: "build",
  outcome: "success",
  duration_ms: Math.round(performance.now() - tStart),
  convex_configured: Boolean(convexUrl),
});
