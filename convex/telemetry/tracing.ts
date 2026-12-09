"use node";

import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import {
  context,
  propagation,
  SpanKind,
  SpanStatusCode,
  trace,
  type Context,
  type Span,
} from "@opentelemetry/api";
import type {
  ReadableSpan,
  Span as SdkSpan,
  SpanProcessor,
} from "@opentelemetry/sdk-trace";
import { z } from "zod";
import type {
  NodeWideEventSnapshot,
  StructuredErrorFields,
} from "./events";
import { ensureTelemetry, flushTelemetry } from "./sdk";
import {
  beginTailSampledTrace,
  getTailSamplingConfigFromEnv,
  setTailSamplingDecision,
  shouldSample,
  type TailSamplingConfig,
} from "./wideEvent";

const TRACER_NAME = "reaction-vault.convex";

/** Structured HTTP error so wide events capture status code, code, and retriability. */
export class HttpStatusError extends Error {
  readonly statusCode: number;
  readonly code: string;
  readonly isRetryable: boolean;

  constructor(
    message: string,
    statusCode: number,
    options?: { readonly code?: string; readonly retriable?: boolean },
  ) {
    super(message);
    this.name = "HttpStatusError";
    this.statusCode = statusCode;
    this.code = options?.code ?? `HTTP_${statusCode}`;
    this.isRetryable =
      options?.retriable ?? (statusCode === 429 || statusCode >= 500);
  }
}

const StructuredErrorMetadataSchema = z.object({
  statusCode: z.number().optional(),
  status: z.number().optional(),
  code: z.union([z.string(), z.number()]).optional(),
  isRetryable: z.boolean().optional(),
  retriable: z.boolean().optional(),
});

interface MutableErrorFields {
  type: string;
  message: string;
  code?: string;
  provider_status?: number;
  retriable?: boolean;
}

export function extractErrorContext(errorObj: Error): StructuredErrorFields {
  const parsed = StructuredErrorMetadataSchema.safeParse(errorObj);
  const meta = parsed.success ? parsed.data : {};

  const statusCandidate = meta.statusCode ?? meta.status;

  const codeCandidate =
    meta.code !== undefined
      ? String(meta.code)
      : statusCandidate !== undefined
        ? `HTTP_${statusCandidate}`
        : undefined;

  const retriableCandidate =
    meta.isRetryable ??
    meta.retriable ??
    (statusCandidate !== undefined
      ? statusCandidate === 429 || statusCandidate >= 500
      : undefined);

  const structured: MutableErrorFields = {
    type: errorObj.name || "Error",
    message: errorObj.message,
  };

  if (codeCandidate !== undefined) {
    structured.code = codeCandidate;
  }

  if (statusCandidate !== undefined) {
    structured.provider_status = statusCandidate;
  }

  if (retriableCandidate !== undefined) {
    structured.retriable = retriableCandidate;
  }

  return structured;
}

/** Request-scoped identity copied onto every span in the unit of work. */
export interface RequestContext {
  "request.id"?: string;
  "user.id"?: string;
  "http.route"?: string;
  "reaction.id"?: string;
  "source.host"?: string;
}

export interface TraceCarrier {
  readonly traceparent?: string;
  readonly tracestate?: string;
  readonly requestId?: string;
}

interface RequestStore {
  readonly fields: RequestContext;
  readonly rootSpan: Span;
  readonly wideEvent: NodeWideEventSnapshot;
}

interface WideEventStoreView {
  readonly rootSpan: Span;
  readonly wideEvent: NodeWideEventSnapshot;
}

interface TraceHeaderCarrier {
  traceparent?: string;
  tracestate?: string;
}

const requestContext = new AsyncLocalStorage<RequestStore>();

function getTracer() {
  ensureTelemetry();

  return trace.getTracer(TRACER_NAME);
}

function applyRequestContextToSpan(span: Span, fields: RequestContext): void {
  if (fields["request.id"] !== undefined) {
    span.setAttribute("request.id", fields["request.id"]);
  }

  if (fields["user.id"] !== undefined) {
    span.setAttribute("user.id", fields["user.id"]);
  }

  if (fields["http.route"] !== undefined) {
    span.setAttribute("http.route", fields["http.route"]);
  }

  if (fields["reaction.id"] !== undefined) {
    span.setAttribute("reaction.id", fields["reaction.id"]);
  }

  if (fields["source.host"] !== undefined) {
    span.setAttribute("source.host", fields["source.host"]);
  }
}

