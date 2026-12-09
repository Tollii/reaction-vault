"use node";

import { context, propagation, trace } from "@opentelemetry/api";
import { AsyncLocalStorageContextManager } from "@opentelemetry/context-async-hooks";
import { W3CTraceContextPropagator } from "@opentelemetry/core";
import { OTLPTraceExporter } from "@opentelemetry/exporter-trace-otlp-http";
import {
  defaultResource,
  detectResources,
  envDetector,
  resourceFromAttributes,
} from "@opentelemetry/resources";
import {
  AlwaysOnSampler,
  BatchSpanProcessor,
  ConsoleSpanExporter,
  ParentBasedSampler,
  SimpleSpanProcessor,
  TracerProvider,
  type SpanExporter,
  type SpanProcessor,
} from "@opentelemetry/sdk-trace";
import { RequestContextProcessor } from "./tracing";
import {
  clearTailSamplingBuffersForTests,
  TailSamplingSpanProcessor,
} from "./wideEvent";

export interface ServiceEnvironment {
  readonly service: string;
  readonly version: string;
  readonly commit_hash?: string;
  readonly region?: string;
  readonly environment: string;
  readonly instance_id?: string;
}

export interface TelemetryHandle {
  readonly shutdown: () => Promise<void>;
  readonly forceFlush: () => Promise<void>;
}

export interface StartTelemetryOptions {
  readonly exporter?: SpanExporter;
  readonly useSimpleProcessor?: boolean;
}

type ResourceBaseAttributes = {
  "service.name": string;
  "service.version": string;
  "deployment.environment.name": string;
  "vcs.ref.head.revision"?: string;
  "cloud.region"?: string;
  "service.instance.id"?: string;
};

export function getServiceEnvironment(): ServiceEnvironment {
  return {
    service: process.env.OTEL_SERVICE_NAME ?? "reaction-vault-convex",
    version: process.env.SERVICE_VERSION ?? "0.1.0",
    commit_hash: process.env.COMMIT_SHA ?? process.env.VERCEL_GIT_COMMIT_SHA,
    region: process.env.REGION ?? process.env.AWS_REGION,
    environment:
      process.env.OTEL_DEPLOYMENT_ENVIRONMENT ??
      process.env.NODE_ENV ??
      "development",
    instance_id: process.env.HOSTNAME,
  };
}

let activeProvider: TracerProvider | null = null;
let initialized = false;

export function startTelemetry(
  options?: StartTelemetryOptions,
): TelemetryHandle {
  if (process.env.OTEL_SDK_DISABLED === "true") {
    return {
      shutdown: async () => {},
      forceFlush: async () => {},
    };
  }

  if (initialized && activeProvider && !options?.exporter) {
    const provider = activeProvider;

    return {
      shutdown: () => provider.shutdown(),
      forceFlush: () => provider.forceFlush(),
    };
  }

  context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable());
  // Propagate W3C trace context only; never propagate baggage (can hold user data).
  propagation.setGlobalPropagator(new W3CTraceContextPropagator());

  const env = getServiceEnvironment();

  const baseAttributes: ResourceBaseAttributes = {
    "service.name": env.service,
    "service.version": env.version,
    "deployment.environment.name": env.environment,
  };

  if (env.commit_hash) baseAttributes["vcs.ref.head.revision"] = env.commit_hash;

  if (env.region) baseAttributes["cloud.region"] = env.region;

  if (env.instance_id) baseAttributes["service.instance.id"] = env.instance_id;

  const resource = defaultResource()
    .merge(resourceFromAttributes(baseAttributes))
    .merge(detectResources({ detectors: [envDetector] }));

  const processors: SpanProcessor[] = [new RequestContextProcessor()];

  if (options?.exporter) {
    const inner =
      options.useSimpleProcessor !== false
        ? new SimpleSpanProcessor({ exporter: options.exporter })
        : new BatchSpanProcessor({ exporter: options.exporter });

    processors.push(new TailSamplingSpanProcessor(inner));
  } else if (
    process.env.OTEL_EXPORTER_OTLP_ENDPOINT ||
    process.env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT
  ) {
    processors.push(
      new TailSamplingSpanProcessor(
        new BatchSpanProcessor({
          exporter: new OTLPTraceExporter(),
        }),
      ),
    );
  } else if (env.environment !== "production") {
    processors.push(
      new TailSamplingSpanProcessor(
        new SimpleSpanProcessor({
          exporter: new ConsoleSpanExporter(),
        }),
      ),
    );
  }

  const provider = new TracerProvider({
    resource,
    sampler: new ParentBasedSampler({ root: new AlwaysOnSampler() }),
    spanProcessors: processors,
  });

  trace.setGlobalTracerProvider(provider);
  activeProvider = provider;
  initialized = true;

  return {
    shutdown: () => provider.shutdown(),
    forceFlush: () => provider.forceFlush(),
  };
}

export function ensureTelemetry(): void {
  if (!initialized) {
    startTelemetry();
  }
}

export async function flushTelemetry(): Promise<void> {
  if (activeProvider) {
    await activeProvider.forceFlush();
  }
}

export async function resetTelemetryForTests(): Promise<void> {
  clearTailSamplingBuffersForTests();

  if (activeProvider) {
    await activeProvider.shutdown();
  }

  activeProvider = null;
  initialized = false;
  trace.disable();
  context.disable();
  propagation.disable();
}
