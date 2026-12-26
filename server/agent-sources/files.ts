import { constants, type Dirent, type Stats } from "node:fs";
import { type FileHandle, lstat, open, opendir } from "node:fs/promises";
import { isAbsolute, join, parse, sep } from "node:path";
import { pipeline } from "node:stream/promises";
import * as zlib from "node:zlib";
import type { Warnings } from "./privacy";

export const CONFIG_LIMIT = 1024 * 1024;
export const HISTORY_LIMIT = 64 * CONFIG_LIMIT;

export function component(name: string): boolean {
  return name.length > 0 && name.length <= 255 && !/[\\/:\p{Cc}]/u.test(name) && !/[. ]$/.test(name)
    && !/^(?:con|prn|aux|nul|com\d|lpt\d)(?:\.|$)/i.test(name);
}

interface ReadResult {
  text: string;
  truncated: boolean;
}

async function compressed(handle: FileHandle, limit: number): Promise<ReadResult> {
  const chunks: Buffer[] = [];
  let length = 0;
  const stop = new Error("Output limit");
  try {
    await pipeline(handle.createReadStream({ autoClose: false, end: limit - 1 }),
      zlib.createZstdDecompress({ params: { [zlib.constants.ZSTD_d_windowLogMax]: 26 } }),
      async (output: AsyncIterable<Buffer>) => {
        for await (const chunk of output) {
          chunks.push(chunk.subarray(0, limit - length));
          length += chunk.length;
          if (length > limit) throw stop;
        }
      });
  } catch (error) {
    if (error !== stop) throw error;
  }
  return { text: Buffer.concat(chunks).toString("utf8"), truncated: length > limit };
}

// The only paths accepted by this layer are server-discovered components beneath
// the daemon home. Neither caller IDs nor strings from transcripts are filenames.
export class SourceFiles {
  readonly warnings: Warnings = new Set();
  private remaining = 16_384;
  private lookups = 24_576;
  private manifestBudget = 4 * CONFIG_LIMIT;

  constructor(private readonly home: string) {}

  private async checked(parts: string[]): Promise<Stats | null> {
    if (!isAbsolute(this.home) || parts.some(part => !component(part))) throw new Error("Unsafe path");
    let path = parse(this.home).root;
    const chain = this.home.slice(path.length).split(sep).filter(Boolean).concat(parts);
    if (chain.length > 96) throw new Error("Unsafe path");
    let info: Stats | null = null;
    for (const part of chain) {
      if (part === ".." || part === "." || (info && !info.isDirectory())) throw new Error("Unsafe path");
      path = join(path, part);
      info = await lstat(path);
      if (info.isSymbolicLink() || (!info.isDirectory() && (!info.isFile() || info.nlink !== 1))) throw new Error("Unsafe path");
    }
    return info;
  }

  async stat(parts: string[]): Promise<Stats | null> {
    if (this.lookups-- <= 0) {
      this.warnings.add("limited");
      return null;
    }
    try {
      return await this.checked(parts);
    } catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) this.warnings.add("unreadable");
      return null;
    }
  }

  async directory(parts: string[]): Promise<Dirent[]> {
    const entries: Dirent[] = [];
    if (this.remaining === 0 || !(await this.stat(parts))?.isDirectory()) return entries;
    try {
      const folder = await opendir(join(this.home, ...parts));
      for await (const entry of folder) {
        if (component(entry.name) && (entry.isDirectory() || entry.isFile())) entries.push(entry);
        else this.warnings.add("unreadable");
        if (--this.remaining === 0) {
          this.warnings.add("limited");
          break;
        }
      }
    } catch {
      this.warnings.add("unreadable");
    }
    return entries;
  }

  async manifest(parts: string[]): Promise<unknown> {
    const info = await this.stat(parts);
    if (!info?.isFile()) return null;
    if (info.size > CONFIG_LIMIT || info.size > this.manifestBudget) {
      this.warnings.add("limited");
      return null;
    }
    this.manifestBudget -= info.size;
    try {
      const { text } = await this.read(parts, info, info.size);
      return JSON.parse(text);
    } catch {
      this.warnings.add("partial");
      return null;
    }
  }

  async read(parts: string[], expected: Stats, limit: number): Promise<ReadResult> {
    let file: FileHandle | undefined;
    try {
      const before = await this.checked(parts);
      if (!before?.isFile() || before.dev !== expected.dev || before.ino !== expected.ino) throw new Error("File replaced");
      file = await open(join(this.home, ...parts), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      const opened = await file.stat();
      // O_NOFOLLOW protects only the leaf. Confirm the entire chain again and
      // compare both snapshots with the open descriptor before reading a byte.
      const after = await this.checked(parts);
      if (!after?.isFile() || !opened.isFile() || opened.nlink !== 1 || opened.dev !== before.dev || opened.ino !== before.ino
        || opened.dev !== after.dev || opened.ino !== after.ino) throw new Error("File replaced");
      if (parts.at(-1)?.endsWith(".zst")) return await compressed(file, limit);
      const data = Buffer.allocUnsafe(Math.min(opened.size, limit));
      let used = 0;
      while (used < data.length) {
        const { bytesRead } = await file.read(data, used, data.length - used);
        if (!bytesRead) break;
        used += bytesRead;
      }
      return { text: data.toString("utf8", 0, used), truncated: used < opened.size };
    } catch {
      throw new Error("Source unavailable");
    } finally {
      await file?.close().catch(() => this.warnings.add("unreadable"));
    }
  }
}
