import { SpanKind, SpanStatusCode } from "@opentelemetry/api";
import { InMemorySpanExporter } from "@opentelemetry/sdk-trace";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  runHttpActionSpan,
  setEdgeExporterForTests,
  type EdgeSpanRecord,
} from "../convex/telemetry/edge";
import {
  resetTelemetryForTests,
  startTelemetry,
} from "../convex/telemetry/sdk";
import {
  runActionSpan,
  setRequestContext,
  traced,
  tracedFetch,
} from "../convex/telemetry/tracing";
import {
  resetClientTelemetryForTests,
  startClientTelemetry,
} from "../src/telemetry/sdk";
import {
  runClientActionSpan,
  setClientUserId,
  tracedClient,
  tracedClientFetch,
} from "../src/telemetry/tracing";

describe("Node OpenTelemetry tracing (convex/telemetry)", () => {
  let exporter: InMemorySpanExporter;

  beforeEach(async () => {
    await resetTelemetryForTests();
    exporter = new InMemorySpanExporter();
    startTelemetry({ exporter, useSimpleProcessor: true });
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await resetTelemetryForTests();
  });

  it("produces a root span and child spans carrying request context", async () => {
    const childOp = traced("reactions.loadAndTag", async (id: string) => {
      return `tagged:${id}`;
    });

    const result = await runActionSpan(
      {
        name: "ai.indexReaction",
        kind: SpanKind.CONSUMER,
        initial: { "request.id": "req-101", "reaction.id": "rx_42" },
      },
      async () => {
        setRequestContext({ "user.id": "user_77" });
        return await childOp("rx_42");
      },
    );

    expect(result).toBe("tagged:rx_42");

    const spans = exporter.getFinishedSpans();
    expect(spans).toHaveLength(2);

    const child = spans.find((s) => s.name === "reactions.loadAndTag");
    const root = spans.find((s) => s.name === "ai.indexReaction");
    expect(root).toBeDefined();
    expect(child).toBeDefined();

    expect(child!.spanContext().traceId).toBe(root!.spanContext().traceId);
    expect(child!.parentSpanContext?.spanId).toBe(root!.spanContext().spanId);

    // Both root and child carry the request context
    expect(root!.attributes["request.id"]).toBe("req-101");
    expect(root!.attributes["user.id"]).toBe("user_77");
    expect(root!.attributes["reaction.id"]).toBe("rx_42");
    expect(child!.attributes["request.id"]).toBe("req-101");
    expect(child!.attributes["user.id"]).toBe("user_77");
    expect(child!.attributes["reaction.id"]).toBe("rx_42");
  });

  it("continues an incoming W3C traceparent trace id", async () => {
    const incomingTraceId = "4bf92f3577b34da6a3ce929d0e0e4736";
    const incomingParentId = "00f067aa0ba902b7";
    const traceparent = `00-${incomingTraceId}-${incomingParentId}-01`;

    await runActionSpan(
      {
        name: "ai.semanticSearch",
        carrier: { traceparent, requestId: "req-202" },
      },
      async () => "ok",
    );

    const [root] = exporter.getFinishedSpans();
    expect(root.spanContext().traceId).toBe(incomingTraceId);
    expect(root.parentSpanContext?.spanId).toBe(incomingParentId);
    expect(root.attributes["request.id"]).toBe("req-202");
  });

  it("injects W3C traceparent on outgoing tracedFetch calls and strips query strings", async () => {
    let capturedTraceparent: string | null = null;
    let capturedRequestId: string | null = null;

    vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, init) => {
      const headers = new Headers(init?.headers);
      capturedTraceparent = headers.get("traceparent");
      capturedRequestId = headers.get("x-request-id");
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    });

    await runActionSpan(
      {
        name: "importer.importFromXUrl",
        initial: { "request.id": "req-303" },
      },
      async () => {
        await tracedFetch("https://api.fxtwitter.com/cat/status/123?secret=1");
      },
    );

    const spans = exporter.getFinishedSpans();
    const root = spans.find((s) => s.name === "importer.importFromXUrl")!;
    const clientSpan = spans.find((s) => s.name === "HTTP GET")!;

    expect(capturedTraceparent).toBeTruthy();
    expect(capturedTraceparent).toContain(root.spanContext().traceId);
    expect(capturedTraceparent).toContain(clientSpan.spanContext().spanId);
    expect(capturedRequestId).toBe("req-303");
    expect(clientSpan.attributes["url.full"]).toBe(
      "https://api.fxtwitter.com/cat/status/123",
    );
    expect(clientSpan.attributes["http.response.status_code"]).toBe(200);
  });

  it("marks the root span as ERROR when the action throws", async () => {
    await expect(
      runActionSpan({ name: "ai.indexReaction" }, async () => {
        throw new Error("Upstream model timeout");
      }),
    ).rejects.toThrow("Upstream model timeout");

    const [root] = exporter.getFinishedSpans();
    expect(root.status.code).toBe(SpanStatusCode.ERROR);
    expect(root.attributes.outcome).toBe("error");
    expect(root.events.some((e) => e.name === "exception")).toBe(true);
  });
});

