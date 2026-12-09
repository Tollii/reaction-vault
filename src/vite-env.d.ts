/// <reference types="vite/client" />

interface ImportMetaEnv {
  readonly VITE_CONVEX_URL?: string;
  readonly VITE_CONVEX_SITE_URL?: string;
  readonly VITE_OTEL_ENABLED?: string;
  readonly VITE_OTEL_ENDPOINT?: string;
  readonly VITE_OTEL_SERVICE_NAME?: string;
  readonly VITE_OTEL_CONSOLE?: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}
