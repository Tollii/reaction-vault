import { SpanKind, SpanStatusCode } from "@opentelemetry/api";
import { InMemorySpanExporter } from "@opentelemetry/sdk-trace";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  runHttpActionSpan,
  setEdgeExporterForTests,
  type EdgeSpanRecord,
} from "../convex/telemetry/edge";
import {
  clientPatchToAttributes,
  edgePatchToAttributes,
  nodePatchToAttributes,
  type ClientWideEventPatch,
  type EdgeWideEventPatch,
  type NodeAiEventFields,
  type NodeAiUsageFields,
  type NodeImportEventFields,
  type NodeMediaEventFields,
  type NodeReactionEventFields,
  type NodeSearchEventFields,
  type NodeSearchFilterFields,
  type NodeStorageEventFields,
  type NodeWideEventPatch,
} from "../convex/telemetry/events";
import {
  resetTelemetryForTests,
  startTelemetry,
} from "../convex/telemetry/sdk";
import {
  HttpStatusError,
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

function expectDefined<T>(value: T | null | undefined, label: string): T {
  expect(value, `Expected ${label} to be defined`).toBeDefined();

  if (value === null || value === undefined) {
    throw new Error(`Expected ${label} to be defined`);
  }

  return value;
}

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
    expect(Number.isFinite(root.attributes["duration_ms"])).toBe(true);
    expect(root.attributes.outcome).toBe("success");
  });

  it("captures structured error fields (type, code, provider_status, retriable) when an action throws", async () => {
    const apiErr = Object.assign(new Error("Gateway rate limit exceeded"), {
      name: "AI_APICallError",
      statusCode: 429,
      isRetryable: true,
      code: "rate_limit_exceeded",
    });

    await expect(
      runActionSpan(
        {
          name: "ai.indexReaction",
          initial: { "request.id": "req-we-429" },
        },
        async () => {
          enrich({ ai: { provider: "vercel-ai-gateway" } });
          throw apiErr;
        },
      ),
    ).rejects.toThrow("Gateway rate limit exceeded");

    const spans = exporter.getFinishedSpans();
    expect(spans).toHaveLength(1);
    const [root] = spans;
    expect(root.status.code).toBe(SpanStatusCode.ERROR);
    expect(root.attributes.outcome).toBe("error");
    expect(root.attributes["error.type"]).toBe("AI_APICallError");
    expect(root.attributes["error.message"]).toBe("Gateway rate limit exceeded");
    expect(root.attributes["error.code"]).toBe("rate_limit_exceeded");
    expect(root.attributes["error.provider_status"]).toBe(429);
    expect(root.attributes["error.retriable"]).toBe(true);
    expect(root.attributes["ai.provider"]).toBe("vercel-ai-gateway");

    exporter.reset();

    await expect(
      runActionSpan({ name: "importer.importFromXUrl" }, async () => {
        throw new HttpStatusError("Failed to download media (503)", 503);
      }),
    ).rejects.toThrow("Failed to download media (503)");

    const [httpRoot] = exporter.getFinishedSpans();
    expect(httpRoot.attributes["error.code"]).toBe("HTTP_503");
    expect(httpRoot.attributes["error.provider_status"]).toBe(503);
    expect(httpRoot.attributes["error.retriable"]).toBe(true);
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

    const root = expectDefined(
      spans.find((s) => s.name === "ai.indexReaction"),
      "root span",
    );

    const child = expectDefined(
      spans.find((s) => s.name === "ai.analyzeReactionMedia"),
      "child span",
    );

    expect(root.attributes["reaction.media_type"]).toBe("gif");
    expect(root.attributes["reaction.sfw"]).toBe(true);
    expect(root.attributes["ai.provider"]).toBe("vercel-ai-gateway");
    expect(root.attributes["ai.byok"]).toBe(true);
    expect(root.attributes["ai.vibe_count"]).toBe(10);
    expect(child.attributes["ai.provider"]).toBeUndefined();
  });

  it("applies per-operation slow thresholds, feature flags, and Honeycomb integer SampleRate", () => {
    const config: TailSamplingConfig = {
      enabled: true,
      slowThresholdMs: 3000,
      operationSlowThresholdsMs: new Map([
        ["ai.indexReaction", 8000],
        ["ai.semanticSearch", 1500],
      ]),
      vipUserIds: new Set(["user_vip"]),
      flaggedFeatures: new Set(["ai_gateway"]),
      healthySampleRate: 0.05,
      random: () => 0.01,
    };

    expect(shouldSample({ outcome: "error", duration_ms: 10 }, config)).toEqual({
      keep: true,
      honeycombSampleRate: 1,
      reason: "error",
    });

    expect(
      shouldSample(
        {
          operation: "ai.semanticSearch",
          outcome: "success",
          duration_ms: 2000,
        },
        config,
      ),
    ).toEqual({
      keep: true,
      honeycombSampleRate: 1,
      reason: "slow",
    });

    expect(
      shouldSample(
        {
          operation: "ai.indexReaction",
          outcome: "success",
          duration_ms: 4000,
        },
        { ...config, random: () => 0.5 },
      ),
    ).toEqual({
      keep: false,
      reason: "random",
    });

    expect(
      shouldSample(
        { outcome: "success", duration_ms: 40, "user.id": "user_vip" },
        config,
      ),
    ).toEqual({
      keep: true,
      honeycombSampleRate: 1,
      reason: "vip",
    });

    expect(
      shouldSample(
        {
          outcome: "success",
          duration_ms: 40,
          feature_flags: { ai_gateway: true },
        },
        config,
      ),
    ).toEqual({
      keep: true,
      honeycombSampleRate: 1,
      reason: "feature_flag",
    });

    expect(
      shouldSample({ outcome: "success", duration_ms: 40 }, config),
    ).toEqual({
      keep: true,
      honeycombSampleRate: 20,
      reason: "random",
    });
  });

  it("drops both root and child spans when tail sampling decides keep=false, and exports with SampleRate when keep=true", async () => {
    const childStep = traced("ai.childStep", async () => "ok");

    await runActionSpan(
      {
        name: "ai.semanticSearch",
        initial: { "user.id": "user_regular" },
        samplingConfig: {
          enabled: true,
          slowThresholdMs: 3000,
          vipUserIds: new Set(),
          flaggedFeatures: new Set(),
          healthySampleRate: 0,
          random: () => 0.5,
        },
      },
      async () => {
        await childStep();
      },
    );

    expect(exporter.getFinishedSpans()).toHaveLength(0);

    await runActionSpan(
      {
        name: "ai.semanticSearch",
        initial: { "user.id": "user_regular" },
        samplingConfig: {
          enabled: true,
          slowThresholdMs: 3000,
          vipUserIds: new Set(),
          flaggedFeatures: new Set(),
          healthySampleRate: 0.05,
          random: () => 0.01,
        },
      },
      async () => {
        await childStep();
      },
    );

    const kept = exporter.getFinishedSpans();
    expect(kept).toHaveLength(2);

    for (const s of kept) {
      expect(s.attributes.SampleRate).toBe(20);
    }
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
          ingest: {
            payload_format: "binary_file",
            bytes: 4096,
            imported_count: 1,
          },
        });

        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      },
    );

    expect(edgeSpans).toHaveLength(1);
    expect(edgeSpans[0].attributes.get("auth.method")).toBe("bearer");
    expect(edgeSpans[0].attributes.get("auth.authenticated")).toBe(true);
    expect(edgeSpans[0].attributes.get("ingest.payload_format")).toBe(
      "binary_file",
    );
    expect(edgeSpans[0].attributes.get("ingest.bytes")).toBe(4096);
  });

  it("isolates concurrent enrichClient() calls across await using scope.context", async () => {
    const first = runClientActionSpan(
      { name: "ui.uploadReactions", route: "/" },
      async (scope) => {
        await new Promise((r) => setTimeout(r, 15));
        enrichClient(
          { upload: { file_count: 3, uploaded_count: 3 } },
          scope.context,
        );
      },
    );

    const second = runClientActionSpan(
      { name: "ui.semanticSearch", route: "/" },
      async (scope) => {
        await new Promise((r) => setTimeout(r, 5));
        enrichClient(
          { search: { mode: "hybrid", result_count: 4 } },
          scope.context,
        );
      },
    );

    await Promise.all([first, second]);

    const spans = clientExporter.getFinishedSpans();

    const uploadRoot = expectDefined(
      spans.find((s) => s.name === "ui.uploadReactions"),
      "uploadRoot",
    );

    const searchRoot = expectDefined(
      spans.find((s) => s.name === "ui.semanticSearch"),
      "searchRoot",
    );

    expect(uploadRoot.attributes["upload.file_count"]).toBe(3);
    expect(uploadRoot.attributes["search.mode"]).toBeUndefined();
    expect(searchRoot.attributes["search.mode"]).toBe("hybrid");
    expect(searchRoot.attributes["upload.file_count"]).toBeUndefined();
  });

  it("maps every typed wide-event patch field without silent drift", () => {
    const fullUsage: Required<NodeAiUsageFields> = {
      input_tokens: 100,
      output_tokens: 50,
      total_tokens: 150,
    };

    const fullReaction: Required<NodeReactionEventFields> = {
      found: true,
      media_type: "gif",
      mime_type: "image/gif",
      has_source_text: true,
      has_user_notes: false,
      sfw: true,
    };

    const fullAi: Required<NodeAiEventFields> = {
      configured: true,
      embedding_only: false,
      status: "ready",
      provider: "vercel-ai-gateway",
      byok: true,
      vision_model: "google/gemini-3.5-flash-lite",
      embedding_model: "google/gemini-embedding-001",
      vision_ran: true,
      ocr_detected: true,
      vibe_count: 8,
      embedded: true,
      embedding_tokens: 20,
      usage: fullUsage,
    };

    const fullMedia: Required<NodeMediaEventFields> = {
      bytes: 2048,
      video_backed_gif: false,
    };

    const fullFilters: Required<NodeSearchFilterFields> = {
      sfw_only: true,
      favorites_only: false,
      media_type: "gif",
    };

    const fullSearch: Required<NodeSearchEventFields> = {
      mode: "hybrid",
      query_length: 12,
      limit: 40,
      filters: fullFilters,
      text_hit_count: 4,
      vector_hit_count: 10,
      result_count: 8,
      vector_degraded: false,
    };

    const fullImport: Required<NodeImportEventFields> = {
      source_type: "x",
      extractor: "fxtwitter",
      media_type: "gif",
      mime_type: "image/gif",
      media_found_count: 2,
      imported_count: 1,
      thumbnail_count: 1,
      total_bytes: 5000,
      sfw: true,
      has_user_notes: false,
      parse_error: "none",
      skipped_media_count: 1,
      duplicate_count: 2,
    };

    const fullStorage: Required<NodeStorageEventFields> = {
      provider: "r2",
      bytes: 8192,
      deleted_count: 2,
      migrated_count: 10,
      failed_count: 0,
      hashed_count: 10,
      thumbnail_count: 6,
      thumbnail_failed: false,
    };

    const fullNodePatch: Required<NodeWideEventPatch> = {
      reaction: fullReaction,
      ai: fullAi,
      media: fullMedia,
      search: fullSearch,
      import: fullImport,
      storage: fullStorage,
      feature_flags: { ai_gateway: true, ai_gateway_byok: true },
    };

    const nodeAttrs = nodePatchToAttributes(fullNodePatch);
    expect(nodeAttrs.size).toBe(56);

    type FullEdgePatch = {
      auth: Required<NonNullable<EdgeWideEventPatch["auth"]>>;
      ingest: Required<NonNullable<EdgeWideEventPatch["ingest"]>>;
    };

    const fullEdgePatch: FullEdgePatch = {
      auth: { method: "bearer", authenticated: true },
      ingest: {
        payload_format: "binary_file",
        media_type: "gif",
        mime_type: "image/gif",
        bytes: 1234,
        imported_count: 1,
        duplicate_count: 0,
        has_notes: true,
      },
    };

    const edgeAttrs = edgePatchToAttributes(fullEdgePatch);
    expect(edgeAttrs.size).toBe(9);

    type FullClientPatch = {
      reaction: Required<NonNullable<ClientWideEventPatch["reaction"]>>;
      media: Required<NonNullable<ClientWideEventPatch["media"]>>;
      client: Required<NonNullable<ClientWideEventPatch["client"]>>;
      upload: Required<NonNullable<ClientWideEventPatch["upload"]>>;
      search: Required<NonNullable<ClientWideEventPatch["search"]>>;
      import: Required<NonNullable<ClientWideEventPatch["import"]>>;
    };

    const fullClientPatch: FullClientPatch = {
      reaction: { media_type: "image", sfw: true, action: "copied" },
      media: { cache_hit: true },
      client: { mobile: false },
      upload: {
        file_count: 2,
        uploaded_count: 2,
        duplicate_count: 0,
        skipped_count: 0,
        total_bytes: 4096,
        sfw: true,
        has_notes: false,
      },
      search: { query_length: 8, mode: "hybrid", result_count: 5 },
      import: {
        trigger: "modal",
        sfw: true,
        has_notes: true,
        imported_count: 1,
        duplicate_count: 0,
      },
    };

    const clientAttrs = clientPatchToAttributes(fullClientPatch);
    expect(clientAttrs.size).toBe(20);
  });
});
