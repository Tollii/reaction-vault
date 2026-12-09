import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useState,
  type ReactNode,
} from "react";

interface VaultUiContextValue {
  workMode: boolean;
  toggleWorkMode: () => void;
  addModalOpen: boolean;
  setAddModalOpen: (open: boolean) => void;
}

const VaultUiContext = createContext<VaultUiContextValue | null>(null);
const WORK_MODE_KEY = "reaction-vault:work-mode";

export function VaultUiProvider({ children }: { children: ReactNode }) {
  const [workMode, setWorkMode] = useState<boolean>(() => {
    try {
      return localStorage.getItem(WORK_MODE_KEY) === "1";
    } catch {
      return false;
    }
  });
  const [addModalOpen, setAddModalOpen] = useState(false);

  useEffect(() => {
    try {
      localStorage.setItem(WORK_MODE_KEY, workMode ? "1" : "0");
    } catch {
      // ignore storage errors
    }
  }, [workMode]);

  const toggleWorkMode = useCallback(() => {
    setWorkMode((prev) => !prev);
  }, []);

  return (
    <VaultUiContext.Provider
      value={{ workMode, toggleWorkMode, addModalOpen, setAddModalOpen }}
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
