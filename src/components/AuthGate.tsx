import { useAuthActions } from "@convex-dev/auth/react";
import { Authenticated, AuthLoading, Unauthenticated } from "convex/react";
import { Loader2, Lock } from "lucide-react";
import { useState, type FormEvent, type ReactNode } from "react";

function formatAuthError(raw: string, flow: "signIn" | "signUp"): string {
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

function GoogleMark() {
  return (
    <svg width="18" height="18" viewBox="0 0 24 24" aria-hidden="true">
      <path
        fill="#4285F4"
        d="M22.56 12.25c0-.78-.07-1.53-.2-2.25H12v4.26h5.92c-.26 1.37-1.04 2.53-2.21 3.31v2.77h3.57c2.08-1.92 3.28-4.74 3.28-8.09z"
      />
      <path
        fill="#34A853"
        d="M12 23c2.97 0 5.46-.98 7.28-2.66l-3.57-2.77c-.98.66-2.23 1.06-3.71 1.06-2.86 0-5.29-1.93-6.16-4.53H2.18v2.84C3.99 20.53 7.7 23 12 23z"
      />
      <path
        fill="#FBBC05"
        d="M5.84 14.09c-.22-.66-.35-1.36-.35-2.09s.13-1.43.35-2.09V7.07H2.18C1.43 8.55 1 10.22 1 12s.43 3.45 1.18 4.93l3.66-2.84z"
      />
      <path
        fill="#EA4335"
        d="M12 5.38c1.62 0 3.06.56 4.21 1.64l3.15-3.15C17.45 2.09 14.97 1 12 1 7.7 1 3.99 3.47 2.18 7.07l3.66 2.84c.87-2.6 3.3-4.53 6.16-4.53z"
      />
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
  const [googleLoading, setGoogleLoading] = useState(false);

  const handleGoogleSignIn = async () => {
    setError(null);
    setGoogleLoading(true);

    try {
      await signIn("google");
    } catch (err) {
      setError(
        err instanceof Error
          ? err.message
          : "Google sign-in failed. Make sure AUTH_GOOGLE_ID and AUTH_GOOGLE_SECRET are set.",
      );
      setGoogleLoading(false);
    }
  };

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
      const rawMessage = err instanceof Error ? err.message : String(err ?? "");
      setError(formatAuthError(rawMessage, flow));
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

        <div className="mt-8">
          <button
            type="button"
            disabled={googleLoading || submitting}
            onClick={() => void handleGoogleSignIn()}
            className="flex w-full items-center justify-center gap-2.5 rounded-xl border border-[var(--border-strong)] bg-[var(--bg-elevated)] px-4 py-3 text-body-scale font-semibold text-[var(--text-primary)] transition-[border-color,background-color,transform] duration-150 ease-[cubic-bezier(0.22,1,0.36,1)] hover:border-[var(--text-primary)] hover:bg-[var(--bg-surface)] active:scale-[0.99] disabled:opacity-60"
          >
            {googleLoading ? (
              <Loader2 className="h-4 w-4 animate-spin" />
            ) : (
              <GoogleMark />
            )}
            Continue with Google
          </button>

          <div className="my-5 flex items-center gap-3 text-sm-scale text-[var(--text-muted)]">
            <span className="h-px flex-1 bg-[var(--border-subtle)]" />
            <span>or use email</span>
            <span className="h-px flex-1 bg-[var(--border-subtle)]" />
          </div>
        </div>

        <form onSubmit={handleSubmit} className="space-y-4">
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
              className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-3.5 py-2.5 text-body-scale text-[var(--text-primary)] placeholder-[var(--text-placeholder)] outline-none transition-[border-color,box-shadow] duration-150 focus:border-[var(--text-primary)] focus:ring-2 focus:ring-[var(--focus-ring)]"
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
              className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-3.5 py-2.5 text-body-scale text-[var(--text-primary)] placeholder-[var(--text-placeholder)] outline-none transition-[border-color,box-shadow] duration-150 focus:border-[var(--text-primary)] focus:ring-2 focus:ring-[var(--focus-ring)]"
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

      <div className="h-4" aria-hidden="true" />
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
