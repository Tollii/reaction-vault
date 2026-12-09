export type OtlpHeaderEntries = ReadonlyArray<readonly [string, string]>;

export function parseOtlpHeaderEntries(
  raw: string | undefined,
): OtlpHeaderEntries {
  const entries: Array<readonly [string, string]> = [];

  if (!raw) return entries;

  for (const pair of raw.split(",")) {
    const idx = pair.indexOf("=");

    if (idx <= 0) continue;

    const key = pair.slice(0, idx).trim();
    const value = decodeURIComponent(pair.slice(idx + 1).trim());

    if (key) {
      entries.push([key, value]);
    }
  }

  return entries;
}

export function buildOtlpRequestHeaders(
  contentType: string,
  rawHeaders: string | undefined,
): Headers {
  const headers = new Headers({ "Content-Type": contentType });

  for (const [key, value] of parseOtlpHeaderEntries(rawHeaders)) {
    headers.set(key, value);
  }

  return headers;
}

export function resolveOtlpTracesEndpoint(): string | null {
  const direct = process.env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT?.trim();

  if (direct) return direct;

  const base = process.env.OTEL_EXPORTER_OTLP_ENDPOINT?.trim();

  if (!base) return null;

  return `${base.replace(/\/+$/, "")}/v1/traces`;
}
