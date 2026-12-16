import type {
  ProbedSubtitleTrack,
  RankedStream,
  StremioStreamRaw,
} from './types';

export interface LanguageSpec {
  code: string;
  label: string;
  isoAliases: string[];
  textPatterns: RegExp[];
}

export const SUPPORTED_SUB_LANGUAGES: LanguageSpec[] = [
  {
    code: 'ara',
    label: 'Arabic (العربية)',
    isoAliases: ['ara', 'ar', 'arb', 'arabic', 'العربية', 'عربي'],
    textPatterns: [/\barabic\b/i, /\bara\b/i, /العربية|عربي/, /🇸🇦|🇪🇬|🇦🇪|🇲🇦|🇯🇴|🇱🇧/],
  },
  {
    code: 'eng',
    label: 'English',
    isoAliases: ['eng', 'en', 'english'],
    textPatterns: [/\benglish\b/i, /\beng\b/i, /🇬🇧|🇺🇸/],
  },
  {
    code: 'fre',
    label: 'French (Français)',
    isoAliases: ['fre', 'fra', 'fr', 'french', 'français', 'francais'],
    textPatterns: [/\bfrench\b/i, /\bvfq?\b/i, /\bmulti\b.*\bfr\b/i, /🇫🇷/],
  },
  {
    code: 'spa',
    label: 'Spanish (Español)',
    isoAliases: ['spa', 'es', 'spanish', 'español', 'espanol', 'latino'],
    textPatterns: [/\bspanish\b/i, /\bespañol\b/i, /\blatino\b/i, /🇪🇸|🇲🇽/],
  },
  {
    code: 'ger',
    label: 'German (Deutsch)',
    isoAliases: ['ger', 'deu', 'de', 'german', 'deutsch'],
    textPatterns: [/\bgerman\b/i, /\bdeutsch\b/i, /🇩🇪/],
  },
  {
    code: 'por',
    label: 'Portuguese (Português)',
    isoAliases: ['por', 'pt', 'pob', 'portuguese', 'português', 'pt-br'],
    textPatterns: [/\bportuguese\b/i, /\bpt-?br\b/i, /🇧🇷|🇵🇹/],
  },
  {
    code: 'tur',
    label: 'Turkish (Türkçe)',
    isoAliases: ['tur', 'tr', 'turkish', 'türkçe'],
    textPatterns: [/\bturkish\b/i, /\btürkçe\b/i, /🇹🇷/],
  },
  {
    code: 'jpn',
    label: 'Japanese (日本語)',
    isoAliases: ['jpn', 'ja', 'jp', 'japanese', '日本語'],
    textPatterns: [/\bjapanese\b/i, /🇯🇵/],
  },
];

const MULTI_SUB_PATTERNS = [
  /\bmulti[\s.-]?sub/i,
  /\bsubsplease\b/i,
  /\berai[\s.-]?raws\b/i,
  /\bjudas\b/i,
  /\bember\b/i,
  /\bvaryg\b/i,
  /\btoons?hub\b/i,
  /\basw\b/i,
  /\bmtbb\b/i,
  /\bkaleido\b/i,
  /\bcrunchyroll\b/i,
  /\bdual[\s.-]?audio\b/i,
  /\bmulti\b/i,
  /🇬🇧.*🇸🇦|🇸🇦.*🇬🇧/,
];

const TRUSTED_WEB_GROUPS =
  /\b(?:flux|ntb|amzn|atvp|dsnp|hmax|nf|tepes|cmrg|successfulcrab|playweb|ggwp|subsplease|erai[\s.-]?raws|varyg|toons?hub)\b/i;

const CACHED_DEBRID_PATTERNS: Array<{ provider: string; regex: RegExp }> = [
  { provider: 'RD+', regex: /\[?\bRD\+\]?/i },
  { provider: 'AD+', regex: /\[?\bAD\+\]?/i },
  { provider: 'TB+', regex: /\[?\bTB\+\]?/i },
  { provider: 'PM+', regex: /\[?\bPM\+\]?/i },
  { provider: 'DL+', regex: /\[?\bDL\+\]?/i },
  { provider: 'ED+', regex: /\[?\bED\+\]?/i },
  { provider: 'OC+', regex: /\[?\bOC\+\]?/i },
  { provider: 'Cached', regex: /⚡/ },
];

