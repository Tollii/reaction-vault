import { useAuthActions } from "@convex-dev/auth/react";
import { createFileRoute, Link } from "@tanstack/react-router";
import { useMutation, useQuery } from "convex/react";
import {
  ArrowLeft,
  Check,
  Copy,
  KeyRound,
  Loader2,
  LogOut,
  RefreshCw,
} from "lucide-react";
import { useState } from "react";
import { api } from "../../convex/_generated/api";
import { useToast } from "../components/Toast";
import { clearMediaCache } from "../lib/mediaCache";

export const Route = createFileRoute("/settings")({
  component: SettingsPage,
});

function CopyField({ label, value }: { label: string; value: string }) {
  const [copied, setCopied] = useState(false);

  const handleCopy = async () => {
    await navigator.clipboard.writeText(value);
    setCopied(true);
    setTimeout(() => setCopied(false), 1600);
  };

  return (
    <div>
      <span className="mb-1.5 block text-sm-scale font-medium text-[var(--text-primary)]">
        {label}
      </span>
      <div className="flex items-center gap-2">
        <div className="flex-1 overflow-x-auto rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-3.5 py-2.5 text-sm-scale text-[var(--text-primary)] select-all">
          {value}
        </div>
        <button
          type="button"
          onClick={() => void handleCopy()}
          className="flex shrink-0 items-center gap-1.5 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-3.5 py-2.5 text-sm-scale font-semibold text-[var(--text-primary)] transition-[border-color,background-color] duration-150 hover:border-[var(--text-primary)] hover:bg-[var(--bg-surface)]"
        >
          {copied ? (
            <>
              <Check className="h-4 w-4 text-[var(--status-safe)]" />
              Copied
            </>
          ) : (
            <>
              <Copy className="h-4 w-4" />
              Copy
            </>
          )}
        </button>
      </div>
    </div>
  );
}

