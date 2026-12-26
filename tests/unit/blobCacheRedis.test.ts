import { afterEach, describe, expect, it } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { BlobCacheStore } from "../../src/lib/cache/blobCacheStore.ts";
import { BunRedisCacheStore } from "../../src/lib/cache/bunRedisCacheStore.ts";
import type { CachedResponse } from "../../src/types/cache.ts";

const redisUrl = Bun.env["ISEKAI_TEST_REDIS_URL"];
const describeRedis = redisUrl ? describe : describe.skip;

const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

function makeResp(body: string): CachedResponse {
  return {
    status: 200,
    headers: { "content-type": "text/html" },
    body: Buffer.from(body),
    cachedAt: Date.now(),
    ttl: 60,
  };
}

describeRedis("BlobCacheStore - optional Redis metadata integration", () => {
  it("stores meta in Redis and cleans bodies/tags through shared metadata store", async () => {
    const prefix = `test:${Date.now()}:${Math.random().toString(16).slice(2)}:`;
    const dir = await mkdtemp(path.join(tmpdir(), "blob-cache-redis-"));
    tempDirs.push(dir);
    const baseStore = new BunRedisCacheStore(redisUrl!, 1_000_000, 60);
    await baseStore.init();
    const store = new BlobCacheStore({
      dir,
      metadata: baseStore.createBlobMetadataStore(),
      maxEntries: 100,
      maxDiskBytes: 10_000_000,
      maxBodyBytes: 1_000_000,
      defaultTtl: 60,
      cleanupIntervalMs: 60_000,
    });
    await store.init();
    try {
      const a = `${prefix}wiki/A`;
      const b = `${prefix}wiki/B`;
      const group = `${prefix}group`;
      const tag = `${prefix}tag`;
      const tag2 = `${prefix}tag2`;
      const expiredTag = `${prefix}expired`;
      await store.setCachedResponse(a, makeResp("a"), 60, { [group]: tag });
      await store.setCachedResponse(b, makeResp("b"), 60, { [group]: [tag, tag2] });

      expect((await store.listByPrefix(`${prefix}wiki/`)).sort()).toEqual([a, b].sort());
      expect((await store.listByTag(group, tag)).sort()).toEqual([a, b].sort());
      expect((await store.getCachedResponse(a))?.body.toString("utf8")).toBe("a");

      await store.setCachedResponse(a, makeResp("a2"), 60, { [group]: tag2 });
      expect(await store.listByTag(group, tag)).toEqual([b]);
      expect((await store.getCachedResponse(a))?.body.toString("utf8")).toBe("a2");

      expect(await store.deleteByTag(group, tag2)).toBe(2);
      expect(await store.listByPrefix(`${prefix}wiki/`)).toEqual([]);

      await store.setCachedResponse(a, makeResp("expire"), 1, { [group]: expiredTag });
      await Bun.sleep(1_100);
      const cleaned = await store.cleanup();
      expect(cleaned.expired).toBeGreaterThanOrEqual(1);
      expect(await store.getCachedResponse(a)).toBeNull();
      expect(await store.listByTag(group, expiredTag)).toEqual([]);
    } finally {
      await store.deleteByPrefix(prefix);
      await baseStore.close();
    }
  }, 30_000);
});
