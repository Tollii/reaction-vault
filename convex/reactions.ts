import { getAuthUserId } from "@convex-dev/auth/server";
import { v } from "convex/values";
import { internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import {
  internalMutation,
  internalQuery,
  mutation,
  query,
  type MutationCtx,
  type QueryCtx,
} from "./_generated/server";
import { composeSearchText } from "./domain/reactions";
import { buildDescriptiveFileName } from "./naming";

const mediaTypeValidator = v.union(
  v.literal("image"),
  v.literal("gif"),
  v.literal("video"),
);

export { composeSearchText };

async function upsertReactionEmbedding(
  ctx: MutationCtx,
  params: {
    reactionId: Id<"reactions">;
    userId: Id<"users">;
    sfw: boolean;
    mediaType: Doc<"reactions">["mediaType"];
    favorite: boolean;
    embedding: number[];
  },
) {
  const existing = await ctx.db
    .query("reactionEmbeddings")
    .withIndex("by_reaction", (q) => q.eq("reactionId", params.reactionId))
    .unique();

  if (existing) {
    await ctx.db.patch(existing._id, {
      sfw: params.sfw,
      mediaType: params.mediaType,
      favorite: params.favorite,
      embedding: params.embedding,
    });

    return;
  }

  await ctx.db.insert("reactionEmbeddings", {
    reactionId: params.reactionId,
    userId: params.userId,
    sfw: params.sfw,
    mediaType: params.mediaType,
    favorite: params.favorite,
    embedding: params.embedding,
  });
}

async function syncReactionEmbeddingFilters(
  ctx: MutationCtx,
  reactionId: Id<"reactions">,
  patch: { sfw?: boolean; favorite?: boolean },
) {
  if (patch.sfw === undefined && patch.favorite === undefined) return;

  const existing = await ctx.db
    .query("reactionEmbeddings")
    .withIndex("by_reaction", (q) => q.eq("reactionId", reactionId))
    .unique();

  if (!existing) return;

  const nextPatch: Partial<Doc<"reactionEmbeddings">> = {};

  if (patch.sfw !== undefined) nextPatch.sfw = patch.sfw;

  if (patch.favorite !== undefined) nextPatch.favorite = patch.favorite;

  await ctx.db.patch(existing._id, nextPatch);
}

async function deleteReactionEmbedding(
  ctx: MutationCtx,
  reactionId: Id<"reactions">,
) {
  const existing = await ctx.db
    .query("reactionEmbeddings")
    .withIndex("by_reaction", (q) => q.eq("reactionId", reactionId))
    .unique();

  if (existing) {
    await ctx.db.delete(existing._id);
  }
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

    if (args.sfw !== undefined || args.favorite !== undefined) {
      await syncReactionEmbeddingFilters(ctx, args.id, {
        sfw: args.sfw,
        favorite: args.favorite,
      });
    }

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

    await deleteReactionEmbedding(ctx, args.id);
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
  args: {
    batchSize: v.optional(v.number()),
    cursor: v.optional(v.union(v.string(), v.null())),
    autoContinue: v.optional(v.boolean()),
  },
  handler: async (ctx, args) => {
    const limit = Math.min(Math.max(args.batchSize ?? 50, 1), 100);

    const page = await ctx.db
      .query("reactions")
      .paginate({ numItems: limit, cursor: args.cursor ?? null });

    let scheduled = 0;

    for (const doc of page.page) {
      if (doc.mediaType === "video") continue;

      const hasDedicatedEmbedding =
        doc.embedding !== undefined
          ? true
          : Boolean(
              await ctx.db
                .query("reactionEmbeddings")
                .withIndex("by_reaction", (q) => q.eq("reactionId", doc._id))
                .unique(),
            );

      const needsReindex =
        doc.status === "failed" ||
        doc.status === "skipped" ||
        !doc.aiCaption ||
        !hasDedicatedEmbedding;

      if (!needsReindex) continue;

      await ctx.db.patch(doc._id, {
        status: "indexing",
        errorMessage: undefined,
      });
      await ctx.scheduler.runAfter(scheduled * 400, internal.ai.indexReaction, {
        reactionId: doc._id,
      });
      scheduled++;
    }

    if (args.autoContinue && !page.isDone) {
      await ctx.scheduler.runAfter(
        scheduled * 400,
        internal.reactions.reindexAllMissingInternal,
        {
          batchSize: limit,
          cursor: page.continueCursor,
          autoContinue: true,
        },
      );
    }

    return {
      processed: page.page.length,
      scheduled,
      isDone: page.isDone,
      continueCursor: page.continueCursor,
    };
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

    if (doc.embedding !== undefined) patch.embedding = undefined;

    await ctx.db.patch(args.reactionId, patch);

    if (args.embedding !== undefined) {
      await upsertReactionEmbedding(ctx, {
        reactionId: args.reactionId,
        userId: doc.userId,
        sfw: args.sfw ?? doc.sfw,
        mediaType: doc.mediaType,
        favorite: doc.favorite,
        embedding: args.embedding,
      });
    } else if (args.sfw !== undefined) {
      await syncReactionEmbeddingFilters(ctx, args.reactionId, {
        sfw: args.sfw,
      });
    }
  },
});

export const resolveEmbeddingIdsInternal = internalQuery({
  args: {
    ids: v.array(v.id("reactionEmbeddings")),
  },
  handler: async (ctx, args) => {
    const resolved: Array<{
      embeddingId: Id<"reactionEmbeddings">;
      reactionId: Id<"reactions">;
    }> = [];

    for (const id of args.ids) {
      const doc = await ctx.db.get(id);

      if (doc) {
        resolved.push({
          embeddingId: id,
          reactionId: doc.reactionId,
        });
      }
    }

    return resolved;
  },
});

export const migrateEmbeddingsInternal = internalMutation({
  args: {
    batchSize: v.optional(v.number()),
    cursor: v.optional(v.union(v.string(), v.null())),
    autoContinue: v.optional(v.boolean()),
  },
  handler: async (ctx, args) => {
    const limit = Math.min(Math.max(args.batchSize ?? 50, 1), 100);

    const page = await ctx.db
      .query("reactions")
      .paginate({ numItems: limit, cursor: args.cursor ?? null });

    let migrated = 0;

    for (const doc of page.page) {
      if (doc.embedding === undefined) continue;

      await upsertReactionEmbedding(ctx, {
        reactionId: doc._id,
        userId: doc.userId,
        sfw: doc.sfw,
        mediaType: doc.mediaType,
        favorite: doc.favorite,
        embedding: doc.embedding,
      });
      await ctx.db.patch(doc._id, { embedding: undefined });
      migrated++;
    }

    if (args.autoContinue && !page.isDone) {
      await ctx.scheduler.runAfter(
        0,
        internal.reactions.migrateEmbeddingsInternal,
        {
          batchSize: limit,
          cursor: page.continueCursor,
          autoContinue: true,
        },
      );
    }

    return {
      processed: page.page.length,
      migrated,
      isDone: page.isDone,
      continueCursor: page.continueCursor,
    };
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
