import type { AttributeValue } from "@opentelemetry/api";
import type { IngestPayloadFormat } from "../domain/ingest";
import type { MediaType, SemanticSearchMode } from "../domain/reactions";
import type { StorageProvider } from "../domain/storage";

export type SpanAttrScalar = string | number | boolean;

export type SpanAttrMap = Map<string, SpanAttrScalar>;

export interface NodeReactionEventFields {
  readonly found?: boolean;
  readonly media_type?: MediaType;
  readonly mime_type?: string;
  readonly has_source_text?: boolean;
  readonly has_user_notes?: boolean;
  readonly sfw?: boolean;
}

export interface NodeAiUsageFields {
  readonly input_tokens?: number;
  readonly output_tokens?: number;
  readonly total_tokens?: number;
}

export interface NodeAiEventFields {
  readonly configured?: boolean;
  readonly embedding_only?: boolean;
  readonly status?: "ready" | "skipped" | "failed";
  readonly provider?: "vercel-ai-gateway" | "google-direct";
  readonly byok?: boolean;
  readonly vision_model?: string;
  readonly embedding_model?: string;
  readonly vision_ran?: boolean;
  readonly ocr_detected?: boolean;
  readonly vibe_count?: number;
  readonly embedded?: boolean;
  readonly embedding_tokens?: number;
  readonly usage?: NodeAiUsageFields;
}

export interface NodeMediaEventFields {
  readonly bytes?: number;
  readonly video_backed_gif?: boolean;
}

export interface NodeSearchFilterFields {
  readonly sfw_only?: boolean;
  readonly favorites_only?: boolean;
  readonly media_type?: MediaType | "all";
}

export interface NodeSearchEventFields {
  readonly mode?: SemanticSearchMode;
  readonly query_length?: number;
  readonly limit?: number;
  readonly filters?: NodeSearchFilterFields;
  readonly text_hit_count?: number;
  readonly vector_hit_count?: number;
  readonly result_count?: number;
  readonly vector_degraded?: boolean;
}

export interface NodeImportEventFields {
  readonly source_type?: "x" | "direct_url";
  readonly extractor?: "fxtwitter" | "syndication" | "direct";
  readonly media_type?: MediaType;
  readonly mime_type?: string;
  readonly media_found_count?: number;
  readonly imported_count?: number;
  readonly thumbnail_count?: number;
  readonly total_bytes?: number;
  readonly sfw?: boolean;
  readonly has_user_notes?: boolean;
  readonly parse_error?: string;
  readonly skipped_media_count?: number;
  readonly duplicate_count?: number;
}

export interface NodeStorageEventFields {
  readonly provider?: StorageProvider;
  readonly bytes?: number;
  readonly deleted_count?: number;
  readonly migrated_count?: number;
  readonly failed_count?: number;
  readonly hashed_count?: number;
  readonly thumbnail_count?: number;
  readonly thumbnail_failed?: boolean;
}

export interface FeatureFlagFields {
  readonly ai_gateway?: boolean;
  readonly ai_gateway_byok?: boolean;
  readonly [flag: string]: boolean | undefined;
}

export interface NodeWideEventPatch {
  readonly reaction?: NodeReactionEventFields;
  readonly ai?: NodeAiEventFields;
  readonly media?: NodeMediaEventFields;
  readonly search?: NodeSearchEventFields;
  readonly import?: NodeImportEventFields;
  readonly storage?: NodeStorageEventFields;
  readonly feature_flags?: FeatureFlagFields;
}

export interface StructuredErrorFields {
  readonly type: string;
  readonly message: string;
  readonly code?: string;
  readonly provider_status?: number;
  readonly retriable?: boolean;
}

export interface NodeWideEventSnapshot {
  operation: string;
  timestamp: string;
  duration_ms?: number;
  outcome?: "success" | "error";
  status_code?: number;
  "request.id"?: string;
  "user.id"?: string;
  "http.route"?: string;
  "reaction.id"?: string;
  "source.host"?: string;
  error?: StructuredErrorFields;
  feature_flags?: FeatureFlagFields;
}

export interface EdgeWideEventPatch {
  readonly auth?: {
    readonly method?: "bearer" | "header" | "none";
    readonly authenticated?: boolean;
  };
  readonly ingest?: {
    readonly payload_format?: IngestPayloadFormat;
    readonly media_type?: MediaType;
    readonly mime_type?: string;
    readonly bytes?: number;
    readonly imported_count?: number;
    readonly duplicate_count?: number;
    readonly has_notes?: boolean;
  };
}

