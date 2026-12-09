import { useMutation } from "convex/react";
import {
  Copy,
  Download,
  ExternalLink,
  Loader2,
  RefreshCw,
  Save,
  Share2,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
  Star,
  Trash2,
  X,
} from "lucide-react";
import { useEffect, useState } from "react";
import { api } from "../../convex/_generated/api";
import type { Id } from "../../convex/_generated/dataModel";
import {
  copyImageToClipboard,
  downloadReactionFile,
  shareReactionFile,
  type ReactionItem,
} from "../lib/media";
import { useToast } from "./Toast";

interface ReactionDetailModalProps {
  item: ReactionItem | null;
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

  useEffect(() => {
    setNotes(item?.userNotes ?? "");
  }, [item]);

  if (!item) return null;

  const isVideoBacked = item.mimeType.startsWith("video/");
  const canWebShare = typeof navigator !== "undefined" && typeof navigator.share === "function";

  const handleSaveNotes = async () => {
    setSaving(true);
    try {
      await updateReaction({
        id: item._id as Id<"reactions">,
        userNotes: notes,
      });
      toast("Saved notes & refreshed search index", "success");
    } catch {
      toast("Could not save notes", "error");
    } finally {
      setSaving(false);
    }
  };

  const handleCopy = async () => {
    try {
      await copyImageToClipboard(item);
      void markUsed({ id: item._id as Id<"reactions"> });
      toast("Copied PNG to clipboard!", "success");
    } catch (err) {
      toast(
        err instanceof Error ? err.message : "Could not copy image",
        "error",
      );
    }
  };

  const handleShare = async () => {
    try {
      const ok = await shareReactionFile(item);
      if (ok) {
        void markUsed({ id: item._id as Id<"reactions"> });
      } else {
        toast("Native file sharing not supported on this browser", "info");
      }
    } catch (err) {
      if (err instanceof DOMException && err.name === "AbortError") return;
      toast("Share failed", "error");
    }
  };

  const handleDownload = async () => {
    try {
      await downloadReactionFile(item);
      void markUsed({ id: item._id as Id<"reactions"> });
      toast("Downloaded file", "success");
    } catch {
      toast("Download failed", "error");
    }
  };

  const handleDelete = async () => {
    if (!window.confirm("Delete this reaction permanently?")) return;
    setDeleting(true);
    try {
      await removeReaction({ id: item._id as Id<"reactions"> });
      toast("Deleted reaction", "info");
      onClose();
    } catch {
      toast("Could not delete reaction", "error");
      setDeleting(false);
    }
  };

  const handleReindex = async () => {
    try {
      await triggerReindex({ id: item._id as Id<"reactions"> });
      toast("Re-indexing with AI…", "info");
    } catch {
      toast("Could not schedule re-index", "error");
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-end justify-center bg-black/80 p-0 backdrop-blur-sm sm:items-center sm:p-4"
      onClick={onClose}
    >
      <div
        className="max-h-[92dvh] w-full max-w-2xl overflow-y-auto rounded-t-2xl border border-zinc-800 bg-zinc-900 shadow-2xl sm:rounded-2xl"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="sticky top-0 z-10 flex items-center justify-between border-b border-zinc-800 bg-zinc-900/95 px-4 py-3 backdrop-blur">
          <div className="flex items-center gap-2">
            <span className="rounded-md bg-zinc-800 px-2 py-0.5 text-[11px] font-semibold uppercase tracking-wide text-zinc-300">
              {item.mediaType}
            </span>
            <span className="text-xs text-zinc-500">
              Used {item.useCount} time{item.useCount === 1 ? "" : "s"}
            </span>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="rounded-lg p-1.5 text-zinc-400 hover:bg-zinc-800 hover:text-zinc-100"
            aria-label="Close"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="grid gap-5 p-4 sm:grid-cols-2 sm:p-5">
          {/* Media Preview */}
          <div className="flex flex-col gap-3">
            <div className="flex max-h-80 items-center justify-center overflow-hidden rounded-xl border border-zinc-800 bg-zinc-950">
              {!item.url ? (
                <div className="p-10 text-xs text-zinc-600">No preview</div>
              ) : isVideoBacked ? (
                <video
                  src={item.url}
                  poster={item.thumbnailUrl ?? undefined}
                  controls={item.mediaType === "video"}
                  autoPlay
                  loop
                  muted={item.mediaType === "gif"}
                  playsInline
                  className="max-h-80 w-full object-contain"
                />
              ) : (
                <img
                  src={item.url}
                  alt={item.aiCaption || "Reaction preview"}
                  className="max-h-80 w-full object-contain"
                />
              )}
            </div>

            <div className="flex flex-wrap gap-2">
              {item.mediaType === "image" && (
                <button
                  type="button"
                  onClick={handleCopy}
                  className="flex flex-1 items-center justify-center gap-1.5 rounded-xl bg-violet-600 px-3 py-2 text-xs font-medium text-white transition hover:bg-violet-500"
                >
                  <Copy className="h-3.5 w-3.5" />
                  Copy PNG
                </button>
              )}
              {canWebShare && (
                <button
                  type="button"
                  onClick={handleShare}
                  className="flex flex-1 items-center justify-center gap-1.5 rounded-xl bg-zinc-800 px-3 py-2 text-xs font-medium text-zinc-100 transition hover:bg-zinc-700"
                >
                  <Share2 className="h-3.5 w-3.5" />
                  Share
                </button>
              )}
              <button
                type="button"
                onClick={handleDownload}
                className="flex flex-1 items-center justify-center gap-1.5 rounded-xl bg-zinc-800 px-3 py-2 text-xs font-medium text-zinc-100 transition hover:bg-zinc-700"
              >
                <Download className="h-3.5 w-3.5" />
                Download
              </button>
            </div>
          </div>

          {/* Metadata & Controls */}
          <div className="flex flex-col gap-4">
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() =>
                  void updateReaction({
                    id: item._id as Id<"reactions">,
                    favorite: !item.favorite,
                  })
                }
                className={`flex flex-1 items-center justify-center gap-1.5 rounded-xl border px-3 py-2 text-xs font-medium transition ${
                  item.favorite
                    ? "border-amber-500/40 bg-amber-500/15 text-amber-300"
                    : "border-zinc-800 bg-zinc-950 text-zinc-300 hover:border-zinc-700"
                }`}
              >
                <Star
                  className={`h-3.5 w-3.5 ${item.favorite ? "fill-current" : ""}`}
                />
                {item.favorite ? "Favorited" : "Favorite"}
              </button>

              <button
                type="button"
                onClick={() =>
                  void updateReaction({
                    id: item._id as Id<"reactions">,
                    sfw: !item.sfw,
                  })
                }
                className={`flex flex-1 items-center justify-center gap-1.5 rounded-xl border px-3 py-2 text-xs font-medium transition ${
                  item.sfw
                    ? "border-emerald-500/30 bg-emerald-500/10 text-emerald-300"
                    : "border-rose-500/40 bg-rose-500/15 text-rose-300"
                }`}
              >
                {item.sfw ? (
                  <>
                    <ShieldCheck className="h-3.5 w-3.5" />
                    Work-safe
                  </>
                ) : (
                  <>
                    <ShieldAlert className="h-3.5 w-3.5" />
                    NSFW
                  </>
                )}
              </button>
            </div>

            <div>
              <label
                htmlFor="detail-notes"
                className="mb-1.5 block text-xs font-medium text-zinc-400"
              >
                Your tags / notes
              </label>
              <div className="flex gap-2">
                <input
                  id="detail-notes"
                  type="text"
                  value={notes}
                  onChange={(e) => setNotes(e.target.value)}
                  placeholder="Add keywords or situations…"
                  className="w-full rounded-xl border border-zinc-800 bg-zinc-950 px-3 py-2 text-xs text-zinc-100 placeholder-zinc-600 outline-none focus:border-violet-500"
                />
                <button
                  type="button"
                  disabled={saving}
                  onClick={handleSaveNotes}
                  className="flex shrink-0 items-center gap-1 rounded-xl bg-zinc-800 px-3 py-2 text-xs font-medium text-zinc-100 hover:bg-zinc-700 disabled:opacity-50"
                >
                  {saving ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  ) : (
                    <Save className="h-3.5 w-3.5" />
                  )}
                  Save
                </button>
              </div>
            </div>

