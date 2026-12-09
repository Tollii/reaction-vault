/**
 * Vercel Serverless proxy for browser OpenTelemetry OTLP/HTTP trace exports.
 * Keeps OTLP backend credentials (OTEL_EXPORTER_OTLP_HEADERS) strictly server-side
 * so no API key is ever shipped in the browser bundle.
 *
 * Self-contained (no cross-directory relative imports) so Vercel Node 22 ESM
 * never fails with ERR_MODULE_NOT_FOUND on extensionless TypeScript imports.
 * The OTLP header/endpoint helpers below mirror convex/telemetry/otlpConfig.ts;
 * tests/tracing.test.ts asserts the two stay in sync.
 */

const MAX_BODY_BYTES = 256 * 1024;
const RATE_WINDOW_MS = 60_000;
const RATE_LIMIT_MAX = 120;
const MAX_TRACKED_IPS = 1000;

function parseOtlpHeaderEntries(
  raw: string | undefined,
): ReadonlyArray<readonly [string, string]> {
  const entries: Array<readonly [string, string]> = [];

  if (!raw) return entries;

  for (const pair of raw.split(",")) {
    const idx = pair.indexOf("=");

    if (idx <= 0) continue;

    const key = pair.slice(0, idx).trim();
    const value = decodeURIComponent(pair.slice(idx + 1).trim());

    if (key) {
      entries.push([key, value]);
    }
  }

  return entries;
}

function buildOtlpRequestHeaders(
  contentType: string,
  rawHeaders: string | undefined,
): Headers {
  const headers = new Headers({ "Content-Type": contentType });

  for (const [key, value] of parseOtlpHeaderEntries(rawHeaders)) {
    headers.set(key, value);
  }

  return headers;
}

function resolveOtlpTracesEndpoint(): string | null {
  const direct = process.env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT?.trim();

  if (direct) return direct;

  const base = process.env.OTEL_EXPORTER_OTLP_ENDPOINT?.trim();

  if (!base) return null;

  return `${base.replace(/\/+$/, "")}/v1/traces`;
}

interface RateLimitWindow {
  count: number;
  readonly resetAt: number;
}

type OriginCheckResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly status: 400 | 403; readonly error: string };

const ipWindowCounts = new Map<string, RateLimitWindow>();

function pruneExpiredRateLimits(now: number): void {
  for (const [key, entry] of ipWindowCounts) {
    if (now >= entry.resetAt) {
      ipWindowCounts.delete(key);
    }
  }

  if (ipWindowCounts.size > MAX_TRACKED_IPS) {
    const overflow = ipWindowCounts.size - MAX_TRACKED_IPS;
    let removed = 0;

    for (const key of ipWindowCounts.keys()) {
      ipWindowCounts.delete(key);
      removed += 1;

      if (removed >= overflow) break;
    }
  }
}

function isRateLimited(clientKey: string, now = Date.now()): boolean {
  if (ipWindowCounts.size >= 100) {
    pruneExpiredRateLimits(now);
  }

  const existing = ipWindowCounts.get(clientKey);

  if (!existing || now >= existing.resetAt) {
    ipWindowCounts.set(clientKey, { count: 1, resetAt: now + RATE_WINDOW_MS });

    return false;
  }

  existing.count += 1;

  return existing.count > RATE_LIMIT_MAX;
}

function verifySameOrigin(request: Request): OriginCheckResult {
  const host =
    request.headers.get("x-forwarded-host")?.split(",")[0]?.trim() ||
    request.headers.get("host") ||
    (() => {
      try {
        return new URL(request.url).host;
      } catch {
        return null;
      }
    })();

  const sourceHeader =
    request.headers.get("origin") ?? request.headers.get("referer");

  if (!sourceHeader || !host) {
    return {
      ok: false,
      status: 403,
      error: "Same-origin Origin header required",
    };
  }

  try {
    const sourceHost = new URL(sourceHeader).host;

    if (sourceHost !== host) {
      return { ok: false, status: 403, error: "Cross-origin rejected" };
    }

    return { ok: true };
  } catch {
    return { ok: false, status: 400, error: "Invalid origin" };
  }
}

// otel-ignore-next-line: OTLP proxy endpoint; tracing it would cause recursive export loops
export async function POST(request: Request): Promise<Response> {
  if (process.env.OTEL_SDK_DISABLED === "true") {
    return new Response(null, { status: 204 });
  }

  const originCheck = verifySameOrigin(request);

  if (!originCheck.ok) {
    return new Response(JSON.stringify({ error: originCheck.error }), {
      status: originCheck.status,
      headers: { "Content-Type": "application/json" },
    });
  }

  const forwardedFor = request.headers.get("x-forwarded-for") ?? "unknown";
  const clientIp = forwardedFor.split(",")[0]?.trim() || "unknown";

  if (isRateLimited(clientIp)) {
    return new Response(JSON.stringify({ error: "Rate limit exceeded" }), {
      status: 429,
      headers: { "Content-Type": "application/json" },
    });
  }

  const contentType = (request.headers.get("content-type") ?? "").toLowerCase();

  if (
    !contentType.includes("application/json") &&
    !contentType.includes("application/x-protobuf")
  ) {
    return new Response(JSON.stringify({ error: "Unsupported Content-Type" }), {
      status: 415,
      headers: { "Content-Type": "application/json" },
    });
  }

  const body = await request.arrayBuffer();

  if (body.byteLength === 0 || body.byteLength > MAX_BODY_BYTES) {
    return new Response(JSON.stringify({ error: "Invalid payload size" }), {
      status: 413,
      headers: { "Content-Type": "application/json" },
    });
  }

  const endpoint = resolveOtlpTracesEndpoint();

  if (!endpoint) {
    // No backend configured yet: succeed quietly so the app stays healthy.
    return new Response(null, { status: 204 });
  }

  try {
    const upstream = await fetch(endpoint, {
      method: "POST",
      headers: buildOtlpRequestHeaders(
        contentType.split(";")[0] || "application/json",
        process.env.OTEL_EXPORTER_OTLP_HEADERS,
      ),
      body,
      signal: AbortSignal.timeout(4000),
    });

    return new Response(null, { status: upstream.ok ? 202 : 502 });
  } catch {
    // Upstream timeout or network error: report a gateway failure instead of
    // letting the function crash with an unhandled rejection (500).
    return new Response(null, { status: 502 });
  }
}
