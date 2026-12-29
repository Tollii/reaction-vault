// Stands in for the `tracing` export of "cloudflare:workers" and keeps every span for assertions.
import assert from "node:assert/strict";
import { AsyncLocalStorage } from "node:async_hooks";

const active = new AsyncLocalStorage();
export const spans = [];

class TestSpan {
  attributes = {};
  exceptions = [];
  status = "unset";
  ended = false;
  constructor(name) {
    this.name = name;
    this.parent = active.getStore();
    spans.push(this);
  }
  setAttribute(key, value) {
    assert.ok(!this.ended, `${key} was set on ${this.name} after it ended`);
    this.attributes[key] = value;
    return this;
  }
  setAttributes(fields) {
    for (const [key, value] of Object.entries(fields)) this.setAttribute(key, value);
    return this;
  }
  setStatus({ code }) { this.status = code; return this; }
  updateName(name) { this.name = name; return this; }
  recordException(exception) { this.exceptions.push(exception); }
}

async function enterSpan(name, callback) {
  const span = new TestSpan(name);
  return active.run(span, async () => {
    try { return await callback(span); } finally { span.ended = true; }
  });
}

export const tracing = { enterSpan, getActiveSpan: () => active.getStore() };

/** Runs a handler the way the platform does: inside a root span it opened itself. */
export const invoke = (handler) => active.run(undefined, () => enterSpan("invocation", handler));

/** The newest span with this name. */
export function lastSpan(name) {
  return spans.findLast((s) => s.name === name) ?? assert.fail(`no span named ${name}: ${spans.map((s) => s.name)}`);
}
