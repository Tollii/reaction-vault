import { ConvexAuthProvider } from "@convex-dev/auth/react";
import { createRouter, RouterProvider } from "@tanstack/react-router";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { AuthGate } from "./components/AuthGate";
import { ToastProvider } from "./components/Toast";
import { VaultUiProvider } from "./context/VaultUiContext";
import { convex } from "./lib/convex";
import { routeTree } from "./routeTree.gen";
import "./index.css";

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
    <div className="flex min-h-dvh items-center justify-center bg-zinc-950 p-6 text-zinc-100">
      <div className="max-w-md rounded-2xl border border-zinc-800 bg-zinc-900 p-6 shadow-2xl">
        <h1 className="text-lg font-semibold">Connect Convex to get started</h1>
        <p className="mt-2 text-sm text-zinc-400">
          <code className="rounded bg-zinc-800 px-1.5 py-0.5 text-xs text-violet-300">
            VITE_CONVEX_URL
          </code>{" "}
          is not set yet. Run the following in your project folder to link your
          Convex backend:
        </p>
        <pre className="mt-4 overflow-x-auto rounded-xl border border-zinc-800 bg-zinc-950 p-3.5 text-xs text-emerald-300">
{`npx convex dev
npx @convex-dev/auth`}
        </pre>
      </div>
    </div>
  );
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    {convex ? (
      <ConvexAuthProvider client={convex}>
        <ToastProvider>
          <AuthGate>
            <VaultUiProvider>
              <RouterProvider router={router} />
            </VaultUiProvider>
          </AuthGate>
        </ToastProvider>
      </ConvexAuthProvider>
    ) : (
      <MissingConfigScreen />
    )}
  </StrictMode>,
);