            {/* AI Search Metadata */}
            <div className="rounded-xl border border-zinc-800 bg-zinc-950/70 p-3 text-xs">
              <div className="mb-2 flex items-center justify-between">
                <span className="flex items-center gap-1.5 font-medium text-zinc-300">
                  <Sparkles className="h-3.5 w-3.5 text-violet-400" />
                  AI Search Index
                </span>
                {item.mediaType !== "video" && (
                  <button
                    type="button"
                    onClick={handleReindex}
                    className="flex items-center gap-1 text-[11px] text-violet-400 hover:text-violet-300"
                  >
                    <RefreshCw className="h-3 w-3" />
                    Re-index
                  </button>
                )}
              </div>

              {item.status === "indexing" ? (
                <p className="flex items-center gap-1.5 text-zinc-400">
                  <Loader2 className="h-3.5 w-3.5 animate-spin text-violet-400" />
                  Analyzing image & building semantic vector…
                </p>
              ) : item.mediaType === "video" ? (
                <p className="text-zinc-500">
                  Video vision indexing is skipped to stay fast & cheap. Search
                  uses your notes and X post text.
                </p>
              ) : item.aiCaption ? (
                <div className="space-y-1.5 text-zinc-400">
                  <p className="text-zinc-200">{item.aiCaption}</p>
                  {item.aiOcrText && (
                    <p>
                      <span className="text-zinc-500">Text:</span> “{item.aiOcrText}”
                    </p>
                  )}
                  {item.aiVibes && (
                    <p>
                      <span className="text-zinc-500">Vibes:</span> {item.aiVibes}
                    </p>
                  )}
                </div>
              ) : (
                <p className="text-zinc-500">
                  {item.errorMessage || "Not indexed yet."}
                </p>
              )}
            </div>

            {/* Original X Post */}
            {(item.sourceUrl || item.sourceText) && (
              <div className="rounded-xl border border-zinc-800 bg-zinc-950/70 p-3 text-xs">
                <div className="mb-1 flex items-center justify-between">
                  <span className="font-medium text-zinc-300">
                    Source {item.sourceAuthor ? `(@${item.sourceAuthor})` : ""}
                  </span>
                  {item.sourceUrl && (
                    <a
                      href={item.sourceUrl}
                      target="_blank"
                      rel="noreferrer"
                      className="flex items-center gap-1 text-violet-400 hover:text-violet-300"
                    >
                      Open
                      <ExternalLink className="h-3 w-3" />
                    </a>
                  )}
                </div>
                {item.sourceText && (
                  <p className="line-clamp-3 text-zinc-400">{item.sourceText}</p>
                )}
              </div>
            )}

            <button
              type="button"
              disabled={deleting}
              onClick={handleDelete}
              className="mt-auto flex items-center justify-center gap-1.5 rounded-xl border border-rose-500/20 bg-rose-500/10 px-3 py-2 text-xs font-medium text-rose-300 transition hover:bg-rose-500/20 disabled:opacity-50"
            >
              <Trash2 className="h-3.5 w-3.5" />
              {deleting ? "Deleting…" : "Delete reaction"}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
