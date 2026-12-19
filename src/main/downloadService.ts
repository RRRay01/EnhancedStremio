import { randomUUID } from 'node:crypto';
import {
  createWriteStream,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
  type WriteStream,
} from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import type { LookupFunction } from 'node:net';
import { extname, join, relative, resolve } from 'node:path';
import type {
  DownloadItem,
  DownloadListResponse,
  DownloadStartRequest,
} from '../shared/types';
import type { LocalStreamProxy } from './localStreamProxy';
import {
  createSafeIpv4Lookup,
  isAllowedLocalStreamingServerUrl,
  validateOutboundHttpUrl,
} from './safeNet';
import type { SettingsStore } from './settingsStore';
import type { StreamUrlResolver } from './streamUrlResolver';

const SERVER_BASE_URL = 'http://127.0.0.1:11470';
const MAX_CONCURRENT_DOWNLOADS = 2;
const MAX_REDIRECTS = 6;
const PROGRESS_EMIT_INTERVAL_MS = 250;
const SOCKET_TIMEOUT_MS = 30_000;
const VALID_INFO_HASH_RE = /^[a-f0-9]{40}$/i;
const VALID_IMDB_ID_RE = /^tt\d+$/i;
const GENERIC_DOWNLOAD_TITLE_RE =
  /^(?:stremio(?:\s*[-–—:|]\s*(?:freedom to stream|video))?|tt\d+)(?:\s*[-–—:|]?\s*S\d{1,2}E\d{1,2}.*)?$/i;

function isGenericOrMissingTitle(title: string | undefined): boolean {
  const trimmed = (title ?? '').trim();
  if (!trimmed) return true;
  return GENERIC_DOWNLOAD_TITLE_RE.test(trimmed);
}

function buildMetahubPosterUrl(imdbId: string): string {
  return `https://images.metahub.space/poster/medium/${encodeURIComponent(imdbId)}/img`;
}

function cleanTitleFromFilenameHint(hint?: string): string {
  if (!hint) return '';
  const firstLine = hint.split('\n')[0]?.trim() ?? '';
  const withoutExt = firstLine.replace(/\.[a-z0-9]{2,5}$/i, '');
  const stripped = withoutExt
    .replace(/^\[[^\]]+\]\s*/, '')
    .replace(/[\s._-]+S\d{1,2}E\d{1,2}.*$/i, '')
    .replace(/[\s._-]+(?:2160p|1080p|720p|480p|4k|webrip|web-dl|bluray|hevc|x265|x264).*$/i, '')
    .replace(/[._]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return stripped;
}

const safeDownloadLookup = createSafeIpv4Lookup(false) as unknown as LookupFunction;
const localServerLookup = createSafeIpv4Lookup(true) as unknown as LookupFunction;

