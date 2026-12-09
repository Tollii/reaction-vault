import { ConvexAuthProvider } from "@convex-dev/auth/react";
import { createRouter, RouterProvider } from "@tanstack/react-router";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { AuthGate } from "./components/AuthGate";
import { ToastProvider } from "./components/Toast";
import { VaultUiProvider } from "./context/VaultUiContext";
import { convex } from "./lib/convex";
import { routeTree } from "./routeTree.gen";
import { startClientTelemetry } from "./telemetry/sdk";
import "./index.css";

startClientTelemetry();

const router = createRouter({
  routeTree,
  defaultPreload: "intent",
});

declare module "@tanstack/react-router" {
  interface Register {
    router: typeof router;
  }
}

function MissingConfigScreen() {
  return (
    <div className="flex min-h-dvh items-center justify-center bg-[var(--bg-canvas)] p-6 text-[var(--text-primary)]">
      <div className="w-full max-w-md space-y-4">
        <h1 className="font-display text-[2rem] font-bold leading-tight tracking-[-0.03em]">
          Connect Convex to get started
        </h1>
        <p className="text-body-scale text-[var(--text-muted)]">
          VITE_CONVEX_URL is not configured yet. Run these two commands in the
          project folder to link your backend and generate auth keys:
        </p>
        <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)] p-4 text-sm-scale font-medium text-[var(--text-primary)]">
          <div>npx convex dev</div>
          <div>npx @convex-dev/auth</div>
        </div>
      </div>
    </div>
  );
}

const rootElement = document.getElementById("root");

if (!rootElement) {
  throw new Error("Root element #root not found in document");
}

createRoot(rootElement).render(
  <StrictMode>
    {convex ? (
      <ConvexAuthProvider client={convex}>
        <VaultUiProvider>
          <ToastProvider>
            <AuthGate>
              <RouterProvider router={router} />
            </AuthGate>
          </ToastProvider>
        </VaultUiProvider>
      </ConvexAuthProvider>
    ) : (
      <MissingConfigScreen />
    )}
  </StrictMode>,
);
