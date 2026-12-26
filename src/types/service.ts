import type { IPageCacheStore } from "./cache.ts";
import { CacheService } from "../services/cacheService";
import { BlobCacheService } from "../services/blobCacheService";
import { CaptchaService } from "../services/captchaService";
import { CleanupService } from "../services/cleanupService";
import { GeoIPService } from "../services/geoipService";
import { ProxyService } from "../services/proxyService";
import { RateLimitService } from "../services/rateLimitService";
import { SiteResolver } from "../services/siteResolver";
import { TemplateService } from "../services/templateService";

export type ServiceContainer = {
  cacheService: CacheService;
  pageCache: IPageCacheStore;
  blobCacheService?: BlobCacheService;
  captchaService: CaptchaService;
  cleanupService: CleanupService;
  rateLimitService: RateLimitService;
  proxyService: ProxyService;
  siteResolver: SiteResolver;
  tpl: TemplateService;
  geoipService: GeoIPService;
}
