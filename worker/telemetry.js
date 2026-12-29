/**
 * The only file that touches the tracer. Cloudflare opens the root span of every invocation and spans
 * for fetch, D1, R2 and Images by itself; this adds one wide event per unit of work on top.
 * Conventions and the field list: docs/observability.md.
 */

import { AsyncLocalStorage } from "node:async_hooks";
import { tracing } from "cloudflare:workers";

const units = new AsyncLocalStorage();

/** Background work can outlive the request it started in, so a finished unit no longer accepts fields. */
const currentUnit = () => {
  const unit = units.getStore();
  return unit && !unit.ended ? unit : null;
};

/** Adds a field to the current unit of work. Primitives only; never names, emails, tokens or free text. */
export function enrich(key, value) {
  if (value === null || value === undefined) return;
  if (!["string", "number", "boolean"].includes(typeof value)) throw new TypeError(`Telemetry field ${key} must be a primitive`);
  currentUnit()?.span.setAttribute(key, value);
}

/** Records the matched route, which also names the root span. Only the request's own unit calls this. */
export function enrichRoute(method, route) {
  enrich("app.route", route);
  currentUnit()?.span.updateName(`${method} ${route}`);
}

/** Error messages can hold the input that failed, so only types and stack frames are recorded. */
function stackWithoutMessages(err) {
  const parts = [];
  for (let e = err; e instanceof Error; e = e.cause) {
    parts.push([e.name, ...(e.stack || "").split("\n").filter((line) => /^\s+at /.test(line))].join("\n"));
  }
  return parts.join("\n ---> ");
}

/**
 * Records an error on the current unit of work. Call it where an error is handled; one that escapes the
 * unit is recorded already. An error with a `refusal` code is an answer the app meant to give, not a failure.
 * One with a `failure` code says more than its class name does.
 */
export function recordError(err) {
  const unit = currentUnit();
  if (!unit) return;
  if (err?.refusal) return enrich("refusal", err.refusal);
  const type = err?.failure || (err instanceof Error ? err.name : typeof err);
  unit.failed = true;
  unit.span.setAttribute("error.type", type);
  unit.span.setStatus({ code: "error" });
  unit.span.recordException({ name: type, stack: stackWithoutMessages(err) });
}

async function runUnit(span, fn) {
  const unit = { span, failed: false, ended: false };
  return units.run(unit, async () => {
    try {
      return await fn();
    } catch (err) {
      recordError(err);
      throw err;
    } finally {
      enrich("outcome", unit.failed ? "error" : "success");
      unit.ended = true;
    }
  });
}

/** Wraps a job or batch item at its definition, giving each run its own span and event. */
export const unitOfWork = (name, fn) => (...args) => tracing.enterSpan(name, (span) => runUnit(span, () => fn(...args)));

/** Wraps the fetch handler. The platform's root span is the request's event. */
export const tracedFetchHandler = (handler) => (request, env, ctx) => {
  const span = tracing.getActiveSpan();
  if (!span) return handler(request, env, ctx);
  // The platform records the full URL; sign-in callbacks carry a code in theirs
  const url = new URL(request.url);
  if (url.search) span.setAttributes({ "url.full": url.origin + url.pathname, "url.query": "" });
  return runUnit(span, () => handler(request, env, ctx));
};

/** Wraps the scheduled handler. The platform's root span is the cron run's event. */
export const tracedScheduledHandler = (handler) => (event, env, ctx) => {
  const span = tracing.getActiveSpan();
  return span ? runUnit(span, () => handler(event, env, ctx)) : handler(event, env, ctx);
};
