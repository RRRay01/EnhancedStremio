import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import {
  buildServerFfmpegHookScript,
  isFfmpegCommand,
  patchServerJsInMemory,
  sanitizeFfmpegArgs,
  writeServerFfmpegHook,
} from '../src/main/serverFfmpegHook';
import { computeOptimalServerSettingsPatch } from '../src/main/streamingServerManager';

describe('serverFfmpegHook', () => {
  it('detects ffmpeg executables across platforms and paths', () => {
    expect(isFfmpegCommand('C:\\Users\\Admin\\AppData\\Local\\Programs\\Stremio\\ffmpeg.exe')).toBe(true);
    expect(isFfmpegCommand('/usr/bin/ffmpeg')).toBe(true);
    expect(isFfmpegCommand('FFMPEG.EXE')).toBe(true);
    expect(isFfmpegCommand('ffprobe.exe')).toBe(false);
    expect(isFfmpegCommand('stremio-runtime.exe')).toBe(false);
    expect(isFfmpegCommand('')).toBe(false);
  });

  it('strips -seek2any and upgrades pixelated libx264 ultrafast+zerolatency to veryfast CRF 18', () => {
    const input = [
      '-fflags', '+genpts',
      '-noaccurate_seek',
      '-seek_timestamp', '1',
      '-copyts',
      '-seek2any', '1',
      '-ss', '12',
      '-i', 'http://127.0.0.1:11470/abc/0',
      '-threads', '15',
      '-ss', '12',
      '-output_ts_offset', '12',
      '-c:v', 'libx264',
      '-preset:v', 'ultrafast',
      '-profile:v', 'high',
      '-tune:v', 'zerolatency',
      '-level', '51',
    ];

    expect(sanitizeFfmpegArgs(input)).toEqual([
      '-fflags', '+genpts',
      '-noaccurate_seek',
      '-seek_timestamp', '1',
      '-copyts',
      '-ss', '12',
      '-i', 'http://127.0.0.1:11470/abc/0',
      '-threads', '15',
      '-ss', '12',
      '-output_ts_offset', '12',
      '-c:v', 'libx264',
      '-crf', '18',
      '-bf', '0',
      '-preset:v', 'veryfast',
      '-profile:v', 'high',
      '-level', '51',
    ]);
  });

  it('leaves stream-copy (-c:v copy) arguments untouched besides removing -seek2any', () => {
    const input = ['-copyts', '-seek2any', '1', '-i', 'video.mkv', '-c:v', 'copy', '-f', 'mp4', 'pipe:1'];
    expect(sanitizeFfmpegArgs(input)).toEqual(['-copyts', '-i', 'video.mkv', '-c:v', 'copy', '-f', 'mp4', 'pipe:1']);
  });

  it('patches server.js in memory to allow 30s anime GOPs for lossless remux and wider peerSearch', () => {
    const sample = `
      const maxVideoSegmentDurationTs = 2 * segmentDurationTs;
      const defaults = { peerSearch: { min: 40, max: 150, sources: [] } };
    `;
    const patched = patchServerJsInMemory(sample);
    expect(patched).toContain('maxVideoSegmentDurationTs = 5 * segmentDurationTs');
    expect(patched).toContain('peerSearch: { min: 60, max: 200, sources: [] }');
  });

  it('writes a working preload hook that sanitizes ffmpeg spawns and leaves ffprobe untouched', () => {
    const dir = mkdtempSync(join(tmpdir(), 'se-hook-test-'));
    try {
      const hookPath = writeServerFfmpegHook(dir);
      expect(hookPath).not.toBeNull();
      expect(readFileSync(hookPath!, 'utf8')).toBe(buildServerFfmpegHookScript());

      const probeScript = `
        const cp = require('child_process');
        const calls = [];
        cp.spawn = function mockSpawn(cmd, args, opts) {
          calls.push({ cmd, args, opts });
          return { mock: true };
        };
        require(${JSON.stringify(hookPath!)});
        cp.spawn('C:\\\\Program Files\\\\Stremio\\\\ffmpeg.exe', ['-copyts', '-seek2any', '1', '-ss', '8', '-i', 'http://127.0.0.1/0', '-c:v', 'libx264', '-preset:v', 'ultrafast', '-tune:v', 'zerolatency'], { detached: true });
        cp.spawn('ffprobe.exe', ['-seek2any', '1', '-i', 'http://127.0.0.1/0'], { detached: true });
        console.log(JSON.stringify({ installed: Boolean(cp[Symbol.for('stremioEnhanced.ffmpegHookInstalled')]), calls }));
      `;
      const out = execFileSync(process.execPath, ['-e', probeScript], {
        encoding: 'utf8',
      });
      const parsed = JSON.parse(out.trim()) as {
        installed: boolean;
        calls: Array<{ cmd: string; args: string[]; opts: { detached?: boolean; windowsHide?: boolean } }>;
      };
      expect(parsed.installed).toBe(true);
      expect(parsed.calls).toHaveLength(2);
      expect(parsed.calls[0].args).toEqual([
        '-copyts', '-ss', '8', '-i', 'http://127.0.0.1/0',
        '-c:v', 'libx264', '-crf', '18', '-bf', '0', '-preset:v', 'veryfast',
      ]);
      expect(parsed.calls[0].opts.windowsHide).toBe(true);
      expect(parsed.calls[1].args).toEqual(['-seek2any', '1', '-i', 'http://127.0.0.1/0']);
      expect(parsed.calls[1].opts.windowsHide).toBeUndefined();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('computeOptimalServerSettingsPatch', () => {
  it('fixes broken cacheSize: null, raises torrent speed & 4K width, and resets nvenc-win', () => {
    const patch = computeOptimalServerSettingsPatch({
      cacheSize: null,
      btMaxConnections: 400,
      btHandshakeTimeout: 25000,
      btRequestTimeout: 6000,
      btDownloadSpeedSoftLimit: 8388608,
      btDownloadSpeedHardLimit: 78643200,
      btMinPeersForStable: 10,
      transcodeHorsepower: 0.75,
      transcodeMaxWidth: 1920,
      transcodeProfile: 'nvenc-win',
    });

    expect(patch).toEqual({
      transcodeProfile: null,
      cacheSize: 5 * 1024 * 1024 * 1024,
      btDownloadSpeedSoftLimit: 32 * 1024 * 1024,
      btRequestTimeout: 3000,
      btHandshakeTimeout: 12000,
      btMinPeersForStable: 15,
      transcodeHorsepower: 1,
      transcodeMaxWidth: 3840,
    });
  });

  it('returns an empty patch when settings are already optimal and respects explicit cacheSize: 0', () => {
    const patch = computeOptimalServerSettingsPatch({
      cacheSize: 0,
      btMaxConnections: 500,
      btHandshakeTimeout: 10000,
      btRequestTimeout: 2500,
      btDownloadSpeedSoftLimit: 50 * 1024 * 1024,
      btDownloadSpeedHardLimit: 100 * 1024 * 1024,
      btMinPeersForStable: 20,
      transcodeHorsepower: 1,
      transcodeMaxWidth: 3840,
      transcodeProfile: null,
    });

    expect(patch).toEqual({});
  });
});
