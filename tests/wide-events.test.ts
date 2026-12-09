import { SpanKind, SpanStatusCode } from "@opentelemetry/api";
import { InMemorySpanExporter } from "@opentelemetry/sdk-trace";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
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
} from "../convex/telemetry/tracing";
import {
  enrich,
  shouldSample,
  type TailSamplingConfig,
} from "../convex/telemetry/wideEvent";
import {
  resetClientTelemetryForTests,
  startClientTelemetry,
} from "../src/telemetry/sdk";
import { runClientActionSpan } from "../src/telemetry/tracing";
import { enrichClient } from "../src/telemetry/wideEvent";

describe("Wide events on root spans (convex/telemetry/wideEvent)", () => {
  let exporter: InMemorySpanExporter;

  beforeEach(async () => {
    await resetTelemetryForTests();
    exporter = new InMemorySpanExporter();
    startTelemetry({ exporter, useSimpleProcessor: true });
  });

  afterEach(async () => {
    await resetTelemetryForTests();
  });

  it("emits exactly one root wide-event span for a successful unit of work", async () => {
    await runActionSpan(
      {
        name: "ai.semanticSearch",
        kind: SpanKind.SERVER,
        initial: { "request.id": "req-we-1" },
      },
      async () => {
        setRequestContext({ "user.id": "user_99" });
        enrich({
          search: {
            mode: "hybrid",
            query_length: 14,
            result_count: 8,
            filters: { sfw_only: true },
          },
        });
      },
    );

    const spans = exporter.getFinishedSpans();
    expect(spans).toHaveLength(1);
    const [root] = spans;
    expect(root.name).toBe("ai.semanticSearch");
    expect(root.attributes["request.id"]).toBe("req-we-1");
    expect(root.attributes["user.id"]).toBe("user_99");
    expect(root.attributes["search.mode"]).toBe("hybrid");
    expect(root.attributes["search.query_length"]).toBe(14);
    expect(root.attributes["search.result_count"]).toBe(8);
    expect(root.attributes["search.filters.sfw_only"]).toBe(true);
    expect(root.attributes["env.runtime"]).toBe("node");
    expect(typeof root.attributes["duration_ms"]).toBe("number");
    expect(root.attributes.outcome).toBe("success");
  });

  it("emits exactly one root wide-event span with error details when the unit of work throws", async () => {
    await expect(
      runActionSpan(
        {
          name: "importer.importFromXUrl",
          initial: { "request.id": "req-we-err" },
        },
        async () => {
          enrich({ import: { source_type: "x", extractor: "fxtwitter" } });
          throw new TypeError("Tweet payload malformed");
        },
      ),
    ).rejects.toThrow("Tweet payload malformed");

    const spans = exporter.getFinishedSpans();
    expect(spans).toHaveLength(1);
    const [root] = spans;
    expect(root.status.code).toBe(SpanStatusCode.ERROR);
    expect(root.attributes.outcome).toBe("error");
    expect(root.attributes["error.type"]).toBe("TypeError");
    expect(root.attributes["error.message"]).toBe("Tweet payload malformed");
    expect(root.attributes["import.source_type"]).toBe("x");
    expect(typeof root.attributes["duration_ms"]).toBe("number");
  });

  it("writes enrich() fields from inside a nested traced() helper onto the root span", async () => {
    const analyzeNested = traced("ai.analyzeReactionMedia", async () => {
      enrich({
        reaction: { media_type: "gif", sfw: true },
        ai: { provider: "vercel-ai-gateway", byok: true, vibe_count: 10 },
      });
      return "done";
    });

    await runActionSpan(
      {
        name: "ai.indexReaction",
        kind: SpanKind.CONSUMER,
        initial: { "reaction.id": "rx_nested" },
      },
      async () => {
        await analyzeNested();
      },
    );

    const spans = exporter.getFinishedSpans();
    const root = spans.find((s) => s.name === "ai.indexReaction")!;
    const child = spans.find((s) => s.name === "ai.analyzeReactionMedia")!;

    // Root span carries the flattened enriched business fields
    expect(root.attributes["reaction.media_type"]).toBe("gif");
    expect(root.attributes["reaction.sfw"]).toBe(true);
    expect(root.attributes["ai.provider"]).toBe("vercel-ai-gateway");
    expect(root.attributes["ai.byok"]).toBe(true);
    expect(root.attributes["ai.vibe_count"]).toBe(10);

    // Child span did not receive root-only wide-event attributes
    expect(child.attributes["ai.provider"]).toBeUndefined();
  });

  it("applies the four tail-sampling rules and stamps sampling.keep and sample_rate on the root span", async () => {
    const config: TailSamplingConfig = {
      enabled: true,
      slowThresholdMs: 3000,
      vipUserIds: new Set(["user_vip"]),
      flaggedFeatures: new Set(["new_ranker"]),
      healthySampleRate: 0,
      random: () => 0.5,
    };

    // 1. Always keep errors
    expect(shouldSample({ outcome: "error", duration_ms: 10 }, config)).toEqual({
      keep: true,
      sampleRate: 1,
      reason: "error",
    });

    // 2. Always keep slow units of work
    expect(
      shouldSample({ outcome: "success", duration_ms: 3500 }, config),
    ).toEqual({
      keep: true,
      sampleRate: 1,
      reason: "slow",
    });

    // 3. Always keep VIP user
    expect(
      shouldSample(
        { outcome: "success", duration_ms: 40, "user.id": "user_vip" },
        config,
      ),
    ).toEqual({
      keep: true,
      sampleRate: 1,
      reason: "vip",
    });

    // 3b. Always keep active rollout feature flag
    expect(
      shouldSample(
        {
          outcome: "success",
          duration_ms: 40,
          feature_flags: { new_ranker: true },
        },
        config,
      ),
    ).toEqual({
      keep: true,
      sampleRate: 1,
      reason: "feature_flag",
    });

    // 4. Drop healthy fast request when healthySampleRate is 0
    expect(
      shouldSample({ outcome: "success", duration_ms: 40 }, config),
    ).toEqual({
      keep: false,
      sampleRate: 0,
      reason: "random",
    });

    // End-to-end root span stamping when tail sampling is enabled
    await runActionSpan(
      {
        name: "ai.semanticSearch",
        initial: { "user.id": "user_regular" },
        samplingConfig: config,
      },
      async () => {
        enrich({ search: { mode: "hybrid" } });
      },
    );

    const [root] = exporter.getFinishedSpans();
    expect(root.attributes["sampling.keep"]).toBe(false);
    expect(root.attributes["sample_rate"]).toBe(0);
  });
});

