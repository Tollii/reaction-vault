import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const rootDir = process.cwd();
const distDir = path.join(rootDir, "dist");
const assetsDir = path.join(distDir, "assets");
const prebuiltDir = path.join(rootDir, "prebuilt");
const workerDir = path.join(rootDir, "worker");

function commandExists(cmd) {
  try {
    execFileSync("which", [cmd], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

function copyFileEnsured(src, dest) {
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.copyFileSync(src, dest);
}

const tStart = performance.now();
const hasBlood = commandExists("blood");
const hasWasmLd = Boolean(process.env.BLOOD_WASM_LD) || commandExists("wasm-ld");

fs.mkdirSync(prebuiltDir, { recursive: true });
fs.mkdirSync(workerDir, { recursive: true });

const vaultWasm = path.join(prebuiltDir, "vault.wasm");
const serverWasm = path.join(workerDir, "server.wasm");

if (hasBlood && hasWasmLd) {
  execFileSync(
    "blood",
    ["build", "vault", "--target", "wasm32-unknown-unknown", "--emit", "cdylib", "--opt", "z", "--lto", "full", "-o", vaultWasm],
    { stdio: "inherit" },
  );
  execFileSync(
    "blood",
    ["build", "server", "--target", "wasm32-unknown-unknown", "--emit", "cdylib", "--opt", "z", "--lto", "full", "-o", serverWasm],
    { stdio: "inherit" },
  );
} else if (!fs.existsSync(vaultWasm) || !fs.existsSync(serverWasm)) {
  throw new Error("Blood toolchain (blood + wasm-ld) is required to compile WebAssembly artifacts.");
}

fs.rmSync(distDir, { recursive: true, force: true });
fs.mkdirSync(assetsDir, { recursive: true });

copyFileEnsured(vaultWasm, path.join(assetsDir, "vault.wasm"));
copyFileEnsured(path.join(rootDir, "web", "styles.css"), path.join(assetsDir, "styles.css"));
copyFileEnsured(path.join(rootDir, "web", "main.js"), path.join(assetsDir, "main.js"));
copyFileEnsured(path.join(rootDir, "lib", "dom", "host.js"), path.join(assetsDir, "lib", "dom", "host.js"));
copyFileEnsured(path.join(rootDir, "lib", "api", "client.js"), path.join(assetsDir, "lib", "api", "client.js"));
copyFileEnsured(path.join(rootDir, "lib", "media", "browser.js"), path.join(assetsDir, "lib", "media", "browser.js"));

const publicDir = path.join(rootDir, "public");
if (fs.existsSync(publicDir)) {
  for (const name of fs.readdirSync(publicDir)) {
    copyFileEnsured(path.join(publicDir, name), path.join(distDir, name));
  }
}

const html = fs.readFileSync(path.join(rootDir, "web", "index.html"), "utf8");
fs.writeFileSync(path.join(distDir, "index.html"), html, "utf8");

process.stdout.write(`Built Blood WASM frontend + worker server in ${Math.round(performance.now() - tStart)}ms\n`);
