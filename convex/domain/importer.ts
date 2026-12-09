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
}

const VideoVariantSchema = z.object({
  bitrate: z.number().optional(),
  content_type: z.string().optional(),
  url: z.string().optional(),
});

const FxMediaItemSchema = z.object({
  type: z.string().optional(),
  url: z.string().optional(),
  thumbnail_url: z.string().optional(),
  width: z.number().optional(),
  height: z.number().optional(),
  format: z.string().optional(),
  variants: z.array(VideoVariantSchema).optional(),
});

export const FxTwitterResponseSchema = z.object({
  tweet: z
    .object({
      url: z.string().optional(),
      text: z.string().optional(),
      author: z
        .object({
          screen_name: z.string().optional(),
          name: z.string().optional(),
        })
        .optional(),
      media: z
        .object({
          all: z.array(FxMediaItemSchema).optional(),
        })
        .optional(),
    })
    .optional(),
});

const SyndicationMediaDetailSchema = z.object({
  type: z.string().optional(),
  media_url_https: z.string().optional(),
  original_info: z
    .object({
      width: z.number().optional(),
      height: z.number().optional(),
    })
    .optional(),
  video_info: z
    .object({
      variants: z.array(VideoVariantSchema).optional(),
    })
    .optional(),
});

export const SyndicationResponseSchema = z.object({
  text: z.string().optional(),
  user: z
    .object({
      screen_name: z.string().optional(),
    })
    .optional(),
  mediaDetails: z.array(SyndicationMediaDetailSchema).optional(),
});

function pickBestMp4Url(
  variants: ReadonlyArray<z.infer<typeof VideoVariantSchema>>,
): string | undefined {
  const mp4Variants = variants
    .filter(
      (variant): variant is { bitrate?: number; content_type: string; url: string } =>
        variant.content_type === "video/mp4" && Boolean(variant.url),
    )
    .sort((a, b) => (b.bitrate ?? 0) - (a.bitrate ?? 0));

  const preferred =
    mp4Variants.find((v) => (v.bitrate ?? 0) <= 2_500_000) ??
    mp4Variants[mp4Variants.length - 1];

  return preferred?.url;
}

export function extractFromFxTwitterPayload(
  parsed: z.infer<typeof FxTwitterResponseSchema>,
  ref: XPostRef,
): ExtractedTweet | null {
  const tweet = parsed.tweet;

  if (!tweet) return null;

  const media: ExtractedMedia[] = [];

  for (const item of tweet.media?.all ?? []) {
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
      const videoUrl = pickBestMp4Url(item.variants ?? []) ?? item.url;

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
  };
}

export function extractFromSyndicationPayload(
  parsed: z.infer<typeof SyndicationResponseSchema>,
  ref: XPostRef,
): ExtractedTweet {
  const media: ExtractedMedia[] = [];

  for (const item of parsed.mediaDetails ?? []) {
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
      const videoUrl = pickBestMp4Url(item.video_info.variants);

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
  };
}