describe("Wide-event enrichment on V8 edge and browser spans", () => {
  const edgeSpans: EdgeSpanRecord[] = [];
  let clientExporter: InMemorySpanExporter;

  beforeEach(async () => {
    edgeSpans.length = 0;
    setEdgeExporterForTests((_payload, span) => {
      edgeSpans.push(span);
    });
    await resetClientTelemetryForTests();
    clientExporter = new InMemorySpanExporter();
    startClientTelemetry({ exporter: clientExporter, useSimpleProcessor: true });
  });

  afterEach(async () => {
    setEdgeExporterForTests(null);
    await resetClientTelemetryForTests();
  });

  it("flattens nested enrich() fields onto the V8 edge HTTP root span", async () => {
    const req = new Request("https://example.convex.site/ingest", {
      method: "POST",
    });
    await runHttpActionSpan(
      { name: "POST /ingest", route: "/ingest", request: req },
      async (span) => {
        span.enrich({
          auth: { method: "bearer", authenticated: true },
          ingest: { payload_format: "binary_file", bytes: 4096, imported_count: 1 },
        });
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      },
    );

    expect(edgeSpans).toHaveLength(1);
    expect(edgeSpans[0].attributes["auth.method"]).toBe("bearer");
    expect(edgeSpans[0].attributes["auth.authenticated"]).toBe(true);
    expect(edgeSpans[0].attributes["ingest.payload_format"]).toBe("binary_file");
    expect(edgeSpans[0].attributes["ingest.bytes"]).toBe(4096);
  });

  it("flattens nested enrichClient() fields onto the browser user-action root span", async () => {
    await runClientActionSpan({ name: "ui.uploadReactions", route: "/" }, async () => {
      enrichClient({
        upload: { file_count: 3, uploaded_count: 3, skipped_count: 0 },
      });
    });

    const [root] = clientExporter.getFinishedSpans();
    expect(root.attributes["upload.file_count"]).toBe(3);
    expect(root.attributes["upload.uploaded_count"]).toBe(3);
    expect(root.attributes["upload.skipped_count"]).toBe(0);
  });
});
