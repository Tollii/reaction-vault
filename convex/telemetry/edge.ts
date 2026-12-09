/**
 * Lightweight W3C Trace Context + OTLP/HTTP JSON tracing for Convex V8 HTTP actions.
 * Convex HTTP actions run in a V8 isolate (no node:async_hooks), so they export
 * standard OTLP/HTTP JSON over fetch() using the same OTEL_* env vars.
 */

export type EdgeAttrValue = string | number | boolean;

export interface EdgeSpanRecord {
  traceId: string;
  spanId: string;
  parentSpanId?: string;
  name: string;
  kind: 1 | 2 | 3 | 4 | 5; // 2 = SERVER, 3 = CLIENT
  startTimeUnixNano: string;
  endTimeUnixNano: string;
  attributes: Record<string, EdgeAttrValue>;
  status: { code: 0 | 1 | 2; message?: string }; // 1 = OK, 2 = ERROR
}

export interface EdgeSpanHandle {
  readonly traceId: string;
  readonly spanId: string;
  readonly requestId: string;
  readonly traceparent: string;
  setAttributes: (attrs: Record<string, EdgeAttrValue | undefined>) => void;
  enrich: (fields: Record<string, unknown>) => void;
  recordError: (err: unknown) => void;
}

function flattenEdgeFields(
  fields: Record<string, unknown>,
  prefix = "",
): Record<string, EdgeAttrValue> {
  const out: Record<string, EdgeAttrValue> = {};
  for (const [key, value] of Object.entries(fields)) {
    const name = prefix + key;
    if (value === null || value === undefined) continue;
    if (typeof value === "object" && !Array.isArray(value)) {
      Object.assign(
        out,
        flattenEdgeFields(value as Record<string, unknown>, `${name}.`),
      );
    } else if (Array.isArray(value)) {
      out[name] = value.map(String).join(",");
    } else if (
      typeof value === "string" ||
      typeof value === "number" ||
      typeof value === "boolean"
    ) {
      out[name] = value;
    } else {
      out[name] = String(value);
    }
  }
  return out;
}

type EdgeExporterSink = (payload: unknown, span: EdgeSpanRecord) => Promise<void> | void;

let testExporterSink: EdgeExporterSink | null = null;

export function setEdgeExporterForTests(sink: EdgeExporterSink | null): void {
  testExporterSink = sink;
}

function randomHex(bytes: number): string {
  const arr = new Uint8Array(bytes);
  crypto.getRandomValues(arr);
  return Array.from(arr, (b) => b.toString(16).padStart(2, "0")).join("");
}

export function parseTraceparent(
  header: string | null | undefined,
): { traceId: string; parentSpanId: string; traceFlags: string } | null {
  if (!header) return null;
  const match = header
    .trim()
    .match(/^([0-9a-f]{2})-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})$/i);
  if (!match) return null;
  const [, version, traceId, parentSpanId, traceFlags] = match;
  if (version === "ff") return null;
  if (/^0+$/.test(traceId) || /^0+$/.test(parentSpanId)) return null;
  return {
    traceId: traceId.toLowerCase(),
    parentSpanId: parentSpanId.toLowerCase(),
    traceFlags: traceFlags.toLowerCase(),
  };
}

export function formatTraceparent(
  traceId: string,
  spanId: string,
  traceFlags = "01",
): string {
  return `00-${traceId}-${spanId}-${traceFlags}`;
}

function parseOtlpHeaders(raw: string | undefined): Record<string, string> {
  const headers: Record<string, string> = {};
  if (!raw) return headers;
  for (const pair of raw.split(",")) {
    const idx = pair.indexOf("=");
    if (idx <= 0) continue;
    const key = pair.slice(0, idx).trim();
    const value = decodeURIComponent(pair.slice(idx + 1).trim());
    if (key) headers[key] = value;
  }
  return headers;
}

function resolveTracesEndpoint(): string | null {
  const direct = process.env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT?.trim();
  if (direct) return direct;
  const base = process.env.OTEL_EXPORTER_OTLP_ENDPOINT?.trim();
  if (!base) return null;
  return `${base.replace(/\/+$/, "")}/v1/traces`;
}

function toOtlpAttributes(attrs: Record<string, EdgeAttrValue>) {
  return Object.entries(attrs).map(([key, value]) => {
    if (typeof value === "boolean") {
      return { key, value: { boolValue: value } };
    }
    if (typeof value === "number") {
      return Number.isInteger(value)
        ? { key, value: { intValue: String(value) } }
        : { key, value: { doubleValue: value } };
    }
    return { key, value: { stringValue: value } };
  });
}

