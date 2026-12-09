import { getAuthUserId } from "@convex-dev/auth/server";
import { v } from "convex/values";
import { internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import {
  internalMutation,
  internalQuery,
  mutation,
  query,
  type QueryCtx,
} from "./_generated/server";
import { buildDescriptiveFileName } from "./naming";

const mediaTypeValidator = v.union(
  v.literal("image"),
  v.literal("gif"),
  v.literal("video"),
);

export function composeSearchText(parts: {
  aiCaption?: string;
  aiVibes?: string;
  aiOcrText?: string;
  sourceText?: string;
  sourceAuthor?: string;
  userNotes?: string;
  fileName?: string;
}): string {
  return [
    parts.aiCaption,
    parts.aiVibes,
    parts.aiOcrText,
    parts.userNotes,
    parts.sourceText,
    parts.sourceAuthor ? `@${parts.sourceAuthor}` : undefined,
    parts.fileName,
  ]
    .filter((p): p is string => Boolean(p && p.trim()))
    .join(" · ")
    .trim();
}

async function hydrateReaction(ctx: QueryCtx, doc: Doc<"reactions">) {
  const url = await ctx.storage.getUrl(doc.storageId);
  const thumbnailUrl = doc.thumbnailStorageId
    ? await ctx.storage.getUrl(doc.thumbnailStorageId)
    : null;
  const { embedding: _embedding, ...rest } = doc;
  return {
    ...rest,
    url,
    thumbnailUrl,
  };
}

export const generateUploadUrl = mutation({
  args: {},
  handler: async (ctx) => {
    const userId = await getAuthUserId(ctx);
    if (!userId) throw new Error("Not authenticated");
    return await ctx.storage.generateUploadUrl();
  },
});

export const createFromUpload = mutation({
  args: {
    storageId: v.id("_storage"),
    thumbnailStorageId: v.optional(v.id("_storage")),
    mediaType: mediaTypeValidator,
    mimeType: v.string(),
    fileName: v.optional(v.string()),
    width: v.optional(v.number()),
    height: v.optional(v.number()),
    userNotes: v.optional(v.string()),
    sfw: v.optional(v.boolean()),
    traceparent: v.optional(v.string()),
    requestId: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const userId = await getAuthUserId(ctx);
    if (!userId) throw new Error("Not authenticated");

    const initialFileName = buildDescriptiveFileName({
      baseText: args.userNotes,
      mimeType: args.mimeType,
      mediaType: args.mediaType,
      fallbackFileName: args.fileName,
    });

    const searchText = composeSearchText({
      userNotes: args.userNotes,
      fileName: initialFileName,
    });

    const needsAi =
      args.mediaType !== "video" || Boolean(args.userNotes?.trim());

    const id = await ctx.db.insert("reactions", {
      userId,
      storageId: args.storageId,
      thumbnailStorageId: args.thumbnailStorageId,
      mediaType: args.mediaType,
      mimeType: args.mimeType,
      fileName: initialFileName,
      width: args.width,
      height: args.height,
      userNotes: args.userNotes?.trim() || undefined,
      searchText: searchText || args.mediaType,
      sfw: args.sfw ?? true,
      favorite: false,
      useCount: 0,
      status: needsAi ? "indexing" : "ready",
    });

    if (needsAi) {
      await ctx.scheduler.runAfter(0, internal.ai.indexReaction, {
        reactionId: id,
        traceparent: args.traceparent,
        requestId: args.requestId,
      });
    }

    return id;
  },
});

export const createInternal = internalMutation({
  args: {
    userId: v.id("users"),
    storageId: v.id("_storage"),
    thumbnailStorageId: v.optional(v.id("_storage")),
    mediaType: mediaTypeValidator,
    mimeType: v.string(),
    fileName: v.optional(v.string()),
    width: v.optional(v.number()),
    height: v.optional(v.number()),
    sourceUrl: v.optional(v.string()),
    sourceAuthor: v.optional(v.string()),
    sourceText: v.optional(v.string()),
    userNotes: v.optional(v.string()),
    sfw: v.optional(v.boolean()),
    traceparent: v.optional(v.string()),
    requestId: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const initialFileName = buildDescriptiveFileName({
      baseText: args.userNotes || args.sourceText,
      mimeType: args.mimeType,
      mediaType: args.mediaType,
      fallbackFileName: args.fileName,
    });

    const searchText = composeSearchText({
      sourceText: args.sourceText,
      sourceAuthor: args.sourceAuthor,
      userNotes: args.userNotes,
      fileName: initialFileName,
    });

    const needsAi =
      args.mediaType !== "video" ||
      Boolean(args.sourceText?.trim() || args.userNotes?.trim());

    const id = await ctx.db.insert("reactions", {
      userId: args.userId,
      storageId: args.storageId,
      thumbnailStorageId: args.thumbnailStorageId,
      mediaType: args.mediaType,
      mimeType: args.mimeType,
      fileName: initialFileName,
      width: args.width,
      height: args.height,
      sourceUrl: args.sourceUrl,
      sourceAuthor: args.sourceAuthor,
      sourceText: args.sourceText,
      userNotes: args.userNotes?.trim() || undefined,
      searchText: searchText || args.mediaType,
      sfw: args.sfw ?? true,
      favorite: false,
      useCount: 0,
      status: needsAi ? "indexing" : "ready",
    });

    if (needsAi) {
      await ctx.scheduler.runAfter(0, internal.ai.indexReaction, {
        reactionId: id,
        traceparent: args.traceparent,
        requestId: args.requestId,
      });
    }

    return id;
  },
});

export const list = query({
  args: {
    mediaType: v.optional(mediaTypeValidator),
    sfwOnly: v.optional(v.boolean()),
    favoritesOnly: v.optional(v.boolean()),
    sortBy: v.optional(v.union(v.literal("recent"), v.literal("used"))),
    limit: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    const userId = await getAuthUserId(ctx);
    if (!userId) return [];

    const limit = Math.min(args.limit ?? 250, 500);
    const docs = await ctx.db
      .query("reactions")
      .withIndex("by_user", (q) => q.eq("userId", userId))
      .order("desc")
      .take(args.sfwOnly || args.mediaType || args.favoritesOnly ? limit * 2 : limit);

    let filtered = docs.filter((doc) => {
      if (args.sfwOnly && !doc.sfw) return false;
      if (args.mediaType && doc.mediaType !== args.mediaType) return false;
      if (args.favoritesOnly && !doc.favorite) return false;
      return true;
    });

    if (args.sortBy === "used") {
      filtered = [...filtered].sort(
        (a, b) =>
          (b.lastUsedAt ?? 0) - (a.lastUsedAt ?? 0) ||
          b.useCount - a.useCount ||
          b._creationTime - a._creationTime,
      );
    }

    const sliced = filtered.slice(0, limit);
    return await Promise.all(sliced.map((doc) => hydrateReaction(ctx, doc)));
  },
});

export const update = mutation({
  args: {
    id: v.id("reactions"),
    userNotes: v.optional(v.string()),
    sfw: v.optional(v.boolean()),
    favorite: v.optional(v.boolean()),
  },
  handler: async (ctx, args) => {
    const userId = await getAuthUserId(ctx);
    if (!userId) throw new Error("Not authenticated");

    const doc = await ctx.db.get(args.id);
    if (!doc || doc.userId !== userId) {
      throw new Error("Reaction not found");
    }

    const patch: Partial<Doc<"reactions">> = {};
    let notesChanged = false;

    if (args.userNotes !== undefined) {
      const cleaned = args.userNotes.trim() || undefined;
      if (cleaned !== doc.userNotes) {
        patch.userNotes = cleaned;
        notesChanged = true;
      }
    }
    if (args.sfw !== undefined) {
      patch.sfw = args.sfw;
    }
    if (args.favorite !== undefined) {
      patch.favorite = args.favorite;
    }

    if (notesChanged) {
      patch.searchText =
        composeSearchText({
          aiCaption: doc.aiCaption,
          aiVibes: doc.aiVibes,
          aiOcrText: doc.aiOcrText,
          sourceText: doc.sourceText,
          sourceAuthor: doc.sourceAuthor,
          userNotes: patch.userNotes,
          fileName: doc.fileName,
        }) || doc.mediaType;
    }

    await ctx.db.patch(args.id, patch);

    if (notesChanged) {
      await ctx.scheduler.runAfter(0, internal.ai.indexReaction, {
        reactionId: args.id,
        embeddingOnly: Boolean(doc.aiCaption || doc.mediaType === "video"),
      });
    }
  },
});

export const markUsed = mutation({
  args: {
    id: v.id("reactions"),
  },
  handler: async (ctx, args) => {
    const userId = await getAuthUserId(ctx);
    if (!userId) return;

    const doc = await ctx.db.get(args.id);
    if (!doc || doc.userId !== userId) return;

    await ctx.db.patch(args.id, {
      useCount: doc.useCount + 1,
      lastUsedAt: Date.now(),
    });
  },
});

export const remove = mutation({
  args: {
    id: v.id("reactions"),
  },
  handler: async (ctx, args) => {
    const userId = await getAuthUserId(ctx);
    if (!userId) throw new Error("Not authenticated");

    const doc = await ctx.db.get(args.id);
    if (!doc || doc.userId !== userId) {
      throw new Error("Reaction not found");
    }

    await ctx.storage.delete(doc.storageId);
    if (doc.thumbnailStorageId) {
      await ctx.storage.delete(doc.thumbnailStorageId);
    }
    await ctx.db.delete(args.id);
  },
});

export const triggerReindex = mutation({
  args: {
    id: v.id("reactions"),
    traceparent: v.optional(v.string()),
    requestId: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const userId = await getAuthUserId(ctx);
    if (!userId) throw new Error("Not authenticated");

    const doc = await ctx.db.get(args.id);
    if (!doc || doc.userId !== userId) {
      throw new Error("Reaction not found");
    }

    await ctx.db.patch(args.id, {
      status: "indexing",
      errorMessage: undefined,
    });
    await ctx.scheduler.runAfter(0, internal.ai.indexReaction, {
      reactionId: args.id,
      traceparent: args.traceparent,
      requestId: args.requestId,
    });
  },
});

export const triggerReindexMissing = mutation({
  args: {},
  handler: async (ctx) => {
    const userId = await getAuthUserId(ctx);
    if (!userId) throw new Error("Not authenticated");

    const docs = await ctx.db
      .query("reactions")
      .withIndex("by_user", (q) => q.eq("userId", userId))
      .collect();

    const targets = docs.filter(
      (doc) =>
        doc.mediaType !== "video" &&
        (doc.status === "failed" || doc.status === "skipped"),
    );

    for (let i = 0; i < targets.length; i++) {
      await ctx.db.patch(targets[i]._id, {
        status: "indexing",
        errorMessage: undefined,
      });
      await ctx.scheduler.runAfter(i * 400, internal.ai.indexReaction, {
        reactionId: targets[i]._id,
      });
    }

    return { scheduled: targets.length };
  },
});

export const reindexAllMissingInternal = internalMutation({
  args: {},
  handler: async (ctx) => {
    const docs = await ctx.db.query("reactions").collect();
    const targets = docs.filter(
      (doc) =>
        doc.mediaType !== "video" &&
        (doc.status === "failed" ||
          doc.status === "skipped" ||
          !doc.aiCaption ||
          !doc.embedding),
    );

    for (let i = 0; i < targets.length; i++) {
      await ctx.db.patch(targets[i]._id, {
        status: "indexing",
        errorMessage: undefined,
      });
      await ctx.scheduler.runAfter(i * 400, internal.ai.indexReaction, {
        reactionId: targets[i]._id,
      });
    }

    return { scheduled: targets.length, total: docs.length };
  },
});

export const getIndexingSummaryInternal = internalQuery({
  args: {},
  handler: async (ctx) => {
    const docs = await ctx.db.query("reactions").collect();
    const counts = {
      total: docs.length,
      ready: 0,
      indexing: 0,
      failed: 0,
      skipped: 0,
    };
    const sampleErrors: string[] = [];
    const sampleCaptions: string[] = [];
    for (const d of docs) {
      counts[d.status]++;
      if (d.status === "failed" && d.errorMessage && sampleErrors.length < 3) {
        sampleErrors.push(d.errorMessage);
      }
      if (d.aiCaption && sampleCaptions.length < 3) {
        sampleCaptions.push(d.aiCaption);
      }
    }
    return { counts, sampleErrors, sampleCaptions };
  },
});

export const getRecentInternal = internalQuery({
  args: {
    limit: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    const docs = await ctx.db
      .query("reactions")
      .order("desc")
      .take(args.limit ?? 5);
    return docs.map((d) => ({
      _id: d._id,
      fileName: d.fileName,
      mediaType: d.mediaType,
      mimeType: d.mimeType,
      aiCaption: d.aiCaption,
      status: d.status,
    }));
  },
});

export const reindexIdsInternal = internalMutation({
  args: {
    ids: v.array(v.id("reactions")),
  },
  handler: async (ctx, args) => {
    for (let i = 0; i < args.ids.length; i++) {
      await ctx.db.patch(args.ids[i], {
        status: "indexing",
        errorMessage: undefined,
      });
      await ctx.scheduler.runAfter(i * 300, internal.ai.indexReaction, {
        reactionId: args.ids[i],
      });
    }
    return { scheduled: args.ids.length };
  },
});

export const getForIndexingInternal = internalQuery({
  args: {
    reactionId: v.id("reactions"),
  },
  handler: async (ctx, args) => {
    const doc = await ctx.db.get(args.reactionId);
    if (!doc) return null;
    const url = await ctx.storage.getUrl(doc.storageId);
    const thumbnailUrl = doc.thumbnailStorageId
      ? await ctx.storage.getUrl(doc.thumbnailStorageId)
      : null;
    return {
      ...doc,
      url,
      thumbnailUrl,
    };
  },
});

export const saveIndexResultInternal = internalMutation({
  args: {
    reactionId: v.id("reactions"),
    fileName: v.optional(v.string()),
    aiCaption: v.optional(v.string()),
    aiVibes: v.optional(v.string()),
    aiOcrText: v.optional(v.string()),
    sfw: v.optional(v.boolean()),
    searchText: v.optional(v.string()),
    embedding: v.optional(v.array(v.float64())),
    status: v.union(
      v.literal("ready"),
      v.literal("skipped"),
      v.literal("failed"),
    ),
    errorMessage: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const doc = await ctx.db.get(args.reactionId);
    if (!doc) return;

    const patch: Partial<Doc<"reactions">> = {
      status: args.status,
      errorMessage: args.errorMessage,
    };

    if (args.fileName !== undefined) patch.fileName = args.fileName;
    if (args.aiCaption !== undefined) patch.aiCaption = args.aiCaption;
    if (args.aiVibes !== undefined) patch.aiVibes = args.aiVibes;
    if (args.aiOcrText !== undefined) patch.aiOcrText = args.aiOcrText;
    if (args.sfw !== undefined) patch.sfw = args.sfw;
    if (args.searchText !== undefined) patch.searchText = args.searchText;
    if (args.embedding !== undefined) patch.embedding = args.embedding;

    await ctx.db.patch(args.reactionId, patch);
  },
});

export const textSearchInternal = internalQuery({
  args: {
    userId: v.id("users"),
    query: v.string(),
    mediaType: v.optional(mediaTypeValidator),
    sfwOnly: v.optional(v.boolean()),
    favoritesOnly: v.optional(v.boolean()),
    limit: v.number(),
  },
  handler: async (ctx, args) => {
    const results = await ctx.db
      .query("reactions")
      .withSearchIndex("search_text", (q) => {
        let search = q
          .search("searchText", args.query)
          .eq("userId", args.userId);
        if (args.sfwOnly) search = search.eq("sfw", true);
        if (args.mediaType) search = search.eq("mediaType", args.mediaType);
        if (args.favoritesOnly) search = search.eq("favorite", true);
        return search;
      })
      .take(args.limit);

    return results.map((doc) => doc._id);
  },
});

export const getHydratedByIdsInternal = internalQuery({
  args: {
    userId: v.id("users"),
    ids: v.array(v.id("reactions")),
    mediaType: v.optional(mediaTypeValidator),
    sfwOnly: v.optional(v.boolean()),
    favoritesOnly: v.optional(v.boolean()),
  },
  handler: async (ctx, args) => {
    const out: Array<Awaited<ReturnType<typeof hydrateReaction>>> = [];
    for (const id of args.ids) {
      const doc = await ctx.db.get(id);
      if (!doc || doc.userId !== args.userId) continue;
      if (args.sfwOnly && !doc.sfw) continue;
      if (args.mediaType && doc.mediaType !== args.mediaType) continue;
      if (args.favoritesOnly && !doc.favorite) continue;
      out.push(await hydrateReaction(ctx, doc));
    }
    return out;
  },
});
