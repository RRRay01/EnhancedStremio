import { mkdirSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';

export function isFfmpegCommand(command: string): boolean {
  if (!command) return false;
  const base = basename(command).toLowerCase();
  return base === 'ffmpeg' || base === 'ffmpeg.exe';
}

/**
 * Strips `-seek2any <value>` from FFmpeg arguments launched by Stremio's server.js.
 *
 * Stremio's HLSV2 converter passes `-seek2any 1` for Matroska (.mkv) inputs, which enables
 * AVSEEK_FLAG_ANY and lets FFmpeg jump directly onto non-keyframe P/B-frames mid-GOP.
 * On anime MKVs with long GOPs (8-14s), that causes grey silhouette frames and severe
 * macroblock artifacts (`Could not find ref with POC ...`) for several seconds after every
 * seek, resume, skip, or HLS segment retry. Removing `-seek2any` restores FFmpeg's default
 * keyframe-aligned seeking while keeping output `-ss` / `-output_ts_offset` frame-accurate.
 */
export function sanitizeFfmpegArgs(args: readonly string[]): string[] {
  const sanitized: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '-seek2any') {
      if (i + 1 < args.length && !args[i + 1].startsWith('-')) {
        i++;
      }
      continue;
    }
    sanitized.push(arg);
  }
  return sanitized;
}

export function buildServerFfmpegHookScript(): string {
  return `'use strict';
const cp = require('child_process');
const path = require('path');

const HOOK_KEY = Symbol.for('stremioEnhanced.ffmpegHookInstalled');
if (cp[HOOK_KEY]) {
  return;
}
cp[HOOK_KEY] = true;

function isFfmpegCommand(cmd) {
  if (typeof cmd !== 'string' || !cmd) return false;
  const base = path.basename(cmd).toLowerCase();
  return base === 'ffmpeg' || base === 'ffmpeg.exe';
}

function sanitizeFfmpegArgs(args) {
  const out = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '-seek2any') {
      if (i + 1 < args.length && typeof args[i + 1] === 'string' && !args[i + 1].startsWith('-')) {
        i++;
      }
      continue;
    }
    out.push(arg);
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
        : options;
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
