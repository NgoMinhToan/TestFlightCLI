import { createReadStream, createWriteStream } from "node:fs";
import { open, rename, rm, stat, writeFile } from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import { pipeline } from "node:stream/promises";
import { createInflateRaw } from "node:zlib";
import { CliError } from "./errors.js";

/**
 * Minimal ZIP reader/writer used by `bundle`. It replaces the external
 * `zip`/`unzip` commands so the CLI behaves the same on Windows, macOS and
 * Linux, and it never decompresses entries unless they are actually extracted.
 */

const LOCAL_FILE_SIGNATURE = 0x04034b50;
const CENTRAL_DIRECTORY_SIGNATURE = 0x02014b50;
const EOCD_SIGNATURE = 0x06054b50;
const EOCD_MIN_SIZE = 22;
const MAX_COMMENT_SIZE = 0xffff;
const MAX_CENTRAL_DIRECTORY_BYTES = 64 * 1024 * 1024;
const MAX_ENTRIES = 200_000;
const COPY_CHUNK_BYTES = 1024 * 1024;

const STORED_METHOD = 0;
const DEFLATED_METHOD = 8;

const ZIP64_SENTINEL_16 = 0xffff;
const ZIP64_SENTINEL_32 = 0xffffffff;

const ENCRYPTED_FLAG = 0x0001;
const DATA_DESCRIPTOR_FLAG = 0x0008;

export interface ZipEntry {
  name: string;
  /** Raw name bytes, preserved byte-for-byte when an archive is rewritten. */
  nameBytes: Buffer;
  flags: number;
  method: number;
  crc32: number;
  compressedSize: number;
  uncompressedSize: number;
  localHeaderOffset: number;
  versionMadeBy: number;
  externalAttributes: number;
  dosTime: number;
  dosDate: number;
}

function zipError(message: string, hint?: string): CliError {
  return new CliError(message, hint);
}

async function readExactly(
  handle: FileHandle,
  offset: number,
  length: number,
): Promise<Buffer> {
  if (length <= 0) return Buffer.alloc(0);
  const buffer = Buffer.alloc(length);
  let read = 0;
  while (read < length) {
    const result = await handle.read(buffer, read, length - read, offset + read);
    if (result.bytesRead === 0) break;
    read += result.bytesRead;
  }
  return read === length ? buffer : buffer.subarray(0, read);
}

async function writeAll(handle: FileHandle, buffer: Buffer): Promise<void> {
  let written = 0;
  while (written < buffer.length) {
    const result = await handle.write(buffer, written, buffer.length - written, null);
    if (result.bytesWritten === 0) {
      throw zipError("Writing the ZIP archive stopped unexpectedly.");
    }
    written += result.bytesWritten;
  }
}

interface EndOfCentralDirectory {
  tail: Buffer;
  offset: number;
}

async function findEndOfCentralDirectory(
  handle: FileHandle,
  size: number,
): Promise<EndOfCentralDirectory> {
  if (size < EOCD_MIN_SIZE) throw zipError("The file is too small to be a ZIP archive.");

  const tailSize = Math.min(size, EOCD_MIN_SIZE + MAX_COMMENT_SIZE);
  const tail = await readExactly(handle, size - tailSize, tailSize);
  for (let offset = tail.length - EOCD_MIN_SIZE; offset >= 0; offset -= 1) {
    if (tail.readUInt32LE(offset) !== EOCD_SIGNATURE) continue;
    const commentLength = tail.readUInt16LE(offset + 20);
    if (offset + EOCD_MIN_SIZE + commentLength <= tail.length) {
      return { tail, offset };
    }
  }
  throw zipError("The file is not a valid ZIP archive (no end-of-central-directory record).");
}

