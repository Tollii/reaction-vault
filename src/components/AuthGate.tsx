import { useAuthActions } from "@convex-dev/auth/react";
import { Authenticated, AuthLoading, Unauthenticated } from "convex/react";
import { Loader2, Lock } from "lucide-react";
import { useState, type FormEvent, type ReactNode } from "react";

function formatAuthError(err: unknown, flow: "signIn" | "signUp"): string {
  const raw = err instanceof Error ? err.message : String(err ?? "");
  if (raw.includes("InvalidAccountId")) {
    return 'No account exists for that email yet. Switch to "Create account" below first.';
  }
  if (raw.includes("InvalidSecret")) {
    return "Incorrect password. Please try again.";
  }
  if (
    raw.includes("AccountAlreadyExists") ||
    raw.toLowerCase().includes("already exists")
  ) {
    return 'An account with that email already exists. Switch to "Sign in" below.';
  }
  if (raw.includes("restricted to its owner")) {
    return "This Reaction Vault is restricted to its owner.";
  }
  if (raw.includes("JWT_PRIVATE_KEY") || raw.includes("JWKS")) {
    return "Convex Auth keys are not configured yet. Run npx @convex-dev/auth in your terminal.";
  }
  return flow === "signIn"
    ? "Could not sign in. Check your email and password."
    : "Could not create account. Check your email and password (minimum 8 characters).";
}

function BrandMark() {
  return (
    <svg
      width="32"
      height="32"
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

function SignInScreen() {
  const { signIn } = useAuthActions();
  const [flow, setFlow] = useState<"signIn" | "signUp">("signIn");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    setError(null);
    setSubmitting(true);
    try {
      await signIn("password", {
        email: email.trim().toLowerCase(),
        password,
        flow,
      });
    } catch (err) {
      setError(formatAuthError(err, flow));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="flex min-h-dvh flex-col justify-between bg-[var(--bg-canvas)] px-5 py-10 text-[var(--text-primary)]">
      <div className="mx-auto flex w-full max-w-md items-center gap-3">
        <BrandMark />
        <span className="font-display text-[1.25rem] font-bold tracking-[-0.03em]">
          Reaction Vault
        </span>
      </div>

      <main className="mx-auto my-auto w-full max-w-md py-12">
        <h1 className="font-display text-[clamp(2rem,4vw,2.625rem)] font-bold leading-[1.06] tracking-[-0.035em] text-[var(--text-primary)]">
          {flow === "signIn"
            ? "Open your reaction contact sheet."
            : "Start your personal reaction library."}
        </h1>
        <p className="mt-3 max-w-[44ch] text-body-scale text-[var(--text-muted)]">
          Find images, GIFs, and short clips by vibe in seconds, ready to paste
          into Teams or share on mobile.
        </p>

        <form onSubmit={handleSubmit} className="mt-8 space-y-4">
          <div>
            <label
              htmlFor="email"
              className="mb-1.5 block text-sm-scale font-medium text-[var(--text-primary)]"
            >
              Email address
            </label>
            <input
              id="email"
              type="email"
              required
              autoComplete="email"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              placeholder="you@example.com"
              className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-3.5 py-2.5 text-body-scale text-[var(--text-primary)] placeholder-[#8b9099] outline-none transition-[border-color,box-shadow] duration-150 focus:border-[var(--text-primary)] focus:ring-2 focus:ring-[#14161a]/10"
            />
          </div>

          <div>
            <label
              htmlFor="password"
              className="mb-1.5 block text-sm-scale font-medium text-[var(--text-primary)]"
            >
              Password
            </label>
            <input
              id="password"
              type="password"
              required
              minLength={8}
              autoComplete={
                flow === "signIn" ? "current-password" : "new-password"
              }
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              placeholder="At least 8 characters"
              className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-3.5 py-2.5 text-body-scale text-[var(--text-primary)] placeholder-[#8b9099] outline-none transition-[border-color,box-shadow] duration-150 focus:border-[var(--text-primary)] focus:ring-2 focus:ring-[#14161a]/10"
            />
          </div>

          {error && (
            <p
              role="alert"
              className="rounded-xl border border-[#f0c7c7] bg-[var(--status-danger-soft)] px-3.5 py-2.5 text-sm-scale text-[var(--status-danger)]"
            >
              {error}
            </p>
          )}

          <button
            type="submit"
            disabled={submitting}
            className="flex w-full items-center justify-center gap-2 rounded-xl bg-[var(--accent)] px-4 py-3 text-body-scale font-semibold text-white transition-[background-color,transform] duration-150 ease-[cubic-bezier(0.22,1,0.36,1)] hover:bg-[var(--accent-hover)] active:scale-[0.99] disabled:opacity-60"
          >
            {submitting ? (
              <Loader2 className="h-4 w-4 animate-spin" />
            ) : (
              <Lock className="h-4 w-4" />
            )}
            {flow === "signIn" ? "Sign in" : "Create account"}
          </button>
        </form>

        <div className="mt-6 border-t border-[var(--border-subtle)] pt-5 text-sm-scale text-[var(--text-muted)]">
          {flow === "signIn" ? (
            <>
              First time here?{" "}
              <button
                type="button"
                onClick={() => {
                  setFlow("signUp");
                  setError(null);
                }}
                className="font-semibold text-[var(--text-primary)] underline decoration-[var(--border-strong)] underline-offset-4 transition-[color] duration-150 hover:text-[var(--accent)]"
              >
                Create account
              </button>
            </>
          ) : (
            <>
              Already have an account?{" "}
              <button
                type="button"
                onClick={() => {
                  setFlow("signIn");
                  setError(null);
                }}
                className="font-semibold text-[var(--text-primary)] underline decoration-[var(--border-strong)] underline-offset-4 transition-[color] duration-150 hover:text-[var(--accent)]"
              >
                Sign in
              </button>
            </>
          )}
        </div>
      </main>

      <div className="mx-auto w-full max-w-md text-sm-scale text-[var(--text-muted)]">
        Private library backed by Convex and Vercel AI SDK.
      </div>
    </div>
  );
}

export function AuthGate({ children }: { children: ReactNode }) {
  return (
    <>
      <AuthLoading>
        <div className="flex min-h-dvh items-center justify-center bg-[var(--bg-canvas)]">
          <div className="flex items-center gap-2.5 text-body-scale text-[var(--text-muted)]">
            <Loader2 className="h-4 w-4 animate-spin text-[var(--accent)]" />
            <span>Opening vault...</span>
          </div>
        </div>
      </AuthLoading>
      <Unauthenticated>
        <SignInScreen />
      </Unauthenticated>
      <Authenticated>{children}</Authenticated>
    </>
  );
}
