import {
  CacheTagMap,
  CachedResponse,
  CachedResponseMeta,
  ConsumeRateLimitOptions,
  ConsumeRateLimitResult,
  ICacheStore,
} from "../types/cache.ts";
import type { AppConfig, CacheConfig } from "../types/config.ts";

export type { CachedResponse };

export class CacheService {
  readonly cacheConfig: CacheConfig;
  private store!: ICacheStore;

  constructor(cfg: AppConfig) {
    this.cacheConfig = cfg.cache;
  }

  public async init() {
    console.log("[cache] Initializing cache service with provider:", this.cacheConfig.provider);
    switch (this.cacheConfig.provider) {
      case "memory":
        const { MemoryCacheStore } = await import("../lib/cache/memoryCacheStore.ts");
        this.store = new MemoryCacheStore(
          this.cacheConfig.max_entries,
          this.cacheConfig.max_body_bytes,
          this.cacheConfig.default_ttl
        );
        await this.store.init();
        break;
      case "bun+redis":
        if (!this.cacheConfig.bun_redis?.url) {
          throw new Error("Bun Redis cache provider requires cache.bun_redis.url configuration");
        }

        const { BunRedisCacheStore } = await import("../lib/cache/bunRedisCacheStore.ts");
        this.store = new BunRedisCacheStore(
          this.cacheConfig.bun_redis.url,
          this.cacheConfig.max_body_bytes,
          this.cacheConfig.default_ttl
        );
        await this.store.init();
        break;
      case "redis":
        if (!this.cacheConfig.redis?.url) {
          throw new Error("Redis cache provider requires cache.redis.url configuration");
        }

        const { RedisCacheStore } = await import("../lib/cache/redisCacheStore.ts");
        this.store = new RedisCacheStore(
          this.cacheConfig.redis.url,
          this.cacheConfig.max_body_bytes,
          this.cacheConfig.default_ttl
        );
        await this.store.init();
        break;
      default:
        throw new Error(`Unsupported cache provider: ${this.cacheConfig.provider}`);
    }
  }

  public async close(): Promise<void> {
    if (this.store) {
      await this.store.close();
    }
  }

  /** 返回底层 cache store，供页面缓存复用元数据实例 */
  public getStore() {
    return this.store;
  }

  public get<T>(key: string): Promise<T | null> {
    return this.store.get<T>(key);
  }

  public set<T>(key: string, resp: T, ttl?: number, tags?: CacheTagMap): Promise<void> {
    return this.store.set<T>(key, resp, ttl, tags);
  }

  public getCachedResponseMeta(key: string): Promise<CachedResponseMeta | null> {
    return this.store.getCachedResponseMeta(key);
  }

  public getCachedResponse(key: string): Promise<CachedResponse | null> {
    return this.store.getCachedResponse(key);
  }

  public setCachedResponse(key: string, resp: CachedResponse, ttl?: number, tags?: CacheTagMap): Promise<void> {
    return this.store.setCachedResponse(key, resp, ttl, tags);
  }

  public deleteCachedResponse(key: string): Promise<void> {
    return this.store.deleteCachedResponse(key);
  }

  public consumeRateLimit(options: ConsumeRateLimitOptions): Promise<ConsumeRateLimitResult> {
    return this.store.consumeRateLimit(options);
  }

  public delete(key: string): Promise<void> {
    return this.store.delete(key);
  }

  public deleteByPrefix(prefix: string): Promise<number> {
    return this.store.deleteByPrefix(prefix);
  }

  public deleteByTag(group: string, value: string): Promise<number> {
    return this.store.deleteByTag(group, value);
  }

  public listByTag(group: string, value: string): Promise<string[]> {
    return this.store.listByTag(group, value);
  }

  public listByPrefix(prefix: string): Promise<string[]> {
    return this.store.listByPrefix(prefix);
  }

  public cleanExpiredTagIndices(): Promise<number> {
    return this.store.cleanExpiredTagIndices();
  }
}
