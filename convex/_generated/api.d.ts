/* eslint-disable */
/**
 * Generated `api` utility.
 *
 * THIS CODE IS AUTOMATICALLY GENERATED.
 *
 * To regenerate, run `npx convex dev`.
 * @module
 */

import type {
  ApiFromModules,
  FilterApi,
  FunctionReference,
} from "convex/server";
import type * as ai from "../ai.js";
import type * as aiProvider from "../aiProvider.js";
import type * as auth from "../auth.js";
import type * as http from "../http.js";
import type * as importer from "../importer.js";
import type * as reactions from "../reactions.js";
import type * as settings from "../settings.js";

declare const fullApi: ApiFromModules<{
  ai: typeof ai;
  aiProvider: typeof aiProvider;
  auth: typeof auth;
  http: typeof http;
  importer: typeof importer;
  reactions: typeof reactions;
  settings: typeof settings;
}>;
export declare const api: FilterApi<
  typeof fullApi,
  FunctionReference<any, "public">
>;
export declare const internal: FilterApi<
  typeof fullApi,
  FunctionReference<any, "internal">
>;
