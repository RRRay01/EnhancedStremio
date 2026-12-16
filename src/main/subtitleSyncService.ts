import { spawn, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import * as http from 'node:http';
import * as https from 'node:https';
import { join } from 'node:path';
import { gunzipSync, inflateSync } from 'node:zlib';
import {
  buildRetimedVtt,
  computeNormalizedContentHash,
  decodeSubtitleBuffer,
  getPreviewCueAtTime,
  parseSubtitleCues,
} from '../shared/subtitleRetimer';
import {
  computeTwoWindowSync,
  parseFfmpegSilenceDetect,
  parseSubtitleIntervals,
  type SyncWindowRef,
} from '../shared/subtitleSyncAlgorithm';
import type {
  SubtitleBatchVerifyRequest,
  SubtitleBatchVerifyResponse,
  SubtitleCueItem,
  SubtitleSyncRequest,
  SubtitleSyncResult,
  VerifiedSubtitleCandidate,
} from '../shared/types';

export function findLocalFfmpegPath(): string | null {
  const localAppData = process.env.LOCALAPPDATA ?? '';
  const programFiles = process.env.ProgramFiles ?? 'C:\\Program Files';
  const candidates = [
    process.env.FFMPEG_BIN ?? '',
    localAppData ? join(localAppData, 'Programs', 'Stremio', 'ffmpeg.exe') : '',
    join(programFiles, 'Stremio', 'ffmpeg.exe'),
    localAppData ? join(localAppData, 'Programs', 'LNV', 'Stremio-4', 'ffmpeg.exe') : '',
  ].filter(Boolean);

  for (const p of candidates) {
    if (existsSync(p)) return p;
  }
  return null;
}

const ipv4HttpAgent = new http.Agent({ keepAlive: true, maxSockets: 16, family: 4 });
const ipv4HttpsAgent = new https.Agent({ keepAlive: true, maxSockets: 16, family: 4 });

const VOICE_BAND_FILTER =
  'highpass=f=280,lowpass=f=3200,dynaudnorm=f=150:g=15,silencedetect=n=-26dB:d=0.30';

interface DecodedSubtitleFetch {
  text: string;
  encodingRepaired: boolean;
}

/**
 * Downloads an external subtitle file (SRT / WebVTT / ASS) over IPv4-first HTTP(S),
 * following redirects, decompressing gzip/deflate, and repairing Windows-1256 (CP1256) Arabic encoding.
 */
function fetchExternalSubtitleDecoded(
  rawUrl: string,
  redirectsLeft = 5,
): Promise<DecodedSubtitleFetch | null> {
  return new Promise((resolve) => {
    let parsed: URL;
    try {
      parsed = new URL(rawUrl);
    } catch {
      resolve(null);
      return;
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      resolve(null);
      return;
    }

    const isHttps = parsed.protocol === 'https:';
    const lib = isHttps ? https : http;
    let settled = false;
    const done = (val: DecodedSubtitleFetch | null) => {
      if (settled) return;
      settled = true;
      resolve(val);
    };

    const req = lib.request(
      parsed,
      {
        method: 'GET',
        agent: isHttps ? ipv4HttpsAgent : ipv4HttpAgent,
        headers: {
          'User-Agent': 'Stremio/5.0',
          'Accept-Encoding': 'gzip, deflate',
        },
        timeout: 8_000,
      },
      (res) => {
        const status = res.statusCode ?? 0;
        if (status >= 300 && status < 400 && res.headers.location && redirectsLeft > 0) {
          res.resume();
          try {
            const nextUrl = new URL(res.headers.location, parsed).toString();
            void fetchExternalSubtitleDecoded(nextUrl, redirectsLeft - 1).then(done);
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
        const MAX_BYTES = 5 * 1024 * 1024;
        res.on('data', (chunk: Buffer) => {
          total += chunk.length;
          if (total <= MAX_BYTES) {
            chunks.push(chunk);
          } else {
            req.destroy();
            done(null);
          }
        });
        res.on('aborted', () => done(null));
        res.on('close', () => {
          if (!res.complete) done(null);
        });
        res.on('end', () => {
          try {
            let buf: Buffer = Buffer.concat(chunks);
            const enc = String(res.headers['content-encoding'] ?? '').toLowerCase();
            const maxOut = MAX_BYTES * 4;
            if (enc.includes('gzip') || (buf.length >= 2 && buf[0] === 0x1f && buf[1] === 0x8b)) {
              buf = gunzipSync(buf, { maxOutputLength: maxOut });
            } else if (enc.includes('deflate')) {
              buf = inflateSync(buf, { maxOutputLength: maxOut });
            }
            const decoded = decodeSubtitleBuffer(buf);
            done(decoded.text.length > 40 ? { text: decoded.text, encodingRepaired: decoded.repaired } : null);
          } catch {
            done(null);
          }
        });
        res.on('error', () => done(null));
      },
    );

    req.on('timeout', () => {
      req.destroy();
      done(null);
    });
    req.on('error', () => done(null));
    req.end();
  });
}

async function fetchAndParseCuesWithFallback(
  rawUrl: string,
  minCues = 5,
): Promise<{ cues: SubtitleCueItem[]; encodingRepaired: boolean } | null> {
  const direct = await fetchExternalSubtitleDecoded(rawUrl);
  if (direct) {
    const cues = parseSubtitleCues(direct.text);
    if (cues.length >= minCues) {
      return { cues, encodingRepaired: direct.encodingRepaired };
    }
  }
  if (!/^http:\/\/(?:127\.0\.0\.1|localhost):11470\/subtitles\.vtt/i.test(rawUrl)) {
    const convertedUrl = `http://127.0.0.1:11470/subtitles.vtt?from=${encodeURIComponent(rawUrl)}`;
    const converted = await fetchExternalSubtitleDecoded(convertedUrl);
    if (converted) {
      const cues = parseSubtitleCues(converted.text);
      if (cues.length >= minCues) {
        return { cues, encodingRepaired: Boolean(direct?.encodingRepaired) };
      }
    }
  }
  return null;
}

const MAX_FFMPEG_BUFFER_BYTES = 4 * 1024 * 1024;

function runFfmpegCapture(
  ffmpegPath: string,
  args: string[],
  timeoutMs: number,
  onChild?: (child: ChildProcess | null) => void,
): Promise<{ stdout: string; stderr: string; exitCode: number | null }> {
  return new Promise((resolve) => {
    const child = spawn(ffmpegPath, args, {
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    onChild?.(child);

    const outChunks: Buffer[] = [];
    const errChunks: Buffer[] = [];
    let outBytes = 0;
    let errBytes = 0;
    let settled = false;

    const finish = (code: number | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      onChild?.(null);
      resolve({
        stdout: Buffer.concat(outChunks, outBytes).toString('utf8'),
        stderr: Buffer.concat(errChunks, errBytes).toString('utf8'),
        exitCode: code,
      });
    };

    const timer = setTimeout(() => {
      try {
        child.kill('SIGKILL');
      } catch {
        // Ignore kill error
      }
      finish(null);
    }, timeoutMs);

    child.stdout?.on('data', (chunk: Buffer) => {
      if (outBytes < MAX_FFMPEG_BUFFER_BYTES) {
        const take = Math.min(chunk.byteLength, MAX_FFMPEG_BUFFER_BYTES - outBytes);
        outChunks.push(take === chunk.byteLength ? chunk : chunk.subarray(0, take));
        outBytes += take;
      }
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      if (errBytes < MAX_FFMPEG_BUFFER_BYTES) {
        const take = Math.min(chunk.byteLength, MAX_FFMPEG_BUFFER_BYTES - errBytes);
        errChunks.push(take === chunk.byteLength ? chunk : chunk.subarray(0, take));
        errBytes += take;
      }
    });
    child.on('error', () => finish(-1));
    child.on('close', (code) => finish(code));
  });
}

export interface ActiveSyncMediaSource {
  mediaUrl: string | null;
  hasEmbeddedSubs: boolean;
  embeddedSubStreamIndex?: number;
  externalSubUrl?: string | null;
  selectedSubIsEmbedded?: boolean;
  currentTimeSec?: number;
  durationSec?: number;
}

interface CachedVideoReference {
  mediaUrl: string;
  method: 'embedded-reference' | 'audio-voice';
  win1: SyncWindowRef;
  win2: SyncWindowRef | null;
  extractedAt: number;
}

const MAX_REF_CACHE_ENTRIES = 8;
const REF_CACHE_TTL_MS = 15 * 60 * 1000;
const MAX_SERVED_VTT_ENTRIES = 24;

export class SubtitleSyncService {
  private readonly ffmpegPath: string | null;
  private readonly activeChildren = new Set<ChildProcess>();
  private runSeq = 0;

  private readonly refCache = new Map<string, CachedVideoReference>();
  private readonly sessionToken = randomBytes(16).toString('hex');
  private readonly servedVtts = new Map<string, string>();
  private vttServer: http.Server | null = null;
  private vttPort = 0;
  private vttServerStartPromise: Promise<number> | null = null;
  private nextVttSeq = 1;

  constructor(private readonly getActiveMediaSource: () => ActiveSyncMediaSource) {
    this.ffmpegPath = findLocalFfmpegPath();
  }

  private trackChild(child: ChildProcess | null, mySeq: number): void {
    if (!child) return;
    if (mySeq !== this.runSeq) {
      try {
        child.kill('SIGKILL');
      } catch {
        // Ignore
      }
      return;
    }
    this.activeChildren.add(child);
    const cleanup = () => {
      this.activeChildren.delete(child);
    };
    child.once('close', cleanup);
    child.once('error', cleanup);
  }

  private killActiveChild(): void {
    for (const child of Array.from(this.activeChildren)) {
      try {
        child.kill('SIGKILL');
      } catch {
        // Ignore
      }
    }
    this.activeChildren.clear();
  }

  private async ensureVttServer(): Promise<number> {
    if (this.vttServer && this.vttPort > 0) return this.vttPort;
    if (this.vttServerStartPromise) return this.vttServerStartPromise;

    this.vttServerStartPromise = new Promise<number>((resolve, reject) => {
      const srv = http.createServer((req, res) => {
        const reqPath = (req.url ?? '').split('?')[0];
        const expectedPrefix = `/sub/${this.sessionToken}/`;
        if (!reqPath.startsWith(expectedPrefix)) {
          res.writeHead(404);
          res.end();
          return;
        }
        const id = reqPath.slice(expectedPrefix.length);
        const content = this.servedVtts.get(id);
        if (!content) {
          res.writeHead(404);
          res.end();
          return;
        }
        res.writeHead(200, {
          'Content-Type': 'text/vtt; charset=utf-8',
          'Access-Control-Allow-Origin': '*',
          'Cache-Control': 'no-store',
        });
        res.end(content, 'utf8');
      });

      srv.once('error', reject);
      srv.listen(0, '127.0.0.1', () => {
        srv.removeListener('error', reject);
        const addr = srv.address();
        const port = typeof addr === 'object' && addr ? addr.port : 0;
        this.vttServer = srv;
        this.vttPort = port;
        resolve(port);
      });
    });

    return this.vttServerStartPromise;
  }

  private async publishRetimedVtt(vttContent: string): Promise<string> {
    const port = await this.ensureVttServer();
    const id = `r${this.nextVttSeq++}.vtt`;
    this.servedVtts.set(id, vttContent);
    while (this.servedVtts.size > MAX_SERVED_VTT_ENTRIES) {
      const oldest = this.servedVtts.keys().next().value;
      if (oldest !== undefined) this.servedVtts.delete(oldest);
      else break;
    }
    return `http://127.0.0.1:${port}/sub/${this.sessionToken}/${id}`;
  }

  dispose(): void {
    this.runSeq++;
    this.killActiveChild();
    this.servedVtts.clear();
    this.refCache.clear();
    if (this.vttServer) {
      try {
        this.vttServer.close();
      } catch {
        // Ignore close error
      }
      this.vttServer = null;
      this.vttPort = 0;
    }
    ipv4HttpAgent.destroy();
    ipv4HttpsAgent.destroy();
  }

  private async extractSingleWindowRef(
    mediaUrl: string,
    startSec: number,
    windowDurationSec: number,
    useEmbeddedSub: boolean,
    embeddedSubIdx: number,
    mySeq: number,
  ): Promise<SyncWindowRef | null> {
    if (!this.ffmpegPath || mySeq !== this.runSeq) return null;

    if (useEmbeddedSub) {
      const extracted = await runFfmpegCapture(
        this.ffmpegPath,
        [
          '-nostdin',
          '-loglevel',
          'error',
          '-ss',
          String(startSec),
          '-copyts',
          '-i',
          mediaUrl,
          '-t',
          String(windowDurationSec),
          '-vn',
          '-an',
          '-map',
          `0:s:${embeddedSubIdx}`,
          '-f',
          'srt',
          'pipe:1',
        ],
        15_000,
        (child) => {
          this.trackChild(child, mySeq);
        },
      );
      const refIntervals = parseSubtitleIntervals(extracted.stdout);
      if (refIntervals.length >= 4) {
        return {
          intervals: refIntervals,
          windowStartSec: startSec,
          windowEndSec: startSec + windowDurationSec,
          centerSec: startSec + windowDurationSec / 2,
        };
      }
      return null;
    }

    // Voice-band isolated audio speech detection
    const audioRun = await runFfmpegCapture(
      this.ffmpegPath,
      [
        '-nostdin',
        '-ss',
        String(startSec),
        '-i',
        mediaUrl,
        '-t',
        String(windowDurationSec),
        '-vn',
        '-sn',
        '-af',
        VOICE_BAND_FILTER,
        '-f',
        'null',
        '-',
      ],
      15_000,
      (child) => {
        this.trackChild(child, mySeq);
      },
    );
    const speechIntervals = parseFfmpegSilenceDetect(audioRun.stderr, startSec, windowDurationSec);
    if (speechIntervals.length >= 4) {
      return {
        intervals: speechIntervals,
        windowStartSec: startSec,
        windowEndSec: startSec + windowDurationSec,
        centerSec: startSec + windowDurationSec / 2,
      };
    }
    return null;
  }

  private async extractVideoReference(
    source: ActiveSyncMediaSource,
    currentTimeSec: number,
    durationSec: number,
    mySeq: number,
  ): Promise<CachedVideoReference | null> {
    if (!source.mediaUrl || !this.ffmpegPath) return null;

    const cached = this.refCache.get(source.mediaUrl);
    if (cached && Date.now() - cached.extractedAt < REF_CACHE_TTL_MS) {
      return cached;
    }

    const windowDuration = 50;
    let w1Start = Math.max(0, Math.floor(currentTimeSec - 10));
    if (currentTimeSec < 30 && durationSec >= 300) {
      w1Start = Math.max(45, Math.floor(durationSec * 0.2));
    }

    const w2Start =
      durationSec >= 360
        ? Math.min(Math.max(w1Start + 180, Math.floor(durationSec * 0.7)), Math.floor(durationSec - 70))
        : -1;
    const hasW2 = w2Start > w1Start + 150;

    // 1. Try embedded text subtitle reference first (run Window 1 & Window 2 in parallel!)
    if (source.hasEmbeddedSubs) {
      const subIdx = source.embeddedSubStreamIndex ?? 0;
      const [firstWin1, firstWin2] = await Promise.all([
        this.extractSingleWindowRef(source.mediaUrl, w1Start, windowDuration, true, subIdx, mySeq),
        hasW2
          ? this.extractSingleWindowRef(source.mediaUrl, w2Start, windowDuration, true, subIdx, mySeq)
          : Promise.resolve(null),
      ]);
      let win1 = firstWin1;
      if (!win1 && w1Start < 180 && mySeq === this.runSeq) {
        win1 = await this.extractSingleWindowRef(source.mediaUrl, 180, windowDuration, true, subIdx, mySeq);
      }
      if (win1) {
        const win2 = firstWin2 && firstWin2.windowStartSec > win1.windowStartSec + 120 ? firstWin2 : null;
        const entry: CachedVideoReference = {
          mediaUrl: source.mediaUrl,
          method: 'embedded-reference',
          win1,
          win2,
          extractedAt: Date.now(),
        };
        this.putRefCache(entry);
        return entry;
      }
    }

    // 2. Fall back to voice-band audio isolation (run Window 1 & Window 2 in parallel!)
    if (mySeq !== this.runSeq) return null;
    const [audioWin1, audioWin2Raw] = await Promise.all([
      this.extractSingleWindowRef(source.mediaUrl, w1Start, windowDuration, false, 0, mySeq),
      hasW2
        ? this.extractSingleWindowRef(source.mediaUrl, w2Start, windowDuration, false, 0, mySeq)
        : Promise.resolve(null),
    ]);
    if (!audioWin1) return null;

    const audioWin2 =
      audioWin2Raw && audioWin2Raw.windowStartSec > audioWin1.windowStartSec + 120
        ? audioWin2Raw
        : null;

    const entry: CachedVideoReference = {
      mediaUrl: source.mediaUrl,
      method: 'audio-voice',
      win1: audioWin1,
      win2: audioWin2,
      extractedAt: Date.now(),
    };
    this.putRefCache(entry);
    return entry;
  }

  private putRefCache(entry: CachedVideoReference): void {
    this.refCache.delete(entry.mediaUrl);
    this.refCache.set(entry.mediaUrl, entry);
    while (this.refCache.size > MAX_REF_CACHE_ENTRIES) {
      const oldest = this.refCache.keys().next().value;
      if (oldest !== undefined) this.refCache.delete(oldest);
      else break;
    }
  }

  async getCueList(request: { subtitleUrl?: string; subtitleText?: string }): Promise<SubtitleCueItem[]> {
    if (typeof request.subtitleUrl === 'string' && /^https?:\/\//i.test(request.subtitleUrl)) {
      const fetched = await fetchAndParseCuesWithFallback(request.subtitleUrl, 1);
      if (fetched && fetched.cues.length > 0) return fetched.cues;
    }
    if (typeof request.subtitleText === 'string' && request.subtitleText.trim().length > 20) {
      return parseSubtitleCues(request.subtitleText);
    }
    return [];
  }

  async verifyBatch(
    request: SubtitleBatchVerifyRequest,
    overrideSource?: ActiveSyncMediaSource,
  ): Promise<SubtitleBatchVerifyResponse> {
    const mySeq = ++this.runSeq;
    this.killActiveChild();
    const source = overrideSource ?? this.getActiveMediaSource();

    if (!source.mediaUrl || !this.ffmpegPath) {
      return {
        ok: false,
        method: 'none',
        verified: [],
        duplicatesCollapsed: 0,
        filteredOut: 0,
        totalChecked: 0,
        message: !source.mediaUrl ? 'No active video playing.' : 'ffmpeg.exe not found.',
      };
    }

    const candidates = (request.candidates ?? [])
      .filter((c) => c && typeof c.url === 'string' && /^https?:\/\//i.test(c.url))
      .slice(0, 10);

    if (candidates.length === 0) {
      return {
        ok: false,
        method: 'none',
        verified: [],
        duplicatesCollapsed: 0,
        filteredOut: 0,
        totalChecked: 0,
        message: 'No external subtitle URLs to verify.',
      };
    }

    const current = Number.isFinite(request.currentTimeSec)
      ? Math.max(0, request.currentTimeSec)
      : (source.currentTimeSec ?? 0);
    const durationSec =
      Number.isFinite(request.durationSec) && (request.durationSec ?? 0) > 0
        ? (request.durationSec as number)
        : (source.durationSec ?? 0);

    // Run video reference extraction IN PARALLEL with fetching up to 10 external subtitles!
    const refPromise = this.extractVideoReference(source, current, durationSec, mySeq);

    interface FetchedCandidate {
      cand: (typeof candidates)[number];
      cues: SubtitleCueItem[];
      encodingRepaired: boolean;
      hash: string;
    }

    const fetchedList: Array<FetchedCandidate | null> = new Array(candidates.length).fill(null);
    let cursor = 0;
    const concurrency = 6;
    const worker = async () => {
      while (cursor < candidates.length && mySeq === this.runSeq) {
        const idx = cursor++;
        const cand = candidates[idx];
        const parsed = await fetchAndParseCuesWithFallback(cand.url, 20);
        if (!parsed) continue;
        // Filter wrong-episode / wrong-cut files when runtime is known (>= 5 min)
        if (durationSec >= 300) {
          const lastEnd = parsed.cues[parsed.cues.length - 1]?.endSec ?? 0;
          if (lastEnd < durationSec * 0.2 || lastEnd > durationSec * 1.45) {
            continue;
          }
        }
        fetchedList[idx] = {
          cand,
          cues: parsed.cues,
          encodingRepaired: parsed.encodingRepaired,
          hash: computeNormalizedContentHash(parsed.cues),
        };
      }
    };

    const [videoRef] = await Promise.all([
      refPromise,
      Promise.all(Array.from({ length: Math.min(concurrency, candidates.length) }, () => worker())),
    ]);

    if (mySeq !== this.runSeq) {
      return {
        ok: false,
        method: 'none',
        verified: [],
        duplicatesCollapsed: 0,
        filteredOut: 0,
        totalChecked: candidates.length,
        message: 'Verification superseded by a newer request.',
      };
    }

    // Deduplicate identical subtitle files
    const seenHashes = new Set<string>();
    const uniqueCandidates: FetchedCandidate[] = [];
    let duplicatesCollapsed = 0;
    let filteredOut = 0;

    for (const item of fetchedList) {
      if (!item) {
        filteredOut++;
        continue;
      }
      if (seenHashes.has(item.hash)) {
        duplicatesCollapsed++;
        continue;
      }
      seenHashes.add(item.hash);
      uniqueCandidates.push(item);
    }

    if (!videoRef || uniqueCandidates.length === 0) {
      return {
        ok: false,
        method: videoRef?.method ?? 'none',
        verified: [],
        duplicatesCollapsed,
        filteredOut,
        totalChecked: candidates.length,
        message:
          uniqueCandidates.length === 0
            ? 'All candidate subtitles were empty or mismatched.'
            : 'Could not extract video reference.',
      };
    }

    const stepSec = videoRef.method === 'embedded-reference' ? 0.05 : 0.1;
    const maxOffsetSec = videoRef.method === 'embedded-reference' ? 30 : 20;

    interface ScoredItem {
      item: FetchedCandidate;
      sync: ReturnType<typeof computeTwoWindowSync>;
      rankScore: number;
    }

    const preferArabic = /^(?:ar|ara|arb)/i.test(request.preferredLang || '');

    const scored: ScoredItem[] = uniqueCandidates.map((item) => {
      const sync = computeTwoWindowSync(videoRef.win1, videoRef.win2, item.cues, {
        stepSec,
        maxOffsetSec,
      });
      const modeBonus =
        sync.syncMode === 'in-sync'
          ? 0.08
          : sync.syncMode === 'shifted'
            ? 0.05
            : sync.syncMode === 'fps-fixed'
              ? 0.02
              : 0;
      const originLower = (item.cand.origin ?? '').toLowerCase();
      const originBonus = originLower.includes('subsource')
        ? 0.03
        : originLower.includes('subdl')
          ? 0.02
          : 0;

      // Verify script purity for Arabic subtitles so mis-tagged Latin/mojibake files sink to the bottom
      let scriptAdjustment = 0;
      if (preferArabic && item.cues.length > 0) {
        const sample = item.cues
          .slice(0, 40)
          .map((c) => c.text)
          .join(' ');
        const letters = sample.match(/\p{L}/gu)?.length ?? 0;
        const arabicLetters = sample.match(/[\u0600-\u06FF]/g)?.length ?? 0;
        if (letters >= 20) {
          const ratio = arabicLetters / letters;
          if (ratio < 0.15) scriptAdjustment = -0.55;
          else if (ratio >= 0.75) scriptAdjustment = 0.03;
        }
      }

      // Slight cue density bonus (full episode subs vs truncated partial files)
      const densityBonus = item.cues.length >= 120 ? 0.02 : item.cues.length < 30 ? -0.15 : 0;

      return {
        item,
        sync,
        rankScore: sync.confidence + modeBonus + originBonus + scriptAdjustment + densityBonus,
      };
    });

    scored.sort((a, b) => b.rankScore - a.rankScore);
    const topFive = scored.slice(0, 5);

    const verified: VerifiedSubtitleCandidate[] = [];
    for (const entry of topFive) {
      const { item, sync } = entry;
      const needsRetimedVtt =
        sync.syncMode === 'fps-fixed' ||
        sync.syncMode === 'piecewise' ||
        item.encodingRepaired;
      let retimedVttUrl: string | undefined;
      if (needsRetimedVtt) {
        const vttText = buildRetimedVtt(item.cues, sync.transform);
        retimedVttUrl = await this.publishRetimedVtt(vttText);
      }
      const preview = getPreviewCueAtTime(item.cues, current, sync.transform);
      verified.push({
        trackId: item.cand.id,
        url: item.cand.url,
        origin: (item.cand.origin ?? 'External').replace(/\s*subtitles\s*$/i, '').trim() || 'External',
        label: item.cand.label,
        confidence: sync.confidence,
        syncMode: sync.syncMode,
        offsetSec: sync.offsetSec,
        scale: sync.scale,
        fpsLabel: sync.fpsLabel,
        encodingRepaired: item.encodingRepaired,
        cueCount: item.cues.length,
        previewLine: preview?.text,
        retimedVttUrl,
        needsRetimedVtt,
        transform: sync.transform,
      });
    }

    return {
      ok: verified.length > 0,
      method: videoRef.method,
      verified,
      duplicatesCollapsed,
      filteredOut,
      totalChecked: candidates.length,
    };
  }

  async autoSync(
    request: SubtitleSyncRequest,
    overrideSource?: ActiveSyncMediaSource,
  ): Promise<SubtitleSyncResult> {
    const mySeq = ++this.runSeq;
    this.killActiveChild();
    const source = overrideSource ?? this.getActiveMediaSource();
    if (!source.mediaUrl) {
      return {
        ok: false,
        offsetSec: 0,
        confidence: 0,
        method: 'none',
        matchedCues: 0,
        message: 'Start playing a video first to auto-sync subtitles.',
      };
    }

    let targetCues: SubtitleCueItem[] = [];
    let encodingRepaired = false;
    let hadAnySource = false;

    if (typeof request.subtitleUrl === 'string' && /^https?:\/\//i.test(request.subtitleUrl)) {
      hadAnySource = true;
      const fetched = await fetchAndParseCuesWithFallback(request.subtitleUrl, 5);
      if (fetched) {
        targetCues = fetched.cues;
        encodingRepaired = fetched.encodingRepaired;
      }
    }

    if (
      targetCues.length < 5 &&
      typeof request.subtitleText === 'string' &&
      request.subtitleText.trim().length > 40
    ) {
      hadAnySource = true;
      const parsed = parseSubtitleCues(request.subtitleText);
      if (parsed.length > targetCues.length) {
        targetCues = parsed;
      }
    }

    if (
      targetCues.length < 5 &&
      source.externalSubUrl &&
      source.externalSubUrl !== request.subtitleUrl
    ) {
      hadAnySource = true;
      const fetched = await fetchAndParseCuesWithFallback(source.externalSubUrl, 5);
      if (fetched && fetched.cues.length > targetCues.length) {
        targetCues = fetched.cues;
        encodingRepaired = fetched.encodingRepaired;
      }
    }

    if (!hadAnySource) {
      return {
        ok: false,
        offsetSec: 0,
        confidence: 0,
        method: 'none',
        matchedCues: 0,
        message: source.selectedSubIsEmbedded
          ? 'The active subtitle is embedded in the video (already synced). Select an external subtitle first.'
          : 'Load an external subtitle (e.g. SubSource / SubDL / OpenSubtitles) first.',
      };
    }

    if (targetCues.length < 5) {
      return {
        ok: false,
        offsetSec: 0,
        confidence: 0,
        method: 'none',
        matchedCues: targetCues.length,
        message: 'Active external subtitle has too few cues to auto-sync.',
      };
    }

    if (!this.ffmpegPath) {
      return {
        ok: false,
        offsetSec: 0,
        confidence: 0,
        method: 'none',
        matchedCues: 0,
        message: 'Local ffmpeg.exe was not found in Stremio installation.',
      };
    }

    const rawCurrent =
      Number.isFinite(request.currentTimeSec) && request.currentTimeSec > 0
        ? request.currentTimeSec
        : (source.currentTimeSec ?? 0);
    const current = Number.isFinite(rawCurrent) ? Math.max(0, rawCurrent) : 0;
    const durationSec =
      Number.isFinite(request.durationSec) && (request.durationSec ?? 0) > 0
        ? (request.durationSec as number)
        : (source.durationSec ?? 0);

    const videoRef = await this.extractVideoReference(source, current, durationSec, mySeq);
    if (mySeq !== this.runSeq) {
      return {
        ok: false,
        offsetSec: 0,
        confidence: 0,
        method: 'none',
        matchedCues: 0,
        message: 'Auto-sync superseded by a newer request.',
      };
    }

    if (!videoRef) {
      return {
        ok: false,
        offsetSec: 0,
        confidence: 0,
        method: 'none',
        matchedCues: 0,
        message: 'Could not find a high-confidence alignment. Use Quick Sync (Shift+S) or [ / ] to nudge timing.',
      };
    }

    const stepSec = videoRef.method === 'embedded-reference' ? 0.05 : 0.1;
    const maxOffsetSec = videoRef.method === 'embedded-reference' ? 30 : 20;
    const sync = computeTwoWindowSync(videoRef.win1, videoRef.win2, targetCues, {
      stepSec,
      maxOffsetSec,
    });

    if (sync.confidence < 0.22) {
      return {
        ok: false,
        offsetSec: 0,
        confidence: sync.confidence,
        method: 'none',
        matchedCues: 0,
        message: 'Low confidence alignment. Use Quick Sync (Shift+S) or [ / ] to nudge timing.',
      };
    }

    let retimedVttUrl: string | undefined;
    if (
      sync.syncMode === 'fps-fixed' ||
      sync.syncMode === 'piecewise' ||
      encodingRepaired
    ) {
      const vttText = buildRetimedVtt(targetCues, sync.transform);
      retimedVttUrl = await this.publishRetimedVtt(vttText);
    }

    const viaLabel =
      videoRef.method === 'embedded-reference' ? 'embedded track' : 'voice audio';
    const pct = Math.round(sync.confidence * 100);
    let message: string;
    if (sync.syncMode === 'fps-fixed') {
      message = `FPS Fixed (${sync.fpsLabel}, ${pct}% via ${viaLabel})`;
    } else if (sync.syncMode === 'piecewise') {
      message = `Cut-Fixed (${pct}% via ${viaLabel})`;
    } else {
      const sign = sync.offsetSec >= 0 ? '+' : '';
      message = `Synced ${sign}${sync.offsetSec.toFixed(2)}s (${pct}% via ${viaLabel})`;
    }

    return {
      ok: true,
      offsetSec: sync.offsetSec,
      confidence: sync.confidence,
      method: videoRef.method,
      matchedCues: sync.matchedCues,
      message,
      retimedVttUrl,
      syncMode: sync.syncMode,
      fpsLabel: sync.fpsLabel,
      encodingRepaired,
    };
  }
}