describe("V8 Edge HTTP action tracing (convex/telemetry/edge)", () => {
  const exported: EdgeSpanRecord[] = [];

  beforeEach(() => {
    exported.length = 0;
    setEdgeExporterForTests((_payload, span) => {
      exported.push(span);
    });
  });

  afterEach(() => {
    setEdgeExporterForTests(null);
  });

  it("continues incoming traceparent and marks 5xx response as ERROR", async () => {
    const incomingTraceId = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    const incomingParentId = "bbbbbbbbbbbbbbbb";
    const req = new Request("https://example.convex.site/ingest?token=hidden", {
      method: "POST",
      headers: {
        traceparent: `00-${incomingTraceId}-${incomingParentId}-01`,
        "x-request-id": "req-edge-500",
      },
    });

    const res = await runHttpActionSpan(
      { name: "POST /ingest", route: "/ingest", request: req },
      async (span) => {
        span.setAttributes({ "user.id": "user_edge" });
        return new Response(JSON.stringify({ error: "boom" }), { status: 500 });
      },
    );

    expect(res.status).toBe(500);
    expect(exported).toHaveLength(1);
    expect(exported[0].traceId).toBe(incomingTraceId);
    expect(exported[0].parentSpanId).toBe(incomingParentId);
    expect(exported[0].status.code).toBe(2);
    expect(exported[0].attributes["http.response.status_code"]).toBe(500);
    expect(exported[0].attributes["user.id"]).toBe("user_edge");
    expect(exported[0].attributes["url.path"]).toBe("/ingest");
  });
});

describe("Browser client tracing (src/telemetry)", () => {
  let exporter: InMemorySpanExporter;

  beforeEach(async () => {
    await resetClientTelemetryForTests();
    exporter = new InMemorySpanExporter();
    startClientTelemetry({ exporter, useSimpleProcessor: true });
    setClientUserId("user_web_1");
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    setClientUserId(undefined);
    await resetClientTelemetryForTests();
  });

  it("injects traceparent on own-origin calls and omits it on third-party calls", async () => {
    const seenHeaders = new Map<string, Headers>();
    vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
      seenHeaders.set(String(url), new Headers(init?.headers));
      return new Response("ok", { status: 200 });
    });

    const uploadStep = tracedClient("client.uploadStep", async () => {
      await tracedClientFetch(
        "https://reaction-vault.vercel.app/api/upload?sig=abc",
        { method: "POST" },
        { ownOrigins: ["https://reaction-vault.vercel.app"] },
      );
      await tracedClientFetch(
        "https://cdn.thirdparty.example/meme.png?token=xyz",
        { method: "GET" },
        { ownOrigins: ["https://reaction-vault.vercel.app"] },
      );
    });

    await runClientActionSpan(
      { name: "ui.uploadReactions", route: "/" },
      async () => {
        await uploadStep();
      },
    );

    const ownHeaders = seenHeaders.get(
      "https://reaction-vault.vercel.app/api/upload?sig=abc",
    );
    const thirdPartyHeaders = seenHeaders.get(
      "https://cdn.thirdparty.example/meme.png?token=xyz",
    );

    expect(ownHeaders?.get("traceparent")).toMatch(/^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/);
    expect(thirdPartyHeaders?.get("traceparent")).toBeNull();

    const spans = exporter.getFinishedSpans();
    expect(spans.some((s) => s.name === "ui.uploadReactions")).toBe(true);
    expect(spans.some((s) => s.name === "client.uploadStep")).toBe(true);
    for (const s of spans) {
      expect(s.attributes["user.id"]).toBe("user_web_1");
    }
  });
});
