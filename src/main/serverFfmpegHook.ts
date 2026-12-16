import { mkdirSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';

export function isFfmpegCommand(command: string): boolean {
  if (!command) return false;
  const normalized = command.replace(/\\/g, '/');
  const base = basename(normalized).toLowerCase();
  return base === 'ffmpeg' || base === 'ffmpeg.exe';
}

/**
 * Optimizes FFmpeg arguments launched by Stremio's server.js:
 *
 * 1. Strips `-seek2any <value>` so Matroska (.mkv) seeks always land on an IDR keyframe
 *    instead of mid-GOP P/B-frames (prevents grey silhouette frames and macroblock corruption).
 * 2. When software H.264 transcoding (`libx264`) is required, upgrades Stremio's pixelated
 *    `-preset:v ultrafast` + `-tune:v zerolatency` (which disables in-loop deblocking,
 *    CABAC, Adaptive Quantization, and 8x8 DCT) to `-preset:v veryfast -crf 18 -bf 0`
 *    (High profile, deblocking + AQ + CABAC enabled, visually lossless, zero B-frame reorder
 *    latency, ~10x realtime speed).
 */
export function sanitizeFfmpegArgs(args: readonly string[]): string[] {
  const isLibx264 = args.includes('libx264');
  const hasCrf = args.includes('-crf');
  const hasBf = args.includes('-bf');

  const sanitized: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];

    // 1. Strip -seek2any <val>
    if (arg === '-seek2any') {
      if (i + 1 < args.length && !args[i + 1].startsWith('-')) {
        i++;
      }
      continue;
    }

    // 2. Upgrade libx264 quality: ultrafast -> veryfast, strip zerolatency
    if (
      isLibx264 &&
      (arg === '-preset:v' || arg === '-preset') &&
      i + 1 < args.length &&
      args[i + 1] === 'ultrafast'
    ) {
      sanitized.push(arg, 'veryfast');
      i++;
      continue;
    }

    if (
      isLibx264 &&
      (arg === '-tune:v' || arg === '-tune') &&
      i + 1 < args.length &&
      args[i + 1] === 'zerolatency'
    ) {
      i++;
      continue;
    }

    sanitized.push(arg);

    // 3. Inject visually-lossless CRF 18 + zero B-frame reorder delay right after libx264
    if (arg === 'libx264') {
      if (!hasCrf) sanitized.push('-crf', '18');
      if (!hasBf) sanitized.push('-bf', '0');
    }
  }
  return sanitized;
}

/**
 * Applies targeted, in-memory optimizations when Stremio's `server.js` is compiled by
 * `stremio-runtime.exe` (without modifying Stremio's installed files on disk):
 *
 * 1. Relaxes HLSV2 `maxVideoSegmentDurationTs` from 2x (12s) to 5x (30s) so anime MKVs
 *    with 12-30s static-scene keyframe intervals stay on 100% lossless `-c:v copy` remuxing
 *    instead of falling back to slow, lossy full-episode transcoding.
 * 2. Increases EngineFS `peerSearch` pool (`min: 40, max: 150` -> `min: 60, max: 200`)
 *    for faster initial peer discovery.
 */
export function patchServerJsInMemory(content: string): string {
  let patched = content;

  const gopBoundTarget = 'maxVideoSegmentDurationTs = 2 * segmentDurationTs';
  if (patched.includes(gopBoundTarget)) {
    patched = patched.replace(gopBoundTarget, 'maxVideoSegmentDurationTs = 5 * segmentDurationTs');
  }

  const peerSearchRegex = /(peerSearch:\s*\{\s*min:\s*)40(,\s*max:\s*)150(\s*,)/;
  if (peerSearchRegex.test(patched)) {
    patched = patched.replace(peerSearchRegex, '$160$2200$3');
  }

  return patched;
}

export function buildServerFfmpegHookScript(): string {
  return `'use strict';
const cp = require('child_process');
const path = require('path');
const Module = require('module');

const HOOK_KEY = Symbol.for('stremioEnhanced.ffmpegHookInstalled');
if (cp[HOOK_KEY]) {
  return;
}
cp[HOOK_KEY] = true;

// 1. In-memory server.js optimizations (zero modifications to installed Stremio files)
const origCompile = Module.prototype._compile;
Module.prototype._compile = function patchedCompile(content, filename) {
  if (typeof filename === 'string' && path.basename(filename).toLowerCase() === 'server.js') {
    const gopBoundTarget = 'maxVideoSegmentDurationTs = 2 * segmentDurationTs';
    if (content.includes(gopBoundTarget)) {
      content = content.replace(gopBoundTarget, 'maxVideoSegmentDurationTs = 5 * segmentDurationTs');
    }
    const peerSearchRegex = /(peerSearch:\\s*\\{\\s*min:\\s*)40(,\\s*max:\\s*)150(\\s*,)/;
    if (peerSearchRegex.test(content)) {
      content = content.replace(peerSearchRegex, '$160$2200$3');
    }
  }
  return origCompile.call(this, content, filename);
};

// 2. FFmpeg spawn argument optimizer (keyframe-safe seeks + High-profile CRF 18 transcode)
function isFfmpegCommand(cmd) {
  if (typeof cmd !== 'string' || !cmd) return false;
  const base = path.basename(cmd.replace(/\\\\/g, '/')).toLowerCase();
  return base === 'ffmpeg' || base === 'ffmpeg.exe';
}

function sanitizeFfmpegArgs(args) {
  const isLibx264 = args.includes('libx264');
  const hasCrf = args.includes('-crf');
  const hasBf = args.includes('-bf');
  const out = [];

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '-seek2any') {
      if (i + 1 < args.length && typeof args[i + 1] === 'string' && !args[i + 1].startsWith('-')) {
        i++;
      }
      continue;
    }
    if (
      isLibx264 &&
      (arg === '-preset:v' || arg === '-preset') &&
      i + 1 < args.length &&
      args[i + 1] === 'ultrafast'
    ) {
      out.push(arg, 'veryfast');
      i++;
      continue;
    }
    if (
      isLibx264 &&
      (arg === '-tune:v' || arg === '-tune') &&
      i + 1 < args.length &&
      args[i + 1] === 'zerolatency'
    ) {
      i++;
      continue;
    }
    out.push(arg);
    if (arg === 'libx264') {
      if (!hasCrf) out.push('-crf', '18');
      if (!hasBf) out.push('-bf', '0');
    }
  }
  return out;
}

const origSpawn = cp.spawn;
cp.spawn = function patchedSpawn(command, args, options) {
  if (isFfmpegCommand(command) && Array.isArray(args)) {
    const cleanedArgs = sanitizeFfmpegArgs(args);
    const nextOptions =
      options && typeof options === 'object'
        ? (options.windowsHide === undefined ? { ...options, windowsHide: true } : options)
        : { windowsHide: true };
    return origSpawn.call(this, command, cleanedArgs, nextOptions);
  }
  return origSpawn.call(this, command, args, options);
};
`;
}

export function writeServerFfmpegHook(userDataDir: string): string | null {
  try {
    mkdirSync(userDataDir, { recursive: true });
    const hookPath = join(userDataDir, 'server-ffmpeg-hook.cjs');
    writeFileSync(hookPath, buildServerFfmpegHookScript(), 'utf8');
    return hookPath;
  } catch {
    return null;
  }
}
