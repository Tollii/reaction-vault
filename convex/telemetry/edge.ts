/**
 * Lightweight W3C Trace Context + OTLP/HTTP JSON tracing for Convex V8 HTTP actions.
 * Convex HTTP actions run in a V8 isolate (no node:async_hooks), so they export
 * standard OTLP/HTTP JSON over fetch() using the same OTEL_* env vars.
 */

import {
  edgePatchToAttributes,
  type EdgeWideEventPatch,
  type SpanAttrScalar,
} from "./events";
import {
  buildOtlpRequestHeaders,
  resolveOtlpTracesEndpoint,
} from "./otlpConfig";

export type EdgeAttrValue = SpanAttrScalar;

export interface EdgeSpanStatus {
  readonly code: 0 | 1 | 2; // 1 = OK, 2 = ERROR
  readonly message?: string;
}

export interface EdgeSpanRecord {
  readonly traceId: string;
  readonly spanId: string;
  readonly parentSpanId?: string;
  readonly name: string;
  readonly kind: 1 | 2 | 3 | 4 | 5; // 2 = SERVER, 3 = CLIENT
  readonly startTimeUnixNano: string;
  readonly endTimeUnixNano: string;
  readonly attributes: ReadonlyMap<string, EdgeAttrValue>;
  readonly status: EdgeSpanStatus;
}

export interface OtlpAttributeEntry {
  readonly key: string;
  readonly value:
    | { readonly boolValue: boolean }
    | { readonly intValue: string }
    | { readonly doubleValue: number }
    | { readonly stringValue: string };
}

export interface OtlpExportSpan {
  readonly traceId: string;
  readonly spanId: string;
  parentSpanId?: string;
  readonly name: string;
  readonly kind: 1 | 2 | 3 | 4 | 5;
  readonly startTimeUnixNano: string;
  readonly endTimeUnixNano: string;
  readonly attributes: OtlpAttributeEntry[];
  readonly status: EdgeSpanStatus;
}

export interface OtlpTracePayload {
  readonly resourceSpans: ReadonlyArray<{
    readonly resource: { readonly attributes: OtlpAttributeEntry[] };
    readonly scopeSpans: ReadonlyArray<{
      readonly scope: { readonly name: string };
      readonly spans: ReadonlyArray<OtlpExportSpan>;
    }>;
  }>;
}

export interface EdgeSpanHandle {
  readonly traceId: string;
  readonly spanId: string;
  readonly requestId: string;
  readonly traceparent: string;
  setAttribute: (key: string, value: EdgeAttrValue) => void;
  enrich: (patch: EdgeWideEventPatch) => void;
  recordError: (errorObj: Error) => void;
}

export interface ParsedTraceparent {
  readonly traceId: string;
  readonly parentSpanId: string;
  readonly traceFlags: string;
}

type EdgeExporterSink = (
  payload: OtlpTracePayload,
  span: EdgeSpanRecord,
) => Promise<void> | void;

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
): ParsedTraceparent | null {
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

function toOtlpAttributes(
  attrs: ReadonlyMap<string, EdgeAttrValue>,
): OtlpAttributeEntry[] {
  const entries: OtlpAttributeEntry[] = [];

  for (const [key, value] of attrs) {
    if (value === true || value === false) {
      entries.push({ key, value: { boolValue: value } });
    } else if (Number.isFinite(value)) {
      const numeric = Number(value);
      entries.push(
        Number.isInteger(numeric)
          ? { key, value: { intValue: String(numeric) } }
          : { key, value: { doubleValue: numeric } },
      );
    } else {
      entries.push({ key, value: { stringValue: String(value) } });
    }
  }

  return entries;
}

function buildOtlpPayload(span: EdgeSpanRecord): OtlpTracePayload {
  const serviceName =
    process.env.OTEL_SERVICE_NAME?.trim() || "reaction-vault-convex";

  const environment =
    process.env.OTEL_DEPLOYMENT_ENVIRONMENT?.trim() ||
    process.env.NODE_ENV ||
    "development";

  const resourceAttrs = new Map<string, EdgeAttrValue>([
    ["service.name", serviceName],
    ["service.version", process.env.SERVICE_VERSION ?? "0.1.0"],
    ["deployment.environment.name", environment],
  ]);

  if (process.env.COMMIT_SHA) {
    resourceAttrs.set("vcs.ref.head.revision", process.env.COMMIT_SHA);
  }

  const exportSpan: OtlpExportSpan = {
    traceId: span.traceId,
    spanId: span.spanId,
    name: span.name,
    kind: span.kind,
    startTimeUnixNano: span.startTimeUnixNano,
    endTimeUnixNano: span.endTimeUnixNano,
    attributes: toOtlpAttributes(span.attributes),
    status: span.status,
  };

  if (span.parentSpanId) {
    exportSpan.parentSpanId = span.parentSpanId;
  }

  return {
    resourceSpans: [
      {
        resource: { attributes: toOtlpAttributes(resourceAttrs) },
        scopeSpans: [
          {
            scope: { name: "reaction-vault.http" },
            spans: [exportSpan],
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

  const endpoint = resolveOtlpTracesEndpoint();

  if (!endpoint) {
    const env =
      process.env.OTEL_DEPLOYMENT_ENVIRONMENT ??
      process.env.NODE_ENV ??
      "development";

    if (env !== "production") {
      console.info(
        JSON.stringify({
          otel_edge_span: {
            traceId: span.traceId,
            spanId: span.spanId,
            name: span.name,
            attributes: Object.fromEntries(span.attributes),
            status: span.status,
          },
        }),
      );
    }

    return;
  }

  try {
    await fetch(endpoint, {
      method: "POST",
      headers: buildOtlpRequestHeaders(
        "application/json",
        process.env.OTEL_EXPORTER_OTLP_HEADERS,
      ),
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
    readonly name: string;
    readonly route: string;
    readonly request: Request;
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

  const attributes = new Map<string, EdgeAttrValue>([
    ["request.id", requestId],
    ["http.route", options.route],
    ["http.request.method", options.request.method.toUpperCase()],
    ["url.path", url.pathname],
  ]);

  let status: EdgeSpanStatus = { code: 1 };

  const handle: EdgeSpanHandle = {
    traceId,
    spanId,
    requestId,
    traceparent,
    setAttribute(key, value) {
      attributes.set(key, value);
    },
    enrich(patch) {
      for (const [key, value] of edgePatchToAttributes(patch)) {
        attributes.set(key, value);
      }
    },
    recordError(errorObj) {
      status = { code: 2, message: errorObj.message };
      attributes.set("error.type", errorObj.name || "Error");
      attributes.set("error.message", errorObj.message);
      attributes.set("outcome", "error");
    },
  };

  try {
    const response = await run(handle);
    attributes.set("http.response.status_code", response.status);

    if (response.status >= 500) {
      status = { code: 2, message: `HTTP ${response.status}` };
      attributes.set("outcome", "error");
    } else if (
      response.status >= 400 &&
      attributes.get("outcome") !== "error"
    ) {
      attributes.set("outcome", "client_error");
    } else if (attributes.get("outcome") !== "error") {
      attributes.set("outcome", "success");
    }

    return response;
  } catch (caught) {
    const errorObj =
      caught instanceof Error ? caught : new Error(String(caught));

    handle.recordError(errorObj);
    attributes.set("http.response.status_code", 500);
    throw caught;
  } finally {
    const endMs = Math.max(Date.now(), startMs);
    attributes.set("duration_ms", endMs - startMs);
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
