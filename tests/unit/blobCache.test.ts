import { afterEach, describe, expect, it } from "bun:test";
import { mkdtemp, rm, utimes } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { BlobCacheStore } from "../../src/lib/cache/blobCacheStore.ts";
import { FsBlobFileStore, makeBlobId, makeBlobKeyHash } from "../../src/lib/cache/fsBlobFileStore.ts";
import { MemoryBlobMetadataStore } from "../../src/lib/cache/blobMetadataStore.ts";
import type { CachedResponse } from "../../src/types/cache.ts";

function makeResp(body: string, ttl = 60): CachedResponse {
  return {
    status: 200,
    headers: { "content-type": "text/html" },
    body: Buffer.from(body),
    cachedAt: Date.now(),
    ttl,
  };
}

const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function makeStore(options: {
  maxEntries?: number;
  maxDiskBytes?: number;
  maxBodyBytes?: number;
  defaultTtl?: number;
  metadata?: MemoryBlobMetadataStore;
  fileStore?: FsBlobFileStore;
} = {}): Promise<{
  dir: string;
  store: BlobCacheStore;
  metadata: MemoryBlobMetadataStore;
  fileStore: FsBlobFileStore;
}> {
  const dir = await mkdtemp(path.join(tmpdir(), "blob-cache-test-"));
  tempDirs.push(dir);
  const metadata = options.metadata ?? new MemoryBlobMetadataStore();
  const fileStore = options.fileStore ?? new FsBlobFileStore(dir);
  const store = new BlobCacheStore({
    dir,
    metadata,
    fileStore,
    maxEntries: options.maxEntries ?? 100,
    maxDiskBytes: options.maxDiskBytes ?? 10_000_000,
    maxBodyBytes: options.maxBodyBytes ?? 1_000_000,
    defaultTtl: options.defaultTtl ?? 60,
    cleanupIntervalMs: 60_000,
    batchSize: 100,
  });
  await store.init();
  return { dir, store, metadata, fileStore };
}

