import { context, propagation, trace } from "@opentelemetry/api";
import { W3CTraceContextPropagator } from "@opentelemetry/core";
import { OTLPTraceExporter } from "@opentelemetry/exporter-trace-otlp-http";
import { defaultResource, resourceFromAttributes } from "@opentelemetry/resources";
import {
  AlwaysOnSampler,
  BatchSpanProcessor,
  ConsoleSpanExporter,
  ParentBasedSampler,
  SimpleSpanProcessor,
  StackContextManager,
  TracerProvider,
  type SpanExporter,
  type SpanProcessor,
} from "@opentelemetry/sdk-trace";
import { ClientContextProcessor } from "./tracing";

export interface ClientTelemetryOptions {
  readonly exporter?: SpanExporter;
  readonly useSimpleProcessor?: boolean;
  readonly otlpUrl?: string;
}

export interface ClientTelemetryHandle {
  readonly shutdown: () => Promise<void>;
  readonly forceFlush: () => Promise<void>;
}

let activeProvider: TracerProvider | null = null;
let initialized = false;
let listenersBound = false;

export function startClientTelemetry(
  options?: ClientTelemetryOptions,
): ClientTelemetryHandle {
  const viteEnv = import.meta.env;

  if (viteEnv?.VITE_OTEL_ENABLED === "false") {
    return { shutdown: async () => {}, forceFlush: async () => {} };
  }

  if (initialized && activeProvider && !options?.exporter) {
    const provider = activeProvider;

    return {
      shutdown: () => provider.shutdown(),
      forceFlush: () => provider.forceFlush(),
    };
  }

  context.setGlobalContextManager(new StackContextManager().enable());
  propagation.setGlobalPropagator(new W3CTraceContextPropagator());

  const mode = viteEnv?.MODE || "development";
  const isProd = mode === "production";

  const resource = defaultResource().merge(
    resourceFromAttributes({
      "service.name": viteEnv?.VITE_OTEL_SERVICE_NAME || "reaction-vault-web",
      "service.version": "0.1.0",
      "deployment.environment.name": mode,
    }),
  );

  const processors: SpanProcessor[] = [new ClientContextProcessor()];

  if (options?.exporter) {
    processors.push(
      options.useSimpleProcessor !== false
        ? new SimpleSpanProcessor({ exporter: options.exporter })
        : new BatchSpanProcessor({ exporter: options.exporter }),
    );
  } else if (isProd || viteEnv?.VITE_OTEL_ENDPOINT) {
    const configuredUrl = viteEnv?.VITE_OTEL_ENDPOINT?.trim();
    const url = options?.otlpUrl ?? (configuredUrl || "/api/otel");
    processors.push(
      new BatchSpanProcessor({
        exporter: new OTLPTraceExporter({ url }),
        scheduledDelayMillis: 2500,
      }),
    );
  } else if (viteEnv?.VITE_OTEL_CONSOLE === "true") {
    processors.push(
      new SimpleSpanProcessor({ exporter: new ConsoleSpanExporter() }),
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

  if (!listenersBound && globalThis.document !== undefined) {
    listenersBound = true;

    const flushNow = () => {
      void activeProvider?.forceFlush();
    };

    globalThis.document.addEventListener("visibilitychange", () => {
      if (globalThis.document.visibilityState === "hidden") flushNow();
    });

    if (globalThis.window !== undefined) {
      globalThis.window.addEventListener("pagehide", flushNow);
    }
  }

  return {
    shutdown: () => provider.shutdown(),
    forceFlush: () => provider.forceFlush(),
  };
}

export function ensureClientTelemetry(): void {
  if (!initialized) {
    startClientTelemetry();
  }
}

export async function resetClientTelemetryForTests(): Promise<void> {
  if (activeProvider) {
    await activeProvider.shutdown();
  }

  activeProvider = null;
  initialized = false;
  trace.disable();
  context.disable();
  propagation.disable();
}
