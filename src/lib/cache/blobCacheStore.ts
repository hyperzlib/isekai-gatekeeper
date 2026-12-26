import type {
  BlobCacheCleanupStats,
  BlobMetaRecord,
  CacheTagMap,
  CachedResponse,
  CachedResponseMeta,
  IBlobMetadataStore,
  IPageCacheStore,
} from "../../types/cache.ts";
import { FsBlobFileStore, makeBlobId, makeBlobKeyHash, type IBlobFileStore } from "./fsBlobFileStore.ts";
import { normalizeCacheTagMap, toPublicTagMap } from "./tags.ts";

export interface BlobCacheStoreOptions {
  dir: string;
  metadata: IBlobMetadataStore;
  maxEntries: number;
  maxDiskBytes: number;
  maxBodyBytes: number;
  defaultTtl: number;
  cleanupIntervalMs?: number;
  evictionPolicy?: "oldest" | "lru";
  orphanGraceMs?: number;
  batchSize?: number;
  fileStore?: IBlobFileStore;
}

function toPublicMeta(record: BlobMetaRecord): CachedResponseMeta {
  const meta: CachedResponseMeta = {
    status: record.status,
    headers: record.headers,
    cachedAt: record.cachedAt,
    ttl: record.ttl,
  };
  const tags = toPublicTagMap(record.tags);
  if (tags) {
    meta.tags = tags;
  }
  return meta;
}

function isBusy(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const code = (error as { code?: string }).code;
  return code === "EBUSY" || code === "EPERM" || code === "EACCES";
}

/**
 * 页面缓存：正文落文件，元数据通过 IBlobMetadataStore 复用现有缓存后端。
 */
export class BlobCacheStore implements IPageCacheStore {
  private readonly files: IBlobFileStore;
  private readonly metadata: IBlobMetadataStore;
  private readonly maxEntries: number;
  private readonly maxDiskBytes: number;
  private readonly maxBodyBytes: number;
  private readonly defaultTtl: number;
  private readonly cleanupIntervalMs: number;
  private readonly orphanGraceMs: number;
  private readonly batchSize: number;
  private readonly evictionPolicy: "oldest" | "lru";

  constructor(options: BlobCacheStoreOptions) {
    this.files = options.fileStore ?? new FsBlobFileStore(options.dir);
    this.metadata = options.metadata;
    this.maxEntries = Math.max(0, Math.floor(options.maxEntries));
    this.maxDiskBytes = Math.max(0, Math.floor(options.maxDiskBytes));
    this.maxBodyBytes = Math.max(0, Math.floor(options.maxBodyBytes));
    this.defaultTtl = options.defaultTtl;
    this.cleanupIntervalMs = Math.max(1000, Math.floor(options.cleanupIntervalMs ?? 5 * 60 * 1000));
    this.orphanGraceMs = Math.max(
      60_000,
      Math.floor(options.orphanGraceMs ?? Math.max(this.cleanupIntervalMs * 2, 10 * 60 * 1000)),
    );
    this.batchSize = Math.max(1, Math.floor(options.batchSize ?? 200));
    this.evictionPolicy = options.evictionPolicy ?? "oldest";
  }

  public async init(): Promise<void> {
    await this.files.init();
  }

  public async close(): Promise<void> {
    // 文件读写不持有长期句柄；元数据 store 生命周期由创建方管理
  }

  public async getCachedResponseMeta(key: string): Promise<CachedResponseMeta | null> {
    const record = await this.metadata.get(key);
    if (!record) return null;
    if (record.expiresAt <= Date.now()) {
      await this.removeEntry(key);
      return null;
    }
    await this.touchIfLru(key, record);
    return toPublicMeta(record);
  }

