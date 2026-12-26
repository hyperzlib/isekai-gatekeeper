import { afterEach, describe, expect, it } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { AppConfig } from "../../src/types/config.ts";
import baseConfig from "../config.ts";
import { CacheService } from "../../src/services/cacheService.ts";
import { BlobCacheService, createPageCache } from "../../src/services/blobCacheService.ts";
import { createRuntime } from "../../src/runtime.ts";
import { createApiApp } from "../../src/app.ts";

const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function withBlobConfig(): Promise<{ config: AppConfig; dir: string }> {
  const dir = await mkdtemp(path.join(tmpdir(), "blob-cache-service-test-"));
  tempDirs.push(dir);
  return {
    dir,
    config: {
      ...baseConfig,
      cache: { ...baseConfig.cache, provider: "memory" },
      blob_cache: {
        provider: "fs",
        dir,
        max_disk_bytes: 1024 * 1024,
        max_entries: 16,
        cleanup_interval_ms: 60_000,
      },
    },
  };
}

describe("BlobCacheService", () => {
  it("creates a page cache backed by files and keeps rate limits in base cache", async () => {
    const { config } = await withBlobConfig();
    const cacheService = new CacheService(config);
    await cacheService.init();
    const runtime = await createPageCache(config, cacheService);
    expect(runtime.pageCache).toBeInstanceOf(BlobCacheService);
    expect(runtime.blobCacheService).toBeInstanceOf(BlobCacheService);

    await runtime.pageCache.setCachedResponse("/page", {
      status: 200,
      headers: { "content-type": "text/html" },
      body: Buffer.from("hello"),
      cachedAt: Date.now(),
      ttl: 60,
    }, 60, { test: "wiki" });

    expect(await runtime.pageCache.listByTag("test", "wiki")).toEqual(["/page"]);
    expect((await runtime.pageCache.getCachedResponse("/page"))?.body.toString()).toBe("hello");

    const limit = await cacheService.consumeRateLimit({
      key: "rate_limit:ip:127.0.0.1:60",
      windowSec: 60,
      maxRequests: 10,
      cost: 1,
      now: Date.now(),
    });
    expect(limit.limited).toBe(false);
    expect(await cacheService.get("rate_limit:ip:127.0.0.1:60")).not.toBeNull();

    await runtime.blobCacheService!.close();
    await cacheService.close();
  });

  it("manages tag caches through structured tag API", async () => {
    const { config } = await withBlobConfig();
    const runtime = await createRuntime(config, false);
    try {
      const key = "page_cache:test:/wiki/Index";
      await runtime.services.pageCache.setCachedResponse(key, {
        status: 200,
        headers: { "content-type": "text/html" },
        body: Buffer.from("page"),
        cachedAt: Date.now(),
        ttl: 60,
      }, 60, { "wiki:title": "Index" });
      const app = await createApiApp(config, runtime.services);
      const headers = { "content-type": "application/json", "x-api-key": "test-api-key" };

      const listResp = await app.request("/api/v1/list_cached_pages", {
        method: "POST",
        headers,
        body: JSON.stringify({ tag: { "wiki:title": "Index" } }),
      });
      expect(listResp.status).toBe(200);
      expect(await listResp.json()).toEqual({ keys: [key] });

      const deleteResp = await app.request("/api/v1/delete_cache", {
        method: "POST",
        headers,
        body: JSON.stringify({ tag: { "wiki:title": "Index" } }),
      });
      expect(deleteResp.status).toBe(200);
      expect(await deleteResp.json()).toEqual({ deleted: 1 });
      expect(await runtime.services.pageCache.getCachedResponse(key)).toBeNull();

      const invalidResp = await app.request("/api/v1/delete_cache", {
        method: "POST",
        headers,
        body: JSON.stringify({ tag: "wiki:title:Index" }),
      });
      expect(invalidResp.status).toBe(400);

      const multiKey = "page_cache:test:/wiki/Other";
      await runtime.services.pageCache.setCachedResponse(multiKey, {
        status: 200,
        headers: { "content-type": "text/html" },
        body: Buffer.from("other"),
        cachedAt: Date.now(),
        ttl: 60,
      }, 60, { "wiki:title": ["Index", "Other"], "wiki:category": "Characters" });
      const multiDeleteResp = await app.request("/api/v1/delete_cache", {
        method: "POST",
        headers,
        body: JSON.stringify({
          tag: {
            "wiki:title": "Index",
            "wiki:category": "Characters",
          },
        }),
      });
      expect(multiDeleteResp.status).toBe(200);
      expect(await multiDeleteResp.json()).toEqual({ deleted: 1 });
      expect(await runtime.services.pageCache.getCachedResponse(multiKey)).toBeNull();
    } finally {
      await runtime.close();
    }
  });

  it("is wired into runtime services only when blob_cache is configured", async () => {
    const { config } = await withBlobConfig();
    const runtime = await createRuntime(config, false);
    try {
      expect(runtime.services.pageCache).toBeInstanceOf(BlobCacheService);
      expect(runtime.services.blobCacheService).toBeInstanceOf(BlobCacheService);
    } finally {
      await runtime.close();
    }
  });
});
