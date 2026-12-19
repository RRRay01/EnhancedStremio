import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import type { StreamingServerStatus } from '../shared/types';
import { writeServerFfmpegHook } from './serverFfmpegHook';
import { probeStreamingServer } from './streamingServerProbe';

export interface ServerInstallPaths {
  installDir: string;
  runtimePath: string;
  serverJsPath: string;
  useElectronAsNode?: boolean;
  ffmpegPath?: string;
  ffprobePath?: string;
}

export function findLocalStremioServerInstall(): ServerInstallPaths | null {
  const localAppData = process.env.LOCALAPPDATA ?? '';
  const programFiles = process.env.ProgramFiles ?? 'C:\\Program Files';
  const programFilesX86 = process.env['ProgramFiles(x86)'] ?? 'C:\\Program Files (x86)';

  const candidateDirs = [
    localAppData ? join(localAppData, 'Programs', 'Stremio') : '',
    localAppData ? join(localAppData, 'Programs', 'LNV', 'Stremio-5') : '',
    localAppData ? join(localAppData, 'Programs', 'LNV', 'Stremio-4') : '',
    localAppData ? join(localAppData, 'Programs', 'StremioService') : '',
    localAppData ? join(localAppData, 'Programs', 'Stremio Service') : '',
    localAppData ? join(localAppData, 'StremioService') : '',
    localAppData ? join(localAppData, 'Stremio') : '',
    join(programFiles, 'Stremio'),
    join(programFilesX86, 'Stremio'),
    join(programFiles, 'LNV', 'Stremio-5'),
    join(programFiles, 'LNV', 'Stremio-4'),
    join(programFilesX86, 'LNV', 'Stremio-4'),
    join(programFiles, 'StremioService'),
    join(programFilesX86, 'StremioService'),
    join(programFiles, 'Stremio Service'),
    join(programFilesX86, 'Stremio Service'),
  ].filter(Boolean);

  for (const dir of Array.from(new Set(candidateDirs))) {
    const serverJsCandidates = [join(dir, 'server.js'), join(dir, 'resources', 'server.js')];
    const serverJsPath = serverJsCandidates.find((p) => existsSync(p));
    if (!serverJsPath) continue;

    const runtimeCandidates = [
      join(dir, 'stremio-runtime.exe'),
      join(dir, 'node.exe'),
      join(dir, 'resources', 'stremio-runtime.exe'),
      join(dir, 'resources', 'node.exe'),
    ];
    const foundRuntime = runtimeCandidates.find((p) => existsSync(p));
    const runtimePath = foundRuntime ?? process.execPath;
    const useElectronAsNode = !foundRuntime;

    const ffmpegPath = [join(dir, 'ffmpeg.exe'), join(dir, 'resources', 'ffmpeg.exe')].find((p) =>
      existsSync(p),
    );
    const ffprobePath = [join(dir, 'ffprobe.exe'), join(dir, 'resources', 'ffprobe.exe')].find(
      (p) => existsSync(p),
    );

    return {
      installDir: dir,
      runtimePath,
      serverJsPath,
      useElectronAsNode,
      ffmpegPath,
      ffprobePath,
    };
  }

  return null;
}

export interface StremioServerSettingsValues {
  cacheSize?: number | null;
  btMaxConnections?: number;
  btHandshakeTimeout?: number;
  btRequestTimeout?: number;
  btDownloadSpeedSoftLimit?: number;
  btDownloadSpeedHardLimit?: number;
  btMinPeersForStable?: number;
  transcodeHorsepower?: number;
  transcodeMaxWidth?: number;
  transcodeProfile?: string | null;
}

const TARGET_CACHE_SIZE_BYTES = 5 * 1024 * 1024 * 1024; // 5 GB
const MIN_CACHE_SIZE_BYTES = 2 * 1024 * 1024 * 1024; // 2 GB
const TARGET_BT_SOFT_LIMIT_BPS = 32 * 1024 * 1024; // 32 MB/s
const TARGET_BT_HARD_LIMIT_BPS = 75 * 1024 * 1024; // 75 MB/s
const TARGET_BT_REQUEST_TIMEOUT_MS = 3000;
const TARGET_BT_HANDSHAKE_TIMEOUT_MS = 12000;
const TARGET_BT_MIN_PEERS = 15;
const TARGET_BT_MAX_CONNECTIONS = 400;
const TARGET_TRANSCODE_MAX_WIDTH = 3840; // 4K
const TARGET_TRANSCODE_HORSEPOWER = 1;