  public async getCachedResponse(key: string): Promise<CachedResponse | null> {
    const record = await this.metadata.get(key);
    if (!record) return null;
    if (record.expiresAt <= Date.now()) {
      await this.removeEntry(key);
      return null;
    }

    let body: Buffer | null;
    try {
      body = await this.files.read(record.blobId);
    } catch (error) {
      console.error(`[blob-cache] Failed to read blob for ${key}:`, error);
      return null;
    }
    if (!body) {
      await this.removeEntry(key);
      return null;
    }

    await this.touchIfLru(key, record);
    return { ...toPublicMeta(record), body };
  }

  public async setCachedResponse(
    key: string,
    value: CachedResponse,
    ttl?: number,
    tags?: CacheTagMap,
  ): Promise<void> {
    const effectiveTtl = this.resolveTtl(ttl);
    const effectiveTags = normalizeCacheTagMap(tags ?? value.tags);
    const hasTags = Object.keys(effectiveTags).length > 0;
    const sizeMeta = JSON.stringify({
      status: value.status,
      headers: value.headers,
      cachedAt: value.cachedAt,
      ttl: value.ttl,
      ...(hasTags ? { tags: effectiveTags } : {}),
    });
    if (Buffer.byteLength(sizeMeta) + value.body.length > this.maxBodyBytes) return;

    const now = Date.now();
    const keyHash = makeBlobKeyHash(key);
    const blobId = makeBlobId(keyHash, now);
    const expiresAt = now + effectiveTtl * 1000;
    const record: BlobMetaRecord = {
      status: value.status,
      headers: { ...value.headers },
      cachedAt: value.cachedAt ?? now,
      ttl: value.ttl ?? effectiveTtl,
      expiresAt,
      tags: effectiveTags,
      blobId,
      blobSize: value.body.length,
      keyHash,
    };

    await this.files.write(blobId, value.body);

    const graceSec = Math.max(60, Math.ceil((this.cleanupIntervalMs * 2) / 1000));
    const metadataTtlSec = Math.max(1, Math.ceil(effectiveTtl + graceSec));
    let old: BlobMetaRecord | null;
    try {
      old = await this.metadata.put(key, record, metadataTtlSec);
    } catch (error) {
      await this.deleteBlob(blobId);
      throw error;
    }

    if (old && old.blobId !== blobId) {
      await this.deleteBlob(old.blobId);
    }

    try {
      await this.enforceCapacity();
    } catch (error) {
      console.error("[blob-cache] Capacity enforcement failed:", error);
    }
  }

  public async deleteCachedResponse(key: string): Promise<void> {
    await this.removeEntry(key);
  }

  public async delete(key: string): Promise<void> {
    await this.removeEntry(key);
  }

  public async deleteByPrefix(prefix: string): Promise<number> {
    const entries = await this.metadata.listByPrefix(prefix);
    let deleted = 0;
    for (const entry of entries) {
      const old = await this.metadata.delete(entry.key);
      if (!old) continue;
      deleted += 1;
      await this.deleteBlob(old.blobId);
    }
    return deleted;
  }

  public async deleteByTag(group: string, value: string): Promise<number> {
    const removed = await this.metadata.deleteByTag(group, value);
    for (const entry of removed) {
      await this.deleteBlob(entry.record.blobId);
    }
    return removed.length;
  }

  public async listByTag(group: string, value: string): Promise<string[]> {
    const entries = await this.metadata.listByTag(group, value);
    return entries.map((entry) => entry.key);
  }

  public async listByPrefix(prefix: string): Promise<string[]> {
    const entries = await this.metadata.listByPrefix(prefix);
    return entries.map((entry) => entry.key);
  }

  public async cleanExpiredTagIndices(): Promise<number> {
    return this.metadata.cleanupExpiredTagRefs(Date.now());
  }

