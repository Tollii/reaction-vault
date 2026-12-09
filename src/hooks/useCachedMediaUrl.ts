import { useCallback, useEffect, useState } from "react";
import {
  getCachedObjectUrlSync,
  resolveCachedObjectUrl,
} from "../lib/mediaCache";

export interface UseCachedMediaUrlOptions {
  readonly cacheKey: string | undefined;
  readonly remoteUrl: string | null | undefined;
  readonly enabled?: boolean;
  readonly eager?: boolean;
}

export interface UseCachedMediaUrlResult {
  readonly src: string | undefined;
  readonly targetRef: (node: HTMLElement | null) => void;
}

export function useCachedMediaUrl(
  options: UseCachedMediaUrlOptions,
): UseCachedMediaUrlResult {
  const { cacheKey, remoteUrl, enabled = true, eager = false } = options;

  const syncCached =
    enabled && cacheKey ? getCachedObjectUrlSync(cacheKey) : undefined;

  const [resolvedUrl, setResolvedUrl] = useState<string | undefined>(
    syncCached,
  );

  const [inView, setInView] = useState<boolean>(eager || Boolean(syncCached));
  const [targetNode, setTargetNode] = useState<HTMLElement | null>(null);

  const targetRef = useCallback((node: HTMLElement | null) => {
    setTargetNode(node);
  }, []);

  useEffect(() => {
    if (!enabled || !cacheKey) {
      setResolvedUrl(undefined);

      return;
    }

    const immediate = getCachedObjectUrlSync(cacheKey);

    if (immediate) {
      setResolvedUrl(immediate);
      setInView(true);
    }
  }, [cacheKey, enabled]);

  useEffect(() => {
    if (!enabled || eager || inView || !targetNode) return;

    if (globalThis.IntersectionObserver === undefined) {
      setInView(true);

      return;
    }

    const observer = new globalThis.IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (entry.isIntersecting) {
            setInView(true);
            observer.disconnect();

            break;
          }
        }
      },
      { rootMargin: "320px 0px" },
    );

    observer.observe(targetNode);

    return () => observer.disconnect();
  }, [enabled, eager, inView, targetNode]);

  useEffect(() => {
    if (!enabled || !inView || !cacheKey || !remoteUrl) return;

    const existing = getCachedObjectUrlSync(cacheKey);

    if (existing) {
      setResolvedUrl(existing);

      return;
    }

    let cancelled = false;

    void resolveCachedObjectUrl({
      cacheKey,
      url: remoteUrl,
    })
      .then(({ objectUrl }) => {
        if (!cancelled) {
          setResolvedUrl(objectUrl);
        }
      })
      .catch(() => {
        if (!cancelled) {
          // Graceful fallback to direct URL if fetch/Cache API fails
          setResolvedUrl(remoteUrl);
        }
      });

    return () => {
      cancelled = true;
    };
  }, [cacheKey, enabled, inView, remoteUrl]);

  return {
    src: enabled ? (syncCached ?? resolvedUrl) : (remoteUrl ?? undefined),
    targetRef,
  };
}
