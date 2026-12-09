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
  exporter?: SpanExporter;
  useSimpleProcessor?: boolean;
  otlpUrl?: string;
}

let activeProvider: TracerProvider | null = null;
let initialized = false;
let listenersBound = false;

export function startClientTelemetry(
  options?: ClientTelemetryOptions,
): { shutdown: () => Promise<void>; forceFlush: () => Promise<void> } {
  const viteEnv = (import.meta as { env?: Record<string, string | boolean | undefined> }).env;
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

  const mode = typeof viteEnv?.MODE === "string" ? viteEnv.MODE : "development";
  const isProd = mode === "production";

  const resource = defaultResource().merge(
    resourceFromAttributes({
      "service.name":
        (typeof viteEnv?.VITE_OTEL_SERVICE_NAME === "string" &&
          viteEnv.VITE_OTEL_SERVICE_NAME) ||
        "reaction-vault-web",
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
    const url =
      options?.otlpUrl ??
      (typeof viteEnv?.VITE_OTEL_ENDPOINT === "string" &&
      viteEnv.VITE_OTEL_ENDPOINT.trim()
        ? viteEnv.VITE_OTEL_ENDPOINT.trim()
        : "/api/otel");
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

  if (!listenersBound && typeof document !== "undefined") {
    listenersBound = true;
    const flushNow = () => {
      void activeProvider?.forceFlush();
    };
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "hidden") flushNow();
    });
    if (typeof window !== "undefined") {
      window.addEventListener("pagehide", flushNow);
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
