/**
 * The executor demo's `verify` scan: finds a downstream credential, private
 * JWK members and the demo tool's body marker in files, including the pinned
 * Harness's Zstandard-compressed JSONL session logs. Findings name the file and
 * byte offsets, never the matched value.
 */
import { lstatSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import * as zlib from 'node:zlib';

/** A literal value that must not appear, and the name findings use for it. */
export interface Secret {
  name: string;
  value: string;
}

/** Files to scan. `session` targets are also checked for the body marker. */
export interface ScanTarget {
  label: string;
  root: string;
  files: string[];
  session: boolean;
}

export interface ScanResult {
  scanned: number;
  findings: string[];
}

const ZSTD_MAGIC = 0xfd2fb528;
const SKIPPABLE_MAGIC_MASK = 0xfffffff0;
const SKIPPABLE_MAGIC = 0x184d2a50;
const PRIVATE_JWK_MEMBER = /"d"\s*:/g;

/**
 * Every regular file under a path, not following symbolic links.
 * @param path - a file or directory.
 * @returns absolute or relative file paths, in the form `path` was given.
 */
export function walk(path: string, files: string[] = []): string[] {
  const stats = lstatSync(path);
  if (stats.isSymbolicLink()) return files;
  if (stats.isDirectory()) {
    for (const entry of readdirSync(path)) walk(join(path, entry), files);
  } else if (stats.isFile()) {
    files.push(path);
  }
  return files;
}

/**
 * Whether bytes are complete JSONL: non-empty, newline-terminated, and every
 * line valid JSON. A last check that the decompressed log is whole.
 */
export function wholeJsonLines(bytes: Buffer): boolean {
  const text = bytes.toString('utf8');
  if (text.length === 0 || !text.endsWith('\n')) return false;
  return text
    .slice(0, -1)
    .split('\n')
    .every((line) => {
      try {
        JSON.parse(line);
        return true;
      } catch {
        return false;
      }
    });
}

/**
 * Split a Zstandard stream into its frames (RFC 8878, section 3.1). Node's
 * decoder stops after the first frame, and the Harness appends one frame per
 * write, so each frame is decompressed on its own. Skippable frames are
 * dropped.
 * @throws when a frame is malformed or cut off.
 */
export function zstdFrames(bytes: Buffer): Buffer[] {
  const frames: Buffer[] = [];
  let at = 0;
  const need = (end: number) => {
    if (end > bytes.length) throw new Error(`Zstandard frame cut off at byte ${bytes.length}`);
  };
  while (at < bytes.length) {
    need(at + 4);
    const magic = bytes.readUInt32LE(at);
    if ((magic & SKIPPABLE_MAGIC_MASK) >>> 0 === SKIPPABLE_MAGIC) {
      need(at + 8);
      at += 8 + bytes.readUInt32LE(at + 4);
      need(at);
      continue;
    }
    if (magic !== ZSTD_MAGIC) throw new Error(`no Zstandard frame at byte ${at}`);
    const start = at;
    need(at + 5);
    const descriptor = bytes[at + 4] ?? 0;
    const singleSegment = (descriptor & 0x20) !== 0;
    const checksum = (descriptor & 0x04) !== 0;
    const dictionaryIdSize = [0, 1, 2, 4][descriptor & 0x03] ?? 0;
    const contentSizeFlag = descriptor >> 6;
    const contentSizeSize =
      contentSizeFlag === 0 ? (singleSegment ? 1 : 0) : ([0, 2, 4, 8][contentSizeFlag] ?? 0);
    at += 5 + (singleSegment ? 0 : 1) + dictionaryIdSize + contentSizeSize;
    for (let last = false; !last;) {
      need(at + 3);
      const header = bytes.readUIntLE(at, 3);
      last = (header & 1) === 1;
      const type = (header >> 1) & 0x03;
      const size = header >>> 3;
      if (type === 3) throw new Error(`reserved Zstandard block type at byte ${at}`);
      at += 3 + (type === 1 ? 1 : size);
      need(at);
    }
    if (checksum) at += 4;
    need(at);
    frames.push(bytes.subarray(start, at));
  }
  return frames;
}

type Contents = { label: string; bytes: Buffer } | { error: string };

/** A file as scanned: its bytes, or the decompressed stream of a Zstandard log. */
export function contents(file: string): Contents {
  let raw: Buffer;
  try {
    raw = readFileSync(file);
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) };
  }
  if ((raw.length >= 4 && raw.readUInt32LE(0) === ZSTD_MAGIC) || file.endsWith('.zstd')) {
    if (!('zstdDecompressSync' in zlib)) {
      return {
        error: 'Zstandard-compressed and this Node has no zstd support (needs 22.15 or later)',
      };
    }
    let plain: Buffer;
    try {
      plain = Buffer.concat(zstdFrames(raw).map((frame) => zlib.zstdDecompressSync(frame)));
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return { error: `cannot decompress: ${message}; stop the Harness and retry` };
    }
    if (!wholeJsonLines(plain)) {
      return { error: 'decompressed output is not whole JSON lines; stop the Harness and retry' };
    }
    return { label: ' (decompressed)', bytes: plain };
  }
  return { label: '', bytes: raw };
}

function offsetsOf(bytes: Buffer, needle: string): number[] {
  const found: number[] = [];
  const pattern = Buffer.from(needle);
  for (let at = bytes.indexOf(pattern); at !== -1; at = bytes.indexOf(pattern, at + 1)) {
    found.push(at);
  }
  return found;
}

function regexOffsets(bytes: Buffer, regex: RegExp): number[] {
  return [...bytes.toString('latin1').matchAll(regex)].map((match) => match.index);
}

/**
 * Scan targets for the secrets, for private JWK members (`"d"` followed by a
 * colon) and, in session targets, for the body marker. An empty session
 * target or an unreadable file is a finding too.
 */
export function scan(targets: ScanTarget[], secrets: Secret[], marker: string): ScanResult {
  const findings: string[] = [];
  let scanned = 0;
  for (const target of targets) {
    if (target.session && target.files.length === 0) {
      findings.push(`${target.root}: session output is empty`);
    }
    for (const file of target.files) {
      const read = contents(file);
      if ('error' in read) {
        findings.push(`${file}: unreadable: ${read.error}`);
        continue;
      }
      scanned++;
      const report = (what: string, offsets: number[]) => {
        if (offsets.length === 0) return;
        const shown = offsets.slice(0, 5).join(', ') + (offsets.length > 5 ? ', …' : '');
        findings.push(`${file}${read.label}: ${what} at byte ${shown}`);
      };
      for (const secret of secrets) report(secret.name, offsetsOf(read.bytes, secret.value));
      report('private JWK member "d"', regexOffsets(read.bytes, PRIVATE_JWK_MEMBER));
      if (target.session) report(`tool body marker ${marker}`, offsetsOf(read.bytes, marker));
    }
  }
  return { scanned, findings };
}
