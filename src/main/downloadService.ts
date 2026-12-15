import { randomUUID } from 'node:crypto';
import {
  createWriteStream,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import { extname, join } from 'node:path';
import type {
  DownloadItem,
  DownloadListResponse,
  DownloadStartRequest,
} from '../shared/types';
import type { LocalStreamProxy } from './localStreamProxy';
import type { SettingsStore } from './settingsStore';
import type { StreamUrlResolver } from './streamUrlResolver';

const SERVER_BASE_URL = 'http://127.0.0.1:11470';
const MAX_CONCURRENT_DOWNLOADS = 2;
const MAX_REDIRECTS = 6;
const PROGRESS_EMIT_INTERVAL_MS = 250;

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
  aborted: boolean;
  pauseRequested: boolean;
  cancelRequested: boolean;
}

export class DownloadService {
  private readonly manifestPath: string;
  private readonly defaultDownloadDir: string;
  private readonly items = new Map<string, DownloadItem>();
  private readonly activeTransfers = new Map<string, ActiveTransfer>();
  private lastEmitAt = 0;

  private readonly httpAgent = new http.Agent({ keepAlive: true, maxSockets: 6, family: 4 });
  private readonly httpsAgent = new https.Agent({ keepAlive: true, maxSockets: 6, family: 4 });

  constructor(
    userDataDir: string,
    defaultVideosDir: string,
    private readonly settingsStore: SettingsStore,
    private readonly onChanged: (state: DownloadListResponse) => void,
    private readonly urlResolver?: StreamUrlResolver,
    private readonly localStreamProxy?: LocalStreamProxy,
  ) {
    this.manifestPath = join(userDataDir, 'downloads.json');
    this.defaultDownloadDir = join(defaultVideosDir, 'Stremio Enhanced');
    this.loadManifest();
  }

  getDownloadDirectory(): string {
    const configured = this.settingsStore.get().downloads.directory.trim();
    return configured || this.defaultDownloadDir;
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
    try {
      mkdirSync(join(this.manifestPath, '..'), { recursive: true });
      const tmp = `${this.manifestPath}.tmp`;
      const data = Array.from(this.items.values());
      writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8');
      renameSync(tmp, this.manifestPath);
    } catch {
      // Ignore write failures
    }
  }

  private emit(force = false): void {
    const now = Date.now();
    if (!force && now - this.lastEmitAt < PROGRESS_EMIT_INTERVAL_MS) return;
    this.lastEmitAt = now;
    this.onChanged(this.getState());
  }

