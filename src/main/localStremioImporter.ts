import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

export const STREMIO_SYNC_STORAGE_KEYS = [
  'profile',
  'library_recent',
  'streams',
  'content_settings',
  'search_history',
  'notifications',
  'streaming_server_urls',
  'stream_presets',
  'schema_version',
  'dismissed_events',
] as const;

const LEGACY_ADDON_STORAGE_KEYS = ['addons', 'addonCollection', 'addon_collection'] as const;

const OFFICIAL_STREMIO_ADDON_IDS = new Set([
  'com.linvo.cinemeta',
  'org.stremio.cinemeta',
  'org.stremio.local',
  'org.stremio.opensubtitles',
  'org.stremio.opensubtitlesv3',
  'org.stremio.youtube',
  'com.stremio.youtube',
  'org.stremio.publicdomainmovies',
  'com.stremio.watchhub',
  'org.stremio.watchhub',
]);

export interface LocalStremioProfileRaw {
  auth?: {
    key?: string;
    user?: Record<string, unknown>;
  } | null;
  addons?: unknown[];
  addonsLocked?: boolean;
  settings?: Record<string, unknown>;
}

export interface LocalStremioImportResult {
  found: boolean;
  sourcePath?: string;
  storageEntries: Record<string, string>;
  authKey?: string;
  profile?: LocalStremioProfileRaw;
  libraryRecent?: unknown;
  customAddonCount: number;
}

const STREMIO_ORIGINS = new Set([
  'https://web.stremio.com',
  'https://web.strem.io',
  'https://app.strem.io',
  'http://127.0.0.1:11470',
  'http://localhost:11470',
]);

function getAddonDedupKey(entry: unknown): string {
  if (!entry || typeof entry !== 'object') return '';
  const obj = entry as { transportUrl?: unknown; manifest?: { id?: unknown } };
  if (typeof obj.transportUrl === 'string' && obj.transportUrl.trim()) {
    return `url:${obj.transportUrl.trim().toLowerCase()}`;
  }
  if (typeof obj.manifest?.id === 'string' && obj.manifest.id.trim()) {
    return `id:${obj.manifest.id.trim().toLowerCase()}`;
  }
  return '';
}

export function isCustomStremioAddon(entry: unknown): boolean {
  if (!entry || typeof entry !== 'object') return false;
  const obj = entry as {
    transportUrl?: unknown;
    flags?: { official?: unknown };
    manifest?: { id?: unknown };
  };
  if (obj.flags?.official === true) return false;
  const id = typeof obj.manifest?.id === 'string' ? obj.manifest.id.trim().toLowerCase() : '';
  if (id && OFFICIAL_STREMIO_ADDON_IDS.has(id)) return false;
  const hasUrl = typeof obj.transportUrl === 'string' && /^https?:\/\//i.test(obj.transportUrl.trim());
  return Boolean(hasUrl || id);
}

export function countCustomStremioAddons(rawAddons: unknown): number {
  if (!Array.isArray(rawAddons)) return 0;
  let count = 0;
  for (const entry of rawAddons) {
    if (isCustomStremioAddon(entry)) count++;
  }
  return count;
}

/**
 * Merges addons from an imported local Stremio profile into an existing Stremio Web profile
 * without wiping guest sessions or duplicating already-installed addons.
 */
export function mergeStremioProfiles(
  existingProfile: LocalStremioProfileRaw | null | undefined,
  importedProfile: LocalStremioProfileRaw | null | undefined,
): { profile: LocalStremioProfileRaw; addedAddons: number; totalAddons: number } {
  const existingHasAuth = Boolean(existingProfile?.auth?.key?.trim());
  const importedHasAuth = Boolean(importedProfile?.auth?.key?.trim());

  const base: LocalStremioProfileRaw =
    importedHasAuth && !existingHasAuth
      ? { ...(importedProfile ?? {}) }
      : existingProfile
        ? { ...existingProfile }
        : { auth: null, addons: [], addonsLocked: false, settings: {}, ...(importedProfile ?? {}) };

  const primaryList = Array.isArray(base.addons) ? [...base.addons] : [];
  const secondaryList =
    importedHasAuth && !existingHasAuth
      ? Array.isArray(existingProfile?.addons)
        ? existingProfile.addons
        : []
      : Array.isArray(importedProfile?.addons)
        ? importedProfile.addons
        : [];

  const seen = new Set<string>();
  const merged: unknown[] = [];
  for (const item of primaryList) {
    const key = getAddonDedupKey(item);
    if (key && seen.has(key)) continue;
    if (key) seen.add(key);
    merged.push(item);
  }

  let addedAddons = 0;
  for (const item of secondaryList) {
    const key = getAddonDedupKey(item);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    merged.push(item);
    addedAddons++;
  }

  base.addons = merged;
  if (base.auth === undefined) {
    base.auth = null;
  }
  return {
    profile: base,
    addedAddons,
    totalAddons: merged.length,
  };
}

