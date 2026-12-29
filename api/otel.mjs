/**
 * Vercel Serverless proxy for browser OpenTelemetry OTLP/HTTP trace exports.
 * Powered by the compiled Blood WebAssembly module (`lib/otel` -> `api/otel_proxy.wasm`)
 * for same-origin verification, rate limiting, header parsing, and endpoint resolution.
 */

import { readFile } from "node:fs/promises";

const enc = new TextEncoder();
const dec = new TextDecoder();

let wasmPromise = null;
let proxyHandle = 0n;

async function getOtelWasm() {
  if (!wasmPromise) {
    wasmPromise = (async () => {
      const wasmUrl = new URL("./otel_proxy.wasm", import.meta.url);
      const bytes = await readFile(wasmUrl);
      const { instance } = await WebAssembly.instantiate(bytes, {});
      if (typeof instance.exports.__wasm_call_ctors === "function") {
        instance.exports.__wasm_call_ctors();
      }
      return instance.exports;
    })();
  }
  return await wasmPromise;
}

function resolveRequestHost(request) {
  const fwd = request.headers.get("x-forwarded-host")?.split(",")[0]?.trim();
  if (fwd) return fwd;
  const direct = request.headers.get("host");
  if (direct) return direct;
  try {
    return new URL(request.url).host;
  } catch {
    return "";
  }
}

export async function POST(request) {
  const ex = await getOtelWasm();
  const body = await request.arrayBuffer();

  const forwardedFor = request.headers.get("x-forwarded-for") ?? "unknown";
  const clientIp = forwardedFor.split(",")[0]?.trim() || "unknown";

  const payload = enc.encode(
    JSON.stringify({
      disabled: process.env.OTEL_SDK_DISABLED === "true",
      host: resolveRequestHost(request),
      origin: request.headers.get("origin") ?? "",
      referer: request.headers.get("referer") ?? "",
      clientIp,
      contentType: request.headers.get("content-type") ?? "",
      bodyBytes: body.byteLength,
      nowMs: Date.now(),
      directEndpoint: process.env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT ?? "",
      baseEndpoint: process.env.OTEL_EXPORTER_OTLP_ENDPOINT ?? "",
      rawHeaders: process.env.OTEL_EXPORTER_OTLP_HEADERS ?? "",
    }),
  );

  const inPtr = ex.blood_alloc(payload.length, 16) >>> 0;
  new Uint8Array(ex.memory.buffer, inPtr, payload.length).set(payload);
  proxyHandle = ex.otel_proxy_validate(proxyHandle, inPtr, payload.length);
  ex.blood_free(inPtr, payload.length);

  const outLen = ex.otel_proxy_result_len(proxyHandle) >>> 0;
  const outPtr = ex.blood_alloc(outLen, 16) >>> 0;
  const written = ex.otel_proxy_read_result(proxyHandle, outPtr, outLen) >>> 0;
  const decision = JSON.parse(dec.decode(new Uint8Array(ex.memory.buffer, outPtr, written)));
  ex.blood_free(outPtr, outLen);

  if (!decision.forward) {
    if (decision.status === 204) {
      return new Response(null, { status: 204 });
    }
    return new Response(JSON.stringify({ error: decision.error }), {
      status: decision.status,
      headers: { "Content-Type": "application/json" },
    });
  }

  const headers = new Headers({ "Content-Type": decision.forwardContentType || "application/json" });
  for (const h of decision.headers || []) {
    headers.set(h.key, h.value);
  }

  try {
    const upstream = await fetch(decision.endpoint, {
      method: "POST",
      headers,
      body,
      signal: AbortSignal.timeout(4000),
    });
    return new Response(null, { status: upstream.ok ? 202 : 502 });
  } catch {
    return new Response(null, { status: 502 });
  }
}
