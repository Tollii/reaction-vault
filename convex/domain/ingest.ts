import { z } from "zod";
import { parseMediaType, type MediaType } from "./reactions";
import { err, ok, type Result } from "./result";

export type IngestAuth =
  | {
      readonly present: true;
      readonly method: "bearer" | "header";
      readonly token: string;
    }
  | { readonly present: false; readonly method: "none" };

export type IngestPayloadFormat =
  | "json"
  | "text"
  | "multipart_url"
  | "multipart_file"
  | "binary_url"
  | "binary_file";

export type ParsedIngestRequest =
  | {
      readonly kind: "url";
      readonly payloadFormat: "json" | "text" | "multipart_url" | "binary_url";
      readonly url: string;
      readonly notes?: string;
      readonly sfw?: boolean;
    }
  | {
      readonly kind: "file";
      readonly payloadFormat: "multipart_file" | "binary_file";
      readonly blob: Blob;
      readonly mediaType: MediaType;
      readonly mimeType: string;
      readonly bytes: number;
      readonly fileName?: string;
      readonly notes?: string;
    };

export interface IngestParseError {
  readonly status: 400;
  readonly message: string;
}

const JsonIngestBodySchema = z.object({
  url: z.string().trim().min(1, "Missing 'url' field in JSON body"),
  notes: z
    .string()
    .nullish()
    .transform((value) => value ?? undefined),
  sfw: z
    .boolean()
    .nullish()
    .transform((value) => value ?? undefined),
});

export function parseIngestAuth(headers: Headers): IngestAuth {
  const authHeader = headers.get("authorization") ?? "";

  const bearer = authHeader.toLowerCase().startsWith("bearer ")
    ? authHeader.slice(7).trim()
    : "";

  if (bearer) {
    return { present: true, method: "bearer", token: bearer };
  }

  const headerToken = headers.get("x-ingest-token")?.trim() ?? "";

  if (headerToken) {
    return { present: true, method: "header", token: headerToken };
  }

  return { present: false, method: "none" };
}

export function sniffMimeFromBytes(bytes: Uint8Array): string | null {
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

function getFormString(form: FormData, key: string): string | undefined {
  const entry = form.get(key);

  if (entry === null || entry instanceof File) return undefined;

  return entry;
}

function getFormFile(form: FormData, key: string): File | undefined {
  const entry = form.get(key);

  return entry instanceof File ? entry : undefined;
}

export async function parseIngestRequest(
  request: Request,
): Promise<Result<ParsedIngestRequest, IngestParseError>> {
  const contentType = (request.headers.get("content-type") ?? "").toLowerCase();
  const headerNotes = request.headers.get("x-notes") ?? undefined;
  const headerFileName = request.headers.get("x-file-name") ?? undefined;

  // 1. JSON payload with URL
  if (contentType.includes("application/json")) {
    let rawJson: unknown;

    try {
      rawJson = await request.json();
    } catch {
      return err({ status: 400, message: "Invalid JSON body" });
    }

    const parsed = JsonIngestBodySchema.safeParse(rawJson);

    if (!parsed.success) {
      return err({
        status: 400,
        message:
          parsed.error.issues[0]?.message ?? "Missing 'url' field in JSON body",
      });
    }

    return ok({
      kind: "url",
      payloadFormat: "json",
      url: parsed.data.url,
      notes: parsed.data.notes ?? headerNotes,
      sfw: parsed.data.sfw,
    });
  }

  // 2. Plain text / URI-list URL
  if (contentType.startsWith("text/")) {
    const text = (await request.text()).trim();
    const urlMatch = text.match(/https?:\/\/\S+/i);

    if (!urlMatch) {
      return err({ status: 400, message: "No URL found in request body" });
    }

    return ok({
      kind: "url",
      payloadFormat: "text",
      url: urlMatch[0],
      notes: headerNotes,
    });
  }

  // 3. Multipart form-data
  if (contentType.includes("multipart/form-data")) {
    let form: FormData;

    try {
      form = await request.formData();
    } catch {
      return err({ status: 400, message: "Invalid multipart form-data body" });
    }

    const notes = getFormString(form, "notes") ?? headerNotes;
    const urlVal = getFormString(form, "url")?.trim();

    if (urlVal) {
      return ok({
        kind: "url",
        payloadFormat: "multipart_url",
        url: urlVal,
        notes,
      });
    }

    const fileVal = getFormFile(form, "file");

    if (fileVal) {
      const mediaType = parseMediaType(fileVal.type, fileVal.name);

      if (!mediaType) {
        return err({
          status: 400,
          message: `Unsupported file type: ${fileVal.type}`,
        });
      }

      return ok({
        kind: "file",
        payloadFormat: "multipart_file",
        blob: fileVal,
        mediaType,
        mimeType: fileVal.type || "application/octet-stream",
        bytes: fileVal.size,
        fileName: fileVal.name || headerFileName,
        notes,
      });
    }

    return err({
      status: 400,
      message: "Form must include a 'file' or 'url' field",
    });
  }

  // 4. Raw binary file upload or unlabelled URL (iOS Shortcut "Request Body: File")
  const rawBuffer = await request.arrayBuffer();

  if (rawBuffer.byteLength === 0) {
    return err({ status: 400, message: "Uploaded body is empty" });
  }

  const bytes = new Uint8Array(rawBuffer);

  if (rawBuffer.byteLength < 2048) {
    const maybeText = new TextDecoder().decode(bytes).trim();
    const urlMatch = maybeText.match(/^https?:\/\/\S+$/i);

    if (urlMatch) {
      return ok({
        kind: "url",
        payloadFormat: "binary_url",
        url: urlMatch[0],
        notes: headerNotes,
      });
    }
  }

  const headerMime = contentType.split(";")[0]?.trim() ?? "";
  const sniffedMime = sniffMimeFromBytes(bytes);

  const mime =
    sniffedMime ??
    (headerMime && headerMime !== "application/octet-stream"
      ? headerMime
      : "application/octet-stream");

  const mediaType = parseMediaType(mime, headerFileName);

  if (!mediaType) {
    return err({
      status: 400,
      message: `Unsupported Content-Type: ${contentType || "unknown"}`,
    });
  }

  return ok({
    kind: "file",
    payloadFormat: "binary_file",
    blob: new Blob([bytes], { type: mime }),
    mediaType,
    mimeType: mime,
    bytes: rawBuffer.byteLength,
    fileName: headerFileName,
    notes: headerNotes,
  });
}
