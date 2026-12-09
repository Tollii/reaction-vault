import { describe, expect, it } from "vitest";
import {
  extractFromFxTwitterPayload,
  FxTwitterResponseSchema,
} from "../convex/domain/importer";
import { parseIngestAuth, parseIngestRequest } from "../convex/domain/ingest";
import {
  parseIndexingState,
  parseMediaType,
  parseXPostRef,
} from "../convex/domain/reactions";
import {
  buildR2PublicUrl,
  generateR2ObjectKey,
  isUserOwnedR2Key,
  sha256Hex,
} from "../convex/domain/storage";
import { extractGifFirstFrameJpeg } from "../convex/gifThumbnailNode";
import { VaultSearchParamsSchema } from "../src/lib/searchParams";

describe("Domain parsers (convex/domain)", () => {
  it("parses indexing lifecycle rows into strict discriminated union variants", () => {
    expect(parseIndexingState({ status: "indexing" })).toEqual({
      status: "indexing",
    });

    expect(
      parseIndexingState({
        status: "ready",
        aiCaption: "Wise cat",
        aiVibes: "calm, smug",
        aiOcrText: "meow",
      }),
    ).toEqual({
      status: "ready",
      caption: "Wise cat",
      vibes: "calm, smug",
      ocrText: "meow",
    });

    expect(
      parseIndexingState({
        status: "failed",
        errorMessage: "Rate limited",
      }),
    ).toEqual({
      status: "failed",
      errorMessage: "Rate limited",
    });

    expect(parseIndexingState({ status: "failed" })).toEqual({
      status: "failed",
      errorMessage: "AI indexing failed.",
    });
  });

  it("parses X post URLs and rejects non-X hosts", () => {
    const parsed = parseXPostRef("https://mobile.x.com/cats/status/123456789?s=20");
    expect(parsed).toEqual({
      host: "x.com",
      user: "cats",
      postId: "123456789",
      canonicalUrl: "https://x.com/cats/status/123456789",
    });
    expect(parseXPostRef("https://example.com/cats/status/123")).toBeNull();
  });

  it("classifies media types from MIME and filename", () => {
    expect(parseMediaType("image/gif")).toBe("gif");
    expect(parseMediaType("application/octet-stream", "funny.GIF")).toBe("gif");
    expect(parseMediaType("image/webp")).toBe("image");
    expect(parseMediaType("video/mp4")).toBe("video");
    expect(parseMediaType("text/plain", "notes.txt")).toBeNull();
  });

  it("parses ingest auth and request payloads via Result", async () => {
    expect(
      parseIngestAuth(new Headers({ authorization: "Bearer rv_secret" })),
    ).toEqual({ present: true, method: "bearer", token: "rv_secret" });

    expect(
      parseIngestAuth(new Headers({ "x-ingest-token": "rv_header" })),
    ).toEqual({ present: true, method: "header", token: "rv_header" });

    expect(parseIngestAuth(new Headers())).toEqual({
      present: false,
      method: "none",
    });

    const jsonReq = new Request("https://example.convex.site/ingest", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ url: "https://x.com/cat/status/99", sfw: true }),
    });

    const parsedJson = await parseIngestRequest(jsonReq);
    expect(parsedJson).toEqual({
      ok: true,
      value: {
        kind: "url",
        payloadFormat: "json",
        url: "https://x.com/cat/status/99",
        notes: undefined,
        sfw: true,
      },
    });

    const badJsonReq = new Request("https://example.convex.site/ingest", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ notes: "missing url" }),
    });

    const parsedBad = await parseIngestRequest(badJsonReq);
    expect(parsedBad.ok).toBe(false);

    // Malformed JSON returns 400 Result instead of throwing SyntaxError
    const malformedJsonReq = new Request("https://example.convex.site/ingest", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{not valid json",
    });

    const parsedMalformed = await parseIngestRequest(malformedJsonReq);
    expect(parsedMalformed).toEqual({
      ok: false,
      error: { status: 400, message: "Invalid JSON body" },
    });

    // Nullable notes from Shortcut clients is accepted cleanly
    const nullNotesReq = new Request("https://example.convex.site/ingest", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ url: "https://x.com/cat/status/99", notes: null }),
    });

    const parsedNullNotes = await parseIngestRequest(nullNotesReq);
    expect(parsedNullNotes.ok).toBe(true);

    // Raw binary PNG magic bytes
    const pngBytes = new Uint8Array([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d,
    ]);

    const binReq = new Request("https://example.convex.site/ingest", {
      method: "POST",
      headers: { "content-type": "application/octet-stream" },
      body: pngBytes,
    });

    const parsedBin = await parseIngestRequest(binReq);
    expect(parsedBin.ok).toBe(true);

    if (parsedBin.ok && parsedBin.value.kind === "file") {
      expect(parsedBin.value.mediaType).toBe("image");
      expect(parsedBin.value.mimeType).toBe("image/png");
      expect(parsedBin.value.bytes).toBe(12);
    }
  });

  it("parses FxTwitter wire payloads tolerantly, skipping malformed items while keeping valid media", () => {
    const ref = parseXPostRef("https://x.com/cat/status/42");
    expect(ref).not.toBeNull();

    if (!ref) return;

    const raw = FxTwitterResponseSchema.parse({
      tweet: {
        text: "Cat reaction",
        author: { screen_name: "cat", name: null },
        media: {
          all: [
            {
              type: "photo",
              url: "https://pbs.twimg.com/media/abc.jpg",
              width: null,
              height: 600,
            },
            "corrupt-entry-not-an-object",
          ],
        },
      },
    });

    const extracted = extractFromFxTwitterPayload(raw, ref);
    expect(extracted?.media).toHaveLength(1);
    expect(extracted?.media[0].mediaType).toBe("image");
    expect(extracted?.skippedMediaCount).toBe(1);
  });

  it("parses vault search params independently so one invalid param never wipes valid ones", () => {
    expect(
      VaultSearchParamsSchema.parse({
        type: "gif",
        q: 2024,
        fav: 1,
        sort: "used",
      }),
    ).toEqual({
      type: "gif",
      q: "2024",
      fav: true,
      sort: "used",
    });

    expect(
      VaultSearchParamsSchema.parse({
        type: "invalid",
        q: 2024,
        fav: "nope",
        sort: "bogus",
      }),
    ).toEqual({
      q: "2024",
      type: undefined,
      fav: undefined,
      sort: undefined,
    });
  });

  it("generates and validates user-scoped R2 object keys and public URLs", () => {
    const key = generateR2ObjectKey({
      prefix: "prod",
      userId: "user_abc123",
      mimeType: "image/gif",
      uuid: "11111111-2222-3333-4444-555555555555",
    });

    expect(key).toBe("prod/user_abc123/11111111-2222-3333-4444-555555555555.gif");
    expect(
      buildR2PublicUrl("https://pub-123.r2.dev/", key),
    ).toBe(
      "https://pub-123.r2.dev/prod/user_abc123/11111111-2222-3333-4444-555555555555.gif",
    );

    expect(isUserOwnedR2Key(key, "user_abc123", "prod")).toBe(true);
    expect(isUserOwnedR2Key(key, "other_user", "prod")).toBe(false);
    expect(isUserOwnedR2Key(key, "user_abc123", "dev")).toBe(false);
    expect(isUserOwnedR2Key("prod/user_abc123/../secret.gif", "user_abc123", "prod")).toBe(false);
  });

  it("hashes bytes deterministically with SHA-256 and extracts a JPEG thumbnail from GIF frame 0", async () => {
    const hash = await sha256Hex(new TextEncoder().encode("abc"));
    expect(hash).toBe(
      "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
    );

    // Valid 1x1 red GIF89a
    const tinyGif = Uint8Array.from(
      Buffer.from(
        "R0lGODlhAQABAPAAAP8AAP///yH5BAAAAAAALAAAAAABAAEAAAICRAEAOw==",
        "base64",
      ),
    );

    const jpegBytes = extractGifFirstFrameJpeg(tinyGif);
    expect(jpegBytes).not.toBeNull();
    expect(jpegBytes?.[0]).toBe(0xff);
    expect(jpegBytes?.[1]).toBe(0xd8);
    expect(extractGifFirstFrameJpeg(new Uint8Array([1, 2, 3]))).toBeNull();
  });
});
