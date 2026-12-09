import { ConvexReactClient } from "convex/react";

const convexUrl = import.meta.env.VITE_CONVEX_URL as string | undefined;

export const isConvexUrlConfigured = Boolean(convexUrl && convexUrl.trim());

export const convex = isConvexUrlConfigured
  ? new ConvexReactClient(convexUrl!.trim())
  : null;