/**
 * Pure TypeScript Snappy block uncompressor (used by Chromium LevelDB SSTables).
 */
export function snappyUncompress(src: Buffer): Buffer {
  let pos = 0;
  let shift = 0;
  let uncompressedLen = 0;

  while (pos < src.length) {
    const b = src[pos++];
    uncompressedLen += (b & 0x7f) * Math.pow(2, shift);
    if ((b & 0x80) === 0) break;
    shift += 7;
  }

  if (!Number.isSafeInteger(uncompressedLen) || uncompressedLen < 0 || uncompressedLen > 64 * 1024 * 1024) {
    throw new Error(`Invalid Snappy uncompressed length: ${uncompressedLen}`);
  }

  const out = Buffer.alloc(uncompressedLen);
  let outPos = 0;

  while (pos < src.length) {
    const tag = src[pos++];
    const tagType = tag & 0x03;

    if (tagType === 0) {
      let len = (tag >>> 2) + 1;
      if (len > 60) {
        const extra = len - 60;
        if (pos + extra > src.length) {
          throw new Error('Truncated Snappy literal length');
        }
        len = 0;
        for (let i = 0; i < extra; i++) {
          len |= (src[pos++] ?? 0) << (i * 8);
        }
        len = (len >>> 0) + 1;
      }
      if (len <= 0 || pos + len > src.length || outPos + len > out.length) {
        throw new Error(`Invalid Snappy literal bounds: len=${len} pos=${pos} outPos=${outPos}`);
      }
      src.copy(out, outPos, pos, pos + len);
      pos += len;
      outPos += len;
    } else {
      let len: number;
      let offset: number;
      if (tagType === 1) {
        if (pos + 1 > src.length) throw new Error('Truncated Snappy copy1');
        len = ((tag >>> 2) & 0x07) + 4;
        offset = ((tag & 0xe0) << 3) | (src[pos++] ?? 0);
      } else if (tagType === 2) {
        if (pos + 2 > src.length) throw new Error('Truncated Snappy copy2');
        len = (tag >>> 2) + 1;
        offset = (src[pos] ?? 0) | ((src[pos + 1] ?? 0) << 8);
        pos += 2;
      } else {
        if (pos + 4 > src.length) throw new Error('Truncated Snappy copy4');
        len = (tag >>> 2) + 1;
        offset =
          ((src[pos] ?? 0) |
            ((src[pos + 1] ?? 0) << 8) |
            ((src[pos + 2] ?? 0) << 16) |
            ((src[pos + 3] ?? 0) << 24)) >>>
          0;
        pos += 4;
      }
      if (offset <= 0 || offset > outPos || outPos + len > out.length) {
        throw new Error(`Invalid Snappy back-reference offset ${offset} len ${len} at ${outPos}`);
      }
      for (let i = 0; i < len; i++) {
        out[outPos] = out[outPos - offset];
        outPos++;
      }
    }
  }

  return out.subarray(0, outPos);
}

function readVarint(buf: Buffer, offset: number): { value: number; next: number } {
  let result = 0;
  let shift = 0;
  let pos = offset;
  while (pos < buf.length) {
    if (shift > 56) {
      return { value: 0, next: pos };
    }
    const b = buf[pos++];
    result += (b & 0x7f) * Math.pow(2, shift);
    if ((b & 0x80) === 0) return { value: result, next: pos };
    shift += 7;
  }
  return { value: 0, next: pos };
}

function readSstableBlock(fileBuf: Buffer, offset: number, size: number): Buffer {
  if (
    !Number.isSafeInteger(offset) ||
    !Number.isSafeInteger(size) ||
    offset < 0 ||
    size < 0 ||
    offset + size >= fileBuf.length
  ) {
    throw new Error(`Invalid LevelDB block bounds: offset=${offset}, size=${size}`);
  }
  const compressionType = fileBuf[offset + size];
  const raw = fileBuf.subarray(offset, offset + size);
  if (compressionType === 0) return raw;
  if (compressionType === 1) return snappyUncompress(raw);
  throw new Error(`Unsupported LevelDB compression type: ${compressionType}`);
}

