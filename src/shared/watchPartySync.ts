export interface PartyDriftInput {
  localTimeSec: number;
  expectedTimeSec: number;
  paused: boolean;
  isHeartbeat: boolean;
  baseRate?: number;
  /** True when Watch Party speed catchup is currently active (enables tighter hysteresis release) */
  catchupActive?: boolean;
}

export interface PartyDriftDecision {
  action: 'none' | 'rate' | 'seek';
  /** Signed drift: expectedTimeSec - localTimeSec (> 0 means local is behind remote) */
  driftSec: number;
  targetTimeSec?: number;
  exact?: boolean;
  targetRate: number;
}

const MIN_PLAYBACK_RATE = 0.5;
const MAX_PLAYBACK_RATE = 2.0;

/** Max smooth speed deviation (±6%) so audio pitch correction stays imperceptible */
const MAX_CATCHUP_DELTA = 0.06;
/** Min speed deviation (±2.5%) so 0.3s drift still closes reliably within ~10–12s */
const MIN_CATCHUP_DELTA = 0.025;
/** Engage speed catchup once drift exceeds 0.25s */
const RATE_ENGAGE_THRESHOLD_SEC = 0.25;
/** Release active speed catchup once locked within 0.12s (hysteresis prevents jitter) */
const RATE_RELEASE_THRESHOLD_SEC = 0.12;
/** Hard exact-seek threshold on periodic heartbeats (below this, glide smoothly via speed) */
const HEARTBEAT_SEEK_THRESHOLD_SEC = 1.35;
/** Hard exact-seek threshold on explicit host actions (seek, resume, join) */
const EXPLICIT_SEEK_THRESHOLD_SEC = 0.45;
/** Hard exact-seek threshold when paused (cannot glide via speed while paused) */
const PAUSED_SEEK_THRESHOLD_SEC = 0.25;

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

function normalizeBaseRate(rate?: number): number {
  if (typeof rate !== 'number' || !Number.isFinite(rate) || rate <= 0) return 1;
  return Math.round(clamp(rate, MIN_PLAYBACK_RATE, MAX_PLAYBACK_RATE) * 1000) / 1000;
}

/**
 * Computes the drift-compensated target playback timestamp for a remote state anchor
 * using strictly same-clock timestamps (`nowMs - sentAtMs`).
 */
export function computeExpectedPartyTime(
  remoteTimeSec: number,
  paused: boolean,
  sentAtMs: number,
  playbackRate = 1,
  nowMs = Date.now(),
  maxElapsedSec = 300,
): number {
  const base = Math.max(0, Number.isFinite(remoteTimeSec) ? remoteTimeSec : 0);
  if (paused) return base;
  const elapsedSec = Math.max(0, Math.min(maxElapsedSec, (nowMs - sentAtMs) / 1000));
  const rate = normalizeBaseRate(playbackRate);
  return Math.max(0, base + elapsedSec * rate);
}

/**
 * Estimates one-way relay transit from local echo RTT (`latencyMs`) without ever subtracting
 * remote wall clocks (immune to cross-PC clock skew).
 */
export function estimateRelayTransitSec(latencyMs?: number): number {
  const rttMs =
    typeof latencyMs === 'number' && Number.isFinite(latencyMs) && latencyMs > 0
      ? latencyMs
      : 120;
  // Two-hop broker transit (host -> broker -> guest) averages ~0.75x of client RTT
  return Math.min(1.2, Math.max(0.03, (rttMs * 0.75) / 1000));
}

/**
 * Decides how a Watch Party peer should correct playback drift:
 * - `'none'` when locked within deadband (restores `baseRate`)
 * - `'rate'` for small-to-moderate drift while playing (0.25s..1.35s on heartbeat, 0.25s..0.45s explicit)
 *   using subtle pitch-preserving speed nudges (±2.5%..±6%) so playback never stutters or rebuffers
 * - `'seek'` with `exact: true` for large drift (>1.35s heartbeat, >0.45s explicit, >0.25s paused)
 */
export function evaluatePartyDriftAction(input: PartyDriftInput): PartyDriftDecision {
  const baseRate = normalizeBaseRate(input.baseRate);
  const localTime = Math.max(0, Number.isFinite(input.localTimeSec) ? input.localTimeSec : 0);
  const expectedTime = Math.max(
    0,
    Number.isFinite(input.expectedTimeSec) ? input.expectedTimeSec : 0,
  );
  const driftSec = expectedTime - localTime;
  const absDrift = Math.abs(driftSec);

  if (input.paused) {
    if (absDrift > PAUSED_SEEK_THRESHOLD_SEC) {
      return {
        action: 'seek',
        driftSec,
        targetTimeSec: expectedTime,
        exact: true,
        targetRate: baseRate,
      };
    }
    return {
      action: 'none',
      driftSec,
      targetRate: baseRate,
    };
  }

  const seekThreshold = input.isHeartbeat
    ? HEARTBEAT_SEEK_THRESHOLD_SEC
    : EXPLICIT_SEEK_THRESHOLD_SEC;

  if (absDrift > seekThreshold) {
    return {
      action: 'seek',
      driftSec,
      targetTimeSec: expectedTime,
      exact: true,
      targetRate: baseRate,
    };
  }

  const rateThreshold = input.catchupActive
    ? RATE_RELEASE_THRESHOLD_SEC
    : RATE_ENGAGE_THRESHOLD_SEC;

  if (absDrift > rateThreshold) {
    const delta = clamp(absDrift * 0.07, MIN_CATCHUP_DELTA, MAX_CATCHUP_DELTA);
    const factor = driftSec > 0 ? 1 + delta : 1 - delta;
    const targetRate =
      Math.round(clamp(baseRate * factor, MIN_PLAYBACK_RATE, MAX_PLAYBACK_RATE) * 1000) / 1000;
    return {
      action: 'rate',
      driftSec,
      targetRate,
    };
  }

  return {
    action: 'none',
    driftSec,
    targetRate: baseRate,
  };
}
