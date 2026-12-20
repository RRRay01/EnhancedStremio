import { spawn, type ChildProcess } from 'node:child_process';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { existsSync, realpathSync } from 'node:fs';
import * as http from 'node:http';
import * as https from 'node:https';
import type { LookupFunction } from 'node:net';
import { endianness } from 'node:os';
import { join, resolve, sep } from 'node:path';
import {
  createSafeIpv4Lookup,
  isAllowedLocalStreamingServerUrl,
  validateOutboundHttpUrl,
} from './safeNet';
import { gunzipSync, inflateSync } from 'node:zlib';
import {
  buildRetimedVtt,
  computeNormalizedContentHash,
  decodeSubtitleBuffer,
  getPreviewCueAtTime,
  parseSubtitleCues,
} from '../shared/subtitleRetimer';
import { rankSubtitleTracks } from '../shared/subtitleRanker';
import {
  computeMultiWindowSync,
  extractSpeechActivityEnvelope,
  parseSubtitleIntervals,
  type MultiWindowRef,
} from '../shared/subtitleSyncAlgorithm';
import { getLanguageSpec, normalizeSubtitleLanguageCode } from '../shared/streamScorer';
import type {
  SubtitleBatchCandidateInput,
  SubtitleBatchVerifyRequest,
  SubtitleBatchVerifyResponse,
  SubtitleCueItem,
  SubtitleSyncRequest,
  SubtitleSyncResult,
  VerifiedSubtitleCandidate,
} from '../shared/types';
import type { StreamAddonEndpoint } from './stremioDataService';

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

const safeLookup = createSafeIpv4Lookup(false) as unknown as LookupFunction;
const localServerLookup = createSafeIpv4Lookup(true) as unknown as LookupFunction;

interface SubtitleHttpAgents {
  httpAgent: http.Agent;
  httpsAgent: https.Agent;
  localHttpAgent: http.Agent;
}

function createSubtitleHttpAgents(): SubtitleHttpAgents {
  return {
    httpAgent: new http.Agent({ keepAlive: true, maxSockets: 16, family: 4, lookup: safeLookup }),
    httpsAgent: new https.Agent({ keepAlive: true, maxSockets: 16, family: 4, lookup: safeLookup }),
    localHttpAgent: new http.Agent({ keepAlive: true, maxSockets: 8, family: 4, lookup: localServerLookup }),
  };
}

const defaultAgents = createSubtitleHttpAgents();

const PCM_SAMPLE_RATE = 8000;
const PCM_FRAME_STEP_SEC = 0.05;
const VOCAL_BAND_PCM_FILTER = 'highpass=f=220,lowpass=f=3400';

/**
 * Validates that an FFmpeg `-i` media input is either an `http:`/`https:` URL (never starting
 * with `-`) or a canonical local file strictly inside the configured offline downloads directory.
 */
export function validateFfmpegMediaInput(
  mediaUrl: string,
  allowedLocalDir?: string,
): { ok: true; input: string; isLocalFile: boolean } | { ok: false } {
  const trimmed = typeof mediaUrl === 'string' ? mediaUrl.trim() : '';
  if (!trimmed || trimmed.startsWith('-')) {
    return { ok: false };
  }

  if (/^https?:\/\//i.test(trimmed)) {
    try {
      const parsed = new URL(trimmed);
      if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
        return { ok: true, input: trimmed, isLocalFile: false };
      }
    } catch {
      return { ok: false };
    }
    return { ok: false };
  }

  // Reject explicit non-HTTP URI schemes (file:, concat:, subfile:, crypto:, data:, etc.)
  if (/^[a-z][a-z0-9+.-]*:/i.test(trimmed) && !/^[a-z]:[\\/]/i.test(trimmed)) {
    return { ok: false };
  }

  if (!allowedLocalDir || !existsSync(trimmed) || !existsSync(allowedLocalDir)) {
    return { ok: false };
  }

  try {
    const canonicalDir = realpathSync(resolve(allowedLocalDir));
    const canonicalFile = realpathSync(resolve(trimmed));
    const isWin = process.platform === 'win32';
    const normDir = isWin ? canonicalDir.toLowerCase() : canonicalDir;
    const normFile = isWin ? canonicalFile.toLowerCase() : canonicalFile;
    const prefix = normDir.endsWith(sep) ? normDir : `${normDir}${sep}`;
    if (!normFile.startsWith(prefix)) {
      return { ok: false };
    }
    return { ok: true, input: canonicalFile, isLocalFile: true };
  } catch {
    return { ok: false };
  }
}

