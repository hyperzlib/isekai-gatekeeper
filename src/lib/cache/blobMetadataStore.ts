import type {
  BlobMetaCandidate,
  BlobMetaRecord,
  BlobMetaStats,
  IBlobMetadataStore,
  StoredBlobMeta,
} from "../../types/cache.ts";
import {
  cloneNormalizedTagMap,
  forEachTagPair,
  hasCacheTag,
  normalizeCacheTagMap,
} from "./tags.ts";

const BLOB_META_PREFIX = "blob_cache:meta:";
const BLOB_TAG_PREFIX = "blob_cache:tag:";
const BLOB_EXPIRY_KEY = "blob_cache:expiry";
const BLOB_CREATED_KEY = "blob_cache:created";
const BLOB_STATS_KEY = "blob_cache:stats";
const MEMBER_SEPARATOR = "\u0000";

function cloneRecord(record: BlobMetaRecord): BlobMetaRecord {
  return {
    ...record,
    headers: { ...record.headers },
    tags: cloneNormalizedTagMap(record.tags),
  };
}

function toPublicRecord(record: BlobMetaRecord): BlobMetaRecord {
  return cloneRecord(record);
}

function normalizeRecord(value: unknown): BlobMetaRecord | null {
  let raw = value;
  if (typeof raw === "string") {
    try {
      raw = JSON.parse(raw);
    } catch {
      return null;
    }
  }
  if (!raw || typeof raw !== "object") return null;
  const item = raw as Partial<BlobMetaRecord>;
  if (
    typeof item.blobId !== "string" ||
    typeof item.cachedAt !== "number" ||
    typeof item.expiresAt !== "number"
  ) {
    return null;
  }

  return {
    status: typeof item.status === "number" ? item.status : 0,
    headers:
      item.headers && typeof item.headers === "object"
        ? (item.headers as Record<string, string | string[]>)
        : {},
    cachedAt: item.cachedAt,
    ttl: typeof item.ttl === "number" ? item.ttl : 0,
    expiresAt: item.expiresAt,
    tags: normalizeCacheTagMap(item.tags),
    blobId: item.blobId,
    blobSize: typeof item.blobSize === "number" ? item.blobSize : 0,
    keyHash: typeof item.keyHash === "string" ? item.keyHash : "",
    ...(typeof item.accessedAt === "number" ? { accessedAt: item.accessedAt } : {}),
  };
}

/** 内存元数据适配器，供 MemoryCacheStore 复用同一实例 */
export class MemoryBlobMetadataStore implements IBlobMetadataStore {
  private readonly records = new Map<string, BlobMetaRecord>();
  /** group -> (value -> cacheKey 集合) */
  private readonly tagIndex = new Map<string, Map<string, Set<string>>>();
  private entries = 0;
  private bytes = 0;

  public async get(key: string): Promise<BlobMetaRecord | null> {
    const record = this.records.get(key);
    return record ? cloneRecord(record) : null;
  }

  public async touch(key: string, accessedAt: number): Promise<void> {
    const record = this.records.get(key);
    if (record) record.accessedAt = accessedAt;
  }

  public async put(
    key: string,
    record: BlobMetaRecord,
    _ttlSec: number,
  ): Promise<BlobMetaRecord | null> {
    const stored = cloneRecord(record);
    const old = this.records.get(key);
    if (old) {
      this.removeTagRefs(key, old.tags);
      this.bytes -= old.blobSize;
    } else {
      this.entries += 1;
    }

    this.records.set(key, stored);
    this.bytes += stored.blobSize;
    this.addTagRefs(key, stored);
    return old ? cloneRecord(old) : null;
  }

  public async delete(key: string): Promise<BlobMetaRecord | null> {
    const old = this.records.get(key);
    if (!old) return null;

    this.records.delete(key);
    this.removeTagRefs(key, old.tags);
    this.entries = Math.max(0, this.entries - 1);
    this.bytes = Math.max(0, this.bytes - old.blobSize);
    return cloneRecord(old);
  }

