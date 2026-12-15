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
  'horriblesubs',
  'commie',
  'asw',
  'yify',
  'yts',
  'rarbg',
  'psa',
  'qxr',
  'tigole',
  'sparks',
  'ntb',
  'flux',
  'amzn',
  'nf',
  'dsnp',
  'atvp',
];

function decodeSafe(input: string): string {
  try {
    return decodeURIComponent(input);
  } catch {
    return input;
  }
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

  if (/\b(?:sdh|hearing.?impaired|cc)\b/i.test(lower) || /\[hi\]|\(hi\)/i.test(lower)) {
    tags.push('HI');
  }
  if (/\b(?:forced|signs|songs)\b/i.test(lower)) {
    tags.push('Forced');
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
  const tried = options.triedIds ?? new Set<string>();
  const rememberedOriginLower = options.rememberedOrigin?.toLowerCase().trim() ?? '';

  const ranked = tracks.map((track): RankedSubtitleTrack => {
    const isPreferredLang = languageMatchesPreferred(track.lang, options.preferredLang, track.label);
    const tags = extractSubtitleMetadataTags(track);
    const isTried = tried.has(track.id);
    const isAss = tags.includes('ASS');
    const isHi = tags.includes('HI');
    const isForced = tags.includes('Forced');

    let score = 0;
    if (isPreferredLang) score += 200;

    if (track.kind === 'embedded') {
      score += 65; // Embedded tracks are almost always frame-accurate in sync
      if (isAss) score += 18;
      else score += 8;
    } else {
      score += 20;
      if (isAss) score += 10;
      const originLower = (track.origin ?? '').toLowerCase();
      if (originLower.includes('subsource')) score += 8;
      else if (originLower.includes('subdl')) score += 7;
      else if (originLower.includes('opensubtitles')) score += 5;
    }

    // Match release tokens (WEB-DL / BluRay / SubsPlease / resolution) against active stream
    if (releaseTokens.size > 0) {
      const subTokens = extractReleaseTokens(`${track.label ?? ''} ${track.url ?? ''}`);
      let matches = 0;
      for (const tok of subTokens) {
        if (releaseTokens.has(tok)) matches++;
      }
      score += Math.min(36, matches * 18);
    }

    // Per-series remembered preference
    if (options.rememberedKind && track.kind === options.rememberedKind) {
      score += 12;
    }
    if (rememberedOriginLower && (track.origin ?? '').toLowerCase().includes(rememberedOriginLower)) {
      score += 20;
    }

    if (isHi) score -= 12;
    if (isForced) score -= 30;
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
