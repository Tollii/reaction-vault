import { context, type Context } from "@opentelemetry/api";
import {
  clientPatchToAttributes,
  type ClientWideEventPatch,
} from "../../convex/telemetry/events";
import { getClientRootSpan } from "./tracing";

export type { ClientWideEventPatch } from "../../convex/telemetry/events";

/**
 * Enrich the browser user-action root span stored in `ctx` (pass `scope.context`
 * after `await` so concurrent user actions stay completely isolated).
 */
export function enrichClient(
  patch: ClientWideEventPatch,
  ctx: Context = context.active(),
): void {
  const rootSpan = getClientRootSpan(ctx);

  if (!rootSpan) return;

  for (const [key, value] of clientPatchToAttributes(patch)) {
    rootSpan.setAttribute(key, value);
  }
}
