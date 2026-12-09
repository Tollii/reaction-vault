import { createFileRoute } from "@tanstack/react-router";
import { useAction, useQuery } from "convex/react";
import { Loader2, Plus, Search, Upload, X } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { api } from "../../convex/_generated/api";
import type { Id } from "../../convex/_generated/dataModel";
import { ReactionCard } from "../components/ReactionCard";
import { ReactionDetailModal } from "../components/ReactionDetailModal";
import { useToast } from "../components/Toast";
import { useVaultUi } from "../context/VaultUiContext";
import { useReactionUploader } from "../hooks/useReactionUploader";
import {
  isXUrl,
  parseHydratedReaction,
  type MediaType,
  type Reaction,
} from "../lib/media";
import { runClientActionSpan } from "../telemetry/tracing";
import { enrichClient } from "../telemetry/wideEvent";

import {
  VaultSearchParamsSchema,
  type VaultSearchParams,
} from "../lib/searchParams";

export const Route = createFileRoute("/")({
  validateSearch: (search): VaultSearchParams => {
    const parsed = VaultSearchParamsSchema.safeParse(search);

    return parsed.success ? parsed.data : {};
  },
  component: VaultPage,
});

const PAGE_SIZE = 40;

const MEDIA_TABS: ReadonlyArray<{
  label: string;
  value: MediaType | undefined;
}> = [
  { label: "All", value: undefined },
  { label: "Images", value: "image" },
  { label: "GIFs", value: "gif" },
  { label: "Videos", value: "video" },
];

