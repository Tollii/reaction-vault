import { defineSchema, defineTable } from "convex/server";
import { v } from "convex/values";
import { authTables } from "@convex-dev/auth/server";

export default defineSchema({
  ...authTables,

  userSettings: defineTable({
    userId: v.id("users"),
    ingestToken: v.string(),
    createdAt: v.number(),
    rotatedAt: v.number(),
  })
    .index("by_user", ["userId"])
    .index("by_token", ["ingestToken"]),

  reactions: defineTable({
    userId: v.id("users"),
    storageId: v.id("_storage"),
    thumbnailStorageId: v.optional(v.id("_storage")),
    mediaType: v.union(v.literal("image"), v.literal("gif"), v.literal("video")),
    mimeType: v.string(),
    fileName: v.optional(v.string()),
    width: v.optional(v.number()),
    height: v.optional(v.number()),
    sourceUrl: v.optional(v.string()),
    sourceAuthor: v.optional(v.string()),
    sourceText: v.optional(v.string()),
    aiCaption: v.optional(v.string()),
    aiVibes: v.optional(v.string()),
    aiOcrText: v.optional(v.string()),
    userNotes: v.optional(v.string()),
    searchText: v.string(),
    // Legacy inline vector retained as optional until migrateEmbeddingsInternal clears all rows.
    embedding: v.optional(v.array(v.float64())),
    sfw: v.boolean(),
    favorite: v.boolean(),
    useCount: v.number(),
    lastUsedAt: v.optional(v.number()),
    status: v.union(
      v.literal("indexing"),
      v.literal("ready"),
      v.literal("skipped"),
      v.literal("failed"),
    ),
    errorMessage: v.optional(v.string()),
  })
    .index("by_user", ["userId"])
    .index("by_user_lastUsed", ["userId", "lastUsedAt"])
    .searchIndex("search_text", {
      searchField: "searchText",
      filterFields: ["userId", "sfw", "mediaType", "favorite"],
    }),

  reactionEmbeddings: defineTable({
    reactionId: v.id("reactions"),
    userId: v.id("users"),
    sfw: v.boolean(),
    mediaType: v.union(v.literal("image"), v.literal("gif"), v.literal("video")),
    favorite: v.boolean(),
    embedding: v.array(v.float64()),
  })
    .index("by_reaction", ["reactionId"])
    .vectorIndex("by_embedding", {
      vectorField: "embedding",
      dimensions: 768,
      filterFields: ["userId", "sfw", "mediaType", "favorite"],
    }),
});