function sanitizeFileName(raw: string): string {
  const cleaned = raw
    .replace(/[<>:"/\\|?*\x00-\x1f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 120);
  return cleaned || 'Stremio-Video';
}

function inferExtension(filenameHint?: string, sourceUrl?: string): string {
  const candidates = [filenameHint ?? '', sourceUrl ?? ''];
  for (const c of candidates) {
    const clean = c.split('?')[0].split('#')[0];
    const ext = extname(clean).toLowerCase();
    if (['.mkv', '.mp4', '.webm', '.avi', '.mov', '.m4v'].includes(ext)) {
      return ext;
    }
  }
  return '.mkv';
}

interface ActiveTransfer {
  req: http.ClientRequest | null;
  outStream: WriteStream | null;
  aborted: boolean;
  pauseRequested: boolean;
  cancelRequested: boolean;
  deleteOnClose: boolean;
}

export class DownloadService {
  private readonly manifestPath: string;
  private readonly defaultDownloadDir: string;
  private readonly items = new Map<string, DownloadItem>();
  private readonly activeTransfers = new Map<string, ActiveTransfer>();
  private lastEmitAt = 0;

  private readonly httpAgent = new http.Agent({
    keepAlive: true,
    maxSockets: 6,
    family: 4,
    lookup: safeDownloadLookup,
  });
  private readonly httpsAgent = new https.Agent({
    keepAlive: true,
    maxSockets: 6,
    family: 4,
    lookup: safeDownloadLookup,
  });
  private readonly localHttpAgent = new http.Agent({
    keepAlive: true,
    maxSockets: 4,
    family: 4,
    lookup: localServerLookup,
  });

  private readonly allowLocalhostForTest: boolean;

  constructor(
    userDataDir: string,
    defaultVideosDir: string,
    private readonly settingsStore: SettingsStore,
    private readonly onChanged: (state: DownloadListResponse) => void,
    private readonly urlResolver?: StreamUrlResolver,
    private readonly localStreamProxy?: LocalStreamProxy,
    options?: { allowLocalhostForTest?: boolean },
  ) {
    this.allowLocalhostForTest = Boolean(options?.allowLocalhostForTest);
    this.manifestPath = join(userDataDir, 'downloads.json');
    this.defaultDownloadDir = join(defaultVideosDir, 'Stremio Enhanced');
    this.loadManifest();
    if (!this.allowLocalhostForTest) {
      void this.backfillMissingMetadata();
    }
  }

  private isTestLoopbackUrl(parsed: URL): boolean {
    if (!this.allowLocalhostForTest) return false;
    const host = parsed.hostname.toLowerCase();
    return (parsed.protocol === 'http:' || parsed.protocol === 'https:') &&
      (host === '127.0.0.1' || host === 'localhost');
  }

  private validateDownloadUrl(rawUrl: string, allowLocalStreamingServer: boolean): URL | null {
    const validated = validateOutboundHttpUrl(rawUrl, { allowLocalStreamingServer });
    if (validated) return validated;
    if (this.allowLocalhostForTest) {
      try {
        const parsed = new URL(rawUrl);
        if (this.isTestLoopbackUrl(parsed)) return parsed;
      } catch {
        return null;
      }
    }
    return null;
  }

  getDownloadDirectory(): string {
    const configured = this.settingsStore.get().downloads.directory.trim();
    return configured || this.defaultDownloadDir;
  }

  /**
   * Validates that a local media/subtitle file is either inside the current offline downloads
   * directory OR is an exact canonical match to a registered DownloadItem (preserving playback
   * of previously downloaded files even after the user changes `downloads.directory`).
   */
  resolveAllowedLocalPath(candidatePath: string, allowedExts: Set<string>): string | null {
    if (!candidatePath || typeof candidatePath !== 'string' || /[\r\n\0]/.test(candidatePath)) {
      return null;
    }
    const ext = extname(candidatePath).toLowerCase();
    if (!allowedExts.has(ext)) return null;
    let realTarget: string;
    try {
      if (!existsSync(candidatePath)) return null;
      realTarget = realpathSync(candidatePath);
    } catch {
      return null;
    }

    const norm = (p: string) => (process.platform === 'win32' ? p.toLowerCase() : p);
    const normTarget = norm(realTarget);

    // 1. Check current downloads directory containment
    try {
      const dir = this.getDownloadDirectory();
      if (dir && existsSync(dir)) {
        const realDir = realpathSync(dir);
        const rel = relative(norm(realDir), normTarget);
        if (rel && !rel.startsWith('..') && !resolve(rel).startsWith('..')) {
          return realTarget;
        }
      }
    } catch {
      // Fall through to registered item lookup
    }

    // 2. Check exact canonical match against registered DownloadItems (survives folder changes)
    for (const item of this.items.values()) {
      const registeredPaths = [item.filePath, ...item.subtitlePaths];
      for (const regPath of registeredPaths) {
        try {
          if (!regPath || !existsSync(regPath)) continue;
          if (norm(realpathSync(regPath)) === normTarget) {
            return realTarget;
          }
        } catch {
          // Ignore inaccessible registered path
        }
      }
    }
    return null;
  }

  getState(): DownloadListResponse {
    const list = Array.from(this.items.values()).sort((a, b) => b.createdAt - a.createdAt);
    return {
      directory: this.getDownloadDirectory(),
      items: list.map((item) => ({ ...item, subtitlePaths: [...item.subtitlePaths] })),
    };
  }

  private loadManifest(): void {
    try {
      if (!existsSync(this.manifestPath)) return;
      const parsed = JSON.parse(readFileSync(this.manifestPath, 'utf8')) as DownloadItem[];
      if (!Array.isArray(parsed)) return;
      for (const raw of parsed) {
        if (!raw || typeof raw.id !== 'string' || typeof raw.filePath !== 'string') continue;
        // Any transfer interrupted by app shutdown becomes resumable 'paused'
        const status =
          raw.status === 'downloading' || raw.status === 'queued' ? 'paused' : raw.status;
        let bytesDownloaded = typeof raw.bytesDownloaded === 'number' ? raw.bytesDownloaded : 0;
        if (existsSync(raw.filePath)) {
          try {
            bytesDownloaded = statSync(raw.filePath).size;
          } catch {
            // Keep persisted value
          }
        }
        this.items.set(raw.id, {
          ...raw,
          status,
          bytesDownloaded,
          speedBytesPerSec: 0,
          etaSeconds: undefined,
          subtitlePaths: Array.isArray(raw.subtitlePaths) ? raw.subtitlePaths : [],
        });
      }
    } catch {
      // Ignore corrupt manifest
    }
  }

  private saveManifest(): void {
    const dir = join(this.manifestPath, '..');
    const tmp = `${this.manifestPath}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2, 8)}.tmp`;
    const serialized = JSON.stringify(Array.from(this.items.values()), null, 2);
    try {
      mkdirSync(dir, { recursive: true });
      writeFileSync(tmp, serialized, 'utf8');
      try {
        renameSync(tmp, this.manifestPath);
      } catch {
        // Fallback on Windows Defender/indexer transient EPERM/EBUSY rename contention
        writeFileSync(this.manifestPath, serialized, 'utf8');
        try {
          unlinkSync(tmp);
        } catch {
          // Ignore temp cleanup failure
        }
      }
    } catch {
      try {
        if (existsSync(tmp)) unlinkSync(tmp);
      } catch {
        // Ignore cleanup failure
      }
    }
  }

  private emit(force = false): void {
    const now = Date.now();
    if (!force && now - this.lastEmitAt < PROGRESS_EMIT_INTERVAL_MS) return;
    this.lastEmitAt = now;
    this.onChanged(this.getState());
  }

  private isFilePathReserved(candidatePath: string): boolean {
    if (existsSync(candidatePath)) return true;
    const norm = process.platform === 'win32' ? candidatePath.toLowerCase() : candidatePath;
    for (const existing of this.items.values()) {
      const existingNorm =
        process.platform === 'win32' ? existing.filePath.toLowerCase() : existing.filePath;
      if (existingNorm === norm) return true;
    }
    return false;
  }

  async startDownload(request: DownloadStartRequest): Promise<DownloadItem> {
    let sourceUrl = '';
    if (request.streamUrl && /^https?:\/\//i.test(request.streamUrl)) {
      // Persist the durable addon/resolver URL rather than an expiring signed CDN redirect
      const validated = this.validateDownloadUrl(request.streamUrl, true);
      if (!validated) {
        throw new Error('Download URL is not an allowed HTTP(S) address.');
      }
      sourceUrl = validated.toString();
    } else if (request.infoHash) {
      const hash = request.infoHash.trim().toLowerCase();
      if (!VALID_INFO_HASH_RE.test(hash)) {
        throw new Error('Invalid torrent infoHash.');
      }
      const idx =
        typeof request.fileIdx === 'number' && Number.isInteger(request.fileIdx) && request.fileIdx >= 0
          ? request.fileIdx
          : 0;
      const createAbort = new AbortController();
      const createTimer = setTimeout(() => createAbort.abort(), 8_000);
      try {
        const res = await fetch(`${SERVER_BASE_URL}/${hash}/create`, {
          signal: createAbort.signal,
        });
        await res.body?.cancel().catch(() => {});
      } catch {
        // Proceed anyway; server may already have torrent initialized
      } finally {
        clearTimeout(createTimer);
      }
      sourceUrl = `${SERVER_BASE_URL}/${hash}/${idx}`;
    } else {
      throw new Error('No downloadable stream URL or infoHash provided.');
    }

    let resolvedTitle = (request.title ?? '').trim();
    let resolvedPoster =
      request.poster && /^https?:\/\//i.test(request.poster) ? request.poster : undefined;
    const hasValidImdb = Boolean(request.imdbId && VALID_IMDB_ID_RE.test(request.imdbId));

    if (hasValidImdb && request.imdbId && (!resolvedPoster || isGenericOrMissingTitle(resolvedTitle))) {
      if (!this.allowLocalhostForTest) {
        const meta = await this.fetchCinemetaMetadata(
          request.type === 'series' ? 'series' : 'movie',
          request.imdbId,
        );
        if (meta?.name && isGenericOrMissingTitle(resolvedTitle)) {
          resolvedTitle = meta.name;
        }
        if (meta?.poster && !resolvedPoster) {
          resolvedPoster = meta.poster;
        }
      }
      if (!resolvedPoster) {
        resolvedPoster = buildMetahubPosterUrl(request.imdbId);
      }
    }

    if (isGenericOrMissingTitle(resolvedTitle)) {
      const fromHint = cleanTitleFromFilenameHint(request.filenameHint);
      if (fromHint && !isGenericOrMissingTitle(fromHint)) {
        resolvedTitle = fromHint;
      } else {
        resolvedTitle = request.imdbId || 'Offline Video';
      }
    }

    const dir = this.getDownloadDirectory();
    mkdirSync(dir, { recursive: true });

    const epTag =
      request.type === 'series' && request.season && request.episode
        ? ` S${String(request.season).padStart(2, '0')}E${String(request.episode).padStart(2, '0')}`
        : '';
    const displayTitle =
      epTag && !new RegExp(`\\b${epTag.trim()}\\b`, 'i').test(resolvedTitle)
        ? `${resolvedTitle}${epTag}`
        : resolvedTitle;
    const baseName = sanitizeFileName(displayTitle);
    const ext = inferExtension(request.filenameHint, sourceUrl);
    let fileName = `${baseName}${ext}`;
    let filePath = join(dir, fileName);
    let suffix = 2;
    while (this.isFilePathReserved(filePath)) {
      fileName = `${baseName} (${suffix})${ext}`;
      filePath = join(dir, fileName);
      suffix++;
    }

    const id = randomUUID().slice(0, 12);
    const item: DownloadItem = {
      id,
      title: displayTitle,
      imdbId: request.imdbId,
      type: request.type,
      season: request.season,
      episode: request.episode,
      poster: resolvedPoster,
      sourceUrl,
      filePath,
      fileName,
      subtitlePaths: [],
      status: 'queued',
      bytesDownloaded: 0,
      totalBytes: 0,
      speedBytesPerSec: 0,
      createdAt: Date.now(),
    };

    this.items.set(id, item);
    this.saveManifest();
    this.emit(true);

    // Optionally download matching sidecar subtitle alongside video
    if (
      this.settingsStore.get().downloads.autoDownloadSubtitles &&
      request.subtitleUrl &&
      /^https?:\/\//i.test(request.subtitleUrl)
    ) {
      void this.downloadSidecarSubtitle(item, request.subtitleUrl, request.subtitleLang || 'ara');
    }

    this.pumpQueue();
    return { ...item, subtitlePaths: [...item.subtitlePaths] };
  }

  private async fetchCinemetaMetadata(
    type: 'movie' | 'series',
    imdbId: string,
  ): Promise<{ name?: string; poster?: string } | null> {
    if (!VALID_IMDB_ID_RE.test(imdbId)) return null;
    const url = `https://v3-cinemeta.strem.io/meta/${type}/${encodeURIComponent(imdbId)}.json`;
    const parsed = this.validateDownloadUrl(url, false);
    if (!parsed) return null;
    try {
      const raw = await this.fetchSmallTextSafe(parsed, 1024 * 1024, 2, false);
      if (!raw) return null;
      const json = JSON.parse(raw) as { meta?: { name?: string; poster?: string } };
      const name = typeof json.meta?.name === 'string' ? json.meta.name.trim() : undefined;
      const poster =
        typeof json.meta?.poster === 'string' && /^https?:\/\//i.test(json.meta.poster)
          ? json.meta.poster
          : buildMetahubPosterUrl(imdbId);
      if (!name && !poster) return null;
      return { name: name || undefined, poster };
    } catch {
      return null;
    }
  }

  private async backfillMissingMetadata(): Promise<void> {
    const candidates = Array.from(this.items.values()).filter(
      (item) =>
        item.imdbId &&
        VALID_IMDB_ID_RE.test(item.imdbId) &&
        (!item.poster || isGenericOrMissingTitle(item.title)),
    );
    if (candidates.length === 0) return;

    const cache = new Map<string, { name?: string; poster?: string } | null>();
    let changed = false;

    for (const item of candidates) {
      const imdbId = item.imdbId!;
      const mediaType: 'movie' | 'series' =
        item.type === 'series' || typeof item.season === 'number' || typeof item.episode === 'number'
          ? 'series'
          : 'movie';
      const cacheKey = `${mediaType}:${imdbId.toLowerCase()}`;
      let meta = cache.get(cacheKey);
      if (meta === undefined) {
        meta = await this.fetchCinemetaMetadata(mediaType, imdbId);
        cache.set(cacheKey, meta);
      }

      if (!item.poster) {
        item.poster = meta?.poster || buildMetahubPosterUrl(imdbId);
        changed = true;
      }

      if (meta?.name && isGenericOrMissingTitle(item.title)) {
        const epTag =
          typeof item.season === 'number' && typeof item.episode === 'number'
            ? ` S${String(item.season).padStart(2, '0')}E${String(item.episode).padStart(2, '0')}`
            : '';
        item.title = `${meta.name}${epTag}`;
        changed = true;
      }
    }

    if (changed) {
      this.saveManifest();
      this.emit(true);
    }
  }

  private async downloadSidecarSubtitle(
    item: DownloadItem,
    subtitleUrl: string,
    lang: string,
  ): Promise<void> {
    try {
      const cleanLang = lang.replace(/[^a-z0-9_-]/gi, '').slice(0, 12) || 'sub';
      const validSubUrl = this.validateDownloadUrl(subtitleUrl, true);
      if (!validSubUrl) return;
      const vttUrl = `${SERVER_BASE_URL}/subtitles.vtt?from=${encodeURIComponent(validSubUrl.toString())}`;
      let text = '';
      for (const candidate of [validSubUrl.toString(), vttUrl]) {
        try {
          const parsedCandidate = this.validateDownloadUrl(candidate, true);
          if (!parsedCandidate) continue;
          const body = await this.fetchSmallTextSafe(parsedCandidate, 5 * 1024 * 1024);
          if (body && body.length > 40) {
            text = body;
            break;
          }
        } catch {
          // Try next
        }
      }
      if (!text) return;
      const liveItem = this.items.get(item.id);
      if (!liveItem || liveItem.status === 'cancelled') return;
      const isVtt = /^\s*WEBVTT/i.test(text);
      const isAss = /\[Script Info\]/i.test(text);
      const subExt = isAss ? '.ass' : isVtt ? '.vtt' : '.srt';
      const baseNoExt = liveItem.filePath.replace(/\.[^.]+$/, '');
      const subPath = `${baseNoExt}.${cleanLang}${subExt}`;
      writeFileSync(subPath, text, 'utf8');
      if (!liveItem.subtitlePaths.includes(subPath)) {
        liveItem.subtitlePaths.push(subPath);
        this.saveManifest();
        this.emit(true);
      }
    } catch {
      // Non-fatal sidecar failure
    }
  }

  pauseDownload(id: string): DownloadItem | null {
    const item = this.items.get(id);
    if (!item) return null;
    const transfer = this.activeTransfers.get(id);
    if (transfer) {
      transfer.pauseRequested = true;
      transfer.aborted = true;
      transfer.req?.destroy();
    } else if (item.status === 'queued' || item.status === 'downloading') {
      item.status = 'paused';
      item.speedBytesPerSec = 0;
      item.etaSeconds = undefined;
      this.saveManifest();
      this.emit(true);
    }
    return { ...item, subtitlePaths: [...item.subtitlePaths] };
  }

  resumeDownload(id: string): DownloadItem | null {
    const item = this.items.get(id);
    if (!item) return null;
    if (item.status !== 'paused' && item.status !== 'error') {
      return { ...item, subtitlePaths: [...item.subtitlePaths] };
    }
    item.status = 'queued';
    item.error = undefined;
    this.saveManifest();
    this.emit(true);
    this.pumpQueue();
    return { ...item, subtitlePaths: [...item.subtitlePaths] };
  }

  private fetchSmallTextSafe(
    parsed: URL,
    maxBytes: number,
    redirectsLeft = 4,
    allowLocal = true,
  ): Promise<string | null> {
    return new Promise((resolve) => {
      const isLocal = isAllowedLocalStreamingServerUrl(parsed) || this.isTestLoopbackUrl(parsed);
      if (isLocal && !allowLocal && !this.isTestLoopbackUrl(parsed)) {
        resolve(null);
        return;
      }
      const isHttps = parsed.protocol === 'https:';
      const mod = isHttps ? https : http;
      const agent = isLocal ? this.localHttpAgent : isHttps ? this.httpsAgent : this.httpAgent;
      let settled = false;
      const done = (val: string | null) => {
        if (settled) return;
        settled = true;
        resolve(val);
      };
      let req: http.ClientRequest;
      try {
        req = mod.request(
          parsed,
          { method: 'GET', agent, timeout: 10_000, headers: { 'User-Agent': 'StremioEnhanced/1.6' } },
          (res) => {
            const status = res.statusCode ?? 0;
            if (status >= 300 && status < 400 && res.headers.location && redirectsLeft > 0) {
              res.resume();
              try {
                const nextParsed = this.validateDownloadUrl(
                  new URL(res.headers.location, parsed).toString(),
                  false,
                );
                if (!nextParsed) {
                  done(null);
                  return;
                }
                void this.fetchSmallTextSafe(nextParsed, maxBytes, redirectsLeft - 1, false).then(done);
              } catch {
                done(null);
              }
              return;
            }
            if (status < 200 || status >= 300) {
              res.resume();
              done(null);
              return;
            }
            const chunks: Buffer[] = [];
            let total = 0;
            res.on('data', (chunk: Buffer) => {
              total += chunk.byteLength;
              if (total > maxBytes) {
                req.destroy();
                done(null);
                return;
              }
              chunks.push(chunk);
            });
            res.on('end', () => done(Buffer.concat(chunks, total).toString('utf8')));
            res.on('error', () => done(null));
            res.on('close', () => {
              if (!res.complete) done(null);
            });
          },
        );
      } catch {
        done(null);
        return;
      }
      req.on('timeout', () => {
        req.destroy();
        done(null);
      });
      req.on('error', () => done(null));
      req.end();
    });
  }

  private abortAndDeleteTransfer(item: DownloadItem, transfer: ActiveTransfer | undefined, deleteFile: boolean): void {
    if (!transfer) {
      if (deleteFile) this.deletePartialFile(item);
      return;
    }
    transfer.cancelRequested = true;
    transfer.aborted = true;
    transfer.deleteOnClose = deleteFile;
    transfer.req?.destroy();
    const out = transfer.outStream;
    if (out && !out.closed) {
      if (deleteFile) {
        out.once('close', () => this.deletePartialFile(item));
      }
      out.destroy();
    } else if (deleteFile) {
      this.deletePartialFile(item);
    }
  }

  cancelDownload(id: string): boolean {
    const item = this.items.get(id);
    if (!item) return false;
    const transfer = this.activeTransfers.get(id);
    this.abortAndDeleteTransfer(item, transfer, true);
    item.status = 'cancelled';
    item.speedBytesPerSec = 0;
    item.etaSeconds = undefined;
    this.saveManifest();
    this.emit(true);
    this.pumpQueue();
    return true;
  }

  removeDownload(id: string, deleteFile = false): boolean {
    const item = this.items.get(id);
    if (!item) return false;
    const transfer = this.activeTransfers.get(id);
    this.abortAndDeleteTransfer(item, transfer, deleteFile);
    if (deleteFile) {
      for (const sub of item.subtitlePaths) {
        try {
          if (existsSync(sub)) unlinkSync(sub);
        } catch {
          // Ignore
        }
      }
    }
    this.items.delete(id);
    this.saveManifest();
    this.emit(true);
    this.pumpQueue();
    return true;
  }

  private deletePartialFile(item: DownloadItem): void {
    try {
      if (existsSync(item.filePath)) unlinkSync(item.filePath);
    } catch {
      // Ignore
    }
  }

  private pumpQueue(): void {
    if (this.activeTransfers.size >= MAX_CONCURRENT_DOWNLOADS) return;
    for (const item of this.items.values()) {
      if (this.activeTransfers.size >= MAX_CONCURRENT_DOWNLOADS) break;
      if (item.status === 'queued') {
        void this.runTransfer(item);
      }
    }
  }

  private async runTransfer(item: DownloadItem): Promise<void> {
    const transfer: ActiveTransfer = {
      req: null,
      outStream: null,
      aborted: false,
      pauseRequested: false,
      cancelRequested: false,
      deleteOnClose: false,
    };
    this.activeTransfers.set(item.id, transfer);
    item.status = 'downloading';
    item.error = undefined;
    this.emit(true);

    try {
      let existingBytes = 0;
      if (existsSync(item.filePath)) {
        existingBytes = statSync(item.filePath).size;
      }
      item.bytesDownloaded = existingBytes;

      // Try a fresh cached CDN URL ephemerally to skip the 302 round-trip, falling back to durable item.sourceUrl if expired
      const ephemeralCdn =
        this.localStreamProxy?.getCachedFinalUrl(item.sourceUrl) ??
        this.urlResolver?.getCachedFinalUrl(item.sourceUrl) ??
        null;
      const startUrl = ephemeralCdn && ephemeralCdn !== item.sourceUrl ? ephemeralCdn : item.sourceUrl;
      try {
        await this.streamToFile(item, startUrl, existingBytes, transfer, 0, true);
      } catch (firstErr) {
        if (
          startUrl !== item.sourceUrl &&
          !transfer.aborted &&
          firstErr instanceof Error &&
          /^HTTP (?:403|404|410)\b/.test(firstErr.message)
        ) {
          const freshBytes = existsSync(item.filePath) ? statSync(item.filePath).size : 0;
          item.bytesDownloaded = freshBytes;
          await this.streamToFile(item, item.sourceUrl, freshBytes, transfer, 0, true);
        } else {
          throw firstErr;
        }
      }

      if (transfer.cancelRequested) {
        item.status = 'cancelled';
        if (transfer.deleteOnClose) this.deletePartialFile(item);
      } else if (transfer.pauseRequested) {
        item.status = 'paused';
      } else {
        item.status = 'completed';
        item.completedAt = Date.now();
        if (item.totalBytes <= 0) item.totalBytes = item.bytesDownloaded;
      }
    } catch (err) {
      if (transfer.cancelRequested) {
        item.status = 'cancelled';
        if (transfer.deleteOnClose) this.deletePartialFile(item);
      } else if (transfer.pauseRequested) {
        item.status = 'paused';
      } else {
        item.status = 'error';
        item.error = err instanceof Error ? err.message : String(err);
      }
    } finally {
      item.speedBytesPerSec = 0;
      item.etaSeconds = undefined;
      this.activeTransfers.delete(item.id);
      this.saveManifest();
      this.emit(true);
      this.pumpQueue();
    }
  }

  private streamToFile(
    item: DownloadItem,
    urlStr: string,
    resumeFrom: number,
    transfer: ActiveTransfer,
    redirectDepth: number,
    allowLocalServer: boolean,
  ): Promise<void> {
    if (transfer.aborted) return Promise.resolve();
    if (redirectDepth > MAX_REDIRECTS) {
      return Promise.reject(new Error('Too many redirects'));
    }

    return new Promise((resolve, reject) => {
      const parsed = this.validateDownloadUrl(urlStr, allowLocalServer);
      if (!parsed) {
        reject(new Error('Invalid or blocked download URL'));
        return;
      }

      const isLocal = isAllowedLocalStreamingServerUrl(parsed) || this.isTestLoopbackUrl(parsed);
      const isHttps = parsed.protocol === 'https:';
      const mod = isHttps ? https : http;
      const agent = isLocal ? this.localHttpAgent : isHttps ? this.httpsAgent : this.httpAgent;
      const headers: Record<string, string> = {
        'User-Agent': 'StremioEnhanced/1.6',
        Accept: '*/*',
      };
      if (resumeFrom > 0) {
        headers.Range = `bytes=${resumeFrom}-`;
      }

      let req: http.ClientRequest;
      let activeStreamFinish: ((err?: Error) => void) | null = null;
      try {
        req = mod.request(
          parsed,
          {
            method: 'GET',
            agent,
            headers,
            timeout: SOCKET_TIMEOUT_MS,
          },
          (res) => {
            const status = res.statusCode ?? 0;
            if (status >= 300 && status < 400 && res.headers.location) {
              res.resume();
              try {
                const nextUrl = new URL(res.headers.location, parsed).toString();
                // Keep item.sourceUrl intact so expiring signed CDN redirects don't break future resumes
                this.streamToFile(item, nextUrl, resumeFrom, transfer, redirectDepth + 1, false).then(
                  resolve,
                  reject,
                );
              } catch {
                reject(new Error('Invalid redirect URL'));
              }
              return;
            }

            if (status === 416 && resumeFrom > 0) {
              res.resume();
              const cr = typeof res.headers['content-range'] === 'string' ? res.headers['content-range'] : '';
              const totalMatch = /bytes\s+\*\/(\d+)\s*$/i.exec(cr);
              const knownTotal = totalMatch ? Number(totalMatch[1]) : 0;
              if (knownTotal > 0 && resumeFrom === knownTotal) {
                item.totalBytes = knownTotal;
                item.bytesDownloaded = knownTotal;
                resolve();
                return;
              }
              // Stale partial file exceeds or mismatches server size; restart cleanly from 0
              this.streamToFile(item, urlStr, 0, transfer, redirectDepth, allowLocalServer).then(
                resolve,
                reject,
              );
              return;
            }

            if (status !== 200 && status !== 206) {
              res.resume();
              reject(new Error(`HTTP ${status}`));
              return;
            }

            const appendMode = status === 206 && resumeFrom > 0;
            const baseOffset = appendMode ? resumeFrom : 0;
            const contentLength = Number(res.headers['content-length'] ?? 0);
            if (status === 206 && typeof res.headers['content-range'] === 'string') {
              const m = /\/(\d+)\s*$/.exec(res.headers['content-range']);
              if (m) item.totalBytes = Number(m[1]);
            } else if (Number.isFinite(contentLength) && contentLength > 0) {
              item.totalBytes = baseOffset + contentLength;
            }

            item.bytesDownloaded = baseOffset;
            const outStream = createWriteStream(item.filePath, { flags: appendMode ? 'a' : 'w' });
            transfer.outStream = outStream;
            let windowStart = Date.now();
            let windowBytes = 0;
            let settling = false;
            let settled = false;

            const finalizeSettle = (err?: Error) => {
              if (settled) return;
              settled = true;
              if (transfer.outStream === outStream) {
                transfer.outStream = null;
              }
              if (err) reject(err);
              else resolve();
            };

            // Always close outStream cleanly before settling so Windows never holds a leaked file lock
            const finish = (err?: Error) => {
              if (settling) return;
              settling = true;
              try {
                res.unpipe(outStream);
              } catch {
                // Ignore unpipe errors
              }
              if (outStream.closed || outStream.destroyed) {
                finalizeSettle(err);
                return;
              }
              const onClosed = () => finalizeSettle(err);
              outStream.once('close', onClosed);
              if (err || transfer.cancelRequested) {
                outStream.destroy();
              } else if (!outStream.writableEnded) {
                outStream.end();
              }
            };
            activeStreamFinish = finish;

            res.on('data', (chunk: Buffer) => {
              if (transfer.aborted) {
                res.destroy();
                finish();
                return;
              }
              item.bytesDownloaded += chunk.length;
              windowBytes += chunk.length;
              const elapsedMs = Date.now() - windowStart;
              if (elapsedMs >= 500) {
                item.speedBytesPerSec = Math.round((windowBytes * 1000) / elapsedMs);
                if (item.totalBytes > item.bytesDownloaded && item.speedBytesPerSec > 0) {
                  item.etaSeconds = Math.ceil(
                    (item.totalBytes - item.bytesDownloaded) / item.speedBytesPerSec,
                  );
                }
                windowStart = Date.now();
                windowBytes = 0;
              }
              this.emit(false);
            });

            res.on('aborted', () => {
              if (transfer.aborted) finish();
              else finish(new Error('Download connection aborted before completion'));
            });

            res.on('close', () => {
              if (settling) return;
              if (transfer.aborted) {
                finish();
              } else if (!res.complete) {
                finish(new Error('Download stream closed prematurely'));
              }
            });

            res.on('error', (err) => {
              if (transfer.aborted) finish();
              else finish(err);
            });

            outStream.on('error', (err) => finish(err));
            outStream.on('close', () => {
              if (transfer.cancelRequested && transfer.deleteOnClose) {
                this.deletePartialFile(item);
              }
              if (!settling && transfer.aborted) {
                finish();
              }
            });
            outStream.on('finish', () => {
              if (transfer.aborted) {
                finish();
                return;
              }
              if (!res.complete) {
                finish(new Error('Download interrupted before completion'));
                return;
              }
              if (item.totalBytes > 0 && item.bytesDownloaded < item.totalBytes) {
                finish(
                  new Error(
                    `Download truncated (${item.bytesDownloaded} of ${item.totalBytes} bytes)`,
                  ),
                );
                return;
              }
              finish();
            });
            res.pipe(outStream);
          },
        );
      } catch (err) {
        reject(err instanceof Error ? err : new Error(String(err)));
        return;
      }

      transfer.req = req;
      req.on('timeout', () => {
        req.destroy(new Error('Download connection timed out'));
      });
      req.on('error', (err) => {
        if (activeStreamFinish) {
          activeStreamFinish(transfer.aborted ? undefined : err);
        } else if (transfer.aborted) {
          resolve();
        } else {
          reject(err);
        }
      });
      req.end();
    });
  }

  dispose(): void {
    for (const transfer of this.activeTransfers.values()) {
      transfer.pauseRequested = true;
      transfer.aborted = true;
      transfer.req?.destroy();
      transfer.outStream?.end();
    }
    this.activeTransfers.clear();
    this.saveManifest();
    this.httpAgent.destroy();
    this.httpsAgent.destroy();
    this.localHttpAgent.destroy();
  }
}