  async startDownload(request: DownloadStartRequest): Promise<DownloadItem> {
    let sourceUrl = '';
    if (request.streamUrl && /^https?:\/\//i.test(request.streamUrl)) {
      sourceUrl =
        this.localStreamProxy?.getCachedFinalUrl(request.streamUrl) ??
        this.urlResolver?.getCachedFinalUrl(request.streamUrl) ??
        request.streamUrl;
    } else if (request.infoHash) {
      const hash = request.infoHash.toLowerCase();
      const idx = typeof request.fileIdx === 'number' ? request.fileIdx : 0;
      try {
        const res = await fetch(`${SERVER_BASE_URL}/${hash}/create`);
        await res.body?.cancel().catch(() => {});
      } catch {
        // Proceed anyway; server may already have torrent initialized
      }
      sourceUrl = `${SERVER_BASE_URL}/${hash}/${idx}`;
    } else {
      throw new Error('No downloadable stream URL or infoHash provided.');
    }

    const dir = this.getDownloadDirectory();
    mkdirSync(dir, { recursive: true });

    const epTag =
      request.type === 'series' && request.season && request.episode
        ? ` S${String(request.season).padStart(2, '0')}E${String(request.episode).padStart(2, '0')}`
        : '';
    const baseName = sanitizeFileName(`${request.title}${epTag}`);
    const ext = inferExtension(request.filenameHint, sourceUrl);
    let fileName = `${baseName}${ext}`;
    let filePath = join(dir, fileName);
    let suffix = 2;
    while (existsSync(filePath)) {
      fileName = `${baseName} (${suffix})${ext}`;
      filePath = join(dir, fileName);
      suffix++;
    }

    const id = randomUUID().slice(0, 12);
    const item: DownloadItem = {
      id,
      title: `${request.title}${epTag}`,
      imdbId: request.imdbId,
      type: request.type,
      season: request.season,
      episode: request.episode,
      poster: request.poster,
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

  private async downloadSidecarSubtitle(
    item: DownloadItem,
    subtitleUrl: string,
    lang: string,
  ): Promise<void> {
    try {
      const cleanLang = lang.replace(/[^a-z0-9_-]/gi, '').slice(0, 12) || 'sub';
      const vttUrl = `${SERVER_BASE_URL}/subtitles.vtt?from=${encodeURIComponent(subtitleUrl)}`;
      let text = '';
      for (const candidate of [subtitleUrl, vttUrl]) {
        try {
          const res = await fetch(candidate);
          if (!res.ok) {
            await res.body?.cancel().catch(() => {});
            continue;
          }
          const body = await res.text();
          if (body.length > 40) {
            text = body;
            break;
          }
        } catch {
          // Try next
        }
      }
      if (!text) return;
      const isVtt = /^\s*WEBVTT/i.test(text);
      const isAss = /\[Script Info\]/i.test(text);
      const subExt = isAss ? '.ass' : isVtt ? '.vtt' : '.srt';
      const baseNoExt = item.filePath.replace(/\.[^.]+$/, '');
      const subPath = `${baseNoExt}.${cleanLang}${subExt}`;
      writeFileSync(subPath, text, 'utf8');
      if (!item.subtitlePaths.includes(subPath)) {
        item.subtitlePaths.push(subPath);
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

  cancelDownload(id: string): boolean {
    const item = this.items.get(id);
    if (!item) return false;
    const transfer = this.activeTransfers.get(id);
    if (transfer) {
      transfer.cancelRequested = true;
      transfer.aborted = true;
      transfer.req?.destroy();
    }
    item.status = 'cancelled';
    item.speedBytesPerSec = 0;
    item.etaSeconds = undefined;
    this.deletePartialFile(item);
    this.saveManifest();
    this.emit(true);
    this.pumpQueue();
    return true;
  }

  removeDownload(id: string, deleteFile = false): boolean {
    const item = this.items.get(id);
    if (!item) return false;
    const transfer = this.activeTransfers.get(id);
    if (transfer) {
      transfer.cancelRequested = true;
      transfer.aborted = true;
      transfer.req?.destroy();
    }
    if (deleteFile) {
      this.deletePartialFile(item);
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
      aborted: false,
      pauseRequested: false,
      cancelRequested: false,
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

      await this.streamToFile(item, item.sourceUrl, existingBytes, transfer, 0);

      if (transfer.cancelRequested) {
        item.status = 'cancelled';
        this.deletePartialFile(item);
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
        this.deletePartialFile(item);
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
  ): Promise<void> {
    if (transfer.aborted) return Promise.resolve();
    if (redirectDepth > MAX_REDIRECTS) {
      return Promise.reject(new Error('Too many redirects'));
    }

    return new Promise((resolve, reject) => {
      let parsed: URL;
      try {
        parsed = new URL(urlStr);
      } catch {
        reject(new Error('Invalid download URL'));
        return;
      }

      const isHttps = parsed.protocol === 'https:';
      const mod = isHttps ? https : http;
      const headers: Record<string, string> = {
        'User-Agent': 'StremioEnhanced/1.3',
        Accept: '*/*',
      };
      if (resumeFrom > 0) {
        headers.Range = `bytes=${resumeFrom}-`;
      }

      const req = mod.request(
        parsed,
        {
          method: 'GET',
          agent: isHttps ? this.httpsAgent : this.httpAgent,
          headers,
        },
        (res) => {
          const status = res.statusCode ?? 0;
          if (status >= 300 && status < 400 && res.headers.location) {
            res.resume();
            try {
              const nextUrl = new URL(res.headers.location, parsed).toString();
              item.sourceUrl = nextUrl;
              this.streamToFile(item, nextUrl, resumeFrom, transfer, redirectDepth + 1).then(
                resolve,
                reject,
              );
            } catch {
              reject(new Error('Invalid redirect URL'));
            }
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
          } else if (contentLength > 0) {
            item.totalBytes = baseOffset + contentLength;
          }

          item.bytesDownloaded = baseOffset;
          const outStream = createWriteStream(item.filePath, { flags: appendMode ? 'a' : 'w' });
          let windowStart = Date.now();
          let windowBytes = 0;
          let settled = false;

          const finish = (err?: Error) => {
            if (settled) return;
            settled = true;
            if (err) {
              outStream.destroy();
              reject(err);
            } else {
              resolve();
            }
          };

          res.on('data', (chunk: Buffer) => {
            if (transfer.aborted) {
              res.destroy();
              outStream.end(() => finish());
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

          res.on('error', (err) => {
            if (transfer.aborted) finish();
            else finish(err);
          });

          outStream.on('error', (err) => finish(err));
          outStream.on('finish', () => finish());
          res.pipe(outStream);
        },
      );

      transfer.req = req;
      req.on('error', (err) => {
        if (transfer.aborted) resolve();
        else reject(err);
      });
      req.end();
    });
  }

  dispose(): void {
    for (const transfer of this.activeTransfers.values()) {
      transfer.pauseRequested = true;
      transfer.aborted = true;
      transfer.req?.destroy();
    }
    this.activeTransfers.clear();
    this.saveManifest();
    this.httpAgent.destroy();
    this.httpsAgent.destroy();
  }
}
