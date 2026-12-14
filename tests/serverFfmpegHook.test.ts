import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import {
  buildServerFfmpegHookScript,
  isFfmpegCommand,
  sanitizeFfmpegArgs,
  writeServerFfmpegHook,
} from '../src/main/serverFfmpegHook';

describe('serverFfmpegHook', () => {
  it('detects ffmpeg executables across platforms and paths', () => {
    expect(isFfmpegCommand('C:\\Users\\Admin\\AppData\\Local\\Programs\\Stremio\\ffmpeg.exe')).toBe(true);
    expect(isFfmpegCommand('/usr/bin/ffmpeg')).toBe(true);
    expect(isFfmpegCommand('FFMPEG.EXE')).toBe(true);
    expect(isFfmpegCommand('ffprobe.exe')).toBe(false);
    expect(isFfmpegCommand('stremio-runtime.exe')).toBe(false);
    expect(isFfmpegCommand('')).toBe(false);
  });

  it('strips -seek2any and its value while preserving all other HLSV2 arguments', () => {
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
    ]);
  });

  it('leaves argument lists without -seek2any untouched', () => {
    const input = ['-i', 'video.mp4', '-c:v', 'copy', '-f', 'mp4', 'pipe:1'];
    expect(sanitizeFfmpegArgs(input)).toEqual(input);
  });

  it('writes a working Node -r preload hook that patches child_process.spawn for ffmpeg only', () => {
    const dir = mkdtempSync(join(tmpdir(), 'se-hook-test-'));
    try {
      const hookPath = writeServerFfmpegHook(dir);
      expect(hookPath).not.toBeNull();
      expect(readFileSync(hookPath!, 'utf8')).toBe(buildServerFfmpegHookScript());

      // Pre-mock child_process.spawn inside a fresh Node process, then load hookPath and verify interception
      const probeScript = `
        const cp = require('child_process');
        const calls = [];
        cp.spawn = function mockSpawn(cmd, args, opts) {
          calls.push({ cmd, args, opts });
          return { mock: true };
        };
        require(${JSON.stringify(hookPath!)});
        cp.spawn('C:\\\\Program Files\\\\Stremio\\\\ffmpeg.exe', ['-copyts', '-seek2any', '1', '-ss', '8', '-i', 'http://127.0.0.1/0'], { detached: true });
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
      expect(parsed.calls[0].args).toEqual(['-copyts', '-ss', '8', '-i', 'http://127.0.0.1/0']);
      expect(parsed.calls[0].opts.windowsHide).toBe(true);
      // Non-ffmpeg commands are untouched
      expect(parsed.calls[1].args).toEqual(['-seek2any', '1', '-i', 'http://127.0.0.1/0']);
      expect(parsed.calls[1].opts.windowsHide).toBeUndefined();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
