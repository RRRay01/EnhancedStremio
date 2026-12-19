import type { SubtitleCueItem, SubtitleTransform } from './types';

export type DecodedSubtitleEncoding = 'utf8' | 'utf16le' | 'utf16be' | 'windows-1256';

export interface DecodedSubtitleResult {
  text: string;
  encoding: DecodedSubtitleEncoding;
  repaired: boolean;
}

/**
 * Decodes raw subtitle bytes into clean Unicode text:
 * 1. Handles UTF-8 / UTF-16LE / UTF-16BE BOMs (safely clamping odd UTF-16 tails).
 * 2. Validates strict UTF-8.
 * 3. Automatically repairs legacy Windows-1256 (CP1256) Arabic files when UTF-8 fails.
 */
export function decodeSubtitleBuffer(buf: Uint8Array): DecodedSubtitleResult {
  if (buf.length === 0) {
    return { text: '', encoding: 'utf8', repaired: false };
  }

  // UTF-8 BOM
  if (buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) {
    const payload = buf.subarray(3);
    try {
      const text = new TextDecoder('utf-8', { fatal: true }).decode(payload);
      return { text, encoding: 'utf8', repaired: false };
    } catch {
      return { text: decodeWindows1256(payload), encoding: 'windows-1256', repaired: true };
    }
  }

  // UTF-16LE BOM
  if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) {
    const payload = buf.subarray(2);
    const even = payload.subarray(0, payload.length & ~1);
    return {
      text: new TextDecoder('utf-16le').decode(even),
      encoding: 'utf16le',
      repaired: false,
    };
  }

  // UTF-16BE BOM
  if (buf.length >= 2 && buf[0] === 0xfe && buf[1] === 0xff) {
    const payload = buf.subarray(2);
    const evenLen = payload.length & ~1;
    const swapped = new Uint8Array(evenLen);
    for (let i = 0; i < evenLen; i += 2) {
      swapped[i] = payload[i + 1];
      swapped[i + 1] = payload[i];
    }
    return {
      text: new TextDecoder('utf-16le').decode(swapped),
      encoding: 'utf16be',
      repaired: false,
    };
  }

  // Try strict UTF-8
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(buf);
    if (!text.includes('\uFFFD')) {
      return { text, encoding: 'utf8', repaired: false };
    }
  } catch {
    // Fall through to Windows-1256 repair
  }

  return {
    text: decodeWindows1256(buf),
    encoding: 'windows-1256',
    repaired: true,
  };
}

function decodeWindows1256(buf: Uint8Array): string {
  try {
    return new TextDecoder('windows-1256').decode(buf);
  } catch {
    return new TextDecoder('latin1').decode(buf);
  }
}

function parseHms(raw: string): number | null {
  const clean = raw.trim().replace(',', '.');
  const parts = clean.split(':');
  if (parts.length === 3) {
    const h = Number(parts[0]);
    const m = Number(parts[1]);
    const s = Number(parts[2]);
    if (Number.isFinite(h) && Number.isFinite(m) && Number.isFinite(s)) {
      return h * 3600 + m * 60 + s;
    }
  } else if (parts.length === 2) {
    const m = Number(parts[0]);
    const s = Number(parts[1]);
    if (Number.isFinite(m) && Number.isFinite(s)) {
      return m * 60 + s;
    }
  }
  return null;
}

function cleanCueText(raw: string, isAss: boolean): string {
  let out = raw;
  if (isAss) {
    out = out
      .replace(/\{[^}]*\}/g, '')
      .replace(/\\N/g, '\n')
      .replace(/\\n/g, '\n')
      .replace(/\\h/g, ' ');
  } else {
    out = out.replace(/<\/?(?:b|i|u|font|c|ruby|rt|lang)[^>]*>/gi, '');
  }
  return out
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .join('\n')
    .trim();
}

/**
 * Parses SRT, WebVTT, or ASS/SSA subtitle text into sorted dialogue cues with text.
 */
export function parseSubtitleCues(rawText: string): SubtitleCueItem[] {
  if (!rawText || typeof rawText !== 'string') return [];
  const normalized = rawText.replace(/^\uFEFF/, '');
  const lines = normalized.split(/\r?\n/);
  const cues: SubtitleCueItem[] = [];

  const isAss = lines.some((l) => /^\s*Dialogue\s*:/i.test(l));
  if (isAss) {
    for (const line of lines) {
      if (!/^\s*Dialogue\s*:/i.test(line)) continue;
      const body = line.replace(/^\s*Dialogue\s*:\s*/i, '');
      const fields = body.split(',');
      if (fields.length < 10) continue;
      const startSec = parseHms(fields[1]);
      const endSec = parseHms(fields[2]);
      const rawContent = fields.slice(9).join(',');
      if (/\\p[1-9]/.test(rawContent)) continue;
      if (startSec !== null && endSec !== null && endSec > startSec && endSec - startSec <= 300) {
        const text = cleanCueText(rawContent, true);
        if (text) cues.push({ startSec, endSec, text });
      }
    }
    return cues.sort((a, b) => a.startSec - b.startSec);
  }

  // SRT / WebVTT
  const rangeRegex =
    /(\d{1,2}:\d{2}(?::\d{2})?(?:[.,]\d{1,3})?)\s*-->\s*(\d{1,2}:\d{2}(?::\d{2})?(?:[.,]\d{1,3})?)/;

  let i = 0;
  while (i < lines.length) {
    const m = rangeRegex.exec(lines[i]);
    if (!m) {
      i++;
      continue;
    }
    const startSec = parseHms(m[1]);
    const endSec = parseHms(m[2]);
    i++;
    const textLines: string[] = [];
    while (i < lines.length && lines[i].trim() !== '' && !rangeRegex.test(lines[i])) {
      // Stop before the next SRT cue sequence number when a blank separator line is missing
      if (/^\s*\d+\s*$/.test(lines[i]) && i + 1 < lines.length && rangeRegex.test(lines[i + 1])) {
        i++;
        break;
      }
      textLines.push(lines[i]);
      i++;
    }
    if (startSec !== null && endSec !== null && endSec > startSec && endSec - startSec <= 300) {
      const text = cleanCueText(textLines.join('\n'), false);
      if (text) {
        cues.push({ startSec, endSec, text });
      }
    }
  }

  return cues.sort((a, b) => a.startSec - b.startSec);
}