/**
 * Computes minimal high-speed / best-quality settings updates for Stremio's local server:
 * - Resets unstable `nvenc-win` (-tune ull) to `null`
 * - Fixes Stremio's `cacheSize: null` JSON-Infinity bug (which wipes the disk cache to 0 bytes!)
 *   by setting a real 5 GB cache
 * - Raises BitTorrent soft speed limit (8 MB/s -> 32 MB/s), peers, and tightens dead-peer timeouts
 * - Unlocks 100% CPU threads (`transcodeHorsepower: 1`) and 4K max width (`3840`)
 */
export function computeOptimalServerSettingsPatch(
  current: StremioServerSettingsValues | undefined,
): Partial<StremioServerSettingsValues> {
  if (!current) return {};
  const patch: Partial<StremioServerSettingsValues> = {};

  if (current.transcodeProfile === 'nvenc-win') {
    patch.transcodeProfile = null;
  }

  // `cacheSize: null` comes from Stremio serializing Infinity to JSON null; in server.js,
  // `Math.min(null, ...)` evaluates to 0 and immediately deletes every cached torrent file!
  if (
    current.cacheSize === null ||
    (typeof current.cacheSize === 'number' &&
      current.cacheSize > 0 &&
      current.cacheSize < MIN_CACHE_SIZE_BYTES)
  ) {
    patch.cacheSize = TARGET_CACHE_SIZE_BYTES;
  }

  if (typeof current.btDownloadSpeedSoftLimit !== 'number' || current.btDownloadSpeedSoftLimit < TARGET_BT_SOFT_LIMIT_BPS) {
    patch.btDownloadSpeedSoftLimit = TARGET_BT_SOFT_LIMIT_BPS;
  }

  if (typeof current.btDownloadSpeedHardLimit !== 'number' || current.btDownloadSpeedHardLimit < TARGET_BT_HARD_LIMIT_BPS) {
    patch.btDownloadSpeedHardLimit = TARGET_BT_HARD_LIMIT_BPS;
  }

  if (typeof current.btRequestTimeout !== 'number' || current.btRequestTimeout > TARGET_BT_REQUEST_TIMEOUT_MS) {
    patch.btRequestTimeout = TARGET_BT_REQUEST_TIMEOUT_MS;
  }

  if (typeof current.btHandshakeTimeout !== 'number' || current.btHandshakeTimeout > TARGET_BT_HANDSHAKE_TIMEOUT_MS) {
    patch.btHandshakeTimeout = TARGET_BT_HANDSHAKE_TIMEOUT_MS;
  }

  if (typeof current.btMinPeersForStable !== 'number' || current.btMinPeersForStable < TARGET_BT_MIN_PEERS) {
    patch.btMinPeersForStable = TARGET_BT_MIN_PEERS;
  }

  if (typeof current.btMaxConnections !== 'number' || current.btMaxConnections < TARGET_BT_MAX_CONNECTIONS) {
    patch.btMaxConnections = TARGET_BT_MAX_CONNECTIONS;
  }

  if (typeof current.transcodeHorsepower !== 'number' || current.transcodeHorsepower < TARGET_TRANSCODE_HORSEPOWER) {
    patch.transcodeHorsepower = TARGET_TRANSCODE_HORSEPOWER;
  }

  if (typeof current.transcodeMaxWidth !== 'number' || current.transcodeMaxWidth < TARGET_TRANSCODE_MAX_WIDTH) {
    patch.transcodeMaxWidth = TARGET_TRANSCODE_MAX_WIDTH;
  }

  return patch;
}

export class StreamingServerManager {
  private child: ChildProcess | null = null;
  private startPromise: Promise<StreamingServerStatus> | null = null;
  private defaultsSyncedTag: number | 'external' | null = null;
  private installPaths: ServerInstallPaths | null = null;
  private activeTranscodeProfile: string | null = null;
  private keyframeSeekFixActive = false;
  private stopped = false;
  private lastError: string | undefined;

  constructor(
    private readonly userDataDir?: string,
    private readonly onDiagnosticLog?: (
      level: 'error' | 'warn' | 'info' | 'debug',
      message: string,
      details?: string,
    ) => void,
  ) {}

  private diag(level: 'error' | 'warn' | 'info' | 'debug', message: string, details?: string): void {
    this.onDiagnosticLog?.(level, message, details);
  }

  /**
   * Reads Stremio Server settings and applies safe high-quality & high-speed defaults
   * (resets unstable `nvenc-win`, fixes broken `cacheSize: null` disk caching, raises
   * BitTorrent speed limits / tightens peer timeouts, and enables 4K max width).
   */
  private async syncSafeTranscodeProfile(baseUrl = 'http://127.0.0.1:11470'): Promise<string | null> {
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 2000);
      let values: StremioServerSettingsValues | undefined;
      try {
        const res = await fetch(`${baseUrl}/settings`, { signal: controller.signal });
        if (!res.ok) {
          await res.body?.cancel().catch(() => {});
          return this.activeTranscodeProfile;
        }
        const data = (await res.json()) as {
          values?: StremioServerSettingsValues;
        };
        values = data?.values;
      } finally {
        clearTimeout(timer);
      }

