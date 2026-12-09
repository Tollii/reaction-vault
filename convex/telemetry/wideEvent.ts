"use node";

import type { Context } from "@opentelemetry/api";
import type {
  ReadableSpan,
  Span as SdkSpan,
  SpanProcessor,
} from "@opentelemetry/sdk-trace";
import {
  nodePatchToAttributes,
  type NodeWideEventPatch,
  type NodeWideEventSnapshot,
} from "./events";
import { getWideEventState } from "./tracing";

export type {
  FeatureFlagFields,
  NodeWideEventPatch,
  NodeWideEventSnapshot,
} from "./events";

export const DEFAULT_OPERATION_SLOW_THRESHOLDS_MS = new Map<string, number>([
  ["ai.indexReaction", 8000],
  ["ai.semanticSearch", 1500],
  ["importer.importFromXUrl", 5000],
  ["importer.importFromUrlInternal", 5000],
]);

export interface TailSamplingConfig {
  readonly enabled: boolean;
  /** Fallback latency threshold in ms when operation is not in operationSlowThresholdsMs. */
  readonly slowThresholdMs: number;
  /** Per-operation p99 latency thresholds in ms keyed by wideEvent.operation. */
  readonly operationSlowThresholdsMs?: ReadonlyMap<string, number>;
  /** Specific user IDs whose traces are always kept (e.g. VIP, internal test accounts). */
  readonly vipUserIds: ReadonlySet<string>;
  /** Feature flags currently rolling out; requests carrying any of them are always kept. */
  readonly flaggedFeatures: ReadonlySet<string>;
  /** Random share of healthy, fast traffic to keep (0..1, e.g. 0.05 = 5%). */
  readonly healthySampleRate: number;
  /** Injectable PRNG for deterministic tests. */
  readonly random?: () => number;
}

export type SamplingDecisionResult =
  | {
      readonly keep: true;
      readonly honeycombSampleRate: number;
      readonly reason:
        | "always_on"
        | "error"
        | "slow"
        | "vip"
        | "feature_flag"
        | "random";
    }
  | {
      readonly keep: false;
      readonly reason: "random";
    };

/**
 * Single enrichment point for Convex Node actions and traced helpers.
 * Writes typed domain fields onto the active root span and updates the
 * in-memory wide-event snapshot used for tail sampling.
 */
export function enrich(patch: NodeWideEventPatch): void {
  const state = getWideEventState();

  if (!state) return;

  if (patch.feature_flags) {
    state.wideEvent.feature_flags = {
      ...state.wideEvent.feature_flags,
      ...patch.feature_flags,
    };
  }

  for (const [key, value] of nodePatchToAttributes(patch)) {
    state.rootSpan.setAttribute(key, value);
  }
}