/**
 * Wrap an I/O or business-operation function where it is defined:
 *
 *   export const fetchViaFxTwitter = traced("importer.fetchViaFxTwitter", async (...) => { ... });
 *
 * Span names are stable and low-cardinality; IDs go in attributes.
 */
export function traced<A extends unknown[], R>(
  name: string,
  fn: (...args: A) => Promise<R>,
): (...args: A) => Promise<R> {
  return (...args) =>
    getTracer().startActiveSpan(name, async (span) => {
      try {
        const result = await fn(...args);
        span.setAttribute("outcome", "success");

        return result;
      } catch (caught) {
        const errorObj =
          caught instanceof Error ? caught : new Error(String(caught));

        span.recordException(errorObj);
        span.setStatus({
          code: SpanStatusCode.ERROR,
          message: errorObj.message,
        });
        span.setAttribute("outcome", "error");
        throw caught;
      } finally {
        span.end();
      }
    });
}

/**
 * Run one Convex Node action (unit of work) under a root span that also acts
 * as its canonical wide event. Continues W3C traceparent, attaches environment
 * context, enriches via `enrich()`, records duration & outcome in `finally`,
 * and flushes before the action returns.
 */
export async function runActionSpan<R>(
  options: {
    readonly name: string;
    readonly kind?: SpanKind;
    readonly carrier?: TraceCarrier;
    readonly initial?: RequestContext;
    readonly samplingConfig?: TailSamplingConfig;
  },
  run: (span: Span) => Promise<R>,
): Promise<R> {
  const tracer = getTracer();
  const extractCarrier: TraceHeaderCarrier = {};

  if (options.carrier?.traceparent) {
    extractCarrier.traceparent = options.carrier.traceparent;
  }

  if (options.carrier?.tracestate) {
    extractCarrier.tracestate = options.carrier.tracestate;
  }

  const parent = propagation.extract(context.active(), extractCarrier);

  const initial: RequestContext = {
    "request.id":
      options.initial?.["request.id"] ??
      options.carrier?.requestId ??
      randomUUID(),
    ...options.initial,
  };

  const startMs = Date.now();

  const wideEvent: NodeWideEventSnapshot = {
    operation: options.name,
    timestamp: new Date(startMs).toISOString(),
    ...initial,
  };

  try {
    return await tracer.startActiveSpan(
      options.name,
      { kind: options.kind ?? SpanKind.SERVER },
      parent,
      (span) =>
        requestContext.run(
          { fields: { ...initial }, rootSpan: span, wideEvent },
          async () => {
            const samplingCfg =
              options.samplingConfig ?? getTailSamplingConfigFromEnv();

            const spanCtx = span.spanContext();

            if (samplingCfg.enabled) {
              beginTailSampledTrace(spanCtx.traceId, spanCtx.spanId);
            }

            applyRequestContextToSpan(span, initial);
            span.setAttribute("env.runtime", "node");
            span.setAttribute("env.node_version", process.version);

            try {
              const result = await run(span);
              wideEvent.outcome = "success";
              span.setAttribute("outcome", "success");

              return result;
            } catch (caught) {
              const errorObj =
                caught instanceof Error ? caught : new Error(String(caught));

              const structured = extractErrorContext(errorObj);
              wideEvent.outcome = "error";
              wideEvent.error = structured;
              span.recordException(errorObj);
              span.setStatus({
                code: SpanStatusCode.ERROR,
                message: errorObj.message,
              });
              span.setAttribute("outcome", "error");
              span.setAttribute("error.type", structured.type);
              span.setAttribute("error.message", structured.message);

              if (structured.code !== undefined) {
                span.setAttribute("error.code", structured.code);
              }

              if (structured.provider_status !== undefined) {
                span.setAttribute(
                  "error.provider_status",
                  structured.provider_status,
                );
              }

              if (structured.retriable !== undefined) {
                span.setAttribute("error.retriable", structured.retriable);
              }

              throw caught;
            } finally {
              const durationMs = Math.max(0, Date.now() - startMs);
              wideEvent.duration_ms = durationMs;
              span.setAttribute("duration_ms", durationMs);

              if (samplingCfg.enabled) {
                const decision = shouldSample(wideEvent, samplingCfg);
                setTailSamplingDecision(spanCtx.traceId, decision);

                if (decision.keep) {
                  span.setAttribute("sampling.reason", decision.reason);
                  span.setAttribute("SampleRate", decision.honeycombSampleRate);
                }
              }

              span.end();
            }
          },
        ),
    );
  } finally {
    await flushTelemetry();
  }
}