  public async listByPrefix(prefix: string): Promise<StoredBlobMeta[]> {
    const now = Date.now();
    const result: StoredBlobMeta[] = [];
    for (const [key, record] of this.records) {
      if (key.startsWith(prefix) && record.expiresAt > now) {
        result.push({ key, record: cloneRecord(record) });
      }
    }
    return result;
  }

  public async listByTag(group: string, value: string): Promise<StoredBlobMeta[]> {
    const keySet = this.tagIndex.get(group)?.get(value);
    if (!keySet) return [];

    const now = Date.now();
    const result: StoredBlobMeta[] = [];
    for (const key of [...keySet]) {
      const record = this.records.get(key);
      if (!record || record.expiresAt <= now || !hasCacheTag(record.tags, group, value)) {
        keySet.delete(key);
        continue;
      }
      result.push({ key, record: cloneRecord(record) });
    }
    this.cleanupEmptyTagIndex(group, value);
    return result;
  }

  public async deleteByTag(group: string, value: string): Promise<StoredBlobMeta[]> {
    const entries = await this.listByTag(group, value);
    const deleted: StoredBlobMeta[] = [];
    for (const entry of entries) {
      const removed = await this.delete(entry.key);
      if (removed) deleted.push({ key: entry.key, record: removed });
    }
    this.cleanupEmptyTagIndex(group, value);
    return deleted;
  }

  public async listExpired(now: number, limit: number): Promise<BlobMetaCandidate[]> {
    const candidates: BlobMetaCandidate[] = [];
    for (const [key, record] of this.records) {
      if (record.expiresAt <= now) {
        candidates.push({ key, blobId: record.blobId, record: cloneRecord(record) });
      }
    }
    candidates.sort((a, b) => {
      const aRecord = a.record!;
      const bRecord = b.record!;
      return aRecord.expiresAt - bRecord.expiresAt || a.key.localeCompare(b.key);
    });
    return candidates.slice(0, Math.max(0, limit));
  }

  public async listOldest(limit: number): Promise<BlobMetaCandidate[]> {
    const candidates: BlobMetaCandidate[] = [];
    for (const [key, record] of this.records) {
      candidates.push({ key, blobId: record.blobId, record: cloneRecord(record) });
    }
    candidates.sort((a, b) => {
      const aRecord = a.record!;
      const bRecord = b.record!;
      const aLast = aRecord.accessedAt ?? aRecord.cachedAt;
      const bLast = bRecord.accessedAt ?? bRecord.cachedAt;
      return aLast - bLast || a.key.localeCompare(b.key);
    });
    return candidates.slice(0, Math.max(0, limit));
  }

  public async removeIfMatch(key: string, blobId: string): Promise<BlobMetaRecord | null> {
    const record = this.records.get(key);
    if (!record || record.blobId !== blobId) return null;
    return this.delete(key);
  }

  public async listAllBlobIds(): Promise<string[]> {
    const ids = new Set<string>();
    for (const record of this.records.values()) {
      ids.add(record.blobId);
    }
    return [...ids];
  }

  public async getStats(): Promise<BlobMetaStats> {
    return { entries: this.entries, bytes: this.bytes };
  }

  public async recomputeStats(): Promise<BlobMetaStats> {
    let entries = 0;
    let bytes = 0;
    for (const record of this.records.values()) {
      entries += 1;
      bytes += record.blobSize;
    }
    this.entries = entries;
    this.bytes = bytes;
    return { entries, bytes };
  }

  public async cleanupExpiredTagRefs(now: number): Promise<number> {
    let cleaned = 0;
    for (const [group, valueMap] of [...this.tagIndex]) {
      for (const [value, keySet] of [...valueMap]) {
        for (const key of [...keySet]) {
          const record = this.records.get(key);
          if (!record || record.expiresAt <= now || !hasCacheTag(record.tags, group, value)) {
            keySet.delete(key);
            cleaned += 1;
          }
        }
        if (keySet.size === 0) valueMap.delete(value);
      }
      if (valueMap.size === 0) this.tagIndex.delete(group);
    }
    return cleaned;
  }

