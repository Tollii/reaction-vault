import { useMutation } from "convex/react";
import {
  Check,
  Copy,
  Download,
  ExternalLink,
  File as FileIcon,
  Loader2,
  RefreshCw,
  Share2,
  Star,
  Trash2,
  X,
} from "lucide-react";
import { useEffect, useState } from "react";
import { api } from "../../convex/_generated/api";
import { useCachedMediaUrl } from "../hooks/useCachedMediaUrl";
import {
  canUseWebShare,
  copyImageToClipboard,
  downloadReactionFile,
  getReactionCaption,
  makeFileName,
  shareReactionFile,
  type Reaction,
} from "../lib/media";
import { evictCachedMedia } from "../lib/mediaCache";
import { useToast } from "./Toast";

interface ReactionDetailModalProps {
  item: Reaction | null;
  onClose: () => void;
}

export function ReactionDetailModal({
  item,
  onClose,
}: ReactionDetailModalProps) {
  const updateReaction = useMutation(api.reactions.update);
  const removeReaction = useMutation(api.reactions.remove);
  const triggerReindex = useMutation(api.reactions.triggerReindex);
  const markUsed = useMutation(api.reactions.markUsed);
  const { toast } = useToast();

  const [notes, setNotes] = useState("");
  const [saving, setSaving] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [copiedName, setCopiedName] = useState(false);

  useEffect(() => {
    setNotes(item?.userNotes ?? "");
    setCopiedName(false);
  }, [item]);

  const isVideoBacked = Boolean(item?.mimeType.startsWith("video/"));

  const cachedImage = useCachedMediaUrl({
    cacheKey: item?.mediaKey,
    remoteUrl: item?.url,
    enabled: Boolean(item) && !isVideoBacked,
    eager: true,
  });

  const cachedPoster = useCachedMediaUrl({
    cacheKey: item?.thumbnailKey,
    remoteUrl: item?.thumbnailUrl,
    enabled: Boolean(item) && isVideoBacked && Boolean(item?.thumbnailUrl),
    eager: true,
  });

  if (!item) return null;

  const displayFileName = makeFileName(item);
  const canWebShare = canUseWebShare();

  const handleSaveNotes = async () => {
    setSaving(true);

    try {
      await updateReaction({
        id: item._id,
        userNotes: notes,
      });
      toast("Saved notes and refreshed search index.", "success");
    } catch {
      toast("Could not save notes.", "error");
    } finally {
      setSaving(false);
    }
  };

  const handleCopy = async () => {
    try {
      await copyImageToClipboard(item);
      void markUsed({ id: item._id });
      toast("Copied PNG to clipboard.", "success");
    } catch (err) {
      toast(
        err instanceof Error ? err.message : "Could not copy image.",
        "error",
      );
    }
  };

  const handleShare = async () => {
    try {
      const ok = await shareReactionFile(item);

      if (ok) {
        void markUsed({ id: item._id });
      } else {
        toast("Native file sharing is not supported on this browser.", "info");
      }
    } catch (err) {
      if (err instanceof DOMException && err.name === "AbortError") return;
      toast("Share failed.", "error");
    }
  };

  const handleDownload = async () => {
    try {
      await downloadReactionFile(item);
      void markUsed({ id: item._id });
      toast("Downloaded file.", "success");
    } catch {
      toast("Download failed.", "error");
    }
  };

  const handleDelete = async () => {
    if (!window.confirm("Delete this reaction permanently?")) return;
    setDeleting(true);

    try {
      await removeReaction({ id: item._id });
      void evictCachedMedia(item.mediaKey);

      if (item.thumbnailKey) {
        void evictCachedMedia(item.thumbnailKey);
      }

      toast("Deleted reaction.", "info");
      onClose();
    } catch {
      toast("Could not delete reaction.", "error");
      setDeleting(false);
    }
  };

  const handleReindex = async () => {
    try {
      await triggerReindex({ id: item._id });
      toast("Scheduled AI re-indexing.", "info");
    } catch {
      toast("Could not schedule re-indexing.", "error");
    }
  };

  const mediaTypeName =
    item.mediaType === "gif"
      ? "Animated GIF"
      : item.mediaType === "video"
        ? "Short video"
        : "Static image";

  return (
    <div
      className="fixed inset-0 z-50 flex items-end justify-center bg-[var(--scrim)] p-0 backdrop-blur-[2px] sm:items-center sm:p-4"
      onClick={onClose}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="reaction-detail-heading"
        className="max-h-[92dvh] w-full max-w-3xl overflow-y-auto rounded-t-2xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)] shadow-2xl sm:rounded-2xl"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="sticky top-0 z-10 flex items-center justify-between border-b border-[var(--border-subtle)] bg-[var(--bg-elevated)]/95 px-6 py-4 backdrop-blur-md">
          <div>
            <h2
              id="reaction-detail-heading"
              className="text-heading-scale font-bold text-[var(--text-primary)]"
            >
              Reaction details
            </h2>
            <p className="text-sm-scale text-[var(--text-muted)]">
              {mediaTypeName} · Used {item.useCount} time
              {item.useCount === 1 ? "" : "s"}
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="rounded-lg p-1.5 text-[var(--text-muted)] transition-[background-color,color] duration-150 hover:bg-[var(--bg-surface)] hover:text-[var(--text-primary)]"
            aria-label="Close"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="grid gap-6 p-6 sm:grid-cols-2">
          {/* Preview Column */}
          <div className="flex flex-col gap-4">
            <div className="flex max-h-80 items-center justify-center overflow-hidden rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)]">
              {!item.url ? (
                <div className="p-10 text-sm-scale text-[var(--text-muted)]">
                  No preview available
                </div>
              ) : isVideoBacked ? (
                <video
                  src={item.url}
                  poster={cachedPoster.src}
                  controls={item.mediaType === "video"}
                  autoPlay
                  loop
                  muted={item.mediaType === "gif"}
                  playsInline
                  className="max-h-80 w-full object-contain"
                />
              ) : cachedImage.src ? (
                <img
                  src={cachedImage.src}
                  alt={getReactionCaption(item) || "Reaction preview"}
                  className="max-h-80 w-full object-contain"
                />
              ) : (
                <div className="h-64 w-full animate-pulse bg-[var(--bg-surface)]" />
              )}
            </div>

            <div className="flex items-center justify-between gap-2 text-sm-scale text-[var(--text-muted)]">
              <span
                title={displayFileName}
                className="flex min-w-0 items-center gap-1.5"
              >
                <FileIcon className="h-3.5 w-3.5 shrink-0" />
                <span className="truncate font-medium text-[var(--text-primary)]">
                  {displayFileName}
                </span>
              </span>
              <button
                type="button"
                onClick={async () => {
                  await navigator.clipboard.writeText(displayFileName);
                  setCopiedName(true);
                  setTimeout(() => setCopiedName(false), 1400);
                }}
                aria-label="Copy filename"
                className="shrink-0 rounded-md p-1 text-[var(--text-muted)] transition-[color,background-color] duration-150 hover:bg-[var(--bg-surface)] hover:text-[var(--text-primary)]"
              >
                {copiedName ? (
                  <Check className="h-3.5 w-3.5 text-[var(--status-safe)]" />
                ) : (
                  <Copy className="h-3.5 w-3.5" />
                )}
              </button>
            </div>

            <div className="flex flex-wrap items-center gap-3">
              {item.mediaType === "image" ? (
                <button
                  type="button"
                  onClick={handleCopy}
                  className="flex flex-1 items-center justify-center gap-2 rounded-xl bg-[var(--accent)] px-4 py-2.5 text-sm-scale font-semibold text-white transition-[background-color] duration-150 hover:bg-[var(--accent-hover)]"
                >
                  <Copy className="h-4 w-4" />
                  Copy PNG
                </button>
              ) : canWebShare ? (
                <button
                  type="button"
                  onClick={handleShare}
                  className="flex flex-1 items-center justify-center gap-2 rounded-xl bg-[var(--accent)] px-4 py-2.5 text-sm-scale font-semibold text-white transition-[background-color] duration-150 hover:bg-[var(--accent-hover)]"
                >
                  <Share2 className="h-4 w-4" />
                  Share file
                </button>
              ) : (
                <button
                  type="button"
                  onClick={handleDownload}
                  className="flex flex-1 items-center justify-center gap-2 rounded-xl bg-[var(--accent)] px-4 py-2.5 text-sm-scale font-semibold text-white transition-[background-color] duration-150 hover:bg-[var(--accent-hover)]"
                >
                  <Download className="h-4 w-4" />
                  Download file
                </button>
              )}

              {(item.mediaType === "image" || canWebShare) && (
                <button
                  type="button"
                  onClick={handleDownload}
                  className="flex items-center gap-1.5 text-sm-scale font-medium text-[var(--text-primary)] underline decoration-[var(--border-strong)] underline-offset-4 transition-[color] duration-150 hover:text-[var(--accent)]"
                >
                  <Download className="h-4 w-4" />
                  Download
                </button>
              )}

              {item.mediaType === "image" && canWebShare && (
                <button
                  type="button"
                  onClick={handleShare}
                  className="flex items-center gap-1.5 text-sm-scale font-medium text-[var(--text-primary)] underline decoration-[var(--border-strong)] underline-offset-4 transition-[color] duration-150 hover:text-[var(--accent)]"
                >
                  <Share2 className="h-4 w-4" />
                  Share
                </button>
              )}
            </div>
          </div>

          {/* Metadata Column (grouped by hairline dividers, zero nested card cages) */}
          <div className="flex flex-col divide-y divide-[var(--border-subtle)]">
            <div className="space-y-3 pb-4">
              <div className="flex items-center justify-between">
                <span className="flex items-center gap-2 text-sm-scale font-medium text-[var(--text-primary)]">
                  <Star
                    className={`h-4 w-4 ${
                      item.favorite
                        ? "fill-[var(--accent)] text-[var(--accent)]"
                        : "text-[var(--text-muted)]"
                    }`}
                  />
                  Pin to favorites
                </span>
                <button
                  type="button"
                  role="switch"
                  aria-checked={item.favorite}
                  onClick={() =>
                    void updateReaction({
                      id: item._id,
                      favorite: !item.favorite,
                    })
                  }
                  className={`relative inline-flex h-6 w-11 shrink-0 cursor-pointer rounded-full transition-[background-color] duration-200 ease-[cubic-bezier(0.22,1,0.36,1)] ${
                    item.favorite ? "bg-[var(--accent)]" : "bg-[var(--switch-off)]"
                  }`}
                >
                  <span
                    className={`pointer-events-none inline-block h-5 w-5 translate-y-0.5 rounded-full bg-white shadow transition-[transform] duration-200 ease-[cubic-bezier(0.22,1,0.36,1)] ${
                      item.favorite ? "translate-x-5" : "translate-x-0.5"
                    }`}
                  />
                </button>
              </div>

              <div className="flex items-center justify-between">
                <span className="text-sm-scale font-medium text-[var(--text-primary)]">
                  Work-safe (SFW)
                </span>
                <button
                  type="button"
                  role="switch"
                  aria-checked={item.sfw}
                  onClick={() =>
                    void updateReaction({
                      id: item._id,
                      sfw: !item.sfw,
                    })
                  }
                  className={`relative inline-flex h-6 w-11 shrink-0 cursor-pointer rounded-full transition-[background-color] duration-200 ease-[cubic-bezier(0.22,1,0.36,1)] ${
                    item.sfw ? "bg-[var(--status-safe)]" : "bg-[var(--switch-off)]"
                  }`}
                >
                  <span
                    className={`pointer-events-none inline-block h-5 w-5 translate-y-0.5 rounded-full bg-white shadow transition-[transform] duration-200 ease-[cubic-bezier(0.22,1,0.36,1)] ${
                      item.sfw ? "translate-x-5" : "translate-x-0.5"
                    }`}
                  />
                </button>
              </div>
            </div>

            <div className="py-4">
              <label
                htmlFor="detail-notes"
                className="mb-1.5 block text-sm-scale font-medium text-[var(--text-primary)]"
              >
                Your notes and tags
              </label>
              <div className="flex gap-2">
                <input
                  id="detail-notes"
                  type="text"
                  value={notes}
                  onChange={(e) => setNotes(e.target.value)}
                  placeholder="Add keywords or situations..."
                  className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-3 py-2 text-sm-scale text-[var(--text-primary)] placeholder-[var(--text-placeholder)] outline-none transition-[border-color] duration-150 focus:border-[var(--text-primary)] focus:bg-[var(--bg-elevated)]"
                />
                <button
                  type="button"
                  disabled={saving}
                  onClick={handleSaveNotes}
                  className="flex shrink-0 items-center gap-1.5 rounded-xl bg-[var(--btn-secondary-bg)] px-3.5 py-2 text-sm-scale font-semibold text-[var(--btn-secondary-text)] transition-[opacity] duration-150 hover:opacity-90 disabled:opacity-50"
                >
                  {saving ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  ) : (
                    "Save"
                  )}
                </button>
              </div>
            </div>

            {/* AI Search Metadata */}
            <div className="py-4">
              <div className="mb-1.5 flex items-center justify-between">
                <h3 className="text-sm-scale font-semibold text-[var(--text-primary)]">
                  AI search index
                </h3>
                {item.mediaType !== "video" && (
                  <button
                    type="button"
                    onClick={handleReindex}
                    className="flex items-center gap-1 text-sm-scale font-medium text-[var(--accent)] transition-[opacity] duration-150 hover:opacity-80"
                  >
                    <RefreshCw className="h-3.5 w-3.5" />
                    Re-index
                  </button>
                )}
              </div>

              {item.indexing.status === "indexing" ? (
                <p className="flex items-center gap-2 text-sm-scale text-[var(--text-muted)]">
                  <Loader2 className="h-3.5 w-3.5 animate-spin text-[var(--accent)]" />
                  Analyzing visual vibe and building semantic vector...
                </p>
              ) : item.mediaType === "video" ? (
                <p className="text-sm-scale text-[var(--text-muted)]">
                  Vision indexing is skipped on short videos. Search matches
                  your notes and imported X post text.
                </p>
              ) : item.indexing.status === "ready" && item.indexing.caption ? (
                <div className="space-y-1.5 text-sm-scale text-[var(--text-muted)]">
                  <p className="text-[var(--text-primary)]">
                    {item.indexing.caption}
                  </p>
                  {item.indexing.ocrText && (
                    <p>
                      <strong className="font-medium text-[var(--text-primary)]">
                        Text:{" "}
                      </strong>
                      “{item.indexing.ocrText}”
                    </p>
                  )}
                  {item.indexing.vibes && (
                    <p>
                      <strong className="font-medium text-[var(--text-primary)]">
                        Vibes:{" "}
                      </strong>
                      {item.indexing.vibes}
                    </p>
                  )}
                </div>
              ) : item.indexing.status === "failed" ? (
                <p className="text-sm-scale text-[var(--text-muted)]">
                  {item.indexing.errorMessage}
                </p>
              ) : (
                <p className="text-sm-scale text-[var(--text-muted)]">
                  {(item.indexing.status === "skipped" &&
                    item.indexing.reason) ||
                    "Not indexed yet."}
                </p>
              )}
            </div>

            {/* Original X Post */}
            {item.source && (item.source.url || item.source.text) && (
              <div className="py-4">
                <div className="mb-1 flex items-center justify-between">
                  <h3 className="text-sm-scale font-semibold text-[var(--text-primary)]">
                    Source{" "}
                    {item.source.author ? `(@${item.source.author})` : ""}
                  </h3>
                  {item.source.url && (
                    <a
                      href={item.source.url}
                      target="_blank"
                      rel="noreferrer"
                      className="flex items-center gap-1 text-sm-scale font-medium text-[var(--accent)] hover:underline"
                    >
                      Open post
                      <ExternalLink className="h-3.5 w-3.5" />
                    </a>
                  )}
                </div>
                {item.source.text && (
                  <p className="line-clamp-3 text-sm-scale text-[var(--text-muted)]">
                    {item.source.text}
                  </p>
                )}
              </div>
            )}

            <div className="pt-4">
              <button
                type="button"
                disabled={deleting}
                onClick={handleDelete}
                className="flex items-center gap-1.5 text-sm-scale font-medium text-[var(--status-danger)] transition-[opacity] duration-150 hover:opacity-80 disabled:opacity-50"
              >
                <Trash2 className="h-4 w-4" />
                {deleting ? "Deleting..." : "Delete permanently"}
              </button>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
