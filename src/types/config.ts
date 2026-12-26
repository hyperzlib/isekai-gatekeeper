import { CacheKeyModeType } from "./cache";
import type { RuleConfig, CacheTagsCallback, HeaderBuilder } from "./rule";

/** 站点后端配置 */
export interface BackendConfig {
  url: string;
  /** 可选，默认为 Host header，用于发送给同一个 Nginx 后端 */
  hostname?: string;
  headers?: Record<string, HeaderBuilder | string>;
}

/** 站点配置 */
export interface SiteConfig {
  /** 匹配 Host 请求头 */
  hostname: string | string[];
  backend: BackendConfig;
  rules?: RuleConfig[];
}

/** 浏览器挑战配置 */
export interface BrowserChallengeConfig {
  enabled: boolean;
  tpl?: string;
  cookie_ttl: number;
  challenge_ttl: number;
  secret: string;
  pow: {
    difficulty: number;
  };
}

/** Bun redis 配置 */
export interface BunRedisConfig {
  url: string;
}

/** Node.js redis 配置 */
export interface RedisConfig {
  url: string;
}

export type CacheProvider = "memory" | "bun+redis" | "redis";

export interface BlobCacheConfig {
  /** 正文文件存储 provider，首期仅支持 "fs" */
  provider: "fs";
  /** 元数据 provider，留空或与 cache.provider 相同时复用原 store 实例 */
  metadata_provider?: CacheProvider;
  /** 正文文件根目录，相对路径按 cwd 解析 */
  dir: string;
  /** 正文文件总字节上限 */
  max_disk_bytes: number;
  /** 条目数上限，留空使用 cache.max_entries */
  max_entries?: number;
  /** 清理任务间隔，毫秒 */
  cleanup_interval_ms?: number;
  /** 容量淘汰顺序 */
  eviction_policy?: "oldest" | "lru";
}

/** 全局缓存配置 */
export interface CacheConfig {
  enabled: boolean;
  provider: CacheProvider;
  bun_redis?: BunRedisConfig;
  redis?: RedisConfig;

  default_ttl: number;
  cache_key_mode: CacheKeyModeType;
  cache_tags_callback?: CacheTagsCallback;
  /** 上游响应头中的 JSON tag map 名称 */
  cache_tags_header?: string;
  max_entries: number;
  max_body_bytes: number;
  allowed_mimetypes: string[];
  bypass_after_challenge: boolean;
}

//#region 验证码配置
export type CaptchaProvider =
  | "recaptcha"
  | "hcaptcha"
  | "geetest"
  | "turnstile"
  | "funcaptcha"
  | "aliyun"
  | "tencent";

export interface RecaptchaProviderConfig {
  site_key: string;
  secret_key: string;
  api_domain?: string; // 可选，默认为 google.com，可以更改为 recaptcha.net 以支持中国大陆访问
  js_domain?: string; // 可选，默认为 google.com，可以更改为 recaptcha.net 以支持中国大陆访问
}

export interface HCaptchaProviderConfig {
  site_key: string;
  secret_key: string;
}

export interface GeeTestProviderConfig {
  id: string;
  key: string;
}

export interface TurnstileProviderConfig {
  site_key: string;
  secret_key: string;
}

export interface FunCaptchaProviderConfig {
  public_key: string;
  private_key: string;
}

export interface AliyunProviderConfig {
  access_key_id: string;
  access_key_secret: string;
}

export interface TencentProviderConfig {
  secret_id: string;
  secret_key: string;
}

export interface CaptchaConfig {
  enabled: boolean;
  type?: CaptchaProvider;
  recaptcha?: RecaptchaProviderConfig;
  hcaptcha?: HCaptchaProviderConfig;
  geetest?: GeeTestProviderConfig;
  turnstile?: TurnstileProviderConfig;
  funcaptcha?: FunCaptchaProviderConfig;
  aliyun?: AliyunProviderConfig;
  tencent?: TencentProviderConfig;
}
//#endregion

/** GeoIP 配置 */
export interface GeoIPConfig {
  enabled: boolean;
  db_country_path?: string;
  db_asn_path?: string;
  db_city_path?: string;
}

/** 代理服务器配置 */
export interface ProxyConfig {
  server_port: number;
  workers?: number | "auto";
}

/** API 服务器配置 */
export interface ApiConfig {
  server_port: number;
  key: string;
}

/** 应用全量配置 */
export interface AppConfig {
  debug?: boolean;
  templates_dir: string;
  proxy: ProxyConfig;
  api: ApiConfig;
  browser_challenge: BrowserChallengeConfig;
  cache: CacheConfig;
  /** 页面缓存正文落文件、元数据复用现有 cache store 的可选配置 */
  blob_cache?: BlobCacheConfig;
  geoip?: GeoIPConfig;
  captcha?: CaptchaConfig;
  /** key 为 site 名称 */
  sites: Record<string, SiteConfig>;
}