function buildOtlpPayload(span: EdgeSpanRecord) {
  const serviceName =
    process.env.OTEL_SERVICE_NAME?.trim() || "reaction-vault-convex";
  const environment =
    process.env.OTEL_DEPLOYMENT_ENVIRONMENT?.trim() ||
    process.env.NODE_ENV ||
    "development";

  const resourceAttrs: Record<string, EdgeAttrValue> = {
    "service.name": serviceName,
    "service.version": process.env.SERVICE_VERSION ?? "0.1.0",
    "deployment.environment.name": environment,
  };
  if (process.env.COMMIT_SHA) {
    resourceAttrs["vcs.ref.head.revision"] = process.env.COMMIT_SHA;
  }

  return {
    resourceSpans: [
      {
        resource: { attributes: toOtlpAttributes(resourceAttrs) },
        scopeSpans: [
          {
            scope: { name: "reaction-vault.http" },
            spans: [
              {
                traceId: span.traceId,
                spanId: span.spanId,
                ...(span.parentSpanId ? { parentSpanId: span.parentSpanId } : {}),
                name: span.name,
                kind: span.kind,
                startTimeUnixNano: span.startTimeUnixNano,
                endTimeUnixNano: span.endTimeUnixNano,
                attributes: toOtlpAttributes(span.attributes),
                status: span.status,
              },
            ],
          },
        ],
      },
    ],
  };
}

async function exportEdgeSpan(span: EdgeSpanRecord): Promise<void> {
  if (process.env.OTEL_SDK_DISABLED === "true") return;

  const payload = buildOtlpPayload(span);
  if (testExporterSink) {
    await testExporterSink(payload, span);
    return;
  }

  const endpoint = resolveTracesEndpoint();
  if (!endpoint) {
    const env =
      process.env.OTEL_DEPLOYMENT_ENVIRONMENT ??
      process.env.NODE_ENV ??
      "development";
    if (env !== "production") {
      console.info(JSON.stringify({ otel_edge_span: span }));
    }
    return;
  }

  try {
    await fetch(endpoint, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...parseOtlpHeaders(process.env.OTEL_EXPORTER_OTLP_HEADERS),
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(1000),
    });
  } catch {
    // Telemetry export must never slow or fail the user's HTTP request.
  }
}

/**
 * Wrap a Convex HTTP action handler with a SERVER root span.
 * Extracts incoming W3C traceparent, marks ERROR on thrown exceptions or 5xx responses,
 * and exports the span via OTLP/HTTP JSON before returning.
 */
export async function runHttpActionSpan(
  options: {
    name: string;
    route: string;
    request: Request;
  },
  run: (span: EdgeSpanHandle) => Promise<Response>,
): Promise<Response> {
  const incoming = parseTraceparent(options.request.headers.get("traceparent"));
  const traceId = incoming?.traceId ?? randomHex(16);
  const spanId = randomHex(8);
  const traceFlags = incoming?.traceFlags ?? "01";
  const requestId =
    options.request.headers.get("x-request-id")?.trim() || crypto.randomUUID();
  const traceparent = formatTraceparent(traceId, spanId, traceFlags);

  const startMs = Date.now();
  const url = new URL(options.request.url);
  const attributes: Record<string, EdgeAttrValue> = {
    "request.id": requestId,
    "http.route": options.route,
    "http.request.method": options.request.method.toUpperCase(),
    "url.path": url.pathname,
  };
  let status: { code: 0 | 1 | 2; message?: string } = { code: 1 };

  const handle: EdgeSpanHandle = {
    traceId,
    spanId,
    requestId,
    traceparent,
    setAttributes(attrs) {
      for (const [key, value] of Object.entries(attrs)) {
        if (value !== undefined) attributes[key] = value;
      }
    },
    enrich(fields) {
      Object.assign(attributes, flattenEdgeFields(fields));
    },
    recordError(err) {
      status = {
        code: 2,
        message: err instanceof Error ? err.message : String(err),
      };
      attributes["error.type"] =
        err instanceof Error ? err.name : "Error";
      attributes["error.message"] =
        err instanceof Error ? err.message : String(err);
      attributes.outcome = "error";
    },
  };

  try {
    const response = await run(handle);
    attributes["http.response.status_code"] = response.status;
    if (response.status >= 500) {
      status = { code: 2, message: `HTTP ${response.status}` };
      attributes.outcome = "error";
    } else if (response.status >= 400 && attributes.outcome !== "error") {
      attributes.outcome = "client_error";
    } else if (attributes.outcome !== "error") {
      attributes.outcome = "success";
    }
    return response;
  } catch (err) {
    handle.recordError(err);
    attributes["http.response.status_code"] = 500;
    throw err;
  } finally {
    const endMs = Math.max(Date.now(), startMs);
    attributes["duration_ms"] = endMs - startMs;
    await exportEdgeSpan({
      traceId,
      spanId,
      parentSpanId: incoming?.parentSpanId,
      name: options.name,
      kind: 2,
      startTimeUnixNano: `${BigInt(startMs) * 1_000_000n}`,
      endTimeUnixNano: `${BigInt(endMs) * 1_000_000n}`,
      attributes,
      status,
    });
  }
}
