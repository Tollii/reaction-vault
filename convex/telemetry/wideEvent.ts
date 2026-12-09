"use node";

import type { Attributes } from "@opentelemetry/api";
import { getWideEventState } from "./tracing";

export type WideEventFields = Record<string, unknown>;

export interface TailSamplingConfig {
  enabled: boolean;
  /** Fixed latency threshold (p99 target in ms). Above this is always kept. */
  slowThresholdMs: number;
  /** Specific user IDs whose traces are always kept (e.g. VIP, internal test accounts). */
  vipUserIds: ReadonlySet<string>;
  /** Feature flags currently rolling out; requests carrying any of them are always kept. */
  flaggedFeatures: ReadonlySet<string>;
  /** Random share of healthy, fast traffic to keep (0..1, e.g. 0.05 = 5%). */
  healthySampleRate: number;
  /** Injectable PRNG for deterministic tests. */
  random?: () => number;
}

export interface SamplingDecisionResult {
  keep: boolean;
  sampleRate: number;
  reason: "always_on" | "error" | "slow" | "vip" | "feature_flag" | "random";
}

export function flattenAttributes(
  fields: WideEventFields,
  prefix = "",
): Attributes {
  const attributes: Attributes = {};
  for (const [key, value] of Object.entries(fields)) {
    const name = prefix + key;
    if (value === null || value === undefined) continue;
    if (typeof value === "object" && !Array.isArray(value)) {
      Object.assign(
        attributes,
        flattenAttributes(value as WideEventFields, `${name}.`),
      );
    } else if (Array.isArray(value)) {
      attributes[name] = value.map(String);
    } else if (
      typeof value === "string" ||
      typeof value === "number" ||
      typeof value === "boolean"
    ) {
      attributes[name] = value;
    } else {
      attributes[name] = String(value);
    }
  }
  return attributes;
}

function deepMerge(target: WideEventFields, source: WideEventFields): void {
  for (const [key, value] of Object.entries(source)) {
    if (value === undefined) continue;
    if (
      value !== null &&
      typeof value === "object" &&
      !Array.isArray(value) &&
      typeof target[key] === "object" &&
      target[key] !== null &&
      !Array.isArray(target[key])
    ) {
      deepMerge(target[key] as WideEventFields, value as WideEventFields);
    } else {
      target[key] = value;
    }
  }
}

/**
 * The single function handlers and traced helpers call to add business context
 * to the active unit of work's wide event. Writes nested fields into the in-memory
 * wide event and flattened dotted attributes onto the root span.
 */
export function enrich(fields: WideEventFields): void {
  const state = getWideEventState();
  if (!state) return;
  deepMerge(state.wideEvent, fields);
  const flat = flattenAttributes(fields);
  if (Object.keys(flat).length > 0) {
    state.rootSpan.setAttributes(flat);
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
    vipUserIds,
    flaggedFeatures,
    healthySampleRate: Number.isFinite(healthySampleRate)
      ? Math.min(1, Math.max(0, healthySampleRate))
      : 0.05,
  };
}

/**
 * Tail-sampling decider implementing the four outcome-based rules from Logging Sucks:
 * 1. Always keep errors
 * 2. Always keep slow units of work (above fixed p99 threshold)
 * 3. Always keep VIP/internal users and active rollout feature flags
 * 4. Randomly keep a configured share of healthy, fast traffic
 */
export function shouldSample(
  event: WideEventFields,
  config: TailSamplingConfig = getTailSamplingConfigFromEnv(),
): SamplingDecisionResult {
  if (!config.enabled) {
    return { keep: true, sampleRate: 1, reason: "always_on" };
  }

  // 1. Always keep errors
  const statusCode =
    typeof event.status_code === "number" ? event.status_code : undefined;
  if (
    event.outcome === "error" ||
    Boolean(event.error) ||
    (statusCode !== undefined && statusCode >= 500)
  ) {
    return { keep: true, sampleRate: 1, reason: "error" };
  }

  // 2. Always keep slow units of work
  const durationMs =
    typeof event.duration_ms === "number" ? event.duration_ms : 0;
  if (durationMs >= config.slowThresholdMs) {
    return { keep: true, sampleRate: 1, reason: "slow" };
  }

  // 3a. Always keep VIP / internal test users
  const userObj = event.user as Record<string, unknown> | undefined;
  const userId =
    (typeof userObj?.id === "string" ? userObj.id : undefined) ??
    (typeof event["user.id"] === "string" ? event["user.id"] : undefined);
  if (userId && config.vipUserIds.has(userId)) {
    return { keep: true, sampleRate: 1, reason: "vip" };
  }

  // 3b. Always keep active rollout feature flags
  const flags = event.feature_flags as Record<string, unknown> | undefined;
  if (flags) {
    for (const [flagName, enabled] of Object.entries(flags)) {
      if (enabled && config.flaggedFeatures.has(flagName)) {
        return { keep: true, sampleRate: 1, reason: "feature_flag" };
      }
    }
  }

  // 4. Randomly keep a share of healthy fast traffic
  const rand = (config.random ?? Math.random)();
  const keep = rand < config.healthySampleRate;
  return {
    keep,
    sampleRate: config.healthySampleRate,
    reason: "random",
  };
}
