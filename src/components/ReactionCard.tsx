import { useMutation } from "convex/react";
import {
  Check,
  Copy,
  Download,
  Film,
  Info,
  Loader2,
  Share2,
  Sparkles,
  Star,
} from "lucide-react";
import { useRef, useState } from "react";
import { api } from "../../convex/_generated/api";
import type { Id } from "../../convex/_generated/dataModel";
import {
  isMobileDevice,
  performPrimaryAction,
  type ReactionItem,
} from "../lib/media";
import { useToast } from "./Toast";

interface ReactionCardProps {
  item: ReactionItem;
  onInspect: (item: ReactionItem) => void;
}

export function ReactionCard({ item, onInspect }: ReactionCardProps) {
  const markUsed = useMutation(api.reactions.markUsed);
  const updateReaction = useMutation(api.reactions.update);
  const { toast } = useToast();

  const [busy, setBusy] = useState(false);
  const [justActed, setJustActed] = useState<string | null>(null);
  const videoRef = useRef<HTMLVideoElement | null>(null);

  const isVideoBacked = item.mimeType.startsWith("video/");
  const isLoopingGifVideo = item.mediaType === "gif" && isVideoBacked;
  const mobile = isMobileDevice();

  const handlePrimaryClick = async () => {
    if (busy || !item.url) return;
    setBusy(true);
    try {
      const { action } = await performPrimaryAction(item);
      void markUsed({ id: item._id as Id<"reactions"> });
      const label =
        action === "copied"
          ? "Copied"
          : action === "shared"
            ? "Shared"
            : "Downloaded";
      setJustActed(label);
      setTimeout(() => setJustActed(null), 1300);

      if (action === "copied") {
        toast("Copied image — Ctrl+V straight into Teams!", "success");
      } else if (action === "downloaded") {
        toast(
          item.mediaType === "gif"
            ? "Downloaded GIF — drag into Teams or chat"
            : "Downloaded video",
          "success",
        );
      }
    } catch (err) {
      if (err instanceof DOMException && err.name === "AbortError") {
        return;
      }
      toast(
        err instanceof Error ? err.message : "Action failed",
        "error",
      );
    } finally {
      setBusy(false);
    }
  };

  const handleToggleFavorite = async (e: React.MouseEvent) => {
    e.stopPropagation();
    await updateReaction({
      id: item._id as Id<"reactions">,
      favorite: !item.favorite,
    });
  };

  const handleOpenDetail = (e: React.MouseEvent) => {
    e.stopPropagation();
    onInspect(item);
  };

  const actionHint =
    item.mediaType === "image"
      ? "Copy"
      : mobile
        ? "Share"
        : "Download";

  return (
    <div
      role="button"
      tabIndex={0}
      onClick={handlePrimaryClick}
      onKeyDown={(e) => {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          void handlePrimaryClick();
        }
      }}
      onMouseEnter={() => {
        if (item.mediaType === "video" && videoRef.current) {
          void videoRef.current.play().catch(() => {});
        }
      }}
      onMouseLeave={() => {
        if (item.mediaType === "video" && videoRef.current) {
          videoRef.current.pause();
        }
      }}
      className="group relative flex flex-col overflow-hidden rounded-2xl border border-zinc-800/80 bg-zinc-900/80 text-left transition duration-150 hover:border-violet-500/50 hover:shadow-xl hover:shadow-violet-950/30 focus:outline-none focus:ring-2 focus:ring-violet-500"
    >
      <div className="relative aspect-square w-full overflow-hidden bg-zinc-950">
        {!item.url ? (
          <div className="flex h-full w-full items-center justify-center text-xs text-zinc-600">
            Missing file
          </div>
        ) : isVideoBacked ? (
          <video
            ref={videoRef}
            src={item.url}
            poster={item.thumbnailUrl ?? undefined}
            muted
            loop
            playsInline
            autoPlay={isLoopingGifVideo}
            preload="metadata"
            className="h-full w-full object-cover transition duration-200 group-hover:scale-[1.03]"
          />
        ) : (
          <img
            src={item.url}
            alt={item.aiCaption || item.userNotes || "Reaction"}
            loading="lazy"
            className="h-full w-full object-cover transition duration-200 group-hover:scale-[1.03]"
          />
        )}

        {/* Top-left media badge */}
        <div className="pointer-events-none absolute left-2 top-2 flex items-center gap-1">
          {item.mediaType === "gif" && (
            <span className="rounded-md bg-black/70 px-1.5 py-0.5 text-[10px] font-bold tracking-wider text-violet-200 backdrop-blur-sm">
              GIF
            </span>
          )}
          {item.mediaType === "video" && (
            <span className="flex items-center gap-1 rounded-md bg-black/70 px-1.5 py-0.5 text-[10px] font-bold tracking-wider text-sky-200 backdrop-blur-sm">
              <Film className="h-2.5 w-2.5" />
              VID
            </span>
          )}
          {!item.sfw && (
            <span className="rounded-md bg-rose-500/80 px-1.5 py-0.5 text-[10px] font-bold text-white backdrop-blur-sm">
              NSFW
            </span>
          )}
          {item.status === "indexing" && (
            <span
              title="AI indexing…"
              className="flex items-center gap-1 rounded-md bg-violet-500/80 px-1.5 py-0.5 text-[10px] font-medium text-white backdrop-blur-sm"
            >
              <Sparkles className="h-2.5 w-2.5 animate-pulse" />
            </span>
          )}
        </div>

        {/* Top-right micro actions */}
        <div className="absolute right-2 top-2 flex items-center gap-1 opacity-100 transition sm:opacity-0 sm:group-hover:opacity-100">
          <button
            type="button"
            onClick={handleToggleFavorite}
            aria-label={item.favorite ? "Unfavorite" : "Favorite"}
            className={`rounded-lg p-1.5 backdrop-blur-md transition ${
              item.favorite
                ? "bg-amber-500/90 text-zinc-950"
                : "bg-black/60 text-zinc-200 hover:bg-black/80"
            }`}
          >
            <Star
              className={`h-3.5 w-3.5 ${item.favorite ? "fill-current" : ""}`}
            />
          </button>
          <button
            type="button"
            onClick={handleOpenDetail}
            aria-label="Details and tags"
            className="rounded-lg bg-black/60 p-1.5 text-zinc-200 backdrop-blur-md transition hover:bg-black/80"
          >
            <Info className="h-3.5 w-3.5" />
          </button>
        </div>

        {/* Hover / acting overlay */}
        <div
          className={`pointer-events-none absolute inset-x-0 bottom-0 flex items-center justify-between bg-gradient-to-t from-black/85 via-black/40 to-transparent px-2.5 pb-2 pt-7 transition ${
            justActed || busy
              ? "opacity-100"
              : "opacity-0 group-hover:opacity-100"
          }`}
        >
          <span className="line-clamp-1 text-[11px] text-zinc-200">
            {item.userNotes || item.aiCaption || item.sourceText || ""}
          </span>
          <span className="ml-2 flex shrink-0 items-center gap-1 rounded-md bg-white/15 px-2 py-0.5 text-[11px] font-medium text-white backdrop-blur">
            {busy ? (
              <Loader2 className="h-3 w-3 animate-spin" />
            ) : justActed ? (
              <>
                <Check className="h-3 w-3 text-emerald-300" />
                {justActed}
              </>
            ) : item.mediaType === "image" ? (
              <>
                <Copy className="h-3 w-3" />
                {actionHint}
              </>
            ) : mobile ? (
              <>
                <Share2 className="h-3 w-3" />
                {actionHint}
              </>
            ) : (
              <>
                <Download className="h-3 w-3" />
                {actionHint}
              </>
            )}
          </span>
        </div>

        {/* Instant confirmation badge */}
        {justActed && (
          <div className="pointer-events-none absolute inset-0 flex items-center justify-center bg-emerald-500/20 backdrop-blur-[1px]">
            <div className="flex items-center gap-1.5 rounded-full bg-emerald-500 px-3 py-1 text-xs font-semibold text-zinc-950 shadow-lg">
              <Check className="h-3.5 w-3.5 stroke-[3]" />
              {justActed}
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