export function getTailSamplingConfigFromEnv(): TailSamplingConfig {
  const enabled =
    process.env.OTEL_TAIL_SAMPLING_ENABLED?.trim().toLowerCase() === "true";

  const slowThresholdMs = Number(
    process.env.OTEL_SAMPLING_SLOW_THRESHOLD_MS ?? "3000",
  );

  const healthySampleRate = Number(
    process.env.OTEL_SAMPLING_HEALTHY_RATE ?? "0.05",
  );

  const vipUserIds = new Set(
    (process.env.OTEL_SAMPLING_VIP_USER_IDS ?? "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean),
  );

  const flaggedFeatures = new Set(
    (process.env.OTEL_SAMPLING_FEATURE_FLAGS ?? "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean),
  );

  return {
    enabled,
    slowThresholdMs: Number.isFinite(slowThresholdMs) ? slowThresholdMs : 3000,
    operationSlowThresholdsMs: DEFAULT_OPERATION_SLOW_THRESHOLDS_MS,
    vipUserIds,
    flaggedFeatures,
    healthySampleRate: Number.isFinite(healthySampleRate)
      ? Math.min(1, Math.max(0, healthySampleRate))
      : 0.05,
  };
}

/**
 * Tail-sampling decider implementing the four outcome-based rules from Logging Sucks:
 * 1. Always keep errors (SampleRate = 1)
 * 2. Always keep slow units of work using per-operation p99 thresholds (SampleRate = 1)
 * 3. Always keep VIP/internal users and active rollout feature flags (SampleRate = 1)
 * 4. Randomly keep a configured share of healthy, fast traffic (SampleRate = Math.round(1 / share))
 */
export function shouldSample(
  event: Partial<NodeWideEventSnapshot>,
  config: TailSamplingConfig = getTailSamplingConfigFromEnv(),
): SamplingDecisionResult {
  if (!config.enabled) {
    return { keep: true, honeycombSampleRate: 1, reason: "always_on" };
  }

  // 1. Always keep errors
  if (
    event.outcome === "error" ||
    Boolean(event.error) ||
    (event.status_code !== undefined && event.status_code >= 500)
  ) {
    return { keep: true, honeycombSampleRate: 1, reason: "error" };
  }

  // 2. Always keep slow units of work (per-operation p99 threshold)
  const durationMs = event.duration_ms ?? 0;

  const thresholds =
    config.operationSlowThresholdsMs ?? DEFAULT_OPERATION_SLOW_THRESHOLDS_MS;

  const thresholdMs =
    (event.operation ? thresholds.get(event.operation) : undefined) ??
    config.slowThresholdMs;

  if (durationMs >= thresholdMs) {
    return { keep: true, honeycombSampleRate: 1, reason: "slow" };
  }

  // 3a. Always keep VIP / internal test users
  if (event["user.id"] && config.vipUserIds.has(event["user.id"])) {
    return { keep: true, honeycombSampleRate: 1, reason: "vip" };
  }

  // 3b. Always keep active rollout feature flags
  if (event.feature_flags) {
    for (const [flagName, enabled] of Object.entries(event.feature_flags)) {
      if (enabled && config.flaggedFeatures.has(flagName)) {
        return { keep: true, honeycombSampleRate: 1, reason: "feature_flag" };
      }
    }
  }

  // 4. Randomly keep a share of healthy fast traffic
  const rand = (config.random ?? Math.random)();
  const keep = rand < config.healthySampleRate;

  if (!keep) {
    return { keep: false, reason: "random" };
  }

  const integerSampleRate =
    config.healthySampleRate > 0
      ? Math.max(1, Math.round(1 / config.healthySampleRate))
      : 1;

  return {
    keep: true,
    honeycombSampleRate: integerSampleRate,
    reason: "random",
  };
}

interface BufferedTrace {
  readonly rootSpanId: string;
  readonly spans: ReadableSpan[];
  decision?: SamplingDecisionResult;
}

const activeSampledTraces = new Map<string, BufferedTrace>();

export function beginTailSampledTrace(
  traceId: string,
  rootSpanId: string,
): void {
  activeSampledTraces.set(traceId, { rootSpanId, spans: [] });
}

export function setTailSamplingDecision(
  traceId: string,
  decision: SamplingDecisionResult,
): void {
  const entry = activeSampledTraces.get(traceId);

  if (entry) {
    entry.decision = decision;
  }
}

export function clearTailSamplingBuffersForTests(): void {
  activeSampledTraces.clear();
}

export class TailSamplingSpanProcessor implements SpanProcessor {
  constructor(private readonly inner: SpanProcessor) {}

  onStart(span: SdkSpan, parentContext: Context): void {
    this.inner.onStart(span, parentContext);
  }

  onEnd(span: ReadableSpan): void {
    const { traceId, spanId } = span.spanContext();
    const buffered = activeSampledTraces.get(traceId);

    if (!buffered) {
      this.inner.onEnd(span);

      return;
    }

    buffered.spans.push(span);

    if (spanId !== buffered.rootSpanId) {
      return;
    }

    activeSampledTraces.delete(traceId);
    const decision = buffered.decision;

    if (decision && !decision.keep) {
      return;
    }

    for (const s of buffered.spans) {
      if (decision && decision.keep) {
        Object.assign(s.attributes, {
          SampleRate: decision.honeycombSampleRate,
        });
      }

      this.inner.onEnd(s);
    }
  }

  forceFlush(): Promise<void> {
    return this.inner.forceFlush();
  }

  shutdown(): Promise<void> {
    activeSampledTraces.clear();

    return this.inner.shutdown();
  }
}