const UNCACHED_DEBRID_REGEX =
  /\[(?:RD|AD|TB|PM|DL|ED|OC)\s*(?:download|⏳|-)\]|\b(?:RD|AD|TB|PM|DL|ED|OC)\s*(?:download|⏳)|⏳/i;

export function getLanguageSpec(code: string): LanguageSpec {
  const norm = code.trim().toLowerCase();
  return (
    SUPPORTED_SUB_LANGUAGES.find(
      (spec) => spec.code === norm || spec.isoAliases.includes(norm),
    ) ?? SUPPORTED_SUB_LANGUAGES[0]
  );
}

export function matchesPreferredLanguage(
  track: Pick<ProbedSubtitleTrack, 'language' | 'title'>,
  preferredCode: string,
): boolean {
  const spec = getLanguageSpec(preferredCode);
  const lang = (track.language ?? '').trim().toLowerCase();
  const title = (track.title ?? '').trim().toLowerCase();

  for (const alias of spec.isoAliases) {
    if (lang === alias || lang.startsWith(`${alias}-`) || lang.startsWith(`${alias}_`)) {
      return true;
    }
  }
  return spec.textPatterns.some((re) => re.test(title) || re.test(lang));
}

export function getStreamUniqueId(stream: StremioStreamRaw, fallbackIndex: number): string {
  if (stream.infoHash) {
    return `bt:${stream.infoHash.toLowerCase()}:${stream.fileIdx ?? 0}`;
  }
  if (stream.url) {
    return `url:${stream.url}`;
  }
  return `idx:${fallbackIndex}:${stream.name ?? ''}:${(stream.title ?? stream.description ?? '').slice(0, 48)}`;
}

export function parseResolution(text: string): {
  label: RankedStream['resolution'];
  px: number;
} {
  if (/\b(?:2160p|4k|uhd)\b/i.test(text)) return { label: '4K', px: 2160 };
  if (/\b(?:1080p|fhd|full\s*hd)\b/i.test(text)) return { label: '1080p', px: 1080 };
  if (/\b(?:720p|hd)\b/i.test(text)) return { label: '720p', px: 720 };
  if (/\b(?:480p|576p|360p|dvdrip|sd)\b/i.test(text)) return { label: 'SD', px: 480 };
  return { label: 'Unknown', px: 0 };
}

export function parseSeeders(text: string): number | null {
  const m = /(?:(?:👤|👥)\s*|seeders?[:\s]+|\bS:\s*)(\d{1,6})/i.exec(text);
  if (!m) return null;
  const n = Number(m[1]);
  return Number.isFinite(n) ? n : null;
}

export function parseSize(
  text: string,
  hintBytes?: number,
): { bytes: number | null; label?: string } {
  if (typeof hintBytes === 'number' && Number.isFinite(hintBytes) && hintBytes > 0) {
    const gb = hintBytes / (1024 ** 3);
    const label = gb >= 1 ? `${gb.toFixed(2)} GB` : `${Math.round(hintBytes / (1024 ** 2))} MB`;
    return { bytes: hintBytes, label };
  }
  const m = /(?:💾\s*)?(\d+(?:\.\d+)?)\s*(GB|GiB|MB|MiB)\b/i.exec(text);
  if (!m) return { bytes: null };
  const val = Number(m[1]);
  if (!Number.isFinite(val)) return { bytes: null };
  const unit = m[2].toUpperCase();
  const isGb = unit.startsWith('G');
  const bytes = Math.round(val * (isGb ? 1024 ** 3 : 1024 ** 2));
  return { bytes, label: `${val} ${isGb ? 'GB' : 'MB'}` };
}

export function parseCodec(text: string): string | undefined {
  if (/\b(?:hevc|h\.?265|x265)\b/i.test(text)) return 'HEVC';
  if (/\b(?:av1)\b/i.test(text)) return 'AV1';
  if (/\b(?:h\.?264|x264|avc)\b/i.test(text)) return 'H.264';
  return undefined;
}

export function detectCachedDebrid(
  stream: StremioStreamRaw,
  combinedText: string,
): { isCached: boolean; isUncached?: boolean; provider?: string } {
  for (const pat of CACHED_DEBRID_PATTERNS) {
    if (pat.regex.test(combinedText)) {
      return { isCached: true, isUncached: false, provider: pat.provider };
    }
  }
  if (UNCACHED_DEBRID_REGEX.test(combinedText)) {
    return { isCached: false, isUncached: true };
  }
  // Direct HTTPS URL without a torrent infoHash is an instant HTTP/Debrid stream
  if (
    typeof stream.url === 'string' &&
    /^https?:\/\//i.test(stream.url) &&
    !stream.infoHash
  ) {
    return { isCached: true, isUncached: false, provider: 'Direct HTTP' };
  }
  return { isCached: false, isUncached: false };
}

