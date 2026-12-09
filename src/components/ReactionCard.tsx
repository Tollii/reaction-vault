import { useMutation } from "convex/react";
import { Check, Loader2, MoreHorizontal, Star } from "lucide-react";
import { useRef, useState } from "react";
import { api } from "../../convex/_generated/api";
import { useCachedMediaUrl } from "../hooks/useCachedMediaUrl";
import {
  getReactionCaption,
  isMobileDevice,
  performPrimaryAction,
  type Reaction,
} from "../lib/media";
import { useToast } from "./Toast";

interface ReactionCardProps {
  item: Reaction;
  onInspect: (item: Reaction) => void;
}

const MEDIA_LABEL: Record<Reaction["mediaType"], string> = {
  image: "Image",
  gif: "GIF",
  video: "Video",
};

export function ReactionCard({ item, onInspect }: ReactionCardProps) {
  const markUsed = useMutation(api.reactions.markUsed);
  const updateReaction = useMutation(api.reactions.update);
  const { toast } = useToast();

  const [busy, setBusy] = useState(false);
  const [justActed, setJustActed] = useState<string | null>(null);
  const [hovered, setHovered] = useState(false);
  const videoRef = useRef<HTMLVideoElement | null>(null);

  const isVideoBacked = item.mimeType.startsWith("video/");
  const isLoopingGifVideo = item.mediaType === "gif" && isVideoBacked;

  const hasGifThumbnail =
    item.mediaType === "gif" && !isVideoBacked && Boolean(item.thumbnailUrl);

  const mobile = isMobileDevice();

  const cachedGifThumb = useCachedMediaUrl({
    cacheKey: item.thumbnailKey,
    remoteUrl: item.thumbnailUrl,
    enabled: hasGifThumbnail,
  });

  const cachedImage = useCachedMediaUrl({
    cacheKey: item.mediaKey,
    remoteUrl: item.url,
    enabled: !isVideoBacked && (!hasGifThumbnail || hovered),
    eager: hasGifThumbnail && hovered,
  });

  const cachedPoster = useCachedMediaUrl({
    cacheKey: item.thumbnailKey,
    remoteUrl: item.thumbnailUrl,
    enabled: isVideoBacked && Boolean(item.thumbnailUrl),
  });

  const displayImageSrc = hasGifThumbnail
    ? hovered
      ? (cachedImage.src ?? cachedGifThumb.src)
      : cachedGifThumb.src
    : cachedImage.src;

  const isAnimatingGif =
    hasGifThumbnail && hovered && Boolean(cachedImage.src);

  const frameRef = hasGifThumbnail
    ? cachedGifThumb.targetRef
    : isVideoBacked
      ? cachedPoster.targetRef
      : cachedImage.targetRef;

  const handlePrimaryClick = async () => {
    if (busy || !item.url) return;
    setBusy(true);

    try {
      const { action } = await performPrimaryAction(item);
      void markUsed({ id: item._id });

      const label =
        action === "copied"
          ? "Copied"
          : action === "shared"
            ? "Shared"
            : "Saved";

      setJustActed(label);
      setTimeout(() => setJustActed(null), 1200);

      if (action === "copied") {
        toast("Copied PNG to clipboard. Paste directly into Teams.", "success");
      } else if (action === "downloaded") {
        toast(
          item.mediaType === "gif"
            ? "Downloaded GIF. Drag into Teams or chat."
            : "Downloaded video clip.",
          "success",
        );
      }
    } catch (err) {
      if (err instanceof DOMException && err.name === "AbortError") {
        return;
      }

      toast(
        err instanceof Error ? err.message : "Could not copy or download.",
        "error",
      );
    } finally {
      setBusy(false);
    }
  };

  const handleToggleFavorite = async (e: React.MouseEvent) => {
    e.stopPropagation();
    await updateReaction({
      id: item._id,
      favorite: !item.favorite,
    });
  };

  const handleOpenDetail = (e: React.MouseEvent) => {
    e.stopPropagation();
    onInspect(item);
  };

  const primaryTitle =
    item.userNotes ||
    getReactionCaption(item) ||
    item.source?.text ||
    item.fileName ||
    "Untitled reaction";

  const metaParts: string[] = [MEDIA_LABEL[item.mediaType]];

  if (!item.sfw) metaParts.push("NSFW");

  if (item.indexing.status === "indexing") metaParts.push("Indexing...");
  else if (item.useCount > 0) metaParts.push(`Used ${item.useCount}`);
  else {
    metaParts.push(
      item.mediaType === "image"
        ? "Click to copy"
        : mobile
          ? "Tap to share"
          : "Click to download",
    );
  }

  return (
    <article className="group flex flex-col">
      {/* Pure, unobstructed contact-sheet frame */}
      <button
        ref={frameRef}
        type="button"
        onClick={() => void handlePrimaryClick()}
        onMouseEnter={() => {
          setHovered(true);

          if (item.mediaType === "video" && videoRef.current) {
            void videoRef.current.play().catch(() => {});
          }
        }}
        onMouseLeave={() => {
          setHovered(false);

          if (item.mediaType === "video" && videoRef.current) {
            videoRef.current.pause();
          }
        }}
        onFocus={() => setHovered(true)}
        onBlur={() => setHovered(false)}
        aria-label={`${primaryTitle}. ${metaParts.join(", ")}`}
        className="relative aspect-square w-full overflow-hidden rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-left transition-[transform,border-color,box-shadow] duration-200 ease-[cubic-bezier(0.22,1,0.36,1)] hover:-translate-y-0.5 hover:border-[var(--text-primary)] hover:shadow-md focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent)] focus-visible:ring-offset-2 focus-visible:ring-offset-[var(--bg-canvas)]"
      >
        {!item.url ? (
          <div className="flex h-full w-full items-center justify-center text-sm-scale text-[var(--text-muted)]">
            Missing file
          </div>
        ) : isVideoBacked ? (
          <video
            ref={videoRef}
            src={item.url}
            poster={cachedPoster.src}
            muted
            loop
            playsInline
            autoPlay={isLoopingGifVideo}
            preload="metadata"
            className="h-full w-full object-cover"
          />
        ) : displayImageSrc ? (
          <>
            <img
              src={displayImageSrc}
              alt={primaryTitle}
              decoding="async"
              className="h-full w-full object-cover"
            />
            {hasGifThumbnail && !isAnimatingGif && (
              <span
                aria-hidden="true"
                className="pointer-events-none absolute bottom-2 right-2 rounded-md bg-[#14161a]/75 px-1.5 py-0.5 text-[10px] font-semibold tracking-wider text-white backdrop-blur-[2px]"
              >
                GIF
              </span>
            )}
          </>
        ) : (
          <div
            aria-hidden="true"
            className="h-full w-full animate-pulse bg-[var(--bg-surface)]"
          />
        )}

        {(busy || justActed) && (
          <div className="pointer-events-none absolute inset-0 flex items-center justify-center bg-[#14161a]/65 transition-[opacity] duration-150">
            <span className="flex items-center gap-1.5 text-body-scale font-semibold text-white">
              {busy ? (
                <Loader2 className="h-4 w-4 animate-spin" />
              ) : (
                <>
                  <Check className="h-4 w-4 text-[#4ade80]" />
                  {justActed}
                </>
              )}
            </span>
          </div>
        )}
      </button>

      {/* Plain typographic caption & minimal action controls below frame */}
      <div className="mt-2 flex items-start justify-between gap-2 px-0.5">
        <div className="min-w-0 flex-1">
          <p className="truncate text-sm-scale font-medium text-[var(--text-primary)]">
            {primaryTitle}
          </p>
          <p className="truncate text-sm-scale text-[var(--text-muted)]">
            {metaParts.join(" · ")}
          </p>
        </div>

        <div className="flex shrink-0 items-center gap-0.5 pt-0.5">
          <button
            type="button"
            onClick={handleToggleFavorite}
            aria-label={
              item.favorite ? "Remove from favorites" : "Add to favorites"
            }
            className={`rounded-md p-1 transition-[color,background-color] duration-150 hover:bg-[var(--bg-surface)] ${
              item.favorite
                ? "text-[var(--accent)]"
                : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
            }`}
          >
            <Star
              className={`h-4 w-4 ${item.favorite ? "fill-current" : ""}`}
            />
          </button>
          <button
            type="button"
            onClick={handleOpenDetail}
            aria-label="Edit notes and details"
            className="rounded-md p-1 text-[var(--text-muted)] transition-[color,background-color] duration-150 hover:bg-[var(--bg-surface)] hover:text-[var(--text-primary)]"
          >
            <MoreHorizontal className="h-4 w-4" />
          </button>
        </div>
      </div>
    </article>
  );
}
