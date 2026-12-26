import { timingSafeEqual } from "../lib/crypto.ts";
import { makePageCacheKey } from "../utils/cache.ts";
import type { AppContext } from "../types/hono.ts";

function resolveSiteIdByHost(ctx: AppContext, host: string, protocol: string): string | null {
  return ctx.get("siteResolver").resolveHost(host, protocol.replace(/:$/, ""))?.id ?? null;
}

async function parseJsonBody(ctx: AppContext): Promise<Record<string, unknown>> {
  try {
    const parsed = await ctx.req.json();
    return parsed && typeof parsed === "object" ? parsed as Record<string, unknown> : {};
  } catch {
    return {};
  }
}

interface CacheTagRef {
  group: string;
  value: string;
}

function parseCacheTagRef(input: unknown): CacheTagRef | null {
  if (!input || typeof input !== "object" || Array.isArray(input)) return null;
  const record = input as Record<string, unknown>;
  const group = record["group"];
  const value = record["value"];
  if (typeof group !== "string" || typeof value !== "string") return null;
  if (group.trim().length === 0 || value.trim().length === 0) return null;
  return { group, value };
}

function parseCacheTagRefs(body: Record<string, unknown>): CacheTagRef[] | null {
  const refs: CacheTagRef[] = [];
  const rawTags = body["tags"];
  if (rawTags !== undefined) {
    if (!Array.isArray(rawTags)) return null;
    for (const item of rawTags) {
      const ref = parseCacheTagRef(item);
      if (!ref) return null;
      refs.push(ref);
    }
  }

  const rawTag = body["tag"];
  if (rawTag !== undefined) {
    const ref = parseCacheTagRef(rawTag);
    if (!ref) return null;
    refs.push(ref);
  }

  return refs;
}

/**
 * POST /api/v1/delete_cache
 *
 * 请求体：
 * - `{"site": "example", "path": "/wiki/PageName"}` — 按 path 删除
 * - `{"site": "example", "prefix": "/wiki/Category:"}` — 按前缀批量删除
 * - `{"url": "(https://)example.com/wiki/PageName"}` — 按完整 URL 删除
 * - `{"urlPrefix": "(https://)example.com/wiki/Category:"}` — 按 URL 前缀批量删除
 * - `{"tag": {"group": "wiki:title", "value": "PageName"}}` — 按 tag 删除所有关联缓存
 * - `{"tags": [{"group": "wiki:title", "value": "A"}, ...]}` — 按多个 tag 批量删除
 *
 * 请求必须包含有效的 API Key（通过 `x-api-key` 请求头提供）。
 */
