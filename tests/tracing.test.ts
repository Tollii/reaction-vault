import { SpanKind, SpanStatusCode } from "@opentelemetry/api";
import { InMemorySpanExporter } from "@opentelemetry/sdk-trace";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { POST as otelProxyPost } from "../api/otel";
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

  it("omits trace headers on third-party tracedFetch by default and injects them when propagate is true", async () => {
    const captured = new Map<string, Headers>();

    vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
      captured.set(String(url), new Headers(init?.headers));
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    });

    await runActionSpan(
      {
        name: "importer.importFromXUrl",
        initial: { "request.id": "req-303" },
      },
      async () => {
        await tracedFetch("https://api.fxtwitter.com/cat/status/123?secret=1");
        await tracedFetch(
          "https://internal.reaction-vault.test/ingest",
          { method: "POST" },
          { propagate: true },
        );
      },
    );

    const spans = exporter.getFinishedSpans();
    const root = spans.find((s) => s.name === "importer.importFromXUrl")!;
    const thirdPartySpan = spans.find((s) => s.name === "HTTP GET")!;
    const ownSpan = spans.find((s) => s.name === "HTTP POST")!;

    const thirdPartyHeaders = captured.get(
      "https://api.fxtwitter.com/cat/status/123?secret=1",
    )!;
    expect(thirdPartyHeaders.get("traceparent")).toBeNull();
    expect(thirdPartyHeaders.get("x-request-id")).toBeNull();
    expect(thirdPartySpan.attributes["url.full"]).toBe(
      "https://api.fxtwitter.com/cat/status/123",
    );

    const ownHeaders = captured.get(
      "https://internal.reaction-vault.test/ingest",
    )!;
    expect(ownHeaders.get("traceparent")).toContain(root.spanContext().traceId);
    expect(ownHeaders.get("traceparent")).toContain(ownSpan.spanContext().spanId);
    expect(ownHeaders.get("x-request-id")).toBe("req-303");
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
    expect(exported[0].attributes.outcome).toBe("error");
    expect(exported[0].attributes["http.response.status_code"]).toBe(500);
    expect(exported[0].attributes["user.id"]).toBe("user_edge");
    expect(exported[0].attributes["url.path"]).toBe("/ingest");
  });

  it("preserves outcome=error when recordError ran before returning a 4xx response", async () => {
    const req = new Request("https://example.convex.site/ingest", {
      method: "POST",
    });

    const res = await runHttpActionSpan(
      { name: "POST /ingest", route: "/ingest", request: req },
      async (span) => {
        span.recordError(new Error("Upstream extractor failed"));
        return new Response(JSON.stringify({ error: "Upstream extractor failed" }), {
          status: 400,
        });
      },
    );

    expect(res.status).toBe(400);
    expect(exported).toHaveLength(1);
    expect(exported[0].status.code).toBe(2);
    expect(exported[0].attributes.outcome).toBe("error");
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

  it("preserves parent-child context across await and isolates concurrent user actions", async () => {
    const seenHeaders = new Map<string, Headers>();
    vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
      seenHeaders.set(String(url), new Headers(init?.headers));
      return new Response("ok", { status: 200 });
    });

    const childHelper = tracedClient("client.afterAwaitStep", async () => {
      await Promise.resolve();
    });

    const actionA = runClientActionSpan(
      {
        name: "ui.uploadReactions",
        route: "/",
        initial: { "request.id": "req-concurrent-A" },
      },
      async (scope) => {
        await new Promise((r) => setTimeout(r, 15));
        await scope.withContext(() => childHelper());
        await scope.fetch(
          "https://reaction-vault.vercel.app/api/upload?sig=abc",
          { method: "POST" },
          { ownOrigins: ["https://reaction-vault.vercel.app"] },
        );
        await scope.fetch(
          "https://cdn.thirdparty.example/meme.png?token=xyz",
          { method: "GET" },
          { ownOrigins: ["https://reaction-vault.vercel.app"] },
        );
      },
    );

    const actionB = runClientActionSpan(
      {
        name: "ui.useReaction",
        route: "/",
        initial: { "request.id": "req-concurrent-B", "reaction.id": "rx_B" },
      },
      async (scope) => {
        await new Promise((r) => setTimeout(r, 5));
        await scope.fetch(
          "https://reaction-vault.vercel.app/api/use",
          { method: "POST" },
          { ownOrigins: ["https://reaction-vault.vercel.app"] },
        );
        await new Promise((r) => setTimeout(r, 20));
      },
    );

    await Promise.all([actionA, actionB]);

    const spans = exporter.getFinishedSpans();
    const rootA = spans.find((s) => s.name === "ui.uploadReactions")!;
    const rootB = spans.find((s) => s.name === "ui.useReaction")!;
    expect(rootA.spanContext().traceId).not.toBe(rootB.spanContext().traceId);

    const uploadHttp = spans.find(
      (s) => s.attributes["url.full"] === "https://reaction-vault.vercel.app/api/upload",
    )!;
    const thirdPartyHttp = spans.find(
      (s) => s.attributes["url.full"] === "https://cdn.thirdparty.example/meme.png",
    )!;
    const useHttp = spans.find(
      (s) => s.attributes["url.full"] === "https://reaction-vault.vercel.app/api/use",
    )!;
    const afterAwaitChild = spans.find((s) => s.name === "client.afterAwaitStep")!;

    // Context survived await AND stayed isolated between concurrent actions A and B
    expect(afterAwaitChild.spanContext().traceId).toBe(rootA.spanContext().traceId);
    expect(afterAwaitChild.attributes["request.id"]).toBe("req-concurrent-A");
    expect(uploadHttp.spanContext().traceId).toBe(rootA.spanContext().traceId);
    expect(uploadHttp.attributes["request.id"]).toBe("req-concurrent-A");
    expect(thirdPartyHttp.spanContext().traceId).toBe(rootA.spanContext().traceId);

    expect(useHttp.spanContext().traceId).toBe(rootB.spanContext().traceId);
    expect(useHttp.attributes["request.id"]).toBe("req-concurrent-B");
    expect(useHttp.attributes["reaction.id"]).toBe("rx_B");

    // Own origins get traceparent + matching x-request-id; third parties get neither
    const ownAHeaders = seenHeaders.get(
      "https://reaction-vault.vercel.app/api/upload?sig=abc",
    )!;
    expect(ownAHeaders.get("traceparent")).toContain(rootA.spanContext().traceId);
    expect(ownAHeaders.get("x-request-id")).toBe("req-concurrent-A");

    const ownBHeaders = seenHeaders.get(
      "https://reaction-vault.vercel.app/api/use",
    )!;
    expect(ownBHeaders.get("traceparent")).toContain(rootB.spanContext().traceId);
    expect(ownBHeaders.get("x-request-id")).toBe("req-concurrent-B");

    const thirdPartyHeaders = seenHeaders.get(
      "https://cdn.thirdparty.example/meme.png?token=xyz",
    )!;
    expect(thirdPartyHeaders.get("traceparent")).toBeNull();
    expect(thirdPartyHeaders.get("x-request-id")).toBeNull();
  });
});

