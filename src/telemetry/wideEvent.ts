import { context, type Attributes, type Context } from "@opentelemetry/api";
import { getClientRootSpan } from "./tracing";

export type ClientWideEventFields = Record<string, unknown>;

function flattenClientAttributes(
  fields: ClientWideEventFields,
  prefix = "",
): Attributes {
  const out: Attributes = {};
  for (const [key, value] of Object.entries(fields)) {
    const name = prefix + key;
    if (value === null || value === undefined) continue;
    if (typeof value === "object" && !Array.isArray(value)) {
      Object.assign(
        out,
        flattenClientAttributes(value as ClientWideEventFields, `${name}.`),
      );
    } else if (Array.isArray(value)) {
      out[name] = value.map(String);
    } else if (
      typeof value === "string" ||
      typeof value === "number" ||
      typeof value === "boolean"
    ) {
      out[name] = value;
    } else {
      out[name] = String(value);
    }
  }
  return out;
}

/**
 * Enrich the browser user-action root span stored in `ctx` (pass `scope.context`
 * after `await` so concurrent user actions stay completely isolated).
 */
export function enrichClient(
  fields: ClientWideEventFields,
  ctx: Context = context.active(),
): void {
  const rootSpan = getClientRootSpan(ctx);
  if (!rootSpan) return;
  const attrs = flattenClientAttributes(fields);
  if (Object.keys(attrs).length > 0) {
    rootSpan.setAttributes(attrs);
  }
}
