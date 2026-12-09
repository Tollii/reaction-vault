import { useCallback, useEffect, useState } from "react";
import {
  acquireCachedObjectUrl,
  getCachedObjectUrlSync,
  type ObjectUrlLease,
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

interface ResolvedMediaState {
  readonly key: string;
  readonly url: string;
}

export function useCachedMediaUrl(
  options: UseCachedMediaUrlOptions,
): UseCachedMediaUrlResult {
  const { cacheKey, remoteUrl, enabled = true, eager = false } = options;

  const syncCached =
    enabled && cacheKey ? getCachedObjectUrlSync(cacheKey) : undefined;

  const [resolved, setResolved] = useState<ResolvedMediaState | null>(() =>
    cacheKey && syncCached ? { key: cacheKey, url: syncCached } : null,
  );

  const [inView, setInView] = useState<boolean>(eager || Boolean(syncCached));
  const [targetNode, setTargetNode] = useState<HTMLElement | null>(null);

  const targetRef = useCallback((node: HTMLElement | null) => {
    setTargetNode(node);
  }, []);

  // Reset resolved state and visibility cleanly whenever cacheKey/remoteUrl changes
  useEffect(() => {
    if (!enabled || !cacheKey || !remoteUrl) {
      setResolved(null);
      setInView(eager);

      return;
    }

    const immediate = getCachedObjectUrlSync(cacheKey);

    if (immediate) {
      setResolved({ key: cacheKey, url: immediate });
      setInView(true);
    } else {
      setResolved(null);
      setInView(eager);
    }
  }, [cacheKey, remoteUrl, enabled, eager]);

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

    let cancelled = false;
    let lease: ObjectUrlLease | null = null;

    void acquireCachedObjectUrl({
      cacheKey,
      url: remoteUrl,
    })
      .then((acquired) => {
        if (cancelled) {
          acquired.release();

          return;
        }

        lease = acquired;
        setResolved({ key: cacheKey, url: acquired.objectUrl });
      })
      .catch(() => {
        if (!cancelled) {
          // Graceful fallback to direct URL if fetch/Cache API fails
          setResolved({ key: cacheKey, url: remoteUrl });
        }
      });

    return () => {
      cancelled = true;
      lease?.release();
    };
  }, [cacheKey, enabled, inView, remoteUrl]);

  if (!enabled) {
    return { src: remoteUrl ?? undefined, targetRef };
  }

  if (!remoteUrl) {
    return { src: undefined, targetRef };
  }

  if (!cacheKey) {
    return { src: remoteUrl, targetRef };
  }

  const matchedResolved =
    resolved && resolved.key === cacheKey ? resolved.url : undefined;

  return {
    src: syncCached ?? matchedResolved,
    targetRef,
  };
}
