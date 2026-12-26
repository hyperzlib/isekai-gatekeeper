import type { CacheTagMap, NormalizedCacheTagMap } from "../../types/cache.ts";

const FORBIDDEN_GROUPS = new Set(["__proto__", "constructor", "prototype"]);
const MAX_TAG_PART_LENGTH = 1024;
const HEADER_MAX_LENGTH = 16 * 1024;
const HEADER_MAX_GROUPS = 32;
const HEADER_MAX_VALUES = 128;
const HEADER_MAX_PART_LENGTH = 512;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isValidTagPart(value: unknown): value is string {
  if (typeof value !== "string") return false;
  if (value.length === 0 || value.length > MAX_TAG_PART_LENGTH) return false;
  if (value.trim().length === 0) return false;
  return !/[\u0000-\u001f\u007f]/.test(value);
}

function normalizeTagValue(value: unknown): string[] {
  if (typeof value === "string") {
    return isValidTagPart(value) ? [value] : [];
  }
  if (!Array.isArray(value)) return [];
  const result: string[] = [];
  const seen = new Set<string>();
  for (const item of value) {
    if (!isValidTagPart(item) || seen.has(item)) continue;
    seen.add(item);
    result.push(item);
  }
  return result;
}

/** 将外部传入的 CacheTagMap 规范化为 group -> string[]，去重并过滤无效项 */
export function normalizeCacheTagMap(input: unknown): NormalizedCacheTagMap {
  if (!isPlainObject(input)) return {};
  const result: NormalizedCacheTagMap = {};
  for (const [group, rawValue] of Object.entries(input)) {
    if (!isValidTagPart(group) || FORBIDDEN_GROUPS.has(group)) continue;
    const values = normalizeTagValue(rawValue);
    if (values.length > 0) {
      result[group] = values;
    }
  }
  return result;
}

/** 合并多个 tag map，同一 group 下的值取并集并去重 */
export function mergeCacheTagMaps(...inputs: unknown[]): NormalizedCacheTagMap {
  const result: NormalizedCacheTagMap = {};
  for (const input of inputs) {
    const normalized = normalizeCacheTagMap(input);
    for (const [group, values] of Object.entries(normalized)) {
      const existing = result[group];
      if (!existing) {
        result[group] = [...values];
        continue;
      }
      const seen = new Set(existing);
      for (const value of values) {
        if (seen.has(value)) continue;
        seen.add(value);
        existing.push(value);
      }
    }
  }
  return result;
}

export function cloneNormalizedTagMap(tags: NormalizedCacheTagMap): NormalizedCacheTagMap {
  const result: NormalizedCacheTagMap = {};
  for (const [group, values] of Object.entries(tags)) {
    result[group] = [...values];
  }
  return result;
}

/** 对外返回可直接使用的 CacheTagMap；没有 tag 时返回 undefined */
export function toPublicTagMap(tags: NormalizedCacheTagMap): CacheTagMap | undefined {
  if (Object.keys(tags).length === 0) return undefined;
  return cloneNormalizedTagMap(tags);
}

export function hasCacheTag(
  tags: NormalizedCacheTagMap | CacheTagMap | undefined,
  group: string,
  value: string,
): boolean {
  if (!tags) return false;
  const normalized = normalizeCacheTagMap(tags);
  return normalized[group]?.includes(value) ?? false;
}

export function forEachTagPair(
  tags: NormalizedCacheTagMap,
  callback: (group: string, value: string) => void,
): void {
  for (const [group, values] of Object.entries(tags)) {
    for (const value of values) {
      callback(group, value);
    }
  }
}

/** 旧版缓存 store 的 tag 索引 key，使用 JSON 数组避免 group/value 中的冒号歧义 */
export function encodeLegacyTagKey(group: string, value: string): string {
  return JSON.stringify([group, value]);
}

/** 解析 X-Cache-Tags 响应头中的 JSON tag map */
export function parseCacheTagsHeader(raw: string): NormalizedCacheTagMap {
  if (raw.length > HEADER_MAX_LENGTH) {
    throw new Error("cache tags header is too long");
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error("cache tags header must be valid JSON");
  }
  if (!isPlainObject(parsed)) {
    throw new Error("cache tags header must be a JSON object");
  }

  const result: NormalizedCacheTagMap = {};
  let groupCount = 0;
  let valueCount = 0;

  for (const [group, rawValue] of Object.entries(parsed)) {
    if (!isValidTagPart(group) || group.length > HEADER_MAX_PART_LENGTH || FORBIDDEN_GROUPS.has(group)) {
      throw new Error(`invalid cache tag group: ${group}`);
    }
    const values = typeof rawValue === "string" ? [rawValue] : rawValue;
    if (!Array.isArray(values) || values.length === 0) {
      throw new Error(`invalid cache tag value for group: ${group}`);
    }

    const deduped: string[] = [];
    const seen = new Set<string>();
    for (const value of values) {
      if (
        typeof value !== "string" ||
        !isValidTagPart(value) ||
        value.length > HEADER_MAX_PART_LENGTH
      ) {
        throw new Error(`invalid cache tag value for group: ${group}`);
      }
      if (seen.has(value)) continue;
      seen.add(value);
      deduped.push(value);
    }

    groupCount += 1;
    valueCount += deduped.length;
    if (groupCount > HEADER_MAX_GROUPS || valueCount > HEADER_MAX_VALUES) {
      throw new Error("too many cache tags in header");
    }
    result[group] = deduped;
  }

  return result;
}
