import { describe, expect, it } from "vitest";
import {
  acquireCachedObjectUrl,
  buildMediaCacheUrl,
  clearMediaCache,
  evictCachedMedia,
  fetchCachedMediaBlob,
  getCachedObjectUrlSync,
  type MediaCacheStore,
} from "../src/lib/mediaCache";

class InMemoryMediaCache implements MediaCacheStore {
  private readonly entries = new Map<string, Response>();
  public failPut = false;

  async match(request: string): Promise<Response | undefined> {
    const found = this.entries.get(request);

    return found ? found.clone() : undefined;
  }

  async put(request: string, response: Response): Promise<void> {
    if (this.failPut) {
      throw new Error("QuotaExceededError");
    }

    this.entries.set(request, response.clone());
  }

  async delete(request: string): Promise<boolean> {
    return this.entries.delete(request);
  }

  async keys(): Promise<ReadonlyArray<{ readonly url: string }>> {
    return Array.from(this.entries.keys()).map((url) => ({ url }));
  }

  get size(): number {
    return this.entries.size;
  }
}

describe("Client media cache (src/lib/mediaCache)", () => {
  it("builds deterministic encoded cache URLs independent of remote query strings", () => {
    expect(
      buildMediaCacheUrl("u/abc/cat gif+1.gif", "https://vault.example"),
    ).toBe(
      "https://vault.example/__media_cache__/u%2Fabc%2Fcat%20gif%2B1.gif",
    );
  });

  it("caches fetched blobs by immutable key and serves subsequent reads without network calls", async () => {
    const store = new InMemoryMediaCache();
    let fetchCount = 0;

    const fetcher = async (): Promise<Response> => {
      fetchCount++;

      return new Response("GIF89a-payload", {
        status: 200,
        headers: { "content-type": "image/gif" },
      });
    };

    const first = await fetchCachedMediaBlob({
      cacheKey: "storage_123",
      url: "https://convex.example/file?token=first",
      cache: store,
      fetcher,
      origin: "https://vault.example",
    });

    expect(first.cacheHit).toBe(false);
    expect(await first.blob.text()).toBe("GIF89a-payload");
    expect(fetchCount).toBe(1);
    expect(store.size).toBe(1);

    // Even when the remote URL changes, the same immutable cacheKey hits local cache
    const second = await fetchCachedMediaBlob({
      cacheKey: "storage_123",
      url: "https://convex.example/file?token=rotated",
      cache: store,
      fetcher,
      origin: "https://vault.example",
    });

    expect(second.cacheHit).toBe(true);
    expect(await second.blob.text()).toBe("GIF89a-payload");
    expect(fetchCount).toBe(1);
  });

  it("enforces maxEntries cap by evicting oldest CacheStorage entries", async () => {
    const store = new InMemoryMediaCache();

    const fetcher = async (url: string): Promise<Response> =>
      new Response(url, { status: 200 });

    for (const key of ["k1", "k2", "k3"]) {
      await fetchCachedMediaBlob({
        cacheKey: key,
        url: `https://convex.example/${key}`,
        cache: store,
        fetcher,
        origin: "https://vault.example",
        maxEntries: 2,
      });
    }

    expect(store.size).toBe(2);
    expect(
      await store.match(buildMediaCacheUrl("k1", "https://vault.example")),
    ).toBeUndefined();
    expect(
      await store.match(buildMediaCacheUrl("k3", "https://vault.example")),
    ).toBeDefined();
  });

  it("gracefully serves fetched media when CacheStorage rejects writes or is unavailable", async () => {
    const store = new InMemoryMediaCache();
    store.failPut = true;

    const fetcher = async (): Promise<Response> =>
      new Response("png-bytes", {
        status: 200,
        headers: { "content-type": "image/png" },
      });

    const quotaRes = await fetchCachedMediaBlob({
      cacheKey: "storage_quota",
      url: "https://convex.example/quota.png",
      cache: store,
      fetcher,
      origin: "https://vault.example",
    });

    expect(quotaRes.cacheHit).toBe(false);
    expect(await quotaRes.blob.text()).toBe("png-bytes");

    const noCacheRes = await fetchCachedMediaBlob({
      cacheKey: "storage_nocache",
      url: "https://convex.example/nocache.png",
      cache: null,
      fetcher,
      origin: "https://vault.example",
    });

    expect(noCacheRes.cacheHit).toBe(false);
    expect(await noCacheRes.blob.text()).toBe("png-bytes");
  });

  it("ref-counts object URLs and prunes unreferenced warm entries beyond maxWarmObjectUrls", async () => {
    await clearMediaCache();
    const store = new InMemoryMediaCache();

    const fetcher = async (url: string): Promise<Response> =>
      new Response(url, { status: 200 });

    const leaseA = await acquireCachedObjectUrl({
      cacheKey: "lru_a",
      url: "https://convex.example/a",
      cache: store,
      fetcher,
      origin: "https://vault.example",
      maxWarmObjectUrls: 1,
    });

    const leaseB = await acquireCachedObjectUrl({
      cacheKey: "lru_b",
      url: "https://convex.example/b",
      cache: store,
      fetcher,
      origin: "https://vault.example",
      maxWarmObjectUrls: 1,
    });

    // Both referenced: neither is evicted
    expect(getCachedObjectUrlSync("lru_a")).toBe(leaseA.objectUrl);
    expect(getCachedObjectUrlSync("lru_b")).toBe(leaseB.objectUrl);

    // Release A -> stays warm (queue size = 1)
    leaseA.release();
    expect(getCachedObjectUrlSync("lru_a")).toBe(leaseA.objectUrl);

    // Release B -> warm queue exceeds 1, so oldest unreferenced (A) is evicted
    leaseB.release();
    expect(getCachedObjectUrlSync("lru_a")).toBeUndefined();
    expect(getCachedObjectUrlSync("lru_b")).toBe(leaseB.objectUrl);

    await clearMediaCache();
    expect(getCachedObjectUrlSync("lru_b")).toBeUndefined();
  });

  it("evicts cached media cleanly when a reaction is deleted", async () => {
    const store = new InMemoryMediaCache();

    const fetcher = async (): Promise<Response> =>
      new Response("bye", { status: 200 });

    await fetchCachedMediaBlob({
      cacheKey: "storage_delete_me",
      url: "https://convex.example/delete.gif",
      cache: store,
      fetcher,
      origin: "https://vault.example",
    });

    expect(store.size).toBe(1);
    await evictCachedMedia("storage_delete_me", store, "https://vault.example");
    expect(store.size).toBe(0);
  });
});
