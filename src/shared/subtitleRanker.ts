import { SUPPORTED_SUB_LANGUAGES } from './streamScorer';

function languageMatchesPreferred(lang: string, preferredCode: string, label?: string): boolean {
  const pref = preferredCode.trim().toLowerCase();
  const normLang = (lang || '').trim().toLowerCase().split(/[-_]/)[0];
  if (!pref) return false;
  if (normLang === pref) return true;

  const spec = SUPPORTED_SUB_LANGUAGES.find(
    (s) => s.code === pref || s.isoAliases.includes(pref),
  );
  if (spec) {
    if (normLang && spec.isoAliases.includes(normLang)) return true;
    if (label && spec.textPatterns.some((re) => re.test(label))) return true;
  }
  return false;
}

export interface SubtitleTrackCandidate {
  id: string;
  kind: 'embedded' | 'external';
  lang: string;
  label?: string;
  origin?: string;
  url?: string;
  codec?: string;
  isAss?: boolean;
}

export interface RankedSubtitleTrack {
  track: SubtitleTrackCandidate;
  score: number;
  tags: string[];
  displayLabel: string;
  isPreferredLang: boolean;
  isTried: boolean;
}

export interface SubtitleRankOptions {
  preferredLang: string;
  activeReleaseText?: string;
  rememberedOrigin?: string;
  rememberedKind?: 'embedded' | 'external';
  triedIds?: ReadonlySet<string>;
}

const RELEASE_SOURCES = ['bluray', 'blu-ray', 'bdrip', 'brrip', 'web-dl', 'webdl', 'webrip', 'hdtv', 'remux', 'dvdrip'];
const KNOWN_GROUPS = [
  'subsplease',
  'erai-raws',
  'judas',
  'ember',
  'varyg',
  'toonshub',
  'horriblesubs',
  'commie',
  'asw',
  'mtbb',
  'kaleido',
  'gjm',
  'yify',
  'yts',
  'rarbg',
  'tgx',
  'psa',
  'qxr',
  'tigole',
  'sparks',
  'geckos',
  'rovers',
  'ntb',
  'flux',
  'tepes',
  'cmrg',
  'playweb',
  'amzn',
  'nf',
  'dsnp',
  'atvp',
  'hmax',
];

const MACHINE_TRANSLATED_REGEX =
  /\b(?:machine[\s.-]?trans|auto[\s.-]?trans|google[\s.-]?trans|deepl|ai[\s.-]?trans|chatgpt|gpt[\s.-]?4|mtl)\b|ترجمة\s*آلية/i;

function decodeSafe(input: string): string {
  try {
    return decodeURIComponent(input);
  } catch {
    return input;
  }
}

function detectSourceFamily(text: string): 'web' | 'disc' | 'hdtv' | null {
  const lower = decodeSafe(text).toLowerCase();
  if (/\b(?:web-?dl|webrip|amzn|atvp|dsnp|hmax|nf)\b/i.test(lower)) return 'web';
  if (/\b(?:blu-?ray|bdrip|brrip|remux)\b/i.test(lower)) return 'disc';
  if (/\bhdtv\b/i.test(lower)) return 'hdtv';
  return null;
}

function extractEpisodeToken(text: string): string | null {
  const m = /\bs(\d{1,2})e(\d{1,3})\b/i.exec(decodeSafe(text));
  if (!m) return null;
  return `s${String(Number(m[1])).padStart(2, '0')}e${String(Number(m[2])).padStart(2, '0')}`;
}

function extractReleaseTokens(text: string): Set<string> {
  const lower = decodeSafe(text).toLowerCase();
  const tokens = new Set<string>();
  for (const src of RELEASE_SOURCES) {
    if (lower.includes(src)) {
      tokens.add(src.replace('-', ''));
    }
  }
  for (const grp of KNOWN_GROUPS) {
    if (new RegExp(`(?:^|[^a-z0-9])${grp.replace('-', '[- ]?')}(?:$|[^a-z0-9])`, 'i').test(lower)) {
      tokens.add(grp);
    }
  }
  const resMatch = /\b(2160p|4k|1080p|720p)\b/i.exec(lower);
  if (resMatch) {
    tokens.add(resMatch[1] === '4k' ? '2160p' : resMatch[1].toLowerCase());
  }
  return tokens;
}

