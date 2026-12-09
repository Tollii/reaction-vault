import {
  createRootRoute,
  Link,
  Outlet,
  useRouterState,
} from "@tanstack/react-router";
import {
  Plus,
  Settings,
  ShieldCheck,
  ShieldOff,
  Sparkles,
} from "lucide-react";
import { AddReactionModal } from "../components/AddReactionModal";
import { useVaultUi } from "../context/VaultUiContext";

export const Route = createRootRoute({
  component: RootLayout,
});

function RootLayout() {
  const { workMode, toggleWorkMode, addModalOpen, setAddModalOpen } =
    useVaultUi();
  const pathname = useRouterState({ select: (s) => s.location.pathname });

  return (
    <div className="min-h-dvh bg-zinc-950 text-zinc-100">
      <header className="sticky top-0 z-30 border-b border-zinc-800/80 bg-zinc-950/85 backdrop-blur-xl safe-top">
        <div className="mx-auto flex h-14 max-w-6xl items-center justify-between gap-2 px-3 sm:px-5">
          <Link
            to="/"
            className="flex items-center gap-2 rounded-xl px-1.5 py-1 transition hover:bg-zinc-900"
          >
            <div className="flex h-8 w-8 items-center justify-center rounded-xl bg-gradient-to-br from-violet-500/25 to-pink-500/25 ring-1 ring-violet-500/40">
              <Sparkles className="h-4 w-4 text-violet-300" />
            </div>
            <span className="text-sm font-semibold tracking-tight text-zinc-100 sm:text-base">
              Reaction Vault
            </span>
          </Link>

          <div className="flex items-center gap-1.5 sm:gap-2">
            <button
              type="button"
              onClick={toggleWorkMode}
              title={
                workMode
                  ? "Work Mode ON — hiding NSFW reactions"
                  : "Work Mode OFF — showing all reactions"
              }
              className={`flex items-center gap-1.5 rounded-xl border px-2.5 py-1.5 text-xs font-medium transition ${
                workMode
                  ? "border-emerald-500/40 bg-emerald-500/15 text-emerald-300"
                  : "border-zinc-800 bg-zinc-900 text-zinc-400 hover:border-zinc-700 hover:text-zinc-200"
              }`}
            >
              {workMode ? (
                <ShieldCheck className="h-3.5 w-3.5" />
              ) : (
                <ShieldOff className="h-3.5 w-3.5" />
              )}
              <span className="hidden sm:inline">
                {workMode ? "Work Mode" : "All"}
              </span>
            </button>

            <button
              type="button"
              onClick={() => setAddModalOpen(true)}
              className="flex items-center gap-1.5 rounded-xl bg-violet-600 px-3 py-1.5 text-xs font-medium text-white shadow-lg shadow-violet-600/20 transition hover:bg-violet-500"
            >
              <Plus className="h-4 w-4" />
              <span>Add</span>
            </button>

            <Link
              to="/settings"
              aria-label="Settings and iPhone Shortcut"
              className={`rounded-xl border p-2 transition ${
                pathname === "/settings"
                  ? "border-violet-500/40 bg-violet-500/15 text-violet-300"
                  : "border-zinc-800 bg-zinc-900 text-zinc-400 hover:border-zinc-700 hover:text-zinc-200"
              }`}
            >
              <Settings className="h-4 w-4" />
            </Link>
          </div>
        </div>
      </header>

      <main className="mx-auto max-w-6xl px-3 pb-16 pt-4 sm:px-5 safe-bottom">
        <Outlet />
      </main>

      <AddReactionModal
        open={addModalOpen}
        onClose={() => setAddModalOpen(false)}
      />
    </div>
  );
}
