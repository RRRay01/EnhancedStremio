export type ActiveSubtitleKind = 'embedded' | 'external' | 'none';

export interface SubtitleDelayActionInput {
  activeSubKind: ActiveSubtitleKind;
  hasRetimedMpvSub: boolean;
  requestedDelaySec: number;
  isReset?: boolean;
}

export interface SubtitleDelayAction {
  delaySec: number;
  applyExternalDelay: boolean;
  applyMpvSubDelay: boolean;
  fallbackToMpvIfExternalUnapplied: boolean;
}

/**
 * Pure routing policy that guarantees external subtitle delay adjustments never poison
 * libmpv's global `sub-delay` for embedded tracks, while resets always zero both layers.
 */
export function resolveSubtitleDelayAction(
  input: SubtitleDelayActionInput,
): SubtitleDelayAction {
  const clamped = Number.isFinite(input.requestedDelaySec)
    ? Math.max(-120, Math.min(120, Math.round(input.requestedDelaySec * 100) / 100))
    : 0;
  const delaySec = Object.is(clamped, -0) ? 0 : clamped;

  if (input.isReset || delaySec === 0) {
    return {
      delaySec: 0,
      applyExternalDelay: true,
      applyMpvSubDelay: true,
      fallbackToMpvIfExternalUnapplied: false,
    };
  }

  if (input.hasRetimedMpvSub) {
    return {
      delaySec,
      applyExternalDelay: false,
      applyMpvSubDelay: true,
      fallbackToMpvIfExternalUnapplied: false,
    };
  }

  if (input.activeSubKind === 'embedded') {
    return {
      delaySec,
      applyExternalDelay: false,
      applyMpvSubDelay: true,
      fallbackToMpvIfExternalUnapplied: false,
    };
  }

  return {
    delaySec,
    applyExternalDelay: true,
    applyMpvSubDelay: false,
    fallbackToMpvIfExternalUnapplied: true,
  };
}

/**
 * Returns true when automatic external subtitle sync must be suppressed because an
 * embedded subtitle track (already muxed to the video timeline) is currently active.
 */
export function shouldSkipAutoSyncForActiveTrack(activeSubKind: ActiveSubtitleKind): boolean {
  return activeSubKind === 'embedded';
}

export function buildMediaEpisodeKey(
  media: { rawId?: string; season?: number; episode?: number } | null | undefined,
): string {
  if (!media || !media.rawId) return '';
  return `${media.rawId}:${media.season ?? 0}:${media.episode ?? 0}`;
}
