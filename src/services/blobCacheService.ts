import type { AppConfig, CacheProvider } from "../types/config.ts";
import type {
  BlobCacheCleanupStats,
  CacheTagMap,
  CachedResponse,
  CachedResponseMeta,
  ICacheStore,
  IBlobMetadataStore,
  IPageCacheStore,
} from "../types/cache.ts";
import type { CacheService } from "./cacheService.ts";
import { BlobCacheStore } from "../lib/cache/blobCacheStore.ts";
import { MemoryCacheStore } from "../lib/cache/memoryCacheStore.ts";
import { BunRedisCacheStore } from "../lib/cache/bunRedisCacheStore.ts";
import { RedisCacheStore } from "../lib/cache/redisCacheStore.ts";

interface BlobMetadataStoreOwner {
  metadata: IBlobMetadataStore;
  close: () => Promise<void>;
}

async function openOwnedStore<T extends ICacheStore>(
  store: T,
): Promise<BlobMetadataStoreOwner> {
  try {
    await store.init();
    if (!store.createBlobMetadataStore) {
      throw new Error("Cache provider does not support blob metadata storage");
    }
    return {
      metadata: store.createBlobMetadataStore(),
      close: () => store.close(),
    };
  } catch (error) {
    await store.close().catch(() => {});
    throw error;
  }
}

async function resolveMetadataStore(
  cfg: AppConfig,
  cacheService: CacheService,
): Promise<BlobMetadataStoreOwner> {
  const configured = cfg.blob_cache?.metadata_provider ?? cfg.cache.provider;
  const provider: CacheProvider = configured;

  if (provider === cfg.cache.provider) {
    const baseStore = cacheService.getStore();
    if (!baseStore.createBlobMetadataStore) {
      throw new Error(`Cache provider "${provider}" does not support blob metadata storage`);
    }
    return {
      metadata: baseStore.createBlobMetadataStore(),
      close: async () => {},
    };
  }

  switch (provider) {
    case "memory": {
      const store = new MemoryCacheStore(
        cfg.cache.max_entries,
        cfg.cache.max_body_bytes,
        cfg.cache.default_ttl,
      );
      return openOwnedStore(store);
    }
    case "bun+redis": {
      const url = cfg.cache.bun_redis?.url;
      if (!url) {
        throw new Error("blob_cache.metadata_provider=bun+redis requires cache.bun_redis.url");
      }
      const store = new BunRedisCacheStore(
        url,
        cfg.cache.max_body_bytes,
        cfg.cache.default_ttl,
      );
      return openOwnedStore(store);
    }
    case "redis": {
      const url = cfg.cache.redis?.url;
      if (!url) {
        throw new Error("blob_cache.metadata_provider=redis requires cache.redis.url");
      }
      const store = new RedisCacheStore(
        url,
        cfg.cache.max_body_bytes,
        cfg.cache.default_ttl,
      );
      return openOwnedStore(store);
    }
    default:
      throw new Error(`Unsupported blob metadata provider: ${String(provider)}`);
  }
}

/** 页面缓存服务：组合文件正文存储与元数据存储，并暴露清理入口 */
export class BlobCacheService implements IPageCacheStore {
  private store?: BlobCacheStore;
  private metadataOwner?: BlobMetadataStoreOwner;

  constructor(
    private readonly config: AppConfig,
    private readonly cacheService: CacheService,
  ) {}

  public async init(): Promise<void> {
    const blobConfig = this.config.blob_cache;
    if (!blobConfig) {
      throw new Error("blob_cache is not configured");
    }
    if (blobConfig.provider !== "fs") {
      throw new Error(`Unsupported blob_cache.provider: ${String(blobConfig.provider)}`);
    }

    let metadataOwner: BlobMetadataStoreOwner | undefined;
    try {
      metadataOwner = await resolveMetadataStore(this.config, this.cacheService);
      this.metadataOwner = metadataOwner;
      this.store = new BlobCacheStore({
        dir: blobConfig.dir,
        metadata: metadataOwner.metadata,
        maxEntries: blobConfig.max_entries ?? this.config.cache.max_entries,
        maxDiskBytes: blobConfig.max_disk_bytes,
        maxBodyBytes: this.config.cache.max_body_bytes,
        defaultTtl: this.config.cache.default_ttl,
        cleanupIntervalMs: blobConfig.cleanup_interval_ms,
        evictionPolicy: blobConfig.eviction_policy,
      });
      await this.store.init();
    } catch (error) {
      if (metadataOwner) {
        await metadataOwner.close().catch(() => {});
      }
      this.metadataOwner = undefined;
      this.store = undefined;
      throw error;
    }
  }

  private getStore(): BlobCacheStore {
    if (!this.store) {
      throw new Error("BlobCacheService is not initialized");
    }
    return this.store;
  }

  public getCachedResponseMeta(key: string): Promise<CachedResponseMeta | null> {
    return this.getStore().getCachedResponseMeta(key);
  }

  public getCachedResponse(key: string): Promise<CachedResponse | null> {
    return this.getStore().getCachedResponse(key);
  }

  public setCachedResponse(
    key: string,
    resp: CachedResponse,
    ttl?: number,
    tags?: CacheTagMap,
  ): Promise<void> {
    return this.getStore().setCachedResponse(key, resp, ttl, tags);
  }

  public deleteCachedResponse(key: string): Promise<void> {
    return this.getStore().deleteCachedResponse(key);
  }

  public delete(key: string): Promise<void> {
    return this.getStore().delete(key);
  }

  public deleteByPrefix(prefix: string): Promise<number> {
    return this.getStore().deleteByPrefix(prefix);
  }

  public deleteByTag(group: string, value: string): Promise<number> {
    return this.getStore().deleteByTag(group, value);
  }

  public listByTag(group: string, value: string): Promise<string[]> {
    return this.getStore().listByTag(group, value);
  }

  public listByPrefix(prefix: string): Promise<string[]> {
    return this.getStore().listByPrefix(prefix);
  }

  public cleanExpiredTagIndices(): Promise<number> {
    return this.getStore().cleanExpiredTagIndices();
  }

  public async cleanup(): Promise<BlobCacheCleanupStats> {
    if (!this.store) return { expired: 0, evicted: 0, orphanFiles: 0, tempFiles: 0, tagRefs: 0 };
    return this.store.cleanup();
  }

  public async close(): Promise<void> {
    const store = this.store;
    const metadataOwner = this.metadataOwner;
    this.store = undefined;
    this.metadataOwner = undefined;
    try {
      await store?.close();
    } finally {
      await metadataOwner?.close();
    }
  }
}

export interface PageCacheRuntime {
  pageCache: IPageCacheStore;
  blobCacheService?: BlobCacheService;
}

/** 创建统一页面缓存：配置了 blob_cache 时使用文件正文 + 元数据存储，否则沿用旧 cache store */
export async function createPageCache(
  cfg: AppConfig,
  cacheService: CacheService,
): Promise<PageCacheRuntime> {
  if (!cfg.blob_cache) {
    return { pageCache: cacheService.getStore() };
  }

  const blobCacheService = new BlobCacheService(cfg, cacheService);
  await blobCacheService.init();
  return { pageCache: blobCacheService, blobCacheService };
}