  public async close(): Promise<void> {}

  private addTagRefs(key: string, record: BlobMetaRecord): void {
    forEachTagPair(record.tags, (group, value) => {
      let valueMap = this.tagIndex.get(group);
      if (!valueMap) {
        valueMap = new Map();
        this.tagIndex.set(group, valueMap);
      }
      let keySet = valueMap.get(value);
      if (!keySet) {
        keySet = new Set();
        valueMap.set(value, keySet);
      }
      keySet.add(key);
    });
  }

  private removeTagRefs(key: string, tags: BlobMetaRecord["tags"]): void {
    forEachTagPair(tags, (group, value) => {
      const keySet = this.tagIndex.get(group)?.get(value);
      if (!keySet) return;
      keySet.delete(key);
      this.cleanupEmptyTagIndex(group, value);
    });
  }

  private cleanupEmptyTagIndex(group: string, value: string): void {
    const valueMap = this.tagIndex.get(group);
    if (!valueMap) return;
    const keySet = valueMap.get(value);
    if (keySet && keySet.size === 0) valueMap.delete(value);
    if (valueMap.size === 0) this.tagIndex.delete(group);
  }
}

export interface RedisRawClient {
  call(args: string[]): Promise<unknown>;
}

function stringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value
    .filter((item) => item !== null && item !== undefined)
    .map((item) => (typeof item === "string" ? item : String(item)));
}

function nullableStringArray(value: unknown): Array<string | null> {
  if (!Array.isArray(value)) return [];
  return value.map((item) => {
    if (item === null || item === undefined) return null;
    return typeof item === "string" ? item : String(item);
  });
}

function scanResult(value: unknown): { cursor: string; keys: string[] } {
  if (Array.isArray(value)) {
    return { cursor: String(value[0] ?? "0"), keys: stringArray(value[1]) };
  }
  if (value && typeof value === "object") {
    const objectValue = value as { cursor?: unknown; keys?: unknown };
    return { cursor: String(objectValue.cursor ?? "0"), keys: stringArray(objectValue.keys) };
  }
  return { cursor: "0", keys: [] };
}

function hashResult(value: unknown): Array<[string, string]> {
  if (Array.isArray(value)) {
    const result: Array<[string, string]> = [];
    for (let offset = 0; offset + 1 < value.length; offset += 2) {
      const field = value[offset];
      const raw = value[offset + 1];
      if (field === null || field === undefined || raw === null || raw === undefined) continue;
      result.push([String(field), String(raw)]);
    }
    return result;
  }
  if (value && typeof value === "object") {
    const result: Array<[string, string]> = [];
    for (const [field, raw] of Object.entries(value)) {
      if (raw === null || raw === undefined) continue;
      result.push([field, String(raw)]);
    }
    return result;
  }
  return [];
}

function escapeGlob(value: string): string {
  return value.replace(/[\\*?[\]]/g, "\\$&");
}

function parseMember(member: string): { key: string; blobId: string } | null {
  const index = member.indexOf(MEMBER_SEPARATOR);
  if (index <= 0) return null;
  const key = member.slice(0, index);
  const blobId = member.slice(index + 1);
  if (!key || !blobId) return null;
  return { key, blobId };
}

function metaKey(key: string): string {
  return BLOB_META_PREFIX + key;
}

function tagGroupKey(group: string): string {
  return BLOB_TAG_PREFIX + group;
}

function logicalKeyFromMetaKey(storedKey: string): string | null {
  if (!storedKey.startsWith(BLOB_META_PREFIX)) return null;
  return storedKey.slice(BLOB_META_PREFIX.length);
}

