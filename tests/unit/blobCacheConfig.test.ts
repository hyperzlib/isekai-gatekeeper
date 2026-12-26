import { afterEach, describe, expect, it } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { loadConfig } from "../../src/config/loadConfig.ts";
import baseConfig from "../config.ts";

const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function writeConfig(extra: Record<string, unknown> = {}): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "gatekeeper-config-test-"));
  tempDirs.push(dir);
  const configPath = path.join(dir, "config.ts");
  const config = {
    ...baseConfig,
    ...extra,
  };
  await writeFile(configPath, `export default ${JSON.stringify(config, null, 2)};\n`, "utf8");
  return configPath;
}

describe("blob_cache configuration", () => {
  it("stays disabled when omitted", async () => {
    const cfg = await loadConfig(await writeConfig());
    expect(cfg.blob_cache).toBeUndefined();
  }, 30_000);

  it("parses a filesystem blob cache and inherits cache.provider", async () => {
    const cfg = await loadConfig(await writeConfig({
      blob_cache: {
        provider: "fs",
        dir: "./data/blob_cache",
        max_disk_bytes: 1024 * 1024,
        max_entries: 128,
        cleanup_interval_ms: 60_000,
        eviction_policy: "oldest",
      },
    }));
    expect(cfg.blob_cache).toEqual({
      provider: "fs",
      dir: "./data/blob_cache",
      max_disk_bytes: 1024 * 1024,
      max_entries: 128,
      cleanup_interval_ms: 60_000,
      eviction_policy: "oldest",
    });
  }, 30_000);

  it("validates provider, metadata provider URL and capacity fields", async () => {
    await expect(loadConfig(await writeConfig({
      blob_cache: { provider: "memory", dir: "./cache", max_disk_bytes: 1 },
    }))).rejects.toThrow("blob_cache.provider");

    await expect(loadConfig(await writeConfig({
      blob_cache: { provider: "fs", dir: "", max_disk_bytes: 1 },
    }))).rejects.toThrow("blob_cache.dir");

    await expect(loadConfig(await writeConfig({
      blob_cache: { provider: "fs", dir: "./cache", max_disk_bytes: 0 },
    }))).rejects.toThrow("blob_cache.max_disk_bytes");

    await expect(loadConfig(await writeConfig({
      cache: { ...baseConfig.cache, provider: "memory" },
      blob_cache: {
        provider: "fs",
        metadata_provider: "bun+redis",
        dir: "./cache",
        max_disk_bytes: 1024,
      },
    }))).rejects.toThrow("cache.bun_redis.url");
  }, 30_000);
});