export interface ClientWideEventPatch {
  readonly reaction?: {
    readonly media_type?: MediaType;
    readonly sfw?: boolean;
    readonly action?: "copied" | "shared" | "downloaded" | "share_cancelled";
  };
  readonly media?: {
    readonly cache_hit?: boolean;
  };
  readonly client?: {
    readonly mobile?: boolean;
  };
  readonly upload?: {
    readonly file_count?: number;
    readonly uploaded_count?: number;
    readonly duplicate_count?: number;
    readonly skipped_count?: number;
    readonly total_bytes?: number;
    readonly sfw?: boolean;
    readonly has_notes?: boolean;
  };
  readonly search?: {
    readonly query_length?: number;
    readonly mode?: SemanticSearchMode;
    readonly result_count?: number;
  };
  readonly import?: {
    readonly trigger?: "paste" | "modal";
    readonly sfw?: boolean;
    readonly has_notes?: boolean;
    readonly imported_count?: number;
    readonly duplicate_count?: number;
  };
}

function setIfDefined(
  target: Map<string, AttributeValue>,
  key: string,
  value: AttributeValue | undefined,
): void {
  if (value !== undefined) {
    target.set(key, value);
  }
}

export function nodePatchToAttributes(
  patch: NodeWideEventPatch,
): Map<string, AttributeValue> {
  const attrs = new Map<string, AttributeValue>();

  if (patch.reaction) {
    setIfDefined(attrs, "reaction.found", patch.reaction.found);
    setIfDefined(attrs, "reaction.media_type", patch.reaction.media_type);
    setIfDefined(attrs, "reaction.mime_type", patch.reaction.mime_type);
    setIfDefined(
      attrs,
      "reaction.has_source_text",
      patch.reaction.has_source_text,
    );
    setIfDefined(
      attrs,
      "reaction.has_user_notes",
      patch.reaction.has_user_notes,
    );
    setIfDefined(attrs, "reaction.sfw", patch.reaction.sfw);
  }

  if (patch.ai) {
    setIfDefined(attrs, "ai.configured", patch.ai.configured);
    setIfDefined(attrs, "ai.embedding_only", patch.ai.embedding_only);
    setIfDefined(attrs, "ai.status", patch.ai.status);
    setIfDefined(attrs, "ai.provider", patch.ai.provider);
    setIfDefined(attrs, "ai.byok", patch.ai.byok);
    setIfDefined(attrs, "ai.vision_model", patch.ai.vision_model);
    setIfDefined(attrs, "ai.embedding_model", patch.ai.embedding_model);
    setIfDefined(attrs, "ai.vision_ran", patch.ai.vision_ran);
    setIfDefined(attrs, "ai.ocr_detected", patch.ai.ocr_detected);
    setIfDefined(attrs, "ai.vibe_count", patch.ai.vibe_count);
    setIfDefined(attrs, "ai.embedded", patch.ai.embedded);
    setIfDefined(attrs, "ai.embedding_tokens", patch.ai.embedding_tokens);

    if (patch.ai.usage) {
      setIfDefined(
        attrs,
        "ai.usage.input_tokens",
        patch.ai.usage.input_tokens,
      );
      setIfDefined(
        attrs,
        "ai.usage.output_tokens",
        patch.ai.usage.output_tokens,
      );
      setIfDefined(
        attrs,
        "ai.usage.total_tokens",
        patch.ai.usage.total_tokens,
      );
    }
  }

  if (patch.media) {
    setIfDefined(attrs, "media.bytes", patch.media.bytes);
    setIfDefined(
      attrs,
      "media.video_backed_gif",
      patch.media.video_backed_gif,
    );
  }

  if (patch.search) {
    setIfDefined(attrs, "search.mode", patch.search.mode);
    setIfDefined(attrs, "search.query_length", patch.search.query_length);
    setIfDefined(attrs, "search.limit", patch.search.limit);
    setIfDefined(attrs, "search.text_hit_count", patch.search.text_hit_count);
    setIfDefined(
      attrs,
      "search.vector_hit_count",
      patch.search.vector_hit_count,
    );
    setIfDefined(attrs, "search.result_count", patch.search.result_count);
    setIfDefined(attrs, "search.vector_degraded", patch.search.vector_degraded);

    if (patch.search.filters) {
      setIfDefined(
        attrs,
        "search.filters.sfw_only",
        patch.search.filters.sfw_only,
      );
      setIfDefined(
        attrs,
        "search.filters.favorites_only",
        patch.search.filters.favorites_only,
      );
      setIfDefined(
        attrs,
        "search.filters.media_type",
        patch.search.filters.media_type,
      );
    }
  }

  if (patch.import) {
    setIfDefined(attrs, "import.source_type", patch.import.source_type);
    setIfDefined(attrs, "import.extractor", patch.import.extractor);
    setIfDefined(attrs, "import.media_type", patch.import.media_type);
    setIfDefined(attrs, "import.mime_type", patch.import.mime_type);
    setIfDefined(
      attrs,
      "import.media_found_count",
      patch.import.media_found_count,
    );
    setIfDefined(attrs, "import.imported_count", patch.import.imported_count);
    setIfDefined(attrs, "import.thumbnail_count", patch.import.thumbnail_count);
    setIfDefined(attrs, "import.total_bytes", patch.import.total_bytes);
    setIfDefined(attrs, "import.sfw", patch.import.sfw);
    setIfDefined(attrs, "import.has_user_notes", patch.import.has_user_notes);
    setIfDefined(attrs, "import.parse_error", patch.import.parse_error);
    setIfDefined(
      attrs,
      "import.skipped_media_count",
      patch.import.skipped_media_count,
    );
    setIfDefined(
      attrs,
      "import.duplicate_count",
      patch.import.duplicate_count,
    );
  }

  if (patch.storage) {
    setIfDefined(attrs, "storage.provider", patch.storage.provider);
    setIfDefined(attrs, "storage.bytes", patch.storage.bytes);
    setIfDefined(attrs, "storage.deleted_count", patch.storage.deleted_count);
    setIfDefined(attrs, "storage.migrated_count", patch.storage.migrated_count);
    setIfDefined(attrs, "storage.failed_count", patch.storage.failed_count);
    setIfDefined(attrs, "storage.hashed_count", patch.storage.hashed_count);
    setIfDefined(
      attrs,
      "storage.thumbnail_count",
      patch.storage.thumbnail_count,
    );
    setIfDefined(
      attrs,
      "storage.thumbnail_failed",
      patch.storage.thumbnail_failed,
    );
  }

  if (patch.feature_flags) {
    for (const [flagName, enabled] of Object.entries(patch.feature_flags)) {
      setIfDefined(attrs, `feature_flags.${flagName}`, enabled);
    }
  }

  return attrs;
}