const TAG_INDEX_LUA_HELPERS = `
local function removeTagRef(group, value, key)
  local hkey = tagPrefix .. group
  local raw = redis.call("HGET", hkey, value)
  if not raw then
    return
  end
  local ok, list = pcall(cjson.decode, raw)
  if not ok or type(list) ~= "table" then
    redis.call("HDEL", hkey, value)
    return
  end
  local kept = {}
  local changed = false
  for _, item in ipairs(list) do
    if item == key then
      changed = true
    else
      table.insert(kept, item)
    end
  end
  if not changed then
    return
  end
  if #kept == 0 then
    redis.call("HDEL", hkey, value)
  else
    redis.call("HSET", hkey, value, cjson.encode(kept))
  end
end

local function addTagRef(group, value, key)
  local hkey = tagPrefix .. group
  local raw = redis.call("HGET", hkey, value)
  local list = {}
  if raw then
    local ok, decoded = pcall(cjson.decode, raw)
    if ok and type(decoded) == "table" then
      for _, item in ipairs(decoded) do
        if item == key then
          return
        end
        table.insert(list, item)
      end
    end
  end
  table.insert(list, key)
  redis.call("HSET", hkey, value, cjson.encode(list))
end

local function removeMetaTags(meta, key)
  if not meta or type(meta.tags) ~= "table" then
    return
  end
  for group, values in pairs(meta.tags) do
    if type(values) == "string" then
      removeTagRef(group, values, key)
    elseif type(values) == "table" then
      for _, value in ipairs(values) do
        if type(value) == "string" then
          removeTagRef(group, value, key)
        end
      end
    end
  end
end

local function addMetaTags(meta, key)
  if not meta or type(meta.tags) ~= "table" then
    return
  end
  for group, values in pairs(meta.tags) do
    if type(values) == "string" then
      addTagRef(group, values, key)
    elseif type(values) == "table" then
      for _, value in ipairs(values) do
        if type(value) == "string" then
          addTagRef(group, value, key)
        end
      end
    end
  end
end
`;

const PUT_SCRIPT = `
local metaKey = KEYS[1]
local statsKey = KEYS[2]
local expiryKey = KEYS[3]
local createdKey = KEYS[4]
local key = ARGV[1]
local newJson = ARGV[2]
local ttlSec = tonumber(ARGV[3])
local tagPrefix = ARGV[4]
local sep = string.char(0)
${TAG_INDEX_LUA_HELPERS}

local oldRaw = redis.call("GET", metaKey)
if oldRaw then
  local ok, old = pcall(cjson.decode, oldRaw)
  if ok and type(old) == "table" then
    removeMetaTags(old, key)
    if old.blobId then
      local oldMember = key .. sep .. old.blobId
      redis.call("ZREM", expiryKey, oldMember)
      redis.call("ZREM", createdKey, oldMember)
    end
    local oldSize = tonumber(old.blobSize) or 0
    local entries = tonumber(redis.call("HGET", statsKey, "entries")) or 0
    local bytes = tonumber(redis.call("HGET", statsKey, "bytes")) or 0
    redis.call("HSET", statsKey, "entries", math.max(0, entries - 1), "bytes", math.max(0, bytes - oldSize))
  end
end

local okNew, new = pcall(cjson.decode, newJson)
if not okNew or type(new) ~= "table" then
  return redis.error_reply("invalid blob metadata json")
end

redis.call("SET", metaKey, newJson)
if ttlSec and ttlSec > 0 then
  redis.call("EXPIRE", metaKey, ttlSec)
end

local expiresAt = tonumber(new.expiresAt) or 0
local cachedAt = tonumber(new.cachedAt) or 0
local member = key .. sep .. (new.blobId or "")
redis.call("ZADD", expiryKey, expiresAt, member)
redis.call("ZADD", createdKey, cachedAt, member)
addMetaTags(new, key)

local entries = tonumber(redis.call("HGET", statsKey, "entries")) or 0
local bytes = tonumber(redis.call("HGET", statsKey, "bytes")) or 0
redis.call("HSET", statsKey, "entries", entries + 1, "bytes", bytes + (tonumber(new.blobSize) or 0))
return oldRaw
`;