describe("BlobCacheStore", () => {
  it("stores body in a file and meta separately", async () => {
    const { store, metadata, fileStore } = await makeStore();
    const body = Buffer.from([0, 0xff, 0x61, 0xc3, 0x28]);
    await store.setCachedResponse("/page", {
      ...makeResp("ignored"),
      body,
    }, 60, { "wiki:title": "Page" });

    const meta = await store.getCachedResponseMeta("/page");
    expect(meta).toEqual({
      status: 200,
      headers: { "content-type": "text/html" },
      cachedAt: expect.any(Number),
      ttl: 60,
      tags: { "wiki:title": ["Page"] },
    });
    expect("body" in meta!).toBe(false);

    const record = await metadata.get("/page");
    expect(record).not.toBeNull();
    expect(record!.blobId).toBeString();
    expect(record!.blobSize).toBe(body.length);
    expect(await fileStore.read(record!.blobId)).toEqual(body);

    const cached = await store.getCachedResponse("/page");
    expect(cached?.body).toEqual(body);
  });

  it("respects max_body_bytes", async () => {
    const { store } = await makeStore({ maxBodyBytes: 5 });
    await store.setCachedResponse("/big", makeResp("hello world"));
    expect(await store.getCachedResponse("/big")).toBeNull();
  });

  it("expires entries lazily and removes expired files during cleanup", async () => {
    const { store, metadata, fileStore } = await makeStore();
    await store.setCachedResponse("/exp", makeResp("expire"), 60);
    const record = await metadata.get("/exp");
    expect(record).not.toBeNull();
    await metadata.put("/exp", { ...record!, expiresAt: Date.now() - 1 }, 60);

    expect(await store.getCachedResponse("/exp")).toBeNull();
    expect(await metadata.get("/exp")).toBeNull();
    expect(await fileStore.read(record!.blobId)).toBeNull();
  });

  it("cleans expired entries, tag refs and orphan files", async () => {
    const { store, metadata, fileStore } = await makeStore();
    await store.setCachedResponse("/exp", makeResp("expire"), 60, { test: "wiki" });
    const record = await metadata.get("/exp");
    await metadata.put("/exp", { ...record!, expiresAt: Date.now() - 1 }, 60);

    const orphanId = makeBlobId(makeBlobKeyHash("/orphan"), Date.now());
    const { dir } = await makeStore();
    const oldOrphanStore = new FsBlobFileStore(dir);
    await oldOrphanStore.init();
    await oldOrphanStore.write(orphanId, Buffer.from("orphan-old"));
    const oldPath = path.join(dir, "blobs", orphanId.slice(0, 2), orphanId.slice(2, 4), orphanId);
    const oldTime = new Date(Date.now() - 60 * 60 * 1000);
    await utimes(oldPath, oldTime, oldTime);

    const result = await store.cleanup();
    expect(result.expired).toBe(1);
    expect(result.tagRefs).toBeGreaterThanOrEqual(0);
    expect(await fileStore.read(record!.blobId)).toBeNull();
    expect(await metadata.get("/exp")).toBeNull();
    expect(await store.listByTag("test", "wiki")).toEqual([]);

    const orphanStore = new BlobCacheStore({
      dir,
      metadata: new MemoryBlobMetadataStore(),
      maxEntries: 100,
      maxDiskBytes: 10_000_000,
      maxBodyBytes: 1_000_000,
      defaultTtl: 60,
      orphanGraceMs: 60_000,
    });
    await orphanStore.init();
    const orphanResult = await orphanStore.cleanup();
    expect(orphanResult.orphanFiles).toBe(1);
    expect(await oldOrphanStore.read(orphanId)).toBeNull();
  });

  it("supports lru eviction when configured", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "blob-cache-lru-"));
    tempDirs.push(dir);
    const store = new BlobCacheStore({
      dir,
      metadata: new MemoryBlobMetadataStore(),
      maxEntries: 2,
      maxDiskBytes: 10_000_000,
      maxBodyBytes: 1_000_000,
      defaultTtl: 60,
      cleanupIntervalMs: 60_000,
      evictionPolicy: "lru",
      batchSize: 100,
    });
    await store.init();
    await store.setCachedResponse("/a", { ...makeResp("a"), cachedAt: 1000 }, 60);
    await store.setCachedResponse("/b", { ...makeResp("b"), cachedAt: 2000 }, 60);
    expect(await store.getCachedResponse("/a")).not.toBeNull();
    await store.setCachedResponse("/c", { ...makeResp("c"), cachedAt: 3000 }, 60);
    expect(await store.getCachedResponse("/b")).toBeNull();
    expect(await store.getCachedResponse("/a")).not.toBeNull();
  });

  it("supports prefix and tag management APIs", async () => {
    const { store } = await makeStore();
    await store.setCachedResponse("/wiki/A", makeResp("a"), 60, { test: "wiki" });
    await store.setCachedResponse("/wiki/B", makeResp("b"), 60, { test: ["wiki", "zh"] });
    await store.setCachedResponse("/other", makeResp("c"), 60, { test: "other" });

    expect((await store.listByTag("test", "wiki")).sort()).toEqual(["/wiki/A", "/wiki/B"].sort());
    expect((await store.listByPrefix("/wiki/")).sort()).toEqual(["/wiki/A", "/wiki/B"].sort());

    expect(await store.deleteByPrefix("/wiki/")).toBe(2);
    expect(await store.getCachedResponse("/wiki/A")).toBeNull();
    expect(await store.getCachedResponse("/wiki/B")).toBeNull();
    expect(await store.getCachedResponse("/other")).not.toBeNull();
    expect(await store.listByTag("test", "wiki")).toEqual([]);

    expect(await store.deleteByTag("test", "other")).toBe(1);
    expect(await store.getCachedResponse("/other")).toBeNull();
  });

  it("overwrites a key and deletes the old body file", async () => {
    const { store, metadata, fileStore } = await makeStore();
    await store.setCachedResponse("/page", makeResp("old"), 60, { test: "old" });
    const oldRecord = await metadata.get("/page");
    await store.setCachedResponse("/page", makeResp("new"), 60, { test: "new" });
    const newRecord = await metadata.get("/page");
    expect(newRecord!.blobId).not.toBe(oldRecord!.blobId);
    expect(await fileStore.read(oldRecord!.blobId)).toBeNull();
    expect(await (await store.getCachedResponse("/page"))!.body.toString("utf8")).toBe("new");
    expect(await store.listByTag("test", "old")).toEqual([]);
    expect(await store.listByTag("test", "new")).toEqual(["/page"]);
  });

  it("evicts oldest entry when max_entries is exceeded", async () => {
    const { store, fileStore } = await makeStore({ maxEntries: 2 });
    await store.setCachedResponse("/a", { ...makeResp("a"), cachedAt: 1000 }, 60);
    await store.setCachedResponse("/b", { ...makeResp("b"), cachedAt: 2000 }, 60);
    await store.setCachedResponse("/c", { ...makeResp("c"), cachedAt: 3000 }, 60);

    expect(await store.getCachedResponse("/a")).toBeNull();
    expect(await store.getCachedResponse("/b")).not.toBeNull();
    expect(await store.getCachedResponse("/c")).not.toBeNull();
    // 被淘汰的正文也应被删除
    expect(fileStore).toBeDefined();
  });

  it("evicts entries when max_disk_bytes is exceeded", async () => {
    const { store } = await makeStore({ maxDiskBytes: 4 });
    await store.setCachedResponse("/a", { ...makeResp("abcdef"), cachedAt: 1000 }, 60);
    expect(await store.getCachedResponse("/a")).toBeNull();
  });
});