function iterBlockEntries(block: Buffer): Array<{ key: Buffer; value: Buffer }> {
  if (block.length < 4) return [];
  const numRestarts = block.readUInt32LE(block.length - 4);
  const limit = block.length - 4 - numRestarts * 4;
  if (limit < 0) return [];

  let pos = 0;
  let prevKey = Buffer.alloc(0);
  const entries: Array<{ key: Buffer; value: Buffer }> = [];

  while (pos < limit) {
    const shared = readVarint(block, pos);
    pos = shared.next;
    const nonShared = readVarint(block, pos);
    pos = nonShared.next;
    const valLen = readVarint(block, pos);
    pos = valLen.next;

    if (pos + nonShared.value + valLen.value > limit) break;

    const keyDelta = block.subarray(pos, pos + nonShared.value);
    pos += nonShared.value;
    const value = block.subarray(pos, pos + valLen.value);
    pos += valLen.value;

    const fullKey = Buffer.concat([prevKey.subarray(0, shared.value), keyDelta]);
    prevKey = fullKey;
    entries.push({ key: fullKey, value });
  }

  return entries;
}

export function decodeChromiumString(buf: Buffer): string {
  if (buf.length === 0) return '';
  const encoding = buf[0];
  const payload = buf.subarray(1);
  return encoding === 0 ? payload.toString('utf16le') : payload.toString('utf8');
}

interface ParsedLocalStorageRecord {
  origin: string;
  keyName: string;
  seq: number;
  deleted: boolean;
  value: Buffer;
}

function parseChromiumLocalStorageKey(
  userKey: Buffer,
): { origin: string; keyName: string } | null {
  if (userKey.length < 4 || userKey[0] !== 0x5f) return null; // '_' prefix
  const nul = userKey.indexOf(0, 1);
  if (nul <= 1 || nul + 1 >= userKey.length) return null;
  const origin = userKey.subarray(1, nul).toString('utf8');
  const keyName = decodeChromiumString(userKey.subarray(nul + 1));
  if (!keyName) return null;
  return { origin, keyName };
}

function readLdbRecords(filePath: string): ParsedLocalStorageRecord[] {
  const buf = readFileSync(filePath);
  if (buf.length < 48) return [];

  const footer = buf.subarray(buf.length - 48);
  // Verify LevelDB table magic number (0xdb4775248b80fb57 little-endian)
  const magic = footer.readBigUInt64LE(40);
  if (magic !== 0xdb4775248b80fb57n) return [];
  const metaOff = readVarint(footer, 0);
  const metaSize = readVarint(footer, metaOff.next);
  const idxOff = readVarint(footer, metaSize.next);
  const idxSize = readVarint(footer, idxOff.next);

  const indexBlock = readSstableBlock(buf, idxOff.value, idxSize.value);
  const indexEntries = iterBlockEntries(indexBlock);
  const records: ParsedLocalStorageRecord[] = [];

  for (const idxEntry of indexEntries) {
    const dataOff = readVarint(idxEntry.value, 0);
    const dataSize = readVarint(idxEntry.value, dataOff.next);
    const dataBlock = readSstableBlock(buf, dataOff.value, dataSize.value);

    for (const entry of iterBlockEntries(dataBlock)) {
      if (entry.key.length < 8) continue;
      const userKey = entry.key.subarray(0, entry.key.length - 8);
      const valType = entry.key[entry.key.length - 8];
      const seq =
        entry.key.readUInt32LE(entry.key.length - 7) +
        entry.key.readUInt16LE(entry.key.length - 3) * 0x100000000;

      const parsedKey = parseChromiumLocalStorageKey(userKey);
      if (!parsedKey) continue;

      records.push({
        origin: parsedKey.origin,
        keyName: parsedKey.keyName,
        seq,
        deleted: valType === 0,
        value: entry.value,
      });
    }
  }

  return records;
}

/**
 * Parses LevelDB Write-Ahead Log (.log) files for recent unflushed writes.
 */
