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
  Smartphone,
  Sparkles,
} from "lucide-react";
import { useState } from "react";
import { api } from "../../convex/_generated/api";
import { useToast } from "../components/Toast";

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
      <span className="mb-1 block text-xs font-medium text-zinc-400">
        {label}
      </span>
      <div className="flex items-center gap-2">
        <code className="flex-1 overflow-x-auto rounded-xl border border-zinc-800 bg-zinc-950 px-3 py-2 font-mono text-xs text-zinc-200">
          {value}
        </code>
        <button
          type="button"
          onClick={() => void handleCopy()}
          className="flex shrink-0 items-center gap-1 rounded-xl bg-zinc-800 px-3 py-2 text-xs font-medium text-zinc-100 transition hover:bg-zinc-700"
        >
          {copied ? (
            <>
              <Check className="h-3.5 w-3.5 text-emerald-400" />
              Copied
            </>
          ) : (
            <>
              <Copy className="h-3.5 w-3.5" />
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
          ? "Rotated ingest token — update your iPhone Shortcut!"
          : "Generated personal ingest token",
        "success",
      );
    } catch {
      toast("Failed to generate token", "error");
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
          ? `Scheduled AI indexing for ${res.scheduled} item${res.scheduled === 1 ? "" : "s"}`
          : "All images & GIFs are already indexed!",
        "success",
      );
    } catch {
      toast("Failed to schedule re-indexing", "error");
    } finally {
      setReindexing(false);
    }
  };

  return (
    <div className="mx-auto max-w-2xl space-y-5">
      <div className="flex items-center gap-3">
        <Link
          to="/"
          className="flex items-center gap-1.5 rounded-xl border border-zinc-800 bg-zinc-900 px-3 py-1.5 text-xs font-medium text-zinc-300 transition hover:border-zinc-700 hover:text-zinc-100"
        >
          <ArrowLeft className="h-3.5 w-3.5" />
          Back to Vault
        </Link>
        <h1 className="text-lg font-semibold text-zinc-100">Settings</h1>
      </div>

      {/* iPhone Apple Shortcut Card */}
      <section className="rounded-2xl border border-zinc-800 bg-zinc-900/70 p-5">
        <div className="mb-3 flex items-center gap-2.5">
          <div className="flex h-9 w-9 items-center justify-center rounded-xl bg-violet-500/15 text-violet-300 ring-1 ring-violet-500/30">
            <Smartphone className="h-4 w-4" />
          </div>
          <div>
            <h2 className="text-sm font-semibold text-zinc-100">
              iPhone Share Sheet Shortcut
            </h2>
            <p className="text-xs text-zinc-400">
              Save X links, photos, GIFs, or videos directly from the iOS Share
              Sheet without leaving the app.
            </p>
          </div>
        </div>

        <div className="mt-4 space-y-3">
          <CopyField label="Endpoint URL" value={ingestUrl} />

          {settings?.ingestToken ? (
            <div className="space-y-2">
              <CopyField
                label="Authorization Header Value"
                value={`Bearer ${settings.ingestToken}`}
              />
              <button
                type="button"
                disabled={generatingToken}
                onClick={() => void handleGenerateToken(true)}
                className="flex items-center gap-1.5 text-xs text-zinc-400 transition hover:text-zinc-200"
              >
                <RefreshCw
                  className={`h-3 w-3 ${generatingToken ? "animate-spin" : ""}`}
                />
                Rotate secret token
              </button>
            </div>
          ) : (
            <button
              type="button"
              disabled={generatingToken}
              onClick={() => void handleGenerateToken(false)}
              className="flex items-center gap-2 rounded-xl bg-violet-600 px-4 py-2 text-xs font-medium text-white transition hover:bg-violet-500 disabled:opacity-60"
            >
              {generatingToken ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <KeyRound className="h-3.5 w-3.5" />
              )}
              Generate Personal Shortcut Token
            </button>
          )}
        </div>

        <div className="mt-5 rounded-xl border border-zinc-800 bg-zinc-950/70 p-4 text-xs text-zinc-300">
          <p className="mb-2 font-semibold text-zinc-100">
            30-second iPhone Shortcut setup:
          </p>
          <ol className="list-decimal space-y-1.5 pl-4 text-zinc-400">
            <li>
              Open the <strong className="text-zinc-200">Shortcuts</strong> app
              on iPhone → tap <strong className="text-zinc-200">+</strong> →
              name it <strong className="text-zinc-200">Save Reaction</strong>.
            </li>
            <li>
              Tap the <strong className="text-zinc-200">ⓘ</strong> icon at the
              bottom → enable{" "}
              <strong className="text-zinc-200">Show in Share Sheet</strong> →
              set input to{" "}
              <strong className="text-zinc-200">URLs, Images, and Media</strong>.
            </li>
            <li>
              Add action{" "}
              <strong className="text-zinc-200">Get Contents of URL</strong> and
              paste the Endpoint URL above.
            </li>
            <li>
              Expand it: set Method ={" "}
              <strong className="text-zinc-200">POST</strong>, add Header{" "}
              <code className="text-violet-300">Authorization</code> = your
              Bearer token above, and set Request Body ={" "}
              <strong className="text-zinc-200">File</strong> → choose{" "}
              <strong className="text-zinc-200">Shortcut Input</strong> (works
              for both X links and images/GIFs/videos!).
            </li>
            <li>
              Add action{" "}
              <strong className="text-zinc-200">Show Notification</strong> with
              text <code className="text-zinc-200">Saved to Reaction Vault!</code>
            </li>
          </ol>
        </div>
      </section>

      {/* AI Semantic Search Card */}
      <section className="rounded-2xl border border-zinc-800 bg-zinc-900/70 p-5">
        <div className="flex items-start justify-between gap-4">
          <div className="flex items-center gap-2.5">
            <div className="flex h-9 w-9 items-center justify-center rounded-xl bg-emerald-500/15 text-emerald-300 ring-1 ring-emerald-500/30">
              <Sparkles className="h-4 w-4" />
            </div>
            <div>
              <h2 className="text-sm font-semibold text-zinc-100">
                AI Semantic Search (Vercel AI SDK)
              </h2>
              <p className="text-xs text-zinc-400">
                {settings?.aiConfigured
                  ? "Connected — images & GIFs are auto-tagged and embedded on upload."
                  : "Not configured yet — set GOOGLE_GENERATIVE_AI_API_KEY (or AI_GATEWAY_API_KEY) in Convex."}
              </p>
            </div>
          </div>
          <span
            className={`shrink-0 rounded-full px-2.5 py-0.5 text-[11px] font-medium ${
              settings?.aiConfigured
                ? "bg-emerald-500/15 text-emerald-300"
                : "bg-amber-500/15 text-amber-300"
            }`}
          >
            {settings?.aiConfigured ? "Active" : "Needs API key"}
          </span>
        </div>

        <div className="mt-4 flex flex-wrap items-center justify-between gap-3 rounded-xl border border-zinc-800 bg-zinc-950/60 px-3.5 py-3 text-xs">
          <span className="text-zinc-400">
            Total reactions:{" "}
            <strong className="text-zinc-100">
              {settings?.totalReactions ?? 0}
            </strong>{" "}
            · Pending/unindexed:{" "}
            <strong className="text-zinc-100">
              {settings?.unindexedCount ?? 0}
            </strong>
          </span>

          <button
            type="button"
            disabled={reindexing || !settings?.aiConfigured}
            onClick={() => void handleReindexAll()}
            className="flex items-center gap-1.5 rounded-xl bg-zinc-800 px-3 py-1.5 font-medium text-zinc-100 transition hover:bg-zinc-700 disabled:opacity-50"
          >
            {reindexing ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
            ) : (
              <RefreshCw className="h-3.5 w-3.5" />
            )}
            Index unindexed items
          </button>
        </div>
      </section>

      {/* Account Card */}
      <section className="flex items-center justify-between rounded-2xl border border-zinc-800 bg-zinc-900/70 p-5">
        <div>
          <h2 className="text-sm font-semibold text-zinc-100">Account</h2>
          <p className="text-xs text-zinc-400">
            Signed in as {user?.email ?? "…"}
          </p>
        </div>
        <button
          type="button"
          onClick={() => void signOut()}
          className="flex items-center gap-1.5 rounded-xl border border-zinc-700 bg-zinc-800 px-3.5 py-2 text-xs font-medium text-zinc-200 transition hover:bg-zinc-700"
        >
          <LogOut className="h-3.5 w-3.5" />
          Sign out
        </button>
      </section>
    </div>
  );
}