const DELETE_SCRIPT = `
local metaKey = KEYS[1]
local statsKey = KEYS[2]
local expiryKey = KEYS[3]
local createdKey = KEYS[4]
local key = ARGV[1]
local tagPrefix = ARGV[2]
local sep = string.char(0)
${TAG_INDEX_LUA_HELPERS}

local oldRaw = redis.call("GET", metaKey)
if not oldRaw then
  return nil
end

local ok, old = pcall(cjson.decode, oldRaw)
if ok and type(old) == "table" then
  removeMetaTags(old, key)
  if old.blobId then
    local oldMember = key .. sep .. old.blobId
    redis.call("ZREM", expiryKey, oldMember)
    redis.call("ZREM", createdKey, oldMember)
  end
  local oldSize = tonumber(old.blobSize) or 0
  local entries = tonumber(redis.call("HGET", statsKey, "entries")) or 0
  local bytes = tonumber(redis.call("HGET", statsKey, "bytes")) or 0
  redis.call("HSET", statsKey, "entries", math.max(0, entries - 1), "bytes", math.max(0, bytes - oldSize))
end

redis.call("DEL", metaKey)
return oldRaw
`;

const REMOVE_IF_MATCH_SCRIPT = `
local metaKey = KEYS[1]
local statsKey = KEYS[2]
local expiryKey = KEYS[3]
local createdKey = KEYS[4]
local key = ARGV[1]
local blobId = ARGV[2]
local tagPrefix = ARGV[3]
local sep = string.char(0)
${TAG_INDEX_LUA_HELPERS}

local member = key .. sep .. blobId
redis.call("ZREM", expiryKey, member)
redis.call("ZREM", createdKey, member)

local oldRaw = redis.call("GET", metaKey)
if not oldRaw then
  return nil
end

local ok, old = pcall(cjson.decode, oldRaw)
if not ok or type(old) ~= "table" or old.blobId ~= blobId then
  return nil
end

removeMetaTags(old, key)
local oldSize = tonumber(old.blobSize) or 0
local entries = tonumber(redis.call("HGET", statsKey, "entries")) or 0
local bytes = tonumber(redis.call("HGET", statsKey, "bytes")) or 0
redis.call("HSET", statsKey, "entries", math.max(0, entries - 1), "bytes", math.max(0, bytes - oldSize))
redis.call("DEL", metaKey)
return oldRaw
`;

const REMOVE_STALE_TAG_KEYS_SCRIPT = `
local hkey = KEYS[1]
local value = ARGV[1]
local metaPrefix = ARGV[2]
local group = ARGV[3]
local now = tonumber(ARGV[4])
local candidateSet = {}
for index = 5, #ARGV do
  candidateSet[ARGV[index]] = true
end

local raw = redis.call("HGET", hkey, value)
if not raw then
  return 0
end

local ok, list = pcall(cjson.decode, raw)
if not ok or type(list) ~= "table" then
  redis.call("HDEL", hkey, value)
  return 1
end

local kept = {}
local removed = 0
for _, key in ipairs(list) do
  if not candidateSet[key] then
    table.insert(kept, key)
  else
    local keep = false
    local metaRaw = redis.call("GET", metaPrefix .. key)
    if metaRaw then
      local okMeta, meta = pcall(cjson.decode, metaRaw)
      if okMeta and type(meta) == "table" and (tonumber(meta.expiresAt) or 0) > now then
        local tags = meta.tags
        local values = type(tags) == "table" and tags[group] or nil
        if type(values) == "string" and values == value then
          keep = true
        elseif type(values) == "table" then
          for _, item in ipairs(values) do
            if item == value then
              keep = true
              break
            end
          end
        end
      end
    end
    if keep then
      table.insert(kept, key)
    else
      removed = removed + 1
    end
  end
end

if removed > 0 then
  if #kept == 0 then
    redis.call("HDEL", hkey, value)
  else
    redis.call("HSET", hkey, value, cjson.encode(kept))
  end
end
return removed
`;

