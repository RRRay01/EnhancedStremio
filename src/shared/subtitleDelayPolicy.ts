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

/**
 * Parses a strict embedded subtitle track ID (`3`, `"3"`, `"EMBEDDED_3"`) into its numeric
 * mpv `sid`. Deliberately rejects arbitrary external addon IDs or URLs that happen to end
 * in digits (e.g. `"opensubtitles-12345"` or `"https://.../sub/99"`).
 */
export function parseStrictEmbeddedTrackSid(trackId: string | number): number | null {
  if (typeof trackId === 'number') {
    return Number.isInteger(trackId) && trackId > 0 ? trackId : null;
  }
  if (typeof trackId !== 'string') return null;
  const trimmed = trackId.trim();
  const match = /^(?:EMBEDDED_)?(\d+)$/i.exec(trimmed);
  if (!match) return null;
  const parsed = Number(match[1]);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : null;
}

/**
 * Compares two embedded subtitle track IDs, treating `"EMBEDDED_3"` and `"3"` as identical.
 */
export function embeddedTrackIdsMatch(
  a: string | number | null | undefined,
  b: string | number | null | undefined,
): boolean {
  if (a === null || a === undefined || b === null || b === undefined) return false;
  const sa = String(a).trim();
  const sb = String(b).trim();
  if (!sa || !sb) return false;
  if (sa === sb) return true;
  const sidA = parseStrictEmbeddedTrackSid(sa);
  const sidB = parseStrictEmbeddedTrackSid(sb);
  return sidA !== null && sidB !== null && sidA === sidB;
}

/**
 * Strictly validates that a raw Stremio track object represents a genuine muxed/embedded
 * subtitle track rather than an external addon subtitle leaked via React props/merged menus.
 */
export function isRealEmbeddedSubtitleTrack(raw: unknown): boolean {
  if (!raw || typeof raw !== 'object') return false;
  const r = raw as Record<string, unknown>;
  const id =
    typeof r.id === 'string' || typeof r.id === 'number' ? String(r.id).trim() : '';
  if (!id) return false;

  // Reject anything carrying an external HTTP/file URL or explicit external flag
  if (r.external === true) return false;
  for (const field of [r.url, r.fallbackUrl, r.src, id]) {
    if (typeof field === 'string' && /^https?:\/\//i.test(field.trim())) {
      return false;
    }
  }

  // If origin is present, it MUST be "EMBEDDED" (never OpenSubtitles, SubSource, SubDL, Exclusive, etc.)
  const origin = typeof r.origin === 'string' ? r.origin.trim() : '';
  if (origin.length > 0 && origin.toUpperCase() !== 'EMBEDDED') {
    return false;
  }

  // Require at least one positive embedded indicator
  if (origin.toUpperCase() === 'EMBEDDED') return true;
  if (r.embedded === true) return true;
  return parseStrictEmbeddedTrackSid(id) !== null;
}

