/** 缓存 tag 映射：group -> 单个值或值数组 */
export type CacheTagMap = Record<string, string | string[]>;

/** 内部规范化后的 tag 映射：group -> 去重后的值数组 */
export type NormalizedCacheTagMap = Record<string, string[]>;

/** 缓存条目结构 */
export interface CachedResponseMeta {
  status: number;
  headers: Record<string, string | string[]>;
  cachedAt: number;
  ttl: number;
  tags?: CacheTagMap;
}

export interface CachedResponse extends CachedResponseMeta {
  body: Buffer;
}

/** 页面缓存正文与元数据分离后的元数据记录 */
export interface BlobMetaRecord {
  status: number;
  headers: Record<string, string | string[]>;
  cachedAt: number;
  ttl: number;
  expiresAt: number;
  tags: NormalizedCacheTagMap;
  blobId: string;
  blobSize: number;
  keyHash: string;
  /** LRU 淘汰时记录的最近访问时间，仅内存元数据适配器需要 */
  accessedAt?: number;
}

export interface StoredBlobMeta {
  key: string;
  record: BlobMetaRecord;
}

export interface BlobMetaCandidate {
  key: string;
  blobId: string;
  record: BlobMetaRecord | null;
}

export interface BlobMetaStats {
  entries: number;
  bytes: number;
}

export interface BlobCacheCleanupStats {
  expired: number;
  evicted: number;
  orphanFiles: number;
  tempFiles: number;
  tagRefs: number;
}

/**
 * 页面缓存元数据存储接口。
 * 由现有 memory / bun+redis / redis store 复用原连接或内存实例实现。
 */
export interface IBlobMetadataStore {
  get(key: string): Promise<BlobMetaRecord | null>;
  /** 更新最近访问时间，供 LRU 淘汰排序使用 */
  touch(key: string, accessedAt: number): Promise<void>;
  put(key: string, record: BlobMetaRecord, ttlSec: number): Promise<BlobMetaRecord | null>;
  delete(key: string): Promise<BlobMetaRecord | null>;
  listByPrefix(prefix: string): Promise<StoredBlobMeta[]>;
  listByTag(group: string, value: string): Promise<StoredBlobMeta[]>;
  deleteByTag(group: string, value: string): Promise<StoredBlobMeta[]>;
  listExpired(now: number, limit: number): Promise<BlobMetaCandidate[]>;
  listOldest(limit: number): Promise<BlobMetaCandidate[]>;
  removeIfMatch(key: string, blobId: string): Promise<BlobMetaRecord | null>;
  listAllBlobIds(): Promise<string[]>;
  getStats(): Promise<BlobMetaStats>;
  recomputeStats(): Promise<BlobMetaStats>;
  cleanupExpiredTagRefs(now: number): Promise<number>;
  close?(): Promise<void>;
}

/** 页面缓存存储接口，供 ProxyService、缓存管理 API 和清理任务使用 */
export interface IPageCacheStore {
  getCachedResponseMeta(key: string): Promise<CachedResponseMeta | null>;
  getCachedResponse(key: string): Promise<CachedResponse | null>;
  setCachedResponse(
    key: string,
    resp: CachedResponse,
    ttl?: number,
    tags?: CacheTagMap,
  ): Promise<void>;
  deleteCachedResponse(key: string): Promise<void>;
  delete(key: string): Promise<void>;
  deleteByPrefix(prefix: string): Promise<number>;
  deleteByTag(group: string, value: string): Promise<number>;
  listByTag(group: string, value: string): Promise<string[]>;
  listByPrefix(prefix: string): Promise<string[]>;
  cleanExpiredTagIndices(): Promise<number>;
  close(): Promise<void>;
}

export interface ConsumeRateLimitOptions {
  key: string;
  windowSec: number;
  maxRequests: number;
  cost: number;
  now: number;
}

export interface ConsumeRateLimitResult {
  current: number;
  limited: boolean;
  remaining: number;
  resetAt: number;
  firstLimitedInWindow: boolean;
}

export interface ICacheStore {
  init(): Promise<void>;
  close(): Promise<void>;
  get<T>(key: string): Promise<T | null>;
  set<T>(key: string, resp: T, ttl?: number, tags?: CacheTagMap): Promise<void>;
  getCachedResponseMeta(key: string): Promise<CachedResponseMeta | null>;
  getCachedResponse(key: string): Promise<CachedResponse | null>;
  setCachedResponse(key: string, resp: CachedResponse, ttl?: number, tags?: CacheTagMap): Promise<void>;
  deleteCachedResponse(key: string): Promise<void>;
  consumeRateLimit(options: ConsumeRateLimitOptions): Promise<ConsumeRateLimitResult>;
  delete(key: string): Promise<void>;
  deleteByPrefix(prefix: string): Promise<number>;
  deleteByTag(group: string, value: string): Promise<number>;
  listByTag(group: string, value: string): Promise<string[]>;
  listByPrefix(prefix: string): Promise<string[]>;
  cleanExpiredTagIndices(): Promise<number>;
  /** 页面缓存元数据适配器；由现有 store 复用自身连接或内存状态创建 */
  createBlobMetadataStore?(): IBlobMetadataStore;
}

/** 页面缓存键 */
export type CacheKeyModeType = "path" | "path+query";