const TOUCH_SCRIPT = `
local metaKey = KEYS[1]
local createdKey = KEYS[2]
local key = ARGV[1]
local score = tonumber(ARGV[2]) or 0
local sep = string.char(0)

local oldRaw = redis.call("GET", metaKey)
if not oldRaw then
  return 0
end

local ok, old = pcall(cjson.decode, oldRaw)
if not ok or type(old) ~= "table" or not old.blobId then
  return 0
end

local member = key .. sep .. old.blobId
local current = tonumber(redis.call("ZSCORE", createdKey, member))
if current and score - current < 1000 then
  return 0
end
redis.call("ZADD", createdKey, score, member)
return 1
`;

/** 复用 Bun RedisClient 或 node redis client 的元数据适配器 */
export class RedisBlobMetadataStore implements IBlobMetadataStore {
  constructor(private readonly client: RedisRawClient) {}

  private async call(args: string[]): Promise<unknown> {
    return this.client.call(args);
  }

  private async callString(args: string[]): Promise<string | null> {
    const result = await this.call(args);
    if (result === null || result === undefined) return null;
    return typeof result === "string" ? result : String(result);
  }

  private async eval(script: string, keyCount: number, args: string[]): Promise<unknown> {
    return this.call(["EVAL", script, String(keyCount), ...args]);
  }

  private async mget(keys: string[]): Promise<Array<string | null>> {
    if (keys.length === 0) return [];
    const result = await this.call(["MGET", ...keys]);
    return nullableStringArray(result);
  }

  public async get(key: string): Promise<BlobMetaRecord | null> {
    return normalizeRecord(await this.callString(["GET", metaKey(key)]));
  }

  public async touch(key: string, accessedAt: number): Promise<void> {
    await this.eval(TOUCH_SCRIPT, 2, [
      metaKey(key),
      BLOB_CREATED_KEY,
      key,
      String(accessedAt),
    ]);
  }

  public async put(
    key: string,
    record: BlobMetaRecord,
    ttlSec: number,
  ): Promise<BlobMetaRecord | null> {
    const oldRaw = await this.eval(PUT_SCRIPT, 4, [
      metaKey(key),
      BLOB_STATS_KEY,
      BLOB_EXPIRY_KEY,
      BLOB_CREATED_KEY,
      key,
      JSON.stringify(record),
      String(Math.max(1, Math.floor(ttlSec))),
      BLOB_TAG_PREFIX,
    ]);
    return normalizeRecord(oldRaw);
  }

  public async delete(key: string): Promise<BlobMetaRecord | null> {
    const oldRaw = await this.eval(DELETE_SCRIPT, 4, [
      metaKey(key),
      BLOB_STATS_KEY,
      BLOB_EXPIRY_KEY,
      BLOB_CREATED_KEY,
      key,
      BLOB_TAG_PREFIX,
    ]);
    return normalizeRecord(oldRaw);
  }

  public async listByPrefix(prefix: string): Promise<StoredBlobMeta[]> {
    const pattern = `${escapeGlob(BLOB_META_PREFIX + prefix)}*`;
    const now = Date.now();
    const result: StoredBlobMeta[] = [];
    let cursor = "0";
    do {
      const scan = scanResult(
        await this.call(["SCAN", cursor, "MATCH", pattern, "COUNT", "200"]),
      );
      cursor = scan.cursor;
      const logicalKeys = scan.keys
        .map(logicalKeyFromMetaKey)
        .filter((key): key is string => key !== null);
      if (logicalKeys.length === 0) continue;

      const raws = await this.mget(scan.keys);
      for (let index = 0; index < raws.length; index += 1) {
        const record = normalizeRecord(raws[index]);
        const key = logicalKeys[index];
        if (!record || !key) continue;
        if (record.expiresAt <= now) continue;
        result.push({ key, record });
      }
    } while (cursor !== "0");
    return result;
  }