function VaultPage() {
  const searchParams = Route.useSearch();
  const navigate = Route.useNavigate();
  const { workMode, setAddModalOpen } = useVaultUi();
  const { toast } = useToast();

  const [inputQuery, setInputQuery] = useState(searchParams.q ?? "");
  const [searchResults, setSearchResults] = useState<Reaction[] | null>(null);
  const [searchMode, setSearchMode] = useState<string | null>(null);
  const [searching, setSearching] = useState(false);
  const [dragging, setDragging] = useState(false);
  const [importingPaste, setImportingPaste] = useState(false);
  const [selectedId, setSelectedId] = useState<Id<"reactions"> | null>(null);
  const [visibleCount, setVisibleCount] = useState(PAGE_SIZE);

  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const loadMoreRef = useRef<HTMLDivElement | null>(null);
  const semanticSearch = useAction(api.ai.semanticSearch);
  const importFromXUrl = useAction(api.importer.importFromXUrl);
  const { uploadFiles, progress } = useReactionUploader();

  // Single stable subscription so toggling Work mode, tabs, favorites, or sort
  // updates in 0ms with zero loading flash or image reload.
  const allItems = useQuery(api.reactions.list, {
    limit: 500,
  });

  useEffect(() => {
    setInputQuery(searchParams.q ?? "");
  }, [searchParams.q]);

  // Debounced semantic + keyword hybrid search (only re-runs when query changes;
  // media/Work mode/favorite filters apply instantaneously client-side).
  useEffect(() => {
    const trimmed = inputQuery.trim();

    if (!trimmed) {
      setSearchResults(null);
      setSearchMode(null);
      setSearching(false);

      return;
    }

    let cancelled = false;
    setSearching(true);

    const timer = setTimeout(() => {
      void (async () => {
        try {
          const res = await runClientActionSpan(
            { name: "ui.semanticSearch" },
            async (scope) => {
              enrichClient(
                { search: { query_length: trimmed.length } },
                scope.context,
              );

              const out = await semanticSearch({
                query: trimmed,
                limit: 64,
                traceparent: scope.carrier.traceparent,
                requestId: scope.carrier.requestId,
              });

              enrichClient(
                {
                  search: { mode: out.mode, result_count: out.results.length },
                },
                scope.context,
              );

              return out;
            },
          );

          if (!cancelled) {
            setSearchResults(res.results.map(parseHydratedReaction));
            setSearchMode(res.mode);
          }
        } catch {
          if (!cancelled) {
            setSearchResults([]);
          }
        } finally {
          if (!cancelled) setSearching(false);
        }
      })();
    }, 220);

    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [inputQuery, semanticSearch]);

  // Keyboard shortcuts: "/" focuses search, "Escape" clears search
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const target = e.target instanceof HTMLElement ? e.target : null;

      const inInput =
        target !== null &&
        (target.tagName === "INPUT" ||
          target.tagName === "TEXTAREA" ||
          target.isContentEditable);

      if (e.key === "/" && !inInput) {
        e.preventDefault();
        searchInputRef.current?.focus();
      } else if (e.key === "Escape" && target === searchInputRef.current) {
        setInputQuery("");
        void navigate({ search: (prev) => ({ ...prev, q: undefined }) });
        searchInputRef.current?.blur();
      }
    };

    window.addEventListener("keydown", onKeyDown);

    return () => window.removeEventListener("keydown", onKeyDown);
  }, [navigate]);

  // Global Ctrl+V paste handler (pasted image OR pasted X link)
  useEffect(() => {
    const onPaste = async (e: ClipboardEvent) => {
      const target = e.target instanceof HTMLElement ? e.target : null;

      const inInput =
        target !== null &&
        (target.tagName === "INPUT" ||
          target.tagName === "TEXTAREA" ||
          target.isContentEditable);

      const clipboard = e.clipboardData;

      if (!clipboard) return;

      const pastedFiles = Array.from(clipboard.files);

      if (pastedFiles.length > 0 && !inInput) {
        e.preventDefault();
        const { uploaded, duplicates } = await uploadFiles(pastedFiles);

        if (uploaded > 0) {
          toast(
            `Saved ${uploaded} pasted reaction${uploaded === 1 ? "" : "s"}${duplicates > 0 ? ` (${duplicates} duplicate${duplicates === 1 ? "" : "s"} skipped)` : ""}.`,
            "success",
          );
        } else if (duplicates > 0) {
          toast("Already in your library.", "info");
        }

        return;
      }

      const pastedText = clipboard.getData("text/plain")?.trim();

      if (pastedText && isXUrl(pastedText) && !inInput) {
        e.preventDefault();
        setImportingPaste(true);

        try {
          const res = await runClientActionSpan(
            { name: "ui.importFromXUrl" },
            async (scope) => {
              enrichClient({ import: { trigger: "paste" } }, scope.context);

              const out = await importFromXUrl({
                url: pastedText,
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
        } catch (err) {
          toast(
            err instanceof Error ? err.message : "Could not import X link.",
            "error",
          );
        } finally {
          setImportingPaste(false);
        }
      }
    };

    window.addEventListener("paste", onPaste);

    return () => window.removeEventListener("paste", onPaste);
  }, [uploadFiles, importFromXUrl, toast]);

  // Global Drag & Drop bulk upload
  useEffect(() => {
    let dragCounter = 0;

    const onDragEnter = (e: DragEvent) => {
      if (!e.dataTransfer?.types.includes("Files")) return;
      e.preventDefault();
      dragCounter++;
      setDragging(true);
    };

    const onDragOver = (e: DragEvent) => {
      if (!e.dataTransfer?.types.includes("Files")) return;
      e.preventDefault();
    };

    const onDragLeave = (e: DragEvent) => {
      if (!e.dataTransfer?.types.includes("Files")) return;
      dragCounter--;

      if (dragCounter <= 0) {
        dragCounter = 0;
        setDragging(false);
      }
    };

    const onDrop = async (e: DragEvent) => {
      e.preventDefault();
      dragCounter = 0;
      setDragging(false);
      const files = Array.from(e.dataTransfer?.files ?? []);

      if (files.length === 0) return;

      const { uploaded, duplicates, skipped } = await uploadFiles(files);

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
      } else if (duplicates > 0) {
        toast(
          `Already in your library (${duplicates} duplicate${duplicates === 1 ? "" : "s"} skipped).`,
          "info",
        );
      } else {
        toast("No supported image, GIF, or video files found.", "error");
      }
    };

    window.addEventListener("dragenter", onDragEnter);
    window.addEventListener("dragover", onDragOver);
    window.addEventListener("dragleave", onDragLeave);
    window.addEventListener("drop", onDrop);

    return () => {
      window.removeEventListener("dragenter", onDragEnter);
      window.removeEventListener("dragover", onDragOver);
      window.removeEventListener("dragleave", onDragLeave);
      window.removeEventListener("drop", onDrop);
    };
  }, [uploadFiles, toast]);

  const allReactions = useMemo(
    () => (allItems ? allItems.map(parseHydratedReaction) : undefined),
    [allItems],
  );

  const displayedItems = useMemo<Reaction[]>(() => {
    const source = inputQuery.trim()
      ? (searchResults ?? [])
      : (allReactions ?? []);

    const filtered = source.filter((item) => {
      if (workMode && !item.sfw) return false;

      if (searchParams.type && item.mediaType !== searchParams.type) return false;

      if (searchParams.fav && !item.favorite) return false;

      return true;
    });

    if (!inputQuery.trim() && searchParams.sort === "used") {
      return [...filtered].sort(
        (a, b) =>
          (b.lastUsedAt ?? 0) - (a.lastUsedAt ?? 0) ||
          b.useCount - a.useCount ||
          b._creationTime - a._creationTime,
      );
    }

    return filtered;
  }, [
    inputQuery,
    searchResults,
    allReactions,
    workMode,
    searchParams.type,
    searchParams.fav,
    searchParams.sort,
  ]);

  useEffect(() => {
    setVisibleCount(PAGE_SIZE);
  }, [
    inputQuery,
    workMode,
    searchParams.type,
    searchParams.fav,
    searchParams.sort,
  ]);

  const visibleItems = useMemo(
    () => displayedItems.slice(0, visibleCount),
    [displayedItems, visibleCount],
  );

  const hasMoreItems = visibleCount < displayedItems.length;

  useEffect(() => {
    if (!hasMoreItems) return;
    const node = loadMoreRef.current;

    if (!node || globalThis.IntersectionObserver === undefined) return;

    const observer = new globalThis.IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (entry.isIntersecting) {
            setVisibleCount((prev) => prev + PAGE_SIZE);

            break;
          }
        }
      },
      { rootMargin: "400px 0px" },
    );

    observer.observe(node);

    return () => observer.disconnect();
  }, [hasMoreItems, visibleCount]);

  const selectedItem = useMemo(() => {
    if (!selectedId) return null;
    const fromList = allReactions?.find((r) => r._id === selectedId);

    if (fromList) return fromList;

    return searchResults?.find((r) => r._id === selectedId) ?? null;
  }, [selectedId, allReactions, searchResults]);

  const setFilter = (patch: Partial<VaultSearchParams>) => {
    void navigate({
      replace: true,
      search: (prev) => ({
        ...prev,
        ...patch,
      }),
    });
  };

  const countText = inputQuery.trim()
    ? searching
      ? "Searching..."
      : `${displayedItems.length} result${displayedItems.length === 1 ? "" : "s"}${searchMode === "hybrid" ? " by semantic vibe" : ""}`
    : allItems === undefined
      ? "Loading library..."
      : `${displayedItems.length} item${displayedItems.length === 1 ? "" : "s"}${workMode ? " in work mode" : ""}`;

  return (
    <div className="space-y-6">
      {/* Direct workspace search bar & non-button selection controls */}
      <section aria-label="Search and filters" className="space-y-4">
        <div className="relative">
          <Search className="pointer-events-none absolute left-4 top-1/2 h-4 w-4 -translate-y-1/2 text-[var(--text-muted)]" />
          <input
            ref={searchInputRef}
            type="search"
            value={inputQuery}
            onChange={(e) => {
              const val = e.target.value;
              setInputQuery(val);
              setFilter({ q: val.trim() ? val : undefined });
            }}
            placeholder='Search by vibe, emotion, or text (press / to focus)...'
            className="w-full rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)] py-3.5 pl-11 pr-12 text-body-scale text-[var(--text-primary)] placeholder-[var(--text-placeholder)] shadow-xs outline-none transition-[border-color,box-shadow] duration-150 focus:border-[var(--text-primary)] focus:ring-2 focus:ring-[var(--focus-ring)]"
          />
          <div className="absolute right-3.5 top-1/2 flex -translate-y-1/2 items-center">
            {searching ? (
              <Loader2 className="h-4 w-4 animate-spin text-[var(--accent)]" />
            ) : inputQuery ? (
              <button
                type="button"
                onClick={() => {
                  setInputQuery("");
                  setFilter({ q: undefined });
                }}
                aria-label="Clear search"
                className="rounded-lg p-1 text-[var(--text-muted)] transition-[background-color,color] duration-150 hover:bg-[var(--bg-surface)] hover:text-[var(--text-primary)]"
              >
                <X className="h-4 w-4" />
              </button>
            ) : null}
          </div>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[var(--border-subtle)] pb-4">
          {/* Connected segmented tab bar for media type */}
          <div
            role="tablist"
            aria-label="Filter by media type"
            className="inline-flex rounded-xl bg-[var(--bg-surface)] p-1"
          >
            {MEDIA_TABS.map((tab) => {
              const active = searchParams.type === tab.value;

              return (
                <button
                  key={tab.label}
                  type="button"
                  role="tab"
                  aria-selected={active}
                  onClick={() => setFilter({ type: tab.value })}
                  className={`rounded-lg px-3 py-1.5 text-sm-scale font-medium transition-[background-color,color,box-shadow] duration-150 ${
                    active
                      ? "bg-[var(--bg-elevated)] font-semibold text-[var(--text-primary)] shadow-xs"
                      : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                  }`}
                >
                  {tab.label}
                </button>
              );
            })}
          </div>

          <div className="flex flex-wrap items-center gap-4">
            <label className="flex cursor-pointer items-center gap-2 text-sm-scale font-medium text-[var(--text-primary)]">
              <input
                type="checkbox"
                checked={Boolean(searchParams.fav)}
                onChange={(e) =>
                  setFilter({ fav: e.target.checked ? true : undefined })
                }
                className="h-4 w-4 rounded accent-[var(--accent)]"
              />
              <span>Favorites only</span>
            </label>

            {!inputQuery.trim() && (
              <div className="flex items-center gap-2">
                <label
                  htmlFor="sort-select"
                  className="text-sm-scale text-[var(--text-muted)]"
                >
                  Sort
                </label>
                <select
                  id="sort-select"
                  value={searchParams.sort ?? "recent"}
                  onChange={(e) =>
                    setFilter({
                      sort: e.target.value === "used" ? "used" : undefined,
                    })
                  }
                  className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-2.5 py-1.5 text-sm-scale font-medium text-[var(--text-primary)] outline-none transition-[border-color] duration-150 focus:border-[var(--text-primary)]"
                >
                  <option value="recent">Newest first</option>
                  <option value="used">Most used</option>
                </select>
              </div>
            )}

            <span className="hidden text-sm-scale text-[var(--text-muted)] md:inline">
              {countText}
            </span>
          </div>
        </div>
      </section>

      {/* Active upload / X-import status line */}
      {(progress || importingPaste) && (
        <div
          role="status"
          className="flex items-center gap-2.5 border-l-2 border-[var(--accent)] bg-[var(--accent-soft)] px-4 py-2.5 text-sm-scale font-medium text-[var(--text-primary)]"
        >
          <Loader2 className="h-4 w-4 animate-spin text-[var(--accent)]" />
          <span>
            {importingPaste
              ? "Importing media from pasted X link..."
              : progress
                ? `Uploading ${progress.completed} of ${progress.total} files...`
                : ""}
          </span>
        </div>
      )}

      {/* Contact-Sheet Grid / Empty States */}
      {allItems === undefined && !inputQuery.trim() ? (
        <div className="grid grid-cols-2 gap-x-4 gap-y-6 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5">
          {Array.from({ length: 10 }).map((_, idx) => (
            <div key={idx} className="space-y-2">
              <div className="aspect-square animate-pulse rounded-xl bg-[var(--bg-surface)]" />
              <div className="h-3.5 w-3/4 animate-pulse rounded bg-[var(--bg-surface)]" />
            </div>
          ))}
        </div>
      ) : displayedItems.length === 0 ? (
        <div className="flex flex-col items-start rounded-2xl border border-dashed border-[var(--border-strong)] bg-[var(--bg-elevated)] px-7 py-14 sm:px-10">
          <h1 className="font-display text-[clamp(1.75rem,3vw,2.25rem)] font-bold leading-[1.1] tracking-[-0.03em] text-[var(--text-primary)]">
            {inputQuery.trim()
              ? "No reactions match that search."
              : "Drop your first reactions onto the sheet."}
          </h1>
          <p className="mt-2.5 max-w-[56ch] text-body-scale text-[var(--text-muted)]">
            {inputQuery.trim()
              ? "Try a different emotion, phrase, or switch the media filter above."
              : "Drag and drop images, GIFs, or short videos anywhere in this window, press Ctrl+V with a copied image or X link, or open the uploader."}
          </p>
          {!inputQuery.trim() && (
            <button
              type="button"
              onClick={() => setAddModalOpen(true)}
              className="mt-6 flex items-center gap-2 rounded-xl bg-[var(--accent)] px-4 py-2.5 text-body-scale font-semibold text-white transition-[background-color] duration-150 hover:bg-[var(--accent-hover)]"
            >
              <Plus className="h-4 w-4" />
              Add your first reaction
            </button>
          )}
        </div>
      ) : (
        <div className="space-y-8">
          <div className="grid grid-cols-2 gap-x-3.5 gap-y-6 sm:grid-cols-3 sm:gap-x-4 md:grid-cols-4 lg:grid-cols-5">
            {visibleItems.map((item) => (
              <ReactionCard
                key={item._id}
                item={item}
                onInspect={(clicked) => setSelectedId(clicked._id)}
              />
            ))}
          </div>

          {hasMoreItems && (
            <div ref={loadMoreRef} className="flex justify-center pt-2">
              <button
                type="button"
                onClick={() => setVisibleCount((prev) => prev + PAGE_SIZE)}
                className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-5 py-2.5 text-sm-scale font-medium text-[var(--text-primary)] transition-[border-color,background-color] duration-150 hover:border-[var(--text-primary)] hover:bg-[var(--bg-surface)]"
              >
                Show more ({displayedItems.length - visibleItems.length}{" "}
                remaining)
              </button>
            </div>
          )}
        </div>
      )}

      {/* Global Drag & Drop Overlay */}
      {dragging && (
        <div className="pointer-events-none fixed inset-0 z-50 flex items-center justify-center bg-[var(--bg-canvas)]/90 backdrop-blur-sm">
          <div className="flex flex-col items-center gap-3 rounded-2xl border-2 border-dashed border-[var(--accent)] bg-[var(--bg-elevated)] px-12 py-10 text-center shadow-xl">
            <Upload className="h-9 w-9 text-[var(--accent)]" />
            <p className="font-display text-heading-scale font-bold text-[var(--text-primary)]">
              Drop files to upload
            </p>
            <p className="text-body-scale text-[var(--text-muted)]">
              Images, animated GIFs, and short videos are supported
            </p>
          </div>
        </div>
      )}

      <ReactionDetailModal
        item={selectedItem}
        onClose={() => setSelectedId(null)}
      />
    </div>
  );
}