export interface RankStreamsOptions {
  preferredSubLang: string;
  preferCachedDebrid: boolean;
  usingLibmpv: boolean;
  probedSubtitlesById?: ReadonlyMap<string, ProbedSubtitleTrack[]>;
  preferredBingeGroup?: string;
  preferredAddonId?: string;
}

export function rankStreams(
  streams: readonly StremioStreamRaw[],
  options: RankStreamsOptions,
): RankedStream[] {
  const langSpec = getLanguageSpec(options.preferredSubLang);
  const ranked: RankedStream[] = [];

  for (let i = 0; i < streams.length; i++) {
    const stream = streams[i];
    if (!stream || (!stream.infoHash && !stream.url)) continue;

    const id = getStreamUniqueId(stream, i);
    const displayName = (stream.name ?? stream.addonName ?? 'Stream').replace(/\s+/g, ' ').trim();
    const displayTitle = (
      stream.title ??
      stream.description ??
      stream.behaviorHints?.filename ??
      ''
    ).trim();
    const combinedText = `${displayName}\n${displayTitle}\n${stream.behaviorHints?.filename ?? ''}`;

    const res = parseResolution(combinedText);
    const seeders = parseSeeders(combinedText);
    const size = parseSize(combinedText, stream.behaviorHints?.videoSize);
    const codec = parseCodec(combinedText);
    const isHdr = /\b(?:hdr10\+?|hdr|dolby\s*vision|\bdv\b)\b/i.test(combinedText);
    const debrid = detectCachedDebrid(stream, combinedText);

    const hasPreferredSubHint = langSpec.textPatterns.some((re) => re.test(combinedText));
    const hasMultiSubHint = MULTI_SUB_PATTERNS.some((re) => re.test(combinedText));

    const probedSubtitles = options.probedSubtitlesById?.get(id);
    const matchingProbed = probedSubtitles
      ? probedSubtitles.filter((t) => matchesPreferredLanguage(t, langSpec.code))
      : [];
    const hasVerifiedPreferredSub = matchingProbed.length > 0;
    const hasVerifiedPreferredAss = matchingProbed.some((t) => t.isAss);

    let score = 0;
    const reasons: string[] = [];

    // 1. Embedded preferred-language subtitles FIRST (top priority per user request!)
    if (hasVerifiedPreferredSub) {
      score += 1200;
      if (hasVerifiedPreferredAss) {
        score += 150;
        reasons.push(`Embedded ${langSpec.label.split(' ')[0]} (ASS)`);
      } else {
        reasons.push(`Embedded ${langSpec.label.split(' ')[0]}`);
      }
    } else if (hasPreferredSubHint) {
      score += 420;
      reasons.push(`${langSpec.label.split(' ')[0]} Hint`);
    } else if (hasMultiSubHint) {
      score += 190;
      reasons.push('Multi-Sub Release');
    }

    // 2. Cached debrid / instant HTTP stream (strongly penalize uncached debrid links!)
    if (debrid.isCached) {
      score += options.preferCachedDebrid ? 340 : 120;
      reasons.push(debrid.provider === 'Direct HTTP' ? 'Direct Stream' : `Cached ${debrid.provider}`);
    } else if (debrid.isUncached) {
      score -= 600;
      reasons.push('Uncached');
    } else if (seeders !== null) {
      if (seeders === 0) {
        score -= 260;
      } else {
        score += Math.min(220, Math.round(Math.log10(seeders + 1) * 95));
      }
    }

    // 3. Resolution & quality
    if (res.px >= 2160) {
      score += 155;
      reasons.push('4K');
    } else if (res.px >= 1080) {
      score += 145;
      reasons.push('1080p');
    } else if (res.px >= 720) {
      score += 75;
      reasons.push('720p');
    } else if (res.px > 0) {
      score += 15;
    }

    if (codec) {
      score += codec === 'AV1' && !options.usingLibmpv ? -40 : 25;
    }
    if (isHdr) {
      // Pure Dolby Vision without HDR10 fallback can show purple/green tint on SDR monitors
      const hasDv = /\b(?:dolby\s*vision|dovi|dv)\b/i.test(combinedText);
      const hasHdr10Fallback = /\bhdr10\+?\b|\bhdr\b/i.test(combinedText);
      score += hasDv && !hasHdr10Fallback ? -20 : 15;
    }

    // Small quality boost for clean WEB-DL / anime release groups with reliable timing & subs
    if (TRUSTED_WEB_GROUPS.test(combinedText)) {
      score += 20;
    }

    // Smart streaming size sanity: penalize massive 65+ GB remuxes (slow start/buffering) and tiny low-bitrate encodes
    if (size.bytes !== null) {
      const gb = size.bytes / (1024 ** 3);
      if (gb >= 65) {
        score -= 45;
      } else if (res.px >= 1080 && gb < 0.16) {
        score -= 65;
      }
    }

    // Penalize cam/ts/screener junk
    if (/\b(?:cam|hdcam|hdts|telesync|telecine|tsrip|screener)\b/i.test(combinedText)) {
      score -= 500;
    }

    // When NOT using libmpv, slight preference for web-friendly AAC/Opus audio over AC3/DTS
    if (!options.usingLibmpv && /\b(?:dts|truehd|atmos|ac3|eac3|ddp?5\.1)\b/i.test(combinedText)) {
      score -= 25;
    }

    // Bonus for continuity with the current episode's bingeGroup / addon (for Next-Episode Preloader)
    if (
      options.preferredBingeGroup &&
      stream.behaviorHints?.bingeGroup &&
      stream.behaviorHints.bingeGroup === options.preferredBingeGroup
    ) {
      score += 260;
    }
    if (options.preferredAddonId && stream.addonId === options.preferredAddonId) {
      score += 40;
    }

    ranked.push({
      id,
      stream,
      score,
      displayName,
      displayTitle,
      addonName: stream.addonName ?? displayName,
      resolution: res.label,
      resolutionPx: res.px,
      isCachedDebrid: debrid.isCached,
      isUncachedDebrid: debrid.isUncached,
      debridProvider: debrid.provider,
      seeders,
      sizeBytes: size.bytes,
      sizeLabel: size.label,
      codec,
      isHdr,
      hasPreferredSubHint,
      hasMultiSubHint,
      probedSubtitles,
      hasVerifiedPreferredSub,
      hasVerifiedPreferredAss,
      reasons,
    });
  }

  ranked.sort((a, b) => b.score - a.score);
  return ranked;
}

