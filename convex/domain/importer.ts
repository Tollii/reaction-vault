import { z } from "zod";
import type { MediaType, XPostRef } from "./reactions";

export interface ExtractedMedia {
  readonly url: string;
  readonly thumbnailUrl?: string;
  readonly mediaType: MediaType;
  readonly mimeType: string;
  readonly width?: number;
  readonly height?: number;
}

export interface ExtractedTweet {
  readonly canonicalUrl: string;
  readonly author?: string;
  readonly text?: string;
  readonly media: ExtractedMedia[];
  readonly skippedMediaCount: number;
}

const tolerantString = z
  .string()
  .nullish()
  .transform((value) => value ?? undefined)
  .catch(undefined);

const tolerantNumber = z
  .number()
  .nullish()
  .transform((value) => value ?? undefined)
  .catch(undefined);

const VideoVariantSchema = z.object({
  bitrate: tolerantNumber,
  content_type: tolerantString,
  url: tolerantString,
});

const FxMediaItemSchema = z.object({
  type: tolerantString,
  url: tolerantString,
  thumbnail_url: tolerantString,
  width: tolerantNumber,
  height: tolerantNumber,
  format: tolerantString,
  variants: z.array(z.unknown()).nullish().catch(undefined),
});

export const FxTwitterResponseSchema = z.object({
  tweet: z
    .object({
      url: tolerantString,
      text: tolerantString,
      author: z
        .object({
          screen_name: tolerantString,
          name: tolerantString,
        })
        .nullish()
        .catch(undefined),
      media: z
        .object({
          all: z.array(z.unknown()).nullish().catch(undefined),
        })
        .nullish()
        .catch(undefined),
    })
    .nullish()
    .catch(undefined),
});

const SyndicationMediaDetailSchema = z.object({
  type: tolerantString,
  media_url_https: tolerantString,
  original_info: z
    .object({
      width: tolerantNumber,
      height: tolerantNumber,
    })
    .nullish()
    .catch(undefined),
  video_info: z
    .object({
      variants: z.array(z.unknown()).nullish().catch(undefined),
    })
    .nullish()
    .catch(undefined),
});

export const SyndicationResponseSchema = z.object({
  text: tolerantString,
  user: z
    .object({
      screen_name: tolerantString,
    })
    .nullish()
    .catch(undefined),
  mediaDetails: z.array(z.unknown()).nullish().catch(undefined),
});

function parseVariants(
  rawVariants: ReadonlyArray<unknown> | null | undefined,
): Array<z.output<typeof VideoVariantSchema>> {
  const valid: Array<z.output<typeof VideoVariantSchema>> = [];

  for (const item of rawVariants ?? []) {
    const parsed = VideoVariantSchema.safeParse(item);

    if (parsed.success) {
      valid.push(parsed.data);
    }
  }

  return valid;
}

function pickBestMp4Url(
  variants: ReadonlyArray<z.output<typeof VideoVariantSchema>>,
): string | undefined {
  const mp4Variants = variants
    .filter(
      (
        variant,
      ): variant is {
        bitrate: number | undefined;
        content_type: string;
        url: string;
      } => variant.content_type === "video/mp4" && Boolean(variant.url),
    )
    .sort((a, b) => (b.bitrate ?? 0) - (a.bitrate ?? 0));

  const preferred =
    mp4Variants.find((v) => (v.bitrate ?? 0) <= 2_500_000) ??
    mp4Variants[mp4Variants.length - 1];

  return preferred?.url;
}

export function extractFromFxTwitterPayload(
  parsed: z.output<typeof FxTwitterResponseSchema>,
  ref: XPostRef,
): ExtractedTweet | null {
  const tweet = parsed.tweet;

  if (!tweet) return null;

  const media: ExtractedMedia[] = [];
  let skippedMediaCount = 0;

  for (const rawItem of tweet.media?.all ?? []) {
    const itemResult = FxMediaItemSchema.safeParse(rawItem);

    if (!itemResult.success) {
      skippedMediaCount += 1;
      continue;
    }

    const item = itemResult.data;

    if (item.type === "photo" && item.url) {
      media.push({
        url: item.url,
        mediaType: "image",
        mimeType: "image/jpeg",
        width: item.width,
        height: item.height,
      });
    } else if (item.type === "gif" && item.url) {
      media.push({
        url: item.url,
        thumbnailUrl: item.thumbnail_url,
        mediaType: "gif",
        mimeType: item.format || "video/mp4",
        width: item.width,
        height: item.height,
      });
    } else if (item.type === "video") {
      const videoUrl =
        pickBestMp4Url(parseVariants(item.variants)) ?? item.url;

      if (videoUrl) {
        media.push({
          url: videoUrl,
          thumbnailUrl: item.thumbnail_url,
          mediaType: "video",
          mimeType: "video/mp4",
          width: item.width,
          height: item.height,
        });
      }
    }
  }

  return {
    canonicalUrl: tweet.url || ref.canonicalUrl,
    author: tweet.author?.screen_name || ref.user,
    text: tweet.text?.trim() || undefined,
    media,
    skippedMediaCount,
  };
}

export function extractFromSyndicationPayload(
  parsed: z.output<typeof SyndicationResponseSchema>,
  ref: XPostRef,
): ExtractedTweet {
  const media: ExtractedMedia[] = [];
  let skippedMediaCount = 0;

  for (const rawItem of parsed.mediaDetails ?? []) {
    const itemResult = SyndicationMediaDetailSchema.safeParse(rawItem);

    if (!itemResult.success) {
      skippedMediaCount += 1;
      continue;
    }

    const item = itemResult.data;

    if (item.type === "photo" && item.media_url_https) {
      media.push({
        url: item.media_url_https,
        mediaType: "image",
        mimeType: "image/jpeg",
        width: item.original_info?.width,
        height: item.original_info?.height,
      });
    } else if (
      (item.type === "animated_gif" || item.type === "video") &&
      item.video_info?.variants
    ) {
      const videoUrl = pickBestMp4Url(parseVariants(item.video_info.variants));

      if (videoUrl) {
        media.push({
          url: videoUrl,
          thumbnailUrl: item.media_url_https,
          mediaType: item.type === "animated_gif" ? "gif" : "video",
          mimeType: "video/mp4",
          width: item.original_info?.width,
          height: item.original_info?.height,
        });
      }
    }
  }

  const author = parsed.user?.screen_name || ref.user;

  return {
    canonicalUrl: `https://x.com/${author}/status/${ref.postId}`,
    author,
    text: parsed.text?.trim() || undefined,
    media,
    skippedMediaCount,
  };
}