      const currentProfile = values?.transcodeProfile ?? null;
      const patch = computeOptimalServerSettingsPatch(values);

      if (Object.keys(patch).length > 0) {
        const postController = new AbortController();
        const postTimer = setTimeout(() => postController.abort(), 2500);
        try {
          const postRes = await fetch(`${baseUrl}/settings`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(patch),
            signal: postController.signal,
          });
          await postRes.body?.cancel().catch(() => {});
          if (postRes.ok) {
            this.activeTranscodeProfile =
              'transcodeProfile' in patch ? (patch.transcodeProfile ?? null) : currentProfile;
            return this.activeTranscodeProfile;
          }
        } finally {
          clearTimeout(postTimer);
        }
      }

      this.activeTranscodeProfile = currentProfile;
      return this.activeTranscodeProfile;
    } catch {
      return this.activeTranscodeProfile;
    }
  }

  async ensureRunning(maxWaitMs = 7000): Promise<StreamingServerStatus> {
    if (this.startPromise) {
      return this.startPromise;
    }
    const run = this.ensureRunningInternal(maxWaitMs).finally(() => {
      if (this.startPromise === run) {
        this.startPromise = null;
      }
    });
    this.startPromise = run;
    return run;
  }

  private async ensureRunningInternal(maxWaitMs: number): Promise<StreamingServerStatus> {
    // 1. If a streaming server is already running (e.g. external Stremio Service), reuse it
    const initial = await probeStreamingServer();
    if (initial.online) {
      const managed = this.child !== null && !this.child.killed && this.child.exitCode === null;
      const syncTag: number | 'external' = managed && this.child?.pid ? this.child.pid : 'external';
      const profile =
        this.defaultsSyncedTag === syncTag
          ? this.activeTranscodeProfile
          : await this.syncSafeTranscodeProfile();
      this.defaultsSyncedTag = syncTag;
      this.diag(
        'info',
        `Streaming server online (${managed ? 'managed' : 'reused external'})`,
        `profile=${profile ?? 'default'} seekFix=${managed && this.keyframeSeekFixActive}`,
      );
      return {
        ...initial,
        managedByApp: managed,
        serverDir: this.installPaths?.installDir,
        transcodeProfile: profile,
        keyframeSeekFixActive: managed && this.keyframeSeekFixActive,
      };
    }

    // 2. Find local Stremio runtime + server.js
    const install = findLocalStremioServerInstall();
    this.installPaths = install;
    if (!install) {
      this.lastError = 'Local Stremio server.js / stremio-runtime.exe not found.';
      this.diag('warn', this.lastError);
      return {
        ...initial,
        managedByApp: false,
        keyframeSeekFixActive: false,
        error: this.lastError,
      };
    }

    // 3. Spawn background process hidden with stdout ignored (prevents OS pipe buffer blocking!)
    //    Preload our keyframe-safe FFmpeg hook (-r) to strip `-seek2any 1` on MKV seeks without
    //    modifying Stremio's installed server.js. If the hooked spawn exits early (e.g. antivirus
    //    blocking a script in %TEMP% or runtime incompatibility), automatically retry cleanly.
    const spawnServer = (useHook: boolean): boolean => {
      this.lastError = undefined;
      const env: NodeJS.ProcessEnv = {
        ...process.env,
        ...(install.useElectronAsNode ? { ELECTRON_RUN_AS_NODE: '1' } : {}),
        ...(install.ffmpegPath ? { FFMPEG_BIN: install.ffmpegPath } : {}),
        ...(install.ffprobePath ? { FFPROBE_BIN: install.ffprobePath } : {}),
      };

      const hookPath = useHook && this.userDataDir ? writeServerFfmpegHook(this.userDataDir) : null;
      const runtimeArgs = hookPath ? ['-r', hookPath, install.serverJsPath] : [install.serverJsPath];

      try {
        const proc = spawn(install.runtimePath, runtimeArgs, {
          cwd: install.installDir,
          env,
          windowsHide: true,
          stdio: ['ignore', 'ignore', 'pipe'],
        });

        this.keyframeSeekFixActive = Boolean(hookPath);
        this.diag(
          'info',
          `Spawned streaming server (hook=${Boolean(hookPath)})`,
          `dir=${install.installDir} runtime=${install.runtimePath}`,
        );

        proc.stderr?.on('data', (chunk: Buffer) => {
          const text = chunk.toString('utf8').trim();
          if (text) {
            this.lastError = text.slice(0, 240);
            this.diag('warn', `Server stderr: ${this.lastError}`);
          }
        });

        proc.on('exit', (code, signal) => {
          this.diag('warn', `Streaming server exited (code=${code ?? 'null'}, signal=${signal ?? 'null'})`);
          if (this.child === proc) {
            this.child = null;
            this.keyframeSeekFixActive = false;
          }
        });

        proc.on('error', (err) => {
          this.lastError = err.message;
          this.diag('error', `Streaming server process error: ${err.message}`);
          if (this.child === proc) {
            this.child = null;
            this.keyframeSeekFixActive = false;
          }
        });

        this.child = proc;
        return true;
      } catch (err) {
        this.keyframeSeekFixActive = false;
        this.lastError = err instanceof Error ? err.message : String(err);
        this.diag('error', `Failed to spawn streaming server: ${this.lastError}`);
        return false;
      }
    };

    let retriedWithoutHook = false;
    if (!this.child || this.child.killed || this.child.exitCode !== null) {
      if (!spawnServer(true)) {
        retriedWithoutHook = true;
        if (!spawnServer(false)) {
          return {
            online: false,
            url: 'http://127.0.0.1:11470',
            checkedAt: Date.now(),
            managedByApp: false,
            serverDir: install.installDir,
            keyframeSeekFixActive: false,
            error: this.lastError,
          };
        }
      }
    }

    // 4. Wait until 127.0.0.1:11470 responds so Stremio Web connects immediately on load
    const deadline = Date.now() + maxWaitMs;
    while (Date.now() < deadline && !this.stopped) {
      if (!this.child) {
        if (!retriedWithoutHook && !this.stopped) {
          retriedWithoutHook = true;
          if (!spawnServer(false)) break;
        } else {
          break;
        }
      }
      const status = await probeStreamingServer('http://127.0.0.1:11470', 600);
      if (this.stopped) break;
      if (status.online) {
        const managed = this.child !== null && !this.child.killed && this.child.exitCode === null;
        const syncTag: number | 'external' = managed && this.child?.pid ? this.child.pid : 'external';
        const profile = await this.syncSafeTranscodeProfile();
        this.defaultsSyncedTag = syncTag;
        this.diag(
          'info',
          `Streaming server ready on 127.0.0.1:11470`,
          `managed=${managed} profile=${profile ?? 'default'} seekFix=${managed && this.keyframeSeekFixActive}`,
        );
        return {
          ...status,
          managedByApp: managed,
          serverDir: install.installDir,
          transcodeProfile: profile,
          keyframeSeekFixActive: managed && this.keyframeSeekFixActive,
        };
      }
      await new Promise((r) => setTimeout(r, 250));
    }

    this.diag('error', this.lastError ?? 'Timed out waiting for local streaming server to start.');
    return {
      online: false,
      url: 'http://127.0.0.1:11470',
      checkedAt: Date.now(),
      managedByApp: this.child !== null,
      serverDir: install.installDir,
      keyframeSeekFixActive: this.keyframeSeekFixActive,
      error: this.lastError ?? 'Timed out waiting for local streaming server to start.',
    };
  }

  async getStatus(): Promise<StreamingServerStatus> {
    const status = await probeStreamingServer();
    const managed = this.child !== null && !this.child.killed && this.child.exitCode === null;
    if (status.online) {
      const syncTag: number | 'external' = managed && this.child?.pid ? this.child.pid : 'external';
      if (this.defaultsSyncedTag !== syncTag) {
        await this.syncSafeTranscodeProfile();
        this.defaultsSyncedTag = syncTag;
      }
    } else {
      this.defaultsSyncedTag = null;
    }
    return {
      ...status,
      managedByApp: managed,
      serverDir: this.installPaths?.installDir,
      transcodeProfile: this.activeTranscodeProfile,
      keyframeSeekFixActive: managed && this.keyframeSeekFixActive,
      error: status.online ? undefined : status.error ?? this.lastError,
    };
  }

  stop(): void {
    this.stopped = true;
    const proc = this.child;
    this.child = null;
    this.keyframeSeekFixActive = false;
    this.defaultsSyncedTag = null;
    if (!proc || proc.killed || proc.exitCode !== null) return;
    if (process.platform === 'win32' && typeof proc.pid === 'number' && proc.pid > 0) {
      try {
        const killer = spawn('taskkill', ['/pid', String(proc.pid), '/T', '/F'], {
          windowsHide: true,
          stdio: 'ignore',
        });
        killer.on('error', () => {
          try {
            proc.kill();
          } catch {
            // Ignore
          }
        });
        return;
      } catch {
        // Fall through to proc.kill()
      }
    }
    try {
      proc.kill();
    } catch {
      // Ignore shutdown errors
    }
  }
}
