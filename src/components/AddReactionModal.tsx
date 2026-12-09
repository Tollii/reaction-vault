import { useAction } from "convex/react";
import { Loader2, Upload, X } from "lucide-react";
import { useRef, useState, type FormEvent } from "react";
import { api } from "../../convex/_generated/api";
import { useReactionUploader } from "../hooks/useReactionUploader";
import { runClientActionSpan } from "../telemetry/tracing";
import { enrichClient } from "../telemetry/wideEvent";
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
      const res = await runClientActionSpan(
        { name: "ui.importFromXUrl" },
        async (scope) => {
          enrichClient(
            {
              import: {
                trigger: "modal",
                sfw,
                has_notes: Boolean(notes.trim()),
              },
            },
            scope.context,
          );

          const out = await importFromXUrl({
            url: xUrl.trim(),
            userNotes: notes.trim() || undefined,
            sfw,
            traceparent: scope.carrier.traceparent,
            requestId: scope.carrier.requestId,
          });

          enrichClient(
            {
              import: {
                imported_count: out.importedCount,
                duplicate_count: out.duplicateCount,
              },
            },
            scope.context,
          );

          return out;
        },
      );

      if (res.importedCount > 0) {
        toast(
          `Imported ${res.importedCount} reaction${res.importedCount === 1 ? "" : "s"}${res.author ? ` from @${res.author}` : ""}${res.duplicateCount > 0 ? ` (${res.duplicateCount} duplicate${res.duplicateCount === 1 ? "" : "s"} skipped)` : ""}.`,
          "success",
        );
      } else if (res.duplicateCount > 0) {
        toast("Already in your library.", "info");
      }

      setXUrl("");
      setNotes("");
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to import from X.");
    } finally {
      setImporting(false);
    }
  };

  const handleFilesSelected = async (fileList: FileList | null) => {
    if (!fileList || fileList.length === 0) return;
    setError(null);

    try {
      const { uploaded, duplicates, skipped } = await uploadFiles(
        Array.from(fileList),
        {
          userNotes: notes.trim() || undefined,
          sfw,
        },
      );

      if (uploaded > 0) {
        const extras: string[] = [];

        if (duplicates > 0) {
          extras.push(
            `${duplicates} duplicate${duplicates === 1 ? "" : "s"} skipped`,
          );
        }

        if (skipped > 0) extras.push(`${skipped} unsupported`);

        toast(
          `Uploaded ${uploaded} reaction${uploaded === 1 ? "" : "s"}${extras.length > 0 ? ` (${extras.join(", ")})` : ""}.`,
          "success",
        );
        setNotes("");
        onClose();
      } else if (duplicates > 0) {
        toast(
          `Already in your library (${duplicates} duplicate${duplicates === 1 ? "" : "s"} skipped).`,
          "info",
        );
        onClose();
      } else {
        setError("No supported non-empty image, GIF, or video files found.");
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "Upload failed.");
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-end justify-center bg-[var(--scrim)] p-0 backdrop-blur-[2px] sm:items-center sm:p-4"
      onClick={onClose}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="add-reaction-heading"
        className="w-full max-w-md rounded-t-2xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)] p-6 shadow-2xl sm:rounded-2xl"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="mb-5 flex items-center justify-between">
          <h2
            id="add-reaction-heading"
            className="text-heading-scale font-bold text-[var(--text-primary)]"
          >
            Add reaction
          </h2>
          <button
            type="button"
            onClick={onClose}
            className="rounded-lg p-1.5 text-[var(--text-muted)] transition-[background-color,color] duration-150 hover:bg-[var(--bg-surface)] hover:text-[var(--text-primary)]"
            aria-label="Close"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {/* Connected segmented tab bar */}
        <div
          role="tablist"
          aria-label="Import method"
          className="mb-5 grid grid-cols-2 rounded-xl bg-[var(--bg-surface)] p-1"
        >
          <button
            type="button"
            role="tab"
            aria-selected={tab === "x"}
            onClick={() => {
              setTab("x");
              setError(null);
            }}
            className={`rounded-lg py-2 text-sm-scale font-semibold transition-[background-color,color,box-shadow] duration-150 ${
              tab === "x"
                ? "bg-[var(--bg-elevated)] text-[var(--text-primary)] shadow-sm"
                : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
            }`}
          >
            Paste X link
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === "upload"}
            onClick={() => {
              setTab("upload");
              setError(null);
            }}
            className={`rounded-lg py-2 text-sm-scale font-semibold transition-[background-color,color,box-shadow] duration-150 ${
              tab === "upload"
                ? "bg-[var(--bg-elevated)] text-[var(--text-primary)] shadow-sm"
                : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
            }`}
          >
            Upload files
          </button>
        </div>

        {tab === "x" ? (
          <form onSubmit={handleImportX} className="space-y-4">
            <div>
              <label
                htmlFor="x-url"
                className="mb-1.5 block text-sm-scale font-medium text-[var(--text-primary)]"
              >
                Post link
              </label>
              <input
                id="x-url"
                type="url"
                required
                autoFocus
                value={xUrl}
                onChange={(e) => setXUrl(e.target.value)}
                placeholder="https://x.com/username/status/..."
                className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-3.5 py-2.5 text-body-scale text-[var(--text-primary)] placeholder-[var(--text-placeholder)] outline-none transition-[border-color,box-shadow] duration-150 focus:border-[var(--text-primary)] focus:bg-[var(--bg-elevated)] focus:ring-2 focus:ring-[var(--focus-ring)]"
              />
              <p className="mt-1.5 text-sm-scale text-[var(--text-muted)]">
                Pulls every photo, GIF, and video from the post. You can also
                press Ctrl+V anywhere on the main screen.
              </p>
            </div>

            <div>
              <label
                htmlFor="x-notes"
                className="mb-1.5 block text-sm-scale font-medium text-[var(--text-primary)]"
              >
                Custom tags or notes (optional)
              </label>
              <input
                id="x-notes"
                type="text"
                value={notes}
                onChange={(e) => setNotes(e.target.value)}
                placeholder="Standup silence, Friday deploy"
                className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-3.5 py-2.5 text-body-scale text-[var(--text-primary)] placeholder-[var(--text-placeholder)] outline-none transition-[border-color] duration-150 focus:border-[var(--text-primary)] focus:bg-[var(--bg-elevated)]"
              />
            </div>

            <div className="flex items-center justify-between border-t border-[var(--border-subtle)] pt-4">
              <span className="text-sm-scale font-medium text-[var(--text-primary)]">
                Mark as work-safe (SFW)
              </span>
              <button
                type="button"
                role="switch"
                aria-checked={sfw}
                onClick={() => setSfw((v) => !v)}
                className={`relative inline-flex h-6 w-11 shrink-0 cursor-pointer rounded-full transition-[background-color] duration-200 ease-[cubic-bezier(0.22,1,0.36,1)] ${
                  sfw ? "bg-[var(--status-safe)]" : "bg-[var(--switch-off)]"
                }`}
              >
                <span
                  className={`pointer-events-none inline-block h-5 w-5 translate-y-0.5 rounded-full bg-white shadow transition-[transform] duration-200 ease-[cubic-bezier(0.22,1,0.36,1)] ${
                    sfw ? "translate-x-5" : "translate-x-0.5"
                  }`}
                />
              </button>
            </div>

            {error && (
              <p
                role="alert"
                className="rounded-xl border border-[var(--status-danger-border)] bg-[var(--status-danger-soft)] px-3.5 py-2.5 text-sm-scale text-[var(--status-danger)]"
              >
                {error}
              </p>
            )}

            <button
              type="submit"
              disabled={importing}
              className="flex w-full items-center justify-center gap-2 rounded-xl bg-[var(--accent)] px-4 py-2.5 text-body-scale font-semibold text-white transition-[background-color] duration-150 hover:bg-[var(--accent-hover)] disabled:opacity-60"
            >
              {importing ? (
                <>
                  <Loader2 className="h-4 w-4 animate-spin" />
                  Importing from X...
                </>
              ) : (
                "Import media"
              )}
            </button>
          </form>
        ) : (
          <div className="space-y-4">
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
              className="flex w-full flex-col items-center justify-center gap-2 rounded-xl border-2 border-dashed border-[var(--border-strong)] bg-[var(--bg-canvas)] px-6 py-10 text-center transition-[border-color,background-color] duration-150 hover:border-[var(--accent)] hover:bg-[var(--accent-soft)]/50"
            >
              {progress ? (
                <>
                  <Loader2 className="h-6 w-6 animate-spin text-[var(--accent)]" />
                  <p className="text-body-scale font-semibold text-[var(--text-primary)]">
                    Uploading {progress.completed} of {progress.total}...
                  </p>
                </>
              ) : (
                <>
                  <Upload className="h-6 w-6 text-[var(--accent)]" />
                  <p className="text-body-scale font-semibold text-[var(--text-primary)]">
                    Choose images, GIFs, or short videos
                  </p>
                  <p className="text-sm-scale text-[var(--text-muted)]">
                    Select multiple files at once for bulk import
                  </p>
                </>
              )}
            </button>

            <div>
              <label
                htmlFor="upload-notes"
                className="mb-1.5 block text-sm-scale font-medium text-[var(--text-primary)]"
              >
                Batch notes (optional)
              </label>
              <input
                id="upload-notes"
                type="text"
                value={notes}
                onChange={(e) => setNotes(e.target.value)}
                placeholder="Cat memes, office reactions"
                className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-3.5 py-2.5 text-body-scale text-[var(--text-primary)] placeholder-[var(--text-placeholder)] outline-none transition-[border-color] duration-150 focus:border-[var(--text-primary)] focus:bg-[var(--bg-elevated)]"
              />
            </div>

            {error && (
              <p
                role="alert"
                className="rounded-xl border border-[var(--status-danger-border)] bg-[var(--status-danger-soft)] px-3.5 py-2.5 text-sm-scale text-[var(--status-danger)]"
              >
                {error}
              </p>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