/**
 * Builds a Stremio Web `#/player/...` URL so Stremio Web loads a specific stream directly.
 */
export function buildStremioPlayerHashUrl(params: {
  stream: StremioStreamRaw;
  type: 'movie' | 'series';
  imdbId: string;
  videoId: string;
  addonTransportUrl?: string;
}): string {
  const cleanStream: Record<string, unknown> = {};
  if (params.stream.name) cleanStream.name = params.stream.name;
  if (params.stream.title) cleanStream.title = params.stream.title;
  if (params.stream.description) cleanStream.description = params.stream.description;
  if (params.stream.url) cleanStream.url = params.stream.url;
  if (params.stream.infoHash) cleanStream.infoHash = params.stream.infoHash;
  if (typeof params.stream.fileIdx === 'number') cleanStream.fileIdx = params.stream.fileIdx;
  if (Array.isArray(params.stream.sources)) cleanStream.sources = params.stream.sources;
  if (params.stream.behaviorHints) cleanStream.behaviorHints = params.stream.behaviorHints;

  const jsonStr = JSON.stringify(cleanStream);
  let streamBase64: string;
  if (typeof Buffer !== 'undefined') {
    streamBase64 = Buffer.from(jsonStr, 'utf8').toString('base64');
  } else {
    const bytes = new TextEncoder().encode(jsonStr);
    let bin = '';
    for (let i = 0; i < bytes.length; i++) {
      bin += String.fromCharCode(bytes[i]);
    }
    streamBase64 = btoa(bin);
  }
  const metaTransport = encodeURIComponent('https://v3-cinemeta.strem.io/manifest.json');
  const addonTransport = encodeURIComponent(
    params.addonTransportUrl ??
      params.stream.addonTransportUrl ??
      'https://v3-cinemeta.strem.io/manifest.json',
  );
  return `#/player/${encodeURIComponent(streamBase64)}/${metaTransport}/${addonTransport}/${encodeURIComponent(params.type)}/${encodeURIComponent(params.imdbId)}/${encodeURIComponent(params.videoId)}`;
}