async function readEntriesFromHandle(
  handle: FileHandle,
  size: number,
): Promise<ZipEntry[]> {
  const { tail, offset } = await findEndOfCentralDirectory(handle, size);
  const entryCount = tail.readUInt16LE(offset + 10);
  const centralDirectorySize = tail.readUInt32LE(offset + 12);
  const centralDirectoryOffset = tail.readUInt32LE(offset + 16);

  if (
    entryCount === ZIP64_SENTINEL_16 ||
    centralDirectorySize === ZIP64_SENTINEL_32 ||
    centralDirectoryOffset === ZIP64_SENTINEL_32
  ) {
    throw zipError(
      "This ZIP64 archive is not supported.",
      "Repack it without ZIP64, or use the Android build-tools by hand.",
    );
  }
  if (centralDirectorySize > MAX_CENTRAL_DIRECTORY_BYTES) {
    throw zipError("The ZIP central directory is implausibly large.");
  }
  if (centralDirectoryOffset + centralDirectorySize > size) {
    throw zipError("The ZIP central directory is out of bounds.");
  }
  if (entryCount > MAX_ENTRIES) throw zipError("The ZIP archive has too many entries.");

  const directory = await readExactly(
    handle,
    centralDirectoryOffset,
    centralDirectorySize,
  );
  if (directory.length !== centralDirectorySize) {
    throw zipError("The ZIP central directory is truncated.");
  }

  const entries: ZipEntry[] = [];
  let position = 0;
  while (position + 46 <= directory.length) {
    if (directory.readUInt32LE(position) !== CENTRAL_DIRECTORY_SIGNATURE) break;

    const versionMadeBy = directory.readUInt16LE(position + 4);
    const flags = directory.readUInt16LE(position + 8);
    const method = directory.readUInt16LE(position + 10);
    const dosTime = directory.readUInt16LE(position + 12);
    const dosDate = directory.readUInt16LE(position + 14);
    const crc32 = directory.readUInt32LE(position + 16);
    const compressedSize = directory.readUInt32LE(position + 20);
    const uncompressedSize = directory.readUInt32LE(position + 24);
    const nameLength = directory.readUInt16LE(position + 28);
    const extraLength = directory.readUInt16LE(position + 30);
    const commentLength = directory.readUInt16LE(position + 32);
    const externalAttributes = directory.readUInt32LE(position + 38);
    const localHeaderOffset = directory.readUInt32LE(position + 42);

    const nameStart = position + 46;
    const nameEnd = nameStart + nameLength;
    if (nameEnd > directory.length) {
      throw zipError("A ZIP central directory entry is truncated.");
    }
    if (
      compressedSize === ZIP64_SENTINEL_32 ||
      uncompressedSize === ZIP64_SENTINEL_32 ||
      localHeaderOffset === ZIP64_SENTINEL_32
    ) {
      throw zipError(
        "This ZIP64 archive is not supported.",
        "Repack it without ZIP64, or use the Android build-tools by hand.",
      );
    }
    if (entries.length >= MAX_ENTRIES) throw zipError("The ZIP archive has too many entries.");

    const nameBytes = Buffer.from(directory.subarray(nameStart, nameEnd));
    entries.push({
      name: nameBytes.toString("utf8"),
      nameBytes,
      flags,
      method,
      crc32,
      compressedSize,
      uncompressedSize,
      localHeaderOffset,
      versionMadeBy,
      externalAttributes,
      dosTime,
      dosDate,
    });

    position = nameEnd + extraLength + commentLength;
  }

  return entries;
}

/** Reads the central directory of a ZIP archive. */
export async function readZipEntries(filePath: string): Promise<ZipEntry[]> {
  const handle = await open(filePath, "r");
  try {
    const info = await handle.stat();
    if (!info.isFile()) throw zipError(`Not a file: ${filePath}`);
    return await readEntriesFromHandle(handle, info.size);
  } finally {
    await handle.close();
  }
}

async function entryDataOffset(
  handle: FileHandle,
  size: number,
  entry: ZipEntry,
): Promise<number> {
  const local = await readExactly(handle, entry.localHeaderOffset, 30);
  if (local.length !== 30 || local.readUInt32LE(0) !== LOCAL_FILE_SIGNATURE) {
    throw zipError(`ZIP entry "${entry.name}" has an invalid local header.`);
  }
  const nameLength = local.readUInt16LE(26);
  const extraLength = local.readUInt16LE(28);
  const offset = entry.localHeaderOffset + 30 + nameLength + extraLength;
  if (offset + entry.compressedSize > size) {
    throw zipError(`ZIP entry "${entry.name}" is out of bounds.`);
  }
  return offset;
}

