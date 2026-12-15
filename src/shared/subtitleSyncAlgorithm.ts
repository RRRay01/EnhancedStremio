import type { SubtitleSyncMode, SubtitleTransform } from './types';

export interface TimeInterval {
  startSec: number;
  endSec: number;
}

export interface SyncCorrelationOptions {
  /** Resolution of binary speech grid in seconds (0.05 for subtitle-ref, 0.10 for audio) */
  stepSec?: number;
  /** Maximum absolute shift to search in seconds (default 30s) */
  maxOffsetSec?: number;
  /** Restrict correlation to a window [windowStartSec, windowEndSec] if provided */
  windowStartSec?: number;
  windowEndSec?: number;
}

export interface SyncCorrelationOutput {
  offsetSec: number;
  confidence: number;
  matchedCues: number;
}

function parseHmsTimestamp(raw: string): number | null {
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

/**
 * Parses SRT, WebVTT, or ASS/SSA subtitle text into clean `[startSec, endSec]` dialogue intervals.
 * Skips sign/drawing lines and invalid zero-duration entries.
 */
export function parseSubtitleIntervals(rawText: string): TimeInterval[] {
  if (!rawText || typeof rawText !== 'string') return [];
  const intervals: TimeInterval[] = [];
  const lines = rawText.replace(/^\uFEFF/, '').split(/\r?\n/);

  // Detect ASS/SSA format
  const isAss = lines.some((l) => /^\s*Dialogue\s*:/i.test(l));
  if (isAss) {
    for (const line of lines) {
      if (!/^\s*Dialogue\s*:/i.test(line)) continue;
      const body = line.replace(/^\s*Dialogue\s*:\s*/i, '');
      const fields = body.split(',');
      if (fields.length < 10) continue;
      const startSec = parseHmsTimestamp(fields[1]);
      const endSec = parseHmsTimestamp(fields[2]);
      const text = fields.slice(9).join(',');
      // Skip ASS vector drawings (\p1) and very long static signs (>15s)
      if (/\\p[1-9]/.test(text)) continue;
      if (startSec !== null && endSec !== null && endSec > startSec && endSec - startSec <= 15) {
        intervals.push({ startSec, endSec });
      }
    }
    return intervals.sort((a, b) => a.startSec - b.startSec);
  }

  // SRT / WebVTT format
  const rangeRegex =
    /(\d{1,2}:\d{2}(?::\d{2})?(?:[.,]\d{1,3})?)\s*-->\s*(\d{1,2}:\d{2}(?::\d{2})?(?:[.,]\d{1,3})?)/;
  for (const line of lines) {
    const m = rangeRegex.exec(line);
    if (!m) continue;
    const startSec = parseHmsTimestamp(m[1]);
    const endSec = parseHmsTimestamp(m[2]);
    if (startSec !== null && endSec !== null && endSec > startSec && endSec - startSec <= 15) {
      intervals.push({ startSec, endSec });
    }
  }

  return intervals.sort((a, b) => a.startSec - b.startSec);
}

/**
 * Parses `ffmpeg -af silencedetect` stderr logs into non-silent speech intervals,
 * offset by `windowStartSec` (when ffmpeg was invoked with `-ss windowStartSec`).
 */
export function parseFfmpegSilenceDetect(
  stderr: string,
  windowStartSec: number,
  windowDurationSec: number,
): TimeInterval[] {
  const silences: Array<{ start: number; end: number }> = [];
  let pendingStart: number | null = null;

  for (const line of stderr.split(/\r?\n/)) {
    const startMatch = /silence_start:\s*(-?[0-9.]+)/.exec(line);
    if (startMatch) {
      const val = Number(startMatch[1]);
      if (Number.isFinite(val)) {
        pendingStart = Math.max(0, val);
      }
      continue;
    }
    const endMatch = /silence_end:\s*(-?[0-9.]+)/.exec(line);
    if (endMatch) {
      const end = Math.max(0, Number(endMatch[1]));
      const start = pendingStart ?? Math.max(0, end - 0.5);
      if (Number.isFinite(start) && Number.isFinite(end) && end > start) {
        silences.push({ start, end });
      }
      pendingStart = null;
    }
  }

  if (pendingStart !== null && pendingStart < windowDurationSec) {
    silences.push({ start: pendingStart, end: windowDurationSec });
  }

  // Invert silence spans -> active speech/audio spans
  const speech: TimeInterval[] = [];
  let cursor = 0;
  for (const s of silences) {
    if (s.start > cursor + 0.15) {
      speech.push({
        startSec: windowStartSec + cursor,
        endSec: windowStartSec + s.start,
      });
    }
    cursor = Math.max(cursor, s.end);
  }
  if (windowDurationSec > cursor + 0.15) {
    speech.push({
      startSec: windowStartSec + cursor,
      endSec: windowStartSec + windowDurationSec,
    });
  }
  return speech;
}

/**
 * Finds the best additive subtitle delay `offsetSec` such that shifting each target cue
 * `(startSec + offsetSec, endSec + offsetSec)` maximally aligns with `referenceIntervals`.
 *
 * Positive `offsetSec` means the target subtitle appeared TOO EARLY (delay it forward).
 * Negative `offsetSec` means the target subtitle appeared TOO LATE (pull it earlier).
 */
export function findBestSyncOffset(
  referenceIntervals: readonly TimeInterval[],
  targetIntervals: readonly TimeInterval[],
  options?: SyncCorrelationOptions,
): SyncCorrelationOutput {
  const stepSec = options?.stepSec ?? 0.05;
  const maxOffsetSec = options?.maxOffsetSec ?? 30;

  if (referenceIntervals.length < 3 || targetIntervals.length < 3) {
    return { offsetSec: 0, confidence: 0, matchedCues: 0 };
  }

  const refMin = referenceIntervals[0].startSec;
  const refMax = referenceIntervals[referenceIntervals.length - 1].endSec;
  const winStart = Math.max(0, options?.windowStartSec ?? refMin);
  const winEnd = options?.windowEndSec ?? refMax;

  if (winEnd - winStart < 10) {
    return { offsetSec: 0, confidence: 0, matchedCues: 0 };
  }

  const maxLagBins = Math.round(maxOffsetSec / stepSec);
  const numBins = Math.min(60_000, Math.ceil((winEnd - winStart) / stepSec) + 1);
  const tgtTotalBins = numBins + 2 * maxLagBins;
  const refWords = Math.ceil(numBins / 32);
  const tgtWords = Math.ceil(tgtTotalBins / 32);

  const refBits = new Uint32Array(refWords);
  const tgtBits = new Uint32Array(tgtWords);
  const tgtPrefix = new Int32Array(tgtTotalBins + 1);

  let refOnes = 0;
  for (const iv of referenceIntervals) {
    if (iv.endSec < winStart || iv.startSec > winEnd) continue;
    const b0 = Math.max(0, Math.floor((iv.startSec - winStart) / stepSec));
    const b1 = Math.min(numBins - 1, Math.ceil((iv.endSec - winStart) / stepSec));
    for (let b = b0; b <= b1; b++) {
      const w = b >>> 5;
      const mask = 1 << (b & 31);
      if ((refBits[w] & mask) === 0) {
        refBits[w] |= mask;
        refOnes++;
      }
    }
  }

  let tgtOnes = 0;
  let relevantTargetCues = 0;
  for (const iv of targetIntervals) {
    if (iv.endSec < winStart - maxOffsetSec || iv.startSec > winEnd + maxOffsetSec) continue;
    relevantTargetCues++;
    const b0 = Math.max(0, Math.floor((iv.startSec - winStart) / stepSec) + maxLagBins);
    const b1 = Math.min(tgtTotalBins - 1, Math.ceil((iv.endSec - winStart) / stepSec) + maxLagBins);
    for (let b = b0; b <= b1; b++) {
      const w = b >>> 5;
      const mask = 1 << (b & 31);
      if ((tgtBits[w] & mask) === 0) {
        tgtBits[w] |= mask;
        tgtPrefix[b + 1] = 1;
        tgtOnes++;
      }
    }
  }

  if (refOnes < 10 || tgtOnes < 10) {
    return { offsetSec: 0, confidence: 0, matchedCues: 0 };
  }

  for (let i = 1; i <= tgtTotalBins; i++) {
    tgtPrefix[i] += tgtPrefix[i - 1];
  }

  const scores: number[] = new Array(maxLagBins * 2 + 1).fill(0);

  // Positive lag `k` shifts target RIGHT by `k` bins: compare ref[b] with tgt[b - k + maxLagBins]
  let bestLag = 0;
  let bestScore = -1;
  let sumScores = 0;
  let sumSq = 0;

  for (let lag = -maxLagBins; lag <= maxLagBins; lag++) {
    const tgtStart = maxLagBins - lag; // Always in [0, 2 * maxLagBins]
    const wordShift = tgtStart >>> 5;
    const bitShift = tgtStart & 31;
    let overlap = 0;

    if (bitShift === 0) {
      for (let w = 0; w < refWords; w++) {
        let v = refBits[w] & tgtBits[w + wordShift];
        if (v !== 0) {
          v = v - ((v >>> 1) & 0x55555555);
          v = (v & 0x33333333) + ((v >>> 2) & 0x33333333);
          overlap += (((v + (v >>> 4)) & 0x0f0f0f0f) * 0x01010101) >>> 24;
        }
      }
    } else {
      const invShift = 32 - bitShift;
      for (let w = 0; w < refWords; w++) {
        const tw = w + wordShift;
        const aligned = (tgtBits[tw] >>> bitShift) | ((tgtBits[tw + 1] ?? 0) << invShift);
        let v = refBits[w] & aligned;
        if (v !== 0) {
          v = v - ((v >>> 1) & 0x55555555);
          v = (v & 0x33333333) + ((v >>> 2) & 0x33333333);
          overlap += (((v + (v >>> 4)) & 0x0f0f0f0f) * 0x01010101) >>> 24;
        }
      }
    }

    const tgtWinOnes = tgtPrefix[tgtStart + numBins] - tgtPrefix[tgtStart];
    const denom = refOnes + tgtWinOnes;
    const dice = denom > 0 ? (2 * overlap) / denom : 0;
    scores[lag + maxLagBins] = dice;
    sumScores += dice;
    sumSq += dice * dice;
    if (dice > bestScore) {
      bestScore = dice;
      bestLag = lag;
    }
  }

  const count = scores.length;
  const mean = sumScores / count;
  const variance = Math.max(1e-9, sumSq / count - mean * mean);
  const std = Math.sqrt(variance);
  const zScore = (bestScore - mean) / std;

  // Confidence combines Dice overlap strength and peak prominence (z-score above noise floor)
  const prominenceConf = Math.max(0, Math.min(1, (zScore - 1.5) / 5.5));
  const overlapConf = Math.max(0, Math.min(1, bestScore / 0.55));
  const confidence = Math.round(Math.min(1, prominenceConf * 0.65 + overlapConf * 0.35) * 100) / 100;

  const offsetSec = Math.round(bestLag * stepSec * 100) / 100;
  return {
    offsetSec: Object.is(offsetSec, -0) ? 0 : offsetSec,
    confidence,
    matchedCues: relevantTargetCues,
  };
}

export interface SyncWindowRef {
  intervals: readonly TimeInterval[];
  windowStartSec: number;
  windowEndSec: number;
  centerSec: number;
}

export interface TwoWindowSyncOutput {
  transform: SubtitleTransform;
  syncMode: SubtitleSyncMode;
  confidence: number;
  matchedCues: number;
  offsetSec: number;
  scale?: number;
  fpsLabel?: string;
}

const STANDARD_FPS_RATIOS: ReadonlyArray<{ ratio: number; label: string }> = [
  { ratio: 23.976 / 25, label: '25 → 23.976 fps' },
  { ratio: 25 / 23.976, label: '23.976 → 25 fps' },
  { ratio: 24 / 25, label: '25 → 24 fps' },
  { ratio: 25 / 24, label: '24 → 25 fps' },
  { ratio: 23.976 / 24, label: '24 → 23.976 fps' },
  { ratio: 24 / 23.976, label: '23.976 → 24 fps' },
];

/**
 * Evaluates correlation across 1 or 2 windows separated in time to detect:
 * - In-sync (`|offset| < 0.15s`)
 * - Constant delay shift
 * - Linear FPS drift (23.976 <-> 25.0 fps, etc.)
 * - Piecewise cut jumps (e.g. WEB-DL vs BluRay intro discrepancy)
 */
export function computeTwoWindowSync(
  win1: SyncWindowRef,
  win2: SyncWindowRef | null,
  targetIntervals: readonly TimeInterval[],
  options?: { stepSec?: number; maxOffsetSec?: number },
): TwoWindowSyncOutput {
  const stepSec = options?.stepSec ?? 0.05;
  const maxOffsetSec = options?.maxOffsetSec ?? 30;

  const r1 = findBestSyncOffset(win1.intervals, targetIntervals, {
    stepSec,
    maxOffsetSec,
    windowStartSec: win1.windowStartSec,
    windowEndSec: win1.windowEndSec,
  });

  const hasWin2 =
    Boolean(win2) &&
    win2!.intervals.length >= 4 &&
    win2!.centerSec - win1.centerSec >= 120;

  const r2 = hasWin2
    ? findBestSyncOffset(win2!.intervals, targetIntervals, {
        stepSec,
        maxOffsetSec,
        windowStartSec: win2!.windowStartSec,
        windowEndSec: win2!.windowEndSec,
      })
    : null;

  // Pick single best window if only one is confident (>= 0.22)
  if (!r2 || (r1.confidence >= 0.22 && r2.confidence < 0.22) || (r1.confidence < 0.22 && r2.confidence >= 0.22)) {
    const primary = r2 && r2.confidence > r1.confidence ? r2 : r1;
    const isZero = Math.abs(primary.offsetSec) < 0.15;
    const syncMode: SubtitleSyncMode =
      primary.confidence < 0.22 ? 'unverified' : isZero ? 'in-sync' : 'shifted';
    const offset = isZero ? 0 : primary.offsetSec;
    return {
      transform: { mode: syncMode === 'in-sync' ? 'in-sync' : 'shifted', offsetSec: offset },
      syncMode,
      confidence: primary.confidence,
      matchedCues: primary.matchedCues,
      offsetSec: offset,
    };
  }

  // Both low confidence
  if (r1.confidence < 0.22 && r2.confidence < 0.22) {
    const best = r2.confidence > r1.confidence ? r2 : r1;
    return {
      transform: { mode: 'shifted', offsetSec: best.offsetSec },
      syncMode: 'unverified',
      confidence: best.confidence,
      matchedCues: Math.max(r1.matchedCues, r2.matchedCues),
      offsetSec: best.offsetSec,
    };
  }

  // Both windows confident (>= 0.22)
  const avgConfidence = Math.round(((r1.confidence + r2.confidence) / 2) * 100) / 100;
  const totalMatched = r1.matchedCues + r2.matchedCues;
  const drift = r2.offsetSec - r1.offsetSec;

  // Constant shift / in-sync
  if (Math.abs(drift) <= 0.35) {
    const totalWeight = r1.confidence + r2.confidence;
    const weightedOffset =
      Math.round(((r1.offsetSec * r1.confidence + r2.offsetSec * r2.confidence) / totalWeight) * 100) /
      100;
    const clean = Object.is(weightedOffset, -0) ? 0 : weightedOffset;
    const isZero = Math.abs(clean) < 0.15;
    return {
      transform: { mode: isZero ? 'in-sync' : 'shifted', offsetSec: isZero ? 0 : clean },
      syncMode: isZero ? 'in-sync' : 'shifted',
      confidence: avgConfidence,
      matchedCues: totalMatched,
      offsetSec: isZero ? 0 : clean,
    };
  }

  // Compute FPS / linear drift scale: t_ref = t_sub * scale + offset
  const t1Ref = win1.centerSec;
  const t2Ref = win2!.centerSec;
  const t1Sub = win1.centerSec - r1.offsetSec;
  const t2Sub = win2!.centerSec - r2.offsetSec;
  const rawScale = t2Sub > t1Sub + 10 ? (t2Ref - t1Ref) / (t2Sub - t1Sub) : 1;

  // Snap to standard FPS conversion ratio if within 0.003
  let snapped: { ratio: number; label: string } | null = null;
  let bestSnapDiff = 0.003;
  for (const cand of STANDARD_FPS_RATIOS) {
    const diff = Math.abs(rawScale - cand.ratio);
    if (diff < bestSnapDiff) {
      bestSnapDiff = diff;
      snapped = cand;
    }
  }

  if (snapped) {
    const offsetSec = Math.round((t1Ref - t1Sub * snapped.ratio) * 100) / 100;
    return {
      transform: {
        mode: 'fps-fixed',
        scale: snapped.ratio,
        offsetSec,
        fpsLabel: snapped.label,
      },
      syncMode: 'fps-fixed',
      confidence: avgConfidence,
      matchedCues: totalMatched,
      offsetSec,
      scale: snapped.ratio,
      fpsLabel: snapped.label,
    };
  }

  // Non-standard linear drift within ±6%
  if (rawScale >= 0.94 && rawScale <= 1.06) {
    const cleanScale = Math.round(rawScale * 100000) / 100000;
    const offsetSec = Math.round((t1Ref - t1Sub * cleanScale) * 100) / 100;
    return {
      transform: {
        mode: 'fps-fixed',
        scale: cleanScale,
        offsetSec,
        fpsLabel: 'Linear drift fixed',
      },
      syncMode: 'fps-fixed',
      confidence: avgConfidence,
      matchedCues: totalMatched,
      offsetSec,
      scale: cleanScale,
      fpsLabel: 'Linear drift fixed',
    };
  }

  // Discontinuous commercial break / alternate cut -> piecewise shift
  const splitSec = Math.round(((win1.centerSec + win2!.centerSec) / 2) * 10) / 10;
  return {
    transform: {
      mode: 'piecewise',
      splitSec,
      offsetBefore: r1.offsetSec,
      offsetAfter: r2.offsetSec,
    },
    syncMode: 'piecewise',
    confidence: avgConfidence,
    matchedCues: totalMatched,
    offsetSec: r1.offsetSec,
  };
}