interface DecodedSubtitleFetch {
  text: string;
  encodingRepaired: boolean;
}

function isAllowedLocalSubtitleConverterUrl(parsed: URL): boolean {
  return isAllowedLocalStreamingServerUrl(parsed) && /^\/subtitles\.vtt$/i.test(parsed.pathname);
}

/**
 * Downloads an external subtitle file (SRT / WebVTT / ASS) over IPv4-first HTTP(S),
 * following redirects, decompressing gzip/deflate, and repairing Windows-1256 (CP1256) Arabic encoding.
 * Allows local Stremio streaming server `/subtitles.vtt` ONLY on the initial hop (never via external redirects).
 */
export function fetchExternalSubtitleDecoded(
  rawUrl: string,
  redirectsLeft = 5,
  allowLocalConverter = true,
  agents: SubtitleHttpAgents = defaultAgents,
): Promise<DecodedSubtitleFetch | null> {
  return new Promise((resolve) => {
    const parsed = validateOutboundHttpUrl(rawUrl, {
      allowLocalStreamingServer: allowLocalConverter,
    });
    if (!parsed) {
      resolve(null);
      return;
    }

    const isLocalServer = isAllowedLocalStreamingServerUrl(parsed);
    if (isLocalServer && (!allowLocalConverter || !isAllowedLocalSubtitleConverterUrl(parsed))) {
      resolve(null);
      return;
    }

    const isHttps = parsed.protocol === 'https:';
    const lib = isHttps ? https : http;
    const agent = isLocalServer
      ? agents.localHttpAgent
      : isHttps
        ? agents.httpsAgent
        : agents.httpAgent;
    let settled = false;
    const done = (val: DecodedSubtitleFetch | null) => {
      if (settled) return;
      settled = true;
      resolve(val);
    };

    let req: http.ClientRequest;
    try {
      req = lib.request(
        parsed,
        {
          method: 'GET',
          agent,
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
              // Never allow a remote redirect to pivot onto the local streaming server
              void fetchExternalSubtitleDecoded(nextUrl, redirectsLeft - 1, false, agents)
                .then(done)
                .catch(() => done(null));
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

async function fetchAndParseCuesWithFallback(
  rawUrl: string,
  minCues = 5,
  agents: SubtitleHttpAgents = defaultAgents,
): Promise<{ cues: SubtitleCueItem[]; encodingRepaired: boolean } | null> {
  const direct = await fetchExternalSubtitleDecoded(rawUrl, 5, true, agents);
  if (direct) {
    const cues = parseSubtitleCues(direct.text);
    if (cues.length >= minCues) {
      return { cues, encodingRepaired: direct.encodingRepaired };
    }
  }
  if (!/^http:\/\/(?:127\.0\.0\.1|localhost):11470\/subtitles\.vtt/i.test(rawUrl)) {
    const convertedUrl = `http://127.0.0.1:11470/subtitles.vtt?from=${encodeURIComponent(rawUrl)}`;
    const converted = await fetchExternalSubtitleDecoded(convertedUrl, 5, true, agents);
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

function runFfmpegCaptureRaw(
  ffmpegPath: string,
  args: string[],
  timeoutMs: number,
  onChild?: (child: ChildProcess | null) => void,
): Promise<{ stdout: Buffer; stderr: string; exitCode: number | null }> {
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
        stdout: Buffer.concat(outChunks, outBytes),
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

async function runFfmpegCapture(
  ffmpegPath: string,
  args: string[],
  timeoutMs: number,
  onChild?: (child: ChildProcess | null) => void,
): Promise<{ stdout: string; stderr: string; exitCode: number | null }> {
  const res = await runFfmpegCaptureRaw(ffmpegPath, args, timeoutMs, onChild);
  return { stdout: res.stdout.toString('utf8'), stderr: res.stderr, exitCode: res.exitCode };
}

function fetchSubtitleAddonJson(
  rawUrl: string,
  timeoutMs = 2800,
  agents: SubtitleHttpAgents = defaultAgents,
): Promise<unknown | null> {
  return new Promise((resolve) => {
    const parsed = validateOutboundHttpUrl(rawUrl);
    if (!parsed) {
      resolve(null);
      return;
    }
    const isHttps = parsed.protocol === 'https:';
    const lib = isHttps ? https : http;
    let settled = false;
    const done = (val: unknown | null) => {
      if (settled) return;
      settled = true;
      resolve(val);
    };
    let req: http.ClientRequest;
    try {
      req = lib.request(
        parsed,
        {
          method: 'GET',
          agent: isHttps ? agents.httpsAgent : agents.httpAgent,
          headers: { Accept: 'application/json', 'Accept-Encoding': 'gzip, deflate', 'User-Agent': 'Stremio/5.0' },
          timeout: timeoutMs,
        },
        (res) => {
        const status = res.statusCode ?? 0;
        if (status < 200 || status >= 300) {
          res.resume();
          done(null);
          return;
        }
        const chunks: Buffer[] = [];
        let total = 0;
        const MAX_JSON = 2 * 1024 * 1024;
        res.on('data', (c: Buffer) => {
          total += c.length;
          if (total <= MAX_JSON) chunks.push(c);
          else {
            req.destroy();
            done(null);
          }
        });
        res.on('end', () => {
          try {
            let buf: Buffer = Buffer.concat(chunks, total);
            const enc = String(res.headers['content-encoding'] ?? '').toLowerCase();
            if (enc.includes('gzip') || (buf.length >= 2 && buf[0] === 0x1f && buf[1] === 0x8b)) {
              buf = gunzipSync(buf, { maxOutputLength: MAX_JSON * 4 });
            } else if (enc.includes('deflate')) {
              buf = inflateSync(buf, { maxOutputLength: MAX_JSON * 4 });
            }
            done(JSON.parse(buf.toString('utf8')));
          } catch {
            done(null);
          }
        });
        res.on('error', () => done(null));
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
  windows: MultiWindowRef[];
  extractedAt: number;
}

const MAX_REF_CACHE_ENTRIES = 8;
const REF_CACHE_TTL_MS = 15 * 60 * 1000;
const MAX_SERVED_VTT_ENTRIES = 24;
const MAX_CUE_CACHE_ENTRIES = 32;

export class SubtitleSyncService {
  private readonly ffmpegPath: string | null;
  private readonly activeChildren = new Set<ChildProcess>();
  private readonly httpAgents: SubtitleHttpAgents = createSubtitleHttpAgents();
  private runSeq = 0;

  private readonly refCache = new Map<string, CachedVideoReference>();
  private readonly cueListCache = new Map<string, SubtitleCueItem[]>();
  private readonly sessionToken = randomBytes(16).toString('hex');
  private readonly servedVtts = new Map<string, string>();
  private vttServer: http.Server | null = null;
  private vttPort = 0;
  private vttServerStartPromise: Promise<number> | null = null;
  private nextVttSeq = 1;

  constructor(
    private readonly getActiveMediaSource: () => ActiveSyncMediaSource,
    private readonly getSubtitleAddonEndpoints?: (type: 'movie' | 'series') => StreamAddonEndpoint[],
    private readonly getAllowedDownloadDir?: () => string,
    private readonly resolveAllowedLocalMedia?: (filePath: string) => string | null,
  ) {
    this.ffmpegPath = findLocalFfmpegPath();
  }

  getVttPort(): number {
    return this.vttPort;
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
      const expectedTokenBuf = Buffer.from(this.sessionToken, 'utf8');
      const srv = http.createServer((req, res) => {
        req.on('error', () => {});
        res.on('error', () => {});
        const reqPath = (req.url ?? '').split('?')[0];
        const parts = reqPath.split('/');
        // Expected shape: /sub/<token>/<id>
        if (parts.length !== 4 || parts[0] !== '' || parts[1] !== 'sub') {
          res.writeHead(404);
          res.end();
          return;
        }
        const providedTokenBuf = Buffer.from(parts[2], 'utf8');
        if (
          providedTokenBuf.length !== expectedTokenBuf.length ||
          !timingSafeEqual(providedTokenBuf, expectedTokenBuf)
        ) {
          res.writeHead(404);
          res.end();
          return;
        }
        const id = parts[3];
        const content = this.servedVtts.get(id);
        if (!content) {
          res.writeHead(404);
          res.end();
          return;
        }
        res.writeHead(200, {
          'Content-Type': 'text/vtt; charset=utf-8',
          'Cache-Control': 'no-store',
        });
        res.end(content, 'utf8');
      });

      srv.on('clientError', (_err, socket) => {
        try {
          socket.destroy();
        } catch {
          // Ignore
        }
      });

      srv.once('error', (err) => {
        this.vttServerStartPromise = null;
        reject(err);
      });
      srv.listen(0, '127.0.0.1', () => {
        srv.removeAllListeners('error');
        srv.on('error', () => {});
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
    this.cueListCache.clear();
    this.vttServerStartPromise = null;
    if (this.vttServer) {
      try {
        this.vttServer.close();
      } catch {
        // Ignore close error
      }
      this.vttServer = null;
      this.vttPort = 0;
    }
    this.httpAgents.httpAgent.destroy();
    this.httpAgents.httpsAgent.destroy();
    this.httpAgents.localHttpAgent.destroy();
  }

  private cacheCueList(url: string, cues: SubtitleCueItem[]): void {
    this.cueListCache.delete(url);
    this.cueListCache.set(url, cues);
    while (this.cueListCache.size > MAX_CUE_CACHE_ENTRIES) {
      const oldest = this.cueListCache.keys().next().value;
      if (oldest !== undefined) this.cueListCache.delete(oldest);
      else break;
    }
  }

  private async extractSingleWindowRef(
    mediaUrl: string,
    startSec: number,
    windowDurationSec: number,
    useEmbeddedSub: boolean,
    embeddedSubIdx: number,
    mySeq: number,
  ): Promise<MultiWindowRef | null> {
    if (!this.ffmpegPath || mySeq !== this.runSeq) return null;

    let validatedInput = validateFfmpegMediaInput(mediaUrl, this.getAllowedDownloadDir?.());
    if (!validatedInput.ok && this.resolveAllowedLocalMedia) {
      const resolvedRegistered = this.resolveAllowedLocalMedia(mediaUrl);
      if (resolvedRegistered) {
        validatedInput = { ok: true, input: resolvedRegistered, isLocalFile: true };
      }
    }
    if (!validatedInput.ok) return null;
    const protocolWhitelist = validatedInput.isLocalFile
      ? 'file,http,https,tcp,tls,crypto'
      : 'http,https,tcp,tls,crypto';

    if (useEmbeddedSub) {
      const extracted = await runFfmpegCapture(
        this.ffmpegPath,
        [
          '-nostdin',
          '-loglevel',
          'error',
          '-protocol_whitelist',
          protocolWhitelist,
          '-ss',
          String(startSec),
          '-copyts',
          '-i',
          validatedInput.input,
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
      if (mySeq !== this.runSeq || extracted.exitCode !== 0) {
        return null;
      }
      const refIntervals = parseSubtitleIntervals(extracted.stdout);
      if (refIntervals.length >= 5) {
        return {
          intervals: refIntervals,
          windowStartSec: startSec,
          windowEndSec: startSec + windowDurationSec,
          centerSec: startSec + windowDurationSec / 2,
        };
      }
      return null;
    }

    // Adaptive speech-energy PCM extraction: 8 kHz mono 16-bit PCM with vocal bandpass (no dynaudnorm!)
    const pcmRun = await runFfmpegCaptureRaw(
      this.ffmpegPath,
      [
        '-nostdin',
        '-loglevel',
        'error',
        '-protocol_whitelist',
        protocolWhitelist,
        '-ss',
        String(startSec),
        '-i',
        validatedInput.input,
        '-t',
        String(windowDurationSec),
        '-vn',
        '-sn',
        '-af',
        VOCAL_BAND_PCM_FILTER,
        '-ac',
        '1',
        '-ar',
        String(PCM_SAMPLE_RATE),
        '-f',
        's16le',
        'pipe:1',
      ],
      16_000,
      (child) => {
        this.trackChild(child, mySeq);
      },
    );

    if (mySeq !== this.runSeq || pcmRun.exitCode !== 0) {
      return null;
    }

    const sampleCount = Math.floor(pcmRun.stdout.byteLength / 2);
    if (sampleCount < PCM_SAMPLE_RATE * 10) return null;

    let pcm16: Int16Array;
    if (endianness() === 'LE' && pcmRun.stdout.byteOffset % 2 === 0) {
      pcm16 = new Int16Array(pcmRun.stdout.buffer, pcmRun.stdout.byteOffset, sampleCount);
    } else {
      pcm16 = new Int16Array(sampleCount);
      for (let i = 0; i < sampleCount; i++) {
        pcm16[i] = pcmRun.stdout.readInt16LE(i * 2);
      }
    }

    const envelope = extractSpeechActivityEnvelope(pcm16, PCM_SAMPLE_RATE, PCM_FRAME_STEP_SEC);
    if (envelope.length < 40) return null;

    const actualDuration = envelope.length * PCM_FRAME_STEP_SEC;
    return {
      envelope,
      frameStepSec: PCM_FRAME_STEP_SEC,
      windowStartSec: startSec,
      windowEndSec: startSec + actualDuration,
      centerSec: startSec + actualDuration / 2,
    };
  }

  private computeWindowStarts(currentTimeSec: number, durationSec: number, windowDuration: number): number[] {
    let w1 = Math.max(0, Math.floor(currentTimeSec - 15));
    if (currentTimeSec < 35 && durationSec >= 300) {
      w1 = Math.max(45, Math.floor(durationSec * 0.18));
    }

    const starts: number[] = [w1];
    if (durationSec >= 420) {
      const mid = Math.min(Math.floor(durationSec * 0.48), Math.floor(durationSec - windowDuration - 20));
      const late = Math.min(Math.floor(durationSec * 0.76), Math.floor(durationSec - windowDuration - 15));
      for (const candidate of [mid, late]) {
        if (candidate > 0 && starts.every((s) => Math.abs(s - candidate) >= 140)) {
          starts.push(candidate);
        }
      }
    } else if (durationSec >= 300) {
      const late = Math.min(Math.floor(durationSec * 0.7), Math.floor(durationSec - windowDuration - 10));
      if (late > w1 + 120) {
        starts.push(late);
      }
    } else if (durationSec <= 0 && w1 < 60) {
      // When duration isn't known yet near playback start (often opening theme/credits),
      // also sample ~4 minutes in so intro music alone never dominates alignment.
      starts.push(240);
    }
    return starts.sort((a, b) => a - b);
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

    // 1. Try ANY embedded text subtitle track as an ultra-accurate timing reference first
    if (source.hasEmbeddedSubs) {
      const subWinDur = 60;
      const starts = this.computeWindowStarts(currentTimeSec, durationSec, subWinDur);
      const subIdx = source.embeddedSubStreamIndex ?? 0;
      const rawWins = await Promise.all(
        starts.map((s) => this.extractSingleWindowRef(source.mediaUrl!, s, subWinDur, true, subIdx, mySeq)),
      );
      let validWins = rawWins.filter((w): w is MultiWindowRef => Boolean(w));
      if (validWins.length === 0 && starts[0] < 180 && mySeq === this.runSeq) {
        const retry = await this.extractSingleWindowRef(source.mediaUrl, 180, subWinDur, true, subIdx, mySeq);
        if (retry) validWins = [retry];
      }
      if (mySeq !== this.runSeq) return null;
      if (validWins.length > 0) {
        const entry: CachedVideoReference = {
          mediaUrl: source.mediaUrl,
          method: 'embedded-reference',
          windows: validWins,
          extractedAt: Date.now(),
        };
        this.putRefCache(entry);
        return entry;
      }
    }

    // 2. Fall back to 3-window adaptive PCM speech-energy VAD
    if (mySeq !== this.runSeq) return null;
    const audioWinDur = 75;
    const starts = this.computeWindowStarts(currentTimeSec, durationSec, audioWinDur);
    const rawAudioWins = await Promise.all(
      starts.map((s) => this.extractSingleWindowRef(source.mediaUrl!, s, audioWinDur, false, 0, mySeq)),
    );
    if (mySeq !== this.runSeq) return null;
    const validAudioWins = rawAudioWins.filter((w): w is MultiWindowRef => Boolean(w));
    if (validAudioWins.length === 0) return null;

    const entry: CachedVideoReference = {
      mediaUrl: source.mediaUrl,
      method: 'audio-voice',
      windows: validAudioWins,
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

  private async fetchFallbackAddonSubtitles(
    mediaType: 'movie' | 'series',
    videoId: string,
    preferredLang: string,
  ): Promise<SubtitleBatchCandidateInput[]> {
    if (!this.getSubtitleAddonEndpoints) return [];
    const addons = this.getSubtitleAddonEndpoints(mediaType);
    if (addons.length === 0) return [];

    const prefSpec = getLanguageSpec(preferredLang || 'ara');
    const results = await Promise.all(
      addons.slice(0, 6).map(async (addon): Promise<SubtitleBatchCandidateInput[]> => {
        const base = addon.transportUrl.replace(/\/manifest\.json(?:\?.*)?$/i, '').replace(/\/+$/, '');
        const url = `${base}/subtitles/${encodeURIComponent(mediaType)}/${encodeURIComponent(videoId)}.json`;
        const data = (await fetchSubtitleAddonJson(url, 2800, this.httpAgents)) as {
          subtitles?: Array<{ id?: string; url?: string; lang?: string; label?: string }>;
        } | null;
        if (!data || !Array.isArray(data.subtitles)) return [];

        const out: SubtitleBatchCandidateInput[] = [];
        for (let i = 0; i < data.subtitles.length; i++) {
          const item = data.subtitles[i];
          if (!item || typeof item.url !== 'string' || !/^https?:\/\//i.test(item.url)) continue;
          const normLang = normalizeSubtitleLanguageCode(item.lang, item.label);
          if (normLang !== prefSpec.code) continue;
          out.push({
            id: typeof item.id === 'string' && item.id ? item.id : `addon:${addon.id}:${i}`,
            url: item.url,
            lang: normLang,
            origin: addon.name,
            label: typeof item.label === 'string' ? item.label : undefined,
          });
        }
        return out;
      }),
    );

    return results.flat();
  }

  async getCueList(request: { subtitleUrl?: string; subtitleText?: string }): Promise<SubtitleCueItem[]> {
    if (typeof request.subtitleUrl === 'string' && /^https?:\/\//i.test(request.subtitleUrl)) {
      const cached = this.cueListCache.get(request.subtitleUrl);
      if (cached && cached.length > 0) return cached;
      const fetched = await fetchAndParseCuesWithFallback(request.subtitleUrl, 1, this.httpAgents);
      if (fetched && fetched.cues.length > 0) {
        this.cacheCueList(request.subtitleUrl, fetched.cues);
        return fetched.cues;
      }
    }
    if (typeof request.subtitleText === 'string' && request.subtitleText.trim().length > 20) {
      return parseSubtitleCues(request.subtitleText);
    }
    const activeExt = this.getActiveMediaSource().externalSubUrl;
    if (activeExt && /^https?:\/\//i.test(activeExt) && activeExt !== request.subtitleUrl) {
      const cached = this.cueListCache.get(activeExt);
      if (cached && cached.length > 0) return cached;
      const fetched = await fetchAndParseCuesWithFallback(activeExt, 1, this.httpAgents);
      if (fetched && fetched.cues.length > 0) {
        this.cacheCueList(activeExt, fetched.cues);
        return fetched.cues;
      }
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

    const mergedCandidates: SubtitleBatchCandidateInput[] = [];
    const seenUrls = new Set<string>();
    const pushCandidate = (c: SubtitleBatchCandidateInput) => {
      if (!c || typeof c.url !== 'string' || !/^https?:\/\//i.test(c.url)) return;
      if (seenUrls.has(c.url)) return;
      seenUrls.add(c.url);
      mergedCandidates.push(c);
    };

    const preferredSpec = getLanguageSpec(request.preferredLang || 'ara');
    for (const c of request.candidates ?? []) {
      const normLang = normalizeSubtitleLanguageCode(c.lang, c.label);
      if (normLang !== preferredSpec.code) continue;
      pushCandidate({ ...c, lang: normLang });
    }

    // If renderer found fewer than 5 preferred external subtitle URLs, supplement directly from installed subtitle addons!
    if (mergedCandidates.length < 5 && request.mediaType && request.videoId) {
      const addonSubs = await this.fetchFallbackAddonSubtitles(
        request.mediaType,
        request.videoId,
        request.preferredLang || 'ara',
      );
      for (const c of addonSubs) {
        pushCandidate(c);
      }
    }

    // Release-rank merged candidates before taking top 12 so fallback addon subtitles with matching
    // BluRay/WEB-DL/group tokens are prioritized over arbitrary addon order.
    const rankedInputs =
      mergedCandidates.length > 1
        ? rankSubtitleTracks(
            mergedCandidates.map((c) => ({
              id: c.id,
              kind: 'external' as const,
              lang: c.lang,
              label: c.label,
              origin: c.origin,
              url: c.url,
            })),
            {
              preferredLang: request.preferredLang || 'ara',
              activeReleaseText: request.activeReleaseText,
            },
          ).map((r) => {
            const orig = mergedCandidates.find((m) => m.id === r.track.id && m.url === r.track.url);
            return {
              id: r.track.id,
              url: r.track.url!,
              lang: r.track.lang,
              origin: orig?.origin ?? r.track.origin,
              label: orig?.label ?? r.track.label,
              releaseTags: orig?.releaseTags && orig.releaseTags.length > 0 ? orig.releaseTags : r.tags.slice(0, 3),
            };
          })
        : mergedCandidates;

    const candidates = rankedInputs.slice(0, 12);
    if (candidates.length === 0) {
      return {
        ok: false,
        method: 'none',
        verified: [],
        duplicatesCollapsed: 0,
        filteredOut: 0,
        totalChecked: 0,
        message: 'No external subtitles were returned by your installed subtitle addons for this title.',
      };
    }

    const current = Number.isFinite(request.currentTimeSec)
      ? Math.max(0, request.currentTimeSec)
      : (source.currentTimeSec ?? 0);
    const durationSec =
      Number.isFinite(request.durationSec) && (request.durationSec ?? 0) > 0
        ? (request.durationSec as number)
        : (source.durationSec ?? 0);

    // Run video reference extraction IN PARALLEL with fetching up to 12 external subtitles!
    const refPromise =
      source.mediaUrl && this.ffmpegPath
        ? this.extractVideoReference(source, current, durationSec, mySeq)
        : Promise.resolve(null);

    interface FetchedCandidate {
      cand: SubtitleBatchCandidateInput;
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
        const parsed = await fetchAndParseCuesWithFallback(cand.url, 20, this.httpAgents);
        if (!parsed) continue;
        // Filter wrong-episode / wrong-cut files when runtime is known (>= 5 min)
        if (durationSec >= 300) {
          const lastEnd = parsed.cues[parsed.cues.length - 1]?.endSec ?? 0;
          if (lastEnd < durationSec * 0.2 || lastEnd > durationSec * 1.45) {
            continue;
          }
        }
        this.cacheCueList(cand.url, parsed.cues);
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

    if (uniqueCandidates.length === 0) {
      return {
        ok: false,
        method: videoRef?.method ?? 'none',
        verified: [],
        duplicatesCollapsed,
        filteredOut,
        totalChecked: candidates.length,
        message: 'All fetched external subtitles were empty, unreadable, or mismatched duration.',
      };
    }

    const preferArabic = /^(?:ar|ara|arb)/i.test(request.preferredLang || '');

    interface ScoredItem {
      item: FetchedCandidate;
      sync: ReturnType<typeof computeMultiWindowSync>;
      rankScore: number;
    }

    const scored: ScoredItem[] = uniqueCandidates.map((item, origIdx) => {
      const sync = videoRef
        ? computeMultiWindowSync(videoRef.windows, item.cues, {
            stepSec: 0.05,
            maxOffsetSec: 60,
          })
        : {
            transform: { mode: 'shifted' as const, offsetSec: 0 },
            syncMode: 'unverified' as const,
            confidence: 0,
            matchedCues: 0,
            offsetSec: 0,
          };

      const modeBonus =
        sync.syncMode === 'in-sync'
          ? 0.09
          : sync.syncMode === 'shifted'
            ? 0.06
            : sync.syncMode === 'fps-fixed'
              ? 0.03
              : 0;
      const originLower = (item.cand.origin ?? '').toLowerCase();
      const originBonus = originLower.includes('subsource')
        ? 0.04
        : originLower.includes('subdl')
          ? 0.03
          : originLower.includes('opensubtitles')
            ? 0.015
            : 0;

      // Preserve release-rank ordering as a gentle tie-breaker when audio timing is unavailable
      const releaseOrderBonus = Math.max(0, (candidates.length - origIdx) * 0.004);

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
          else if (ratio >= 0.75) scriptAdjustment = 0.04;
        }
      }

      const densityBonus = item.cues.length >= 120 ? 0.025 : item.cues.length < 30 ? -0.15 : 0;

      return {
        item,
        sync,
        rankScore:
          sync.confidence + modeBonus + originBonus + releaseOrderBonus + scriptAdjustment + densityBonus,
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
        // Always publish a clean UTF-8 VTT on our local VTT server so libmpv can load any verified
        // Top-5 candidate (including fallback addon tracks not in Stremio's extraSubtitlesTracks)
        // in <2 ms without extra network fetches or encoding issues.
        const vttText = buildRetimedVtt(item.cues, sync.transform);
        const retimedVttUrl = await this.publishRetimedVtt(vttText);
        const preview =
          getPreviewCueAtTime(item.cues, current, sync.transform) ??
          item.cues.find((c) => c.text.trim().length > 2) ??
          null;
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
          previewTimestampSec: preview
            ? 'displayStartSec' in preview
              ? preview.displayStartSec
              : preview.startSec
            : undefined,
          releaseTags: item.cand.releaseTags,
          retimedVttUrl,
          needsRetimedVtt,
          transform: sync.transform,
        });
      }

    return {
      ok: verified.length > 0,
      method: videoRef?.method ?? 'none',
      verified,
      duplicatesCollapsed,
      filteredOut,
      totalChecked: candidates.length,
      message: !videoRef
        ? 'Showing verified previews (audio timing unavailable — use Sync ± for 1-click line sync).'
        : undefined,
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

    const hasSubUrl = typeof request.subtitleUrl === 'string' && /^https?:\/\//i.test(request.subtitleUrl);
    const hasSubText = typeof request.subtitleText === 'string' && request.subtitleText.trim().length > 40;
    const hasFallbackExt = Boolean(source.externalSubUrl && source.externalSubUrl !== request.subtitleUrl);

    if (!hasSubUrl && !hasSubText && !hasFallbackExt) {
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

    // Overlap video speech/embedded reference extraction with fetching the external subtitle (O7)
    const refPromise = this.extractVideoReference(source, current, durationSec, mySeq);

    let targetCues: SubtitleCueItem[] = [];
    let encodingRepaired = false;

    if (hasSubUrl && request.subtitleUrl) {
      const fetched = await fetchAndParseCuesWithFallback(request.subtitleUrl, 5, this.httpAgents);
      if (fetched) {
        targetCues = fetched.cues;
        encodingRepaired = fetched.encodingRepaired;
        this.cacheCueList(request.subtitleUrl, fetched.cues);
      }
    }

    if (targetCues.length < 5 && hasSubText && request.subtitleText) {
      const parsed = parseSubtitleCues(request.subtitleText);
      if (parsed.length > targetCues.length) {
        targetCues = parsed;
      }
    }

    if (targetCues.length < 5 && hasFallbackExt && source.externalSubUrl) {
      const fetched = await fetchAndParseCuesWithFallback(source.externalSubUrl, 5, this.httpAgents);
      if (fetched && fetched.cues.length > targetCues.length) {
        targetCues = fetched.cues;
        encodingRepaired = fetched.encodingRepaired;
        this.cacheCueList(source.externalSubUrl, fetched.cues);
      }
    }

    if (targetCues.length < 5) {
      if (mySeq === this.runSeq) {
        this.runSeq++;
        this.killActiveChild();
      }
      return {
        ok: false,
        offsetSec: 0,
        confidence: 0,
        method: 'none',
        matchedCues: targetCues.length,
        message: 'Active external subtitle has too few cues to auto-sync.',
      };
    }

    const videoRef = await refPromise;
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
        message: 'Could not extract speech reference. Press Shift+S to pick the spoken line in 1 click.',
      };
    }

    const sync = computeMultiWindowSync(videoRef.windows, targetCues, {
      stepSec: 0.05,
      maxOffsetSec: 60,
    });

    if (sync.syncMode === 'unverified' || sync.confidence < 0.3) {
      return {
        ok: false,
        offsetSec: 0,
        confidence: sync.confidence,
        method: 'none',
        matchedCues: 0,
        message: 'Low confidence alignment — subtitle left unchanged. Press Shift+S to click the spoken line.',
      };
    }

    if (
      sync.syncMode !== 'in-sync' &&
      Math.abs(sync.offsetSec) > 8 &&
      sync.confidence < 0.5
    ) {
      return {
        ok: false,
        offsetSec: 0,
        confidence: sync.confidence,
        method: 'none',
        matchedCues: 0,
        message: 'Uncertain large shift rejected to protect sync. Press Shift+S to pick the spoken line.',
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
      videoRef.method === 'embedded-reference'
        ? 'embedded track'
        : `speech VAD (${videoRef.windows.length}w)`;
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
