import {
  context,
  createContextKey,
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

interface ClientRootState {
  span: Span;
  fields: ClientRequestContext;
}

export interface ClientActionScope {
  readonly span: Span;
  readonly context: Context;
  readonly carrier: ClientTraceCarrier;
  fetch: (
    url: string,
    init?: RequestInit,
    options?: { ownOrigins?: Iterable<string> },
  ) => Promise<Response>;
  withContext: <T>(fn: () => Promise<T>) => Promise<T>;
}

const CLIENT_ROOT_KEY = createContextKey("reaction-vault.client.root");

let currentUserId: string | undefined;

function getTracer() {
  ensureClientTelemetry();
  return trace.getTracer(TRACER_NAME);
}

function getRootState(ctx: Context): ClientRootState | undefined {
  return ctx.getValue(CLIENT_ROOT_KEY) as ClientRootState | undefined;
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

/**
 * Origins controlled by this app whose CORS config accepts W3C traceparent/x-request-id.
 * Deliberately excludes `*.convex.cloud` storage URLs so browser uploads and media GETs
 * stay simple requests / never break on Convex storage CORS preflights.
 */
function getOwnOrigins(): Set<string> {
  const origins = new Set<string>();
  if (typeof window !== "undefined" && window.location?.origin) {
    origins.add(window.location.origin);
  }
  const viteEnv = (import.meta as { env?: Record<string, string | undefined> }).env;
  for (const raw of [viteEnv?.VITE_CONVEX_SITE_URL, viteEnv?.VITE_CONVEX_URL]) {
    if (!raw) continue;
    try {
      const parsed = new URL(raw);
      if (parsed.hostname.endsWith(".convex.site")) {
        origins.add(parsed.origin);
      } else if (parsed.hostname.endsWith(".convex.cloud")) {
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
}

export function getClientRootSpan(ctx: Context = context.active()): Span | undefined {
  return getRootState(ctx)?.span;
}

export function getClientTraceCarrier(
  ctx: Context = context.active(),
): ClientTraceCarrier {
  const carrier: Record<string, string> = {};
  propagation.inject(ctx, carrier);
  return {
    traceparent: carrier.traceparent,
    tracestate: carrier.tracestate,
    requestId: getRootState(ctx)?.fields["request.id"],
  };
}

/**
 * Wrap a client I/O helper at its definition.
 * Pass an explicit `parentContext` when calling after an `await` (or use `scope.withContext`).
 */
export function tracedClient<A extends unknown[], R>(
  name: string,
  fn: (...args: A) => Promise<R>,
): (...args: A) => Promise<R> {
  return (...args) =>
    getTracer().startActiveSpan(name, {}, context.active(), async (span) => {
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
 * Run a browser user action under an isolated root span.
 * Context is stored on an explicit OTel Context key (no shared module global)
 * and exposed on `scope` so calls after `await` and concurrent actions never collide.
 */
export async function runClientActionSpan<R>(
  options: {
    name: string;
    route?: string;
    initial?: ClientRequestContext;
  },
  run: (scope: ClientActionScope) => Promise<R>,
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

  const tracer = getTracer();
  const span = tracer.startSpan(options.name, { kind: SpanKind.CLIENT });
  span.setAttributes(toAttributes(fields));

  const rootCtx = trace
    .setSpan(context.active(), span)
    .setValue(CLIENT_ROOT_KEY, { span, fields } satisfies ClientRootState);

  const scope: ClientActionScope = {
    span,
    context: rootCtx,
    carrier: getClientTraceCarrier(rootCtx),
    fetch: (url, init, fetchOpts) =>
      tracedClientFetch(url, init, { ...fetchOpts, parentContext: rootCtx }),
    withContext: <T>(fn: () => Promise<T>) => context.with(rootCtx, fn),
  };

  try {
    const result = await context.with(rootCtx, () => run(scope));
    span.setAttribute("outcome", "success");
    return result;
  } catch (err) {
    span.recordException(err instanceof Error ? err : new Error(String(err)));
    span.setStatus({
      code: SpanStatusCode.ERROR,
      message: err instanceof Error ? err.message : String(err),
    });
    span.setAttribute("outcome", "error");
    throw err;
  } finally {
    span.end();
  }
}

/**
 * Outgoing browser fetch wrapper.
 * Strips query/fragment from url.full for privacy, and injects W3C traceparent
 * ONLY for calls to the app's own HTTP origins (never third parties or storage buckets).
 */
// otel-ignore-next-line: tracing helper itself; opens its own CLIENT span
export async function tracedClientFetch(
  url: string,
  init: RequestInit = {},
  options?: { ownOrigins?: Iterable<string>; parentContext?: Context },
): Promise<Response> {
  const method = (init.method ?? "GET").toUpperCase();
  const baseHref =
    typeof window !== "undefined" ? window.location.href : "http://localhost";
  const target = new URL(url, baseHref);
  const allowedOrigins = options?.ownOrigins
    ? new Set(options.ownOrigins)
    : getOwnOrigins();
  const isOwnOrigin = allowedOrigins.has(target.origin);
  const parentCtx = options?.parentContext ?? context.active();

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
    parentCtx,
    async (span) => {
      try {
        const headers = new Headers(init.headers);
        if (isOwnOrigin) {
          const spanCtx = trace.setSpan(parentCtx, span);
          const carrier: Record<string, string> = {};
          propagation.inject(spanCtx, carrier);
          for (const [key, value] of Object.entries(carrier)) {
            headers.set(key, value);
          }
          const reqId = getRootState(parentCtx)?.fields["request.id"];
          if (reqId) {
            headers.set("x-request-id", reqId);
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
  onStart(span: SdkSpan, parentContext: Context): void {
    const rootState = getRootState(parentContext);
    if (rootState) {
      span.setAttributes(toAttributes(rootState.fields));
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