function SettingsPage() {
  const { signOut } = useAuthActions();
  const user = useQuery(api.settings.getCurrentUser);
  const settings = useQuery(api.settings.getSettings);
  const ensureIngestToken = useMutation(api.settings.ensureIngestToken);

  const triggerReindexMissing = useMutation(
    api.reactions.triggerReindexMissing,
  );

  const { toast } = useToast();

  const [generatingToken, setGeneratingToken] = useState(false);
  const [reindexing, setReindexing] = useState(false);

  const ingestUrl = settings?.convexSiteUrl
    ? `${settings.convexSiteUrl.replace(/\/$/, "")}/ingest`
    : "https://<your-deployment>.convex.site/ingest";

  const handleGenerateToken = async (rotate: boolean) => {
    setGeneratingToken(true);

    try {
      await ensureIngestToken({ rotate });
      toast(
        rotate
          ? "Rotated ingest token. Update your iPhone Shortcut header."
          : "Generated personal ingest token.",
        "success",
      );
    } catch {
      toast("Could not generate token.", "error");
    } finally {
      setGeneratingToken(false);
    }
  };

  const handleReindexAll = async () => {
    setReindexing(true);

    try {
      const res = await triggerReindexMissing({});
      toast(
        res.scheduled > 0
          ? `Scheduled AI indexing for ${res.scheduled} item${res.scheduled === 1 ? "" : "s"}.`
          : "All images and GIFs are already indexed.",
        "success",
      );
    } catch {
      toast("Could not schedule re-indexing.", "error");
    } finally {
      setReindexing(false);
    }
  };

  return (
    <div className="mx-auto max-w-2xl">
      <div className="mb-8 space-y-3">
        <Link
          to="/"
          className="inline-flex items-center gap-1.5 text-sm-scale font-medium text-[var(--text-muted)] transition-[color] duration-150 hover:text-[var(--text-primary)]"
        >
          <ArrowLeft className="h-4 w-4" />
          Back to vault
        </Link>
        <h1 className="font-display text-[clamp(2rem,3.5vw,2.5rem)] font-bold leading-[1.08] tracking-[-0.03em] text-[var(--text-primary)]">
          Vault settings
        </h1>
      </div>

      <div className="divide-y divide-[var(--border-subtle)]">
        {/* iPhone Share Sheet Shortcut */}
        <section className="pb-10">
          <h2 className="text-heading-scale font-bold text-[var(--text-primary)]">
            Save from iPhone Share Sheet
          </h2>
          <p className="mt-2 max-w-[60ch] text-body-scale text-[var(--text-muted)]">
            Send X links, photos, GIFs, or short clips directly from iOS without
            leaving the app you are browsing.
          </p>

          <div className="mt-6 space-y-4">
            <CopyField label="Endpoint URL" value={ingestUrl} />

            {settings?.ingestToken ? (
              <div className="space-y-2.5">
                <CopyField
                  label="Authorization header value"
                  value={`Bearer ${settings.ingestToken}`}
                />
                <button
                  type="button"
                  disabled={generatingToken}
                  onClick={() => void handleGenerateToken(true)}
                  className="inline-flex items-center gap-1.5 text-sm-scale font-medium text-[var(--text-muted)] transition-[color] duration-150 hover:text-[var(--accent)]"
                >
                  <RefreshCw
                    className={`h-3.5 w-3.5 ${generatingToken ? "animate-spin" : ""}`}
                  />
                  Rotate secret token
                </button>
              </div>
            ) : (
              <button
                type="button"
                disabled={generatingToken}
                onClick={() => void handleGenerateToken(false)}
                className="inline-flex items-center gap-2 rounded-xl bg-[var(--accent)] px-4 py-2.5 text-body-scale font-semibold text-white transition-[background-color] duration-150 hover:bg-[var(--accent-hover)] disabled:opacity-60"
              >
                {generatingToken ? (
                  <Loader2 className="h-4 w-4 animate-spin" />
                ) : (
                  <KeyRound className="h-4 w-4" />
                )}
                Generate Shortcut token
              </button>
            )}
          </div>

          <div className="mt-7">
            <h3 className="text-body-scale font-semibold text-[var(--text-primary)]">
              Create the Apple Shortcut in 5 steps
            </h3>
            <ol className="mt-3 max-w-[62ch] list-decimal space-y-2.5 pl-5 text-body-scale text-[var(--text-muted)]">
              <li>
                Open the <strong className="font-semibold text-[var(--text-primary)]">Shortcuts</strong> app on iPhone, tap +, and name it <strong className="font-semibold text-[var(--text-primary)]">Save Reaction</strong>.
              </li>
              <li>
                Tap the info button at the bottom, turn on <strong className="font-semibold text-[var(--text-primary)]">Show in Share Sheet</strong>, and accept <strong className="font-semibold text-[var(--text-primary)]">URLs, Images, and Media</strong>.
              </li>
              <li>
                Add <strong className="font-semibold text-[var(--text-primary)]">Get Contents of URL</strong> and paste the Endpoint URL above.
              </li>
              <li>
                Set Method to <strong className="font-semibold text-[var(--text-primary)]">POST</strong>, add header <strong className="font-semibold text-[var(--text-primary)]">Authorization</strong> with your Bearer token, and set Request Body to <strong className="font-semibold text-[var(--text-primary)]">File</strong> using <strong className="font-semibold text-[var(--text-primary)]">Shortcut Input</strong>.
              </li>
              <li>
                Add <strong className="font-semibold text-[var(--text-primary)]">Show Notification</strong> so iOS confirms when your reaction is saved.
              </li>
            </ol>
          </div>
        </section>

        {/* AI Semantic Search */}
        <section className="py-10">
          <h2 className="text-heading-scale font-bold text-[var(--text-primary)]">
            Semantic search indexing
          </h2>
          <p className="mt-2 max-w-[60ch] text-body-scale text-[var(--text-muted)]">
            {settings?.aiConfigured
              ? "Active. New images and GIFs are automatically captioned and indexed for search on upload."
              : "Add an API key in your backend environment variables to enable automatic tagging and vibe search."}
          </p>

          <div className="mt-5 flex flex-wrap items-center justify-between gap-4">
            <p className="text-body-scale text-[var(--text-primary)]">
              <strong className="font-semibold">
                {settings?.totalReactions ?? 0}
              </strong>{" "}
              total reactions ·{" "}
              <strong className="font-semibold">
                {settings?.unindexedCount ?? 0}
              </strong>{" "}
              unindexed
            </p>

            <button
              type="button"
              disabled={reindexing || !settings?.aiConfigured}
              onClick={() => void handleReindexAll()}
              className="inline-flex items-center gap-2 rounded-xl bg-[var(--btn-secondary-bg)] px-4 py-2.5 text-sm-scale font-semibold text-[var(--btn-secondary-text)] transition-[opacity] duration-150 hover:opacity-90 disabled:opacity-40"
            >
              {reindexing ? (
                <Loader2 className="h-4 w-4 animate-spin" />
              ) : (
                <RefreshCw className="h-4 w-4" />
              )}
              Index unindexed items
            </button>
          </div>
        </section>

        {/* Account */}
        <section className="flex flex-wrap items-center justify-between gap-4 pt-10">
          <div>
            <h2 className="text-heading-scale font-bold text-[var(--text-primary)]">
              Account
            </h2>
            <p className="mt-1 text-body-scale text-[var(--text-muted)]">
              Signed in as {user?.email ?? "..."}
            </p>
          </div>

          <button
            type="button"
            onClick={() => {
              void clearMediaCache().finally(() => void signOut());
            }}
            className="inline-flex items-center gap-2 rounded-xl border border-[var(--border-strong)] bg-[var(--bg-elevated)] px-4 py-2.5 text-sm-scale font-semibold text-[var(--text-primary)] transition-[border-color,background-color] duration-150 hover:border-[var(--text-primary)] hover:bg-[var(--bg-surface)]"
          >
            <LogOut className="h-4 w-4" />
            Sign out
          </button>
        </section>
      </div>
    </div>
  );
}
