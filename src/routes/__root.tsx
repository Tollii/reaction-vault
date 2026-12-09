import {
  createRootRoute,
  Link,
  Outlet,
  useRouterState,
} from "@tanstack/react-router";
import { useQuery } from "convex/react";
import { Monitor, Moon, Plus, Sun } from "lucide-react";
import { useEffect } from "react";
import { api } from "../../convex/_generated/api";
import { AddReactionModal } from "../components/AddReactionModal";
import { useVaultUi, type ThemePreference } from "../context/VaultUiContext";
import { setClientUserId } from "../telemetry/tracing";

export const Route = createRootRoute({
  component: RootLayout,
});

function BrandMark() {
  return (
    <svg
      width="28"
      height="28"
      viewBox="0 0 32 32"
      fill="none"
      aria-hidden="true"
      className="shrink-0"
    >
      <rect width="32" height="32" rx="7" fill="#14161A" />
      <rect x="5" y="5" width="9.5" height="9.5" rx="1.5" fill="#F5F6F3" />
      <rect x="17.5" y="5" width="9.5" height="9.5" rx="1.5" fill="#32363F" />
      <rect x="5" y="17.5" width="9.5" height="9.5" rx="1.5" fill="#32363F" />
      <rect x="17.5" y="17.5" width="9.5" height="9.5" rx="1.5" fill="#C8361B" />
      <circle cx="22.25" cy="22.25" r="2.1" fill="#F5F6F3" />
    </svg>
  );
}

const THEME_OPTIONS: ReadonlyArray<{
  value: ThemePreference;
  label: string;
  Icon: typeof Sun;
}> = [
  { value: "light", label: "Light mode", Icon: Sun },
  { value: "auto", label: "Auto theme (match system)", Icon: Monitor },
  { value: "dark", label: "Dark mode", Icon: Moon },
];

function RootLayout() {
  const {
    workMode,
    toggleWorkMode,
    theme,
    setTheme,
    addModalOpen,
    setAddModalOpen,
  } = useVaultUi();

  const pathname = useRouterState({ select: (s) => s.location.pathname });
  const currentUser = useQuery(api.settings.getCurrentUser);

  useEffect(() => {
    setClientUserId(currentUser?._id);
  }, [currentUser?._id]);

  return (
    <div className="min-h-dvh bg-[var(--bg-canvas)] text-[var(--text-primary)]">
      <header className="sticky top-0 z-30 border-b border-[var(--border-subtle)] bg-[var(--bg-canvas)]/92 backdrop-blur-md safe-top">
        <div className="mx-auto flex h-14 max-w-6xl items-center justify-between gap-2 px-4 sm:px-6">
          <Link
            to="/"
            className="flex items-center gap-2.5 whitespace-nowrap text-[var(--text-primary)] transition-[opacity] duration-150 hover:opacity-85"
          >
            <BrandMark />
            <span className="font-display text-[1.1875rem] font-bold tracking-[-0.03em] sm:text-[1.25rem]">
              Reaction Vault
            </span>
          </Link>

          <nav
            aria-label="Primary"
            className="flex items-center gap-2.5 sm:gap-4"
          >
            {/* Connected Light / Auto / Dark theme toggle */}
            <div
              role="radiogroup"
              aria-label="Color theme"
              className="inline-flex items-center rounded-lg bg-[var(--bg-surface)] p-0.5"
            >
              {THEME_OPTIONS.map(({ value, label, Icon }) => {
                const active = theme === value;

                return (
                  <button
                    key={value}
                    type="button"
                    role="radio"
                    aria-checked={active}
                    aria-label={label}
                    title={label}
                    onClick={() => setTheme(value)}
                    className={`rounded-md p-1.5 transition-[background-color,color,box-shadow] duration-150 ${
                      active
                        ? "bg-[var(--bg-elevated)] text-[var(--text-primary)] shadow-xs"
                        : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                    }`}
                  >
                    <Icon className="h-3.5 w-3.5" />
                  </button>
                );
              })}
            </div>

            {/* Work mode (SFW) switch */}
            <div className="flex items-center gap-2">
              <span
                id="work-mode-label"
                className="hidden text-sm-scale font-medium text-[var(--text-muted)] md:inline"
              >
                Work mode
              </span>
              <button
                type="button"
                role="switch"
                aria-checked={workMode}
                aria-labelledby="work-mode-label"
                aria-label="Work mode filter (SFW only)"
                title={
                  workMode
                    ? "Work mode on: showing work-safe reactions only"
                    : "Work mode off: showing all reactions"
                }
                onClick={toggleWorkMode}
                className={`relative inline-flex h-6 w-10 shrink-0 cursor-pointer rounded-full transition-[background-color] duration-200 ease-[cubic-bezier(0.22,1,0.36,1)] ${
                  workMode
                    ? "bg-[var(--status-safe)]"
                    : "bg-[var(--switch-off)]"
                }`}
              >
                <span
                  className={`pointer-events-none inline-block h-5 w-5 translate-y-0.5 rounded-full bg-white shadow transition-[transform] duration-200 ease-[cubic-bezier(0.22,1,0.36,1)] ${
                    workMode ? "translate-x-4" : "translate-x-0.5"
                  }`}
                />
              </button>
            </div>

            <Link
              to="/settings"
              className={`whitespace-nowrap text-sm-scale font-medium transition-[color] duration-150 ${
                pathname === "/settings"
                  ? "text-[var(--text-primary)] underline decoration-[var(--accent)] decoration-2 underline-offset-4"
                  : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
              }`}
            >
              Settings
            </Link>

            <button
              type="button"
              onClick={() => setAddModalOpen(true)}
              className="flex items-center gap-1.5 whitespace-nowrap rounded-xl bg-[var(--accent)] px-3 py-2 text-sm-scale font-semibold text-white transition-[background-color,transform] duration-150 ease-[cubic-bezier(0.22,1,0.36,1)] hover:bg-[var(--accent-hover)] active:scale-[0.98] sm:px-3.5"
            >
              <Plus className="h-4 w-4" />
              <span className="hidden sm:inline">Add</span>
            </button>
          </nav>
        </div>
      </header>

      <main className="mx-auto max-w-6xl px-4 pb-20 pt-6 sm:px-6 safe-bottom">
        <Outlet />
      </main>

      <AddReactionModal
        open={addModalOpen}
        onClose={() => setAddModalOpen(false)}
      />
    </div>
  );
}