/**
 * Extracts one entry to `destinationPath`, inflating it when needed. Without
 * this, `bundle` had to shell out to `unzip`, which Windows does not ship.
 */
export async function extractZipEntry(
  archivePath: string,
  entryName: string,
  destinationPath: string,
): Promise<void> {
  const entries = await readZipEntries(archivePath);
  const entry = entries.find((candidate) => candidate.name === entryName);
  if (entry === undefined) {
    throw zipError(
      `The archive does not contain "${entryName}".`,
      "Rebuild the .apks file with bundletool.",
    );
  }
  if ((entry.flags & ENCRYPTED_FLAG) !== 0) {
    throw zipError(`ZIP entry "${entryName}" is encrypted and cannot be extracted.`);
  }
  if (entry.method !== STORED_METHOD && entry.method !== DEFLATED_METHOD) {
    throw zipError(
      `ZIP entry "${entryName}" uses unsupported compression method ${entry.method}.`,
    );
  }

  const handle = await open(archivePath, "r");
  let start: number;
  let size: number;
  try {
    const info = await handle.stat();
    size = info.size;
    start = await entryDataOffset(handle, size, entry);
  } finally {
    await handle.close();
  }

  try {
    if (entry.compressedSize === 0) {
      await writeFile(destinationPath, Buffer.alloc(0));
    } else {
      const input = createReadStream(archivePath, {
        start,
        end: start + entry.compressedSize - 1,
      });
      const output = createWriteStream(destinationPath);
      if (entry.method === STORED_METHOD) {
        await pipeline(input, output);
      } else {
        await pipeline(input, createInflateRaw(), output);
      }
    }
  } catch (error) {
    await rm(destinationPath, { force: true });
    throw zipError(
      `Could not extract "${entryName}" from ${archivePath}: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }

  const extracted = await stat(destinationPath).catch(() => null);
  if (extracted === null || extracted.size !== entry.uncompressedSize) {
    await rm(destinationPath, { force: true });
    throw zipError(`Extracting "${entryName}" produced an unexpected size.`);
  }
}

function patternMatcher(patterns: readonly string[]): (name: string) => boolean {
  const expressions = patterns.map((pattern) => {
    let source = "^";
    for (const character of pattern) {
      if (character === "*") source += ".*";
      else if (character === "?") source += ".";
      else source += character.replace(/[\\^$.*+?()[\]{}|]/g, "\\$&");
    }
    return new RegExp(`${source}$`);
  });
  return (name) => expressions.some((expression) => expression.test(name));
}

function localHeader(entry: ZipEntry): Buffer {
  const header = Buffer.alloc(30);
  header.writeUInt32LE(LOCAL_FILE_SIGNATURE, 0);
  header.writeUInt16LE(20, 4);
  // Sizes are written up front, so a data descriptor is never needed.
  header.writeUInt16LE(entry.flags & ~DATA_DESCRIPTOR_FLAG, 6);
  header.writeUInt16LE(entry.method, 8);
  header.writeUInt16LE(entry.dosTime, 10);
  header.writeUInt16LE(entry.dosDate, 12);
  header.writeUInt32LE(entry.crc32, 14);
  header.writeUInt32LE(entry.compressedSize, 18);
  header.writeUInt32LE(entry.uncompressedSize, 22);
  header.writeUInt16LE(entry.nameBytes.length, 26);
  header.writeUInt16LE(0, 28);
  return header;
}

function centralHeader(entry: ZipEntry, localHeaderOffset: number): Buffer {
  const header = Buffer.alloc(46);
  header.writeUInt32LE(CENTRAL_DIRECTORY_SIGNATURE, 0);
  header.writeUInt16LE(entry.versionMadeBy, 4);
  header.writeUInt16LE(20, 6);
  header.writeUInt16LE(entry.flags & ~DATA_DESCRIPTOR_FLAG, 8);
  header.writeUInt16LE(entry.method, 10);
  header.writeUInt16LE(entry.dosTime, 12);
  header.writeUInt16LE(entry.dosDate, 14);
  header.writeUInt32LE(entry.crc32, 16);
  header.writeUInt32LE(entry.compressedSize, 20);
  header.writeUInt32LE(entry.uncompressedSize, 24);
  header.writeUInt16LE(entry.nameBytes.length, 28);
  header.writeUInt16LE(0, 30);
  header.writeUInt16LE(0, 32);
  header.writeUInt16LE(0, 34);
  header.writeUInt16LE(0, 36);
  header.writeUInt32LE(entry.externalAttributes, 38);
  header.writeUInt32LE(localHeaderOffset, 42);
  return header;
}

async function copyRange(
  input: FileHandle,
  output: FileHandle,
  start: number,
  length: number,
): Promise<void> {
  let copied = 0;
  while (copied < length) {
    const size = Math.min(COPY_CHUNK_BYTES, length - copied);
    const buffer = await readExactly(input, start + copied, size);
    if (buffer.length === 0) {
      throw zipError("A ZIP entry ended before its recorded size.");
    }
    await writeAll(output, buffer);
    copied += buffer.length;
  }
}

/**
 * Rewrites `archivePath` without the entries matching `patterns` (wildcards
 * `*` and `?`), preserving every kept entry's compression method and bytes.
 * This replaces `zip -d` and works without Info-ZIP installed.
 */
export async function removeZipEntries(
  archivePath: string,
  patterns: readonly string[],
): Promise<number> {
  const entries = await readZipEntries(archivePath);
  if (patterns.length === 0) return 0;

  const matches = patternMatcher(patterns);
  const kept = entries.filter((entry) => !matches(entry.name));
  const removed = entries.length - kept.length;
  if (removed === 0) return 0;
  if (kept.length >= ZIP64_SENTINEL_16) {
    throw zipError("The rewritten archive would need ZIP64, which is not supported.");
  }

  const temporary = `${archivePath}.${process.pid}.tmp`;
  const input = await open(archivePath, "r");
  let output: FileHandle | null = null;
  try {
    const info = await input.stat();
    output = await open(temporary, "w");

    let offset = 0;
    const central: Array<{ header: Buffer; nameBytes: Buffer }> = [];
    for (const entry of kept) {
      const dataOffset = await entryDataOffset(input, info.size, entry);
      if (offset + 30 + entry.nameBytes.length + entry.compressedSize >= ZIP64_SENTINEL_32) {
        throw zipError("The rewritten archive would need ZIP64, which is not supported.");
      }
      const header = localHeader(entry);
      await writeAll(output, header);
      await writeAll(output, entry.nameBytes);
      await copyRange(input, output, dataOffset, entry.compressedSize);
      central.push({ header: centralHeader(entry, offset), nameBytes: entry.nameBytes });
      offset += header.length + entry.nameBytes.length + entry.compressedSize;
    }

    let centralSize = 0;
    for (const item of central) {
      await writeAll(output, item.header);
      await writeAll(output, item.nameBytes);
      centralSize += item.header.length + item.nameBytes.length;
    }

    if (offset + centralSize >= ZIP64_SENTINEL_32) {
      throw zipError("The rewritten archive would need ZIP64, which is not supported.");
    }

    const end = Buffer.alloc(22);
    end.writeUInt32LE(EOCD_SIGNATURE, 0);
    end.writeUInt16LE(0, 4);
    end.writeUInt16LE(0, 6);
    end.writeUInt16LE(kept.length, 8);
    end.writeUInt16LE(kept.length, 10);
    end.writeUInt32LE(centralSize, 12);
    end.writeUInt32LE(offset, 16);
    end.writeUInt16LE(0, 20);
    await writeAll(output, end);

    await output.close();
    output = null;
    await rename(temporary, archivePath);
    return removed;
  } catch (error) {
    await output?.close().catch(() => undefined);
    await rm(temporary, { force: true });
    throw error;
  } finally {
    await input.close();
  }
}
