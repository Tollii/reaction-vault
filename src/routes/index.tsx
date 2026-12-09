import { createFileRoute } from "@tanstack/react-router";
import { useAction, useQuery } from "convex/react";
import {
  Clock,
  Flame,
  Loader2,
  Plus,
  Search,
  Sparkles,
  Star,
  Upload,
  X,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { api } from "../../convex/_generated/api";
import { ReactionCard } from "../components/ReactionCard";
import { ReactionDetailModal } from "../components/ReactionDetailModal";
import { useToast } from "../components/Toast";
import { useVaultUi } from "../context/VaultUiContext";
import { useReactionUploader } from "../hooks/useReactionUploader";
import { isXUrl, type MediaType, type ReactionItem } from "../lib/media";

type VaultSearchParams = {
  q?: string;
  type?: MediaType;
  fav?: boolean;
  sort?: "recent" | "used";
};

export const Route = createFileRoute("/")({
  validateSearch: (search: Record<string, unknown>): VaultSearchParams => {
    const type =
      search.type === "image" ||
      search.type === "gif" ||
      search.type === "video"
        ? search.type
        : undefined;
    const sort = search.sort === "used" ? "used" : undefined;
    const fav =
      search.fav === true || search.fav === "true" || search.fav === "1"
        ? true
        : undefined;
    const q =
      typeof search.q === "string" && search.q.trim() ? search.q : undefined;
    return { q, type, fav, sort };
  },
  component: VaultPage,
});

function VaultPage() {
  const searchParams = Route.useSearch();
  const navigate = Route.useNavigate();
  const { workMode, setAddModalOpen } = useVaultUi();
  const { toast } = useToast();

  const [inputQuery, setInputQuery] = useState(searchParams.q ?? "");
  const [searchResults, setSearchResults] = useState<ReactionItem[] | null>(
    null,
  );
  const [searchMode, setSearchMode] = useState<string | null>(null);
  const [searching, setSearching] = useState(false);
  const [dragging, setDragging] = useState(false);
  const [importingPaste, setImportingPaste] = useState(false);
  const [selectedId, setSelectedId] = useState<string | null>(null);

  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const semanticSearch = useAction(api.ai.semanticSearch);
  const importFromXUrl = useAction(api.importer.importFromXUrl);
  const { uploadFiles, progress } = useReactionUploader();

  const listItems = useQuery(api.reactions.list, {
    mediaType: searchParams.type,
    sfwOnly: workMode || undefined,
    favoritesOnly: searchParams.fav || undefined,
    sortBy: searchParams.sort ?? "recent",
    limit: 160,
  });

  // Sync URL ?q= with local input
  useEffect(() => {
    setInputQuery(searchParams.q ?? "");
  }, [searchParams.q]);

  // Debounced semantic + keyword hybrid search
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
          const res = await semanticSearch({
            query: trimmed,
            mediaType: searchParams.type,
            sfwOnly: workMode || undefined,
            favoritesOnly: searchParams.fav || undefined,
            limit: 48,
          });
          if (!cancelled) {
            setSearchResults(res.results as ReactionItem[]);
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
    }, 240);

    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [
    inputQuery,
    searchParams.type,
    searchParams.fav,
    workMode,
    semanticSearch,
  ]);

  // Keyboard shortcuts: "/" focuses search, "Escape" clears search
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      const inInput =
        target &&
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

  // Global Ctrl+V paste handler (pasted image OR pasted X link!)
  useEffect(() => {
    const onPaste = async (e: ClipboardEvent) => {
      const target = e.target as HTMLElement | null;
      const inInput =
        target &&
        (target.tagName === "INPUT" ||
          target.tagName === "TEXTAREA" ||
          target.isContentEditable);

      const clipboard = e.clipboardData;
      if (!clipboard) return;

      // 1. Pasted image/GIF/video files
      const pastedFiles = Array.from(clipboard.files);
      if (pastedFiles.length > 0 && !inInput) {
        e.preventDefault();
        const { uploaded } = await uploadFiles(pastedFiles);
        if (uploaded > 0) {
          toast(
            `Saved ${uploaded} pasted reaction${uploaded === 1 ? "" : "s"}!`,
            "success",
          );
        }
        return;
      }

      // 2. Pasted X/Twitter URL anywhere outside inputs
      const pastedText = clipboard.getData("text/plain")?.trim();
      if (pastedText && isXUrl(pastedText) && !inInput) {
        e.preventDefault();
        setImportingPaste(true);
        try {
          const res = await importFromXUrl({ url: pastedText });
          toast(
            `Imported ${res.importedCount} reaction${res.importedCount === 1 ? "" : "s"}${res.author ? ` from @${res.author}` : ""}`,
            "success",
          );
        } catch (err) {
          toast(
            err instanceof Error ? err.message : "Could not import X link",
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

      const { uploaded, skipped } = await uploadFiles(files);
      if (uploaded > 0) {
        toast(
          `Uploaded ${uploaded} reaction${uploaded === 1 ? "" : "s"}${skipped > 0 ? ` (${skipped} skipped)` : ""}`,
          "success",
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

  const displayedItems = useMemo<ReactionItem[]>(() => {
    if (inputQuery.trim()) {
      return searchResults ?? [];
    }
    return (listItems as ReactionItem[] | undefined) ?? [];
  }, [inputQuery, searchResults, listItems]);

  const selectedItem = useMemo(() => {
    if (!selectedId) return null;
    const fromList = (listItems as ReactionItem[] | undefined)?.find(
      (r) => r._id === selectedId,
    );
    if (fromList) return fromList;
    return searchResults?.find((r) => r._id === selectedId) ?? null;
  }, [selectedId, listItems, searchResults]);

  const setFilter = (patch: Partial<VaultSearchParams>) => {
    void navigate({
      replace: true,
      search: (prev) => ({
        ...prev,
        ...patch,
      }),
    });
  };

  return (
    <div className="space-y-4">
      {/* Search + Filter Bar */}
      <div className="space-y-3">
        <div className="relative">
          <Search className="pointer-events-none absolute left-3.5 top-1/2 h-4 w-4 -translate-y-1/2 text-zinc-500" />
          <input
            ref={searchInputRef}
            type="search"
            value={inputQuery}
            onChange={(e) => {
              const val = e.target.value;
              setInputQuery(val);
              setFilter({ q: val.trim() ? val : undefined });
            }}
            placeholder='Search by vibe, emotion, or text (e.g. "awkward side eye", "this is fine")…'
            className="w-full rounded-2xl border border-zinc-800 bg-zinc-900/90 py-3 pl-10 pr-24 text-sm text-zinc-100 placeholder-zinc-500 shadow-inner outline-none transition focus:border-violet-500 focus:ring-2 focus:ring-violet-500/20"
          />
          <div className="absolute right-3 top-1/2 flex -translate-y-1/2 items-center gap-1.5">
            {searching ? (
              <Loader2 className="h-4 w-4 animate-spin text-violet-400" />
            ) : inputQuery ? (
              <>
                {searchMode === "hybrid" && (
                  <span className="hidden items-center gap-1 rounded-md bg-violet-500/15 px-1.5 py-0.5 text-[10px] font-medium text-violet-300 sm:flex">
                    <Sparkles className="h-2.5 w-2.5" />
                    Semantic
                  </span>
                )}
                <button
                  type="button"
                  onClick={() => {
                    setInputQuery("");
                    setFilter({ q: undefined });
                  }}
                  aria-label="Clear search"
                  className="rounded-lg p-1 text-zinc-400 hover:bg-zinc-800 hover:text-zinc-200"
                >
                  <X className="h-4 w-4" />
                </button>
              </>
            ) : (
              <kbd className="hidden rounded-md border border-zinc-800 bg-zinc-950 px-1.5 py-0.5 text-[11px] text-zinc-500 sm:inline">
                /
              </kbd>
            )}
          </div>
        </div>

        {/* Filter pills & sort */}
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-1.5">
            {(
              [
                { label: "All", value: undefined },
                { label: "Images", value: "image" },
                { label: "GIFs", value: "gif" },
                { label: "Videos", value: "video" },
              ] as const
            ).map((pill) => {
              const active = searchParams.type === pill.value;
              return (
                <button
                  key={pill.label}
                  type="button"
                  onClick={() => setFilter({ type: pill.value })}
                  className={`rounded-xl px-3 py-1.5 text-xs font-medium transition ${
                    active
                      ? "bg-zinc-100 text-zinc-950 shadow"
                      : "bg-zinc-900 text-zinc-400 ring-1 ring-zinc-800 hover:text-zinc-200"
                  }`}
                >
                  {pill.label}
                </button>
              );
            })}

            <button
              type="button"
              onClick={() =>
                setFilter({ fav: searchParams.fav ? undefined : true })
              }
              className={`flex items-center gap-1 rounded-xl px-3 py-1.5 text-xs font-medium transition ${
                searchParams.fav
                  ? "bg-amber-400/20 text-amber-300 ring-1 ring-amber-400/40"
                  : "bg-zinc-900 text-zinc-400 ring-1 ring-zinc-800 hover:text-zinc-200"
              }`}
            >
              <Star
                className={`h-3.5 w-3.5 ${searchParams.fav ? "fill-current" : ""}`}
              />
              Favorites
            </button>
          </div>

          {!inputQuery.trim() && (
            <div className="flex items-center rounded-xl bg-zinc-900 p-0.5 ring-1 ring-zinc-800">
              <button
                type="button"
                onClick={() => setFilter({ sort: undefined })}
                className={`flex items-center gap-1 rounded-lg px-2.5 py-1 text-xs font-medium transition ${
                  searchParams.sort !== "used"
                    ? "bg-zinc-800 text-zinc-100"
                    : "text-zinc-400 hover:text-zinc-200"
                }`}
              >
                <Clock className="h-3 w-3" />
                Newest
              </button>
              <button
                type="button"
                onClick={() => setFilter({ sort: "used" })}
                className={`flex items-center gap-1 rounded-lg px-2.5 py-1 text-xs font-medium transition ${
                  searchParams.sort === "used"
                    ? "bg-zinc-800 text-zinc-100"
                    : "text-zinc-400 hover:text-zinc-200"
                }`}
              >
                <Flame className="h-3 w-3" />
                Most Used
              </button>
            </div>
          )}
        </div>
      </div>

      {/* Live upload / X-import banner */}
      {(progress || importingPaste) && (
        <div className="flex items-center gap-3 rounded-2xl border border-violet-500/30 bg-violet-500/10 px-4 py-3 text-sm text-violet-200">
          <Loader2 className="h-4 w-4 animate-spin text-violet-400" />
          <span>
            {importingPaste
              ? "Importing media from pasted X link…"
              : `Uploading ${progress!.completed} of ${progress!.total} files…`}
          </span>
        </div>
      )}

      {/* Grid / Empty States */}
      {listItems === undefined && !inputQuery.trim() ? (
        <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5">
          {Array.from({ length: 10 }).map((_, idx) => (
            <div
              key={idx}
              className="aspect-square animate-pulse rounded-2xl bg-zinc-900"
            />
          ))}
        </div>
      ) : displayedItems.length === 0 ? (
        <div className="flex flex-col items-center justify-center rounded-3xl border border-dashed border-zinc-800 bg-zinc-900/40 px-6 py-20 text-center">
          <div className="mb-3 flex h-12 w-12 items-center justify-center rounded-2xl bg-zinc-900 ring-1 ring-zinc-800">
            {inputQuery.trim() ? (
              <Search className="h-5 w-5 text-zinc-500" />
            ) : (
              <Upload className="h-5 w-5 text-violet-400" />
            )}
          </div>
          <h2 className="text-base font-semibold text-zinc-200">
            {inputQuery.trim()
              ? "No matching reactions"
              : "Your vault is empty"}
          </h2>
          <p className="mt-1.5 max-w-sm text-sm text-zinc-500">
            {inputQuery.trim()
              ? "Try a different vibe, emotion, or clear a filter pill."
              : "Drag & drop images/GIFs/videos right here, press Ctrl+V with a copied image or X link, or tap Add."}
          </p>
          {!inputQuery.trim() && (
            <button
              type="button"
              onClick={() => setAddModalOpen(true)}
              className="mt-5 flex items-center gap-1.5 rounded-xl bg-violet-600 px-4 py-2.5 text-sm font-medium text-white transition hover:bg-violet-500"
            >
              <Plus className="h-4 w-4" />
              Add your first reaction
            </button>
          )}
        </div>
      ) : (
        <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-3 sm:gap-3 md:grid-cols-4 lg:grid-cols-5">
          {displayedItems.map((item) => (
            <ReactionCard
              key={item._id}
              item={item}
              onInspect={(clicked) => setSelectedId(clicked._id)}
            />
          ))}
        </div>
      )}

      {/* Global Drag & Drop Overlay */}
      {dragging && (
        <div className="pointer-events-none fixed inset-0 z-50 flex items-center justify-center bg-zinc-950/85 backdrop-blur-sm">
          <div className="flex flex-col items-center gap-3 rounded-3xl border-2 border-dashed border-violet-400 bg-violet-500/10 px-12 py-10 text-center">
            <Upload className="h-10 w-10 text-violet-300" />
            <p className="text-lg font-semibold text-zinc-100">
              Drop reactions to upload
            </p>
            <p className="text-sm text-zinc-400">
              Images, animated GIFs, and short videos supported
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