  public async listByTag(group: string, value: string): Promise<StoredBlobMeta[]> {
    const hkey = tagGroupKey(group);
    const raw = await this.callString(["HGET", hkey, value]);
    if (!raw) return [];

    let decoded: unknown;
    try {
      decoded = JSON.parse(raw);
    } catch {
      await this.call(["HDEL", hkey, value]);
      return [];
    }
    const keys = stringArray(decoded);
    if (keys.length === 0) {
      await this.call(["HDEL", hkey, value]);
      return [];
    }

    const now = Date.now();
    const raws = await this.mget(keys.map(metaKey));
    const result: StoredBlobMeta[] = [];
    const staleKeys: string[] = [];
    for (let index = 0; index < keys.length; index += 1) {
      const logicalKey = keys[index]!;
      const record = normalizeRecord(raws[index]);
      if (!record || record.expiresAt <= now || !hasCacheTag(record.tags, group, value)) {
        staleKeys.push(logicalKey);
        continue;
      }
      result.push({ key: logicalKey, record });
    }
    if (staleKeys.length > 0) {
      await this.removeStaleTagKeys(group, value, staleKeys);
    }
    return result;
  }

  public async deleteByTag(group: string, value: string): Promise<StoredBlobMeta[]> {
    const entries = await this.listByTag(group, value);
    const deleted: StoredBlobMeta[] = [];
    for (const entry of entries) {
      const old = await this.delete(entry.key);
      if (old) deleted.push({ key: entry.key, record: old });
    }
    return deleted;
  }

  private async removeStaleTagKeys(
    group: string,
    value: string,
    staleKeys: string[],
  ): Promise<number> {
    if (staleKeys.length === 0) return 0;
    const hkey = tagGroupKey(group);
    let removed = 0;
    const chunkSize = 100;
    for (let offset = 0; offset < staleKeys.length; offset += chunkSize) {
      const chunk = staleKeys.slice(offset, offset + chunkSize);
      const result = await this.eval(REMOVE_STALE_TAG_KEYS_SCRIPT, 1, [
        hkey,
        value,
        BLOB_META_PREFIX,
        group,
        String(Date.now()),
        ...chunk,
      ]);
      removed += Number(result) || 0;
    }
    return removed;
  }

  public async listExpired(now: number, limit: number): Promise<BlobMetaCandidate[]> {
    if (limit <= 0) return [];
    const members = stringArray(
      await this.call([
        "ZRANGEBYSCORE",
        BLOB_EXPIRY_KEY,
        "-inf",
        String(now),
        "LIMIT",
        "0",
        String(limit),
      ]),
    );
    return this.membersToCandidates(members);
  }

  public async listOldest(limit: number): Promise<BlobMetaCandidate[]> {
    if (limit <= 0) return [];
    const members = stringArray(
      await this.call(["ZRANGE", BLOB_CREATED_KEY, "0", String(limit - 1)]),
    );
    return this.membersToCandidates(members);
  }

  private async membersToCandidates(members: string[]): Promise<BlobMetaCandidate[]> {
    const parsed = members
      .map(parseMember)
      .filter((item): item is { key: string; blobId: string } => item !== null);
    if (parsed.length === 0) return [];

    const raws = await this.mget(parsed.map((item) => metaKey(item.key)));
    const result: BlobMetaCandidate[] = [];
    for (let index = 0; index < parsed.length; index += 1) {
      const item = parsed[index]!;
      const record = normalizeRecord(raws[index]);
      result.push({
        key: item.key,
        blobId: item.blobId,
        record: record && record.blobId === item.blobId ? record : null,
      });
    }
    return result;
  }

  public async removeIfMatch(key: string, blobId: string): Promise<BlobMetaRecord | null> {
    const oldRaw = await this.eval(REMOVE_IF_MATCH_SCRIPT, 4, [
      metaKey(key),
      BLOB_STATS_KEY,
      BLOB_EXPIRY_KEY,
      BLOB_CREATED_KEY,
      key,
      blobId,
      BLOB_TAG_PREFIX,
    ]);
    return normalizeRecord(oldRaw);
  }