describe("Vercel OTLP proxy (api/otel.ts)", () => {
  const prevEndpoint = process.env.OTEL_EXPORTER_OTLP_ENDPOINT;
  const prevTraces = process.env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT;

  beforeEach(() => {
    delete process.env.OTEL_EXPORTER_OTLP_ENDPOINT;
    delete process.env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT;
  });

  afterEach(() => {
    if (prevEndpoint !== undefined) process.env.OTEL_EXPORTER_OTLP_ENDPOINT = prevEndpoint;
    if (prevTraces !== undefined) process.env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT = prevTraces;
  });

  it("rejects POST requests missing Origin/Referer and cross-origin requests", async () => {
    const noOrigin = new Request("https://reaction-vault.vercel.app/api/otel", {
      method: "POST",
      headers: {
        host: "reaction-vault.vercel.app",
        "content-type": "application/json",
      },
      body: JSON.stringify({ resourceSpans: [] }),
    });
    expect((await otelProxyPost(noOrigin)).status).toBe(403);

    const crossOrigin = new Request("https://reaction-vault.vercel.app/api/otel", {
      method: "POST",
      headers: {
        host: "reaction-vault.vercel.app",
        origin: "https://evil.example",
        "content-type": "application/json",
      },
      body: JSON.stringify({ resourceSpans: [] }),
    });
    expect((await otelProxyPost(crossOrigin)).status).toBe(403);
  });

  it("accepts valid same-origin JSON payloads and returns 204 when no backend is configured", async () => {
    const valid = new Request("https://reaction-vault.vercel.app/api/otel", {
      method: "POST",
      headers: {
        host: "reaction-vault.vercel.app",
        origin: "https://reaction-vault.vercel.app",
        "content-type": "application/json",
      },
      body: JSON.stringify({ resourceSpans: [] }),
    });
    expect((await otelProxyPost(valid)).status).toBe(204);
  });
});
