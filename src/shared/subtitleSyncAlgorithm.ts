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
  /** Best raw correlation/Dice score at the chosen lag */
  bestRawScore?: number;
  /** Best raw correlation/Dice score near 0s (|offset| <= 0.5s) */
  zeroScore?: number;
  /** Peak prominence z-score above the lag distribution noise floor */
  zScore?: number;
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

  // Measure alignment near 0s (already in sync) so a minor spurious peak far away never overrides an in-sync subtitle
  const zeroRadiusBins = Math.max(1, Math.round(0.5 / stepSec));
  let zeroBestLag = 0;
  let zeroBestScore = -1;
  for (let lag = -Math.min(maxLagBins, zeroRadiusBins); lag <= Math.min(maxLagBins, zeroRadiusBins); lag++) {
    const s = scores[lag + maxLagBins];
    if (s > zeroBestScore) {
      zeroBestScore = s;
      zeroBestLag = lag;
    }
  }
  const zeroZScore = (zeroBestScore - mean) / std;

  const candidateOffsetSec = bestLag * stepSec;
  if (Math.abs(candidateOffsetSec) >= 0.5 && zeroBestScore > 0) {
    const isLargeShift = Math.abs(candidateOffsetSec) > 8;
    const zeroIsCredible = zeroBestScore >= 0.25 && zeroZScore >= 2.0;
    const beatsZeroClearly = isLargeShift
      ? bestScore >= zeroBestScore * 1.55 && (bestScore - mean) / std >= 4.5
      : bestScore >= zeroBestScore * 1.06 + 0.015;
    if (zeroIsCredible && !beatsZeroClearly) {
      bestLag = zeroBestLag;
      bestScore = zeroBestScore;
    }
  }

  const zScore = (bestScore - mean) / std;

  // Confidence combines Dice overlap strength and peak prominence (z-score above noise floor)
  const prominenceConf = Math.max(0, Math.min(1, (zScore - 1.8) / 5.5));
  const overlapConf = Math.max(0, Math.min(1, bestScore / 0.55));
  const confidence =
    bestScore < 0.12
      ? 0
      : Math.round(Math.min(1, prominenceConf * 0.65 + overlapConf * 0.35) * 100) / 100;

  const offsetSec = Math.round(bestLag * stepSec * 100) / 100;
  return {
    offsetSec: Object.is(offsetSec, -0) ? 0 : offsetSec,
    confidence,
    matchedCues: relevantTargetCues,
    bestRawScore: bestScore,
    zeroScore: Math.max(0, zeroBestScore),
    zScore,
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
 * Snaps an observed linear time-scale ratio to a standard cinema/broadcast FPS ratio.
 * Returns null when `rawScale` is effectively 1.0 (no real drift) or outside a tight
 * per-candidate tolerance so `rawScale === 1.0` never falsely snaps to 23.976/24 (0.999).
 */
export function snapToStandardFpsRatio(
  rawScale: number,
): { ratio: number; label: string } | null {
  if (!Number.isFinite(rawScale) || Math.abs(rawScale - 1) < 0.0005) {
    return null;
  }
  let snapped: { ratio: number; label: string } | null = null;
  let bestSnapDiff = Number.POSITIVE_INFINITY;
  for (const cand of STANDARD_FPS_RATIOS) {
    const maxTol = Math.min(0.003, Math.abs(1 - cand.ratio) * 0.45);
    const diff = Math.abs(rawScale - cand.ratio);
    if (diff < maxTol && diff < bestSnapDiff) {
      bestSnapDiff = diff;
      snapped = cand;
    }
  }
  return snapped;
}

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
  const rawScale =
    t2Ref - t1Ref >= 120 && t2Sub > t1Sub + 10 ? (t2Ref - t1Ref) / (t2Sub - t1Sub) : 1;

  // Snap to standard FPS conversion ratio only when rawScale actually deviates from 1.0
  // (tight tolerance prevents rawScale === 1.0 from snapping to 23.976/24 = 0.999)
  const snapped = snapToStandardFpsRatio(rawScale);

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

export interface MultiWindowRef {
  windowStartSec: number;
  windowEndSec: number;
  centerSec: number;
  intervals?: readonly TimeInterval[];
  envelope?: Float32Array;
  frameStepSec?: number;
}

function percentileSorted(sorted: readonly number[], p: number): number {
  if (sorted.length === 0) return -90;
  const idx = Math.max(0, Math.min(sorted.length - 1, Math.floor(sorted.length * p)));
  return sorted[idx];
}

/**
 * Extracts an adaptive speech-activity envelope from raw 16-bit mono PCM audio (e.g. 8 kHz
 * center-weighted 220–3400 Hz vocal-bandpass PCM from FFmpeg without dynaudnorm).
 * Uses a sliding local noise floor so loud action tracks and quiet dramas both yield crisp
 * dialogue peaks, plus onset weighting on speech entry edges for accurate alignment.
 */
export function extractSpeechActivityEnvelope(
  pcm16: Int16Array,
  sampleRate = 8000,
  frameStepSec = 0.05,
): Float32Array {
  const frameSamples = Math.max(1, Math.round(sampleRate * frameStepSec));
  const numFrames = Math.floor(pcm16.length / frameSamples);
  if (numFrames < 20) return new Float32Array(0);

  const db = new Float32Array(numFrames);
  for (let f = 0; f < numFrames; f++) {
    const start = f * frameSamples;
    let sumSq = 0;
    for (let i = 0; i < frameSamples; i++) {
      const s = pcm16[start + i] / 32768;
      sumSq += s * s;
    }
    const rms = Math.sqrt(sumSq / frameSamples);
    db[f] = rms > 1e-6 ? 20 * Math.log10(rms) : -120;
  }

  // Global energy statistics (ignore near-digital-zero frames if enough signal exists)
  const validDb: number[] = [];
  for (let f = 0; f < numFrames; f++) {
    if (db[f] > -95) validDb.push(db[f]);
  }
  if (validDb.length < 15) return new Float32Array(0);
  validDb.sort((a, b) => a - b);
  const globalFloor = percentileSorted(validDb, 0.2);
  const globalPeak = percentileSorted(validDb, 0.9);
  const globalSpan = Math.max(6, globalPeak - globalFloor);

  // Sliding local noise floor (12s window sampled every 1s = 20 frames) defeats steady background music
  const stride = Math.max(1, Math.round(1 / frameStepSec));
  const halfWin = Math.round(6 / frameStepSec);
  const anchorCount = Math.ceil(numFrames / stride) + 1;
  const localFloors = new Float32Array(anchorCount);

  for (let a = 0; a < anchorCount; a++) {
    const center = Math.min(numFrames - 1, a * stride);
    const lo = Math.max(0, center - halfWin);
    const hi = Math.min(numFrames, center + halfWin);
    const slice: number[] = [];
    for (let i = lo; i < hi; i++) {
      slice.push(db[i]);
    }
    slice.sort((x, y) => x - y);
    const localP25 = percentileSorted(slice, 0.25);
    // Blend local floor with global floor so long silent pauses don't amplify mic hiss
    localFloors[a] = Math.max(globalFloor - 3, localP25 * 0.72 + globalFloor * 0.28);
  }

  const rawAct = new Float32Array(numFrames);
  for (let f = 0; f < numFrames; f++) {
    const pos = f / stride;
    const a0 = Math.floor(pos);
    const a1 = Math.min(anchorCount - 1, a0 + 1);
    const frac = pos - a0;
    const floor = localFloors[a0] * (1 - frac) + localFloors[a1] * frac;
    const norm = (db[f] - floor - 2.2) / Math.max(6, globalSpan * 0.65);
    rawAct[f] = norm <= 0 ? 0 : norm >= 1 ? 1 : norm;
  }

  // 3-frame median filter removes transient clicks while preserving dialogue syllabic cadence
  const smooth = new Float32Array(numFrames);
  for (let f = 0; f < numFrames; f++) {
    const a = rawAct[Math.max(0, f - 1)];
    const b = rawAct[f];
    const c = rawAct[Math.min(numFrames - 1, f + 1)];
    smooth[f] = a + b + c - Math.min(a, b, c) - Math.max(a, b, c);
  }

  // Add slight hangover + onset edge boost so sentence starts correlate sharply with subtitle cues
  const out = new Float32Array(numFrames);
  for (let f = 0; f < numFrames; f++) {
    const prev2 = f >= 2 ? smooth[f - 2] : 0;
    const onset = Math.max(0, smooth[f] - prev2);
    const hangover = f >= 1 ? smooth[f - 1] * 0.25 : 0;
    out[f] = Math.min(1.5, Math.max(smooth[f], hangover) + onset * 0.45);
  }

  return out;
}

/**
 * Two-stage coarse + fine cross-correlation between a continuous PCM speech-activity envelope
 * and target subtitle cues across a wide offset range (default ±60s).
 */
export function findBestEnvelopeSyncOffset(
  refEnvelope: Float32Array,
  windowStartSec: number,
  frameStepSec: number,
  targetIntervals: readonly TimeInterval[],
  options?: { maxOffsetSec?: number },
): SyncCorrelationOutput {
  const n = refEnvelope.length;
  const maxOffsetSec = options?.maxOffsetSec ?? 60;
  if (n < 40 || targetIntervals.length < 3) {
    return { offsetSec: 0, confidence: 0, matchedCues: 0 };
  }

  // Zero-mean normalize reference envelope so steady background noise contributes zero bias
  let refMean = 0;
  let activeFrames = 0;
  for (let i = 0; i < n; i++) {
    refMean += refEnvelope[i];
    if (refEnvelope[i] > 0.2) activeFrames++;
  }
  refMean /= n;
  if (activeFrames < 12) {
    return { offsetSec: 0, confidence: 0, matchedCues: 0 };
  }

  const refZ = new Float32Array(n);
  let refEnergy = 0;
  for (let i = 0; i < n; i++) {
    const v = refEnvelope[i] - refMean;
    refZ[i] = v;
    refEnergy += v * v;
  }
  if (refEnergy < 1e-4) {
    return { offsetSec: 0, confidence: 0, matchedCues: 0 };
  }
  const refNorm = Math.sqrt(refEnergy);

  const windowEndSec = windowStartSec + n * frameStepSec;
  const maxLag = Math.round(maxOffsetSec / frameStepSec);
  const tgtLen = n + 2 * maxLag;
  const tgt = new Float32Array(tgtLen);
  let relevantCues = 0;

  for (const iv of targetIntervals) {
    if (iv.endSec < windowStartSec - maxOffsetSec || iv.startSec > windowEndSec + maxOffsetSec) {
      continue;
    }
    relevantCues++;
    const b0 = Math.max(0, Math.floor((iv.startSec - windowStartSec) / frameStepSec) + maxLag);
    const b1 = Math.min(tgtLen - 1, Math.ceil((iv.endSec - windowStartSec) / frameStepSec) + maxLag);
    for (let b = b0; b <= b1; b++) {
      // Onset impulse at the first 200ms (4 frames) of each cue matches speech-entry boost
      const onsetBoost = b - b0 <= 3 ? 1.35 : 1.0;
      if (onsetBoost > tgt[b]) tgt[b] = onsetBoost;
    }
  }

  if (relevantCues < 3) {
    return { offsetSec: 0, confidence: 0, matchedCues: 0 };
  }

  // Prefix sums of tgt and tgt^2 allow O(1) variance computation at every lag!
  const prefSum = new Float64Array(tgtLen + 1);
  const prefSq = new Float64Array(tgtLen + 1);
  for (let i = 0; i < tgtLen; i++) {
    const v = tgt[i];
    prefSum[i + 1] = prefSum[i] + v;
    prefSq[i + 1] = prefSq[i] + v * v;
  }

  const scoreAtLag = (lag: number): number => {
    const tgtStart = maxLag - lag;
    const sumT = prefSum[tgtStart + n] - prefSum[tgtStart];
    const sumTSq = prefSq[tgtStart + n] - prefSq[tgtStart];
    const varT = sumTSq - (sumT * sumT) / n;
    if (varT < 1e-4) return 0;

    let dot = 0;
    for (let i = 0; i < n; i++) {
      dot += refZ[i] * tgt[tgtStart + i];
    }
    return dot / (refNorm * Math.sqrt(varT));
  };

  // Stage 1: Coarse scan every 3 frames (0.15s) across [-maxOffsetSec, +maxOffsetSec]
  const coarseStep = Math.max(1, Math.round(0.15 / frameStepSec));
  const coarseScores: Array<{ lag: number; score: number }> = [];
  let sumScores = 0;
  let sumSq = 0;

  for (let lag = -maxLag; lag <= maxLag; lag += coarseStep) {
    const s = scoreAtLag(lag);
    coarseScores.push({ lag, score: s });
    sumScores += s;
    sumSq += s * s;
  }

  const count = coarseScores.length;
  if (count === 0) return { offsetSec: 0, confidence: 0, matchedCues: 0 };

  const mean = sumScores / count;
  const variance = Math.max(1e-9, sumSq / count - mean * mean);
  const std = Math.sqrt(variance);

  // Pick top 4 well-separated coarse peaks for fine single-frame refinement
  const sortedPeaks = [...coarseScores].sort((a, b) => b.score - a.score);
  const topSeeds: number[] = [];
  const minSep = Math.round(1.5 / frameStepSec);
  for (const p of sortedPeaks) {
    if (topSeeds.every((s) => Math.abs(s - p.lag) >= minSep)) {
      topSeeds.push(p.lag);
      if (topSeeds.length >= 4) break;
    }
  }

  // Stage 2: Fine 1-frame (0.05s) scan around each seed peak
  let bestLag = topSeeds[0] ?? 0;
  let bestScore = -Infinity;
  const fineRadius = coarseStep * 3;
  for (const seed of topSeeds) {
    const lo = Math.max(-maxLag, seed - fineRadius);
    const hi = Math.min(maxLag, seed + fineRadius);
    for (let lag = lo; lag <= hi; lag++) {
      const s = scoreAtLag(lag);
      if (s > bestScore) {
        bestScore = s;
        bestLag = lag;
      }
    }
  }

  // Measure exact alignment near 0s (|offset| <= 0.5s) to prevent noisy large-offset false positives
  const zeroRadiusFrames = Math.max(1, Math.round(0.5 / frameStepSec));
  let zeroBestLag = 0;
  let zeroBestScore = -Infinity;
  for (let lag = -Math.min(maxLag, zeroRadiusFrames); lag <= Math.min(maxLag, zeroRadiusFrames); lag++) {
    const s = scoreAtLag(lag);
    if (s > zeroBestScore) {
      zeroBestScore = s;
      zeroBestLag = lag;
    }
  }
  const zeroZScore = (zeroBestScore - mean) / std;
  const rawBestZScore = (bestScore - mean) / std;

  const candidateOffsetSec = bestLag * frameStepSec;
  if (Math.abs(candidateOffsetSec) >= 0.5 && zeroBestScore > 0) {
    const isLargeShift = Math.abs(candidateOffsetSec) > 8;
    const zeroIsCredible = zeroBestScore >= 0.16 && zeroZScore >= 2.2;
    const beatsZeroClearly = isLargeShift
      ? bestScore >= zeroBestScore * 1.6 && rawBestZScore >= 4.8
      : bestScore >= zeroBestScore * 1.08 + 0.015;
    if (zeroIsCredible && !beatsZeroClearly) {
      bestLag = zeroBestLag;
      bestScore = zeroBestScore;
    }
  }

  // Parabolic sub-frame interpolation around bestLag for ~0.02s precision
  let refinedLag = bestLag;
  if (bestLag > -maxLag && bestLag < maxLag) {
    const sL = scoreAtLag(bestLag - 1);
    const sR = scoreAtLag(bestLag + 1);
    const denom = sL - 2 * bestScore + sR;
    if (denom < -1e-6) {
      const delta = Math.max(-0.5, Math.min(0.5, (0.5 * (sL - sR)) / denom));
      refinedLag = bestLag + delta;
    }
  }

  const zScore = (bestScore - mean) / std;
  // Across ±60s (~800 coarse lags), pure random noise routinely hits z ≈ 3.0–3.3 and r ≈ 0.12.
  // Baseline z=2.6 and minimum r=0.14 filter out random noise while preserving genuine shifts.
  const prominenceConf = Math.max(0, Math.min(1, (zScore - 2.6) / 5.2));
  const corrConf = Math.max(0, Math.min(1, bestScore / 0.44));
  const confidence =
    bestScore < 0.14
      ? 0
      : Math.round(Math.min(1, prominenceConf * 0.65 + corrConf * 0.35) * 100) / 100;

  const offsetSec = Math.round(refinedLag * frameStepSec * 100) / 100;
  return {
    offsetSec: Object.is(offsetSec, -0) ? 0 : offsetSec,
    confidence,
    matchedCues: relevantCues,
    bestRawScore: bestScore,
    zeroScore: Math.max(0, zeroBestScore),
    zScore,
  };
}

/**
 * Evaluates how well a single candidate `offsetSec` aligns target intervals against one reference
 * window (envelope Pearson correlation or interval Dice overlap). Used to cross-check large
 * single-window shifts against `0s` across all extracted windows.
 */
function scoreCandidateOffsetOnWindow(
  win: MultiWindowRef,
  targetIntervals: readonly TimeInterval[],
  offsetSec: number,
  stepSec: number,
): number {
  if (win.envelope && win.envelope.length >= 40) {
    const env = win.envelope;
    const n = env.length;
    const dt = win.frameStepSec ?? 0.05;
    let refMean = 0;
    for (let i = 0; i < n; i++) refMean += env[i];
    refMean /= n;
    let refEnergy = 0;
    for (let i = 0; i < n; i++) {
      const v = env[i] - refMean;
      refEnergy += v * v;
    }
    if (refEnergy < 1e-4) return 0;

    const tgt = new Float32Array(n);
    const winStart = win.windowStartSec;
    const winEnd = winStart + n * dt;
    for (const iv of targetIntervals) {
      const s = iv.startSec + offsetSec;
      const e = iv.endSec + offsetSec;
      if (e < winStart || s > winEnd) continue;
      const b0 = Math.max(0, Math.floor((s - winStart) / dt));
      const b1 = Math.min(n - 1, Math.ceil((e - winStart) / dt));
      for (let b = b0; b <= b1; b++) {
        const boost = b - b0 <= 3 ? 1.35 : 1.0;
        if (boost > tgt[b]) tgt[b] = boost;
      }
    }
    let sumT = 0;
    let sumTSq = 0;
    let dot = 0;
    for (let i = 0; i < n; i++) {
      const t = tgt[i];
      sumT += t;
      sumTSq += t * t;
      dot += (env[i] - refMean) * t;
    }
    const varT = sumTSq - (sumT * sumT) / n;
    if (varT < 1e-4) return 0;
    return dot / (Math.sqrt(refEnergy) * Math.sqrt(varT));
  }

  if (win.intervals && win.intervals.length >= 3) {
    const winStart = win.windowStartSec;
    const winEnd = win.windowEndSec;
    const numBins = Math.min(60_000, Math.ceil((winEnd - winStart) / stepSec) + 1);
    if (numBins < 20) return 0;
    const refMask = new Uint8Array(numBins);
    const tgtMask = new Uint8Array(numBins);
    let refOnes = 0;
    let tgtOnes = 0;
    for (const iv of win.intervals) {
      if (iv.endSec < winStart || iv.startSec > winEnd) continue;
      const b0 = Math.max(0, Math.floor((iv.startSec - winStart) / stepSec));
      const b1 = Math.min(numBins - 1, Math.ceil((iv.endSec - winStart) / stepSec));
      for (let b = b0; b <= b1; b++) {
        if (refMask[b] === 0) {
          refMask[b] = 1;
          refOnes++;
        }
      }
    }
    for (const iv of targetIntervals) {
      const s = iv.startSec + offsetSec;
      const e = iv.endSec + offsetSec;
      if (e < winStart || s > winEnd) continue;
      const b0 = Math.max(0, Math.floor((s - winStart) / stepSec));
      const b1 = Math.min(numBins - 1, Math.ceil((e - winStart) / stepSec));
      for (let b = b0; b <= b1; b++) {
        if (tgtMask[b] === 0) {
          tgtMask[b] = 1;
          tgtOnes++;
        }
      }
    }
    if (refOnes < 10 || tgtOnes < 10) return 0;
    let overlap = 0;
    for (let b = 0; b < numBins; b++) {
      if (refMask[b] && tgtMask[b]) overlap++;
    }
    return (2 * overlap) / (refOnes + tgtOnes);
  }

  return 0;
}

/**
 * Evaluates up to 3 windows (embedded subtitle intervals OR adaptive PCM speech envelopes)
 * and uses multi-window consensus to reject music/action false positives and accurately
 * detect constant offset, linear FPS drift, or discontinuous cut jumps.
 */
export function computeMultiWindowSync(
  windows: readonly MultiWindowRef[],
  targetIntervals: readonly TimeInterval[],
  options?: { stepSec?: number; maxOffsetSec?: number },
): TwoWindowSyncOutput {
  const stepSec = options?.stepSec ?? 0.05;
  const maxOffsetSec = options?.maxOffsetSec ?? 60;

  const evaluated: Array<{ win: MultiWindowRef; out: SyncCorrelationOutput }> = [];
  for (const win of windows) {
    let out: SyncCorrelationOutput;
    if (win.envelope && win.envelope.length >= 40) {
      out = findBestEnvelopeSyncOffset(
        win.envelope,
        win.windowStartSec,
        win.frameStepSec ?? 0.05,
        targetIntervals,
        { maxOffsetSec },
      );
    } else if (win.intervals && win.intervals.length >= 3) {
      out = findBestSyncOffset(win.intervals, targetIntervals, {
        stepSec,
        maxOffsetSec,
        windowStartSec: win.windowStartSec,
        windowEndSec: win.windowEndSec,
      });
    } else {
      continue;
    }
    evaluated.push({ win, out });
  }

  if (evaluated.length === 0) {
    return {
      transform: { mode: 'shifted', offsetSec: 0 },
      syncMode: 'unverified',
      confidence: 0,
      matchedCues: 0,
      offsetSec: 0,
    };
  }

  const confident = evaluated.filter((e) => e.out.confidence >= 0.25);

  // Always check ALL mildly confident windows (>= 0.16) for multi-window consensus so two agreeing
  // windows (e.g. both near 0s) cleanly outvote a single noisy outlier at -40s!
  const agreementPool = evaluated.filter((e) => e.out.confidence >= 0.16);
  if (agreementPool.length >= 2) {
    let bestCluster: typeof agreementPool = [];
    for (const anchor of agreementPool) {
      const cluster = agreementPool.filter(
        (e) => Math.abs(e.out.offsetSec - anchor.out.offsetSec) <= 0.45,
      );
      if (
        cluster.length > bestCluster.length ||
        (cluster.length === bestCluster.length &&
          cluster.reduce((s, c) => s + c.out.confidence, 0) >
            bestCluster.reduce((s, c) => s + c.out.confidence, 0))
      ) {
        bestCluster = cluster;
      }
    }

    if (bestCluster.length >= 2) {
      const totalWeight = bestCluster.reduce((s, c) => s + Math.max(0.05, c.out.confidence), 0);
      const weightedOffset =
        Math.round(
          (bestCluster.reduce((s, c) => s + c.out.offsetSec * Math.max(0.05, c.out.confidence), 0) /
            totalWeight) *
            100,
        ) / 100;
      const cleanOffset = Object.is(weightedOffset, -0) ? 0 : weightedOffset;
      const meanConf = bestCluster.reduce((s, c) => s + c.out.confidence, 0) / bestCluster.length;
      // Multi-window consensus strongly boosts reliability
      const consensusBoost = bestCluster.length >= 3 ? 0.18 : 0.1;
      const boostedConf = Math.round(Math.min(0.99, meanConf + consensusBoost) * 100) / 100;
      const isZero = Math.abs(cleanOffset) < 0.15;
      return {
        transform: { mode: isZero ? 'in-sync' : 'shifted', offsetSec: isZero ? 0 : cleanOffset },
        syncMode: isZero ? 'in-sync' : 'shifted',
        confidence: boostedConf,
        matchedCues: bestCluster.reduce((s, c) => s + c.out.matchedCues, 0),
        offsetSec: isZero ? 0 : cleanOffset,
      };
    }
  }

  // Helper: cross-check a candidate single-window offset against 0s across ALL windows
  const evaluateSingleWinnerSafely = (primary: (typeof evaluated)[number]): TwoWindowSyncOutput => {
    const isZero = Math.abs(primary.out.offsetSec) < 0.15;
    if (!isZero && Math.abs(primary.out.offsetSec) > 8) {
      // Cross-check candidate large shift vs 0s across all extracted windows
      const avgScoreAtZero =
        evaluated.reduce((s, e) => s + scoreCandidateOffsetOnWindow(e.win, targetIntervals, 0, stepSec), 0) /
        evaluated.length;
      const avgScoreAtCand =
        evaluated.reduce(
          (s, e) => s + scoreCandidateOffsetOnWindow(e.win, targetIntervals, primary.out.offsetSec, stepSec),
          0,
        ) / evaluated.length;

      // If 0s aligns better or nearly as well across all windows, the subtitle is already in sync!
      if (avgScoreAtZero >= 0.14 && avgScoreAtZero >= avgScoreAtCand * 0.85) {
        const inSyncConf = Math.round(Math.min(0.85, Math.max(0.35, avgScoreAtZero * 1.4)) * 100) / 100;
        return {
          transform: { mode: 'in-sync', offsetSec: 0 },
          syncMode: 'in-sync',
          confidence: inSyncConf,
          matchedCues: evaluated.reduce((s, e) => s + e.out.matchedCues, 0),
          offsetSec: 0,
        };
      }

      // Without multi-window agreement, a large shift (> 8s) requires genuinely high confidence
      const minConfForUnconfirmedLargeShift = evaluated.length >= 2 ? 0.62 : 0.48;
      if (primary.out.confidence < minConfForUnconfirmedLargeShift) {
        return {
          transform: { mode: 'shifted', offsetSec: 0 },
          syncMode: 'unverified',
          confidence: Math.min(primary.out.confidence, 0.2),
          matchedCues: primary.out.matchedCues,
          offsetSec: 0,
        };
      }
    }

    const syncMode: SubtitleSyncMode =
      primary.out.confidence < 0.25 ? 'unverified' : isZero ? 'in-sync' : 'shifted';
    const offset = isZero || syncMode === 'unverified' ? 0 : primary.out.offsetSec;
    return {
      transform: { mode: syncMode === 'in-sync' ? 'in-sync' : 'shifted', offsetSec: offset },
      syncMode,
      confidence: primary.out.confidence,
      matchedCues: primary.out.matchedCues,
      offsetSec: offset,
    };
  };

  // If 0 or 1 confident windows, safely validate the single strongest window
  if (confident.length <= 1) {
    const primary = [...evaluated].sort((a, b) => b.out.confidence - a.out.confidence)[0];
    return evaluateSingleWinnerSafely(primary);
  }

  // >= 2 confident windows with different offsets -> fit FPS drift or piecewise cut ONLY when
  // both endpoint windows are genuinely reliable (prevents 1 noisy window from triggering fake drift!)
  const strongWindows = confident.filter((e) => e.out.confidence >= 0.35);
  if (strongWindows.length < 2) {
    const primary = [...confident].sort((a, b) => b.out.confidence - a.out.confidence)[0];
    return evaluateSingleWinnerSafely(primary);
  }

  const ordered = [...strongWindows].sort((a, b) => a.win.centerSec - b.win.centerSec);
  const first = ordered[0];
  const last = ordered[ordered.length - 1];
  const avgConfidence = Math.round(((first.out.confidence + last.out.confidence) / 2) * 100) / 100;
  const totalMatched = ordered.reduce((s, c) => s + c.out.matchedCues, 0);

  const t1Ref = first.win.centerSec;
  const t2Ref = last.win.centerSec;
  if (t2Ref - t1Ref < 120) {
    const primary = [...strongWindows].sort((a, b) => b.out.confidence - a.out.confidence)[0];
    return evaluateSingleWinnerSafely(primary);
  }
  const t1Sub = t1Ref - first.out.offsetSec;
  const t2Sub = t2Ref - last.out.offsetSec;
  const rawScale = t2Sub > t1Sub + 10 ? (t2Ref - t1Ref) / (t2Sub - t1Sub) : 1;

  const snapped = snapToStandardFpsRatio(rawScale);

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

  // Require stronger confidence (>= 0.48 on both endpoints) for non-standard linear drift or piecewise cuts
  if (first.out.confidence < 0.48 || last.out.confidence < 0.48) {
    const primary = [...strongWindows].sort((a, b) => b.out.confidence - a.out.confidence)[0];
    return evaluateSingleWinnerSafely(primary);
  }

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

  const splitSec = Math.round(((first.win.centerSec + last.win.centerSec) / 2) * 10) / 10;
  return {
    transform: {
      mode: 'piecewise',
      splitSec,
      offsetBefore: first.out.offsetSec,
      offsetAfter: last.out.offsetSec,
    },
    syncMode: 'piecewise',
    confidence: avgConfidence,
    matchedCues: totalMatched,
    offsetSec: first.out.offsetSec,
  };
}