  public async listAllBlobIds(): Promise<string[]> {
    const members = stringArray(await this.call(["ZRANGE", BLOB_EXPIRY_KEY, "0", "-1"]));
    const ids = new Set<string>();
    for (const member of members) {
      const parsed = parseMember(member);
      if (parsed) ids.add(parsed.blobId);
    }
    return [...ids];
  }

  public async getStats(): Promise<BlobMetaStats> {
    const values = nullableStringArray(
      await this.call(["HMGET", BLOB_STATS_KEY, "entries", "bytes"]),
    );
    const entries = Math.max(0, Number(values[0] ?? 0) || 0);
    const bytes = Math.max(0, Number(values[1] ?? 0) || 0);
    return { entries, bytes };
  }

  public async recomputeStats(): Promise<BlobMetaStats> {
    let cursor = "0";
    let entries = 0;
    let bytes = 0;
    do {
      const scan = scanResult(
        await this.call([
          "SCAN",
          cursor,
          "MATCH",
          `${escapeGlob(BLOB_META_PREFIX)}*`,
          "COUNT",
          "200",
        ]),
      );
      cursor = scan.cursor;
      if (scan.keys.length === 0) continue;
      const raws = await this.mget(scan.keys);
      for (const raw of raws) {
        const record = normalizeRecord(raw);
        if (!record) continue;
        entries += 1;
        bytes += record.blobSize;
      }
    } while (cursor !== "0");

    await this.call(["HSET", BLOB_STATS_KEY, "entries", String(entries), "bytes", String(bytes)]);
    return { entries, bytes };
  }

  public async cleanupExpiredTagRefs(now: number): Promise<number> {
    let cursor = "0";
    let cleaned = 0;
    const pattern = `${escapeGlob(BLOB_TAG_PREFIX)}*`;
    do {
      const scan = scanResult(
        await this.call(["SCAN", cursor, "MATCH", pattern, "COUNT", "100"]),
      );
      cursor = scan.cursor;
      for (const hkey of scan.keys) {
        const group = hkey.startsWith(BLOB_TAG_PREFIX)
          ? hkey.slice(BLOB_TAG_PREFIX.length)
          : null;
        if (group === null) continue;

        const pairs = hashResult(await this.call(["HGETALL", hkey]));
        const staleByValue = new Map<string, string[]>();
        for (const [value, raw] of pairs) {
          let keys: string[] = [];
          try {
            keys = stringArray(JSON.parse(raw));
          } catch {
            keys = [];
          }
          if (keys.length === 0) {
            await this.call(["HDEL", hkey, value]);
            cleaned += 1;
            continue;
          }
          const raws = await this.mget(keys.map(metaKey));
          const stale: string[] = [];
          for (let index = 0; index < keys.length; index += 1) {
            const key = keys[index]!;
            const record = normalizeRecord(raws[index]);
            if (
              !record ||
              record.expiresAt <= now ||
              !hasCacheTag(record.tags, group, value)
            ) {
              stale.push(key);
            }
          }
          if (stale.length > 0) staleByValue.set(value, stale);
        }

        for (const [value, stale] of staleByValue) {
          cleaned += await this.removeStaleTagKeys(group, value, stale);
        }
      }
    } while (cursor !== "0");
    return cleaned;
  }

  public async close(): Promise<void> {}
}

/** 生成可供现有 store 挂接的 Redis 元数据客户端包装 */
export function redisRawClientFromBun(client: {
  send(command: string, args: string[]): Promise<unknown>;
}): RedisRawClient {
  return {
    call: (args) => {
      const [command, ...rest] = args;
      if (!command) throw new Error("Redis command is empty");
      return client.send(command, rest);
    },
  };
}

export function redisRawClientFromNode(client: {
  sendCommand(args: string[]): Promise<unknown>;
}): RedisRawClient {
  return {
    call: (args) => client.sendCommand(args),
  };
}

export { toPublicRecord as cloneBlobMetaRecord };
