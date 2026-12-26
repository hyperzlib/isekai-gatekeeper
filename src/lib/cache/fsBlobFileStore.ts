import { createHash, randomBytes } from "node:crypto";
import { mkdir, readFile, readdir, rename, rm, stat, unlink, writeFile } from "node:fs/promises";
import path from "node:path";

const BLOB_ID_PATTERN = /^[A-Za-z0-9._-]+$/;

function isNotFound(error: unknown): boolean {
  return !!error && typeof error === "object" && (error as { code?: string }).code === "ENOENT";
}

export function makeBlobKeyHash(key: string): string {
  return createHash("sha256").update(key).digest("hex");
}

export function makeBlobId(keyHash: string, cachedAt: number): string {
  return `${keyHash}-${Math.max(0, Math.floor(cachedAt))}-${randomBytes(8).toString("hex")}`;
}

export function validateBlobId(blobId: string): void {
  if (
    blobId.length < 4 ||
    blobId.length > 255 ||
    blobId.includes("..") ||
    !BLOB_ID_PATTERN.test(blobId)
  ) {
    throw new Error(`Invalid blobId: ${blobId}`);
  }
}

export interface IBlobFileStore {
  init(): Promise<void>;
  write(blobId: string, body: Buffer): Promise<void>;
  read(blobId: string): Promise<Buffer | null>;
  delete(blobId: string): Promise<void>;
  cleanupOrphans(referencedBlobIds: Set<string>, cutoffMs: number, limit: number): Promise<number>;
  cleanupTemp(cutoffMs: number, limit: number): Promise<number>;
}

/** 本地文件系统正文存储 */
export class FsBlobFileStore implements IBlobFileStore {
  private readonly blobsDir: string;
  private readonly tmpDir: string;

  constructor(private readonly rootDir: string) {
    this.blobsDir = path.join(rootDir, "blobs");
    this.tmpDir = path.join(rootDir, "tmp");
  }

  public async init(): Promise<void> {
    await mkdir(this.blobsDir, { recursive: true });
    await mkdir(this.tmpDir, { recursive: true });
  }

  public async write(blobId: string, body: Buffer): Promise<void> {
    validateBlobId(blobId);
    const finalPath = this.blobPath(blobId);
    const parentDir = path.dirname(finalPath);
    await mkdir(parentDir, { recursive: true });
    await mkdir(this.tmpDir, { recursive: true });

    const tmpPath = path.join(
      this.tmpDir,
      `${process.pid}-${Date.now()}-${randomBytes(6).toString("hex")}.tmp`,
    );
    try {
      await writeFile(tmpPath, body);
      await rename(tmpPath, finalPath);
    } catch (error) {
      await rm(tmpPath, { force: true }).catch(() => {});
      throw error;
    }
  }

  public async read(blobId: string): Promise<Buffer | null> {
    validateBlobId(blobId);
    try {
      return await readFile(this.blobPath(blobId));
    } catch (error) {
      if (isNotFound(error)) return null;
      throw error;
    }
  }

  public async delete(blobId: string): Promise<void> {
    validateBlobId(blobId);
    try {
      await unlink(this.blobPath(blobId));
    } catch (error) {
      if (!isNotFound(error)) throw error;
    }
  }

  public async cleanupOrphans(
    referencedBlobIds: Set<string>,
    cutoffMs: number,
    limit: number,
  ): Promise<number> {
    if (limit <= 0) return 0;
    let deleted = 0;
    let scanned = 0;
    const maxScan = Math.max(limit * 20, 2000);

    const walk = async (dir: string): Promise<void> => {
      if (deleted >= limit || scanned >= maxScan) return;
      let entries;
      try {
        entries = await readdir(dir, { withFileTypes: true });
      } catch (error) {
        if (isNotFound(error)) return;
        throw error;
      }

      for (const entry of entries) {
        if (deleted >= limit || scanned >= maxScan) return;
        const fullPath = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          await walk(fullPath);
          continue;
        }
        if (!entry.isFile()) continue;
        scanned += 1;

        const blobId = entry.name;
        if (referencedBlobIds.has(blobId)) continue;
        try {
          const info = await stat(fullPath);
          if (info.mtimeMs > cutoffMs) continue;
          await unlink(fullPath);
          deleted += 1;
        } catch (error) {
          if (isNotFound(error)) continue;
          // Windows 上文件可能正被读取，留待下一轮清理
          if (isBusy(error)) continue;
          throw error;
        }
      }
    };

    await walk(this.blobsDir);
    return deleted;
  }

  public async cleanupTemp(cutoffMs: number, limit: number): Promise<number> {
    if (limit <= 0) return 0;
    let deleted = 0;
    let entries;
    try {
      entries = await readdir(this.tmpDir, { withFileTypes: true });
    } catch (error) {
      if (isNotFound(error)) return 0;
      throw error;
    }

    for (const entry of entries) {
      if (deleted >= limit) break;
      if (!entry.isFile()) continue;
      const fullPath = path.join(this.tmpDir, entry.name);
      try {
        const info = await stat(fullPath);
        if (info.mtimeMs > cutoffMs) continue;
        await unlink(fullPath);
        deleted += 1;
      } catch (error) {
        if (isNotFound(error) || isBusy(error)) continue;
        throw error;
      }
    }
    return deleted;
  }

  private blobPath(blobId: string): string {
    const level1 = blobId.slice(0, 2);
    const level2 = blobId.slice(2, 4);
    return path.join(this.blobsDir, level1, level2, blobId);
  }
}

function isBusy(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const code = (error as { code?: string }).code;
  return code === "EBUSY" || code === "EPERM" || code === "EACCES";
}
