import { httpRouter } from "convex/server";
import { internal } from "./_generated/api";
import { httpAction, type ActionCtx } from "./_generated/server";
import { auth } from "./auth";
import { parseIngestAuth, parseIngestRequest } from "./domain/ingest";
import { sha256Hex } from "./domain/storage";
import { runHttpActionSpan } from "./telemetry/edge";

const http = httpRouter();

auth.addHttpRoutes(http);

type IngestResponseBody =
  | { readonly ok: true }
  | {
      readonly ok: true;
      readonly importedCount: number;
      readonly duplicateCount?: number;
      readonly message: string;
    }
  | { readonly error: string };

function jsonResponse(body: IngestResponseBody, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json",
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Headers":
        "Authorization, Content-Type, X-Ingest-Token, X-File-Name, X-Notes, traceparent, tracestate, x-request-id",
      "Access-Control-Allow-Methods": "POST, OPTIONS",
    },
  });
}

// otel-ignore-next-line: CORS preflight OPTIONS handler performs no I/O or business logic
export const ingestOptionsHandler = async (): Promise<Response> => {
  return jsonResponse({ ok: true }, 204);
};

/**
 * Endpoint for iPhone Apple Shortcuts (or scripts).
 * Auth: `Authorization: Bearer <token>` or `X-Ingest-Token: <token>`.
 */
export const ingestReactionHandler = async (
  ctx: ActionCtx,
  request: Request,
): Promise<Response> =>
  runHttpActionSpan(
    { name: "POST /ingest", route: "/ingest", request },
    async (span) => {
      const parsedAuth = parseIngestAuth(request.headers);
      span.enrich({ auth: { method: parsedAuth.method } });

      if (!parsedAuth.present) {
        span.enrich({ auth: { authenticated: false } });

        return jsonResponse({ error: "Missing ingest token" }, 401);
      }

      const userId = await ctx.runQuery(internal.settings.resolveIngestToken, {
        token: parsedAuth.token,
      });

      if (!userId) {
        span.enrich({ auth: { authenticated: false } });

        return jsonResponse({ error: "Invalid ingest token" }, 401);
      }

      span.setAttribute("user.id", userId);
      span.enrich({ auth: { authenticated: true } });

      try {
        const parsed = await parseIngestRequest(request);

        if (!parsed.ok) {
          return jsonResponse({ error: parsed.error.message }, parsed.error.status);
        }

        const payload = parsed.value;

        switch (payload.kind) {
          case "url": {
            const result = await ctx.runAction(
              internal.importer.importFromUrlInternal,
              {
                userId,
                url: payload.url,
                userNotes: payload.notes,
                sfw: payload.sfw,
                traceparent: span.traceparent,
                requestId: span.requestId,
              },
            );

            span.enrich({
              ingest: {
                payload_format: payload.payloadFormat,
                imported_count: result.importedCount,
                duplicate_count: result.duplicateCount,
                has_notes: Boolean(payload.notes),
              },
            });

            const message =
              result.importedCount > 0
                ? `Saved ${result.importedCount} reaction${result.importedCount === 1 ? "" : "s"}${result.duplicateCount > 0 ? ` (${result.duplicateCount} duplicate${result.duplicateCount === 1 ? "" : "s"} skipped)` : ""}!`
                : result.duplicateCount > 0
                  ? "Already in your vault!"
                  : "No new reactions saved.";

            return jsonResponse({
              ok: true,
              importedCount: result.importedCount,
              duplicateCount: result.duplicateCount,
              message,
            });
          }

          case "file": {
            const contentHash = await sha256Hex(
              await payload.blob.arrayBuffer(),
            );

            const existingId = await ctx.runQuery(
              internal.reactions.findByContentHashInternal,
              { userId, contentHash },
            );

            if (existingId) {
              span.enrich({
                ingest: {
                  payload_format: payload.payloadFormat,
                  media_type: payload.mediaType,
                  mime_type: payload.mimeType,
                  bytes: payload.bytes,
                  imported_count: 0,
                  duplicate_count: 1,
                  has_notes: Boolean(payload.notes),
                },
              });

              return jsonResponse({
                ok: true,
                importedCount: 0,
                duplicateCount: 1,
                message: "Already in your vault!",
              });
            }

            const tempStorageId = await ctx.storage.store(payload.blob);

            const stored = await ctx.runAction(
              internal.r2.moveTempStorageToR2Internal,
              {
                userId,
                storageId: tempStorageId,
                mimeType: payload.mimeType,
                traceparent: span.traceparent,
                requestId: span.requestId,
              },
            );

            const created = await ctx.runMutation(
              internal.reactions.createInternal,
              {
                userId,
                storageId:
                  stored.provider === "convex" ? stored.storageId : undefined,
                r2Key: stored.provider === "r2" ? stored.r2Key : undefined,
                r2ThumbnailKey:
                  stored.provider === "r2" ? stored.r2ThumbnailKey : undefined,
                contentHash,
                mediaType: payload.mediaType,
                mimeType: payload.mimeType,
                fileName: payload.fileName,
                userNotes: payload.notes,
                traceparent: span.traceparent,
                requestId: span.requestId,
              },
            );

            // A concurrent ingest of the same file can win the race after the
            // pre-check above; createInternal then discards this upload.
            const isDuplicate = created.kind === "duplicate";

            span.enrich({
              ingest: {
                payload_format: payload.payloadFormat,
                media_type: payload.mediaType,
                mime_type: payload.mimeType,
                bytes: payload.bytes,
                imported_count: isDuplicate ? 0 : 1,
                duplicate_count: isDuplicate ? 1 : 0,
                has_notes: Boolean(payload.notes),
              },
            });

            return jsonResponse({
              ok: true,
              importedCount: isDuplicate ? 0 : 1,
              duplicateCount: isDuplicate ? 1 : 0,
              message: isDuplicate ? "Already in your vault!" : "Saved 1 reaction!",
            });
          }
        }
      } catch (caught) {
        const errorObj =
          caught instanceof Error ? caught : new Error(String(caught));

        span.recordError(errorObj);

        return jsonResponse({ error: errorObj.message }, 500);
      }
    },
  );

http.route({
  path: "/ingest",
  method: "OPTIONS",
  handler: httpAction(ingestOptionsHandler),
});

http.route({
  path: "/ingest",
  method: "POST",
  handler: httpAction(ingestReactionHandler),
});

export default http;
