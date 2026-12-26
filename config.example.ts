import type { AppConfig } from "./src/types/config.ts";

const config: AppConfig = {
  debug: false,
  templates_dir: "./views",

  proxy: {
    server_port: 8080,
    workers: 1, // 可设为 "auto"：Linux 使用逻辑 CPU 数，Windows/macOS 为 1；多 worker 需要 Redis，Windows/macOS 需手动设置数量并用 nginx 分流到连续端口
  },

  api: {
    server_port: 8081,
    key: "change-me-api-key",
  },

  browser_challenge: {
    enabled: true,
    cookie_ttl: 86400,           // 秒，PoW Cookie 有效期
    challenge_ttl: 300,          // 秒，挑战有效期
    secret: "change-me-pow-secret",
    pow: { difficulty: 16 },     // 前导零 bit 数
  },

  cache: {
    enabled: true,
    provider: "memory",          // 可选 "memory" | "bun+redis" | "redis"
    default_ttl: 60,            // 秒
    cache_key_mode: "path+query", // "path+query" | "path"
    // 上游返回 JSON 格式的 tag map，例如：
    // {"wiki:title":"Index","wiki:category":["Characters","World"]}
    cache_tags_header: "x-cache-tags",
    max_entries: 1000,
    max_body_bytes: 1048576,    // 1 MiB
    allowed_mimetypes: [
      "text/html", "application/json", "text/plain",
      "text/css", "application/javascript", "text/javascript",
    ],
    bypass_after_challenge: true,
    // bun_redis: { url: "redis://localhost:6379" },
    // redis: { url: "redis://localhost:6379" },
  },

  // 可选：页面正文字节存本地文件，元数据复用 cache 的 provider
  // blob_cache: {
  //   provider: "fs",                 // 正文存储模块，目前仅支持 "fs"
  //   // metadata_provider 留空或与 cache.provider 相同时复用已有 store
  //   // metadata_provider: "bun+redis",
  //   dir: "./data/blob_cache",
  //   max_disk_bytes: 2 * 1024 * 1024 * 1024,
  //   max_entries: 16384,             // 可选，默认继承 cache.max_entries
  //   cleanup_interval_ms: 300000,
  //   eviction_policy: "oldest",      // "oldest" | "lru"
  // },

  // ── GeoIP (可选) ──────────────────────────────────────────────────────
  // 需要从 https://dev.maxmind.com/geoip/geolite2-free-geolocation-data 下载数据库
  // geoip: {
  //   enabled: true,
  //   db_country_path: "./data/geoip/GeoLite2-Country.mmdb",
  //   db_asn_path: "./data/geoip/GeoLite2-ASN.mmdb",
  //   db_city_path: "./data/geoip/GeoLite2-City.mmdb",
  // },

  // ── 验证码 (可选) ────────────────────────────────────────────────────
  // captcha: {
  //   enabled: true,
  //   type: "recaptcha",
  //   recaptcha: { site_key: "", secret_key: "" },
  //   hcaptcha: { site_key: "", secret_key: "" },
  //   geetest: { id: "", key: "" },
  //   turnstile: { site_key: "", secret_key: "" },
  //   funcaptcha: { public_key: "", private_key: "" },
  //   aliyun: { access_key_id: "", access_key_secret: "" },
  //   tencent: { secret_id: "", secret_key: "" },
  // },

  // ── 站点配置 ──────────────────────────────────────────────────────────

  sites: {
    example: {
      hostname: "example.com",
      backend: {
        url: "http://127.0.0.1:80",
        hostname: "example.com",
        headers: {
          "X-Proxy-Server": "isekai-gatekeeper",
          // 兼容 Cloudflare Headers — 使用函数动态计算
          "CF-IPCountry": ({ ctx }) => ctx.get("geoip")?.countryCode ?? "XX",
          "CF-Visitor": ({ presets }) => presets.isHttps ? 'https': 'http',
        },
      },
      rules: [
        // 规则：放行 robots.txt / sitemap.xml
        {
          id: "allow-static",
          description: "allow robots and sitemap",
          condition: ({ http }) =>
            ["/robots.txt", "/sitemap.xml"].includes(http.request.uri.path),
          browser_challenge: { enabled: false },
        },

        // 规则：放行常见搜索引擎爬虫 UA
        {
          id: "allow-bot-user-agent",
          description: "allow bot user agent",
          condition: ({ presets }) => presets.isCommonSearchEngineBot,
          browser_challenge: { enabled: false },
        },

        // 规则：放行 wiki 页面 (返回缓存)
        {
          id: "cache-wiki",
          condition: ({ http, utils }) =>
            utils.matchGlob(http.request.uri.path, "/wiki/*"),
          last: true,
          cache: {
            enabled: true,
            ttl: 86400,
            cache_key_mode: "path+query",
            cache_tags_callback: ({ http, cacheTags }) => {
              const match = http.request.uri.path.match(/^\/wiki\/(?<title>.+?)\/?$/);
              const title = match?.groups?.title ?? http.request.uri.args["title"]?.[0];
              if (title) {
                cacheTags["wiki:title"] = title;
              }
              cacheTags["wiki:all"] = "all";
              return cacheTags;
            },
          },
          browser_challenge: { enabled: false },
        },

        // 规则：放行来自 CN 的请求
        {
          id: "allow-cn",
          description: "allow traffic from China",
          condition: ({ ctx }) => ctx.get("geoip")?.countryCode === "CN",
          browser_challenge: { enabled: false },
        },
      ],
    },
  },
};

export default config;
