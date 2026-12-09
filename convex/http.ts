import { httpRouter } from "convex/server";
import { internal } from "./_generated/api";
import { httpAction, type ActionCtx } from "./_generated/server";
import { auth } from "./auth";
import { runHttpActionSpan } from "./telemetry/edge";

const http = httpRouter();

auth.addHttpRoutes(http);

function jsonResponse(body: unknown, status = 200) {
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

function sniffMimeFromBytes(bytes: Uint8Array): string | null {
  if (bytes.length < 12) return null;
  // GIF87a / GIF89a
  if (
    bytes[0] === 0x47 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x38
  ) {
    return "image/gif";
  }
  // PNG
  if (
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47
  ) {
    return "image/png";
  }
  // JPEG
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return "image/jpeg";
  }
  // WEBP (RIFF....WEBP)
  if (
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    return "image/webp";
  }
  // MP4 / MOV (....ftyp)
  if (
    bytes[4] === 0x66 &&
    bytes[5] === 0x74 &&
    bytes[6] === 0x79 &&
    bytes[7] === 0x70
  ) {
    return "video/mp4";
  }
  return null;
}

function classifyMedia(
  mimeType: string,
  fileName?: string,
): "image" | "gif" | "video" | null {
  const mime = mimeType.toLowerCase();
  const name = (fileName ?? "").toLowerCase();
  if (mime === "image/gif" || name.endsWith(".gif")) return "gif";
  if (mime.startsWith("image/") || /\.(png|jpe?g|webp|avif)$/.test(name)) {
    return "image";
  }
  if (mime.startsWith("video/") || /\.(mp4|webm|mov|m4v)$/.test(name)) {
    return "video";
  }
  return null;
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
      const authHeader = request.headers.get("authorization") ?? "";
      const bearer = authHeader.toLowerCase().startsWith("bearer ")
        ? authHeader.slice(7).trim()
        : "";
      const headerToken = request.headers.get("x-ingest-token")?.trim() || "";
      const token = bearer || headerToken;
      const authMethod = bearer ? "bearer" : headerToken ? "header" : "none";
      span.enrich({ auth: { method: authMethod } });

      if (!token) {
        span.enrich({ auth: { authenticated: false } });
        return jsonResponse({ error: "Missing ingest token" }, 401);
      }

      const userId = await ctx.runQuery(internal.settings.resolveIngestToken, {
        token,
      });
      if (!userId) {
        span.enrich({ auth: { authenticated: false } });
        return jsonResponse({ error: "Invalid ingest token" }, 401);
      }
      span.setAttributes({ "user.id": userId });
      span.enrich({ auth: { authenticated: true } });

      const contentType = (
        request.headers.get("content-type") ?? ""
      ).toLowerCase();
      const headerNotes = request.headers.get("x-notes") ?? undefined;
      const headerFileName = request.headers.get("x-file-name") ?? undefined;

      try {
        // 1. JSON payload with URL
        if (contentType.includes("application/json")) {
          const body = (await request.json()) as {
            url?: string;
            notes?: string;
            sfw?: boolean;
          };
          const url = body.url?.trim();
          if (!url) {
            return jsonResponse(
              { error: "Missing 'url' field in JSON body" },
              400,
            );
          }
          const result = await ctx.runAction(
            internal.importer.importFromUrlInternal,
            {
              userId,
              url,
              userNotes: body.notes ?? headerNotes,
              sfw: body.sfw,
              traceparent: span.traceparent,
              requestId: span.requestId,
            },
          );
          span.enrich({
            ingest: {
              payload_format: "json",
              imported_count: result.importedCount,
              has_notes: Boolean(body.notes ?? headerNotes),
            },
          });
          return jsonResponse({
            ok: true,
            importedCount: result.importedCount,
            message: `Saved ${result.importedCount} reaction${result.importedCount === 1 ? "" : "s"}!`,
          });
        }

        // 2. Plain text / URI-list URL (super easy from iOS Shortcuts)
        if (contentType.startsWith("text/")) {
          const text = (await request.text()).trim();
          const urlMatch = text.match(/https?:\/\/\S+/i);
          if (!urlMatch) {
            return jsonResponse({ error: "No URL found in request body" }, 400);
          }
          const result = await ctx.runAction(
            internal.importer.importFromUrlInternal,
            {
              userId,
              url: urlMatch[0],
              userNotes: headerNotes,
              traceparent: span.traceparent,
              requestId: span.requestId,
            },
          );
          span.enrich({
            ingest: {
              payload_format: "text",
              imported_count: result.importedCount,
              has_notes: Boolean(headerNotes),
            },
          });
          return jsonResponse({
            ok: true,
            importedCount: result.importedCount,
            message: `Saved ${result.importedCount} reaction${result.importedCount === 1 ? "" : "s"}!`,
          });
        }

        // 3. Multipart form-data
        if (contentType.includes("multipart/form-data")) {
          const form = await request.formData();
          const notes =
            (typeof form.get("notes") === "string"
              ? (form.get("notes") as string)
              : undefined) ?? headerNotes;

          const urlVal = form.get("url");
          if (typeof urlVal === "string" && urlVal.trim()) {
            const result = await ctx.runAction(
              internal.importer.importFromUrlInternal,
              {
                userId,
                url: urlVal.trim(),
                userNotes: notes,
                traceparent: span.traceparent,
                requestId: span.requestId,
              },
            );
            span.enrich({
              ingest: {
                payload_format: "multipart_url",
                imported_count: result.importedCount,
                has_notes: Boolean(notes),
              },
            });
            return jsonResponse({
              ok: true,
              importedCount: result.importedCount,
              message: `Saved ${result.importedCount} reaction${result.importedCount === 1 ? "" : "s"}!`,
            });
          }

          const fileVal = form.get("file");
          if (fileVal && typeof fileVal !== "string") {
            const mediaType = classifyMedia(fileVal.type, fileVal.name);
            if (!mediaType) {
              return jsonResponse(
                { error: `Unsupported file type: ${fileVal.type}` },
                400,
              );
            }
            const storageId = await ctx.storage.store(fileVal);
            await ctx.runMutation(internal.reactions.createInternal, {
              userId,
              storageId,
              mediaType,
              mimeType: fileVal.type || "application/octet-stream",
              fileName: fileVal.name || headerFileName,
              userNotes: notes,
              traceparent: span.traceparent,
              requestId: span.requestId,
            });
            span.enrich({
              ingest: {
                payload_format: "multipart_file",
                media_type: mediaType,
                mime_type: fileVal.type || "application/octet-stream",
                bytes: fileVal.size,
                imported_count: 1,
                has_notes: Boolean(notes),
              },
            });
            return jsonResponse({
              ok: true,
              importedCount: 1,
              message: "Saved 1 reaction!",
            });
          }

          return jsonResponse(
            { error: "Form must include a 'file' or 'url' field" },
            400,
          );
        }

        // 4. Raw binary file upload or unlabelled URL (iOS Shortcut "Request Body: File")
        const rawBuffer = await request.arrayBuffer();
        if (rawBuffer.byteLength === 0) {
          return jsonResponse({ error: "Uploaded body is empty" }, 400);
        }

        const bytes = new Uint8Array(rawBuffer);

        // If iOS sent a URL as raw bytes (application/octet-stream or missing content-type)
        if (rawBuffer.byteLength < 2048) {
          const maybeText = new TextDecoder().decode(bytes).trim();
          const urlMatch = maybeText.match(/^https?:\/\/\S+$/i);
          if (urlMatch) {
            const result = await ctx.runAction(
              internal.importer.importFromUrlInternal,
              {
                userId,
                url: urlMatch[0],
                userNotes: headerNotes,
                traceparent: span.traceparent,
                requestId: span.requestId,
              },
            );
            span.enrich({
              ingest: {
                payload_format: "binary_url",
                imported_count: result.importedCount,
                has_notes: Boolean(headerNotes),
              },
            });
            return jsonResponse({
              ok: true,
              importedCount: result.importedCount,
              message: `Saved ${result.importedCount} reaction${result.importedCount === 1 ? "" : "s"}!`,
            });
          }
        }

        const headerMime = contentType.split(";")[0]?.trim() || "";
        const sniffedMime = sniffMimeFromBytes(bytes);
        const mime =
          sniffedMime ||
          (headerMime && headerMime !== "application/octet-stream"
            ? headerMime
            : "application/octet-stream");
        const mediaType = classifyMedia(mime, headerFileName);
        if (!mediaType) {
          return jsonResponse(
            { error: `Unsupported Content-Type: ${contentType || "unknown"}` },
            400,
          );
        }

        const blob = new Blob([bytes], { type: mime });
        const storageId = await ctx.storage.store(blob);
        await ctx.runMutation(internal.reactions.createInternal, {
          userId,
          storageId,
          mediaType,
          mimeType: mime,
          fileName: headerFileName,
          userNotes: headerNotes,
          traceparent: span.traceparent,
          requestId: span.requestId,
        });
        span.enrich({
          ingest: {
            payload_format: "binary_file",
            media_type: mediaType,
            mime_type: mime,
            bytes: rawBuffer.byteLength,
            imported_count: 1,
            has_notes: Boolean(headerNotes),
          },
        });

        return jsonResponse({
          ok: true,
          importedCount: 1,
          message: "Saved 1 reaction!",
        });
      } catch (error) {
        span.recordError(error);
        const message =
          error instanceof Error ? error.message : "Failed to ingest reaction";
        return jsonResponse({ error: message }, 500);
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
