import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import type { StreamingServerStatus } from '../shared/types';
import { probeStreamingServer } from './streamingServerProbe';

export interface ServerInstallPaths {
  installDir: string;
  runtimePath: string;
  serverJsPath: string;
  ffmpegPath?: string;
  ffprobePath?: string;
}

export function findLocalStremioServerInstall(): ServerInstallPaths | null {
  const localAppData = process.env.LOCALAPPDATA ?? '';
  const programFiles = process.env.ProgramFiles ?? 'C:\\Program Files';

  const candidateDirs = [
    localAppData ? join(localAppData, 'Programs', 'Stremio') : '',
    join(programFiles, 'Stremio'),
    localAppData ? join(localAppData, 'Programs', 'LNV', 'Stremio-4') : '',
    localAppData ? join(localAppData, 'Programs', 'StremioService') : '',
  ].filter(Boolean);

  for (const dir of candidateDirs) {
    const serverJsPath = join(dir, 'server.js');
    if (!existsSync(serverJsPath)) continue;

    const runtimeCandidates = [
      join(dir, 'stremio-runtime.exe'),
      join(dir, 'node.exe'),
    ];
    const runtimePath = runtimeCandidates.find((p) => existsSync(p));
    if (!runtimePath) continue;

    const ffmpegPath = join(dir, 'ffmpeg.exe');
    const ffprobePath = join(dir, 'ffprobe.exe');

    return {
      installDir: dir,
      runtimePath,
      serverJsPath,
      ffmpegPath: existsSync(ffmpegPath) ? ffmpegPath : undefined,
      ffprobePath: existsSync(ffprobePath) ? ffprobePath : undefined,
    };
  }

  return null;
}

export class StreamingServerManager {
  private child: ChildProcess | null = null;
  private installPaths: ServerInstallPaths | null = null;
  private activeTranscodeProfile: string | null = null;
  private lastError: string | undefined;

  /**
   * Reads Stremio Server's transcode profile and ensures unstable `nvenc-win` (-tune ull)
   * is reset back to `null` (clean remux / artifact-free transcode) so 10-bit anime HLS
   * segments never produce green-frame corruption.
   */
  private async syncSafeTranscodeProfile(baseUrl = 'http://127.0.0.1:11470'): Promise<string | null> {
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 2000);
      const res = await fetch(`${baseUrl}/settings`, { signal: controller.signal });
      clearTimeout(timer);
      if (!res.ok) return this.activeTranscodeProfile;

      const data = (await res.json()) as {
        values?: {
          transcodeProfile?: string | null;
        };
      };
      const currentProfile = data?.values?.transcodeProfile ?? null;

      if (currentProfile === 'nvenc-win') {
        const postController = new AbortController();
        const postTimer = setTimeout(() => postController.abort(), 2000);
        const postRes = await fetch(`${baseUrl}/settings`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ transcodeProfile: null }),
          signal: postController.signal,
        });
        clearTimeout(postTimer);
        if (postRes.ok) {
          this.activeTranscodeProfile = null;
          return null;
        }
      }

      this.activeTranscodeProfile = currentProfile;
      return this.activeTranscodeProfile;
    } catch {
      return this.activeTranscodeProfile;
    }
  }

  async ensureRunning(maxWaitMs = 7000): Promise<StreamingServerStatus> {
    // 1. If a streaming server is already running (e.g. external Stremio Service), reuse it
    const initial = await probeStreamingServer();
    if (initial.online) {
      const profile = await this.syncSafeTranscodeProfile();
      return {
        ...initial,
        managedByApp: this.child !== null && !this.child.killed,
        serverDir: this.installPaths?.installDir,
        transcodeProfile: profile,
      };
    }

    // 2. Find local Stremio runtime + server.js
    const install = findLocalStremioServerInstall();
    this.installPaths = install;
    if (!install) {
      this.lastError = 'Local Stremio server.js / stremio-runtime.exe not found.';
      return {
        ...initial,
        managedByApp: false,
        error: this.lastError,
      };
    }

    // 3. Spawn background process hidden with stdout ignored (prevents OS pipe buffer blocking!)
    if (!this.child || this.child.killed || this.child.exitCode !== null) {
      this.lastError = undefined;
      const env: NodeJS.ProcessEnv = {
        ...process.env,
        ...(install.ffmpegPath ? { FFMPEG_BIN: install.ffmpegPath } : {}),
        ...(install.ffprobePath ? { FFPROBE_BIN: install.ffprobePath } : {}),
      };

      try {
        const proc = spawn(install.runtimePath, [install.serverJsPath], {
          cwd: install.installDir,
          env,
          windowsHide: true,
          stdio: ['ignore', 'ignore', 'pipe'],
        });

        proc.stderr?.on('data', (chunk: Buffer) => {
          const text = chunk.toString('utf8').trim();
          if (text) this.lastError = text.slice(0, 240);
        });

        proc.on('exit', () => {
          if (this.child === proc) {
            this.child = null;
          }
        });

        proc.on('error', (err) => {
          this.lastError = err.message;
          if (this.child === proc) {
            this.child = null;
          }
        });

        this.child = proc;
      } catch (err) {
        this.lastError = err instanceof Error ? err.message : String(err);
        return {
          online: false,
          url: 'http://127.0.0.1:11470',
          checkedAt: Date.now(),
          managedByApp: false,
          serverDir: install.installDir,
          error: this.lastError,
        };
      }
    }

    // 4. Wait until 127.0.0.1:11470 responds so Stremio Web connects immediately on load
    const deadline = Date.now() + maxWaitMs;
    while (Date.now() < deadline) {
      const status = await probeStreamingServer('http://127.0.0.1:11470', 600);
      if (status.online) {
        const profile = await this.syncSafeTranscodeProfile();
        return {
          ...status,
          managedByApp: true,
          serverDir: install.installDir,
          transcodeProfile: profile,
        };
      }
      await new Promise((r) => setTimeout(r, 250));
    }

    return {
      online: false,
      url: 'http://127.0.0.1:11470',
      checkedAt: Date.now(),
      managedByApp: this.child !== null,
      serverDir: install.installDir,
      error: this.lastError ?? 'Timed out waiting for local streaming server to start.',
    };
  }

  async getStatus(): Promise<StreamingServerStatus> {
    const status = await probeStreamingServer();
    if (status.online) {
      await this.syncSafeTranscodeProfile();
    }
    return {
      ...status,
      managedByApp: this.child !== null && !this.child.killed && this.child.exitCode === null,
      serverDir: this.installPaths?.installDir,
      transcodeProfile: this.activeTranscodeProfile,
      error: status.online ? undefined : status.error ?? this.lastError,
    };
  }

  stop(): void {
    const proc = this.child;
    this.child = null;
    if (!proc || proc.killed || proc.exitCode !== null) return;
    try {
      proc.kill();
    } catch {
      // Ignore shutdown errors
    }
  }
}
