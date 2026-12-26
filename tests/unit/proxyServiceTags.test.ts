import { afterEach, describe, expect, it } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { Context } from "hono";
import type { AppConfig } from "../../src/types/config.ts";
import type { Decision } from "../../src/types/decision.ts";
import type { AppContext, AppEnv } from "../../src/types/hono.ts";
import baseConfig from "../config.ts";
import { createRuntime } from "../../src/runtime.ts";

const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe("ProxyService cache tag header", () => {
  it("merges X-Cache-Tags JSON with callback tags and strips the control header", async () => {
    let upstreamHits = 0;
    const upstream = Bun.serve({
      port: 0,
      fetch() {
        upstreamHits += 1;
        return new Response(`body-${upstreamHits}`, {
          headers: {
            "content-type": "text/plain",
            "x-cache-tags": '{"wiki:title":"Index","wiki:category":["A","B"]}',
          },
        });
      },
    });

    const dir = await mkdtemp(path.join(tmpdir(), "proxy-tag-test-"));
    tempDirs.push(dir);
    const config: AppConfig = {
      ...baseConfig,
      cache: { ...baseConfig.cache, provider: "memory", cache_tags_header: "x-cache-tags" },
      blob_cache: {
        provider: "fs",
        dir,
        max_disk_bytes: 1024 * 1024,
        max_entries: 16,
      },
      sites: {
        test: {
          ...baseConfig.sites.test!,
          backend: {
            ...baseConfig.sites.test!.backend,
            url: `http://127.0.0.1:${upstream.port}`,
          },
        },
      },
    };

    const runtime = await createRuntime(config, false);
    try {
      const key = "page_cache:test:/cache";
      const makeCtx = (): AppContext => {
        const ctx = new Context<AppEnv>(
          new Request("http://test.local/cache", {
            headers: { host: "test.local", "x-forwarded-for": "127.0.0.1" },
          }),
          { env: {}, path: "/cache" },
        ) as AppContext;
        ctx.set("appConfig", config);
        return ctx;
      };
      const decision: Decision = {
        cache: { enabled: true, ttl: 60, cache_key_mode: "path+query" },
        cache_key: key,
        cache_tags: { "wiki:title": "Legacy" },
      };
      const site = config.sites.test!;
      const first = await runtime.services.proxyService.forward(makeCtx(), site, decision);
      expect(await first.text()).toBe("body-1");
      expect(first.headers.get("x-cache-tags")).toBeNull();

      expect(await runtime.services.pageCache.listByTag("wiki:title", "Legacy")).toEqual([key]);
      expect(await runtime.services.pageCache.listByTag("wiki:title", "Index")).toEqual([key]);
      expect(await runtime.services.pageCache.listByTag("wiki:category", "A")).toEqual([key]);
      expect(await runtime.services.pageCache.listByTag("wiki:category", "B")).toEqual([key]);
      const meta = await runtime.services.pageCache.getCachedResponseMeta(key);
      expect(meta?.tags).toEqual({
        "wiki:title": ["Legacy", "Index"],
        "wiki:category": ["A", "B"],
      });
      expect(meta?.headers["x-cache-tags"]).toBeUndefined();

      const second = await runtime.services.proxyService.forward(makeCtx(), site, decision);
      expect(await second.text()).toBe("body-1");
      expect(second.headers.get("x-cache-tags")).toBeNull();
      expect(upstreamHits).toBe(1);
    } finally {
      await runtime.close();
      upstream.stop();
    }
  }, 30_000);
});
