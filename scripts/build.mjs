import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const BLOOD_WEB_REPO = process.env.BLOOD_WEB_REPO || "https://github.com/anomalyco/blood-web.git";
const BLOOD_WEB_REV = process.env.BLOOD_WEB_REV || "49f7dca595840836a4edbdd2894113de9f5e3cd0";

const rootDir = process.cwd();
const bloodWebDir = path.join(rootDir, ".blood-web");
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

function ensureBloodWeb() {
  if (fs.existsSync(path.join(bloodWebDir, "pkg", "web", "package.blood"))) return;
  if (process.env.BLOOD_WEB_DIR) {
    fs.symlinkSync(process.env.BLOOD_WEB_DIR, bloodWebDir);
    return;
  }
  fs.rmSync(bloodWebDir, { recursive: true, force: true });
  execFileSync("git", ["init", "-q", bloodWebDir], { stdio: "inherit" });
  execFileSync("git", ["-C", bloodWebDir, "remote", "add", "origin", BLOOD_WEB_REPO], { stdio: "inherit" });
  execFileSync("git", ["-C", bloodWebDir, "fetch", "-q", "--depth", "1", "origin", BLOOD_WEB_REV], { stdio: "inherit" });
  execFileSync("git", ["-C", bloodWebDir, "checkout", "-q", "FETCH_HEAD"], { stdio: "inherit" });
}

/** Fingerprints what the WASM is built from. The WASM bytes themselves differ between macOS and Linux. */
function sourceHash() {
  const files = ["workspace.blood", ...["app", "lib", "server"].flatMap((dir) =>
    fs.readdirSync(path.join(rootDir, dir), { recursive: true }).map((f) => path.posix.join(dir, f)))]
    .filter((f) => f.endsWith(".blood") && !f.endsWith("_tests.blood"))
    .sort();
  const hash = createHash("sha256").update(BLOOD_WEB_REV);
  for (const f of files) hash.update(`\0${f}\0`).update(fs.readFileSync(path.join(rootDir, f)));
  return hash.digest("hex");
}

const tStart = performance.now();
const hasBlood = commandExists("blood");
const hasWasmLd = Boolean(process.env.BLOOD_WASM_LD) || commandExists("wasm-ld");

fs.mkdirSync(prebuiltDir, { recursive: true });
fs.mkdirSync(workerDir, { recursive: true });

const vaultWasm = path.join(prebuiltDir, "vault.wasm");
const serverWasm = path.join(workerDir, "server.wasm");
const prebuiltDomJs = path.join(prebuiltDir, "blood-dom.min.js");

if (hasBlood && hasWasmLd) {
  ensureBloodWeb();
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
  copyFileEnsured(path.join(bloodWebDir, "js", "blood-dom.min.js"), prebuiltDomJs);
  fs.writeFileSync(path.join(prebuiltDir, "source.sha256"), `${sourceHash()}\n`);
} else if (!fs.existsSync(vaultWasm) || !fs.existsSync(serverWasm) || !fs.existsSync(prebuiltDomJs)) {
  throw new Error("Blood toolchain (blood + wasm-ld) is required to compile WebAssembly artifacts.");
}

fs.rmSync(distDir, { recursive: true, force: true });
fs.mkdirSync(assetsDir, { recursive: true });

copyFileEnsured(vaultWasm, path.join(assetsDir, "vault.wasm"));
copyFileEnsured(prebuiltDomJs, path.join(assetsDir, "blood-dom.min.js"));
copyFileEnsured(path.join(rootDir, "web", "styles.css"), path.join(assetsDir, "styles.css"));
copyFileEnsured(path.join(rootDir, "web", "boot.js"), path.join(assetsDir, "boot.js"));
copyFileEnsured(path.join(rootDir, "lib", "media", "browser.js"), path.join(assetsDir, "lib", "media", "browser.js"));

function copyDirRecursive(srcDir, destDir) {
  for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
    const src = path.join(srcDir, entry.name);
    const dest = path.join(destDir, entry.name);
    if (entry.isDirectory()) {
      copyDirRecursive(src, dest);
    } else {
      copyFileEnsured(src, dest);
    }
  }
}

const publicDir = path.join(rootDir, "public");
if (fs.existsSync(publicDir)) {
  copyDirRecursive(publicDir, distDir);
}

const html = fs.readFileSync(path.join(rootDir, "web", "index.html"), "utf8");
fs.writeFileSync(path.join(distDir, "index.html"), html, "utf8");

process.stdout.write(`Built blood-web WASM frontend + worker server in ${Math.round(performance.now() - tStart)}ms\n`);