export function edgePatchToAttributes(
  patch: EdgeWideEventPatch,
): Map<string, SpanAttrScalar> {
  const attrs = new Map<string, SpanAttrScalar>();

  if (patch.auth) {
    if (patch.auth.method !== undefined) {
      attrs.set("auth.method", patch.auth.method);
    }

    if (patch.auth.authenticated !== undefined) {
      attrs.set("auth.authenticated", patch.auth.authenticated);
    }
  }

  if (patch.ingest) {
    if (patch.ingest.payload_format !== undefined) {
      attrs.set("ingest.payload_format", patch.ingest.payload_format);
    }

    if (patch.ingest.media_type !== undefined) {
      attrs.set("ingest.media_type", patch.ingest.media_type);
    }

    if (patch.ingest.mime_type !== undefined) {
      attrs.set("ingest.mime_type", patch.ingest.mime_type);
    }

    if (patch.ingest.bytes !== undefined) {
      attrs.set("ingest.bytes", patch.ingest.bytes);
    }

    if (patch.ingest.imported_count !== undefined) {
      attrs.set("ingest.imported_count", patch.ingest.imported_count);
    }

    if (patch.ingest.duplicate_count !== undefined) {
      attrs.set("ingest.duplicate_count", patch.ingest.duplicate_count);
    }

    if (patch.ingest.has_notes !== undefined) {
      attrs.set("ingest.has_notes", patch.ingest.has_notes);
    }
  }

  return attrs;
}

export function clientPatchToAttributes(
  patch: ClientWideEventPatch,
): Map<string, AttributeValue> {
  const attrs = new Map<string, AttributeValue>();

  if (patch.reaction) {
    setIfDefined(attrs, "reaction.media_type", patch.reaction.media_type);
    setIfDefined(attrs, "reaction.sfw", patch.reaction.sfw);
    setIfDefined(attrs, "reaction.action", patch.reaction.action);
  }

  if (patch.media) {
    setIfDefined(attrs, "media.cache_hit", patch.media.cache_hit);
  }

  if (patch.client) {
    setIfDefined(attrs, "client.mobile", patch.client.mobile);
  }

  if (patch.upload) {
    setIfDefined(attrs, "upload.file_count", patch.upload.file_count);
    setIfDefined(attrs, "upload.uploaded_count", patch.upload.uploaded_count);
    setIfDefined(attrs, "upload.duplicate_count", patch.upload.duplicate_count);
    setIfDefined(attrs, "upload.skipped_count", patch.upload.skipped_count);
    setIfDefined(attrs, "upload.total_bytes", patch.upload.total_bytes);
    setIfDefined(attrs, "upload.sfw", patch.upload.sfw);
    setIfDefined(attrs, "upload.has_notes", patch.upload.has_notes);
  }

  if (patch.search) {
    setIfDefined(attrs, "search.query_length", patch.search.query_length);
    setIfDefined(attrs, "search.mode", patch.search.mode);
    setIfDefined(attrs, "search.result_count", patch.search.result_count);
  }

  if (patch.import) {
    setIfDefined(attrs, "import.trigger", patch.import.trigger);
    setIfDefined(attrs, "import.sfw", patch.import.sfw);
    setIfDefined(attrs, "import.has_notes", patch.import.has_notes);
    setIfDefined(attrs, "import.imported_count", patch.import.imported_count);
    setIfDefined(attrs, "import.duplicate_count", patch.import.duplicate_count);
  }

  return attrs;
}