export function extractSubtitleMetadataTags(track: SubtitleTrackCandidate): string[] {
  const tags: string[] = [];
  const combined = decodeSafe(`${track.label ?? ''} ${track.origin ?? ''} ${track.url ?? ''}`);
  const lower = combined.toLowerCase();

  if (track.kind === 'embedded') {
    tags.push('Embedded');
  }
  if (track.isAss || /\.(?:ass|ssa)(?:$|[?#])/i.test(lower) || /\bass\b/i.test(track.codec ?? '')) {
    tags.push('ASS');
  } else if (/\.(?:srt)(?:$|[?#])/i.test(lower) || /\bsubrip\b|\bsrt\b/i.test(track.codec ?? '')) {
    tags.push('SRT');
  }

  if (/\b(?:web-?dl)\b/i.test(lower)) tags.push('WEB-DL');
  else if (/\bwebrip\b/i.test(lower)) tags.push('WEBRip');
  else if (/\b(?:blu-?ray|bdrip|brrip|remux)\b/i.test(lower)) tags.push('BluRay');
  else if (/\bhdtv\b/i.test(lower)) tags.push('HDTV');

  for (const grp of KNOWN_GROUPS) {
    if (new RegExp(`(?:^|[^a-z0-9])${grp.replace('-', '[- ]?')}(?:$|[^a-z0-9])`, 'i').test(lower)) {
      tags.push(grp.toUpperCase());
      break;
    }
  }

  let urlPathForFlags = '';
  if (track.url) {
    try {
      const parsedUrl = new URL(track.url);
      urlPathForFlags = `${parsedUrl.pathname} ${parsedUrl.search}`;
    } catch {
      urlPathForFlags = track.url.replace(/^https?:\/\/[^/\s]+/i, '');
    }
  }
  const flagText = decodeSafe(`${track.label ?? ''} ${track.origin ?? ''} ${urlPathForFlags}`)
    .toLowerCase()
    .replace(/\b[a-z0-9-]+\.cc\b/g, ' ');
  if (/\b(?:sdh|hearing.?impaired|cc)\b/i.test(flagText) || /\[hi\]|\(hi\)/i.test(flagText)) {
    tags.push('HI');
  }
  if (/\b(?:forced|signs|songs)\b/i.test(lower)) {
    tags.push('Forced');
  }
  if (MACHINE_TRANSLATED_REGEX.test(lower)) {
    tags.push('Auto-TL');
  }

  return Array.from(new Set(tags));
}

export function formatSubtitleDisplayLabel(track: SubtitleTrackCandidate, tags: string[]): string {
  const provider = (track.origin ?? (track.kind === 'embedded' ? 'Embedded' : 'External'))
    .replace(/\s*subtitles\s*$/i, '')
    .trim();
  const extraTags = tags.filter((t) => t.toLowerCase() !== provider.toLowerCase()).slice(0, 3);
  if (extraTags.length > 0) {
    return `${provider} · ${extraTags.join(' · ')}`;
  }
  if (track.label && track.label.trim().length > 0 && track.label.trim().toLowerCase() !== provider.toLowerCase()) {
    return `${provider} · ${track.label.trim().slice(0, 26)}`;
  }
  return provider;
}

export function rankSubtitleTracks(
  tracks: readonly SubtitleTrackCandidate[],
  options: SubtitleRankOptions,
): RankedSubtitleTrack[] {
  const releaseTokens = options.activeReleaseText ? extractReleaseTokens(options.activeReleaseText) : new Set<string>();
  const activeSourceFamily = options.activeReleaseText ? detectSourceFamily(options.activeReleaseText) : null;
  const activeEpisodeToken = options.activeReleaseText ? extractEpisodeToken(options.activeReleaseText) : null;
  const tried = options.triedIds ?? new Set<string>();
  const rememberedOriginLower = options.rememberedOrigin?.toLowerCase().trim() ?? '';

  const ranked = tracks.map((track): RankedSubtitleTrack => {
    const isPreferredLang = languageMatchesPreferred(track.lang, options.preferredLang, track.label);
    const tags = extractSubtitleMetadataTags(track);
    const isTried = tried.has(track.id);
    const isAss = tags.includes('ASS');
    const isHi = tags.includes('HI');
    const isForced = tags.includes('Forced');
    const isMachineTranslated = tags.includes('Auto-TL');

    let score = 0;
    if (isPreferredLang) score += 200;

    if (track.kind === 'embedded') {
      score += 150; // Embedded tracks are frame-accurate and should beat external subs
      if (isAss) score += 24;
      else score += 10;
    } else {
      score += 20;
      if (isAss) score += 10;
      const originLower = (track.origin ?? '').toLowerCase();
      if (originLower.includes('subsource')) score += 8;
      else if (originLower.includes('subdl')) score += 7;
      else if (originLower.includes('opensubtitles')) score += 5;
    }

    const subText = `${track.label ?? ''} ${track.url ?? ''}`;

    // Match release tokens (WEB-DL / BluRay / SubsPlease / FLUX / resolution) against active stream
    if (releaseTokens.size > 0) {
      const subTokens = extractReleaseTokens(subText);
      let matches = 0;
      for (const tok of subTokens) {
        if (releaseTokens.has(tok)) matches++;
      }
      score += Math.min(44, matches * 18);
    }

    // Penalize WEB-DL vs BluRay source mismatch on external subs (major cause of sync drift)
    if (track.kind === 'external' && activeSourceFamily) {
      const subSourceFamily = detectSourceFamily(subText);
      if (subSourceFamily && subSourceFamily !== activeSourceFamily) {
        score -= 28;
      }
    }

    // Reward exact episode match and heavily penalize wrong-episode external subtitles
    if (track.kind === 'external' && activeEpisodeToken) {
      const subEp = extractEpisodeToken(subText);
      if (subEp) {
        score += subEp === activeEpisodeToken ? 16 : -80;
      }
    }

    // Per-series remembered preference
    if (options.rememberedKind && track.kind === options.rememberedKind) {
      score += 12;
    }
    if (rememberedOriginLower && (track.origin ?? '').toLowerCase().includes(rememberedOriginLower)) {
      score += 20;
    }

    if (isHi) score -= 12;
    if (isForced) score -= 60;
    if (isMachineTranslated) score -= 65;
    if (isTried) score -= 120;

    return {
      track,
      score,
      tags,
      displayLabel: formatSubtitleDisplayLabel(track, tags),
      isPreferredLang,
      isTried,
    };
  });

  ranked.sort((a, b) => b.score - a.score);
  return ranked;
}

export interface SubtitleAutoPickInput {
  ranked: readonly RankedSubtitleTrack[];
  embeddedLoaded: boolean;
  videoReady: boolean;
  hasAddonQueryContext: boolean;
  attempts: number;
  alreadyPickedEmbedded: boolean;
  alreadyPickedExternal: boolean;
  alreadyVerifiedExternal: boolean;
  smartAutoPick: boolean;
  autoVerifyExternalBatch: boolean;
}

export type SubtitleAutoPickDecision =
  | { action: 'pick-embedded'; track: RankedSubtitleTrack; preferredCount: number }
  | { action: 'verify-external-batch'; preferredExternalCount: number }
  | { action: 'pick-external'; track: RankedSubtitleTrack; preferredCount: number }
  | { action: 'wait' }
  | { action: 'done' };

/**
 * Pure state-machine decision for automatic preferred-language subtitle selection:
 * 1. Always prioritizes embedded preferred-language subtitles (non-Forced first).
 * 2. Never auto-picks a non-preferred language (e.g. English/French) when preferred (e.g. Arabic)
 *    is missing from embedded tracks — instead waits for / verifies external preferred-language
 *    subtitles and selects the best verified candidate.
 */
export function decideSubtitleAutoPick(input: SubtitleAutoPickInput): SubtitleAutoPickDecision {
  if (input.alreadyPickedEmbedded || (!input.smartAutoPick && !input.autoVerifyExternalBatch)) {
    return { action: 'done' };
  }

  const preferredOnly = input.ranked.filter((r) => r.isPreferredLang);
  const embeddedPreferred = preferredOnly.filter((r) => r.track.kind === 'embedded');
  const externalPreferred = preferredOnly.filter(
    (r) => r.track.kind === 'external' && Boolean(r.track.url),
  );

  // 1. Embedded preferred-language subtitle found -> select immediately (even if external loaded earlier)
  if (embeddedPreferred.length > 0 && input.smartAutoPick) {
    const bestEmbedded =
      embeddedPreferred.find((r) => !r.tags.includes('Forced')) ?? embeddedPreferred[0];
    return {
      action: 'pick-embedded',
      track: bestEmbedded,
      preferredCount: preferredOnly.length,
    };
  }

  // 2. If libmpv's embedded track list hasn't arrived yet, wait up to ~2.4s before falling back to external
  if (!input.embeddedLoaded && !input.alreadyPickedExternal && input.attempts < 14) {
    return { action: 'wait' };
  }

  // 3. No embedded preferred-language track -> find & select the best external preferred-language track
  if (!input.alreadyPickedExternal) {
    if (input.autoVerifyExternalBatch) {
      if (!input.alreadyVerifiedExternal) {
        if (externalPreferred.length > 0) {
          // Wait briefly for video duration/header so batch verify can align against embedded/audio reference
          if (input.videoReady || input.attempts >= 16) {
            return {
              action: 'verify-external-batch',
              preferredExternalCount: externalPreferred.length,
            };
          }
          return { action: 'wait' };
        }
        // Even if Stremio's UI catalog hasn't delivered external preferred subs yet,
        // query installed subtitle addons directly from main process once video/embedded state is known.
        if (
          input.hasAddonQueryContext &&
          (input.embeddedLoaded || input.attempts >= 14) &&
          (input.videoReady || input.attempts >= 18) &&
          input.attempts >= 8
        ) {
          return { action: 'verify-external-batch', preferredExternalCount: 0 };
        }
        return input.attempts < 52 ? { action: 'wait' } : { action: 'done' };
      }
      // Already verified with 0 winners; keep watching briefly in case slow addons deliver tracks late
      return input.attempts < 52 ? { action: 'wait' } : { action: 'done' };
    }

    if (input.smartAutoPick) {
      if (externalPreferred.length > 0) {
        return {
          action: 'pick-external',
          track: externalPreferred[0],
          preferredCount: preferredOnly.length,
        };
      }
      return input.attempts < 52 ? { action: 'wait' } : { action: 'done' };
    }
  }

  // 4. After external pick, gently keep watching until embedded tracks finish loading
  if (!input.embeddedLoaded && input.attempts < 52) {
    return { action: 'wait' };
  }

  return { action: 'done' };
}
