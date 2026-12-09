import { useAction } from "convex/react";
import {
  Link2,
  Loader2,
  ShieldCheck,
  Upload,
  X,
} from "lucide-react";
import { useRef, useState, type FormEvent } from "react";
import { api } from "../../convex/_generated/api";
import { useReactionUploader } from "../hooks/useReactionUploader";
import { useToast } from "./Toast";

interface AddReactionModalProps {
  open: boolean;
  onClose: () => void;
}

export function AddReactionModal({ open, onClose }: AddReactionModalProps) {
  const importFromXUrl = useAction(api.importer.importFromXUrl);
  const { uploadFiles, progress } = useReactionUploader();
  const { toast } = useToast();

  const [tab, setTab] = useState<"x" | "upload">("x");
  const [xUrl, setXUrl] = useState("");
  const [notes, setNotes] = useState("");
  const [sfw, setSfw] = useState(true);
  const [importing, setImporting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  if (!open) return null;

  const handleImportX = async (e: FormEvent) => {
    e.preventDefault();
    if (!xUrl.trim()) return;
    setError(null);
    setImporting(true);
    try {
      const res = await importFromXUrl({
        url: xUrl.trim(),
        userNotes: notes.trim() || undefined,
        sfw,
      });
      toast(
        `Imported ${res.importedCount} reaction${res.importedCount === 1 ? "" : "s"}${res.author ? ` from @${res.author}` : ""}`,
        "success",
      );
      setXUrl("");
      setNotes("");
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to import from X");
    } finally {
      setImporting(false);
    }
  };

  const handleFilesSelected = async (fileList: FileList | null) => {
    if (!fileList || fileList.length === 0) return;
    setError(null);
    try {
      const { uploaded, skipped } = await uploadFiles(Array.from(fileList), {
        userNotes: notes.trim() || undefined,
        sfw,
      });
      if (uploaded > 0) {
        toast(
          `Uploaded ${uploaded} reaction${uploaded === 1 ? "" : "s"}${skipped > 0 ? ` (${skipped} skipped)` : ""}`,
          "success",
        );
        setNotes("");
        onClose();
      } else {
        setError("No supported non-empty image, GIF, or video files found.");
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "Upload failed");
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-end justify-center bg-black/75 p-0 backdrop-blur-sm sm:items-center sm:p-4"
      onClick={onClose}
    >
      <div
        className="w-full max-w-md rounded-t-2xl border border-zinc-800 bg-zinc-900 p-5 shadow-2xl sm:rounded-2xl"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="mb-4 flex items-center justify-between">
          <h2 className="text-base font-semibold text-zinc-100">
            Add to Vault
          </h2>
          <button
            type="button"
            onClick={onClose}
            className="rounded-lg p-1.5 text-zinc-400 transition hover:bg-zinc-800 hover:text-zinc-200"
            aria-label="Close"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="mb-4 grid grid-cols-2 gap-1.5 rounded-xl bg-zinc-950 p-1">
          <button
            type="button"
            onClick={() => {
              setTab("x");
              setError(null);
            }}
            className={`flex items-center justify-center gap-1.5 rounded-lg py-2 text-xs font-medium transition ${
              tab === "x"
                ? "bg-zinc-800 text-zinc-100 shadow"
                : "text-zinc-400 hover:text-zinc-200"
            }`}
          >
            <Link2 className="h-3.5 w-3.5" />
            Paste X Link
          </button>
          <button
            type="button"
            onClick={() => {
              setTab("upload");
              setError(null);
            }}
            className={`flex items-center justify-center gap-1.5 rounded-lg py-2 text-xs font-medium transition ${
              tab === "upload"
                ? "bg-zinc-800 text-zinc-100 shadow"
                : "text-zinc-400 hover:text-zinc-200"
            }`}
          >
            <Upload className="h-3.5 w-3.5" />
            Upload Files
          </button>
        </div>

        {tab === "x" ? (
          <form onSubmit={handleImportX} className="space-y-3.5">
            <div>
              <label
                htmlFor="x-url"
                className="mb-1.5 block text-xs font-medium text-zinc-400"
              >
                X / Twitter post URL
              </label>
              <input
                id="x-url"
                type="url"
                required
                autoFocus
                value={xUrl}
                onChange={(e) => setXUrl(e.target.value)}
                placeholder="https://x.com/username/status/..."
                className="w-full rounded-xl border border-zinc-800 bg-zinc-950 px-3.5 py-2.5 text-sm text-zinc-100 placeholder-zinc-600 outline-none focus:border-violet-500 focus:ring-2 focus:ring-violet-500/20"
              />
              <p className="mt-1.5 text-xs text-zinc-500">
                Automatically pulls all photos, GIFs, and videos from the post.
                Tip: you can also press <kbd className="rounded bg-zinc-800 px-1 py-0.5 text-[10px] text-zinc-300">Ctrl+V</kbd> anywhere on the main page!
              </p>
            </div>

            <div>
              <label
                htmlFor="x-notes"
                className="mb-1.5 block text-xs font-medium text-zinc-400"
              >
                Quick tags / notes <span className="text-zinc-600">(optional)</span>
              </label>
              <input
                id="x-notes"
                type="text"
                value={notes}
                onChange={(e) => setNotes(e.target.value)}
                placeholder="e.g. standup awkward silence, Friday deploy"
                className="w-full rounded-xl border border-zinc-800 bg-zinc-950 px-3.5 py-2 text-sm text-zinc-100 placeholder-zinc-600 outline-none focus:border-violet-500"
              />
            </div>

            <label className="flex cursor-pointer items-center justify-between rounded-xl border border-zinc-800/80 bg-zinc-950/60 px-3.5 py-2.5">
              <span className="flex items-center gap-2 text-xs font-medium text-zinc-300">
                <ShieldCheck className="h-4 w-4 text-emerald-400" />
                Work-safe (SFW) by default
              </span>
              <input
                type="checkbox"
                checked={sfw}
                onChange={(e) => setSfw(e.target.checked)}
                className="h-4 w-4 accent-violet-500"
              />
            </label>

            {error && (
              <div className="rounded-xl border border-rose-500/30 bg-rose-500/10 px-3 py-2 text-xs text-rose-200">
                {error}
              </div>
            )}

            <button
              type="submit"
              disabled={importing}
              className="flex w-full items-center justify-center gap-2 rounded-xl bg-violet-600 px-4 py-2.5 text-sm font-medium text-white transition hover:bg-violet-500 disabled:opacity-60"
            >
              {importing ? (
                <>
                  <Loader2 className="h-4 w-4 animate-spin" />
                  Importing from X…
                </>
              ) : (
                "Import media"
              )}
            </button>
          </form>
        ) : (
          <div className="space-y-3.5">
            <input
              ref={fileInputRef}
              type="file"
              multiple
              accept="image/*,video/*"
              onChange={(e) => handleFilesSelected(e.target.files)}
              className="hidden"
            />
            <button
              type="button"
              disabled={Boolean(progress)}
              onClick={() => fileInputRef.current?.click()}
              className="flex w-full flex-col items-center justify-center gap-2 rounded-2xl border-2 border-dashed border-zinc-700 bg-zinc-950/60 px-6 py-9 text-center transition hover:border-violet-500/70 hover:bg-zinc-950"
            >
              {progress ? (
                <>
                  <Loader2 className="h-7 w-7 animate-spin text-violet-400" />
                  <p className="text-sm font-medium text-zinc-200">
                    Uploading {progress.completed} / {progress.total}…
                  </p>
                </>
              ) : (
                <>
                  <Upload className="h-7 w-7 text-violet-400" />
                  <p className="text-sm font-medium text-zinc-200">
                    Choose images, GIFs, or short videos
                  </p>
                  <p className="text-xs text-zinc-500">
                    Select multiple files at once for bulk import
                  </p>
                </>
              )}
            </button>

            <div>
              <label
                htmlFor="upload-notes"
                className="mb-1.5 block text-xs font-medium text-zinc-400"
              >
                Optional tags for this batch
              </label>
              <input
                id="upload-notes"
                type="text"
                value={notes}
                onChange={(e) => setNotes(e.target.value)}
                placeholder="e.g. cat memes, office reactions"
                className="w-full rounded-xl border border-zinc-800 bg-zinc-950 px-3.5 py-2 text-sm text-zinc-100 placeholder-zinc-600 outline-none focus:border-violet-500"
              />
            </div>

            {error && (
              <div className="rounded-xl border border-rose-500/30 bg-rose-500/10 px-3 py-2 text-xs text-rose-200">
                {error}
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