/**
 * Set request-scoped identity as soon as it becomes known (e.g. after auth).
 * Writes immediately to the root span, wide event, and active span as well as
 * future child spans.
 */
export function setRequestContext(fields: RequestContext): void {
  const store = requestContext.getStore();

  if (!store) return;

  Object.assign(store.fields, fields);
  Object.assign(store.wideEvent, fields);
  applyRequestContextToSpan(store.rootSpan, fields);
  const active = trace.getActiveSpan();

  if (active && active !== store.rootSpan) {
    applyRequestContextToSpan(active, fields);
  }
}

export function getRootSpan(): Span | undefined {
  return requestContext.getStore()?.rootSpan;
}

export function getWideEventState(): WideEventStoreView | undefined {
  const store = requestContext.getStore();

  if (!store) return undefined;

  return { rootSpan: store.rootSpan, wideEvent: store.wideEvent };
}

export function getRequestContext(): RequestContext | undefined {
  return requestContext.getStore()?.fields;
}

/** Extract current W3C traceparent/tracestate + requestId for async propagation. */
export function getActiveTraceCarrier(): TraceCarrier {
  const carrier: TraceHeaderCarrier = {};
  propagation.inject(context.active(), carrier);

  return {
    traceparent: carrier.traceparent,
    tracestate: carrier.tracestate,
    requestId: requestContext.getStore()?.fields["request.id"],
  };
}

/**
 * Single outgoing HTTP wrapper for Convex Node actions.
 * Creates a CLIENT span with stripped URL (no query string).
 * Does NOT send W3C traceparent or x-request-id to third-party hosts by default;
 * pass `{ propagate: true }` only for calls to our own services.
 */
// otel-ignore-next-line: tracing helper itself; opens its own CLIENT span
export async function tracedFetch(
  url: string,
  init: RequestInit = {},
  options?: { readonly propagate?: boolean },
): Promise<Response> {
  const method = (init.method ?? "GET").toUpperCase();
  const target = new URL(url);

  return getTracer().startActiveSpan(
    `HTTP ${method}`,
    {
      kind: SpanKind.CLIENT,
      attributes: {
        "http.request.method": method,
        "server.address": target.hostname,
        "url.full": `${target.origin}${target.pathname}`,
      },
    },
    async (span) => {
      try {
        const headers = new Headers(init.headers);

        if (options?.propagate) {
          const carrier: TraceHeaderCarrier = {};
          propagation.inject(context.active(), carrier);

          if (carrier.traceparent) {
            headers.set("traceparent", carrier.traceparent);
          }

          if (carrier.tracestate) {
            headers.set("tracestate", carrier.tracestate);
          }

          const requestId = requestContext.getStore()?.fields["request.id"];

          if (requestId) {
            headers.set("x-request-id", requestId);
          }
        }

        const response = await fetch(url, { ...init, headers });
        span.setAttribute("http.response.status_code", response.status);

        if (response.status >= 500) {
          span.setStatus({
            code: SpanStatusCode.ERROR,
            message: `HTTP ${response.status}`,
          });
          span.setAttribute("outcome", "error");
        } else {
          span.setAttribute("outcome", "success");
        }

        return response;
      } catch (caught) {
        const errorObj =
          caught instanceof Error ? caught : new Error(String(caught));

        span.recordException(errorObj);
        span.setStatus({
          code: SpanStatusCode.ERROR,
          message: errorObj.message,
        });
        span.setAttribute("outcome", "error");
        throw caught;
      } finally {
        span.end();
      }
    },
  );
}

/** Registered with TracerProvider so every child span starts with request context. */
export class RequestContextProcessor implements SpanProcessor {
  onStart(span: SdkSpan, _parent: Context): void {
    const store = requestContext.getStore();

    if (store) {
      applyRequestContextToSpan(span, store.fields);
    }
  }

  onEnd(_span: ReadableSpan): void {}

  shutdown(): Promise<void> {
    return Promise.resolve();
  }

  forceFlush(): Promise<void> {
    return Promise.resolve();
  }
}
