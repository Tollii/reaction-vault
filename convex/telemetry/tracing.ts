"use node";

import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import {
  context,
  propagation,
  SpanKind,
  SpanStatusCode,
  trace,
  type AttributeValue,
  type Context,
  type Span,
} from "@opentelemetry/api";
import type {
  ReadableSpan,
  Span as SdkSpan,
  SpanProcessor,
} from "@opentelemetry/sdk-trace";
import { ensureTelemetry, flushTelemetry, getServiceEnvironment } from "./sdk";
import {
  getTailSamplingConfigFromEnv,
  shouldSample,
  type TailSamplingConfig,
  type WideEventFields,
} from "./wideEvent";

const TRACER_NAME = "reaction-vault.convex";

/** Request-scoped identity copied onto every span in the unit of work. */
export interface RequestContext {
  "request.id"?: string;
  "user.id"?: string;
  "http.route"?: string;
  "reaction.id"?: string;
  "source.host"?: string;
}

export interface TraceCarrier {
  traceparent?: string;
  tracestate?: string;
  requestId?: string;
}

interface RequestStore {
  fields: RequestContext;
  rootSpan: Span;
  wideEvent: WideEventFields;
}

const requestContext = new AsyncLocalStorage<RequestStore>();

function getTracer() {
  ensureTelemetry();
  return trace.getTracer(TRACER_NAME);
}

function toSpanAttributes(
  fields: RequestContext,
): Record<string, AttributeValue> {
  const attrs: Record<string, AttributeValue> = {};
  for (const [key, value] of Object.entries(fields)) {
    if (value !== undefined) attrs[key] = value;
  }
  return attrs;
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
      } catch (err) {
        span.recordException(
          err instanceof Error ? err : new Error(String(err)),
        );
        span.setStatus({
          code: SpanStatusCode.ERROR,
          message: err instanceof Error ? err.message : String(err),
        });
        span.setAttribute("outcome", "error");
        throw err;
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
    name: string;
    kind?: SpanKind;
    carrier?: TraceCarrier;
    initial?: RequestContext;
    samplingConfig?: TailSamplingConfig;
  },
  run: (span: Span) => Promise<R>,
): Promise<R> {
  const tracer = getTracer();
  const extractCarrier: Record<string, string> = {};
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

  const env = getServiceEnvironment();
  const startMs = Date.now();
  const wideEvent: WideEventFields = {
    operation: options.name,
    timestamp: new Date(startMs).toISOString(),
    ...initial,
    env: {
      service: env.service,
      version: env.version,
      commit_hash: env.commit_hash,
      region: env.region,
      environment: env.environment,
      runtime: "node",
      node_version: process.version,
    },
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
            span.setAttributes({
              ...toSpanAttributes(initial),
              "env.runtime": "node",
              "env.node_version": process.version,
            });
            try {
              const result = await run(span);
              wideEvent.outcome = "success";
              span.setAttribute("outcome", "success");
              return result;
            } catch (err) {
              const errorObj = err instanceof Error ? err : new Error(String(err));
              wideEvent.outcome = "error";
              wideEvent.error = {
                type: errorObj.name,
                message: errorObj.message,
              };
              span.recordException(errorObj);
              span.setStatus({
                code: SpanStatusCode.ERROR,
                message: errorObj.message,
              });
              span.setAttributes({
                outcome: "error",
                "error.type": errorObj.name,
                "error.message": errorObj.message,
              });
              throw err;
            } finally {
              const durationMs = Math.max(0, Date.now() - startMs);
              wideEvent.duration_ms = durationMs;
              span.setAttribute("duration_ms", durationMs);

              const samplingCfg =
                options.samplingConfig ?? getTailSamplingConfigFromEnv();
              if (samplingCfg.enabled) {
                const decision = shouldSample(wideEvent, samplingCfg);
                span.setAttributes({
                  "sampling.keep": decision.keep,
                  sample_rate: decision.sampleRate,
                  "sampling.reason": decision.reason,
                });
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
  const attrs = toSpanAttributes(fields);
  store.rootSpan.setAttributes(attrs);
  const active = trace.getActiveSpan();
  if (active && active !== store.rootSpan) {
    active.setAttributes(attrs);
  }
}

export function getRootSpan(): Span | undefined {
  return requestContext.getStore()?.rootSpan;
}

export function getWideEventState():
  | { rootSpan: Span; wideEvent: WideEventFields }
  | undefined {
  const store = requestContext.getStore();
  if (!store) return undefined;
  return { rootSpan: store.rootSpan, wideEvent: store.wideEvent };
}

export function getRequestContext(): RequestContext | undefined {
  return requestContext.getStore()?.fields;
}

export function setRootOutcome(
  attributes: Record<string, AttributeValue>,
): void {
  requestContext.getStore()?.rootSpan.setAttributes(attributes);
}

/** Extract current W3C traceparent/tracestate + requestId for async propagation. */
export function getActiveTraceCarrier(): TraceCarrier {
  const carrier: Record<string, string> = {};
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
  options?: { propagate?: boolean },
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
          const carrier: Record<string, string> = {};
          propagation.inject(context.active(), carrier);
          for (const [key, value] of Object.entries(carrier)) {
            headers.set(key, value);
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
      } catch (err) {
        span.recordException(
          err instanceof Error ? err : new Error(String(err)),
        );
        span.setStatus({
          code: SpanStatusCode.ERROR,
          message: err instanceof Error ? err.message : String(err),
        });
        span.setAttribute("outcome", "error");
        throw err;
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
      span.setAttributes(toSpanAttributes(store.fields));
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