  /** 执行过期清理、容量淘汰、孤儿文件与 tag 索引清理 */
  public async cleanup(): Promise<BlobCacheCleanupStats> {
    const now = Date.now();
    const stats: BlobCacheCleanupStats = {
      expired: 0,
      evicted: 0,
      orphanFiles: 0,
      tempFiles: 0,
      tagRefs: 0,
    };

    let staleMetaCandidate = false;
    const maxBatches = 50;
    for (let batch = 0; batch < maxBatches; batch += 1) {
      const candidates = await this.metadata.listExpired(now, this.batchSize);
      if (candidates.length === 0) break;
      for (const candidate of candidates) {
        if (!candidate.record) staleMetaCandidate = true;
        const removed = await this.metadata.removeIfMatch(candidate.key, candidate.blobId);
        if (removed) stats.expired += 1;
        await this.deleteBlob(candidate.blobId);
      }
    }
    if (staleMetaCandidate) {
      await this.metadata.recomputeStats();
    }

    stats.evicted = await this.evictOverLimit(false);

    const referenced = new Set(await this.metadata.listAllBlobIds());
    const cutoff = Date.now() - this.orphanGraceMs;
    const scanLimit = this.batchSize * 5;
    stats.orphanFiles = await this.files.cleanupOrphans(referenced, cutoff, scanLimit);
    stats.tempFiles = await this.files.cleanupTemp(cutoff, scanLimit);
    return stats;
  }

  private async enforceCapacity(): Promise<void> {
    await this.evictOverLimit(true);
  }

  private async evictOverLimit(limitToOneBatch: boolean): Promise<number> {
    let evicted = 0;
    const maxBatches = limitToOneBatch ? 1 : 50;
    for (let batch = 0; batch < maxBatches; batch += 1) {
      let stats = await this.metadata.getStats();
      if (!this.isOverLimit(stats)) break;

      let candidates = await this.metadata.listOldest(this.batchSize);
      if (candidates.length === 0) {
        stats = await this.metadata.recomputeStats();
        if (!this.isOverLimit(stats)) break;
        candidates = await this.metadata.listOldest(this.batchSize);
        if (candidates.length === 0) break;
      }

      let removedInBatch = 0;
      for (const candidate of candidates) {
        const removed = await this.metadata.removeIfMatch(candidate.key, candidate.blobId);
        if (removed) {
          evicted += 1;
          removedInBatch += 1;
        }
        await this.deleteBlob(candidate.blobId);
        if (!this.isOverLimit(await this.metadata.getStats())) {
          return evicted;
        }
      }
      if (removedInBatch === 0) {
        await this.metadata.recomputeStats();
      }
    }
    return evicted;
  }

  private isOverLimit(stats: { entries: number; bytes: number }): boolean {
    return (
      (this.maxEntries > 0 && stats.entries > this.maxEntries) ||
      (this.maxDiskBytes > 0 && stats.bytes > this.maxDiskBytes)
    );
  }

  private async removeEntry(key: string): Promise<BlobMetaRecord | null> {
    const old = await this.metadata.delete(key);
    if (old) {
      await this.deleteBlob(old.blobId);
    }
    return old;
  }

  private async deleteBlob(blobId: string): Promise<void> {
    try {
      await this.files.delete(blobId);
    } catch (error) {
      if (isBusy(error)) return;
      console.error(`[blob-cache] Failed to delete blob ${blobId}:`, error);
    }
  }

  private async touchIfLru(key: string, record: BlobMetaRecord): Promise<void> {
    if (this.evictionPolicy !== "lru") return;
    const now = Date.now();
    if (record.accessedAt !== undefined && now - record.accessedAt < 1000) return;
    try {
      await this.metadata.touch(key, now);
    } catch (error) {
      console.error(`[blob-cache] Failed to touch ${key}:`, error);
    }
  }

  private resolveTtl(ttl?: number): number {
    const effectiveTtl = ttl ?? this.defaultTtl;
    return effectiveTtl > 0 ? effectiveTtl : this.defaultTtl;
  }

  public getEvictionPolicy(): "oldest" | "lru" {
    return this.evictionPolicy;
  }
}
