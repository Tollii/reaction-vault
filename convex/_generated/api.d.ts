/* eslint-disable */
/**
 * Generated `api` utility.
 *
 * THIS CODE IS AUTOMATICALLY GENERATED.
 *
 * To regenerate, run `npx convex dev`.
 * @module
 */

import type * as ai from "../ai.js";
import type * as aiProvider from "../aiProvider.js";
import type * as auth from "../auth.js";
import type * as domain_importer from "../domain/importer.js";
import type * as domain_ingest from "../domain/ingest.js";
import type * as domain_reactions from "../domain/reactions.js";
import type * as domain_result from "../domain/result.js";
import type * as domain_storage from "../domain/storage.js";
import type * as gifThumbnailNode from "../gifThumbnailNode.js";
import type * as http from "../http.js";
import type * as importer from "../importer.js";
import type * as naming from "../naming.js";
import type * as r2 from "../r2.js";
import type * as reactions from "../reactions.js";
import type * as settings from "../settings.js";
import type * as telemetry_edge from "../telemetry/edge.js";
import type * as telemetry_events from "../telemetry/events.js";
import type * as telemetry_otlpConfig from "../telemetry/otlpConfig.js";
import type * as telemetry_sdk from "../telemetry/sdk.js";
import type * as telemetry_tracing from "../telemetry/tracing.js";
import type * as telemetry_wideEvent from "../telemetry/wideEvent.js";

import type {
  ApiFromModules,
  FilterApi,
  FunctionReference,
} from "convex/server";

declare const fullApi: ApiFromModules<{
  ai: typeof ai;
  aiProvider: typeof aiProvider;
  auth: typeof auth;
  "domain/importer": typeof domain_importer;
  "domain/ingest": typeof domain_ingest;
  "domain/reactions": typeof domain_reactions;
  "domain/result": typeof domain_result;
  "domain/storage": typeof domain_storage;
  gifThumbnailNode: typeof gifThumbnailNode;
  http: typeof http;
  importer: typeof importer;
  naming: typeof naming;
  r2: typeof r2;
  reactions: typeof reactions;
  settings: typeof settings;
  "telemetry/edge": typeof telemetry_edge;
  "telemetry/events": typeof telemetry_events;
  "telemetry/otlpConfig": typeof telemetry_otlpConfig;
  "telemetry/sdk": typeof telemetry_sdk;
  "telemetry/tracing": typeof telemetry_tracing;
  "telemetry/wideEvent": typeof telemetry_wideEvent;
}>;

/**
 * A utility for referencing Convex functions in your app's public API.
 *
 * Usage:
 * ```js
 * const myFunctionReference = api.myModule.myFunction;
 * ```
 */
export declare const api: FilterApi<
  typeof fullApi,
  FunctionReference<any, "public">
>;

/**
 * A utility for referencing Convex functions in your app's internal API.
 *
 * Usage:
 * ```js
 * const myFunctionReference = internal.myModule.myFunction;
 * ```
 */
export declare const internal: FilterApi<
  typeof fullApi,
  FunctionReference<any, "internal">
>;

export declare const components: {};