function readWalRecords(filePath: string): ParsedLocalStorageRecord[] {
  const buf = readFileSync(filePath);
  const BLOCK_SIZE = 32768;
  const HEADER_SIZE = 7;
  const logicalBatches: Buffer[] = [];
  let fragments: Buffer[] = [];

  for (let blockStart = 0; blockStart < buf.length; blockStart += BLOCK_SIZE) {
    const blockEnd = Math.min(blockStart + BLOCK_SIZE, buf.length);
    let pos = blockStart;

    while (pos + HEADER_SIZE <= blockEnd) {
      const length = buf.readUInt16LE(pos + 4);
      const recordType = buf[pos + 6];
      pos += HEADER_SIZE;

      if (recordType === 0 || pos + length > blockEnd) break;
      const chunk = buf.subarray(pos, pos + length);
      pos += length;

      if (recordType === 1) {
        // FULL
        logicalBatches.push(chunk);
        fragments = [];
      } else if (recordType === 2) {
        // FIRST
        fragments = [chunk];
      } else if (recordType === 3) {
        // MIDDLE
        if (fragments.length > 0) fragments.push(chunk);
      } else if (recordType === 4) {
        // LAST
        if (fragments.length > 0) {
          fragments.push(chunk);
          logicalBatches.push(Buffer.concat(fragments));
          fragments = [];
        }
      }
    }
  }

  const records: ParsedLocalStorageRecord[] = [];

  for (const batch of logicalBatches) {
    if (batch.length < 12) continue;
    const baseSeq = Number(batch.readBigUInt64LE(0));
    const count = batch.readUInt32LE(8);
    let pos = 12;

    for (let i = 0; i < count && pos < batch.length; i++) {
      const opType = batch[pos++];
      if (opType !== 0 && opType !== 1) break;
      const keyLen = readVarint(batch, pos);
      pos = keyLen.next;
      if (pos + keyLen.value > batch.length) break;
      const userKey = batch.subarray(pos, pos + keyLen.value);
      pos += keyLen.value;

      let value: Buffer = Buffer.alloc(0);
      if (opType === 1) {
        const valLen = readVarint(batch, pos);
        pos = valLen.next;
        if (pos + valLen.value > batch.length) break;
        value = batch.subarray(pos, pos + valLen.value);
        pos += valLen.value;
      }

      const parsedKey = parseChromiumLocalStorageKey(userKey);
      if (!parsedKey) continue;

      records.push({
        origin: parsedKey.origin,
        keyName: parsedKey.keyName,
        seq: baseSeq + i,
        deleted: opType === 0,
        value,
      });
    }
  }

  return records;
}

export function getDefaultStremioStorageDirs(): string[] {
  const localAppData = process.env.LOCALAPPDATA ?? '';
  const appData = process.env.APPDATA ?? '';
  const programFiles = process.env.ProgramFiles ?? 'C:\\Program Files';
  const programFilesX86 = process.env['ProgramFiles(x86)'] ?? 'C:\\Program Files (x86)';
  const candidates: string[] = [];

  if (localAppData) {
    // Stremio 5 (WebView2, per-user install)
    candidates.push(
      join(
        localAppData,
        'Programs',
        'Stremio',
        'stremio-shell-ng.exe.WebView2',
        'EBWebView',
        'Default',
        'Local Storage',
        'leveldb',
      ),
    );
    // Stremio 5 (WebView2, alternate per-user data path)
    candidates.push(
      join(
        localAppData,
        'stremio-shell-ng',
        'EBWebView',
        'Default',
        'Local Storage',
        'leveldb',
      ),
    );
    // Stremio 4 (QtWebEngine)
    candidates.push(
      join(
        localAppData,
        'Smart Code ltd',
        'Stremio',
        'cache',
        'QtWebEngine',
        'Default',
        'Local Storage',
        'leveldb',
      ),
    );
  }

  // Stremio 5 (WebView2, system-wide install)
  candidates.push(
    join(
      programFiles,
      'Stremio',
      'stremio-shell-ng.exe.WebView2',
      'EBWebView',
      'Default',
      'Local Storage',
      'leveldb',
    ),
  );
  candidates.push(
    join(
      programFilesX86,
      'Stremio',
      'stremio-shell-ng.exe.WebView2',
      'EBWebView',
      'Default',
      'Local Storage',
      'leveldb',
    ),
  );

  if (appData) {
    candidates.push(join(appData, 'stremio', 'Local Storage', 'leveldb'));
  }

  return Array.from(new Set(candidates));
}