/**
 * Computes a normalized fingerprint over cue dialogue text to collapse identical
 * duplicate subtitle files across addons even when headers or millisecond rounding differ.
 */
export function computeNormalizedContentHash(cues: readonly SubtitleCueItem[]): string {
  const n = cues.length;
  if (n === 0) return 'empty';
  const sampleCount = Math.min(80, n);
  const step = n / sampleCount;

  // 64-bit FNV-1a via two 32-bit hashes
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  const feedStr = (s: string) => {
    for (let i = 0; i < s.length; i++) {
      const ch = s.charCodeAt(i);
      h1 ^= ch;
      h1 = Math.imul(h1, 0x01000193);
      h2 ^= ch ^ (i & 0xff);
      h2 = Math.imul(h2, 0x85ebca6b);
    }
  };

  feedStr(`n:${Math.round(n / 5)}`);
  for (let s = 0; s < sampleCount; s++) {
    const cue = cues[Math.min(n - 1, Math.floor(s * step))];
    const normText = cue.text.toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, '');
    feedStr(normText);
    feedStr('|');
  }

  return `${(h1 >>> 0).toString(16).padStart(8, '0')}${(h2 >>> 0).toString(16).padStart(8, '0')}`;
}

function applyTransformUnclamped(t: number, transform: SubtitleTransform): number {
  if (transform.mode === 'fps-fixed') {
    return t * transform.scale + transform.offsetSec;
  }
  if (transform.mode === 'piecewise') {
    const shift = t < transform.splitSec ? transform.offsetBefore : transform.offsetAfter;
    return t + shift;
  }
  return t + transform.offsetSec;
}

export function applyTransformToTime(t: number, transform: SubtitleTransform): number {
  return Math.max(0, applyTransformUnclamped(t, transform));
}

function formatVttTimestamp(sec: number): string {
  const totalMs = Math.max(0, Math.round(sec * 1000));
  const h = Math.floor(totalMs / 3_600_000);
  const m = Math.floor((totalMs % 3_600_000) / 60_000);
  const s = Math.floor((totalMs % 60_000) / 1000);
  const ms = totalMs % 1000;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}.${String(ms).padStart(3, '0')}`;
}

/**
 * Builds a clean UTF-8 WebVTT file with all cues retimed according to `transform`.
 */
export function buildRetimedVtt(
  cues: readonly SubtitleCueItem[],
  transform: SubtitleTransform,
): string {
  const transformed: Array<{ start: number; end: number; text: string; idx: number }> = [];
  for (let i = 0; i < cues.length; i++) {
    const cue = cues[i];
    const rawStart = applyTransformUnclamped(cue.startSec, transform);
    const rawEnd = applyTransformUnclamped(cue.endSec, transform);
    // Drop cues that end at or before t=0 instead of piling them at 00:00:00.000
    if (rawEnd <= 0.02) continue;
    const start = Math.max(0, rawStart);
    const end = Math.max(start + 0.1, rawEnd);
    transformed.push({ start, end, text: cue.text, idx: i });
  }
  // Ensure monotonic start order (required by WebVTT, especially on negative piecewise shifts)
  transformed.sort((a, b) => (a.start !== b.start ? a.start - b.start : a.idx - b.idx));

  const parts: string[] = ['WEBVTT', ''];
  for (const item of transformed) {
    parts.push(`${formatVttTimestamp(item.start)} --> ${formatVttTimestamp(item.end)}`);
    parts.push(item.text);
    parts.push('');
  }
  return parts.join('\n');
}

/**
 * Picks a representative Arabic/dialogue preview cue near `timeSec` after applying `transform`.
 */
export function getPreviewCueAtTime(
  cues: readonly SubtitleCueItem[],
  timeSec: number,
  transform: SubtitleTransform,
): { text: string; originalStartSec: number; displayStartSec: number } | null {
  if (cues.length === 0) return null;
  const targetTime = Math.max(0, timeSec);

  let bestCue: SubtitleCueItem | null = null;
  let bestDisplayStart = 0;
  let bestDist = Infinity;

  for (const cue of cues) {
    const s = applyTransformToTime(cue.startSec, transform);
    const e = applyTransformToTime(cue.endSec, transform);
    if (s <= targetTime && e >= targetTime) {
      return {
        text: cue.text.replace(/\s+/g, ' ').trim(),
        originalStartSec: cue.startSec,
        displayStartSec: s,
      };
    }
    const dist = s >= targetTime ? s - targetTime : (targetTime - e) * 2.5;
    if (dist < bestDist) {
      bestDist = dist;
      bestCue = cue;
      bestDisplayStart = s;
    }
  }

  if (!bestCue) return null;
  return {
    text: bestCue.text.replace(/\s+/g, ' ').trim(),
    originalStartSec: bestCue.startSec,
    displayStartSec: bestDisplayStart,
  };
}
