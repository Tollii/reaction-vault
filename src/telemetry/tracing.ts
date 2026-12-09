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
import { ensureClientTelemetry } from "./sdk";

const TRACER_NAME = "reaction-vault.web";

export interface ClientRequestContext {
  "request.id"?: string;
  "user.id"?: string;
  "http.route"?: string;
  "reaction.id"?: string;
}

export interface ClientTraceCarrier {
  traceparent?: string;
  tracestate?: string;
  requestId?: string;
}

let currentUserId: string | undefined;
let activeRoot: { span: Span; fields: ClientRequestContext } | null = null;

function getTracer() {
  ensureClientTelemetry();
  return trace.getTracer(TRACER_NAME);
}

function toAttributes(
  fields: ClientRequestContext,
): Record<string, AttributeValue> {
  const attrs: Record<string, AttributeValue> = {};
  for (const [key, value] of Object.entries(fields)) {
    if (value !== undefined) attrs[key] = value;
  }
  return attrs;
}

function getOwnOrigins(): Set<string> {
  const origins = new Set<string>();
  if (typeof window !== "undefined" && window.location?.origin) {
    origins.add(window.location.origin);
  }
  const viteEnv = (import.meta as { env?: Record<string, string | undefined> }).env;
  for (const raw of [viteEnv?.VITE_CONVEX_URL, viteEnv?.VITE_CONVEX_SITE_URL]) {
    if (!raw) continue;
    try {
      const parsed = new URL(raw);
      origins.add(parsed.origin);
      if (parsed.hostname.endsWith(".convex.cloud")) {
        origins.add(
          `${parsed.protocol}//${parsed.hostname.replace(/\.convex\.cloud$/, ".convex.site")}`,
        );
      }
    } catch {
      // ignore invalid URL
    }
  }
  return origins;
}

export function setClientUserId(userId: string | undefined): void {
  currentUserId = userId;
  if (activeRoot && userId) {
    activeRoot.fields["user.id"] = userId;
    activeRoot.span.setAttribute("user.id", userId);
  }
}

export function getActiveClientRootSpan(): Span | undefined {
  return activeRoot?.span;
}

export function getClientTraceCarrier(): ClientTraceCarrier {
  const carrier: Record<string, string> = {};
  propagation.inject(context.active(), carrier);
  return {
    traceparent: carrier.traceparent,
    tracestate: carrier.tracestate,
    requestId: activeRoot?.fields["request.id"],
  };
}

/**
 * Wrap a client I/O helper at its definition.
 */
export function tracedClient<A extends unknown[], R>(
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
 * Root span for a user action (upload, search, X import, copy/share).
 */
export async function runClientActionSpan<R>(
  options: {
    name: string;
    route?: string;
    initial?: ClientRequestContext;
  },
  run: (span: Span, carrier: ClientTraceCarrier) => Promise<R>,
): Promise<R> {
  const requestId =
    options.initial?.["request.id"] ??
    (typeof crypto !== "undefined" && "randomUUID" in crypto
      ? crypto.randomUUID()
      : `${Date.now()}-${Math.random().toString(16).slice(2)}`);

  const route =
    options.route ??
    (typeof window !== "undefined" ? window.location.pathname : "/");

  const fields: ClientRequestContext = {
    "request.id": requestId,
    "http.route": route,
    ...(currentUserId ? { "user.id": currentUserId } : {}),
    ...options.initial,
  };

  return getTracer().startActiveSpan(
    options.name,
    { kind: SpanKind.CLIENT },
    async (span) => {
      const previous = activeRoot;
      activeRoot = { span, fields };
      span.setAttributes(toAttributes(fields));
      try {
        const carrier = getClientTraceCarrier();
        const result = await run(span, carrier);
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
        activeRoot = previous;
      }
    },
  );
}

/**
 * Outgoing browser fetch wrapper.
 * Strips query/fragment from url.full for privacy, and injects W3C traceparent
 * ONLY for calls to the app's own origins (never third-party origins).
 */
// otel-ignore-next-line: tracing helper itself; opens its own CLIENT span
export async function tracedClientFetch(
  url: string,
  init: RequestInit = {},
  options?: { ownOrigins?: Iterable<string> },
): Promise<Response> {
  const method = (init.method ?? "GET").toUpperCase();
  const baseHref =
    typeof window !== "undefined" ? window.location.href : "http://localhost";
  const target = new URL(url, baseHref);
  const allowedOrigins = options?.ownOrigins
    ? new Set(options.ownOrigins)
    : getOwnOrigins();
  const isOwnOrigin = allowedOrigins.has(target.origin);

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
        if (isOwnOrigin) {
          const carrier: Record<string, string> = {};
          propagation.inject(context.active(), carrier);
          for (const [key, value] of Object.entries(carrier)) {
            headers.set(key, value);
          }
          if (activeRoot?.fields["request.id"]) {
            headers.set("x-request-id", activeRoot.fields["request.id"]);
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

export class ClientContextProcessor implements SpanProcessor {
  onStart(span: SdkSpan, _parent: Context): void {
    if (activeRoot) {
      span.setAttributes(toAttributes(activeRoot.fields));
    } else if (currentUserId) {
      span.setAttribute("user.id", currentUserId);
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