export function readStremioLevelDbDirectory(dir: string): LocalStremioImportResult {
  if (!existsSync(dir)) {
    return { found: false, storageEntries: {}, customAddonCount: 0 };
  }

  const latestByKey = new Map<string, ParsedLocalStorageRecord>();
  let files: string[];
  try {
    files = readdirSync(dir);
  } catch {
    return { found: false, storageEntries: {}, customAddonCount: 0 };
  }

  for (const filename of files) {
    const fullPath = join(dir, filename);
    let recs: ParsedLocalStorageRecord[] = [];
    try {
      if (filename.endsWith('.ldb') || filename.endsWith('.sst')) {
        recs = readLdbRecords(fullPath);
      } else if (filename.endsWith('.log')) {
        recs = readWalRecords(fullPath);
      } else {
        continue;
      }
    } catch {
      // Skip locked or partially flushed files gracefully
      continue;
    }

    for (const rec of recs) {
      if (!STREMIO_ORIGINS.has(rec.origin)) continue;
      const existing = latestByKey.get(rec.keyName);
      if (!existing || rec.seq > existing.seq) {
        latestByKey.set(rec.keyName, rec);
      }
    }
  }

  const wantedKeys = new Set<string>(STREMIO_SYNC_STORAGE_KEYS);
  const legacyAddonKeys = new Set<string>(LEGACY_ADDON_STORAGE_KEYS);
  const storageEntries: Record<string, string> = {};
  const legacyAddons: unknown[] = [];

  for (const [keyName, rec] of latestByKey) {
    if (rec.deleted) continue;
    if (wantedKeys.has(keyName)) {
      storageEntries[keyName] = decodeChromiumString(rec.value);
    } else if (legacyAddonKeys.has(keyName)) {
      try {
        const parsed = JSON.parse(decodeChromiumString(rec.value)) as unknown;
        if (Array.isArray(parsed)) {
          legacyAddons.push(...parsed);
        } else if (parsed && typeof parsed === 'object' && Array.isArray((parsed as { addons?: unknown }).addons)) {
          legacyAddons.push(...(parsed as { addons: unknown[] }).addons);
        }
      } catch {
        // Ignore malformed legacy addon storage
      }
    }
  }

  let profile: LocalStremioProfileRaw | undefined;
  let authKey: string | undefined;
  let libraryRecent: unknown;

  if (storageEntries.profile) {
    try {
      const parsed = JSON.parse(storageEntries.profile) as LocalStremioProfileRaw;
      profile = parsed;
      if (typeof parsed?.auth?.key === 'string' && parsed.auth.key.trim().length > 0) {
        authKey = parsed.auth.key.trim();
      }
    } catch {
      // Ignore malformed profile JSON
    }
  }

  // Stremio 4 guest profiles may store installed addons in a separate `addons` / `addonCollection` key
  if (legacyAddons.length > 0) {
    const merged = mergeStremioProfiles(profile, { auth: null, addons: legacyAddons });
    profile = merged.profile;
    storageEntries.profile = JSON.stringify(profile);
  }

  if (Object.keys(storageEntries).length === 0) {
    return { found: false, storageEntries: {}, customAddonCount: 0 };
  }

  if (storageEntries.library_recent) {
    try {
      libraryRecent = JSON.parse(storageEntries.library_recent);
    } catch {
      // Ignore malformed library_recent JSON
    }
  }

  const customAddonCount = countCustomStremioAddons(profile?.addons);

  return {
    found: true,
    sourcePath: dir,
    storageEntries,
    authKey,
    profile,
    libraryRecent,
    customAddonCount,
  };
}

function scoreLocalImportCandidate(result: LocalStremioImportResult): number {
  if (!result.found) return -1;
  let score = 1;
  if (result.authKey) score += 1000;
  score += result.customAddonCount * 60;
  score += (Array.isArray(result.profile?.addons) ? result.profile.addons.length : 0) * 5;
  if (result.libraryRecent) score += 25;
  return score;
}

export function importLocalStremioData(
  customDirs?: string[],
): LocalStremioImportResult {
  const dirs = customDirs ?? getDefaultStremioStorageDirs();
  let best: LocalStremioImportResult = { found: false, storageEntries: {}, customAddonCount: 0 };
  let bestScore = -1;

  for (const dir of dirs) {
    const result = readStremioLevelDbDirectory(dir);
    if (!result.found) continue;
    const score = scoreLocalImportCandidate(result);
    if (score > bestScore) {
      best = result;
      bestScore = score;
    }
  }
  return best;
}
