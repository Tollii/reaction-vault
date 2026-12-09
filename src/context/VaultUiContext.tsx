import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useState,
  type ReactNode,
} from "react";

export type ThemePreference = "light" | "dark" | "auto";

interface VaultUiContextValue {
  workMode: boolean;
  toggleWorkMode: () => void;
  theme: ThemePreference;
  setTheme: (theme: ThemePreference) => void;
  addModalOpen: boolean;
  setAddModalOpen: (open: boolean) => void;
}

const VaultUiContext = createContext<VaultUiContextValue | null>(null);
const WORK_MODE_KEY = "reaction-vault:work-mode";
const THEME_KEY = "reaction-vault:theme";

function applyResolvedTheme(pref: ThemePreference) {
  if (globalThis.window === undefined) return;

  const prefersDark = globalThis.window.matchMedia(
    "(prefers-color-scheme: dark)",
  ).matches;

  const resolved =
    pref === "dark" || (pref === "auto" && prefersDark) ? "dark" : "light";

  document.documentElement.dataset.theme = resolved;

  const meta = document.querySelector('meta[name="theme-color"]');

  if (meta) {
    meta.setAttribute("content", resolved === "dark" ? "#111316" : "#F5F6F3");
  }
}

export function VaultUiProvider({ children }: { children: ReactNode }) {
  const [workMode, setWorkMode] = useState<boolean>(() => {
    try {
      return localStorage.getItem(WORK_MODE_KEY) === "1";
    } catch {
      return false;
    }
  });

  const [theme, setThemeState] = useState<ThemePreference>(() => {
    try {
      const saved = localStorage.getItem(THEME_KEY);

      if (saved === "light" || saved === "dark" || saved === "auto") {
        return saved;
      }
    } catch {
      // ignore storage errors
    }

    return "auto";
  });

  const [addModalOpen, setAddModalOpen] = useState(false);

  useEffect(() => {
    try {
      localStorage.setItem(WORK_MODE_KEY, workMode ? "1" : "0");
    } catch {
      // ignore storage errors
    }
  }, [workMode]);

  useEffect(() => {
    try {
      localStorage.setItem(THEME_KEY, theme);
    } catch {
      // ignore storage errors
    }

    applyResolvedTheme(theme);

    if (theme !== "auto") return;
    const media = window.matchMedia("(prefers-color-scheme: dark)");
    const onChange = () => applyResolvedTheme("auto");
    media.addEventListener("change", onChange);

    return () => media.removeEventListener("change", onChange);
  }, [theme]);

  const toggleWorkMode = useCallback(() => {
    setWorkMode((prev) => !prev);
  }, []);

  const setTheme = useCallback((next: ThemePreference) => {
    setThemeState(next);
  }, []);

  return (
    <VaultUiContext.Provider
      value={{
        workMode,
        toggleWorkMode,
        theme,
        setTheme,
        addModalOpen,
        setAddModalOpen,
      }}
    >
      {children}
    </VaultUiContext.Provider>
  );
}

export function useVaultUi() {
  const ctx = useContext(VaultUiContext);

  if (!ctx) throw new Error("useVaultUi must be used within VaultUiProvider");

  return ctx;
}
