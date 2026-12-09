import { getAuthUserId } from "@convex-dev/auth/server";
import { v } from "convex/values";
import { internalQuery, mutation, query } from "./_generated/server";
import { isAiConfigured } from "./aiProvider";

function generateRandomToken(): string {
  const bytes = new Uint8Array(24);
  crypto.getRandomValues(bytes);

  return (
    "rv_" +
    Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("")
  );
}

export const getCurrentUser = query({
  args: {},
  handler: async (ctx) => {
    const userId = await getAuthUserId(ctx);

    if (!userId) return null;
    const user = await ctx.db.get(userId);

    if (!user) return null;

    return {
      _id: user._id,
      email: user.email ?? null,
      name: user.name ?? null,
    };
  },
});

export const getSettings = query({
  args: {},
  handler: async (ctx) => {
    const userId = await getAuthUserId(ctx);

    if (!userId) return null;

    const existing = await ctx.db
      .query("userSettings")
      .withIndex("by_user", (q) => q.eq("userId", userId))
      .unique();

    const reactions = await ctx.db
      .query("reactions")
      .withIndex("by_user", (q) => q.eq("userId", userId))
      .collect();

    const unindexedCount = reactions.filter(
      (r) =>
        r.mediaType !== "video" &&
        (r.status === "failed" || r.status === "skipped"),
    ).length;

    return {
      ingestToken: existing?.ingestToken ?? null,
      rotatedAt: existing?.rotatedAt ?? null,
      aiConfigured: isAiConfigured(),
      convexSiteUrl: process.env.CONVEX_SITE_URL ?? null,
      totalReactions: reactions.length,
      unindexedCount,
    };
  },
});

export const ensureIngestToken = mutation({
  args: {
    rotate: v.optional(v.boolean()),
  },
  handler: async (ctx, args) => {
    const userId = await getAuthUserId(ctx);

    if (!userId) throw new Error("Not authenticated");

    const existing = await ctx.db
      .query("userSettings")
      .withIndex("by_user", (q) => q.eq("userId", userId))
      .unique();

    const now = Date.now();

    if (existing && !args.rotate) {
      return existing.ingestToken;
    }

    const token = generateRandomToken();

    if (existing) {
      await ctx.db.patch(existing._id, {
        ingestToken: token,
        rotatedAt: now,
      });
    } else {
      await ctx.db.insert("userSettings", {
        userId,
        ingestToken: token,
        createdAt: now,
        rotatedAt: now,
      });
    }

    return token;
  },
});

export const resolveIngestToken = internalQuery({
  args: {
    token: v.string(),
  },
  handler: async (ctx, args) => {
    const row = await ctx.db
      .query("userSettings")
      .withIndex("by_token", (q) => q.eq("ingestToken", args.token))
      .unique();

    return row?.userId ?? null;
  },
});