export const deleteCache = async (ctx: AppContext) => {
  const appConfig = ctx.get("appConfig");
  const apiKey = ctx.req.header("x-api-key");
  if (typeof apiKey !== "string" || !timingSafeEqual(apiKey, appConfig.api.key)) {
    return ctx.json({ error: "Unauthorized" }, 401);
  }

  const body = await parseJsonBody(ctx);

  if (body["tag"] !== undefined || body["tags"] !== undefined) {
    const refs = parseCacheTagRefs(body);
    if (!refs || refs.length === 0) {
      return ctx.json({
        error: "tag must be an object with non-empty string 'group' and 'value'; tags must be an array of such objects",
      }, 400);
    }
    let deleted = 0;
    for (const ref of refs) {
      deleted += await ctx.get("pageCache").deleteByTag(ref.group, ref.value);
    }
    return ctx.json({ deleted });
  }

  if (typeof body["site"] === "string" && typeof body["path"] === "string") {
    const keyPrefix = makePageCacheKey(body["site"], body["path"], "", "path");
    let count = await ctx.get("pageCache").deleteByPrefix(keyPrefix);
    const keyPrefixWithQuery = keyPrefix + ":?";
    count += await ctx.get("pageCache").deleteByPrefix(keyPrefixWithQuery);
    return ctx.json({ deleted: count });
  }

  if (typeof body["site"] === "string" && typeof body["prefix"] === "string") {
    const keyPrefix = makePageCacheKey(body["site"], body["prefix"], "", "path");
    const count = await ctx.get("pageCache").deleteByPrefix(keyPrefix);
    return ctx.json({ deleted: count });
  }

  if (typeof body["url"] === "string") {
    let parsed: URL;
    try {
      parsed = new URL(body["url"]);
    } catch {
      return ctx.json({ error: "Invalid 'url'" }, 400);
    }

    const site = resolveSiteIdByHost(ctx, parsed.host, parsed.protocol);
    if (!site) {
      return ctx.json({ error: "No site matched by URL hostname" }, 400);
    }

    const key = makePageCacheKey(site, parsed.pathname, parsed.search, appConfig.cache.cache_key_mode);
    await ctx.get("pageCache").deleteCachedResponse(key);
    return ctx.json({ deleted: 1 });
  }

  if (typeof body["urlPrefix"] === "string") {
    let parsed: URL;
    try {
      parsed = new URL(body["urlPrefix"]);
    } catch {
      return ctx.json({ error: "Invalid 'urlPrefix'" }, 400);
    }

    const site = resolveSiteIdByHost(ctx, parsed.host, parsed.protocol);
    if (!site) {
      return ctx.json({ error: "No site matched by URL prefix hostname" }, 400);
    }

    const keyPrefix = makePageCacheKey(site, parsed.pathname, "", "path");
    const count = await ctx.get("pageCache").deleteByPrefix(keyPrefix);
    return ctx.json({ deleted: count });
  }

  return ctx.json({
    error:
      "Request body must contain one of: {'tag': {'group', 'value'}}, 'tags', ('site' + 'path'), ('site' + 'prefix'), 'url', or 'urlPrefix'",
  }, 400);
};

/**
 * POST /api/v1/list_cached_pages
 *
 * 请求体：
 * - `{"urlPrefix": "(https://)example.com/wiki/Category:"}` — 按 URL 前缀列出
 * - `{"tag": {"group": "wiki:title", "value": "PageName"}}` — 按 tag 列出
 *
 * 请求必须包含有效的 API Key（通过 `x-api-key` 请求头提供）。
 */
export const listCachedPages = async (ctx: AppContext) => {
  const apiKey = ctx.req.header("x-api-key");
  if (typeof apiKey !== "string" || !timingSafeEqual(apiKey, ctx.get("appConfig").api.key)) {
    return ctx.json({ error: "Unauthorized" }, 401);
  }

  const body = await parseJsonBody(ctx);

  if (body["tag"] !== undefined || body["tags"] !== undefined) {
    const refs = parseCacheTagRefs(body);
    if (!refs || refs.length === 0) {
      return ctx.json({
        error: "tag must be an object with non-empty string 'group' and 'value'; tags must be an array of such objects",
      }, 400);
    }
    const pageCache = ctx.get("pageCache");
    const results: Array<{ group: string; value: string; keys: string[] }> = [];
    for (const ref of refs) {
      results.push({
        ...ref,
        keys: await pageCache.listByTag(ref.group, ref.value),
      });
    }
    if (refs.length === 1) {
      return ctx.json({ keys: results[0]!.keys });
    }
    const keys = [...new Set(results.flatMap((item) => item.keys))];
    return ctx.json({ keys, results });
  }

  if (typeof body["urlPrefix"] === "string") {
    let parsed: URL;
    try {
      parsed = new URL(body["urlPrefix"]);
    } catch {
      return ctx.json({ error: "Invalid 'urlPrefix'" }, 400);
    }

    const site = resolveSiteIdByHost(ctx, parsed.host, parsed.protocol);
    if (!site) {
      return ctx.json({ error: "No site matched by URL prefix hostname" }, 400);
    }

    const keyPrefix = makePageCacheKey(site, parsed.pathname, "", "path");
    const keys = await ctx.get("pageCache").listByPrefix(keyPrefix);
    return ctx.json({ keys });
  }

  return ctx.json({
    error: "Request body must contain 'tag', 'tags', or 'urlPrefix'",
  }, 400);
};
